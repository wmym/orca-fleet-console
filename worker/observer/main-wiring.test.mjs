// worker/main.mjs 接线冒烟：fake orca + 注入模块。
// 覆盖：三个 REQUESTS 注册且 createTask/action 走真实现（内存 store）、snapshot 结构合法、
// EVENTS.state 经 observer.post 推送、scheduler 模块缺失时 worker 仍能 activate（记 audit）、
// store 模块缺失时退化为内存 store、agent.status.changed 事件按时间线反查 taskId 同时喂
// observer 与 scheduler.handleAgentEvent（真实 scheduler + fake runner）。
//
// 注：本文件放在 worker/observer/ 下是因为任务约束只允许写 worker/host/**、worker/observer/**、
// worker/main.mjs，而 vitest.config.ts 只收 worker/**/*.test.mjs。

import { describe, expect, it, vi } from 'vitest'

import activate, {
  createInMemoryFleetStore,
  DATA_DIR_STORAGE_KEY,
  deactivate,
  DISPATCH_FAILURE_WINDOW_STORAGE_KEY,
  HEADLESS_MODEL_REJECTED_AUDIT_KIND,
  HEADLESS_MODEL_STORAGE_KEY,
  readWorkerConfig,
  resolveDbPath,
  resolveDispatchFailureWindowMs,
  resolveHeadlessModelDecision,
  summarizeHeadlessModelRejection,
  WORKER_STARTED_AUDIT_KIND,
  WORKER_STOPPED_AUDIT_KIND
} from '../main.mjs'
import { EVENTS, REQUESTS } from '../../shared/fleet-protocol.mjs'
import { canTransition, laneForStatus } from '../../shared/fleet-core.mjs'
import { SESSION_DISPLACED_AUDIT_KIND } from '../host/orca-runner.mjs'
import { PR_MAP_DELETE_REQUEST } from '../host/pr-map.mjs'

const T0 = 1_700_000_000_000
const iso = (ms) => new Date(ms).toISOString()

/** 模块一定不存在的 URL（强制走「模块缺失」降级路径，测试不受并行目录进度影响）。 */
const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/**
 * fake orca：{ host: { call, has }, panels: { handle, post }, events: { on }, storage, secrets }。
 */
function fakeOrca({ workspaces = [], agents = [], terminalRead = null } = {}) {
  const posted = []
  const handlers = new Map()
  const eventSubscriptions = []
  return {
    posted,
    handlers,
    eventSubscriptions,
    orca: {
      host: {
        call: vi.fn(async (method) => {
          if (method === 'workspace.list') {
            return { workspaces, truncated: false }
          }
          if (method === 'agents.list') {
            return { agents }
          }
          if (method === 'terminal.read') {
            if (typeof terminalRead === 'function') return terminalRead()
            if (terminalRead !== null) return terminalRead
            return { lines: [], truncated: false }
          }
          return {}
        }),
        has: vi.fn(() => true)
      },
      panels: {
        handle: vi.fn((name, handler) => handlers.set(name, handler)),
        post: vi.fn((event, payload) => posted.push({ event, payload }))
      },
      events: {
        on: vi.fn((name, handler) => eventSubscriptions.push({ name, handler }))
      },
      storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), keys: vi.fn(), onDidChange: vi.fn() },
      secrets: { get: vi.fn(), set: vi.fn(), delete: vi.fn() }
    }
  }
}

/**
 * 内存 fake store（契约子集，独立于 worker/main 的兜底实现，避免同源盲区）。
 * task-actions 需要 createTask/getTask/transitionTask/listEvents/recordIntervention，
 * 这里给最小实现（状态机校验用 shared/fleet-core.mjs 的 canTransition）。
 */
function fakeStore(rows = []) {
  const audits = []
  const tasks = new Map(rows.map((row) => [row.id, { ...row }]))
  const events = new Map()
  let seq = 0
  return {
    async open() {},
    async close() {},
    async createTask(input) {
      const now = new Date().toISOString()
      const row = {
        id: `T-${++seq}`,
        title: input.title,
        prompt: input.prompt,
        projectId: input.projectId ?? 'default',
        status: 'pending_approval',
        agentKind: input.agentKind ?? 'qoder',
        base: input.base ?? null,
        branch: null,
        worktreeName: null,
        idempotencyKey: input.idempotencyKey ?? null,
        timeoutSec: input.timeoutSec ?? 1800,
        maxTurns: null,
        budgetUsd: null,
        resumedCount: 0,
        startedAt: null,
        finishedAt: null,
        createdAt: now,
        updatedAt: now
      }
      tasks.set(row.id, row)
      return row
    },
    async getTask(taskId) {
      return tasks.get(taskId) ?? null
    },
    async listTasks() {
      return [...tasks.values()]
    },
    async transitionTask(taskId, to, meta = {}) {
      const row = tasks.get(taskId)
      if (!row) throw new Error(`未知任务 ${taskId}`)
      const from = row.status
      if (!canTransition(from, to)) throw new Error(`非法迁移 ${from}→${to}`)
      row.status = to
      await this.appendEvent(taskId, 'transition', {
        from,
        to,
        reason: meta.reason ?? null,
        actor: meta.actor ?? null
      })
      return row
    },
    async listEvents(taskId) {
      return events.get(taskId) ?? []
    },
    async appendEvent(taskId, kind, payload = null) {
      const list = events.get(taskId) ?? []
      const event = { id: list.length + 1, taskId, kind, payload, at: new Date().toISOString() }
      list.push(event)
      events.set(taskId, list)
      return event
    },
    async recordIntervention(taskId, kind, detail = null) {
      return this.appendEvent(taskId, 'intervention', { kind, ...(detail ?? {}) })
    },
    async getUsage() {
      return { turns: null, tokens: null }
    },
    async countActive(projectId) {
      const active = [...tasks.values()].filter(
        (row) =>
          ['queued', 'running', 'wait_review'].includes(row.status) &&
          (projectId === undefined || row.projectId === projectId)
      ).length
      return { active }
    },
    async appendAudit(kind, detail) {
      audits.push({ kind, detail })
    },
    __audits: audits,
    /** 帧内容的可改入口：F-756 之后「内容没变就不发帧」，用例要发第二帧就得先造出内容差。 */
    get __tasks() {
      return [...tasks.values()]
    }
  }
}

/** activate 的测试包装：默认用不存在模块地址驱动降级路径、轮询间隔放大避免脏定时器。 */
async function boot({ store, ...options } = {}) {
  const fake = fakeOrca()
  const ctx = await activate(fake.orca, {
    store: store ?? fakeStore(),
    schedulerModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000,
    ...options
  })
  return { fake, ctx }
}

describe('worker/main.mjs 接线', () => {
  it('注册 REQUESTS.snapshot/action/createTask/diff/why/command/reportMetric/secretsProbe/setGithubToken/githubTokenStatus/clearGithubToken/prMap/setPrMap/prMapDelete/recycle/draftTask 十六个请求处理器', async () => {
    const { fake, ctx } = await boot()
    expect([...fake.handlers.keys()].sort()).toEqual(
      [
        REQUESTS.snapshot,
        REQUESTS.action,
        REQUESTS.createTask,
        REQUESTS.diff,
        REQUESTS.why,
        REQUESTS.command,
        REQUESTS.reportMetric,
        REQUESTS.secretsProbe,
        REQUESTS.setGithubToken,
        REQUESTS.githubTokenStatus,
        REQUESTS.clearGithubToken,
        REQUESTS.prMap,
        REQUESTS.setPrMap,
        // D59：请求面名常量在 worker/host/pr-map.mjs（shared/fleet-protocol.mjs 本轮契约冻结）。
        PR_MAP_DELETE_REQUEST,
        // D50：回收执行档（唯一的破坏性面，默认干跑）。
        REQUESTS.recycle,
        // T-163 / F-712：一句话派发的理解面——第 16 个，破「15 请求」口径的记账在协议文件头。
        REQUESTS.draftTask
      ].sort()
    )
    expect(fake.handlers.get(REQUESTS.snapshot)).toBeTypeOf('function')
    ctx.observer.stop()
  })

  it('fleet.snapshot 返回结构合法的 FleetSnapshot（空 store）', async () => {
    const { fake, ctx } = await boot()
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    expect(snapshot).toEqual({ revision: 0, tasks: [], projects: [], globalCap: 8 })
    ctx.observer.stop()
  })

  it('fleet.snapshot 返回 store 任务的 TaskView 投影', async () => {
    const store = fakeStore([
      {
        id: 'T-7',
        title: '重构 login',
        status: 'running',
        projectId: 'alpha',
        startedAt: iso(T0 - 30_000)
      }
    ])
    const { fake, ctx } = await boot({ store })
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    expect(snapshot.revision).toBe(0)
    expect(snapshot.tasks).toHaveLength(1)
    const view = snapshot.tasks[0]
    expect(view).toMatchObject({
      id: 'T-7',
      title: '重构 login',
      status: 'running',
      lane: laneForStatus('running'),
      projectId: 'alpha',
      unseen: false
    })
    expect(view.elapsedMs).toBeGreaterThan(0)
    ctx.observer.stop()
  })

  it('fleet.snapshot 投影 dependsOn（内存 store 行带 depends_on 列：归一数组；无依赖 → 空数组）', async () => {
    const store = createInMemoryFleetStore()
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      store,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    const up = await store.createTask({ title: 'up', prompt: 'p', projectId: 'alpha' })
    const down = await store.createTask({
      title: 'down',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: [up.id, up.id, '']
    })
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    const views = Object.fromEntries(snapshot.tasks.map((view) => [view.id, view]))
    expect(views[down.id].dependsOn).toEqual([up.id])
    expect(views[up.id].dependsOn).toEqual([])
    ctx.observer.stop()
  })

  it('fleet.snapshot 投影 parentTaskId（内存 store 与 sqlite 的 mapTask 同口径：有父给 id、无父给 null）', async () => {
    const store = createInMemoryFleetStore()
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      store,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    const parent = await store.createTask({ title: '父', prompt: 'p', projectId: 'alpha' })
    const child = await store.createTask({
      title: '子',
      prompt: 'p',
      projectId: 'alpha',
      parentTaskId: parent.id
    })
    expect(child.parentTaskId).toBe(parent.id)
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    const views = Object.fromEntries(snapshot.tasks.map((view) => [view.id, view]))
    expect(views[child.id].parentTaskId).toBe(parent.id)
    expect(views[parent.id]).toHaveProperty('parentTaskId', null)
    ctx.observer.stop()
  })

  it('fleet.createTask 走真实现：校验 projectId、落库 pending_approval（默认 qoder）、审计并推快照', async () => {
    const fake = fakeOrca({
      workspaces: [
        {
          id: 'w1',
          kind: 'worktree',
          name: 'agent-T-1',
          project: 'Alpha 仓库',
          projectId: 'alpha',
          branch: 'agent/T-1',
          hostId: 'local'
        }
      ]
    })
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    await ctx.observer.pollNow() // 刷新 workspace 快照，projects 才含 alpha
    const handler = fake.handlers.get(REQUESTS.createTask)
    const out = await handler({ title: '修复派发竞态', prompt: '把竞态修掉', projectId: 'alpha' })
    expect(out).toEqual({ taskId: 'T-1' })
    const row = await ctx.store.getTask('T-1')
    expect(row.status).toBe('pending_approval')
    expect(row.agentKind).toBe('qoder')
    expect(row.timeoutSec).toBe(1800)
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.created')
    // 创建后立即推送一帧含新任务的快照（observer.emit 通道）。
    await vi.waitFor(() =>
      expect(fake.posted.some((push) => push.payload.tasks.some((view) => view.id === 'T-1'))).toBe(
        true
      )
    )
    // projectId 不在快照集合 → 清晰报错、不落库
    await expect(handler({ title: 'X', prompt: 'p', projectId: 'ghost' })).rejects.toThrow(
      /projectId "ghost" 不在当前快照的项目集合/
    )
    expect(await ctx.store.getTask('T-2')).toBeNull()
    ctx.observer.stop()
  })

  it('fleet.action 走真实现：approve 迁移 pending_approval→queued，含 intervention/audit/推送', async () => {
    const { fake, ctx } = await boot({ store: createInMemoryFleetStore() })
    await ctx.store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    const action = fake.handlers.get(REQUESTS.action)
    expect(await action({ action: 'approve', taskId: 'T-1', payload: { note: 'ok' } })).toEqual({
      ok: true
    })
    expect((await ctx.store.getTask('T-1')).status).toBe('queued')
    const events = await ctx.store.listEvents('T-1')
    expect(
      events.some((event) => event.kind === 'intervention' && event.payload.kind === 'approve')
    ).toBe(true)
    const audits = ctx.store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.approved')
    // 状态不匹配时给清晰错误（M0 的「尚未实现」占位已移除）
    await expect(action({ action: 'pause', taskId: 'T-1' })).rejects.toThrow(/只有运行中/)
    await expect(action({ action: 'merge', taskId: 'T-1' })).rejects.toThrow(/未知动作/)
    await expect(action({ action: 'approve', taskId: 'T-99' })).rejects.toThrow(/不存在/)
    ctx.observer.stop()
  })

  it('scheduler 模块缺失：worker 仍能 activate，observer 照常推送 EVENTS.state，并记 scheduler audit', async () => {
    const fake = fakeOrca({
      workspaces: [
        {
          id: 'identity:w1',
          kind: 'worktree',
          name: 'agent-T-1',
          project: 'Alpha 仓库',
          projectId: 'alpha',
          branch: 'agent/T-1',
          hostId: 'local'
        }
      ]
    })
    const ctx = await activate(fake.orca, {
      store: fakeStore([{ id: 'T-1', status: 'running', projectId: 'alpha' }]),
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    expect(ctx.scheduler).toBeNull()
    expect(ctx.store.__audits.some((entry) => entry.kind === 'scheduler.unavailable')).toBe(true)
    // observer.start() 立即跑了一轮轮询：EVENTS.state 全量快照已推给 panels。
    await vi.waitFor(() => expect(fake.posted.length).toBeGreaterThan(0))
    const push = fake.posted[0]
    expect(push.event).toBe(EVENTS.state)
    expect(push.payload.revision).toBeGreaterThan(0)
    expect(push.payload.tasks.map((view) => view.id)).toEqual(['T-1'])
    // D66：active = 占槽口径（SLOT_STATUSES），activeIncludingQueued = countActive 契约口径（含 queued）。
    // 这一帧只有 1 条 running，两个口径相等；精确形状钉死，字段漂移必须在这里炸。
    expect(push.payload.projects).toEqual([
      { id: 'alpha', name: 'Alpha 仓库', active: 1, activeIncludingQueued: 1, limit: 3 }
    ])
    ctx.observer.stop()
  })

  it('scheduler 模块就绪时：工厂收到 store + RunnerPort runner + config，start() 被调用，不记 unavailable', async () => {
    const { fake, ctx } = await boot({
      schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url)
    })
    expect(ctx.scheduler).not.toBeNull()
    expect(ctx.scheduler.startCalled).toBe(true)
    expect(ctx.scheduler.deps.store).toBe(ctx.store)
    expect(ctx.scheduler.deps.runner).toBeTypeOf('object')
    expect(typeof ctx.scheduler.deps.runner.launch).toBe('function')
    expect(ctx.scheduler.deps.config).toEqual({
      projectLimit: 3,
      globalLimit: 8,
      dispatchFailureWindowMs: 60_000,
      headlessModel: 'Efficient'
    })
    expect(ctx.store.__audits.some((entry) => entry.kind === 'scheduler.unavailable')).toBe(false)
    ctx.observer.stop()
  })

  it('globalLimit settings 可配：orca.storage KV 优先，非法值回默认 8；observer.globalCap 与 scheduler config 同源', async () => {
    const fake = fakeOrca()
    // storage.get('globalLimit') 返回 5 → globalCap 5、scheduler config.globalLimit 5。
    fake.orca.storage.get = vi.fn(async (key) => (key === 'globalLimit' ? 5 : undefined))
    const ctx = await activate(fake.orca, {
      store: fakeStore(),
      schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
      pollIntervalMs: 3_600_000
    })
    expect(fake.orca.storage.get).toHaveBeenCalledWith('globalLimit')
    expect(ctx.scheduler.deps.config).toEqual({
      projectLimit: 3,
      globalLimit: 5,
      dispatchFailureWindowMs: 60_000,
      headlessModel: 'Efficient'
    })
    expect((await fake.handlers.get(REQUESTS.snapshot)({})).globalCap).toBe(5)
    ctx.observer.stop()

    // storage 值非法（负数/非数字）→ 回默认 8；overrides.globalLimit 优先于 storage。
    const fake2 = fakeOrca()
    fake2.orca.storage.get = vi.fn(async () => -3)
    const ctx2 = await activate(fake2.orca, {
      store: fakeStore(),
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    expect((await fake2.handlers.get(REQUESTS.snapshot)({})).globalCap).toBe(8)
    ctx2.observer.stop()

    const fake3 = fakeOrca()
    fake3.orca.storage.get = vi.fn(async () => 5)
    const ctx3 = await activate(fake3.orca, {
      store: fakeStore(),
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000,
      globalLimit: 12
    })
    expect((await fake3.handlers.get(REQUESTS.snapshot)({})).globalCap).toBe(12)
    ctx3.observer.stop()
  })

  it('D29：dispatchFailureWindowMs 透传到 scheduler config（overrides 优先，0 即关闭）', async () => {
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      store: fakeStore(),
      schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
      pollIntervalMs: 3_600_000,
      dispatchFailureWindowMs: 0
    })
    expect(ctx.scheduler.deps.config.dispatchFailureWindowMs).toBe(0)
    ctx.observer.stop()
  })

  it('headlessModel 透传到 scheduler config（overrides 覆盖默认 Efficient）', async () => {
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      store: fakeStore(),
      schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
      pollIntervalMs: 3_600_000,
      headlessModel: 'Qwen4-Max'
    })
    expect(ctx.scheduler.deps.config.headlessModel).toBe('Qwen4-Max')
    expect(
      ctx.store.__audits.some((entry) => entry.kind === 'config.headless_model_rejected')
    ).toBe(false)
    ctx.observer.stop()
  })

  it('D33：环境变量给脏模型值 → config 回落 Efficient 并记 config.headless_model_rejected', async () => {
    const dirty = 'Efficient; Remove-Item -Recurse /'
    const previous = process.env.FLEET_CONSOLE_HEADLESS_MODEL
    process.env.FLEET_CONSOLE_HEADLESS_MODEL = dirty
    try {
      const fake = fakeOrca()
      const ctx = await activate(fake.orca, {
        store: fakeStore(),
        schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
        pollIntervalMs: 3_600_000
      })
      expect(ctx.scheduler.deps.config.headlessModel).toBe('Efficient')
      const rejected = ctx.store.__audits.filter(
        (entry) => entry.kind === HEADLESS_MODEL_REJECTED_AUDIT_KIND
      )
      expect(rejected).toHaveLength(1)
      const detail = rejected[0].detail
      expect(Object.keys(detail).sort()).toEqual(
        [
          'from',
          'model',
          'reason',
          'rejectedLength',
          'rejectedMaskedCount',
          'rejectedPreview',
          'rejectedTruncated'
        ].sort()
      )
      expect(detail.model).toBe('Efficient')
      expect(detail.from).toBe('env')
      // D35：区分「形态不合法」与「空值回落」，真机 grep 靠 reason 定位是哪一类。
      expect(detail.reason).toBe('shape')
      expect(detail.rejectedLength).toBe(dirty.length)
      expect(detail.rejectedTruncated).toBe(true)
      expect(detail.rejectedMaskedCount).toBeGreaterThan(0)
      // D35：脏值原文绝不入审计库——落库的是掩码摘要，分隔符与引号一个都不留（结构信息被抹平）。
      expect(JSON.stringify(detail)).not.toContain(dirty)
      expect(JSON.stringify(detail)).not.toContain(';')
      expect(JSON.stringify(detail)).not.toContain(' ')
      expect(detail.rejectedPreview).toBe('Efficient??Remove-Item?-')
      ctx.observer.stop()
    } finally {
      if (previous === undefined) delete process.env.FLEET_CONSOLE_HEADLESS_MODEL
      else process.env.FLEET_CONSOLE_HEADLESS_MODEL = previous
    }
  })

  it('D35：环境变量给以 - 开头的旗标值 → 同样回落 Efficient，审计 reason 标明形态', async () => {
    const previous = process.env.FLEET_CONSOLE_HEADLESS_MODEL
    process.env.FLEET_CONSOLE_HEADLESS_MODEL = '--output-format=json'
    try {
      const fake = fakeOrca()
      const ctx = await activate(fake.orca, {
        store: fakeStore(),
        schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
        pollIntervalMs: 3_600_000
      })
      expect(ctx.scheduler.deps.config.headlessModel).toBe('Efficient')
      const rejected = ctx.store.__audits.filter(
        (entry) => entry.kind === HEADLESS_MODEL_REJECTED_AUDIT_KIND
      )
      expect(rejected).toHaveLength(1)
      expect(rejected[0].detail).toMatchObject({
        model: 'Efficient',
        reason: 'shape',
        rejectedLength: '--output-format=json'.length,
        from: 'env'
      })
      ctx.observer.stop()
    } finally {
      if (previous === undefined) delete process.env.FLEET_CONSOLE_HEADLESS_MODEL
      else process.env.FLEET_CONSOLE_HEADLESS_MODEL = previous
    }
  })

  it('真实 scheduler + runner 返回 worktree 元数据：setTaskWorktree 落库 + launched 事件带 branch/worktreeName/worktreePath', async () => {
    const fake = fakeOrca()
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      runner: {
        launch: vi.fn(async () => ({
          runId: 'identity:wt9',
          paneKey: 'term-9',
          branch: 'fleet-agent/agent-T-1',
          worktreeName: 'agent-T-1',
          worktreePath: 'C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-1'
        })),
        resume: vi.fn(),
        cancel: vi.fn()
      }
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    const summary = await ctx.scheduler.tick()
    expect(summary.launched).toBe(1)
    const row = await store.getTask('T-1')
    expect(row.branch).toBe('fleet-agent/agent-T-1')
    expect(row.worktreeName).toBe('agent-T-1')
    expect(row.worktreePath).toBe('C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-1')
    const launched = (await store.listEvents('T-1')).find((e) => e.kind === 'launched')
    expect(launched.payload).toEqual({
      runId: 'identity:wt9',
      paneKey: 'term-9',
      branch: 'fleet-agent/agent-T-1',
      worktreeName: 'agent-T-1',
      worktreePath: 'C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-1',
      // D69：这个替身 runner 没有主线解析结果，base 不可得 → baseSource 必须显式留 null 可查，
      // 而不是静默沿用宿主观测到的 fork 点当基线。
      baseSource: null
    })
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('快照投影：store 行的 branch/worktreeName/worktreePath 扩展列 → TaskView.branch/worktreeName + review + events', async () => {
    const store = fakeStore([
      {
        id: 'T-7',
        title: '等评审',
        status: 'wait_review',
        projectId: 'alpha',
        base: 'dev',
        branch: 'fleet-agent/agent-T-7',
        worktreeName: 'agent-T-7',
        worktreePath: 'C:/wt/T-7',
        prUrl: null
      }
    ])
    const { fake, ctx } = await boot({
      store,
      getDiffStat: async ({ worktreePath, base }) =>
        worktreePath === 'C:/wt/T-7' && base === 'dev' ? '1 file changed, 2 insertions(+)' : null
    })
    await store.appendEvent('T-7', 'launched', {
      runId: 'w7',
      paneKey: 't7',
      branch: 'fleet-agent/agent-T-7',
      worktreeName: 'agent-T-7'
    })
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    const view = snapshot.tasks[0]
    expect(view.branch).toBe('fleet-agent/agent-T-7')
    expect(view.worktreeName).toBe('agent-T-7')
    expect(view.review).toEqual({ diffStat: '1 file changed, 2 insertions(+)', prUrl: null })
    expect(view.events).toHaveLength(1)
    expect(view.events[0]).toMatchObject({ kind: 'launched' })
    expect(view.events[0].text).toBe('agent-T-7 · fleet-agent/agent-T-7')
    ctx.observer.stop()
  })

  it('store 模块缺失：内存兜底 store 接管并记 audit（worker 仍能 activate）', async () => {
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      storeModuleUrl: MISSING_MODULE_URL,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    expect(ctx.storeKind).toBe('memory')
    const kinds = ctx.store.__audits().map((entry) => entry.kind)
    expect(kinds).toContain('store.fallback')
    expect(kinds).toContain('scheduler.unavailable')
    // D34：降级路径同样记生命周期——宿主回收后只剩内存库时，这条是唯一的启动时点证据。
    expect(kinds).toContain(WORKER_STARTED_AUDIT_KIND)
    // 内存兜底 store 能被 observer 正常读。
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    expect(snapshot.tasks).toEqual([])
    ctx.observer.stop()
  })

  it('agent.status.changed 事件经 orca.events.on 喂入 observer（events.on 被订阅）', async () => {
    const { fake, ctx } = await boot()
    expect(ctx.eventsSubscribed).toBe(true)
    expect(fake.eventSubscriptions).toHaveLength(1)
    const sub = fake.eventSubscriptions[0]
    expect(sub.name).toBe('agent.status.changed')
    // 找不到 taskId（无 paneKey/workspaceId、store 也没有 launched 记录）：事件只计数、不崩。
    await sub.handler({ state: 'blocked', receivedAt: T0 })
    expect(ctx.observer.stats().eventsReceived).toBe(1)
    ctx.observer.stop()
  })

  it('agent.status.changed 带 paneKey：按时间线反查 taskId，同时喂 observer（unseen）与真实 scheduler（状态迁移）', async () => {
    const fake = fakeOrca()
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      // 不传 schedulerModuleUrl → 真实 scheduler；runner 注入 fake（事件路径不派发）。
      runner: {
        launch: vi.fn(async () => ({ runId: 'w2', paneKey: 'term-2' })),
        resume: vi.fn(async () => ({ terminalId: 'term-2', started: true })),
        cancel: vi.fn(async () => {})
      }
    })
    expect(ctx.scheduler).not.toBeNull()
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'w1', paneKey: 'term-1' })
    const sub = fake.eventSubscriptions[0]
    // D16：先见过 working 才认 done（会话启动瞬间的初始 done 不算干完）。
    await sub.handler({ paneKey: 'term-1', state: 'working', receivedAt: T0, sessionId: 'sess-1' })
    // AGENT_EVENT_MAP：done → wait_review
    await sub.handler({ paneKey: 'term-1', state: 'done', receivedAt: T0, sessionId: 'sess-1' })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    // 同一事件也命中 observer：计数 + unseen 注记（task↔事件首次闭环）；lastEvent 被
    // scheduler 随后写的 transition 事件顶替（更新），摘要含映射 reason agent_done。
    expect(ctx.observer.stats().eventsReceived).toBe(2)
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    expect(snapshot.tasks[0].unseen).toBe(true)
    expect(snapshot.tasks[0].lastEvent).toContain('agent_done')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('agent.status.changed 带未知 paneKey：事件不命中任务（不迁移、scheduler 不动作），仅计数', async () => {
    const fake = fakeOrca()
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      runner: {
        launch: vi.fn(async () => ({ runId: 'w2', paneKey: 'term-2' })),
        resume: vi.fn(),
        cancel: vi.fn()
      }
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'w1', paneKey: 'term-1' })
    const sub = fake.eventSubscriptions[0]
    await sub.handler({ paneKey: 'ghost-term', state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('running')
    expect(ctx.observer.stats().eventsReceived).toBe(1)
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('注入的 store 直接生效（injected），不做模块加载', async () => {
    const store = fakeStore()
    const { fake, ctx } = await boot({ store })
    expect(ctx.store).toBe(store)
    expect(ctx.storeKind).toBe('injected')
    await fake.handlers.get(REQUESTS.snapshot)({})
    ctx.observer.stop()
  })
})

describe('D14 resolveAgentEventTaskId：只认最近一条 launched（防旧回合误收口）', () => {
  /**
   * 真 scheduler + 注入 runner：种一个 running 任务，按顺序落多条 launched（越靠后越新），
   * 返回事件订阅入口。done 事件不带 sessionId → 不会触发 captureAgentSessionId 追加。
   */
  async function seedRunning(launchedPayloads) {
    const fake = fakeOrca()
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() }
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    for (const payload of launchedPayloads) await store.appendEvent('T-1', 'launched', payload)
    return { store, ctx, sub: fake.eventSubscriptions[0] }
  }

  it('最新回合的终端键命中 → 正常收口 wait_review', async () => {
    const { store, ctx, sub } = await seedRunning([
      { runId: 'run-old', paneKey: 'term-old' },
      { runId: 'run-new', paneKey: 'term-new' }
    ])
    await sub.handler({ terminalId: 'term-new', state: 'working', receivedAt: T0 })
    await sub.handler({ terminalId: 'term-new', state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('旧回合的终端键 / workspace 键不再命中：旧 pane 再推 done 不误收口', async () => {
    const { store, ctx, sub } = await seedRunning([
      { runId: 'run-old', paneKey: 'term-old' },
      { runId: 'run-new', paneKey: 'term-new' }
    ])
    await sub.handler({
      terminalId: 'term-old',
      workspaceListId: 'run-old',
      state: 'done',
      receivedAt: T0
    })
    expect((await store.getTask('T-1')).status).toBe('running')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('G6.4：事件带旧 terminalId + 最新 workspaceListId：终端身份冲突时拒绝 workspace 兜底', async () => {
    const { store, ctx, sub } = await seedRunning([
      { runId: 'run-old', paneKey: 'term-old' },
      { runId: 'run-new', paneKey: 'term-new' }
    ])
    // 事件终端身份 term-old 与最新 launched 的 term-new 冲突：即便 workspaceListId 相同也不映射。
    await sub.handler({
      terminalId: 'term-old',
      workspaceListId: 'run-new',
      state: 'working',
      receivedAt: T0
    })
    await sub.handler({
      terminalId: 'term-old',
      workspaceListId: 'run-new',
      state: 'done',
      receivedAt: T0
    })
    expect((await store.getTask('T-1')).status).toBe('running')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('G6.4：最新 launched 无终端身份可比时，workspace 兜底仍可用', async () => {
    const { store, ctx, sub } = await seedRunning([{ runId: 'run-new' }])
    await sub.handler({ workspaceListId: 'run-new', state: 'working', receivedAt: T0 })
    await sub.handler({ workspaceListId: 'run-new', state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('事件完全没有可用键 → 返回 null（不迁移，记 agent_event.unmapped 审计）', async () => {
    const { store, ctx, sub } = await seedRunning([{ runId: 'run-new', paneKey: 'term-new' }])
    await sub.handler({ state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('running')
    const unmapped = (await store.listAudits()).some((row) => row.kind === 'agent_event.unmapped')
    expect(unmapped).toBe(true)
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('最近一条 launched 缺字段（只剩 sessionId）→ 退回历史匹配当前 pane', async () => {
    const { store, ctx, sub } = await seedRunning([
      { runId: 'run-old', paneKey: 'term-old' },
      { sessionId: 'sess-only' }
    ])
    await sub.handler({ terminalId: 'term-old', state: 'working', receivedAt: T0 })
    await sub.handler({ terminalId: 'term-old', state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })
})

describe('D16 收口 latch：只认本回合已观察到非 done 的 done（事件路径）', () => {
  /** 种一个 running 任务、落一条 launched，返回事件订阅入口。 */
  async function seedRunningTask() {
    const fake = fakeOrca()
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() }
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-1' })
    return { store, ctx, sub: fake.eventSubscriptions[0] }
  }
  const ignoredAudits = async (store) =>
    (await store.listAudits()).filter((row) => row.kind === 'agent_event.done_ignored')

  it('本回合未见 working 的 done 不收口：保持 running、记 done_ignored（同键去重）', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    const initial = { terminalId: 'term-1', state: 'done', receivedAt: T0, sessionId: 'sess-1' }
    await sub.handler(initial)
    expect((await store.getTask('T-1')).status).toBe('running')
    const audits = await ignoredAudits(store)
    expect(audits).toHaveLength(1)
    expect(audits[0].detail).toMatchObject({
      reason: 'no_working_seen',
      taskId: 'T-1',
      terminalId: 'term-1',
      sessionId: 'sess-1'
    })
    expect(audits[0].detail.paneKey).toBeNull()
    // 初始快照重放 / 对账再推同一键 done：不刷审计、仍 running
    await sub.handler(initial)
    expect(await ignoredAudits(store)).toHaveLength(1)
    expect((await store.getTask('T-1')).status).toBe('running')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('先 working 后 done 正常收口 wait_review', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'sess-1'
    })
    await sub.handler({ terminalId: 'term-1', state: 'done', receivedAt: T0, sessionId: 'sess-1' })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await ignoredAudits(store)).toHaveLength(0)
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('续跑追加新 launched 后旧回合 latch 失效：新回合初始 done 不收口', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'sess-1'
    })
    // 续跑 / 超时自动续跑：时间线追加新的 launched（新终端 + 新会话）
    await store.appendEvent('T-1', 'launched', {
      runId: 'run-1',
      paneKey: 'term-2',
      sessionId: 'sess-2'
    })
    await sub.handler({ terminalId: 'term-2', state: 'done', receivedAt: T0, sessionId: 'sess-2' })
    expect((await store.getTask('T-1')).status).toBe('running')
    expect(await ignoredAudits(store)).toHaveLength(1)
    // 新回合见到 working 后再 done 才收口
    await sub.handler({
      terminalId: 'term-2',
      state: 'working',
      receivedAt: T0,
      sessionId: 'sess-2'
    })
    await sub.handler({ terminalId: 'term-2', state: 'done', receivedAt: T0, sessionId: 'sess-2' })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    ctx.scheduler.stop()
    ctx.observer.stop()
  })

  it('D85：done 自带的 sessionId 补记不翻回合 —— 同一 paneKey 两条不同 sessionId 仍能收口', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    const launchedRows = async () =>
      (await store.listEvents('T-1')).filter((event) => event.kind === 'launched')

    // 轮询路径先见过 working（D17），本回合已置位。
    await sub.handler({ terminalId: 'term-1', state: 'working', receivedAt: T0 })
    expect(await launchedRows()).toHaveLength(1)

    // done #1 带内层 agent 级会话：处理器会先就地补上那条 launched 的 sessionId（D83/F-727），
    // 再算本回合 id。补记不翻回合，所以这条 done 照常收口（旧口径下必然 no_working_seen）。
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      sessionId: '702a39e1'
    })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await ignoredAudits(store)).toHaveLength(0)
    expect(await launchedRows()).toHaveLength(1)
    expect((await launchedRows())[0].payload.sessionId).toBe('702a39e1')

    // done #2 带外层进程级会话（进程退出那一刻才出现的那个空壳 id）：不覆盖锚点，只落审计。
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      sessionId: '9a697ada'
    })
    const after = await launchedRows()
    expect(after).toHaveLength(1)
    expect(after[0].payload.sessionId).toBe('702a39e1')
    const displaced = (await store.listAudits()).filter(
      (row) => row.kind === SESSION_DISPLACED_AUDIT_KIND
    )
    expect(displaced).toHaveLength(1)
    expect(displaced[0].detail).toMatchObject({
      taskId: 'T-1',
      anchorSessionId: '702a39e1',
      observedSessionId: '9a697ada',
      paneKey: 'term-1'
    })
    ctx.scheduler.stop()
    ctx.observer.stop()
  })
})

/**
 * D85 第二半的接线证明：同一库上「进程 1 见过 working → 被宿主回收 → 进程 2 收到 done」。
 * 新进程的 doneLatch 内存位是空的，只有从持久面（task.status + 本轮 headless_output/tool_call）
 * 重建才收得口；本轮没有产出时（D16）依然不收口。
 */
describe('D85 第二半：worker 重启后从持久面重建本轮 latch（事件路径接线）', () => {
  const ignoredAudits = async (store) =>
    (await store.listAudits()).filter((row) => row.kind === 'agent_event.done_ignored')

  /** 在同一 store 上再起一个 worker 进程（新 latch 实例）；调用方负责 deactivate。 */
  async function boot(store) {
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() }
    })
    return { ctx, sub: fake.eventSubscriptions[0] }
  }

  /** 种 running 任务 + 本回合开启者的 launched。 */
  async function seedRunningTask(store) {
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-1' })
  }

  it('重启后收到 done：本轮已有 agent 产出即重建 latch 收口 wait_review，不再刷 no_working_seen', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningTask(store)

    // 进程 1：见过 working（内存置位）、终端流归一化落了库，然后宿主把它回收了。
    const first = await boot(store)
    await first.sub.handler({ terminalId: 'term-1', state: 'working', receivedAt: T0 })
    await store.appendEvent('T-1', 'headless_output', { text: '先看一眼派发链路' })
    await store.appendEvent('T-1', 'tool_call', { tool: 'Read' })
    await deactivate()

    // 进程 2：latch 全新（重启 = 内存位清空），只收到会话退出那一刻的 done。
    const second = await boot(store)
    await second.sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      sessionId: 'sess-1'
    })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await ignoredAudits(store)).toHaveLength(0)
    await deactivate()
  })

  it('重启后本轮没有非 done 证据：仍 running + no_working_seen，上一轮的产出也不外溢到新回合', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningTask(store)
    // 冷启在会话建立瞬间的进程：本轮只有 done 自身那条 result 行与派发期的 transition 噪声。
    await store.appendEvent('T-1', 'headless_result', { isError: false, turns: 0 })

    const worker = await boot(store)
    await worker.sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      sessionId: 'sess-1'
    })
    expect((await store.getTask('T-1')).status).toBe('running')
    expect(await ignoredAudits(store)).toHaveLength(1)

    // 续跑轮（resumed:true + 新终端）翻开新回合：扫描起点卡在本回合开启者之后，旧产出算不得数。
    await store.appendEvent('T-1', 'headless_output', { text: '上一轮的产出' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-2', resumed: true })
    await deactivate()

    const restarted = await boot(store)
    await restarted.sub.handler({ terminalId: 'term-2', state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('running')
    const audits = await ignoredAudits(store)
    expect(audits).toHaveLength(2)
    expect(audits.every((row) => row.detail.reason === 'no_working_seen')).toBe(true)
    // listAudits 是「最新优先」，两次忽略分别落在旧终端与新终端上。
    expect(audits.map((row) => row.detail.terminalId).sort()).toEqual(['term-1', 'term-2'])
    await deactivate()
  })
})

describe('D17 收口按结束原因分流（mainAgent.outcome）', () => {
  /** 种一个 running 任务、落一条 launched，返回事件订阅入口。 */
  async function seedRunningTask(agents = null) {
    const fake = fakeOrca(agents === null ? {} : { agents })
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() }
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-1' })
    return { store, ctx, fake, sub: fake.eventSubscriptions[0] }
  }
  const transitions = async (store) =>
    (await store.listEvents('T-1')).filter((row) => row.kind === 'transition')
  const auditsOf = async (store, kind) =>
    (await store.listAudits()).filter((row) => row.kind === kind)
  const cleanup = (ctx) => {
    ctx.scheduler.stop()
    ctx.observer.stop()
  }

  it('outcome=failure：不进 wait_review，转 failed(agent_error) + 审计 + needs_you（无需先见 working）', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: T0 }
    })
    expect((await store.getTask('T-1')).status).toBe('failed')
    const failTransition = (await transitions(store)).at(-1)
    expect(failTransition.payload).toMatchObject({
      to: 'failed',
      reason: 'agent_error',
      actor: 'scheduler'
    })
    expect(failTransition.payload.detail).toMatchObject({ outcome: 'failure', agentState: 'error' })
    const audits = await auditsOf(store, 'agent_event.failed_outcome')
    expect(audits).toHaveLength(1)
    expect(audits[0].detail).toMatchObject({
      taskId: 'T-1',
      outcome: 'failure',
      reason: 'agent_error'
    })
    const interventions = (await store.listEvents('T-1')).filter(
      (row) => row.kind === 'intervention' && row.payload?.kind === 'needs_you'
    )
    expect(interventions).toHaveLength(1)
    expect(interventions[0].payload).toMatchObject({ reason: 'agent_error', outcome: 'failure' })
    expect(await auditsOf(store, 'agent_event.done_ignored')).toHaveLength(0)
    cleanup(ctx)
  })

  it('outcome=cancellation 且任务已终态（用户 cancel 已置 failed）：不二次迁移，只记忽略审计', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await store.transitionTask('T-1', 'failed', { reason: 'cancelled_by_user', actor: 'user' })
    const before = (await transitions(store)).length
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      mainAgent: { state: 'done', outcome: 'cancellation', stateStartedAt: T0 }
    })
    expect((await store.getTask('T-1')).status).toBe('failed')
    expect((await transitions(store)).length).toBe(before)
    expect((await transitions(store)).at(-1).payload.reason).toBe('cancelled_by_user')
    const ignored = await auditsOf(store, 'agent_event.cancelled_ignored')
    expect(ignored).toHaveLength(1)
    expect(ignored[0].detail).toMatchObject({
      taskId: 'T-1',
      status: 'failed',
      outcome: 'cancellation'
    })
    cleanup(ctx)
  })

  it('outcome=cancellation 且任务仍 running：按失败收口 failed(agent_cancelled)', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      mainAgent: { state: 'done', outcome: 'cancellation', stateStartedAt: T0 }
    })
    expect((await store.getTask('T-1')).status).toBe('failed')
    expect((await transitions(store)).at(-1).payload).toMatchObject({
      to: 'failed',
      reason: 'agent_cancelled',
      actor: 'scheduler'
    })
    expect(await auditsOf(store, 'agent_event.failed_outcome')).toHaveLength(1)
    cleanup(ctx)
  })

  it('outcome=superseded：不收口（保持 running），记 done_ignored(reason=superseded)', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await sub.handler({ terminalId: 'term-1', state: 'working', receivedAt: T0 })
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      mainAgent: { state: 'done', outcome: 'superseded', stateStartedAt: T0 }
    })
    expect((await store.getTask('T-1')).status).toBe('running')
    const ignored = await auditsOf(store, 'agent_event.done_ignored')
    expect(ignored).toHaveLength(1)
    expect(ignored[0].detail).toMatchObject({ reason: 'superseded', taskId: 'T-1' })
    // 同键重复推（宿主补发）不刷审计、仍不收口
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      mainAgent: { state: 'done', outcome: 'superseded', stateStartedAt: T0 }
    })
    expect(await auditsOf(store, 'agent_event.done_ignored')).toHaveLength(1)
    expect((await store.getTask('T-1')).status).toBe('running')
    cleanup(ctx)
  })

  it('outcome 缺失（mainAgent 无 outcome）：仍走原 done 路径收口 wait_review', async () => {
    const { store, ctx, sub } = await seedRunningTask()
    await sub.handler({ terminalId: 'term-1', state: 'working', receivedAt: T0 })
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      mainAgent: { state: 'done', stateStartedAt: T0 }
    })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect((await transitions(store)).at(-1).payload.reason).toBe('agent_done')
    cleanup(ctx)
  })

  it('只有轮询观察到 working（事件丢失）：done 仍能收口 wait_review（轮询喂 latch）', async () => {
    const { store, ctx, sub } = await seedRunningTask([
      { terminalId: 'term-1', state: 'working', stateStartedAt: T0 }
    ])
    await ctx.observer.pollNow()
    await sub.handler({ terminalId: 'term-1', state: 'done', receivedAt: T0 })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await auditsOf(store, 'agent_event.done_ignored')).toHaveLength(0)
    cleanup(ctx)
  })
})

describe('D19 收口前取证：错误结果按 result 行转 failed（真机 payload 无 mainAgent）', () => {
  const REAL_DONE_PAYLOAD = (extra = {}) => ({
    workspaceId: 'w1',
    workspaceListId: 'wl1',
    paneKey: 'uuid-a:uuid-b',
    terminalId: 'term-1',
    title: 'fleet T-1',
    state: 'done',
    receivedAt: T0,
    sessionId: 'settled-session',
    worktreeId: 'wt-1',
    ...extra
  })
  const RESULT_LINE = (record) => JSON.stringify(record)
  const transitions = async (store) =>
    (await store.listEvents('T-1')).filter((row) => row.kind === 'transition')
  const auditsOf = async (store, kind) =>
    (await store.listAudits()).filter((row) => row.kind === kind)
  const resultsOf = async (store, taskId) =>
    (await store.listEvents(taskId)).filter((row) => row.kind === 'headless_result')

  /** 种一个 running 的无头任务（真实 payload 形状没有 mainAgent），返回事件订阅入口。 */
  async function seedHeadless(terminalRead, overrides = {}) {
    const fake = fakeOrca({ terminalRead })
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      // D24 重试：单测注入零延时尝试时刻，避免真等 1.5s/3s/5s。
      resultProbeAttemptTimesMs: [0, 0, 0, 0],
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() },
      ...overrides
    })
    await store.createTask({
      title: 'T',
      prompt: 'p',
      projectId: 'alpha',
      agentKind: 'qoder-cli'
    })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-1' })
    return { store, ctx, fake, sub: fake.eventSubscriptions[0] }
  }
  const cleanup = (ctx) => {
    ctx.scheduler.stop()
    ctx.observer.stop()
  }
  const readCalls = (fake) =>
    fake.orca.host.call.mock.calls.filter(([method]) => method === 'terminal.read')

  it('is_error=true：不进 wait_review，转 failed(agent_error) + result_line 审计 + needs_you', async () => {
    const { store, ctx, fake, sub } = await seedHeadless(() => ({
      lines: [
        'banner',
        RESULT_LINE({
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          num_turns: 3,
          errors: ['Reached maximum number of turns (3)'],
          terminal_reason: 'max_turns',
          error_code: 47902,
          session_id: 'result-session'
        })
      ],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())

    expect((await store.getTask('T-1')).status).toBe('failed')
    expect(readCalls(fake)).toEqual([['terminal.read', { terminalId: 'term-1', maxLines: 800 }]])
    const last = (await transitions(store)).at(-1)
    expect(last.payload).toMatchObject({ to: 'failed', reason: 'agent_error', actor: 'scheduler' })
    expect(last.payload.detail).toMatchObject({
      agentState: 'error',
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902'
    })
    const audit = (await auditsOf(store, 'agent_event.failed_outcome')).at(-1)
    expect(audit.detail).toMatchObject({
      taskId: 'T-1',
      reason: 'agent_error',
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902'
    })
    const intervention = (await store.listEvents('T-1')).find(
      (row) => row.kind === 'intervention' && row.payload?.kind === 'needs_you'
    )
    expect(intervention?.payload).toMatchObject({
      reason: 'agent_error',
      signal: 'result_line',
      subtype: 'error_max_turns'
    })
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('is_error 缺失但 subtype=error_max_turns：同样转 failed（兼容只带 subtype 的 result 行）', async () => {
    const { store, ctx, sub } = await seedHeadless(() => ({
      lines: [
        RESULT_LINE({
          type: 'result',
          subtype: 'error_max_turns',
          terminal_reason: 'max_turns',
          session_id: 'result-session'
        })
      ],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())
    expect((await store.getTask('T-1')).status).toBe('failed')
    expect((await transitions(store)).at(-1).payload.reason).toBe('agent_error')
    cleanup(ctx)
  })

  it('正常 result 行（is_error=false/success）：仍收口 wait_review，不误报失败', async () => {
    const { store, ctx, sub } = await seedHeadless(() => ({
      lines: [RESULT_LINE({ type: 'result', subtype: 'success', is_error: false })],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await auditsOf(store, 'agent_event.failed_outcome')).toHaveLength(0)
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    // F-725 改口径：探针从尾部读到 result 过去是「什么都不发生」（真机 T-165 的静默丢失），
    // 现在必须入账一行并点名「这一回合没账」的缺口审计一条都不许留。
    expect(await resultsOf(store, 'T-1')).toHaveLength(1)
    expect(await auditsOf(store, 'agent_event.headless_result_gap')).toHaveLength(0)
    cleanup(ctx)
  })

  it('终端读取失败：仍按 done 收口 wait_review，并记 result_probe_failed 审计', async () => {
    const { store, ctx, sub } = await seedHeadless(() => {
      throw new Error('terminal gone')
    })
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    const audit = (await auditsOf(store, 'agent_event.result_probe_failed')).at(-1)
    expect(audit.detail).toMatchObject({
      taskId: 'T-1',
      reason: expect.stringContaining('terminal gone'),
      paneKey: 'term-1'
    })
    expect(await auditsOf(store, 'agent_event.failed_outcome')).toHaveLength(0)
    cleanup(ctx)
  })

  it('读不到 result 行：仍按 done 收口 wait_review，并记 result_probe_failed(no_result_line)', async () => {
    const { store, ctx, sub } = await seedHeadless(() => ({
      lines: ['just noise'],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect((await auditsOf(store, 'agent_event.result_probe_failed')).at(-1).detail).toMatchObject({
      reason: 'no_result_line'
    })
    cleanup(ctx)
  })

  it('本回合时间线已有 headless_result：不重复读终端', async () => {
    const { store, ctx, fake, sub } = await seedHeadless(() => ({ lines: [], truncated: false }))
    await store.appendEvent('T-1', 'headless_result', { isError: false })
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())
    expect(readCalls(fake)).toHaveLength(0)
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    cleanup(ctx)
  })

  it('D24 情形一：首次读到半行 result、第二次读到完整错误 result → failed(signal=result_line)', async () => {
    const PARTIAL = '{"type":"result","subtype":"error_max_turns","is_error":tr'
    const FULL = RESULT_LINE({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      num_turns: 3,
      terminal_reason: 'max_turns',
      error_code: 47902
    })
    let reads = 0
    const { store, ctx, fake, sub } = await seedHeadless(() => {
      reads += 1
      return reads === 1
        ? { lines: ['banner', PARTIAL], truncated: false }
        : { lines: ['banner', FULL], truncated: false }
    })
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())

    expect(readCalls(fake)).toHaveLength(2) // 第一次半行 → 重试 → 第二次拿全
    expect((await store.getTask('T-1')).status).toBe('failed')
    const last = (await transitions(store)).at(-1)
    expect(last.payload).toMatchObject({ to: 'failed', reason: 'agent_error' })
    expect(last.payload.detail).toMatchObject({
      agentState: 'error',
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902'
    })
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('D24 情形二：始终没有 result → 重试到预算用尽仍按 done 收口，且只记一条 result_probe_failed', async () => {
    const { store, ctx, fake, sub } = await seedHeadless(() => ({
      lines: ['just noise'],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())

    expect(readCalls(fake)).toHaveLength(4) // 四次尝试（0/0/0/0 注入）
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    const failed = await auditsOf(store, 'agent_event.result_probe_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].detail).toMatchObject({ reason: 'no_result_line' })
    cleanup(ctx)
  })

  it('D24 情形三：本回合已有 headless_result（收口前 ingest 入账）→ 不读终端，按 isError 路由', async () => {
    const { store, ctx, fake, sub } = await seedHeadless(() => ({ lines: [], truncated: false }))
    await store.appendEvent('T-1', 'headless_result', {
      isError: true,
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns'
    })
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    await sub.handler(REAL_DONE_PAYLOAD())

    expect(readCalls(fake)).toHaveLength(0)
    expect((await store.getTask('T-1')).status).toBe('failed')
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('D24 情形四：同任务同终端并发两次 done 只发一条探针、只记一条 result_probe_failed', async () => {
    const { store, ctx, fake, sub } = await seedHeadless(() => ({
      lines: ['just noise'],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
    const done = REAL_DONE_PAYLOAD()
    await Promise.all([sub.handler(done), sub.handler(done)])

    expect(readCalls(fake)).toHaveLength(4) // 一条探针的四次尝试（不是两条）
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(1)
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    cleanup(ctx)
  })
})

describe('F-725 无头收口的 result 补记与缺口点名（探针读到了不许丢在地上）', () => {
  const DONE_PAYLOAD = (extra = {}) => ({
    workspaceId: 'w1',
    workspaceListId: 'wl1',
    paneKey: 'uuid-a:uuid-b',
    terminalId: 'term-1',
    title: 'fleet T-1',
    state: 'done',
    receivedAt: T0,
    sessionId: 'settled-session',
    worktreeId: 'wt-1',
    ...extra
  })
  const RESULT_LINE = (record) => JSON.stringify(record)
  const OK_RESULT = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 62,
    usage: { input_tokens: 1000, output_tokens: 500 },
    session_id: 'result-session'
  }
  const GAP_KIND = 'agent_event.headless_result_gap'
  const eventsOf = async (store, kind) =>
    (await store.listEvents('T-1')).filter((row) => row.kind === kind)
  const auditsOf = async (store, kind) =>
    (await store.listAudits()).filter((row) => row.kind === kind)
  const readCalls = (fake) =>
    fake.orca.host.call.mock.calls.filter(([method]) => method === 'terminal.read')

  /**
   * 种一个 running 的无头任务 + 真 scheduler 接线。内存兜底 store 没有 runs 表，这里补一条
   * 「本轮开着」的 run（真机由 claimNextQueued 落），否则补记行拿不到 run 归属、
   * creditRunUsage 会退化成增量旧语义，测不到 D83 那条高水位。
   * @param {() => unknown} terminalRead
   * @param {{ agentKind?: string }} [opts]
   */
  async function seedF725(terminalRead, opts = {}) {
    const fake = fakeOrca({ terminalRead })
    const store = createInMemoryFleetStore()
    const credit = vi.fn(store.creditRunUsage.bind(store))
    store.creditRunUsage = credit
    store.listRuns = async () => [{ runId: 'run-1', finishedAt: null }]
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      resultProbeAttemptTimesMs: [0, 0, 0, 0],
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() }
    })
    await store.createTask({
      title: 'T',
      prompt: 'p',
      projectId: 'alpha',
      agentKind: opts.agentKind ?? 'qoder-cli'
    })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-1' })
    await sub_working(fake)
    return { store, ctx, fake, credit, sub: fake.eventSubscriptions[0] }
  }
  /** D16 latch：本轮要先见过非 done，done 才可能被收口（与既有 done 用例同一前置）。 */
  async function sub_working(fake) {
    await fake.eventSubscriptions[0].handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'settled-session'
    })
  }
  const cleanup = (ctx) => {
    ctx.scheduler.stop()
    ctx.observer.stop()
  }

  it('探针从尾部读到 complete result 而库里没有 → 补记恰好一条 headless_result + 记用量 + 仍 agent_done', async () => {
    const { store, ctx, credit, sub } = await seedF725(() => ({
      lines: [RESULT_LINE(OK_RESULT)],
      truncated: false
    }))
    await sub.handler(DONE_PAYLOAD())

    const rows = await eventsOf(store, 'headless_result')
    expect(rows).toHaveLength(1)
    expect(rows[0].runId).toBe('run-1')
    expect(rows[0].payload).toMatchObject({ turns: 62, tokens: 1500, isError: false })
    expect(credit).toHaveBeenCalledWith('T-1', 'run-1', { turns: 62, tokens: 1500 })
    expect(await store.getUsage('T-1')).toEqual({ turns: 62, tokens: 1500 })
    // 只补数据不改路由：收口仍是宿主 done 那一条迁移，且不因补记多出一条 transition。
    const last = (await eventsOf(store, 'transition')).at(-1)
    expect(last.payload).toMatchObject({ to: 'wait_review', reason: 'agent_done' })
    expect(await eventsOf(store, 'transition')).toHaveLength(3)
    // 账已补上 → 缺口审计一条都不许有；探针也没失败 → 不记 result_probe_failed。
    expect(await auditsOf(store, GAP_KIND)).toHaveLength(0)
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('本回合时间线已有 headless_result（探针结论来自 store）→ 绝不再补第二行', async () => {
    const { store, ctx, credit, sub } = await seedF725(() => ({
      lines: [RESULT_LINE(OK_RESULT)],
      truncated: false
    }))
    await store.appendEvent(
      'T-1',
      'headless_result',
      { turns: 62, tokens: 1500 },
      { runId: 'run-1' }
    )
    credit.mockClear()
    await sub.handler(DONE_PAYLOAD())

    expect(await eventsOf(store, 'headless_result')).toHaveLength(1)
    expect(credit).not.toHaveBeenCalled()
    expect(await auditsOf(store, GAP_KIND)).toHaveLength(0)
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    cleanup(ctx)
  })

  it('探针 failed → 一条缺口审计（probe/reason/to）；同回合再来 done 仍只有一条', async () => {
    const { store, ctx, sub } = await seedF725(() => ({ lines: ['just noise'], truncated: false }))
    const done = DONE_PAYLOAD()
    await Promise.all([sub.handler(done), sub.handler(done)]) // 第二个命中探针去重缓存
    await sub.handler(done) // 第三个：任务已非 running，探针块被闸门跳过

    const gaps = await auditsOf(store, GAP_KIND)
    expect(gaps).toHaveLength(1)
    expect(gaps[0].detail).toEqual({
      taskId: 'T-1',
      roundId: 'run-1',
      probe: 'failed',
      reason: 'no_result_line',
      deduped: false,
      paneKey: 'term-1',
      statusBeforeSettle: 'running',
      to: 'wait_review'
    })
    // 与既有口径并存：result_probe_failed 仍答「探针为什么没读到」，只有一条。
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(1)
    expect(await eventsOf(store, 'headless_result')).toHaveLength(0)
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    cleanup(ctx)
  })

  it('任务已非 running（探针块被闸门跳过）→ 仍有一条 not_run 缺口审计，迁移结果逐字不变', async () => {
    const { store, ctx, fake, sub } = await seedF725(() => ({
      lines: [RESULT_LINE(OK_RESULT)],
      truncated: false
    }))
    // 别的通道（tick 的 result 收口 / 人工）先把任务迁到 wait_review，且没走过账。
    await store.transitionTask('T-1', 'wait_review', { actor: 'test' })
    const transitionsBefore = await eventsOf(store, 'transition')
    await sub.handler(DONE_PAYLOAD())

    expect(readCalls(fake)).toHaveLength(0) // 闸门跳过 = 探针一次终端都没读
    const gaps = await auditsOf(store, GAP_KIND)
    expect(gaps).toHaveLength(1)
    expect(gaps[0].detail).toMatchObject({
      probe: 'not_run',
      reason: null,
      deduped: false,
      statusBeforeSettle: 'wait_review',
      to: 'wait_review'
    })
    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await eventsOf(store, 'transition')).toEqual(transitionsBefore)
    expect(await eventsOf(store, 'headless_result')).toHaveLength(0)
    cleanup(ctx)
  })

  it('探针自身抛异常 → 不崩、记 probe:threw、照常按 done 收口', async () => {
    const { store, ctx, sub } = await seedF725(() => ({
      get lines() {
        throw new Error('host read exploded')
      },
      truncated: false
    }))
    await sub.handler(DONE_PAYLOAD())

    expect((await store.getTask('T-1')).status).toBe('wait_review')
    const gaps = await auditsOf(store, GAP_KIND)
    expect(gaps).toHaveLength(1)
    expect(gaps[0].detail).toMatchObject({
      probe: 'threw',
      reason: expect.stringContaining('host read exploded'),
      to: 'wait_review'
    })
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('非无头底座（claude-code）→ 既不入账也不记缺口审计', async () => {
    const { store, ctx, sub } = await seedF725(() => ({ lines: [], truncated: false }), {
      agentKind: 'claude-code'
    })
    await sub.handler(DONE_PAYLOAD())

    expect((await store.getTask('T-1')).status).toBe('wait_review')
    expect(await eventsOf(store, 'headless_result')).toHaveLength(0)
    expect(await auditsOf(store, GAP_KIND)).toHaveLength(0)
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('探针 error（尾部读到错误 result）→ 路由与 signal:result_line detail 不变、不多出 result 事件', async () => {
    const { store, ctx, fake, sub } = await seedF725(() => ({
      lines: [
        RESULT_LINE({
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          num_turns: 3,
          errors: ['Reached maximum number of turns (3)'],
          terminal_reason: 'max_turns',
          error_code: 47902
        })
      ],
      truncated: false
    }))
    await sub.handler(DONE_PAYLOAD())

    expect(readCalls(fake)).toEqual([['terminal.read', { terminalId: 'term-1', maxLines: 800 }]])
    const last = (await eventsOf(store, 'transition')).at(-1)
    expect(last.payload).toMatchObject({ to: 'failed', reason: 'agent_error', actor: 'scheduler' })
    expect(last.payload.detail).toMatchObject({
      agentState: 'error',
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902'
    })
    // 2.1 的补记只管 ok：错误那一档的取证已经在迁移 detail 里，不许再落一行 result。
    expect(await eventsOf(store, 'headless_result')).toHaveLength(0)
    // 但这确实是「收口了却没账」→ 缺口审计点名 probe:error（同一次迁移不重复写取证，只点名）。
    expect((await auditsOf(store, GAP_KIND)).at(-1)?.detail).toMatchObject({
      probe: 'error',
      to: 'failed'
    })
    cleanup(ctx)
  })
})

describe('D37 error 收口路径的取证补口（真机 T-96：崩溃与跑满轮次必须在库里可区分）', () => {
  // T-96 真机形状（EV 3917）：宿主报 state=done + mainAgent.outcome=failure，routedState 直接
  // 变 'error'，D19 那块 done 闸门根本不跑，时间线里也没有任何 headless_result。
  const CRASH_PAYLOAD = (extra = {}) => ({
    workspaceId: 'w1',
    workspaceListId: 'wl1',
    paneKey: 'uuid-a:uuid-b',
    terminalId: 'term-1',
    title: 'fleet T-1',
    state: 'done',
    receivedAt: T0,
    sessionId: '94a9e194-f210-460c-afb7-4b322f470d09',
    mainAgent: { state: 'done', outcome: 'failure' },
    ...extra
  })
  const RESULT_LINE = (record) => JSON.stringify(record)
  const auditsOf = async (store, kind) =>
    (await store.listAudits()).filter((row) => row.kind === kind)
  const failedAudit = async (store) => (await auditsOf(store, 'agent_event.failed_outcome')).at(-1)
  const needsYou = async (store) =>
    (await store.listEvents('T-1')).find(
      (row) => row.kind === 'intervention' && row.payload?.kind === 'needs_you'
    )
  /** D37 落进取证结论的键：审计与干预必须带同一组（多余的 taskId/outcome/reason 等不参与比对）。 */
  const FORENSIC_KEYS = [
    'signal',
    'subtype',
    'terminal_reason',
    'error_code',
    'errors',
    'lastOutputText',
    'lastOutputAt',
    'lastTool'
  ]
  const forensicsOf = (source) =>
    Object.fromEntries(
      FORENSIC_KEYS.filter((key) => key in source).map((key) => [key, source[key]])
    )

  /** 种一个 running 的无头任务（终端读取行为可控），返回事件订阅入口。 */
  async function seedHeadless(terminalRead, scene = []) {
    const fake = fakeOrca({ terminalRead })
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      resultProbeAttemptTimesMs: [0, 0, 0, 0],
      runner: { launch: vi.fn(), resume: vi.fn(), cancel: vi.fn() }
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha', agentKind: 'qoder-cli' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'run-1', paneKey: 'term-1' })
    // 崩溃前已入账的现场（EV 3855 / EV 3916）：listEvents 的 at 由 store 现取，测试里改成定值可断言。
    for (const row of scene) {
      const event = await store.appendEvent('T-1', row.kind, row.payload)
      if (row.at !== undefined) event.at = row.at
    }
    return { store, ctx, fake, sub: fake.eventSubscriptions[0] }
  }
  const cleanup = (ctx) => {
    ctx.scheduler.stop()
    ctx.observer.stop()
  }
  const readCalls = (fake) =>
    fake.orca.host.call.mock.calls.filter(([method]) => method === 'terminal.read')

  it('error 路径 + 终端尾部有 result 行：审计带 signal=result_line 与 subtype/error_code/errors', async () => {
    const { store, ctx, sub } = await seedHeadless(() => ({
      lines: [
        'banner',
        RESULT_LINE({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['Malformed tool call stream: orphan_tool_call_delta'],
          terminal_reason: 'stream_error',
          error_code: 47903
        })
      ],
      truncated: false
    }))
    await sub.handler(CRASH_PAYLOAD())

    expect((await store.getTask('T-1')).status).toBe('failed')
    const audit = await failedAudit(store)
    expect(audit.detail).toMatchObject({
      taskId: 'T-1',
      reason: 'agent_error',
      signal: 'result_line',
      subtype: 'error_during_execution',
      terminal_reason: 'stream_error',
      error_code: '47903',
      errors: ['Malformed tool call stream: orphan_tool_call_delta']
    })
    const intervention = await needsYou(store)
    expect(intervention.payload).toMatchObject({
      signal: 'result_line',
      subtype: 'error_during_execution',
      error_code: '47903'
    })
    cleanup(ctx)
  })

  it('error 路径 + 终端没有 result 行：审计一定带显式 signal=no_result_line（不再整体省略）', async () => {
    const { store, ctx, sub } = await seedHeadless(() => ({
      lines: ['Now the audit doc section §30 (D36), including the item-4 verdict.'],
      truncated: false
    }))
    await sub.handler(CRASH_PAYLOAD())

    expect((await store.getTask('T-1')).status).toBe('failed')
    const audit = await failedAudit(store)
    expect(Object.keys(audit.detail)).toContain('signal')
    expect(audit.detail.signal).toBe('no_result_line')
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('error 路径 + 终端已关（读取抛错）：照样显式 no_result_line，收口语义不变', async () => {
    const { store, ctx, sub } = await seedHeadless(() => {
      throw new Error('terminal gone')
    })
    await sub.handler(CRASH_PAYLOAD())

    const transitions = (await store.listEvents('T-1')).filter((row) => row.kind === 'transition')
    expect(transitions.at(-1).payload).toMatchObject({ to: 'failed', reason: 'agent_error' })
    const audit = await failedAudit(store)
    expect(audit.detail.signal).toBe('no_result_line')
    cleanup(ctx)
  })

  it('error 路径 + 无 result 行：detail 带上已入账的崩溃前现场（文本截到 240 字符 + …）', async () => {
    const LONG_TEXT = 'a'.repeat(260)
    const { store, ctx, sub } = await seedHeadless(
      () => ({ lines: ['noise'], truncated: false }),
      [
        {
          kind: 'headless_output',
          payload: { text: 'earlier note' },
          at: '2026-12-09T03:59:00.000Z'
        },
        {
          kind: 'headless_output',
          payload: { text: LONG_TEXT },
          at: '2026-12-09T04:00:23.038Z'
        },
        { kind: 'tool_call', payload: { tool: 'Edit' }, at: '2026-12-09T04:03:00.000Z' },
        { kind: 'tool_call', payload: { tool: 'Bash' }, at: '2026-12-09T04:05:03.000Z' }
      ]
    )
    await sub.handler(CRASH_PAYLOAD())

    const detail = (await failedAudit(store)).detail
    expect(detail.lastOutputText).toBe(`${'a'.repeat(240)}…`)
    expect(detail.lastOutputAt).toBe('2026-12-09T04:00:23.038Z')
    expect(detail.lastTool).toBe('Bash')
    expect(detail.signal).toBe('no_result_line')
    cleanup(ctx)
  })

  it('error 路径 + 现场字段全缺省：对应键省略（不写 null 占位）且不抛错', async () => {
    const { store, ctx, sub } = await seedHeadless(() => ({ lines: ['noise'], truncated: false }))
    await sub.handler(CRASH_PAYLOAD())

    expect((await store.getTask('T-1')).status).toBe('failed')
    const detail = (await failedAudit(store)).detail
    expect(detail.signal).toBe('no_result_line')
    expect(detail).not.toHaveProperty('lastOutputText')
    expect(detail).not.toHaveProperty('lastOutputAt')
    expect(detail).not.toHaveProperty('lastTool')
    cleanup(ctx)
  })

  it('done 路径回归（T-89 形状）：取证字段一字不差，且探针只跑一次不双记审计', async () => {
    const { store, ctx, fake, sub } = await seedHeadless(() => ({
      lines: [
        RESULT_LINE({
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          num_turns: 3,
          errors: ['Reached maximum number of turns (3)'],
          terminal_reason: 'max_turns',
          error_code: 47902,
          session_id: 'dc45f42c-0000-0000-0000-000000000000'
        })
      ],
      truncated: false
    }))
    await sub.handler({
      terminalId: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'dc45f42c-0000-0000-0000-000000000000'
    })
    await sub.handler({
      terminalId: 'term-1',
      state: 'done',
      receivedAt: T0,
      sessionId: 'dc45f42c-0000-0000-0000-000000000000'
    })

    expect((await store.getTask('T-1')).status).toBe('failed')
    // 一次探针尝试（D19 那块），错误块绝不追加第二次终端读取。
    expect(readCalls(fake)).toEqual([['terminal.read', { terminalId: 'term-1', maxLines: 800 }]])
    expect((await failedAudit(store)).detail).toEqual({
      taskId: 'T-1',
      outcome: 'failure',
      reason: 'agent_error',
      terminalId: 'term-1',
      sessionId: 'dc45f42c-0000-0000-0000-000000000000',
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902',
      errors: ['Reached maximum number of turns (3)']
    })
    expect(await auditsOf(store, 'agent_event.failed_outcome')).toHaveLength(1)
    expect(await auditsOf(store, 'agent_event.result_probe_failed')).toHaveLength(0)
    cleanup(ctx)
  })

  it('recordIntervention 的取证字段与审计完全一致（no_result_line 现场两种路径都对齐）', async () => {
    const { store, ctx, sub } = await seedHeadless(
      () => ({ lines: ['noise'], truncated: false }),
      [
        {
          kind: 'headless_output',
          payload: { text: 'Now the audit doc section §30 (D36).' },
          at: '2026-12-09T04:00:23.038Z'
        },
        { kind: 'tool_call', payload: { tool: 'Bash' } }
      ]
    )
    await sub.handler(CRASH_PAYLOAD())

    const audit = await failedAudit(store)
    const intervention = await needsYou(store)
    expect(forensicsOf(intervention.payload)).toEqual(forensicsOf(audit.detail))
    expect(forensicsOf(intervention.payload).signal).toBe('no_result_line')
    cleanup(ctx)
  })
})

describe('F-206：agent.status.changed 的 sessionId 捕获（captureAgentSessionId 接线）', () => {
  /** 种一个 running 任务并落 launched（paneKey=term-1），返回事件订阅入口。 */
  async function seedWithSubscription(store) {
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', {
      runId: 'w1',
      paneKey: 'term-1',
      branch: 'agent/T-1'
    })
    return { fake, ctx, sub: fake.eventSubscriptions[0] }
  }

  const launchedPayloads = async (store) =>
    (await store.listEvents('T-1'))
      .filter((event) => event.kind === 'launched')
      .map((event) => event.payload)

  it('payload 带 sessionId：就地更新那一条 launched（F-727 一条运行一条 launched），runId/paneKey/branch 保留', async () => {
    const store = createInMemoryFleetStore()
    const { ctx, sub } = await seedWithSubscription(store)
    await sub.handler({ paneKey: 'term-1', state: 'working', receivedAt: T0, sessionId: 'sess-A' })
    const payloads = await launchedPayloads(store)
    expect(payloads).toHaveLength(1)
    expect((await store.countEventDuplicates()).rows).toBe(0)
    // orca-runner.resume 读最后一条 launched：必须 { runId, paneKey, sessionId } 齐全
    expect(payloads[0]).toEqual({
      runId: 'w1',
      paneKey: 'term-1',
      branch: 'agent/T-1',
      sessionId: 'sess-A'
    })
    ctx.observer.stop()
  })

  it('同一 sessionId 不刷屏（不追加也不重写）；payload 无 sessionId 完全不动时间线', async () => {
    const store = createInMemoryFleetStore()
    const { ctx, sub } = await seedWithSubscription(store)
    await sub.handler({ paneKey: 'term-1', state: 'working', receivedAt: T0, sessionId: 'sess-A' })
    expect(await launchedPayloads(store)).toHaveLength(1)
    // 再来一次同 sessionId（agent.status.changed 每次状态变化都带）→ 不动
    await sub.handler({
      paneKey: 'term-1',
      state: 'blocked',
      receivedAt: T0 + 1,
      sessionId: 'sess-A'
    })
    expect(await launchedPayloads(store)).toHaveLength(1)
    // 无 sessionId 的常规事件 → 时间线不动
    await sub.handler({ paneKey: 'term-1', state: 'working', receivedAt: T0 + 2 })
    expect(await launchedPayloads(store)).toHaveLength(1)
    ctx.observer.stop()
  })

  it('sessionId 变了（同一次运行的第二个会话 id）→ 不追加、锚点不动，只落 session.displaced', async () => {
    const store = createInMemoryFleetStore()
    const { ctx, sub } = await seedWithSubscription(store)
    await sub.handler({ paneKey: 'term-1', state: 'working', receivedAt: T0, sessionId: 'sess-A' })
    await sub.handler({
      paneKey: 'term-1',
      state: 'working',
      receivedAt: T0 + 1,
      sessionId: 'sess-B'
    })
    // 锚点单向化（D84 残尾，审计 §48.31）：sess-A 一旦写定就是本回合的续跑锚点。真机 T-135 的
    // sess-B 是外层进程级 id（projects 下没有它的 transcript），补进去 = 把空壳写成锚点。
    const payloads = await launchedPayloads(store)
    expect(payloads).toHaveLength(1)
    expect(payloads[0].sessionId).toBe('sess-A')
    const displaced = (await store.listAudits()).filter(
      (row) => row.kind === SESSION_DISPLACED_AUDIT_KIND
    )
    expect(displaced).toHaveLength(1)
    expect(displaced[0].detail).toMatchObject({
      taskId: 'T-1',
      anchorSessionId: 'sess-A',
      observedSessionId: 'sess-B',
      paneKey: 'term-1'
    })
    ctx.observer.stop()
  })

  it('就地更新不新建行、锚点仍留在被合并事件的 run 里（F-601：续跑会话不漂到别的轮次）', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { paneKey: 'term-1' }, { runId: 'run-a' })
    await fake.eventSubscriptions[0].handler({
      paneKey: 'term-1',
      state: 'working',
      receivedAt: T0,
      sessionId: 'sess-A'
    })

    const launched = (await store.listEvents('T-1')).filter((event) => event.kind === 'launched')
    expect(launched.map((event) => event.runId)).toEqual(['run-a'])
    expect(launched[0].payload).toMatchObject({ paneKey: 'term-1', sessionId: 'sess-A' })
    // 别的 run 查不到这条；派发前的 transition（run_id NULL）也不在 run-a 里
    expect(await store.listEvents('T-1', { runId: 'run-b' })).toEqual([])
    expect((await store.listEvents('T-1', { runId: 'run-a' })).map((event) => event.kind)).toEqual([
      'launched'
    ])
    ctx.observer.stop()
  })

  it('没有 launched 记录（反查命中但派发未落库）：无处可挂，不崩不追加', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    // 不落 launched；用已存在任务的唯一可反查路径绕过 resolveAgentEventTaskId 很难，
    // 这里直接验证「反查不到任务 → 只计数」与「有 launched 但无 sessionId」两条主路径：
    await fake.eventSubscriptions[0].handler({
      paneKey: 'ghost',
      state: 'working',
      receivedAt: T0,
      sessionId: 'sess-X'
    })
    expect(
      (await store.listEvents('T-1')).filter((event) => event.kind === 'launched')
    ).toHaveLength(0)
    ctx.observer.stop()
  })
})

describe('fleet.diff 接线（F-401/F-402）', () => {
  it('注册的 handler 把 {taskId, page} 透传给 gitDiff.getDiff 并原样返回结果', async () => {
    const getDiff = vi.fn(async (task, options) => ({
      pages: 2,
      page: options.page,
      lines: 5,
      patch: 'diff...'
    }))
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store, gitDiff: { getDiff } })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    const handler = fake.handlers.get(REQUESTS.diff)
    const out = await handler({ taskId: 'T-1', page: 3 })
    expect(out).toEqual({ pages: 2, page: 3, lines: 5, patch: 'diff...' })
    expect(getDiff).toHaveBeenCalledTimes(1)
    expect(getDiff.mock.calls[0][0]).toMatchObject({ id: 'T-1' })
    expect(getDiff.mock.calls[0][1]).toEqual({ page: 3 })
    ctx.observer.stop()
  })

  it('缺 taskId / 任务不存在 → 清晰抛错（frame 侧行内提示）', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    const handler = fake.handlers.get(REQUESTS.diff)
    await expect(handler({})).rejects.toThrow(/fleet\.diff: taskId 必须是非空字符串/)
    await expect(handler({ taskId: '   ' })).rejects.toThrow(/taskId 必须是非空字符串/)
    await expect(handler({ taskId: 'T-99' })).rejects.toThrow(/fleet\.diff: 任务 T-99 不存在/)
    ctx.observer.stop()
  })

  it('默认 git-diff 模块：任务缺 worktreePath / 缺 base 时返回 {error}（不真跑 git）', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    const handler = fake.handlers.get(REQUESTS.diff)
    const noWorktree = await handler({ taskId: 'T-1', page: 1 })
    expect(typeof noWorktree.error).toBe('string')
    expect(noWorktree.error).toMatch(/worktreePath/)
    // 派发落了 worktreePath 但 base 为空：base 策略给清晰错误（不猜 HEAD~1）
    await store.appendEvent('T-1', 'launched', {
      runId: 'w1',
      paneKey: 'term-1',
      worktreePath: 'D:/wt/T-1'
    })
    await ctx.store.setTaskWorktree?.('T-1', {
      worktreePath: 'D:/wt/T-1',
      branch: 'agent/T-1',
      worktreeName: 'agent-T-1'
    })
    const noBase = await handler({ taskId: 'T-1', page: 1 })
    expect(typeof noBase.error).toBe('string')
    expect(noBase.error).toMatch(/base/)
    ctx.observer.stop()
  })
})

describe('fleet.recycle 接线（D50：唯一的破坏性面，默认干跑）', () => {
  it('input 原样交给注入的回收面；缺省 apply 由执行档自己判，接线层不擅自删东西', async () => {
    const recycle = vi.fn(async (input) => ({
      ok: true,
      apply: input.apply === true,
      items: []
    }))
    const { fake, ctx } = await boot({
      store: createInMemoryFleetStore(),
      recycleSurface: { recycle }
    })
    const handler = fake.handlers.get(REQUESTS.recycle)
    expect(await handler({})).toEqual({ ok: true, apply: false, items: [] })
    expect(recycle).toHaveBeenLastCalledWith({})
    expect(await handler({ apply: true, taskId: 'T-1', limit: 1 })).toMatchObject({ apply: true })
    expect(recycle).toHaveBeenLastCalledWith({ apply: true, taskId: 'T-1', limit: 1 })
    ctx.observer.stop()
  })

  it('未注入回收面时走真实现：空 store 出全零账目，不抛错（回收面报错不能崩在桥请求上）', async () => {
    const { fake, ctx } = await boot({ store: createInMemoryFleetStore() })
    const out = await fake.handlers.get(REQUESTS.recycle)({})
    expect(out.mode).toBe('dry-run')
    expect(out.items).toEqual([])
    expect(out.totals).toMatchObject({ rows: 0, considered: 0, candidates: 0, recycled: 0 })
    await expect(fake.handlers.get(REQUESTS.recycle)({ taskId: '  ' })).rejects.toThrow(
      /taskId 必须是非空字符串/
    )
    await expect(fake.handlers.get(REQUESTS.recycle)({ limit: 0 })).rejects.toThrow(
      /limit 必须是 ≥1 的整数/
    )
    ctx.observer.stop()
  })
})

describe('fleet.why 接线（F-602）', () => {
  it('决策链 = 时间线（intervention 标 source=intervention）新→旧排序，请求带 taskId 原样返回', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'w1', paneKey: 'term-1' })
    await store.recordIntervention('T-1', 'inject', { text: '先补回归' })
    const out = await fake.handlers.get(REQUESTS.why)({ taskId: 'T-1' })
    expect(out.taskId).toBe('T-1')
    expect(out.chain.length).toBeGreaterThanOrEqual(3)
    for (const entry of out.chain) {
      expect(Object.keys(entry).sort()).toEqual(['at', 'kind', 'source', 'text'])
      expect(['event', 'intervention', 'audit']).toContain(entry.source)
    }
    // 新→旧：最新的是 intervention（inject），kind 用 payload.kind
    expect(out.chain[0]).toMatchObject({ kind: 'inject', source: 'intervention' })
    // 最旧的是第一条 transition（createTask 本身不落事件）
    expect(out.chain.at(-1)).toMatchObject({ kind: 'transition', source: 'event' })
    await expect(fake.handlers.get(REQUESTS.why)({})).rejects.toThrow(
      /fleet\.why: taskId 必须是非空字符串/
    )
    await expect(fake.handlers.get(REQUESTS.why)({ taskId: 'T-99' })).rejects.toThrow(
      /fleet\.why: 任务 T-99 不存在/
    )
    ctx.observer.stop()
  })

  it('带 runId 时时间线收窄到该 run 的事件（F-601 事件可按 run 查询）；audit 无 run 归属仍按任务全量', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { paneKey: 'term-1' }, { runId: 'run-a' })
    await store.appendEvent('T-1', 'output', { text: '第一轮进度' }, { runId: 'run-a' })
    await store.appendEvent('T-1', 'output', { text: '第二轮进度' }, { runId: 'run-b' })
    await store.appendAudit('launch', { taskId: 'T-1', runId: 'run-a' })

    const scoped = await fake.handlers.get(REQUESTS.why)({ taskId: 'T-1', runId: 'run-a' })
    expect(
      scoped.chain.filter((entry) => entry.source === 'event').map((entry) => entry.kind)
    ).toEqual(['output', 'launched'])
    expect(JSON.stringify(scoped.chain)).not.toContain('第二轮进度') // run-b 不串进来
    expect(JSON.stringify(scoped.chain)).not.toContain('→ queued') // 派发前的 transition（无归属）也不在
    expect(scoped.chain.some((entry) => entry.source === 'audit')).toBe(true) // audit 层没有 run 列，保持任务全量

    // 不传 = 任务全时间线；空白 runId 同口径（不给拼出空条件把链清空的口子）
    const full = await fake.handlers.get(REQUESTS.why)({ taskId: 'T-1' })
    expect(full.chain.filter((entry) => entry.source === 'event')).toHaveLength(4)
    const blank = await fake.handlers.get(REQUESTS.why)({ taskId: 'T-1', runId: '  ' })
    expect(blank.chain.filter((entry) => entry.source === 'event')).toHaveLength(4)
    ctx.observer.stop()
  })

  it('store 有 listAudits 读通道时并入审计行（传 { taskId } + 按 detail.taskId 兜一层，source=audit），并截到 100 条', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    /** 读通道实收参数：SQLite 版靠它在 SQL 里过滤，不传等于把全局流往链里灌 */
    const seen = []
    // 150 条本任务的 audit → 只回 100 条（at 新→旧）；别的任务的 audit 不许串进来
    store.listAudits = async (options) => {
      seen.push(options)
      return [
        ...Array.from({ length: 150 }, (_, i) => ({
          kind: 'task.focused',
          detail: { taskId: 'T-1', terminalId: `term-${i}` },
          at: iso(T0 + i)
        })),
        { kind: 'task.focused', detail: { taskId: 'T-9', terminalId: 'ghost' }, at: iso(T0 + 999) }
      ]
    }
    const out = await fake.handlers.get(REQUESTS.why)({ taskId: 'T-1' })
    expect(seen).toEqual([{ taskId: 'T-1' }])
    expect(out.chain).toHaveLength(100)
    expect(out.chain.every((entry) => entry.source === 'audit')).toBe(true)
    expect(JSON.stringify(out.chain)).not.toContain('ghost')
    ctx.observer.stop()
  })

  it('内存 store 自带 listAudits：派发/护栏审计无需替身就进链（回退后端也能溯源）', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.appendAudit('launch', { taskId: 'T-1', runId: 'r-1' })
    await store.appendAudit('circuit_open', { taskId: 'T-9', runs: 3 })
    await store.appendAudit('usage.tui_unavailable', { reason: 'no sessions' })

    const out = await fake.handlers.get(REQUESTS.why)({ taskId: 'T-1' })
    expect(
      out.chain.filter((entry) => entry.source === 'audit').map((entry) => entry.kind)
    ).toEqual(['launch'])
    expect(out.chain.some((entry) => entry.kind === 'circuit_open')).toBe(false)
    expect(JSON.stringify(out.chain)).not.toContain('T-9')

    // 读通道本身与 sqlite 版同口径：不传 taskId 看全局流（含 worker 启动自己记的
    // scheduler.unavailable，落在尾部）、传了按归属过滤、最新优先
    const globalKinds = (await store.listAudits()).map((row) => row.kind)
    expect(globalKinds.slice(0, 3)).toEqual(['usage.tui_unavailable', 'circuit_open', 'launch'])
    expect(globalKinds).toContain('scheduler.unavailable')
    expect((await store.listAudits({ taskId: 'T-1' })).map((row) => row.kind)).toEqual(['launch'])
    ctx.observer.stop()
  })
})

describe('fleet.action focus 接线（F-503：withTerminalFocus 适配 host.call）', () => {
  it('action focus → orca.host.call("terminal.focus", {terminalId}) 被调、返回 {ok:true}、audit task.focused', async () => {
    const store = createInMemoryFleetStore()
    const { fake, ctx } = await boot({ store })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'w1', paneKey: 'term-1' })
    expect(await fake.handlers.get(REQUESTS.action)({ action: 'focus', taskId: 'T-1' })).toEqual({
      ok: true
    })
    expect(fake.orca.host.call).toHaveBeenCalledWith('terminal.focus', { terminalId: 'term-1' })
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.focused')
    expect((await store.getTask('T-1')).status).toBe('running')
    ctx.observer.stop()
  })

  it('host.has("terminal.focus") 为 false → OrcaHostUnsupportedMethodError 语义的错误', async () => {
    // 注意：has 必须在 activate 前改——orca-host 桥在构造时捕获 hasFn 引用
    const fake = fakeOrca()
    fake.orca.host.has = vi.fn(() => false)
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask('T-1', 'queued', { actor: 'test' })
    await store.transitionTask('T-1', 'running', { actor: 'test' })
    await store.appendEvent('T-1', 'launched', { runId: 'w1', paneKey: 'term-1' })
    await expect(
      fake.handlers.get(REQUESTS.action)({ action: 'focus', taskId: 'T-1' })
    ).rejects.toThrow(/terminal\.focus/)
    expect(fake.orca.host.call).not.toHaveBeenCalledWith('terminal.focus', expect.anything())
    ctx.observer.stop()
  })
})

describe('护栏钩子注册（F-305/F-304/F-302 波次 2 接线）', () => {
  it('orca.hooks 存在 → workspace.create.before / agent.prompt.before / agent.tool.before 各注册一个函数处理器', async () => {
    const fake = fakeOrca()
    const registrations = []
    fake.orca.hooks = { on: vi.fn((event, handler) => registrations.push({ event, handler })) }
    const ctx = await activate(fake.orca, {
      store: fakeStore(),
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    expect(registrations.map((r) => r.event).sort()).toEqual([
      'agent.prompt.before',
      'agent.tool.before',
      'workspace.create.before'
    ])
    expect(registrations.every((r) => typeof r.handler === 'function')).toBe(true)
    ctx.observer.stop()
  })

  it('orca.hooks 缺席（旧宿主）→ activate 照常成功，不抛错', async () => {
    const { ctx } = await boot({ store: fakeStore() })
    expect(ctx.observer).toBeTruthy()
    ctx.observer.stop()
  })

  it('钩子处理器抛错 → audit hooks.register_failed，activate 不崩', async () => {
    const fake = fakeOrca()
    fake.orca.hooks = {
      on: vi.fn(() => {
        throw new Error('宿主拒绝注册')
      })
    }
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    expect(store.__audits.map((a) => a.kind)).toContain('hooks.register_failed')
    ctx.observer.stop()
  })
})

/**
 * D10：可注入的 scheduler 模块加载器。loader 抛错/返回模块都由测试控制，
 * 不碰真实文件系统，也不依赖 Node 的失败导入是否被缓存。
 */
function schedulerModuleFixture() {
  return {
    createFleetScheduler(deps = {}) {
      return {
        deps,
        startCalled: false,
        start() {
          this.startCalled = true
        },
        stop() {},
        async handleAgentEvent() {
          return false
        }
      }
    }
  }
}

/** Node 的 ESM 模块解析失败（git 替换文件的瞬时窗口撞上动态 import 就是这种错误，审计 au 681）。 */
function moduleNotFound(
  message = "Cannot find module 'fleet-scheduler.mjs' imported from main.mjs"
) {
  return Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' })
}

describe('D10：scheduler 启动重试与运行期自愈', () => {
  it('第一次瞬时失败、第二次成功：不记 scheduler.unavailable，scheduler 可用，重试延时 300ms', async () => {
    let loads = 0
    const delays = []
    const fake = fakeOrca()
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      schedulerLoader: async () => {
        loads += 1
        if (loads === 1) {
          throw moduleNotFound()
        }
        return schedulerModuleFixture()
      },
      schedulerRetryDelay: async (ms) => {
        delays.push(ms)
      }
    })
    expect(ctx.scheduler).not.toBeNull()
    expect(ctx.scheduler.startCalled).toBe(true)
    expect(loads).toBe(2)
    expect(delays).toEqual([300])
    expect(store.__audits.some((entry) => entry.kind === 'scheduler.unavailable')).toBe(false)
    ctx.observer.stop()
  })

  it('三次瞬时失败：记 scheduler.unavailable（transient=true、attempts=3），两次重试各 300ms', async () => {
    const delays = []
    const fake = fakeOrca()
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      schedulerLoader: async () => {
        throw moduleNotFound()
      },
      schedulerRetryDelay: async (ms) => {
        delays.push(ms)
      }
    })
    expect(ctx.scheduler).toBeNull()
    expect(delays).toEqual([300, 300])
    const unavailable = store.__audits.filter((entry) => entry.kind === 'scheduler.unavailable')
    expect(unavailable).toHaveLength(1)
    expect(unavailable[0].detail).toMatchObject({ transient: true, attempts: 3 })
    ctx.observer.stop()
  })

  it('导出形状不对（缺 createFleetScheduler）：transient=false、attempts=1，不重试', async () => {
    let loads = 0
    const delays = []
    const fake = fakeOrca()
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      schedulerLoader: async () => {
        loads += 1
        return {}
      },
      schedulerRetryDelay: async (ms) => {
        delays.push(ms)
      }
    })
    expect(ctx.scheduler).toBeNull()
    expect(delays).toEqual([])
    expect(loads).toBeLessThan(3)
    const unavailable = store.__audits.filter((entry) => entry.kind === 'scheduler.unavailable')
    expect(unavailable).toHaveLength(1)
    expect(unavailable[0].detail).toMatchObject({ transient: false, attempts: 1 })
    ctx.observer.stop()
  })

  it('运行期自愈：启动三次失败后下个轮询周期加载成功 → scheduler.recovered（attempts/elapsedMs），护栏钩子不重复注册', async () => {
    let healthy = false
    const fake = fakeOrca()
    fake.orca.hooks = { on: vi.fn() }
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      schedulerLoader: async () => {
        if (!healthy) {
          throw moduleNotFound()
        }
        return schedulerModuleFixture()
      },
      schedulerRetryDelay: async () => {}
    })
    expect(ctx.scheduler).toBeNull()
    expect(store.__audits.some((entry) => entry.kind === 'scheduler.unavailable')).toBe(true)
    expect(store.__audits.some((entry) => entry.kind === 'scheduler.recovered')).toBe(false)
    expect(fake.orca.hooks.on).toHaveBeenCalledTimes(3)

    healthy = true
    await ctx.observer.pollNow()

    expect(ctx.scheduler).not.toBeNull()
    const recovered = store.__audits.filter((entry) => entry.kind === 'scheduler.recovered')
    expect(recovered).toHaveLength(1)
    expect(recovered[0].detail.attempts).toBeGreaterThanOrEqual(1)
    expect(recovered[0].detail.elapsedMs).toBeGreaterThanOrEqual(0)
    // 恢复补注册前先判重：仍是启动时的 3 条，不翻倍。
    expect(fake.orca.hooks.on).toHaveBeenCalledTimes(3)
    ctx.observer.stop()
  })
})

describe('D20：scheduler 自愈失败可诊断与停摆告警', () => {
  /** 启动即失败、运行期自愈也一直失败的接线。 */
  async function activateWithFailingScheduler(
    loader = async () => {
      throw moduleNotFound()
    }
  ) {
    const fake = fakeOrca()
    // F-756 之后「内容与上一帧相同就不发帧」：帧停发 ⇒ postState 不跑 ⇒ 帧驱动的自愈也不跑。
    // 这几条用例验的正是帧驱动那条通道，所以替身库里放一条任务、用例每轮改标题造出内容差。
    const store = fakeStore([
      {
        id: 'T-D20',
        title: '第 0 帧',
        projectId: 'default',
        status: 'queued',
        agentKind: 'qoder',
        updatedAt: '2026-12-08T13:25:08.000Z'
      }
    ])
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      schedulerLoader: loader,
      schedulerRetryDelay: async () => {}
    })
    return { fake, store, ctx }
  }

  it('自愈失败记 scheduler.recovery_failed {reason, attempts, elapsedMs}，同 reason 只记一条（不逐帧刷）', async () => {
    const { store, ctx } = await activateWithFailingScheduler()
    expect(ctx.scheduler).toBeNull()
    for (let frame = 0; frame < 5; frame += 1) {
      store.__tasks[0].title = `第 ${frame} 帧（F-756：内容有变才发得出帧）`
      await ctx.observer.pollNow()
    }
    const failed = store.__audits.filter((entry) => entry.kind === 'scheduler.recovery_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0].detail).toMatchObject({
      reason: expect.stringContaining('Cannot find module'),
      attempts: expect.any(Number),
      elapsedMs: expect.any(Number)
    })
    // 启动 3 次失败之后，自愈确实在尝试（attempts 在涨）。
    expect(failed[0].detail.attempts).toBeGreaterThan(3)
    expect(failed[0].detail.elapsedMs).toBeGreaterThanOrEqual(0)
    ctx.observer.stop()
  })

  it('reason 变化时再记一条：去重键是 reason，不是「每进程只记第一条」', async () => {
    let loads = 0
    const { store, ctx } = await activateWithFailingScheduler(async () => {
      loads += 1
      throw moduleNotFound(loads % 2 === 0 ? 'reason-even' : 'reason-odd')
    })
    for (let frame = 0; frame < 4; frame += 1) {
      store.__tasks[0].title = `第 ${frame} 帧（F-756：内容有变才发得出帧）`
      await ctx.observer.pollNow()
    }
    const reasons = store.__audits
      .filter((entry) => entry.kind === 'scheduler.recovery_failed')
      .map((entry) => entry.detail.reason)
    expect(new Set(reasons)).toEqual(new Set(['reason-even', 'reason-odd']))
    expect(reasons.length).toBeLessThanOrEqual(2)
    ctx.observer.stop()
  })

  it('连续 ≥3 帧自愈失败 → 经 notifications.show 发一条停摆告警（含「重启插件」），并记 recovery_stalled，不重复发', async () => {
    const { fake, store, ctx } = await activateWithFailingScheduler()
    for (let frame = 0; frame < 6; frame += 1) {
      store.__tasks[0].title = `第 ${frame} 帧（F-756：内容有变才发得出帧）`
      await ctx.observer.pollNow()
    }
    const shown = fake.orca.host.call.mock.calls.filter(
      ([method]) => method === 'notifications.show'
    )
    expect(shown).toHaveLength(1)
    expect(shown[0][1].title).toMatch(/调度器不可用/)
    expect(shown[0][1].body).toMatch(/重启插件/)
    const stalled = store.__audits.filter((entry) => entry.kind === 'scheduler.recovery_stalled')
    expect(stalled).toHaveLength(1)
    expect(stalled[0].detail).toMatchObject({
      reason: expect.stringContaining('Cannot find module'),
      failures: 3
    })
    ctx.observer.stop()
  })

  it('帧停发时独立定时器仍能完成自愈：不调 pollNow 也记 scheduler.recovered', async () => {
    let healthy = false
    let loads = 0
    const fake = fakeOrca()
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      schedulerRecoveryIntervalMs: 5,
      schedulerLoader: async () => {
        loads += 1
        if (!healthy) {
          throw moduleNotFound()
        }
        return schedulerModuleFixture()
      },
      schedulerRetryDelay: async () => {}
    })
    expect(ctx.scheduler).toBeNull()
    // 等首次帧驱动的自愈尝试确实跑过（此刻 healthy 仍为 false，它必然失败）。
    await vi.waitFor(() => expect(loads).toBeGreaterThanOrEqual(4))
    ctx.observer.stop()
    healthy = true
    await vi.waitFor(() => expect(ctx.scheduler).not.toBeNull(), { timeout: 2000 })
    const recovered = store.__audits.filter((entry) => entry.kind === 'scheduler.recovered')
    expect(recovered).toHaveLength(1)
  })
})

describe('resolveDbPath', () => {
  /** @param {string} p 路径按 / 与 \ 归一后断言段，避免 Windows 分隔符差异。 */
  const segments = (p) => p.split(/[\\/]/)
  const endsWithFile = (p) => p.split(/[\\/]/).at(-1) === 'fleet.db'

  it('FLEET_CONSOLE_DATA_DIR 优先', () => {
    const p = resolveDbPath({ FLEET_CONSOLE_DATA_DIR: '/tmp/fleet' })
    expect(endsWithFile(p)).toBe(true)
    expect(segments(p)).toContain('tmp')
    expect(segments(p)).toContain('fleet')
  })

  it('否则用 ORCA_USER_DATA_PATH/plugins-data/fleet-console（storage 无路径 API 的结论）', () => {
    const p = resolveDbPath({ ORCA_USER_DATA_PATH: 'C:\\Users\\ada\\AppData\\Roaming\\orca' })
    expect(segments(p)).toContain('plugins-data')
    expect(segments(p)).toContain('fleet-console')
    expect(endsWithFile(p)).toBe(true)
  })

  it('都没有时落到系统临时目录', () => {
    const p = resolveDbPath({})
    expect(segments(p)).toContain('fleet-console')
    expect(endsWithFile(p)).toBe(true)
  })

  it('G6.3：配置通道的 dataDir 优先于 FLEET_CONSOLE_DATA_DIR', () => {
    const p = resolveDbPath({ FLEET_CONSOLE_DATA_DIR: '/tmp/env-fleet' }, '/tmp/setting-fleet')
    expect(endsWithFile(p)).toBe(true)
    expect(segments(p)).toContain('setting-fleet')
    expect(segments(p)).not.toContain('env-fleet')
  })
})

describe('G6.3 readWorkerConfig / activate 配置通道', () => {
  it('settings 优先于 storage；非法形状一律当没配；通道抛错继续往下走', async () => {
    const orca = {
      settings: {
        get: vi.fn(async (key) => (key === DATA_DIR_STORAGE_KEY ? 'C:/from-settings' : undefined))
      },
      storage: {
        get: vi.fn(async (key) => {
          if (key === DATA_DIR_STORAGE_KEY) return 'C:/from-storage'
          if (key === HEADLESS_MODEL_STORAGE_KEY) return 'Qwen4-Max'
          if (key === DISPATCH_FAILURE_WINDOW_STORAGE_KEY) return 15_000
          return undefined
        })
      }
    }
    expect(await readWorkerConfig(orca)).toEqual({
      dataDir: 'C:/from-settings',
      headlessModel: 'Qwen4-Max',
      dispatchFailureWindowMs: 15_000
    })
    expect(orca.storage.get).not.toHaveBeenCalledWith(DATA_DIR_STORAGE_KEY)

    const bad = {
      settings: {
        get: vi.fn(async () => {
          throw new Error('boom')
        })
      },
      storage: {
        get: vi.fn(async (key) => {
          if (key === DATA_DIR_STORAGE_KEY) return 42
          if (key === HEADLESS_MODEL_STORAGE_KEY) return true
          if (key === DISPATCH_FAILURE_WINDOW_STORAGE_KEY) return { ms: 1 }
          return undefined
        })
      }
    }
    expect(await readWorkerConfig(bad)).toEqual({})
  })

  it('activate 实际采用 storage 的 dbDir / headlessModel / dispatchFailureWindowMs；非法值回落默认', async () => {
    const fake = fakeOrca()
    fake.orca.storage.get = vi.fn(async (key) => {
      if (key === DATA_DIR_STORAGE_KEY) return 'C:/tmp/g63-fleet'
      if (key === HEADLESS_MODEL_STORAGE_KEY) return 'Qwen4-Max'
      if (key === DISPATCH_FAILURE_WINDOW_STORAGE_KEY) return 12_345
      return undefined
    })
    const ctx = await activate(fake.orca, {
      store: fakeStore(),
      schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
      pollIntervalMs: 3_600_000
    })
    expect(ctx.scheduler.deps.config.headlessModel).toBe('Qwen4-Max')
    expect(ctx.scheduler.deps.config.dispatchFailureWindowMs).toBe(12_345)
    const started = ctx.store.__audits.find((entry) => entry.kind === WORKER_STARTED_AUDIT_KIND)
    expect(started.detail.dbPath.split(/[\\/]/)).toContain('g63-fleet')
    ctx.scheduler.stop()
    ctx.observer.stop()

    const fake2 = fakeOrca()
    fake2.orca.storage.get = vi.fn(async (key) => {
      if (key === HEADLESS_MODEL_STORAGE_KEY) return 'Bad; Remove-Item /'
      if (key === DISPATCH_FAILURE_WINDOW_STORAGE_KEY) return Number.NaN
      return undefined
    })
    const ctx2 = await activate(fake2.orca, {
      store: fakeStore(),
      schedulerModuleUrl: new URL('./fixtures/fake-scheduler.mjs', import.meta.url),
      pollIntervalMs: 3_600_000
    })
    expect(ctx2.scheduler.deps.config.headlessModel).toBe('Efficient')
    expect(ctx2.scheduler.deps.config.dispatchFailureWindowMs).toBe(60_000)
    ctx2.scheduler.stop()
    ctx2.observer.stop()
  })
})

describe('resolveDispatchFailureWindowMs', () => {
  it('默认 60000；FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS 覆盖；非法值回默认', () => {
    expect(resolveDispatchFailureWindowMs({})).toBe(60_000)
    expect(
      resolveDispatchFailureWindowMs({ FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS: '15000' })
    ).toBe(15_000)
    expect(
      resolveDispatchFailureWindowMs({ FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS: 'abc' })
    ).toBe(60_000)
  })

  it('0 / 负数原样返回（表示关闭检测）；overrides 优先于环境变量', () => {
    expect(resolveDispatchFailureWindowMs({ FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS: '0' })).toBe(
      0
    )
    expect(resolveDispatchFailureWindowMs({ FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS: '-1' })).toBe(
      -1
    )
    expect(resolveDispatchFailureWindowMs({}, 3_000)).toBe(3_000)
    expect(
      resolveDispatchFailureWindowMs({ FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS: '15000' }, 0)
    ).toBe(0)
  })

  it('G6.3：settings/storage 通道优先于 env，overrides 优先于通道', () => {
    expect(
      resolveDispatchFailureWindowMs(
        { FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS: '15000' },
        undefined,
        30_000
      )
    ).toBe(30_000)
    expect(resolveDispatchFailureWindowMs({}, undefined, 0)).toBe(0)
    expect(resolveDispatchFailureWindowMs({}, 5_000, 30_000)).toBe(5_000)
  })
})

describe('resolveHeadlessModelDecision', () => {
  it('未设回落默认 Efficient 且不交代；环境变量覆盖；overrides 优先于环境变量', () => {
    // 未设 = 正常配置状态，rejected:null / reason:null → activate 不记审计（每轮启动刷一行没有意义）。
    expect(resolveHeadlessModelDecision({})).toEqual({
      model: 'Efficient',
      rejected: null,
      reason: null
    })
    expect(
      resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: 'DeepSeek-Flash' })
    ).toEqual({ model: 'DeepSeek-Flash', rejected: null, reason: null })
    expect(
      resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: 'DeepSeek-Flash' }, 'Qwen4-Max')
    ).toEqual({ model: 'Qwen4-Max', rejected: null, reason: null })
  })

  it('G6.3：settings/storage 通道的模型档位优先于 env，overrides 优先于通道；脏值照旧拒绝并交代', () => {
    expect(
      resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: 'DeepSeek-Flash' }, undefined, 'Qwen4-Max')
    ).toEqual({ model: 'Qwen4-Max', rejected: null, reason: null })
    expect(
      resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: 'DeepSeek-Flash' }, 'Auto', 'Qwen4-Max')
    ).toEqual({ model: 'Auto', rejected: null, reason: null })
    expect(resolveHeadlessModelDecision({}, undefined, 'Bad; Remove-Item /')).toEqual({
      model: 'Efficient',
      rejected: 'Bad; Remove-Item /',
      reason: 'shape'
    })
  })

  // D35：显式空值与未设要分开——前者是「有人配过但配空了」，落到审计里才查得到。
  it('D35：显式空串回落 Efficient 并以 reason:empty 交代（与形态不合法分开）', () => {
    expect(resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: '' })).toEqual({
      model: 'Efficient',
      rejected: '',
      reason: 'empty'
    })
    expect(
      resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: 'DeepSeek-Flash' }, '')
    ).toEqual({ model: 'Efficient', rejected: '', reason: 'empty' })
  })

  // D33：值来自进程环境，却按裸 token 拼进交给 shell 的一行命令（且带 bypass_permissions）。
  it('D33：含 shell 元字符的覆盖值被拒 → 回落 Efficient，脏值原样交回 rejected、reason 标形态', () => {
    for (const dirty of [
      'Efficient; Remove-Item /',
      'Efficient $(whoami)',
      'Efficient `id`',
      'Efficient "x"',
      "Efficient 'x'",
      'Efficient & calc.exe',
      'Efficient | Out-Host',
      'Efficient\nAuto',
      'Efficient\\',
      ' Efficient'
    ]) {
      const got = resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: dirty })
      expect(got).toEqual({ model: 'Efficient', rejected: dirty, reason: 'shape' })
    }
  })

  // D35：以 - 开头的值过得了旧字符类，却会被 CLI 当成新旗标吃掉 -m 的参数位。
  it('D35：以 - 开头的旗标值一律按形态不合法拒绝', () => {
    for (const dirty of ['-m', '-/evil', '--output-format=json', '-', '--max-turns=1']) {
      expect(resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: dirty })).toEqual({
        model: 'Efficient',
        rejected: dirty,
        reason: 'shape'
      })
    }
  })

  it('D33：合法档位形态一律放行（字母数字与 . _ - : /，连字符只在中间）', () => {
    for (const ok of [
      'Efficient',
      'Auto',
      'DeepSeek-Flash',
      'Qwen4-Max',
      'qwen3:32b',
      'vendor/model.v1_x',
      'ns/model:tag'
    ]) {
      expect(resolveHeadlessModelDecision({ FLEET_CONSOLE_HEADLESS_MODEL: ok })).toEqual({
        model: ok,
        rejected: null,
        reason: null
      })
    }
  })
})

describe('summarizeHeadlessModelRejection（D35 拒值摘要）', () => {
  it('长度照原值、preview 只留安全字符并截到 24', () => {
    expect(summarizeHeadlessModelRejection('a;b')).toEqual({
      length: 3,
      preview: 'a?b',
      maskedCount: 1,
      truncated: false
    })
    expect(summarizeHeadlessModelRejection('')).toEqual({
      length: 0,
      preview: '',
      maskedCount: 0,
      truncated: false
    })
    // 引号/反引号/分号/空格全部掩掉，字母数字与 . _ - : / 保留——够看出形状，不够回放。
    expect(summarizeHeadlessModelRejection('`id`; $(x)')).toEqual({
      length: 10,
      preview: '?id?????x?',
      maskedCount: 7,
      truncated: false
    })
    const long = 'A'.repeat(40)
    expect(summarizeHeadlessModelRejection(long)).toEqual({
      length: 40,
      preview: 'A'.repeat(24),
      maskedCount: 0,
      truncated: true
    })
    expect(summarizeHeadlessModelRejection(undefined)).toEqual({
      length: 0,
      preview: '',
      maskedCount: 0,
      truncated: false
    })
  })
})

describe('D34：worker 生命周期在持久面可见（worker.started / worker.stopped）', () => {
  it('activate 落恰好一条 worker.started，detail 带 pid/node/storeKind/dbPath', async () => {
    const { ctx } = await boot({ dbPath: 'C:/tmp/fleet-lifecycle/fleet.db' })
    const started = ctx.store.__audits.filter((entry) => entry.kind === WORKER_STARTED_AUDIT_KIND)
    expect(started).toHaveLength(1)
    expect(started[0].detail).toEqual({
      pid: process.pid,
      node: process.version,
      storeKind: 'injected',
      dbPath: 'C:/tmp/fleet-lifecycle/fleet.db'
    })
    ctx.observer.stop()
  })

  it('deactivate 落恰好一条 worker.stopped（pid/storeKind/uptimeSec/at），二次调用不再刷', async () => {
    const { ctx } = await boot()
    await deactivate()
    const stopped = ctx.store.__audits.filter((entry) => entry.kind === WORKER_STOPPED_AUDIT_KIND)
    expect(stopped).toHaveLength(1)
    const detail = stopped[0].detail
    expect(detail.pid).toBe(process.pid)
    expect(detail.storeKind).toBe('injected')
    expect(typeof detail.uptimeSec).toBe('number')
    expect(detail.uptimeSec).toBeGreaterThanOrEqual(0)
    expect(Number.isNaN(Date.parse(detail.at))).toBe(false)
    await deactivate()
    expect(ctx.store.__audits.filter((e) => e.kind === WORKER_STOPPED_AUDIT_KIND)).toHaveLength(1)
    ctx.observer.stop()
  })

  // 宿主只等 2 秒，且把 deactivate 的抛错记成宿主侧硬杀——收尾必须先释放句柄再写审计。
  it('deactivate 绝不抛错：审计口与清理句柄都故意抛错时仍静默，本轮句柄照清', async () => {
    const stopped = []
    const observer = {
      start: () => {},
      stop: () => {
        stopped.push('observer')
        throw new Error('observer.stop 炸')
      },
      emit: () => {},
      snapshot: async () => ({ revision: 0, tasks: [], projects: [], globalCap: 8 })
    }
    const store = fakeStore()
    store.appendAudit = async () => {
      throw new Error('审计库只读')
    }
    const fake = fakeOrca()
    const ctx = await activate(fake.orca, {
      store,
      observer,
      schedulerModuleUrl: MISSING_MODULE_URL,
      schedulerRetryDelay: async () => {},
      pollIntervalMs: 3_600_000
    })
    await expect(deactivate()).resolves.toBeUndefined()
    expect(stopped).toEqual(['observer'])
    // 审计口全程抛错：started 与 stopped 都没落库，但既不崩也不留半条脏行。
    expect(ctx.store.__audits).toEqual([])
  })

  // 宿主没 activate 过就调 deactivate（旧 worker / 单测复位）——必须安静返回。
  it('deactivate 在没有在飞轮次时是 no-op（不凭空造审计）', async () => {
    await expect(deactivate()).resolves.toBeUndefined()
  })

  // 回收定时器才是 deactivate 的本职：只记审计不清句柄等于把空转的 tick 留给已死的 worker。
  it('deactivate 清掉本轮所有定时器句柄（fake timers 下无残留）', async () => {
    vi.useFakeTimers()
    try {
      const { ctx } = await boot({ schedulerRetryDelay: async () => {} })
      // observer 轮询 + scheduler 自愈重试 + 首帧兜底，至少三条在飞。
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await deactivate()
      expect(vi.getTimerCount()).toBe(0)
      expect(ctx.store.__audits.some((entry) => entry.kind === WORKER_STOPPED_AUDIT_KIND)).toBe(
        true
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('main.mjs 的默认导出与具名 deactivate 同时存在（具名 activate 宿主永不调用）', async () => {
    const mod = await import('../main.mjs')
    expect(typeof mod.default).toBe('function')
    expect(typeof mod.deactivate).toBe('function')
    // kind 名是真机 grep 的口径，测试与文档按常量名对账。
    expect(WORKER_STARTED_AUDIT_KIND).toBe('worker.started')
    expect(WORKER_STOPPED_AUDIT_KIND).toBe('worker.stopped')
    expect(HEADLESS_MODEL_REJECTED_AUDIT_KIND).toBe('config.headless_model_rejected')
  })
})

describe('createInMemoryFleetStore（兜底实现契约）', () => {
  it('createTask → transitionTask 状态机校验 → claimNextQueued 认领', async () => {
    const store = createInMemoryFleetStore()
    await store.open()
    const task = await store.createTask({
      title: 'T',
      prompt: 'p',
      projectId: 'alpha',
      idempotencyKey: 'k1'
    })
    expect(task.id).toBe('T-1')
    expect(task.status).toBe('pending_approval')
    // 幂等：同 idempotencyKey 返回原任务。
    const again = await store.createTask({ title: 'T', prompt: 'p', idempotencyKey: 'k1' })
    expect(again.id).toBe('T-1')

    await store.transitionTask(task.id, 'queued', { actor: 'test' })
    await expect(store.transitionTask(task.id, 'done')).rejects.toThrow(/非法迁移/)
    const claimed = await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    expect(claimed.id).toBe('T-1')
    expect(claimed.status).toBe('running')
    expect(claimed.startedAt).toBeTruthy()
    expect((await store.countActive('alpha')).active).toBe(1)
    expect(await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })).toBeNull()

    await store.updateUsage(task.id, { turns: 4 })
    await store.updateUsage(task.id, { tokens: 900 })
    expect(await store.getUsage(task.id)).toEqual({ turns: 4, tokens: 900 })

    await store.appendEvent(task.id, 'output', { text: '进度' })
    const events = await store.listEvents(task.id)
    expect(events.at(-1).kind).toBe('output')
    expect(events.at(-1).payload).toEqual({ text: '进度' })
    await store.close()
  })

  it('updateUsage 增量累加（对齐 sqlite 版 COALESCE+?；F-302 护栏回合计数依赖此语义）', async () => {
    const store = createInMemoryFleetStore()
    await store.open()
    const task = await store.createTask({ title: 'T', prompt: 'p' })
    await store.updateUsage(task.id, { turns: 1 })
    await store.updateUsage(task.id, { turns: 1 })
    await store.updateUsage(task.id, { turns: 1, tokens: 50 })
    expect(await store.getUsage(task.id)).toEqual({ turns: 3, tokens: 50 })
    await store.updateUsage(task.id, { tokens: null })
    expect(await store.getUsage(task.id)).toEqual({ turns: 3, tokens: 50 })
    await expect(store.updateUsage(task.id, { turns: Number.NaN })).rejects.toThrow(/有限数字/)
  })

  it('G6.5：内存 store 时间戳对齐 SQLite——queued 清空、running 记新 startedAt、done/failed 记 finishedAt', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      const store = createInMemoryFleetStore()
      await store.open()
      const task = await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
      await store.transitionTask(task.id, 'queued', { actor: 'test' })
      expect((await store.getTask(task.id)).startedAt).toBeNull()
      expect((await store.getTask(task.id)).finishedAt).toBeNull()

      vi.setSystemTime(new Date('2026-01-01T00:00:10.000Z'))
      const claimed = await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
      expect(claimed.startedAt).toBe('2026-01-01T00:00:10.000Z')
      expect(claimed.finishedAt).toBeNull()

      await store.transitionTask(task.id, 'wait_review', { actor: 'test' })
      expect((await store.getTask(task.id)).finishedAt).toBeNull()

      // 再入队：两个时间戳都清空，重跑时 startedAt 记新时刻而不是沿用首轮。
      vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'))
      await store.transitionTask(task.id, 'queued', { actor: 'test' })
      const requeued = await store.getTask(task.id)
      expect(requeued.startedAt).toBeNull()
      expect(requeued.finishedAt).toBeNull()

      vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'))
      const claimed2 = await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
      expect(claimed2.startedAt).toBe('2026-01-01T00:02:00.000Z')
      await store.transitionTask(task.id, 'failed', { actor: 'test', reason: 'x' })
      const failed = await store.getTask(task.id)
      expect(failed.startedAt).toBe('2026-01-01T00:02:00.000Z')
      expect(failed.finishedAt).toBe('2026-01-01T00:02:00.000Z')

      // done 同样落 finishedAt，且不覆盖本回合 startedAt。
      const other = await store.createTask({ title: 'T2', prompt: 'p', projectId: 'alpha' })
      await store.transitionTask(other.id, 'queued', { actor: 'test' })
      vi.setSystemTime(new Date('2026-01-01T00:03:00.000Z'))
      const claimed3 = await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
      expect(claimed3.id).toBe(other.id)
      expect(claimed3.startedAt).toBe('2026-01-01T00:03:00.000Z')
      vi.setSystemTime(new Date('2026-01-01T00:04:00.000Z'))
      await store.transitionTask(other.id, 'wait_review', { actor: 'test' })
      await store.transitionTask(other.id, 'done', { actor: 'test' })
      const done = await store.getTask(other.id)
      expect(done.startedAt).toBe('2026-01-01T00:03:00.000Z')
      expect(done.finishedAt).toBe('2026-01-01T00:04:00.000Z')
      await store.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('claimNextQueued 依赖门控（F-106 对齐 sqlite v3）：上游未 done 跳过、done 后认领、阻塞不顶死后来者', async () => {
    const store = createInMemoryFleetStore()
    await store.open()
    const a = await store.createTask({ title: 'A', prompt: 'p', projectId: 'alpha' })
    const b = await store.createTask({
      title: 'B',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: [a.id]
    })
    expect((await store.getTask(b.id)).dependsOn).toEqual([a.id])
    expect((await store.getTask(b.id)).parentTaskId).toBeNull()
    await store.transitionTask(a.id, 'queued', { actor: 'test' })
    await store.transitionTask(a.id, 'running', { actor: 'test' })
    await store.transitionTask(b.id, 'queued', { actor: 'test' })
    // a 还在 running → b 依赖未满足，队列里只有 b 时无人可领。
    expect(await store.claimNextQueued({ projectLimit: 3, globalLimit: 8 })).toBeNull()
    expect((await store.getTask(b.id)).status).toBe('queued')
    // a done → b 满足。
    await store.transitionTask(a.id, 'wait_review', { actor: 'test' })
    await store.transitionTask(a.id, 'done', { actor: 'test' })
    const claimed = await store.claimNextQueued({ projectLimit: 3, globalLimit: 8 })
    expect(claimed.id).toBe(b.id)
  })

  it('claimNextQueued：队首阻塞不顶死后入队的无依赖任务（F-106 与 sqlite 同口径）', async () => {
    const s2 = createInMemoryFleetStore()
    await s2.open()
    const up = await s2.createTask({ title: 'up', prompt: 'p', projectId: 'alpha' })
    const free = await s2.createTask({ title: 'free', prompt: 'p', projectId: 'alpha' })
    const blocked = await s2.createTask({
      title: 'blocked',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: [up.id]
    })
    await s2.transitionTask(blocked.id, 'queued', { actor: 'test' })
    await s2.transitionTask(free.id, 'queued', { actor: 'test' })
    // up 停在 pending_approval（非 done）。内存版认领序 = 入队序倒转 → blocked 在队首：
    // 无门控时它会被错误认领（本测试 fail），有门控则跳过、free 被认领。
    const got = await s2.claimNextQueued({ projectLimit: 3, globalLimit: 8 })
    expect(got.id).toBe(free.id)
    expect((await s2.getTask(blocked.id)).status).toBe('queued')
  })

  // ── githubTokenProvider 接线（main.mjs → orca.secrets.get('github_token')）────────
  // 只测 skip 路径（缺 worktreePath / 缺 token 都发生在触 git/网络之前），不会真连。

  async function bootDeepTutor(secretsGet) {
    const fake = fakeOrca({
      workspaces: [
        {
          id: 'w1',
          kind: 'worktree',
          name: 'agent-T-1',
          project: 'DeepTutor',
          projectId: 'DeepTutor',
          branch: 'agent/T-1',
          hostId: 'local'
        }
      ]
    })
    fake.orca.secrets.get = secretsGet
    const store = createInMemoryFleetStore()
    const ctx = await activate(fake.orca, {
      store,
      schedulerModuleUrl: MISSING_MODULE_URL,
      pollIntervalMs: 3_600_000
    })
    await ctx.observer.pollNow()
    const createTask = fake.handlers.get(REQUESTS.createTask)
    await createTask({ title: '修复派发竞态 #12', prompt: '把竞态修掉', projectId: 'DeepTutor' })
    await fake.handlers.get(REQUESTS.action)({ action: 'approve', taskId: 'T-1' })
    await ctx.store.transitionTask('T-1', 'running', { actor: 'test' })
    await ctx.store.transitionTask('T-1', 'wait_review', { actor: 'test' })
    return { fake, ctx, action: fake.handlers.get(REQUESTS.action) }
  }

  it('githubTokenProvider：approve wait_review→done 读 secrets.github_token；缺 worktreePath 记 pr.skipped 不触 git', async () => {
    const secretsGet = vi.fn(async (key) =>
      key === 'github_token' ? 'ghs_wiring_test_token' : null
    )
    const { fake, ctx, action } = await bootDeepTutor(secretsGet)
    const out = await action({ action: 'approve', taskId: 'T-1' })
    expect(out.ok).toBe(true)
    expect(secretsGet).toHaveBeenCalledWith('github_token')
    expect(out.prError).toMatch(/worktreePath/)
    expect((await ctx.store.getTask('T-1')).status).toBe('done')
    const audits = ctx.store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('pr.skipped')
    expect(JSON.stringify(audits)).not.toContain('ghs_wiring_test_token')
    ctx.observer.stop()
  })

  it('githubTokenProvider：secrets 读取抛错按缺失处理，记 pr.skipped（reason 提 token 缺失）', async () => {
    const secretsGet = vi.fn(async () => {
      throw new Error('secrets host 不可用')
    })
    const { ctx, action } = await bootDeepTutor(secretsGet)
    const out = await action({ action: 'approve', taskId: 'T-1' })
    expect(out.ok).toBe(true)
    expect(out.prError).toMatch(/token 缺失/)
    expect(ctx.store.__audits().map((entry) => entry.kind)).toContain('pr.skipped')
    ctx.observer.stop()
  })
})

describe('T-149 接线：自动抢救端口交给调度器（不新增请求面）', () => {
  it('activate 造出的端口进 scheduler deps，且只在证据确凿时才可能动手', async () => {
    const salvageCalls = []
    const fake = fakeOrca()
    const store = fakeStore()
    const ctx = await activate(fake.orca, {
      store,
      pollIntervalMs: 3_600_000,
      salvager: {
        async salvage(input) {
          salvageCalls.push(input)
          return { committed: true, commit: 'dead108', dirty: { total: 1 } }
        }
      },
      schedulerLoader: async () => schedulerModuleFixture()
    })

    const port = ctx.scheduler.deps.autoSalvage
    expect(typeof port?.maybeSalvageOnTurnExhaustion).toBe('function')

    const task = await store.createTask({ title: '回合耗尽', projectId: 'p1' })
    task.worktreePath = '/tmp/fleet/wt/does-not-exist'
    await store.appendEvent(task.id, 'launched', { runId: 'ws-1' })

    // 没有 D19 证据 → 一根手指都不碰（这条线保证「没证据」与「有证据」长得不一样）。
    await expect(
      port.maybeSalvageOnTurnExhaustion(task, { terminal_reason: 'timeout' })
    ).resolves.toMatchObject({ skipped: true, reason: 'not_turn_exhaustion' })
    // 证据确凿但工作树读不到（被回收了 / 路径不存在）→ 保守收手，绝不自己 spawn 写命令。
    await expect(
      port.maybeSalvageOnTurnExhaustion(task, { subtype: 'error_max_turns' })
    ).resolves.toMatchObject({ skipped: true, reason: 'probe_unavailable' })
    expect(salvageCalls).toHaveLength(0)
    expect((await store.listEvents(task.id)).filter((e) => e.kind === 'salvage')).toHaveLength(0)
    ctx.observer.stop()
  })
})
