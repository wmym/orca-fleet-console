// worker/host/task-actions.mjs 单测：fleet.createTask 校验矩阵 + 各 action 的状态迁移、
// intervention/audit 落库、inject/answer 的终端定位与错误文案、markSeen。
// store 用 main.mjs 的内存兜底实现（真实状态机 + recordIntervention/appendAudit），
// host/observer 用 fake（只实现 task-actions 触碰的最小面）。

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createInMemoryFleetStore } from '../main.mjs'
import { createFleetStore } from '../store/fleet-store.mjs'
import { recycleHint } from '../surface/cleanup.mjs'
import { fleetDispatchPromptPath } from './orca-runner.mjs'
import {
  ACTION_PAYLOAD_KEYS,
  ACTION_TEXT_MAX,
  ACTION_TOP_LEVEL_KEYS,
  BRIEF_MAX_BYTES,
  CREATE_AGENT_KINDS,
  DEFAULT_CREATE_AGENT_KIND,
  HEAD_BRANCH_SOURCES,
  KNOWN_ACTIONS,
  MERGE_PENDING_EVENT_KIND,
  PR_SKIP_CODES,
  SALVAGE_EVENT_KIND,
  createTaskActions,
  deriveIdempotencyKey,
  resolvePrHeadBranch
} from './task-actions.mjs'
import { PR_MAP_KV_KEY } from './pr-map.mjs'

/** fake host：task-actions 用 terminal.sendText（inject/answer）与 terminal.focus（F-503 聚焦）。 */
function fakeHost() {
  return {
    terminal: {
      sendText: vi.fn(async () => ({ accepted: true })),
      focus: vi.fn(async () => ({ focused: true }))
    }
  }
}

/**
 * fake observer：snapshot（项目集合来源）/ emit（推送计数）/ clearSeen（markSeen）。
 * @param {{ projects?: string[] }} [opts]
 */
function fakeObserver(opts = {}) {
  let projects = opts.projects ?? ['alpha']
  return {
    emit: vi.fn(async () => ({ posted: true, revision: 3 })),
    clearSeen: vi.fn(),
    snapshot: vi.fn(async () => ({
      revision: 2,
      tasks: [],
      projects: projects.map((id) => ({ id, name: id, active: 0, limit: 3 }))
    })),
    /** 测试中途改项目集合（模拟 workspace.list 轮询结果变化）。 */
    __setProjects(ids) {
      projects = ids
    }
  }
}

/** 组装：内存 store + fake host/observer + actions（opts.deps 透传 createTaskActions，PR 通道测试用；opts.host 覆盖 host；opts.store 注入外部 store）。 */
async function setup(opts = {}) {
  const store = opts.store ?? createInMemoryFleetStore()
  await store.open()
  const host = opts.host ?? fakeHost()
  const observer = fakeObserver(opts)
  const actions = createTaskActions({ store, observer, host, ...(opts.deps ?? {}) })
  return { store, host, observer, actions }
}

/**
 * 同 setup()，但换掉默认的内存 store（F-106 真库端到端用 sqlite store 验调度门控）。
 * @param {ReturnType<typeof createFleetStore> extends Promise<infer S> ? S : any} store
 */
function setupWith(store, opts = {}) {
  return setup({ ...opts, store })
}

/**
 * 给内存 store 挂上 PR 通道依赖的「并行智能体正在落地」的面：
 * getTask 返回带 worktreePath 的行、setTaskReview spy（签名固定 setTaskReview(taskId, patch)）。
 * @param {ReturnType<typeof createInMemoryFleetStore>} store
 * @param {{ worktreePath?: string }} [opts]
 */
function withPrSupport(store, opts = {}) {
  const baseGetTask = store.getTask.bind(store)
  store.getTask = async (taskId) => {
    const row = await baseGetTask(taskId)
    return row ? { ...row, worktreePath: opts.worktreePath ?? 'D:/wt/DeepTutor-agent' } : null
  }
  store.setTaskReview = vi.fn(async () => ({}))
  return store
}

/**
 * D45：给内存 store 挂上 KV 通道（真库有 kv 表，兜底实现没有 ⇒ 生效映射只剩源码默认）。
 * **必须**在 createTaskActions 之前挂：pr-map 在构造期判定 kv 可用性。
 * @param {ReturnType<typeof createInMemoryFleetStore>} store
 * @param {Record<string, unknown>} [initial]
 */
function attachKv(store, initial = {}) {
  const kv = new Map(Object.entries(initial))
  store.kvGet = async (key) => (kv.has(key) ? JSON.parse(JSON.stringify(kv.get(key))) : null)
  store.kvSet = async (key, value) => {
    kv.set(key, value)
  }
  store.__kv = kv
  return kv
}

/** 种一个任务并推到 running + 落一条 launched 事件（模拟 scheduler dispatch）。 */
async function seedRunningTask(
  store,
  { runId = 'w1', paneKey = 'term-1', projectId = 'alpha' } = {}
) {
  const row = await store.createTask({ title: '派发任务', prompt: '干活', projectId })
  await store.transitionTask(row.id, 'queued', { actor: 'test' })
  await store.transitionTask(row.id, 'running', { actor: 'test' })
  await store.appendEvent(row.id, 'launched', { runId, paneKey })
  return row
}

describe('fleet.createTask', () => {
  it('成功：落库 pending_approval、默认 agentKind=qoder、timeoutSec=1800、审计并立即推快照', async () => {
    const { store, observer, actions } = await setup()
    const out = await actions.createTask({
      title: '修复派发竞态',
      prompt: '把竞态修掉',
      projectId: 'alpha'
    })
    expect(out).toEqual({ taskId: 'T-1' })
    const row = await store.getTask('T-1')
    expect(row).toMatchObject({
      title: '修复派发竞态',
      prompt: '把竞态修掉',
      projectId: 'alpha',
      status: 'pending_approval',
      agentKind: DEFAULT_CREATE_AGENT_KIND,
      timeoutSec: 1800
    })
    const audits = store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.created')
    const created = audits.find((entry) => entry.kind === 'task.created')
    expect(created.detail).toMatchObject({ taskId: 'T-1', projectId: 'alpha', agentKind: 'qoder' })
    expect(observer.emit).toHaveBeenCalledTimes(1)
    await store.close()
  })

  it('校验矩阵：title 空/超 200、prompt 空、projectId 缺失或不在快照、agentKind 非法、timeoutSec 非法', async () => {
    const { actions } = await setup()
    await expect(
      actions.createTask({ title: '', prompt: 'p', projectId: 'alpha' })
    ).rejects.toThrow(/title/)
    await expect(
      actions.createTask({ title: '   ', prompt: 'p', projectId: 'alpha' })
    ).rejects.toThrow(/title/)
    await expect(
      actions.createTask({ title: 'x'.repeat(201), prompt: 'p', projectId: 'alpha' })
    ).rejects.toThrow(/title/)
    await expect(
      actions.createTask({ title: 't', prompt: '', projectId: 'alpha' })
    ).rejects.toThrow(/prompt/)
    await expect(
      actions.createTask({ title: 't', prompt: '  ', projectId: 'alpha' })
    ).rejects.toThrow(/prompt/)
    await expect(actions.createTask({ title: 't', prompt: 'p' })).rejects.toThrow(/projectId/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'ghost' })
    ).rejects.toThrow(/projectId "ghost" 不在当前快照的项目集合/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', agentKind: 'codex' })
    ).rejects.toThrow(/agentKind 必须是 qoder \| qoder-cli \| claude-code \| qoder-cn/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', timeoutSec: 0 })
    ).rejects.toThrow(/timeoutSec/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', timeoutSec: -5 })
    ).rejects.toThrow(/timeoutSec/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', timeoutSec: 'x' })
    ).rejects.toThrow(/timeoutSec/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', idempotencyKey: '' })
    ).rejects.toThrow(/idempotencyKey/)
    await expect(actions.createTask(null)).rejects.toThrow(/title/)
  })

  it('§6.1 timeoutSec 必须是正整数：0.4/NaN/Infinity 拒绝，1/900 接受', async () => {
    const { actions, store } = await setup()
    for (const bad of [0.4, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', timeoutSec: bad })
      ).rejects.toThrow(/timeoutSec/)
    }
    for (const ok of [1, 900]) {
      const out = await actions.createTask({
        title: `t-${ok}`,
        prompt: 'p',
        projectId: 'alpha',
        timeoutSec: ok,
        idempotencyKey: `k-timeout-${ok}`
      })
      expect(out).toEqual({ taskId: expect.any(String) })
      expect((await store.getTask(out.taskId)).timeoutSec).toBe(ok)
    }
  })

  /**
   * D58（真机 §44）：agentKind 是底座路由依据（qoder-cli = 无头 B，其余 = TUI A），脏值一旦进库
   * 就退不出来——派发期被宿主拒绝既没有分支也没有工作树，抢救与 resume 都不适用。
   * 闭集闸的**位置**同样是验收项：必须在 prompt 必填校验之后、任何落库之前。
   */
  it('D58 agentKind 闭集：集合外一律 invalid_params 拒绝，库里不落该行、无 task.created 审计', async () => {
    const illegal = [
      'qoder-x', // 真机想挡的那类「看着像 qoder」的手滑值
      'qoder-cli ', // 尾随空格不做 trim 宽容：进库就等于第二个 kind
      'Qoder',
      'codex',
      'qodercli',
      42,
      true,
      {},
      ['qoder']
    ]
    for (const agentKind of illegal) {
      const { store, observer, actions } = await setup()
      const createSpy = vi.spyOn(store, 'createTask')
      const error = await actions
        .createTask({ title: 't', prompt: 'p', projectId: 'alpha', agentKind })
        .catch((err) => err)
      expect(error).toBeInstanceOf(Error)
      expect(error.code).toBe('invalid_params')
      expect(error.message).toMatch(
        /agentKind 必须是 qoder \| qoder-cli \| claude-code \| qoder-cn 之一/
      )
      expect(createSpy).not.toHaveBeenCalled()
      expect(await store.listTasks()).toHaveLength(0)
      expect(store.__audits().some((entry) => entry.kind === 'task.created')).toBe(false)
      expect(observer.emit).not.toHaveBeenCalled()
      await store.close()
    }
  })

  it('D58 agentKind 闸的次序与放行面：prompt 先报错；闭集成员逐个都能落库', async () => {
    const { store, actions } = await setup()
    // 脏 agentKind + 空 prompt：先按 prompt 报错（调用方一次修一个字段）
    await expect(
      actions.createTask({ title: 't', prompt: '', projectId: 'alpha', agentKind: 'qoder-x' })
    ).rejects.toThrow(/prompt/)
    expect(await store.listTasks()).toHaveLength(0)
    for (const agentKind of CREATE_AGENT_KINDS) {
      const out = await actions.createTask({
        title: `t-${agentKind}`,
        prompt: 'p',
        projectId: 'alpha',
        agentKind,
        idempotencyKey: `d58-${agentKind}`
      })
      expect(await store.getTask(out.taskId)).toMatchObject({ agentKind })
    }
    await store.close()
  })

  it('base 真值表（合法）：main / 完整 SHA / release/1.2 / HEAD / main~1 / HEAD^2 落库为任务 base 原值', async () => {
    const legal = [
      'main',
      '661efe8b9a6f1224ac54d5918c2823d24d65cb48',
      'release/1.2',
      'HEAD',
      'main~1',
      'HEAD^2'
    ]
    for (const base of legal) {
      const { store, actions } = await setup()
      const out = await actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', base })
      expect(await store.getTask(out.taskId)).toMatchObject({ base })
      await store.close()
    }
  })

  it('base 真值表（非法）：拒绝且零副作用——store.createTask 未被调用、不落任务、不推快照、无 task.created 审计', async () => {
    const illegal = [
      ['../../etc/passwd', /\.\./], // 路径穿越（含 ".." 规则）
      ['-b', /"-"/], // git 选项注入
      ['main base', /空白/], // 内部空白
      ['main\n', /空白或控制字符/], // 尾随换行
      ['ma..in', /\.\./], // 双点区间/穿越原料
      ['', /不能是空串/], // 空串：留空必须省略字段
      ['x'.repeat(2000), /超过 200 字符/], // 超长（宿主 schema ≤1024，插件收紧到 200）
      ['ref\'"; DROP', /空白/], // 引号注入样本（含空格，先落空白闸；无空格变体落白名单闸见下）
      ['ref";DROP', /白名单外字符/],
      ['v1.0:bad', /不能含 ":"/], // tree/path 取值语法
      ['HEAD@{u}', /@\{/], // reflog 展开
      ['main^{commit}', /修订后缀|白名单外/], // 剥皮对象语法
      ['refs/heads//x', /ref 形态|层级/], // 空层级
      ['.hidden', /层级不能以 "\." 开头|ref 形态/],
      ['refs/heads/x.lock', /ref 形态/],
      ['a\\b', /反斜杠/]
    ]
    for (const [base, pattern] of illegal) {
      const { store, observer, actions } = await setup()
      const createSpy = vi.spyOn(store, 'createTask')
      await expect(
        actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', base })
      ).rejects.toThrow(/base/)
      await expect(
        actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', base })
      ).rejects.toThrow(pattern)
      // 校验发生在落库之前：既不落任务行，也没有任何 run/worktree/事件/审计副作用。
      expect(createSpy).not.toHaveBeenCalled()
      expect(await store.listTasks()).toHaveLength(0)
      expect(observer.emit).not.toHaveBeenCalled()
      expect(store.__audits().some((entry) => entry.kind === 'task.created')).toBe(false)
      await store.close()
    }
  })

  it('base 缺省语义不变：省略/null 不校验、落库 base=null；非字符串仍报类型错', async () => {
    const { store, actions } = await setup()
    const a = await actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    expect((await store.getTask(a.taskId)).base).toBeNull()
    const b = await actions.createTask({ title: 't2', prompt: 'p', projectId: 'alpha', base: null })
    expect((await store.getTask(b.taskId)).base).toBeNull()
    await expect(
      actions.createTask({ title: 't3', prompt: 'p', projectId: 'alpha', base: 42 })
    ).rejects.toThrow(/base 必须是字符串/)
    await store.close()
  })

  it('快照项目集合为空时报 projectId 错误；agentKind 显式 claude-code / qoder-cn 与 timeoutSec 覆盖生效', async () => {
    const { store, actions, observer } = await setup({ projects: [] })
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    ).rejects.toThrow(/项目集合（空）/)
    // 项目集合被轮询刷新后再创建
    observer.__setProjects(['alpha'])
    const a = await actions.createTask({
      title: 't',
      prompt: 'p',
      projectId: 'alpha',
      agentKind: 'claude-code'
    })
    expect((await store.getTask(a.taskId)).agentKind).toBe('claude-code')
    const b = await actions.createTask({
      title: 't2',
      prompt: 'p',
      projectId: 'alpha',
      agentKind: 'qoder-cn',
      timeoutSec: 90
    })
    const rowB = await store.getTask(b.taskId)
    expect(rowB.agentKind).toBe('qoder-cn')
    expect(rowB.timeoutSec).toBe(90)
    await store.close()
  })

  it('idempotencyKey 透传：同 key 二次创建返回原任务（零副作用），审计记一次去重', async () => {
    const { store, actions } = await setup()
    const first = await actions.createTask({
      title: 't',
      prompt: 'p',
      projectId: 'alpha',
      idempotencyKey: 'k-1'
    })
    const second = await actions.createTask({
      title: 't',
      prompt: 'p',
      projectId: 'alpha',
      idempotencyKey: 'k-1'
    })
    expect(second.taskId).toBe(first.taskId)
    const all = await store.listTasks()
    expect(all).toHaveLength(1)
    expect((await store.getTask(first.taskId)).idempotencyKey).toBe('k-1')
    // F-103：去重命中不再靠「同 key 的 task.created 第二条」反推，专门记 task.dedupe_hit。
    expect(store.__audits().filter((entry) => entry.kind === 'task.created')).toHaveLength(1)
    const dedupe = store.__audits().filter((entry) => entry.kind === 'task.dedupe_hit')
    expect(dedupe).toHaveLength(1)
    expect(dedupe[0].detail).toMatchObject({
      taskId: 'T-1',
      idempotencyKey: 'k-1',
      keySource: 'explicit'
    })
    await store.close()
  })

  it('推送通道挂了不影响创建结果（emit 抛错被吞）', async () => {
    const { store, actions, observer } = await setup()
    observer.emit.mockRejectedValueOnce(new Error('rate_limited'))
    const out = await actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    expect(out.taskId).toBe('T-1')
    await store.close()
  })

  // F-736：旧实现逐键读 params.X，清单外的键连看都不看，于是 {maxTurn: 400}（少一个 s）会以默认
  // maxTurns 建单并照常派发，返回体一路 ok——拼错的键静默消失，跑几十分钟才发现额度不是你要的。
  // 下面几形钉的就是这道闸（形状照 F-734 §4.2 的 recycle 三形）。
  it('未知入参当场抛：文案点名未知键与完整允许清单，且抛在任何落库与审计之前', async () => {
    const { store, observer, actions } = await setup()
    const created = vi.spyOn(store, 'createTask')
    const error = await actions
      .createTask({ title: 't', prompt: 'p', projectId: 'alpha', maxTurn: 400 })
      .catch((caught) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(error.message.startsWith('fleet.createTask: ')).toBe(true)
    expect(error.message).toContain('"maxTurn"')
    expect(error.message).toContain(
      'title|prompt|projectId|agentKind|base|timeoutSec|maxTurns|budgetUsd|briefPath|' +
        'idempotencyKey|dependsOn|parentTaskId'
    )
    // 只点名键名，绝不回显值（错误消息会进看板与日志，沿用 D49 脱敏口径）。
    expect(error.message).not.toContain('400')
    expect(created).not.toHaveBeenCalled()
    expect(store.__audits()).toEqual([])
    expect(observer.emit).not.toHaveBeenCalled()
    expect(await store.listTasks()).toHaveLength(0)
    await store.close()
  })

  it('多个未知键全部点名，且文案与书写顺序无关（去重 + 字典序）', async () => {
    const { store, actions } = await setup()
    const first = await actions
      .createTask({ title: 't', prompt: 'p', projectId: 'alpha', zzz: 1, aaa: 2, mmm: 3 })
      .catch((caught) => caught)
    expect(first.message).toContain('"aaa"、"mmm"、"zzz"')
    const again = await actions
      .createTask({ title: 't', prompt: 'p', projectId: 'alpha', mmm: 3, zzz: 1, aaa: 2 })
      .catch((caught) => caught)
    expect(again.message).toBe(first.message)
    await store.close()
  })

  it('闸没把正门夹死：评审侧派发载荷那一套键一次给全照样建单', async () => {
    const { store, actions } = await setup()
    const out = await actions.createTask({
      title: '派发载荷',
      prompt: '干活',
      projectId: 'alpha',
      agentKind: 'qoder',
      base: 'main',
      maxTurns: 400,
      timeoutSec: 3000,
      briefPath: undefined,
      idempotencyKey: 'f736-dispatch'
    })
    expect(out.taskId).toBe('T-1')
    expect(await store.getTask('T-1')).toMatchObject({
      agentKind: 'qoder',
      maxTurns: 400,
      timeoutSec: 3000,
      idempotencyKey: 'f736-dispatch'
    })
    await store.close()
  })

  it('十二个允许键一次给全（含拆单两边）仍建得出任务', async () => {
    const { store, actions } = await setup()
    await store.createTask({ title: '父', prompt: 'p', projectId: 'alpha' })
    const out = await actions.createTask({
      title: '拆单子任务',
      prompt: '干活',
      projectId: 'alpha',
      agentKind: 'qoder',
      base: 'main',
      timeoutSec: 600,
      maxTurns: 50,
      budgetUsd: 5,
      briefPath: undefined,
      idempotencyKey: 'f736-all-keys',
      dependsOn: ['T-1'],
      parentTaskId: 'T-1'
    })
    expect(out.taskId).toBe('T-2')
    expect(await store.getTask('T-2')).toMatchObject({ budgetUsd: 5, parentTaskId: 'T-1' })
    await store.close()
  })

  it('加闸不许顺带收紧键值：已知键传 null 与省略它们同结果', async () => {
    const { store, actions } = await setup()
    const nulled = await actions.createTask({
      title: 't',
      prompt: 'p',
      projectId: 'alpha',
      timeoutSec: null,
      maxTurns: null,
      agentKind: null,
      base: null
    })
    const omitted = await actions.createTask({ title: 't2', prompt: 'p', projectId: 'alpha' })
    const nullRow = await store.getTask(nulled.taskId)
    const omittedRow = await store.getTask(omitted.taskId)
    expect(nullRow.agentKind).toBe(omittedRow.agentKind)
    expect(nullRow.timeoutSec).toBe(omittedRow.timeoutSec)
    expect(nullRow.maxTurns ?? null).toBe(omittedRow.maxTurns ?? null)
    expect(nullRow.base ?? null).toBe(omittedRow.base ?? null)
    await store.close()
  })
})

describe('fleet.action approve / reject', () => {
  it('approve：pending_approval→queued + intervention(approve) + audit(task.approved) + 推快照', async () => {
    const { store, observer, actions } = await setup()
    await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    expect(
      await actions.action({ action: 'approve', taskId: 'T-1', payload: { note: '先跑' } })
    ).toEqual({ ok: true })
    expect((await store.getTask('T-1')).status).toBe('queued')
    const events = await store.listEvents('T-1')
    const intervention = events.find((event) => event.kind === 'intervention')
    expect(intervention.payload).toMatchObject({
      kind: 'approve',
      note: '先跑',
      from: 'pending_approval',
      to: 'queued'
    })
    const audits = store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.approved')
    expect(audits.find((entry) => entry.kind === 'task.approved').detail).toMatchObject({
      taskId: 'T-1',
      from: 'pending_approval',
      to: 'queued',
      note: '先跑'
    })
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it('approve 双关：wait_review→done（评审通过=transition done，finishedAt 落库）', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    await actions.action({ action: 'approve', taskId: row.id })
    const after = await store.getTask(row.id)
    expect(after.status).toBe('done')
    expect(after.finishedAt).toBeTruthy()
    const audits = store.__audits()
    expect(audits.find((entry) => entry.kind === 'task.approved').detail).toMatchObject({
      from: 'wait_review',
      to: 'done'
    })
    await store.close()
  })

  it('approve 其他状态报清晰错误且状态不变', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await expect(actions.action({ action: 'approve', taskId: row.id })).rejects.toThrow(
      /当前状态 running，不能批准（仅 pending_approval→queued、wait_review→done）/
    )
    expect((await store.getTask(row.id)).status).toBe('running')
    await store.close()
  })

  it('reject：pending_approval→failed（detail 带 note）+ intervention + audit；wait_review 也可驳回', async () => {
    const { store, actions } = await setup()
    await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    await actions.action({ action: 'reject', taskId: 'T-1', payload: { note: '方向不对' } })
    expect((await store.getTask('T-1')).status).toBe('failed')
    const events = await store.listEvents('T-1')
    const transition = events.find((event) => event.kind === 'transition')
    expect(transition.payload).toMatchObject({
      from: 'pending_approval',
      to: 'failed',
      reason: 'rejected'
    })
    const audits = store.__audits()
    expect(audits.find((entry) => entry.kind === 'task.rejected').detail).toMatchObject({
      from: 'pending_approval',
      to: 'failed',
      note: '方向不对'
    })
    // wait_review → failed（评审驳回）
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    await actions.action({ action: 'reject', taskId: row.id })
    expect((await store.getTask(row.id)).status).toBe('failed')
    expect(
      store
        .__audits()
        .filter((entry) => entry.kind === 'task.rejected')
        .at(-1).detail.from
    ).toBe('wait_review')
    await store.close()
  })

  it('reject running 报错', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await expect(actions.action({ action: 'reject', taskId: row.id })).rejects.toThrow(/不能驳回/)
    expect((await store.getTask(row.id)).status).toBe('running')
    await store.close()
  })
})

describe('fleet.action pause / resume', () => {
  it('pause：running→paused + intervention(pause) + audit；非 running 报清晰错误', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await actions.action({ action: 'pause', taskId: row.id })
    expect((await store.getTask(row.id)).status).toBe('paused')
    const events = await store.listEvents(row.id)
    expect(
      events.some((event) => event.kind === 'intervention' && event.payload.kind === 'pause')
    ).toBe(true)
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.paused')
    // paused 再 pause 报错
    await expect(actions.action({ action: 'pause', taskId: row.id })).rejects.toThrow(
      /当前状态 paused，只有运行中（running）可以暂停/
    )
    await store.close()
  })

  it('resume：paused→queued + intervention(resume) + audit（超时暂停的自动续跑同路径）；非 paused/failed 报错', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'paused', {
      actor: 'scheduler',
      detail: { reason: 'timeout' }
    })
    await actions.action({ action: 'resume', taskId: row.id })
    expect((await store.getTask(row.id)).status).toBe('queued')
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.resumed')
    const events = await store.listEvents(row.id)
    expect(
      events.some((event) => event.kind === 'intervention' && event.payload.kind === 'resume')
    ).toBe(true)
    // paused 入口的既有契约不变（reason 'resumed_by_user'），且不吞掉 F-301 的自动续跑预算。
    // detail 的形状钉死在下面的真库用例里：内存兜底 store 的 transitionTask 不落 detail（main.mjs）。
    const resumed = events.filter((event) => event.kind === 'transition').at(-1)
    expect(resumed.payload).toMatchObject({
      from: 'paused',
      to: 'queued',
      reason: 'resumed_by_user',
      actor: 'user'
    })
    expect((await store.getTask(row.id)).resumedCount).toBe(0)
    // running 不能 resume
    const other = await seedRunningTask(store)
    await expect(actions.action({ action: 'resume', taskId: other.id })).rejects.toThrow(
      /当前状态 running，只有已暂停（paused）或失败（failed）可以续跑/
    )
    await store.close()
  })
})

describe('fleet.action pause 的终端止血（F-204：pause 真能终止在跑进程）', () => {
  /** @param {{ cancel?: any }} [runnerImpl] */
  const fakeRunner = (runnerImpl = {}) => {
    const calls = []
    return {
      calls,
      cancel: runnerImpl.cancel
        ? vi.fn(runnerImpl.cancel)
        : vi.fn(async (task) => {
            calls.push(task.id)
          })
    }
  }
  const closeHost = (impl) => ({
    terminal: {
      sendText: vi.fn(async () => ({ accepted: true })),
      focus: vi.fn(async () => ({ focused: true })),
      close: vi.fn(impl ?? (async () => ({ closed: true })))
    }
  })

  it('注入 runner：pause 迁移成功后调 runner.cancel(task)，且不改 paused 结果', async () => {
    const runner = fakeRunner()
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedRunningTask(store, { paneKey: 'term-9' })
    const out = await actions.action({ action: 'pause', taskId: row.id })
    expect(out).toEqual({ ok: true })
    expect(runner.cancel).toHaveBeenCalledTimes(1)
    expect(runner.cancel.mock.calls[0][0].id).toBe(row.id)
    expect((await store.getTask(row.id)).status).toBe('paused')
    expect(store.__audits().map((e) => e.kind)).toContain('task.cancelled')
    await store.close()
  })

  it('顺序：先 paused 再 cancel（cancel 抛错也不回滚状态迁移，只记 audit task.cancel_failed）', async () => {
    const runner = fakeRunner({
      cancel: async () => {
        throw new Error('terminal.close 被拒（action_failed）')
      }
    })
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedRunningTask(store)
    await expect(actions.action({ action: 'pause', taskId: row.id })).resolves.toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('paused')
    const audits = store.__audits()
    expect(audits.map((e) => e.kind)).toContain('task.cancel_failed')
    // 状态迁移在止血之前就已落库：paused 的 transition 一定早于 cancel_failed 的 audit
    expect(audits.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['task.paused', 'task.cancel_failed'])
    )
    expect(audits.findIndex((e) => e.kind === 'task.paused')).toBeLessThan(
      audits.findIndex((e) => e.kind === 'task.cancel_failed')
    )
    expect(audits.find((e) => e.kind === 'task.cancel_failed').detail.reason).toMatch(
      /action_failed/
    )
    await store.close()
  })

  it('未注入 runner（main 接线前的生产形状）：退化到 host.terminal.close(paneKey)', async () => {
    const host = closeHost()
    const { store, actions } = await setup({ host })
    const row = await seedRunningTask(store, { paneKey: 'term-77' })
    await actions.action({ action: 'pause', taskId: row.id })
    expect(host.terminal.close).toHaveBeenCalledWith({ terminalId: 'term-77' })
    expect((await store.getTask(row.id)).status).toBe('paused')
    await store.close()
  })

  it('runner 优先于 host.terminal.close（paneKey 规则单点归 RunnerPort）', async () => {
    const runner = fakeRunner()
    const host = closeHost()
    const { store, actions } = await setup({ host, deps: { runner } })
    const row = await seedRunningTask(store)
    await actions.action({ action: 'pause', taskId: row.id })
    expect(runner.cancel).toHaveBeenCalledTimes(1)
    expect(host.terminal.close).not.toHaveBeenCalled()
    await store.close()
  })

  it('时间线没有 paneKey（任务没派发过）：不碰任何止血通道，记 task.cancel_skipped，paused 照常', async () => {
    const runner = fakeRunner()
    const host = closeHost()
    const { store, actions } = await setup({ host, deps: { runner } })
    const row = await store.createTask({ title: '未派发', prompt: 'x', projectId: 'alpha' })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await actions.action({ action: 'pause', taskId: row.id })
    expect(runner.cancel).not.toHaveBeenCalled()
    expect(host.terminal.close).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('paused')
    expect(store.__audits().map((e) => e.kind)).toContain('task.cancel_skipped')
    await store.close()
  })

  it('runner 与 host.terminal.close 都缺（旧 host 桥）：pause 不受影响，记 skip 不记 failed', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await expect(actions.action({ action: 'pause', taskId: row.id })).resolves.toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('paused')
    const kinds = store.__audits().map((e) => e.kind)
    expect(kinds).toContain('task.cancel_skipped')
    expect(kinds).not.toContain('task.cancel_failed')
    await store.close()
  })
})

describe('fleet.action cancel（人工终止通道）', () => {
  /** 把新任务推到目标状态；running/paused/wait_review 带一条 launched 事件（有终端可关）。 */
  async function seedAt(store, status) {
    const row = await store.createTask({ title: '终止我', prompt: 'p', projectId: 'alpha' })
    if (status === 'pending_approval') return row
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    if (status === 'queued') return row
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.appendEvent(row.id, 'launched', { runId: 'w1', paneKey: 'term-1' })
    if (status === 'running') return row
    if (status === 'paused') {
      await store.transitionTask(row.id, 'paused', { actor: 'test' })
      return row
    }
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    return row
  }

  it.each(['pending_approval', 'queued', 'running', 'paused', 'wait_review'])(
    '五态都可取消：%s → failed（reason cancelled_by_user、actor user）+ audit + 推快照',
    async (status) => {
      const { store, observer, actions } = await setup()
      const row = await seedAt(store, status)
      expect(await actions.action({ action: 'cancel', taskId: row.id })).toEqual({ ok: true })
      expect((await store.getTask(row.id)).status).toBe('failed')
      const transition = (await store.listEvents(row.id))
        .filter((event) => event.kind === 'transition')
        .at(-1)
      expect(transition.payload).toMatchObject({
        from: status,
        to: 'failed',
        reason: 'cancelled_by_user',
        actor: 'user'
      })
      expect(
        store.__audits().find((entry) => entry.kind === 'task.cancelled_by_user').detail
      ).toMatchObject({
        taskId: row.id,
        from: status,
        to: 'failed'
      })
      expect(observer.emit).toHaveBeenCalled()
      await store.close()
    }
  )

  it('done / failed 不许取消：报清晰错误、状态不变', async () => {
    const { store, actions } = await setup()
    const done = await seedAt(store, 'wait_review')
    await store.transitionTask(done.id, 'done', { actor: 'test' })
    await expect(actions.action({ action: 'cancel', taskId: done.id })).rejects.toThrow(
      /当前状态 done，不能取消（仅 pending_approval\/queued\/running\/paused\/wait_review 可以取消；done 已完成，failed 请用带答复重跑）/
    )
    expect((await store.getTask(done.id)).status).toBe('done')
    const failed = await seedAt(store, 'queued')
    await store.transitionTask(failed.id, 'failed', { actor: 'test', reason: 'launch_failed' })
    await expect(actions.action({ action: 'cancel', taskId: failed.id })).rejects.toThrow(
      /当前状态 failed，不能取消/
    )
    expect((await store.getTask(failed.id)).status).toBe('failed')
    await store.close()
  })

  it('running 取消会关任务终端：runner.cancel(task) 被调用，failed 结果不变', async () => {
    const runner = { cancel: vi.fn(async () => {}) }
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedAt(store, 'running')
    expect(await actions.action({ action: 'cancel', taskId: row.id })).toEqual({ ok: true })
    expect(runner.cancel).toHaveBeenCalledTimes(1)
    expect(runner.cancel.mock.calls[0][0].id).toBe(row.id)
    expect((await store.getTask(row.id)).status).toBe('failed')
    const kinds = store.__audits().map((e) => e.kind)
    expect(kinds).toContain('task.cancelled_by_user')
    expect(kinds).toContain('task.cancelled')
    await store.close()
  })

  it('止血失败不回滚 failed：记 task.cancel_failed，干预 kind=cancel', async () => {
    const runner = {
      cancel: vi.fn(async () => {
        throw new Error('terminal.close 被拒（action_failed）')
      })
    }
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedAt(store, 'wait_review')
    await expect(actions.action({ action: 'cancel', taskId: row.id })).resolves.toEqual({
      ok: true
    })
    expect((await store.getTask(row.id)).status).toBe('failed')
    const audits = store.__audits()
    expect(audits.map((e) => e.kind)).toContain('task.cancel_failed')
    expect(audits.find((e) => e.kind === 'task.cancel_failed').detail.reason).toMatch(
      /action_failed/
    )
    const intervention = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'intervention')
      .at(-1)
    expect(intervention.payload).toMatchObject({ kind: 'cancel', outcome: 'cancel_failed' })
    await store.close()
  })

  it('从未派发（pending_approval）不碰止血通道，也不记 skip 噪声', async () => {
    const runner = { cancel: vi.fn(async () => {}) }
    const host = {
      terminal: { sendText: vi.fn(), focus: vi.fn(), close: vi.fn(async () => ({ closed: true })) }
    }
    const { store, actions } = await setup({ host, deps: { runner } })
    const row = await seedAt(store, 'pending_approval')
    await actions.action({ action: 'cancel', taskId: row.id })
    expect(runner.cancel).not.toHaveBeenCalled()
    expect(host.terminal.close).not.toHaveBeenCalled()
    expect(store.__audits().map((e) => e.kind)).not.toContain('task.cancel_skipped')
    await store.close()
  })

  it('落 F-405 回收提示且不触发 PR/合并：recycle_hint 只提示回收', async () => {
    const { store, actions } = await setup()
    const row = await seedAt(store, 'wait_review')
    await store.setTaskWorktree(row.id, {
      branch: 'fleet/t-1',
      worktreeName: 'wt-1',
      worktreePath: 'D:/wt/wt-1'
    })
    await actions.action({ action: 'cancel', taskId: row.id })
    const hint = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'recycle_hint')
      .at(-1)
    expect(hint).toBeDefined()
    expect(hint.payload.text).toBe(recycleHint(await store.getTask(row.id)))
    expect(hint.payload.text).toContain('已结束（failed）')
    expect(store.__audits().filter((entry) => entry.kind.startsWith('pr.'))).toEqual([])
    await store.close()
  })
})

describe('D27a 终态收口删除派发提示词文件', () => {
  /**
   * 假 fs：只实现 removeDispatchPromptFile 依赖的 unlink，记录删除调用。
   * failUnlink=true 时模拟删除抛错，验证终态收口不受影响（不抛给调用方）。
   */
  function fakeFs({ failUnlink = false } = {}) {
    const calls = { unlink: [] }
    return {
      calls,
      async unlink(path) {
        calls.unlink.push(path)
        if (failUnlink) throw new Error('EBUSY: 提示词文件被占用')
      }
    }
  }

  /** 本任务提示词文件的期望路径（与 orca-runner / 调度器同一拼法，不依赖真实临时目录）。 */
  const promptPathOf = (taskId) => fleetDispatchPromptPath(taskId)

  it('approve：wait_review→done 删掉本任务提示词文件，迁移与推快照照常', async () => {
    const fs = fakeFs()
    const { store, observer, actions } = await setup({ deps: { fs } })
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })

    const out = await actions.action({ action: 'approve', taskId: row.id })

    expect(out.ok).toBe(true)
    expect((await store.getTask(row.id)).status).toBe('done')
    expect(fs.calls.unlink).toEqual([promptPathOf(row.id)])
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it.each(['pending_approval', 'wait_review'])(
    'reject：%s→failed 删掉本任务提示词文件，迁移照常',
    async (fromStatus) => {
      const fs = fakeFs()
      const { store, actions } = await setup({ deps: { fs } })
      const row =
        fromStatus === 'pending_approval'
          ? await store.createTask({ title: '驳回我', prompt: 'p', projectId: 'alpha' })
          : await seedRunningTask(store)
      if (fromStatus === 'wait_review') {
        await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
      }

      expect(await actions.action({ action: 'reject', taskId: row.id })).toEqual({ ok: true })
      expect((await store.getTask(row.id)).status).toBe('failed')
      expect(fs.calls.unlink).toEqual([promptPathOf(row.id)])
      await store.close()
    }
  )

  it('cancel：人工终止落 failed 删掉本任务提示词文件，迁移照常', async () => {
    const fs = fakeFs()
    const { store, actions } = await setup({ deps: { fs } })
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })

    expect(await actions.action({ action: 'cancel', taskId: row.id })).toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('failed')
    expect(fs.calls.unlink).toEqual([promptPathOf(row.id)])
    await store.close()
  })

  it('删除抛错：不抛给调用方，任务状态迁移与已有伴生动作（回收提示/推快照）不受影响', async () => {
    const fs = fakeFs({ failUnlink: true })
    const { store, observer, actions } = await setup({ deps: { fs } })
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    // 有 worktree 线索才会落 recycle_hint，用来验证伴生动作在删除失败时仍然发生。
    await store.setTaskWorktree(row.id, {
      branch: 'fleet/t-1',
      worktreeName: 'wt-1',
      worktreePath: 'D:/wt/wt-1'
    })

    await expect(actions.action({ action: 'approve', taskId: row.id })).resolves.toMatchObject({
      ok: true
    })

    expect(fs.calls.unlink).toEqual([promptPathOf(row.id)])
    expect((await store.getTask(row.id)).status).toBe('done')
    const hint = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'recycle_hint')
      .at(-1)
    expect(hint).toBeDefined()
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it.each(['pause', 'inject', 'focus'])('非终态动作 %s 不删提示词文件', async (actionName) => {
    const fs = fakeFs()
    const { store, actions } = await setup({ deps: { fs } })
    const row = await seedRunningTask(store)
    const payload = actionName === 'inject' ? { text: '补充' } : undefined
    expect(await actions.action({ action: actionName, taskId: row.id, payload })).toEqual({
      ok: true
    })
    expect(fs.calls.unlink).toEqual([])
    await store.close()
  })

  it('answer（paused→queued，非终态）不删提示词文件', async () => {
    const fs = fakeFs()
    const { store, actions } = await setup({ deps: { fs } })
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'paused', { actor: 'test' })
    expect(
      await actions.action({ action: 'answer', taskId: row.id, payload: { text: '继续' } })
    ).toEqual({ ok: true })
    expect(fs.calls.unlink).toEqual([])
    await store.close()
  })
})

describe('fleet.action inject / answer', () => {
  it('inject：定位最近 launched 的 paneKey → terminal.sendText({enter:true}) + intervention + audit + 推快照', async () => {
    const { store, host, observer, actions } = await setup()
    const row = await seedRunningTask(store)
    // 两条 launched：取最近一条
    await store.appendEvent(row.id, 'launched', { runId: 'w2', paneKey: 'term-2' })
    expect(
      await actions.action({ action: 'inject', taskId: row.id, payload: { text: '先补回归' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).toHaveBeenCalledWith({
      terminalId: 'term-2',
      text: '先补回归',
      enter: true
    })
    const events = await store.listEvents(row.id)
    const intervention = events.filter((event) => event.kind === 'intervention').at(-1)
    expect(intervention.payload).toMatchObject({
      kind: 'inject',
      text: '先补回归',
      terminalId: 'term-2',
      workspaceId: 'w2'
    })
    const audits = store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.injected')
    expect((await store.getTask(row.id)).status).toBe('running')
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it('inject：没有 launched 记录时报清晰错误，不触碰 host；text 必须在 1..4096', async () => {
    const { store, host, actions } = await setup()
    const row = await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: { text: 'hi' } })
    ).rejects.toThrow(/时间线没有可用的终端记录（'launched' 事件的 paneKey/)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    // launched 有 runId 但没 paneKey 也算不可用
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.appendEvent(row.id, 'launched', { runId: 'w1' })
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: { text: 'hi' } })
    ).rejects.toThrow(/paneKey/)
    // text 校验
    await expect(actions.action({ action: 'inject', taskId: row.id, payload: {} })).rejects.toThrow(
      /payload\.text/
    )
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: { text: '' } })
    ).rejects.toThrow(/payload\.text/)
    await expect(
      actions.action({
        action: 'inject',
        taskId: row.id,
        payload: { text: 'x'.repeat(ACTION_TEXT_MAX + 1) }
      })
    ).rejects.toThrow(/payload\.text/)
    await store.close()
  })

  it('answer（paused）：不碰终端，走 queued detail.text（带答复复用）；其他状态不触碰终端', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'paused', { actor: 'agent' })
    expect(
      await actions.action({ action: 'answer', taskId: row.id, payload: { text: '按方案 B 继续' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('queued')
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.answered')
    // paused 分支的迁移 reason 逐字不变（调度器按 reason ∈ {answered, resumed_by_user} 判续跑）；
    // G6.2：答复随 detail.text 交付，不再注入旧终端（避免调度器续跑时双投）
    const transitioned = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'transition')
      .at(-1)
    expect(transitioned.payload).toMatchObject({
      from: 'paused',
      to: 'queued',
      reason: 'answered',
      actor: 'user',
      detail: { from: 'paused', to: 'queued', text: '按方案 B 继续' }
    })
    // running 时 answer：先报错、不发文本
    const other = await seedRunningTask(store)
    await expect(
      actions.action({ action: 'answer', taskId: other.id, payload: { text: 'x' } })
    ).rejects.toThrow(/当前状态 running，只有已暂停（paused）或失败（failed）可以带答复续跑/)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    await store.close()
  })
})

/**
 * F-731 §2.1/§2.2：inject 动手前先判「这一轮还在不在」。判据是时间线信号（状态集合 +
 * 最近一条 launched 之后是否出现过 headless_result），不是「pane 是否被 close 过」——
 * 真机 T-177 走 agent_done→wait_review，这条路上 closeTaskTerminalsBestEffort 根本不会被调用。
 * 命中就拒发：不碰 host、不落 task.injected、文案点名下一步（reject 带 note → answer）。
 */
describe('F-731 inject 的轮次存活前置判据', () => {
  /**
   * 种一个现场：先派发（running + launched），再按 opts 决定回合有没有收口、状态推到哪一格。
   * @param {ReturnType<typeof createInMemoryFleetStore>} store
   * @param {{ status?: string, withResult?: boolean }} [opts]
   */
  async function seedTurn(store, { status = 'wait_review', withResult = true } = {}) {
    const row = await seedRunningTask(store)
    if (withResult) {
      await store.appendEvent(row.id, 'headless_result', {
        subtype: 'success',
        turns: 3,
        isError: false
      })
    }
    if (status === 'done') {
      await store.transitionTask(row.id, 'wait_review', { actor: 'agent' })
      await store.transitionTask(row.id, 'done', { actor: 'user' })
    } else if (status !== 'running') {
      await store.transitionTask(row.id, status, { actor: 'agent' })
    }
    return row
  }

  it('① wait_review + 其后有 headless_result：拒发、不碰终端、不落 task.injected、文案给出下一步', async () => {
    const { store, host, observer, actions } = await setup()
    const row = await seedTurn(store)
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: { text: '补救口径' } })
    ).rejects.toThrow(/这一轮已经结束/)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect(store.__audits().map((entry) => entry.kind)).not.toContain('task.injected')
    const message = await actions
      .action({ action: 'inject', taskId: row.id, payload: { text: '补救口径' } })
      .catch((cause) => cause.message)
    expect(message).toContain('reject')
    expect(message).toContain('answer')
    expect(message).toContain('wait_review')
    expect(message).toContain('headless_result')
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    expect(observer.emit).not.toHaveBeenCalled()
    await store.close()
  })

  it('①b 只有状态命中也算（wait_review 但时间线没有 headless_result）：判据不依赖单一线索', async () => {
    const { store, host, actions } = await setup()
    const row = await seedTurn(store, { withResult: false })
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: { text: 'x' } })
    ).rejects.toThrow(/当前状态 wait_review 在轮次已结束集合里/)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect(store.__audits().map((entry) => entry.kind)).not.toContain('task.injected')
    await store.close()
  })

  it('①c done / failed 同样拒发（终态下 pane 里的进程早已退出）', async () => {
    const { store, host, actions } = await setup()
    for (const status of ['done', 'failed']) {
      const row = await seedTurn(store, { status, withResult: false })
      await expect(
        actions.action({ action: 'inject', taskId: row.id, payload: { text: 'x' } })
      ).rejects.toThrow(new RegExp(`当前状态 ${status} 在轮次已结束集合里`))
    }
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect(store.__audits().map((entry) => entry.kind)).not.toContain('task.injected')
    await store.close()
  })

  it('② running 且 paneKey 可用：与今天完全一致（sendText + task.injected + 状态不变）——防把正常通道一起焊死', async () => {
    const { store, host, observer, actions } = await setup()
    const row = await seedTurn(store, { status: 'running', withResult: false })
    expect(
      await actions.action({ action: 'inject', taskId: row.id, payload: { text: '补一句' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).toHaveBeenCalledWith({
      terminalId: 'term-1',
      text: '补一句',
      enter: true
    })
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.injected')
    expect((await store.getTask(row.id)).status).toBe('running')
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it('②b paused 放行（不在轮次已结束集合里，注入还给调度器接手前的终端）', async () => {
    const { store, host, actions } = await setup()
    const row = await seedTurn(store, { status: 'paused', withResult: false })
    expect(
      await actions.action({ action: 'inject', taskId: row.id, payload: { text: '别急着续' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).toHaveBeenCalledTimes(1)
    await store.close()
  })

  it('③ 事件乱序（有 headless_result 但状态仍 running）：以 headless_result 为准拒发', async () => {
    const { store, host, actions } = await setup()
    const row = await seedTurn(store, { status: 'running', withResult: true })
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: { text: 'x' } })
    ).rejects.toThrow(/最近一条 'launched' 之后出现过 'headless_result'/)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect(store.__audits().map((entry) => entry.kind)).not.toContain('task.injected')
    await store.close()
  })

  it('③b 新一轮 launched 在 result 之后：锚点重新起算，判据不许把续跑后的回合永久判死', async () => {
    const { store, host, actions } = await setup()
    const row = await seedTurn(store, { withResult: true, status: 'wait_review' })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.appendEvent(row.id, 'launched', { runId: 'w2', paneKey: 'term-2' })
    expect(
      await actions.action({ action: 'inject', taskId: row.id, payload: { text: '续跑补充' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).toHaveBeenLastCalledWith({
      terminalId: 'term-2',
      text: '续跑补充',
      enter: true
    })
    await store.close()
  })

  it('④ answer 的两条路径一致：paused 与 failed 都走 detail.text 不碰终端', async () => {
    const { store, host, actions } = await setup()
    const paused = await seedTurn(store, { status: 'paused', withResult: false })
    expect(
      await actions.action({ action: 'answer', taskId: paused.id, payload: { text: '按 B 走' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect((await store.getTask(paused.id)).status).toBe('queued')
    const pausedTransition = (await store.listEvents(paused.id))
      .filter((event) => event.kind === 'transition')
      .at(-1)
    expect(pausedTransition.payload).toMatchObject({
      from: 'paused',
      to: 'queued',
      reason: 'answered',
      detail: { from: 'paused', to: 'queued', text: '按 B 走' }
    })
    const failed = await seedTurn(store, { status: 'failed', withResult: true })
    expect(
      await actions.action({ action: 'answer', taskId: failed.id, payload: { text: '补这段' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    const transitioned = (await store.listEvents(failed.id))
      .filter((event) => event.kind === 'transition')
      .at(-1)
    expect(transitioned.payload).toMatchObject({
      from: 'failed',
      to: 'queued',
      reason: 'resumed_by_user',
      detail: { from: 'failed', text: '补这段' }
    })
    expect(store.__audits().map((entry) => entry.kind)).toContain('task.answered')
    expect(store.__audits().map((entry) => entry.kind)).not.toContain('task.injected')
    await store.close()
  })
})

/**
 * F-733 §4.1：信号 2 的归属只认 **run_id 列**（store 出口把 events.run_id 投影成 runId）。
 * 规则 A（有列）＝本回合链上存在 headless_result，**不看位置**；规则 B（列取不到）＝退回顺序兜底判据。
 */
describe('F-733 inject 的轮次已结束判据按 run_id 列归属', () => {
  /** run 才落 run_id 列（省略＝历史行没这列）；ws 只进 payload.runId，被当成归属即为串台。 */
  const launch = (store, id, { paneKey, ws = 'WS', run } = {}) =>
    store.appendEvent(id, 'launched', { runId: ws, paneKey }, run ? { runId: run } : {})
  const roundResult = (store, id, { ws = 'WS', run } = {}) =>
    store.appendEvent(id, 'headless_result', { runId: ws }, run ? { runId: run } : {})
  const inject = (actions, id, text = 'x') =>
    actions.action({ action: 'inject', taskId: id, payload: { text } })

  it('A-命中：本回合 run_id 链上有 headless_result ⇒ 拒，消息点名规则 A 且保留 reject→answer 出路', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await launch(store, row.id, { paneKey: 'term-1', run: 'R1' })
    await roundResult(store, row.id, { run: 'R1' })
    const message = await inject(actions, row.id, '补救口径').catch((cause) => cause.message)
    expect(message).toContain(
      "规则 A（run_id 归属）：本回合 run_id R1 的链上出现过 'headless_result'"
    )
    expect(message).toContain('F-206')
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect(store.__audits().map((entry) => entry.kind)).not.toContain('task.injected')
    await store.close()
  })

  it('A-漏判修复：result 入账后又追加一条同 run_id 的 launched（capture 合并路径）⇒ 仍拒（旧顺序判据在这里放行）', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await launch(store, row.id, { paneKey: 'term-1', run: 'R1' })
    await roundResult(store, row.id, { run: 'R1' })
    await launch(store, row.id, { paneKey: 'term-1', run: 'R1' })
    await expect(inject(actions, row.id)).rejects.toThrow(/规则 A（run_id 归属）/)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    await store.close()
  })

  it('A-误判修复：旧轮 result 不论落在哪儿都不判死本回合 ⇒ 新轮 launched 放行（③b 的新判据版）', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await launch(store, row.id, { paneKey: 'term-1', run: 'R1' })
    await roundResult(store, row.id, { run: 'R1' })
    await launch(store, row.id, { paneKey: 'term-2', run: 'R2' })
    expect(await inject(actions, row.id, '续跑补充')).toEqual({ ok: true })
    expect(host.terminal.sendText).toHaveBeenLastCalledWith({
      terminalId: 'term-2',
      text: '续跑补充',
      enter: true
    })
    await roundResult(store, row.id, { run: 'R1' })
    expect(await inject(actions, row.id, '再来一句')).toEqual({ ok: true })
    await store.close()
  })

  it('B-兜底：本回合 launched 没有 run_id 列 + 其后有 result ⇒ 拒，消息写明走的是兜底判据及其理由', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await roundResult(store, row.id)
    await expect(inject(actions, row.id)).rejects.toThrow(
      /规则 B（本回合 launched 无 run_id 列，退回顺序判据）：最近一条 'launched' 之后出现过 'headless_result'/
    )
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    await store.close()
  })

  it('两空间不互换：payload.runId 相同、run_id 列不同的两条链不许串台；本回合链盖章才算结束', async () => {
    const { store, actions } = await setup()
    const row = await seedRunningTask(store)
    await launch(store, row.id, { paneKey: 'term-1', ws: 'WS-shared', run: 'R1' })
    await roundResult(store, row.id, { ws: 'WS-shared', run: 'R1' })
    await launch(store, row.id, { paneKey: 'term-2', ws: 'WS-shared', run: 'R2' })
    expect(await inject(actions, row.id, '新轮的话')).toEqual({ ok: true })
    await roundResult(store, row.id, { ws: 'WS-shared', run: 'R2' })
    await expect(inject(actions, row.id)).rejects.toThrow(
      /规则 A（run_id 归属）：本回合 run_id R2 的链上出现过 'headless_result'/
    )
    await store.close()
  })

  it('状态命中与事件命中同时出现 ⇒ 两段串都在（沿用「；」连接），事件那段点名规则 A', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await launch(store, row.id, { paneKey: 'term-1', run: 'R1' })
    await roundResult(store, row.id, { run: 'R1' })
    await store.transitionTask(row.id, 'wait_review', { actor: 'agent' })
    const message = await inject(actions, row.id).catch((cause) => cause.message)
    expect(message).toContain('当前状态 wait_review 在轮次已结束集合里；规则 A（run_id 归属）')
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    await store.close()
  })
})

/**
 * F-404 后半：任务被驳回落到 failed 之后的人工续跑入口。
 * 状态机（shared/fleet-core.mjs TASK_TRANSITIONS）一直留着 failed→queued 这条「唯一的失败复用通道」，
 * 但 resume/answer 的入口校验先把自己关在 paused 里 → 驳回后只能重开单、丢掉分支上下文。
 * 迁移事件的形状是跨模块契约（调度器按「最后一条入队 transition 的 reason==='resumed_by_user'
 * 且 detail.text 非空」把答复取作新 prompt），所以逐字断言放在真库（sqlite）用例里：
 * main.mjs 的内存兜底 store 的 transitionTask 不落 detail，验不了这条契约。
 */
describe('fleet.action resume / answer 的 failed 续跑（F-404 × F-206）', () => {
  /** 真库形状：生产 store 用 sqlite（内存兜底 store 没有 detail 通道）。 */
  async function sqliteSetup() {
    const store = await createFleetStore(':memory:')
    return await setupWith(store)
  }

  /** 种一个已派发并走到 wait_review 的任务（真机 T-18 的驳回现场，只差最后一步 reject/failed）。 */
  async function seedDispatchedTask(store) {
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'agent' })
    return row
  }

  it('failed + answer：入队事件的 payload 逐字等于契约；terminal.sendText 一次都没被调用', async () => {
    const { store, host, actions } = await sqliteSetup()
    const row = await seedDispatchedTask(store)
    expect(
      await actions.action({ action: 'reject', taskId: row.id, payload: { note: '漏了回归' } })
    ).toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('failed')
    const text = '驳回点已补，按方案 B 继续'
    expect(await actions.action({ action: 'answer', taskId: row.id, payload: { text } })).toEqual({
      ok: true
    })
    // failed 的终端里进程已退出：打字进去只会静默丢失，那是骗人的成功，必须一次都不发
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    const fresh = await store.getTask(row.id)
    expect(fresh.status).toBe('queued')
    expect(fresh.resumedCount).toBe(1) // 人工重试计入续跑次数
    const transition = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'transition')
      .at(-1)
    expect(transition.payload).toEqual({
      from: 'failed',
      to: 'queued',
      reason: 'resumed_by_user',
      actor: 'user',
      detail: { from: 'failed', text }
    })
    const audits = await store.listAudits({ taskId: row.id })
    expect(audits.find((entry) => entry.kind === 'task.answered')?.detail).toMatchObject({
      taskId: row.id,
      from: 'failed',
      to: 'queued',
      textLength: text.length,
      resumedCount: 1
    })
    await store.close()
  })

  it('paused 两条入口：answer 走 reason answered + detail.text（不碰终端），resume 带 detail.from', async () => {
    const { store, host, actions } = await sqliteSetup()
    const answered = await seedRunningTask(store)
    await store.transitionTask(answered.id, 'paused', { actor: 'scheduler', reason: 'timeout' })
    expect(
      await actions.action({ action: 'answer', taskId: answered.id, payload: { text: '继续' } })
    ).toEqual({ ok: true })
    // G6.2：paused 答复不再注入旧终端，文本随 detail.text 交给调度器续跑投递
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    expect(
      (await store.listEvents(answered.id)).filter((event) => event.kind === 'transition').at(-1)
        .payload
    ).toEqual({
      from: 'paused',
      to: 'queued',
      reason: 'answered',
      actor: 'user',
      detail: { from: 'paused', to: 'queued', text: '继续' }
    })
    const resumed = await seedRunningTask(store)
    await store.transitionTask(resumed.id, 'paused', { actor: 'agent' })
    await actions.action({ action: 'resume', taskId: resumed.id })
    expect(
      (await store.listEvents(resumed.id)).filter((event) => event.kind === 'transition').at(-1)
        .payload
    ).toEqual({
      from: 'paused',
      to: 'queued',
      reason: 'resumed_by_user',
      actor: 'user',
      detail: { from: 'paused' }
    })
    expect((await store.getTask(resumed.id)).resumedCount).toBe(0)
    await store.close()
  })

  it('failed + resume：detail 只有 from（不带 text），resumed_count 按轮次累加，分支线索不动', async () => {
    const { store, host, actions } = await sqliteSetup()
    const row = await seedDispatchedTask(store)
    await store.setTaskWorktree(row.id, {
      base: 'main',
      branch: 'fleet-agent/agent-18',
      worktreeName: 'wt-18',
      worktreePath: 'D:/wt/agent-18'
    })
    await store.transitionTask(row.id, 'failed', {
      reason: 'review_rejected',
      actor: 'user',
      detail: { note: 'n' }
    })
    // reject 不是 failed 的续跑入口（它只服务两个人工关口），别让它顺手覆盖新通道
    await expect(actions.action({ action: 'reject', taskId: row.id })).rejects.toThrow(
      /当前状态 failed/
    )
    await actions.action({ action: 'resume', taskId: row.id })
    const transition = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'transition')
      .at(-1)
    expect(transition.payload).toEqual({
      from: 'failed',
      to: 'queued',
      reason: 'resumed_by_user',
      actor: 'user',
      detail: { from: 'failed' }
    })
    expect((await store.getTask(row.id)).resumedCount).toBe(1)
    // F-404 验收句「驳回后分支仍在」：续跑不擦派发产物（调度器要靠它复用同一 worktree）
    expect(await store.getTask(row.id)).toMatchObject({
      branch: 'fleet-agent/agent-18',
      worktreeName: 'wt-18',
      worktreePath: 'D:/wt/agent-18',
      base: 'main'
    })
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    // 再失败再续跑：计数累加（看板要看得出这是第几轮）
    await store.transitionTask(row.id, 'running', { actor: 'scheduler' })
    await store.transitionTask(row.id, 'failed', { reason: 'launch_failed', actor: 'scheduler' })
    await actions.action({ action: 'resume', taskId: row.id })
    expect((await store.getTask(row.id)).resumedCount).toBe(2)
    expect((await store.getTask(row.id)).branch).toBe('fleet-agent/agent-18')
    await store.close()
  })

  it('failed + answer 的记账：audit/intervention 点名 from=failed→to=queued 并推快照', async () => {
    const { store, host, observer, actions } = await setup()
    const row = await seedDispatchedTask(store)
    await store.transitionTask(row.id, 'failed', {
      reason: 'review_rejected',
      actor: 'user',
      detail: { note: 'n' }
    })
    expect(
      await actions.action({ action: 'answer', taskId: row.id, payload: { text: '已修' } })
    ).toEqual({ ok: true })
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    const audits = store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.answered')
    expect(audits.at(-1).detail).toMatchObject({
      taskId: row.id,
      from: 'failed',
      to: 'queued',
      textLength: 2,
      resumedCount: 1
    })
    const intervention = (await store.listEvents(row.id))
      .filter((event) => event.kind === 'intervention')
      .at(-1)
    expect(intervention.payload).toMatchObject({
      kind: 'answer',
      text: '已修',
      from: 'failed',
      to: 'queued'
    })
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it('派发前就失败（launch_failed，时间线没有 launched）：answer 不再被「没有终端记录」误拒', async () => {
    const { store, host, actions } = await setup()
    const row = await store.createTask({ title: '还没起来就死了', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'failed', { reason: 'launch_failed', actor: 'scheduler' })
    expect(
      await actions.action({ action: 'answer', taskId: row.id, payload: { text: '换个基线再试' } })
    ).toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('queued')
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    // 同一条任务的纯重试同样不需要终端记录
    await store.transitionTask(row.id, 'running', { actor: 'scheduler' })
    await store.transitionTask(row.id, 'failed', { reason: 'launch_failed', actor: 'scheduler' })
    expect(await actions.action({ action: 'resume', taskId: row.id })).toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('queued')
    await store.close()
  })

  it('熔断已打开（连败 + circuit_open 记账）：人工续跑照常放行——F-306 只掐自动重试', async () => {
    const { store, actions } = await setup()
    const row = await store.createTask({ title: '连败', prompt: 'p', projectId: 'alpha' })
    for (let round = 0; round < 3; round += 1) {
      await store.transitionTask(row.id, 'queued', { actor: 'test' })
      await store.transitionTask(row.id, 'running', { actor: 'test' })
      await store.transitionTask(row.id, 'failed', { reason: 'timeout_final', actor: 'scheduler' })
    }
    await store.recordIntervention(row.id, 'needs_you', {
      reason: 'circuit_open',
      streak: 3,
      limit: 3
    })
    await store.appendAudit('circuit_open', { taskId: row.id, streak: 3, limit: 3 })
    expect((await store.getTask(row.id)).status).toBe('failed')
    expect(await actions.action({ action: 'resume', taskId: row.id })).toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('queued')
    // 续跑不清护栏记录（熔断事实要留在库里）
    expect(store.__audits().map((entry) => entry.kind)).toContain('circuit_open')
    await store.close()
  })

  it('其余状态一律拒绝：错误文案点名当前状态，终端、状态、计数都不动', async () => {
    const { store, host, actions } = await setup()
    /** @type {Array<[string, string]>} */
    const seeds = []
    const pending = await store.createTask({ title: '待批准', prompt: 'p', projectId: 'alpha' })
    seeds.push([pending.id, 'pending_approval'])
    const queued = await store.createTask({ title: '排队', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask(queued.id, 'queued', { actor: 'test' })
    seeds.push([queued.id, 'queued'])
    const running = await seedRunningTask(store)
    seeds.push([running.id, 'running'])
    const review = await seedRunningTask(store)
    await store.transitionTask(review.id, 'wait_review', { actor: 'agent' })
    seeds.push([review.id, 'wait_review'])
    const done = await seedRunningTask(store)
    await store.transitionTask(done.id, 'wait_review', { actor: 'agent' })
    await store.transitionTask(done.id, 'done', { actor: 'user' })
    seeds.push([done.id, 'done'])
    for (const [taskId, status] of seeds) {
      await expect(actions.action({ action: 'resume', taskId })).rejects.toThrow(
        new RegExp(`当前状态 ${status}，只有已暂停（paused）或失败（failed）可以续跑`)
      )
      await expect(
        actions.action({ action: 'answer', taskId, payload: { text: 'x' } })
      ).rejects.toThrow(
        new RegExp(`当前状态 ${status}，只有已暂停（paused）或失败（failed）可以带答复续跑`)
      )
      expect((await store.getTask(taskId)).status).toBe(status)
      expect((await store.getTask(taskId)).resumedCount).toBe(0)
    }
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    await store.close()
  })

  it('failed + answer 仍要文本（1..4096）；非法文本不入库', async () => {
    const { store, actions } = await setup()
    const row = await seedDispatchedTask(store)
    await store.transitionTask(row.id, 'failed', { reason: 'review_rejected', actor: 'user' })
    await expect(
      actions.action({ action: 'answer', taskId: row.id, payload: { text: '' } })
    ).rejects.toThrow(/payload\.text/)
    await expect(actions.action({ action: 'answer', taskId: row.id, payload: {} })).rejects.toThrow(
      /payload\.text/
    )
    await expect(
      actions.action({
        action: 'answer',
        taskId: row.id,
        payload: { text: 'x'.repeat(ACTION_TEXT_MAX + 1) }
      })
    ).rejects.toThrow(/payload\.text/)
    expect((await store.getTask(row.id)).status).toBe('failed')
    await store.close()
  })

  it('done 不可再动：入口先点名 done；状态机自身拒绝时错误原样抛出（不粉饰成 ok，也不留半次计数）', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'agent' })
    await store.transitionTask(row.id, 'done', { actor: 'user' })
    await expect(actions.action({ action: 'resume', taskId: row.id })).rejects.toThrow(
      /当前状态 done/
    )
    await expect(
      actions.action({ action: 'answer', taskId: row.id, payload: { text: 'x' } })
    ).rejects.toThrow(/当前状态 done/)
    // 兜底路径：入口校验被绕过（并发迁移抢先推走了行，动作拿到的是旧状态快照）时，store 的拒绝必须冒出来
    const baseGetTask = store.getTask.bind(store)
    store.getTask = async (taskId) => {
      const current = await baseGetTask(taskId)
      return current ? { ...current, status: 'failed' } : null
    }
    await expect(actions.action({ action: 'resume', taskId: row.id })).rejects.toThrow(
      /非法迁移 done → queued/
    )
    await expect(
      actions.action({ action: 'answer', taskId: row.id, payload: { text: 'x' } })
    ).rejects.toThrow(/非法迁移 done → queued/)
    store.getTask = baseGetTask
    expect((await store.getTask(row.id)).status).toBe('done')
    expect((await store.getTask(row.id)).resumedCount).toBe(0)
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    const auditKinds = store.__audits().map((entry) => entry.kind)
    expect(auditKinds).not.toContain('task.resumed')
    expect(auditKinds).not.toContain('task.answered')
    await store.close()
  })
})

describe('fleet.action focus（F-503 聚焦终端）', () => {
  it('成功：定位最近 launched 的 paneKey → terminal.focus({terminalId})，状态不变、intervention + audit + 推快照', async () => {
    const { store, host, observer, actions } = await setup()
    const row = await seedRunningTask(store)
    // 两条 launched：取最近一条的 paneKey（与 inject/answer 同一定位机制）
    await store.appendEvent(row.id, 'launched', { runId: 'w2', paneKey: 'term-2' })
    expect(await actions.action({ action: 'focus', taskId: row.id })).toEqual({ ok: true })
    expect(host.terminal.focus).toHaveBeenCalledTimes(1)
    expect(host.terminal.focus).toHaveBeenCalledWith({ terminalId: 'term-2' })
    // 视图动作：状态不迁移
    expect((await store.getTask(row.id)).status).toBe('running')
    const events = await store.listEvents(row.id)
    const intervention = events.filter((event) => event.kind === 'intervention').at(-1)
    expect(intervention.payload).toMatchObject({
      kind: 'focus',
      terminalId: 'term-2',
      workspaceId: 'w2'
    })
    const audits = store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.focused')
    expect(audits.find((entry) => entry.kind === 'task.focused').detail).toMatchObject({
      taskId: row.id,
      terminalId: 'term-2'
    })
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it('focused:false：记 intervention(outcome=not_focused) + audit(task.focus_failed) 并报清晰错误', async () => {
    const { store, host, actions } = await setup()
    const row = await seedRunningTask(store)
    host.terminal.focus.mockResolvedValueOnce({ focused: false })
    await expect(actions.action({ action: 'focus', taskId: row.id })).rejects.toThrow(/未能聚焦/)
    expect((await store.getTask(row.id)).status).toBe('running')
    const audits = store.__audits()
    expect(audits.map((entry) => entry.kind)).toContain('task.focus_failed')
    expect(audits.find((entry) => entry.kind === 'task.focus_failed').detail).toMatchObject({
      taskId: row.id,
      terminalId: 'term-1'
    })
    const events = await store.listEvents(row.id)
    expect(
      events.some(
        (event) => event.kind === 'intervention' && event.payload.outcome === 'not_focused'
      )
    ).toBe(true)
    await store.close()
  })

  it('pending_approval：还没派发就报错，不触碰 host', async () => {
    const { store, host, actions } = await setup()
    await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    await expect(actions.action({ action: 'focus', taskId: 'T-1' })).rejects.toThrow(
      /还没派发（pending_approval）/
    )
    expect(host.terminal.focus).not.toHaveBeenCalled()
    await store.close()
  })

  it('没有 launched 记录：报与 inject/answer 同款的「时间线没有可用的终端记录」错误', async () => {
    const { store, host, actions } = await setup()
    const row = await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await expect(actions.action({ action: 'focus', taskId: row.id })).rejects.toThrow(
      /时间线没有可用的终端记录（'launched' 事件的 paneKey/
    )
    expect(host.terminal.focus).not.toHaveBeenCalled()
    await store.close()
  })

  it('宿主桥没有 terminal.focus（窄接口未包装）：报清晰错误而不是 TypeError', async () => {
    const { store, actions } = await setup({
      host: { terminal: { sendText: vi.fn(async () => ({ accepted: true })) } }
    })
    const row = await seedRunningTask(store)
    await expect(actions.action({ action: 'focus', taskId: row.id })).rejects.toThrow(
      /不支持 terminal\.focus（需要 Orca host API ≥1\.7 \/ capability workspace:write）/
    )
    await store.close()
  })
})

describe('fleet.action markSeen 与入参校验', () => {
  it('markSeen：清 observer 的 unseen 标记并推快照；未知任务报错', async () => {
    const { store, observer, actions } = await setup()
    await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    expect(await actions.action({ action: 'markSeen', taskId: 'T-1' })).toEqual({ ok: true })
    expect(observer.clearSeen).toHaveBeenCalledWith('T-1')
    expect(observer.emit).toHaveBeenCalled()
    await expect(actions.action({ action: 'markSeen', taskId: 'T-99' })).rejects.toThrow(
      /任务 T-99 不存在/
    )
    await store.close()
  })

  it('未知 action / 缺 taskId / 非对象入参都报清晰错误', async () => {
    const { actions } = await setup()
    await expect(actions.action({ action: 'merge', taskId: 'T-1' })).rejects.toThrow(
      /未知动作 "merge"（支持 approve\|reject\|inject\|answer\|pause\|resume\|cancel\|focus\|markSeen\|salvage）/
    )
    await expect(actions.action({ action: 'approve' })).rejects.toThrow(/taskId/)
    await expect(actions.action(undefined)).rejects.toThrow(/未知动作/)
  })
})

describe('createTaskActions 构造校验', () => {
  it('缺 store / observer / host 时同步抛 TypeError', async () => {
    expect(() => createTaskActions({})).toThrow(TypeError)
    const store = createInMemoryFleetStore()
    expect(() => createTaskActions({ store, observer: fakeObserver(), host: undefined })).toThrow(
      TypeError
    )
    expect(() =>
      createTaskActions({ store, observer: { emit: async () => ({}) }, host: fakeHost() })
    ).toThrow(TypeError)
    await store.close()
  })
})

describe('fleet.action approve 的 fork+PR 通道（wait_review→done）', () => {
  const TOKEN = 'ghs_secret_token_for_tests'

  /** mock 的 PR 依赖：push 成功 + GitHub API 201。 */
  function fakePrDeps({
    execFileImpl = async () => ({ stdout: '', stderr: '' }),
    status = 201,
    payload = { number: 42, html_url: 'https://github.com/HKUDS/DeepTutor/pull/42' }
  } = {}) {
    return {
      execFile: vi.fn(execFileImpl),
      fetch: vi.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(payload)
      }))
    }
  }

  /** 种一个指定项目/标题的任务并推到 wait_review。 */
  async function seedWaitReview(
    store,
    { title = '修复派发竞态 #123', projectId = 'DeepTutor', prompt = '把竞态修掉并补回归测试' } = {}
  ) {
    const row = await store.createTask({ title, prompt, projectId })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    return row
  }

  it('成功：push fork + POST /pulls → setTaskReview({prUrl})、audit pr.created、结果带 prUrl/prNumber；token 不进 argv/audit/intervention', async () => {
    const prDeps = fakePrDeps()
    const { store, observer, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    withPrSupport(store)
    const row = await seedWaitReview(store)
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out).toEqual({
      ok: true,
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      prNumber: 42
    })
    expect((await store.getTask(row.id)).status).toBe('done')

    // setTaskReview（并行智能体固定签名）被调用
    expect(store.setTaskReview).toHaveBeenCalledWith(row.id, {
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42'
    })

    // push：argv 无 token、URL 是 fork 位置参数、凭据只走 env.GH_TOKEN
    expect(prDeps.execFile).toHaveBeenCalledTimes(1)
    const [gitFile, gitArgs, gitOpts] = prDeps.execFile.mock.calls[0]
    expect(gitFile).toBe('git')
    expect(gitArgs).toContain('-C')
    expect(gitArgs.join(' ')).not.toContain(TOKEN)
    expect(gitArgs.join(' ')).toContain('https://github.com/wmym/DeepTutor.git')
    expect(gitArgs.join(' ')).toContain(
      `refs/heads/fleet-agent/agent-${row.id}:refs/heads/fleet-agent/agent-${row.id}`
    )
    // §1.3 之后第二条 `-c` 是 `credential.helper=<片段>`（裸片段会让 Git 2.56.1 解析失败）
    expect(gitArgs.find((arg) => arg.includes('credential.helper=!f('))).not.toContain(TOKEN)
    expect(gitOpts.env.GH_TOKEN).toBe(TOKEN)

    // POST /repos/HKUDS/DeepTutor/pulls：head 跨 fork 记法、base dev、正文含 Fixes #123
    expect(prDeps.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = prDeps.fetch.mock.calls[0]
    expect(url).toBe('https://api.github.com/repos/HKUDS/DeepTutor/pulls')
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    const body = JSON.parse(init.body)
    expect(body.head).toBe(`wmym:fleet-agent/agent-${row.id}`)
    expect(body.base).toBe('dev')
    expect(body.body).toContain('Fixes #123')
    expect(init.body).not.toContain(TOKEN)

    // audit / intervention 记录 PR 结果，且任何持久化内容都不含 token
    const audits = store.__audits()
    expect(audits.find((entry) => entry.kind === 'pr.created').detail).toMatchObject({
      taskId: row.id,
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      prNumber: 42,
      head: `fleet-agent/agent-${row.id}`,
      base: 'dev'
    })
    // D45：这条命中来自源码默认（没挂 KV），事后能在库里区分「默认」与「运行期」。
    expect(store.__audits().find((entry) => entry.kind === 'pr.created').detail.mapSource).toBe(
      'default'
    )
    expect(JSON.stringify(audits)).not.toContain(TOKEN)
    const events = await store.listEvents(row.id)
    const intervention = events.filter((event) => event.kind === 'intervention').at(-1)
    expect(intervention.payload).toMatchObject({
      kind: 'pr',
      outcome: 'created',
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42'
    })
    expect(JSON.stringify(events)).not.toContain(TOKEN)
    expect(observer.emit).toHaveBeenCalled()
    await store.close()
  })

  it('未知项目：跳过 PR（不触网/不触 git），记 intervention + audit pr.skipped，结果带 prError；迁移照常 done', async () => {
    const prDeps = fakePrDeps()
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    withPrSupport(store)
    const row = await seedWaitReview(store, { projectId: 'alpha' })
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.ok).toBe(true)
    expect(out.prError).toMatch(/项目 "alpha" 不在 fork\+PR 映射里（支持 deeptutor）/)
    expect(out.prUrl).toBeUndefined()
    expect(prDeps.fetch).not.toHaveBeenCalled()
    expect(prDeps.execFile).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('done')
    expect(store.__audits().find((entry) => entry.kind === 'pr.skipped').detail.reason).toMatch(
      /跳过 PR 创建/
    )
    expect(
      (await store.listEvents(row.id)).some(
        (event) => event.kind === 'intervention' && event.payload.outcome === 'skipped'
      )
    ).toBe(true)
    await store.close()
  })

  /**
   * 真机形态的 observer：项目 id 是宿主 UUID、name 才是人类可读名（fakeObserver 里
   * name===id，盖不住这个形状）。
   * @param {{ id: string, name: string }[]} projects
   */
  function uuidObserver(projects) {
    return {
      emit: vi.fn(async () => ({ posted: true })),
      clearSeen: vi.fn(),
      snapshot: vi.fn(async () => ({
        revision: 1,
        tasks: [],
        projects: projects.map((project) => ({ ...project, active: 0, limit: 3 }))
      }))
    }
  }

  it('projectId 是宿主 UUID：按快照项目名回落命中映射（真机 approve 不会永远 miss）', async () => {
    const prDeps = fakePrDeps()
    const store = createInMemoryFleetStore()
    await store.open()
    withPrSupport(store)
    const observer = uuidObserver([
      { id: '1f60a88f-8ee5-4ef2-a7c9-13c4effd4cc9', name: 'DeepTutor' }
    ])
    const actions = createTaskActions({
      store,
      observer,
      host: fakeHost(),
      prDeps,
      githubTokenProvider: async () => TOKEN
    })
    const row = await seedWaitReview(store, { projectId: '1f60a88f-8ee5-4ef2-a7c9-13c4effd4cc9' })
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out).toEqual({
      ok: true,
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      prNumber: 42
    })
    expect(prDeps.fetch).toHaveBeenCalledTimes(1)
    expect(prDeps.fetch.mock.calls[0][0]).toBe('https://api.github.com/repos/HKUDS/DeepTutor/pulls')
    expect(store.__audits().find((entry) => entry.kind === 'pr.created').detail.taskId).toBe(row.id)
    await store.close()
  })

  it('UUID 项目且快照名不在映射里：跳过 PR（名称回落不会乱命中）', async () => {
    const prDeps = fakePrDeps()
    const store = createInMemoryFleetStore()
    await store.open()
    withPrSupport(store)
    const observer = uuidObserver([
      { id: '1f60a88f-8ee5-4ef2-a7c9-13c4effd4cc9', name: 'acceptance' }
    ])
    const actions = createTaskActions({
      store,
      observer,
      host: fakeHost(),
      prDeps,
      githubTokenProvider: async () => TOKEN
    })
    const row = await seedWaitReview(store, { projectId: '1f60a88f-8ee5-4ef2-a7c9-13c4effd4cc9' })
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.prError).toMatch(/不在 fork\+PR 映射里（支持 deeptutor）/)
    expect(prDeps.fetch).not.toHaveBeenCalled()
    expect(prDeps.execFile).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('done')
    await store.close()
  })

  it('快照读失败：只剩 projectId 直查，未命中就跳过（不因映射回落把 approve 打崩）', async () => {
    const prDeps = fakePrDeps()
    const store = createInMemoryFleetStore()
    await store.open()
    withPrSupport(store)
    const observer = {
      emit: vi.fn(async () => ({ posted: true })),
      clearSeen: vi.fn(),
      snapshot: vi.fn(async () => {
        throw new Error('observer 快照不可读')
      })
    }
    const actions = createTaskActions({
      store,
      observer,
      host: fakeHost(),
      prDeps,
      githubTokenProvider: async () => TOKEN
    })
    const row = await seedWaitReview(store, { projectId: 'alpha' })
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.prError).toMatch(/不在 fork\+PR 映射里/)
    expect((await store.getTask(row.id)).status).toBe('done')
    await store.close()
  })

  it('缺 token（provider 返回 null / 抛错 / 未配置）：跳过 PR，记 pr.skipped；迁移照常 done', async () => {
    for (const githubTokenProvider of [
      async () => null,
      async () => {
        throw new Error('provider boom')
      },
      undefined
    ]) {
      const prDeps = fakePrDeps()
      const { store, actions } = await setup({
        deps: { prDeps, ...(githubTokenProvider ? { githubTokenProvider } : {}) }
      })
      withPrSupport(store)
      const row = await seedWaitReview(store)
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/GitHub token 缺失（githubTokenProvider 未配置或返回空）/)
      expect(prDeps.fetch).not.toHaveBeenCalled()
      expect(prDeps.execFile).not.toHaveBeenCalled()
      expect((await store.getTask(row.id)).status).toBe('done')
      expect(store.__audits().map((entry) => entry.kind)).toContain('pr.skipped')
      await store.close()
    }
  })

  it('缺 worktreePath：跳过 PR（不触网/不触 git），记 pr.skipped；迁移照常 done', async () => {
    const prDeps = fakePrDeps()
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    // withPrSupport 不挂 worktreePath：getTask 原样返回（worktreePath 字段并行智能体尚未落库）
    const baseGetTask = store.getTask.bind(store)
    store.getTask = async (taskId) => baseGetTask(taskId)
    const row = await seedWaitReview(store)
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.prError).toMatch(/缺少 worktreePath（worktree 绝对路径尚未落库）/)
    expect(prDeps.fetch).not.toHaveBeenCalled()
    expect(prDeps.execFile).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('done')
    await store.close()
  })

  it('push 失败：记 pr.failed，结果带 prError（token 被脱敏）；迁移照常 done、不调 setTaskReview', async () => {
    const prDeps = fakePrDeps({
      execFileImpl: async () => {
        throw new Error(`fatal: Authentication failed for ${TOKEN}`)
      }
    })
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    withPrSupport(store)
    const row = await seedWaitReview(store)
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.ok).toBe(true)
    expect(out.prError).toContain(
      `git push 到 fork wmym/DeepTutor 失败（branch=fleet-agent/agent-${row.id}）`
    )
    expect(out.prError).not.toContain(TOKEN)
    expect(out.prError).toContain('[redacted]')
    expect(prDeps.fetch).not.toHaveBeenCalled()
    expect(store.setTaskReview).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('done')
    expect(store.__audits().map((entry) => entry.kind)).toContain('pr.failed')
    await store.close()
  })

  it('HTTP 401：记 pr.failed + prError（无 token）；标题 >70 字被截到 ≤70', async () => {
    const prDeps = fakePrDeps({ status: 401, payload: { message: 'Bad credentials' } })
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    withPrSupport(store)
    const row = await seedWaitReview(store, { title: '超长标题'.repeat(30) + ' #77' })
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.prError).toMatch(/HTTP 401.*Bad credentials/)
    expect(out.prError).not.toContain(TOKEN)
    expect(store.setTaskReview).not.toHaveBeenCalled()
    expect(store.__audits().map((entry) => entry.kind)).toContain('pr.failed')
    expect(prDeps.execFile).toHaveBeenCalledTimes(1)
    const body = JSON.parse(prDeps.fetch.mock.calls[0][1].body)
    expect(body.title.length).toBeLessThanOrEqual(70)
    expect(body.body).toContain('Fixes #77')
    await store.close()
  })

  it('store 没落 setTaskReview（旧桩）时 PR 成功不回滚：结果带 prUrl/prNumber；pending_approval→queued 不触发 PR', async () => {
    const prDeps = fakePrDeps()
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    // 只补 worktreePath，不挂 setTaskReview（模拟 store 扩展未落地）
    const baseGetTask = store.getTask.bind(store)
    store.getTask = async (taskId) => {
      const row = await baseGetTask(taskId)
      return row ? { ...row, worktreePath: 'D:/wt/x' } : null
    }
    const row = await seedWaitReview(store)
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out).toEqual({
      ok: true,
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      prNumber: 42
    })
    await store.close()

    // pending_approval→queued（批准派发）不做 PR
    const prDeps2 = fakePrDeps()
    const ctx = await setup({ deps: { prDeps2, githubTokenProvider: async () => TOKEN } })
    withPrSupport(ctx.store)
    await ctx.store.createTask({ title: 't', prompt: 'p', projectId: 'DeepTutor' })
    expect(await ctx.actions.action({ action: 'approve', taskId: 'T-1' })).toEqual({ ok: true })
    expect(prDeps2.fetch).not.toHaveBeenCalled()
    expect(prDeps2.execFile).not.toHaveBeenCalled()
    expect(ctx.store.__audits().map((entry) => entry.kind)).not.toContain('pr.created')
    await ctx.store.close()
  })

  /**
   * D45：映射从编译期字面量改成「运行期 KV 覆盖 ∪ 源码默认」，并把 pr.skipped 的四层成因分开。
   * 钉两件事：① 真机那种「projectId 是宿主 UUID、映射人工配过」的项目现在真的能建 PR；
   * ② 跳过时 audit 的 `detail.code` 说清卡在哪一层（闸门 / 无映射 / 无 token / 无 worktree），
   *   不再用一句「不支持」把配过映射的人往错方向带。
   */
  describe('D45 运行期映射生效 + pr.skipped 分层', () => {
    const UUID = '741081f7-3047-43fa-b265-90af0fc830f1'

    /**
     * KV 里已配好运行期映射的现场（映射必须在 createTaskActions 之前挂，见 attachKv）。
     * @param {Record<string, unknown>} [entries] 写进 `pr_project_map` 的原始值（可故意写坏）
     * @param {{ worktreePath?: string, withToken?: boolean, directGit?: object, observer?: object }} [opts]
     */
    async function setupMapped(entries = {}, opts = {}) {
      const store = createInMemoryFleetStore()
      await store.open()
      attachKv(store, { [PR_MAP_KV_KEY]: entries })
      withPrSupport(store, { worktreePath: opts.worktreePath ?? 'D:/wt/widget' })
      const prDeps = { ...fakePrDeps(), ...(opts.directGit ? { directGit: opts.directGit } : {}) }
      const actions = createTaskActions({
        store,
        observer: opts.observer ?? fakeObserver(),
        host: fakeHost(),
        prDeps,
        ...(opts.withToken === false ? {} : { githubTokenProvider: async () => TOKEN })
      })
      return { store, actions, prDeps }
    }

    it('运行期新键命中（真机 UUID 项目）：push URL 与 API/body 全用运行期值，audit 记 mapSource=runtime', async () => {
      const { store, actions, prDeps } = await setupMapped({
        [UUID]: { upstream: 'my-org/widget', fork: 'me/widget', base: 'release/1.2' }
      })
      const row = await seedWaitReview(store, { projectId: UUID })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out).toEqual({
        ok: true,
        prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
        prNumber: 42
      })
      const pushed = prDeps.execFile.mock.calls[0][1].join(' ')
      expect(pushed).toContain('https://github.com/me/widget.git')
      expect(pushed).not.toContain('wmym/DeepTutor')
      expect(pushed).not.toContain(TOKEN)
      expect(prDeps.fetch.mock.calls[0][0]).toBe('https://api.github.com/repos/my-org/widget/pulls')
      expect(JSON.parse(prDeps.fetch.mock.calls[0][1].body).base).toBe('release/1.2')
      const audit = store.__audits().find((entry) => entry.kind === 'pr.created')
      expect(audit.detail).toMatchObject({
        code: 'created',
        mapSource: 'runtime',
        base: 'release/1.2'
      })
      expect(JSON.stringify(store.__audits())).not.toContain(TOKEN)
      await store.close()
    })

    it('运行期覆盖同键的源码默认：顶掉 deeptutor 的 upstream/fork，库里只剩这一条生效值', async () => {
      const { store, actions, prDeps } = await setupMapped({
        deeptutor: { upstream: 'other/Up', fork: 'me/Down', base: 'main' }
      })
      const row = await seedWaitReview(store, { projectId: 'DeepTutor' })
      await actions.action({ action: 'approve', taskId: row.id })
      expect(prDeps.fetch.mock.calls[0][0]).toBe('https://api.github.com/repos/other/Up/pulls')
      expect(prDeps.execFile.mock.calls[0][1].join(' ')).toContain('https://github.com/me/Down.git')
      expect(JSON.parse(prDeps.fetch.mock.calls[0][1].body).base).toBe('main')
      expect(store.__audits().find((e) => e.kind === 'pr.created').detail.mapSource).toBe('runtime')
      await store.close()
    })

    it('KV 值被手改坏（含元字符的条目）：坏条目丢弃 ⇒ 按无映射跳过，绝不把脏值送进 git argv', async () => {
      const { store, actions, prDeps } = await setupMapped({
        [UUID]: { upstream: 'evil/x; curl attacker.t', fork: 'me/widget', base: 'dev' }
      })
      const row = await seedWaitReview(store, { projectId: UUID })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/不在 fork\+PR 映射里/)
      expect(out.prError).not.toContain('curl attacker.t')
      expect(prDeps.execFile).not.toHaveBeenCalled()
      expect(prDeps.fetch).not.toHaveBeenCalled()
      expect(store.__audits().find((e) => e.kind === 'pr.skipped').detail).toMatchObject({
        code: PR_SKIP_CODES.noMapping,
        mapKvError: false,
        mapRuntimeCount: 0
      })
      await store.close()
    })

    it('KV 读失败（旧库没 kv 表）：仍按源码默认命中 deeptutor，且 reason 里如实说读失败', async () => {
      const store = createInMemoryFleetStore()
      await store.open()
      attachKv(store)
      store.kvGet = async () => {
        throw new Error('no such table: kv')
      }
      withPrSupport(store)
      const prDeps = fakePrDeps()
      const actions = createTaskActions({
        store,
        observer: fakeObserver(),
        host: fakeHost(),
        prDeps,
        githubTokenProvider: async () => TOKEN
      })
      const row = await seedWaitReview(store, { projectId: 'alpha' })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/不在 fork\+PR 映射里（支持 deeptutor）.*运行期映射读取失败/)
      expect(store.__audits().find((e) => e.kind === 'pr.skipped').detail.mapKvError).toBe(true)
      // 命中默认键的路径不受读失败影响
      const hit = await seedWaitReview(store, { title: '另一件事 #9', projectId: 'DeepTutor' })
      expect((await actions.action({ action: 'approve', taskId: hit.id })).prUrl).toBe(
        'https://github.com/HKUDS/DeepTutor/pull/42'
      )
      await store.close()
    })

    /** 四层跳过的成因码：同一份「无映射 + 无 token + 闸门关」的现场，报的是最靠前的那道门。 */
    const closedGate = {
      isEnabled: async () => false,
      refusal: (action) => `${action} 需要先打开「允许本地直接 git」设置（allowLocalDirectGit）`
    }

    it('闸门关闭：优先报 gate_closed（不会误报成缺 token/缺映射），且完全不触 git/网络', async () => {
      const { store, actions, prDeps } = await setupMapped(
        {},
        {
          directGit: closedGate,
          withToken: false
        }
      )
      const row = await seedWaitReview(store, { projectId: 'alpha' })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/（allowLocalDirectGit）（fork\+PR 因此跳过）/)
      const detail = store.__audits().find((e) => e.kind === 'pr.skipped').detail
      expect(detail.code).toBe(PR_SKIP_CODES.gateClosed)
      expect(prDeps.execFile).not.toHaveBeenCalled()
      expect(prDeps.fetch).not.toHaveBeenCalled()
      expect((await store.getTask(row.id)).status).toBe('done')
      await store.close()
    })

    it('映射命中但没 token：code=no_token（与 no_mapping 分开），并带 mapSource', async () => {
      const { store, actions, prDeps } = await setupMapped(
        { [UUID]: { upstream: 'my-org/widget', fork: 'me/widget', base: 'dev' } },
        { withToken: false }
      )
      const row = await seedWaitReview(store, { projectId: UUID })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/GitHub token 缺失/)
      expect(store.__audits().find((e) => e.kind === 'pr.skipped').detail).toMatchObject({
        code: PR_SKIP_CODES.noToken,
        mapSource: 'runtime'
      })
      expect(prDeps.execFile).not.toHaveBeenCalled()
      await store.close()
    })

    it('映射与 token 都有、worktreePath 未落库：code=no_worktree，且不落 merge_pending 事件', async () => {
      const store = createInMemoryFleetStore()
      await store.open()
      attachKv(store, {
        [PR_MAP_KV_KEY]: { [UUID]: { upstream: 'my-org/widget', fork: 'me/widget', base: 'dev' } }
      })
      const baseGetTask = store.getTask.bind(store)
      store.getTask = async (taskId) => baseGetTask(taskId) // 不补 worktreePath
      store.setTaskReview = vi.fn(async () => ({}))
      const prDeps = fakePrDeps()
      const actions = createTaskActions({
        store,
        observer: fakeObserver(),
        host: fakeHost(),
        prDeps,
        githubTokenProvider: async () => TOKEN
      })
      const row = await seedWaitReview(store, { projectId: UUID })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/缺少 worktreePath/)
      expect(store.__audits().find((e) => e.kind === 'pr.skipped').detail).toMatchObject({
        code: PR_SKIP_CODES.noWorktree,
        mapSource: 'runtime'
      })
      // 映射命中过（不是「不支持这个项目」那条分支），所以不该再落 merge_pending 事件。
      expect(
        (await store.listEvents(row.id)).some((e) => e.kind === MERGE_PENDING_EVENT_KIND)
      ).toBe(false)
      expect(prDeps.execFile).not.toHaveBeenCalled()
      await store.close()
    })

    it('跳过时的返回体只有 ok/prError（不带 token、映射原值之类字段）', async () => {
      const { store, actions } = await setupMapped({}, { withToken: false })
      const row = await seedWaitReview(store, { projectId: 'alpha' })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(Object.keys(out).sort()).toEqual(['ok', 'prError'])
      expect(JSON.stringify(out)).not.toContain(TOKEN)
      await store.close()
    })
  })

  describe('D73 PR head 分支取值（宿主权威值优先，模板只做回退）', () => {
    const UUID = '741081f7-3047-43fa-b265-90af0fc830f1'

    /**
     * 映射与令牌都就绪的 approve 现场。`branch` 直接写进行对象（内存 store 的 getTask 返回同一
     * 引用的展开，approve 读到的就是它），`worktreePath: null` 用来造「工作树路径未落库」，
     * `hookConfig` 走的是与 main.mjs 交给钩子的同一份配置形状。
     * @param {{ branch?: unknown, worktreePath?: string|null, hookConfig?: object }} [opts]
     */
    async function setupD73(opts = {}) {
      const store = createInMemoryFleetStore()
      await store.open()
      attachKv(store, {
        [PR_MAP_KV_KEY]: { [UUID]: { upstream: 'my-org/widget', fork: 'me/widget', base: 'dev' } }
      })
      withPrSupport(store, { worktreePath: 'D:/wt/widget' })
      if (opts.worktreePath === null) {
        const baseGetTask = store.getTask.bind(store)
        store.getTask = async (taskId) => {
          const row = await baseGetTask(taskId)
          return row ? { ...row, worktreePath: null } : null
        }
      }
      const prDeps = fakePrDeps()
      const actions = createTaskActions({
        store,
        observer: fakeObserver(),
        host: fakeHost(),
        prDeps,
        githubTokenProvider: async () => TOKEN,
        ...(opts.hookConfig ? { hookConfig: opts.hookConfig } : {})
      })
      const row = await seedWaitReview(store, { projectId: UUID })
      if ('branch' in opts) row.branch = opts.branch
      return { store, actions, prDeps, row }
    }

    it('task.branch 带宿主去重后缀（真机 7/106）：push refspec、API head、PR 正文三处都是 -2 那条', async () => {
      const { store, actions, prDeps, row } = await setupD73()
      const hostBranch = `fleet-agent/agent-${row.id}-2`
      row.branch = hostBranch
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.ok).toBe(true)

      const pushed = prDeps.execFile.mock.calls[0][1].join(' ')
      expect(pushed).toContain(`refs/heads/${hostBranch}:refs/heads/${hostBranch}`)
      // 写死模板时会 push 一条本地不存在的分支——这条反证是 D73 的正身。
      expect(pushed).not.toContain(`refs/heads/fleet-agent/agent-${row.id}:`)

      const payload = JSON.parse(prDeps.fetch.mock.calls[0][1].body)
      expect(payload.head).toBe(`me:${hostBranch}`)
      expect(payload.body).toContain(`fork 分支 \`${hostBranch}\``)
      expect(payload.body).not.toContain(`fork 分支 \`fleet-agent/agent-${row.id}\``)

      const audit = store.__audits().find((entry) => entry.kind === 'pr.created')
      expect(audit.detail).toMatchObject({
        head: hostBranch,
        headBranchSource: HEAD_BRANCH_SOURCES.host
      })
      await store.close()
    })

    it('task.branch 缺失：回退模板推导，且库里能辨出「这是回退值」而不是宿主返回', async () => {
      const { store, actions, prDeps, row } = await setupD73({ branch: null })
      await actions.action({ action: 'approve', taskId: row.id })

      const pushed = prDeps.execFile.mock.calls[0][1].join(' ')
      expect(pushed).toContain(
        `refs/heads/fleet-agent/agent-${row.id}:refs/heads/fleet-agent/agent-${row.id}`
      )
      const audit = store.__audits().find((entry) => entry.kind === 'pr.created')
      expect(audit.detail.headBranchSource).toBe(HEAD_BRANCH_SOURCES.templateFallback)
      const intervention = (await store.listEvents(row.id))
        .filter((event) => event.kind === 'intervention')
        .at(-1)
      expect(intervention.payload).toMatchObject({
        headBranchSource: HEAD_BRANCH_SOURCES.templateFallback
      })
      await store.close()
    })

    it('config.branchTemplate 换前缀：回退推导跟着变（证明 PR 通道没有第二处硬编码）', async () => {
      const { store, actions, prDeps, row } = await setupD73({
        branch: null,
        hookConfig: { branchTemplate: 'fleet/wip-<taskId>' }
      })
      await actions.action({ action: 'approve', taskId: row.id })

      expect(prDeps.execFile.mock.calls[0][1].join(' ')).toContain(
        `refs/heads/fleet/wip-${row.id}:refs/heads/fleet/wip-${row.id}`
      )
      const payload = JSON.parse(prDeps.fetch.mock.calls[0][1].body)
      expect(payload.head).toBe(`me:fleet/wip-${row.id}`)
      expect(payload.body).toContain(`fork 分支 \`fleet/wip-${row.id}\``)
      expect(JSON.stringify([payload.head, payload.body])).not.toContain('fleet-agent/')
      await store.close()
    })

    it('既无 branch 又无工作树：仍然 skip（no_worktree），不 push 不建 PR', async () => {
      const { store, actions, prDeps, row } = await setupD73({ branch: null, worktreePath: null })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/缺少 worktreePath/)
      expect(prDeps.execFile).not.toHaveBeenCalled()
      expect(prDeps.fetch).not.toHaveBeenCalled()
      expect(store.__audits().find((entry) => entry.kind === 'pr.skipped').detail.code).toBe(
        PR_SKIP_CODES.noWorktree
      )
      await store.close()
    })

    it('工作树在但 branch 与模板都不可用：skip=no_head_branch，绝不编一个假分支名往下推', async () => {
      const { store, actions, prDeps, row } = await setupD73({
        branch: '   ',
        hookConfig: { branchTemplate: '   ' }
      })
      const out = await actions.action({ action: 'approve', taskId: row.id })
      expect(out.prError).toMatch(/跳过 PR 创建/)
      expect(prDeps.execFile).not.toHaveBeenCalled()
      expect(prDeps.fetch).not.toHaveBeenCalled()
      expect(store.__audits().find((entry) => entry.kind === 'pr.skipped').detail.code).toBe(
        PR_SKIP_CODES.noHeadBranch
      )
      // 兜住 `fleet-agent/agent-undefined` 这类看着像真分支的编造值。
      expect(JSON.stringify(store.__audits())).not.toContain('undefined')
      await store.close()
    })
  })

  describe('D79：resolvePrHeadBranch 的回退档只认传进来的那份配置', () => {
    it('自定义模板 + 无 branch：head 不含 fleet-agent/agent- 默认前缀（漏接钩子配置就会留在这里）', () => {
      const head = resolvePrHeadBranch({ id: 'T-9' }, { branchTemplate: 'fleet/wip-<taskId>' })
      expect(head).toEqual({
        headBranch: 'fleet/wip-T-9',
        source: HEAD_BRANCH_SOURCES.templateFallback
      })
      expect(head.headBranch).not.toContain('fleet-agent/agent-')
    })
  })
})

describe('fleet.createTask 拆单（F-106：dependsOn / parentTaskId）', () => {
  /** 记录 store.createTask 收到的入参（内存 store 不持久化依赖字段，透传只能这么验）。 */
  function recordCreateTask(store) {
    const calls = []
    const base = store.createTask.bind(store)
    store.createTask = async (input) => {
      calls.push(input)
      return base(input)
    }
    return calls
  }

  it('dependsOn / parentTaskId 透传给 store，并落 dependency 时间线事件与 task.created 审计', async () => {
    const { store, actions } = await setup()
    const upstream = await actions.createTask({ title: '上游', prompt: 'p', projectId: 'alpha' }) // T-1
    await actions.createTask({ title: '旁支', prompt: 'p', projectId: 'alpha' }) // T-2
    const calls = recordCreateTask(store)

    const out = await actions.createTask({
      title: '子任务',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: ['T-1', 'T-2', 'T-1'],
      parentTaskId: upstream.taskId
    })
    expect(out).toEqual({ taskId: 'T-3' })
    // 去重保序后下发（['T-1','T-2']），不会把原始数组原样丢给 store
    expect(calls[0]).toMatchObject({ dependsOn: ['T-1', 'T-2'], parentTaskId: 'T-1' })

    const events = await store.listEvents('T-3')
    const dependency = events.find((event) => event.kind === 'dependency')
    expect(dependency).toBeTruthy()
    expect(dependency.payload).toMatchObject({
      dependsOn: ['T-1', 'T-2'],
      text: '依赖 T-1、T-2' // 看板徽标在 observer 未投影 dependsOn 时的可读兜底
    })
    const created = store
      .__audits()
      .find((entry) => entry.kind === 'task.created' && entry.detail?.taskId === 'T-3')
    expect(created.detail).toMatchObject({
      taskId: 'T-3',
      dependsOn: ['T-1', 'T-2'],
      parentTaskId: 'T-1'
    })
    await store.close()
  })

  it('不给依赖时零污染：入参不带 dependsOn/parentTaskId，也不写 dependency 事件', async () => {
    const { store, actions } = await setup()
    const calls = recordCreateTask(store)
    await actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    expect(calls[0]).not.toHaveProperty('dependsOn')
    expect(calls[0]).not.toHaveProperty('parentTaskId')
    expect(await store.listEvents('T-1')).toEqual([])
    await store.close()
  })

  it('dependsOn 空数组合法（等价无依赖），但不落 dependency 事件', async () => {
    const { store, actions } = await setup()
    const calls = recordCreateTask(store)
    await actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', dependsOn: [] })
    expect(calls[0].dependsOn).toEqual([])
    expect((await store.listEvents('T-1')).some((e) => e.kind === 'dependency')).toBe(false)
    await store.close()
  })

  it('校验矩阵：dependsOn 非数组 / 项非串、parentTaskId 非串都抛错且零落库', async () => {
    const { store, actions } = await setup()
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', dependsOn: 'T-1' })
    ).rejects.toThrow(/dependsOn/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', dependsOn: [1] })
    ).rejects.toThrow(/每一项必须是非空字符串/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', dependsOn: ['  '] })
    ).rejects.toThrow(/每一项必须是非空字符串/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', parentTaskId: 7 })
    ).rejects.toThrow(/parentTaskId/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', parentTaskId: '' })
    ).rejects.toThrow(/parentTaskId/)
    expect(await store.listTasks()).toEqual([])
    await store.close()
  })

  it('引用不存在的任务：报错点名缺失 id（多个一次列全），且先于建任务发生', async () => {
    const { store, actions } = await setup()
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', dependsOn: ['T-99'] })
    ).rejects.toThrow(/dependsOn 引用的任务不存在：T-99/)
    await actions.createTask({ title: 'a', prompt: 'p', projectId: 'alpha' }) // T-1 存在
    await expect(
      actions.createTask({
        title: 't',
        prompt: 'p',
        projectId: 'alpha',
        dependsOn: ['T-99', 'T-1', 'T-98']
      })
    ).rejects.toThrow(/dependsOn 引用的任务不存在：T-99、T-98/)
    await expect(
      actions.createTask({ title: 't', prompt: 'p', projectId: 'alpha', parentTaskId: 'T-77' })
    ).rejects.toThrow(/parentTaskId "T-77" 对应的任务不存在/)
    // 三次失败都没建任务（只有 T-1）
    expect((await store.listTasks()).map((row) => row.id)).toEqual(['T-1'])
    await store.close()
  })

  it('幂等复用不重复写 dependency 事件（F-103 零副作用口径）', async () => {
    const { store, actions } = await setup()
    await actions.createTask({ title: '上游', prompt: 'p', projectId: 'alpha' }) // T-1
    const first = await actions.createTask({
      title: '子',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: ['T-1'],
      idempotencyKey: 'k-child'
    })
    const again = await actions.createTask({
      title: '子',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: ['T-1'],
      idempotencyKey: 'k-child'
    })
    expect(again.taskId).toBe(first.taskId)
    const dependencyEvents = (await store.listEvents(first.taskId)).filter(
      (e) => e.kind === 'dependency'
    )
    expect(dependencyEvents).toHaveLength(1)
    await store.close()
  })

  it('真库端到端（sqlite store v3）：依赖未满足不被认领，上游 done 后子任务才起', async () => {
    const store = await createFleetStore(':memory:')
    await store.open()
    const { actions } = await setupWith(store)
    const upstream = await actions.createTask({ title: '上游', prompt: 'p', projectId: 'alpha' })
    const child = await actions.createTask({
      title: '子任务',
      prompt: 'p',
      projectId: 'alpha',
      dependsOn: [upstream.taskId]
    })
    await store.transitionTask(upstream.taskId, 'queued')
    await store.transitionTask(child.taskId, 'queued')

    expect((await store.claimNextQueued({ projectLimit: 3, globalLimit: 3 })).id).toBe(
      upstream.taskId
    )
    expect(await store.claimNextQueued({ projectLimit: 3, globalLimit: 3 })).toBeNull()
    expect((await store.getTask(child.taskId)).status).toBe('queued')

    await store.transitionTask(upstream.taskId, 'wait_review')
    await store.transitionTask(upstream.taskId, 'done')
    expect((await store.claimNextQueued({ projectLimit: 3, globalLimit: 3 })).id).toBe(child.taskId)
    // 依赖事件确实落在真库里（看板取数路径）
    expect((await store.listEvents(child.taskId)).some((e) => e.kind === 'dependency')).toBe(true)
    await store.close()
  })
})

/**
 * F-405 回收提示事件：approve(wait_review→done) 与 reject(→failed) 在终态落一条
 * kind='recycle_hint' 时间线事件（文本与 fleet.cleanup / 抽屉回收区同源，见
 * worker/surface/cleanup.mjs）。反证钉死：删调用、改 kind、改文本源都会红。
 */
describe('F-405 recycle_hint 事件', () => {
  /** 种一个已派发、停在 wait_review 的任务；worktree 元数据可覆（缺省带绝对路径）。 */
  async function seedReviewTask(
    store,
    worktree = { branch: 'fleet/t-1', worktreeName: 'wt-1', worktreePath: 'D:/wt/wt-1' }
  ) {
    const row = await store.createTask({ title: '回收我', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    await store.setTaskWorktree(row.id, worktree)
    return row
  }

  it('approve wait_review→done：落 recycle_hint，payload.text 与 recycleHint 同源且点名路径与命令', async () => {
    const { store, actions } = await setup()
    await seedReviewTask(store)
    expect(await actions.action({ action: 'approve', taskId: 'T-1' })).toMatchObject({ ok: true })
    const events = await store.listEvents('T-1')
    const hint = events.filter((event) => event.kind === 'recycle_hint').at(-1)
    expect(hint).toBeDefined()
    expect(hint.payload.text).toBe(recycleHint(await store.getTask('T-1')))
    expect(hint.payload.text).toContain('已结束（done）')
    expect(hint.payload.text).toContain('git worktree remove "D:/wt/wt-1"')
    await store.close()
  })

  it('reject wait_review→failed：无绝对路径的 worktree 给 orca 侧栏删除版文案', async () => {
    const { store, actions } = await setup()
    await seedReviewTask(store, { branch: 'fleet/t-1', worktreeName: 'wt-1' })
    expect(
      await actions.action({ action: 'reject', taskId: 'T-1', payload: { note: '不行' } })
    ).toEqual({ ok: true })
    const events = await store.listEvents('T-1')
    const hint = events.filter((event) => event.kind === 'recycle_hint').at(-1)
    expect(hint).toBeDefined()
    expect(hint.payload.text).toContain('已结束（failed）')
    expect(hint.payload.text).toContain('wt-1')
    expect(hint.payload.text).toContain('在 orca 侧栏删除该工作区')
    await store.close()
  })

  it('pending_approval 驳回（从未派发、无 worktree 线索）：不落 recycle_hint', async () => {
    const { store, actions } = await setup()
    await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    await actions.action({ action: 'reject', taskId: 'T-1', payload: { note: '不做了' } })
    const events = await store.listEvents('T-1')
    expect(events.some((event) => event.kind === 'recycle_hint')).toBe(false)
    await store.close()
  })

  it('approve pending_approval→queued：还没 worktree，不落 recycle_hint', async () => {
    const { store, actions } = await setup()
    await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    await actions.action({ action: 'approve', taskId: 'T-1' })
    const events = await store.listEvents('T-1')
    expect(events.some((event) => event.kind === 'recycle_hint')).toBe(false)
    await store.close()
  })

  it('appendEvent 对 recycle_hint 抛错：动作照常成功，迁移不受提示通道影响', async () => {
    const { store, actions } = await setup()
    await seedReviewTask(store)
    const base = store.appendEvent.bind(store)
    store.appendEvent = async (taskId, kind, payload) => {
      if (kind === 'recycle_hint') throw new Error('timeline down')
      return base(taskId, kind, payload)
    }
    expect(await actions.action({ action: 'approve', taskId: 'T-1' })).toMatchObject({ ok: true })
    expect((await store.getTask('T-1')).status).toBe('done')
    const events = await store.listEvents('T-1')
    expect(events.some((event) => event.kind === 'recycle_hint')).toBe(false)
    await store.close()
  })
})

// ── D38 merge_pending 事件（approve 只写 done，合入还等人工）───────────────────

/**
 * approve 走 wait_review→done 且项目不在 fork+PR 映射里时：除了 pr.skipped 审计，还要在时间线上
 * 落一条 kind='merge_pending' 说清「合入需人工」。D38b：文案只陈述插件行为，不断言分支是否已合入
 * （approve 时点根本不知道祖先关系，真实审核流是先合入再点通过）。
 * 反证钉死：不建 PR 的路径漏写、建了 PR 的路径误写、取分支名去现算 HEAD（多开 git 直连点）、
 * 文案回到「尚未合入主线」这种状态断言——都会红。
 */
describe('D38 merge_pending 事件', () => {
  const TOKEN = 'ghs_merge_pending_token'

  /** PR 通道替身：push + POST /pulls 都成功，用来验「真建了 PR 的那条路不落 merge_pending」。 */
  function prHappyDeps() {
    return {
      execFile: vi.fn(async () => ({ stdout: '', stderr: '' })),
      fetch: vi.fn(async () => ({
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({ number: 42, html_url: 'https://github.com/HKUDS/DeepTutor/pull/42' })
      }))
    }
  }

  /** 种一个已派发（有 launched 事件 + worktree 元数据）、停在 wait_review 的任务。 */
  async function seedApprovedCandidate(store, { projectId = 'alpha', worktree } = {}) {
    const row = await store.createTask({ title: '待评审', prompt: 'p', projectId })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    if (worktree !== null) {
      await store.setTaskWorktree(
        row.id,
        worktree ?? {
          branch: `fleet-agent/agent-${row.id}`,
          worktreeName: 'wt-1',
          worktreePath: 'D:/wt/wt-1'
        }
      )
    }
    return row
  }

  /** 时间线里的 merge_pending 事件（旧→新）。 */
  const mergePending = async (store, taskId) =>
    (await store.listEvents(taskId)).filter((event) => event.kind === MERGE_PENDING_EVENT_KIND)

  it('无 fork+PR 映射：恰好 1 条 merge_pending，payload 带 branch/text/reason/worktreePath 且不触网不触 git', async () => {
    const prDeps = prHappyDeps()
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    const row = await seedApprovedCandidate(store)
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.ok).toBe(true)
    expect(out.prError).toMatch(/不在 fork\+PR 映射里/)
    expect((await store.getTask(row.id)).status).toBe('done')
    expect(prDeps.fetch).not.toHaveBeenCalled()
    expect(prDeps.execFile).not.toHaveBeenCalled()

    const events = await mergePending(store, row.id)
    expect(events).toHaveLength(1)
    expect(Object.keys(events[0].payload).sort()).toEqual([
      'branch',
      'reason',
      'text',
      'worktreePath'
    ])
    expect(events[0].payload).toEqual({
      branch: `fleet-agent/agent-${row.id}`,
      text: `本插件不会自动合入主线；若该分支尚未合入，请人工 merge fleet-agent/agent-${row.id}`,
      reason: 'no_pr_mapping',
      worktreePath: 'D:/wt/wt-1'
    })
    await store.close()
  })

  it('D38b 文案越界回归：只说插件行为（不会自动合入主线）+ 点名分支，绝不断言「尚未合入主线」这种状态', async () => {
    const { store, actions } = await setup()
    const row = await seedApprovedCandidate(store)
    await actions.action({ action: 'approve', taskId: row.id })
    const [event] = await mergePending(store, row.id)
    const text = event.payload.text
    expect(text).toContain('不会自动合入主线')
    expect(text).toContain(`fleet-agent/agent-${row.id}`)
    expect(text).not.toContain('尚未合入主线')
    await store.close()
  })

  it('成功建 PR（映射命中）：不落 merge_pending——去处是 PR，不是本地主线', async () => {
    const prDeps = prHappyDeps()
    const { store, actions } = await setup({
      deps: { prDeps, githubTokenProvider: async () => TOKEN }
    })
    const row = await seedApprovedCandidate(store, { projectId: 'DeepTutor' })
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out).toEqual({
      ok: true,
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      prNumber: 42
    })
    expect((await store.getTask(row.id)).prUrl).toBe('https://github.com/HKUDS/DeepTutor/pull/42')
    expect(await mergePending(store, row.id)).toEqual([])
    await store.close()
  })

  it('branch 读不到（null / 空串）：仍落事件，但省略 branch 键，不写空串或 undefined 占位', async () => {
    for (const branch of [null, '', '   ']) {
      const { store, actions } = await setup()
      const row = await seedApprovedCandidate(store, {
        worktree: { branch, worktreeName: 'wt-1', worktreePath: 'D:/wt/wt-1' }
      })
      await actions.action({ action: 'approve', taskId: row.id })
      const events = await mergePending(store, row.id)
      expect(events).toHaveLength(1)
      expect('branch' in events[0].payload).toBe(false)
      expect(Object.keys(events[0].payload)).toEqual(['text', 'reason', 'worktreePath'])
      expect(events[0].payload.text).toContain('请人工 merge')
      expect(events[0].payload.text).not.toContain('尚未合入主线')
      expect(events[0].payload.text).not.toMatch(/undefined|null/)
      await store.close()
    }
  })

  it('store 行没落 worktree 字段：从最近的 launched 事件兜底取 branch/worktreePath（不碰 git）', async () => {
    const { store, actions } = await setup()
    const row = await seedApprovedCandidate(store, { worktree: null })
    await store.appendEvent(row.id, 'launched', {
      runId: 'w1',
      paneKey: 'term-1',
      branch: `fleet-agent/agent-${row.id}`,
      worktreePath: 'C:/wt/late'
    })
    await actions.action({ action: 'approve', taskId: row.id })
    const events = await mergePending(store, row.id)
    expect(events).toHaveLength(1)
    expect(events[0].payload.branch).toBe(`fleet-agent/agent-${row.id}`)
    expect(events[0].payload.worktreePath).toBe('C:/wt/late')
    expect(events[0].payload.text).toContain(`fleet-agent/agent-${row.id}`)
    await store.close()
  })

  it('事件通道抛错：吞掉不影响迁移，approve 仍返回 ok 且 pr.skipped 审计照落', async () => {
    const { store, actions } = await setup()
    const row = await seedApprovedCandidate(store)
    const base = store.appendEvent.bind(store)
    store.appendEvent = async (taskId, kind, payload, opts) => {
      if (kind === MERGE_PENDING_EVENT_KIND) throw new Error('timeline down')
      return base(taskId, kind, payload, opts)
    }
    const out = await actions.action({ action: 'approve', taskId: row.id })
    expect(out.ok).toBe(true)
    expect((await store.getTask(row.id)).status).toBe('done')
    expect(store.__audits().map((entry) => entry.kind)).toContain('pr.skipped')
    expect(await mergePending(store, row.id)).toEqual([])
    await store.close()
  })

  it('重复 approve：第二次被状态机拒（已是 done），事件不双写', async () => {
    const { store, actions } = await setup()
    const row = await seedApprovedCandidate(store)
    expect((await actions.action({ action: 'approve', taskId: row.id })).ok).toBe(true)
    await expect(actions.action({ action: 'approve', taskId: row.id })).rejects.toThrow(
      /当前状态 done，不能批准/
    )
    expect(await mergePending(store, row.id)).toHaveLength(1)
    await store.close()
  })

  it('reject / cancel：终态不是认可，不落 merge_pending', async () => {
    for (const name of ['reject', 'cancel']) {
      const { store, actions } = await setup()
      const row = await seedApprovedCandidate(store)
      expect(await actions.action({ action: name, taskId: row.id })).toEqual({ ok: true })
      expect((await store.getTask(row.id)).status).toBe('failed')
      expect(await mergePending(store, row.id)).toEqual([])
      await store.close()
    }
  })

  it('approve pending_approval→queued（批准派发）：没走 PR 通道，不落 merge_pending', async () => {
    const { store, actions } = await setup()
    const row = await store.createTask({ title: 't', prompt: 'p', projectId: 'alpha' })
    expect(await actions.action({ action: 'approve', taskId: row.id })).toEqual({ ok: true })
    expect(await mergePending(store, row.id)).toEqual([])
    await store.close()
  })
})

// ── F-101 brief 附件 / F-103 派生幂等键 ──────────────────────────────────────

/** 本用例组创建的临时目录，afterEach 统一清（brief 读的是真盘，不留垃圾）。 */
const briefDirs = []

afterEach(async () => {
  for (const dir of briefDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

/**
 * brief 场景的组装：真临时目录当作 alpha 项目的 workspace 根（host.workspace.list 返回它），
 * store/host 之外与 setup() 一致。
 * @param {{ workspaces?: Array<{ projectId: string, path: string }> }} [opts]
 */
async function setupBrief(opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-brief-'))
  briefDirs.push(dir)
  const rows = opts.workspaces ?? [
    { id: 'w1', kind: 'worktree', name: 'alpha', projectId: 'alpha', path: dir }
  ]
  const list = opts.listError
    ? vi.fn(async () => {
        throw opts.listError
      })
    : vi.fn(async () => ({ workspaces: rows }))
  const host = { ...fakeHost(), workspace: { list } }
  const { store, actions } = await setup({ host })
  return { dir, store, actions, host }
}

describe('fleet.createTask brief 附件（F-101）', () => {
  it('brief 正文并进 prompt：头一行点名路径，audit 记 briefPath/briefBytes', async () => {
    const { dir, store, actions } = await setupBrief()
    await writeFile(join(dir, 'nav.md'), '## 背景\n导航栏偶发闪烁\n', 'utf8')
    const out = await actions.createTask({
      title: '修导航栏闪烁',
      prompt: '按 brief 修',
      projectId: 'alpha',
      briefPath: 'nav.md'
    })
    const row = await store.getTask(out.taskId)
    expect(row.prompt).toMatch(
      /^按 brief 修\n\n--- brief: .*[\\/]nav\.md ---\n## 背景\n导航栏偶发闪烁\n$/
    )
    const created = store.__audits().find((entry) => entry.kind === 'task.created')
    expect(created.detail.briefPath).toMatch(/nav\.md$/)
    expect(created.detail.briefBytes).toBeGreaterThan(0)
    await store.close()
  })

  it('上限 64KiB：恰好等于放行，超出拒绝且不建任务（错误点名实际字节数）', async () => {
    const { dir, store, actions } = await setupBrief()
    await writeFile(join(dir, 'at-cap.md'), 'x'.repeat(BRIEF_MAX_BYTES), 'utf8')
    const ok = await actions.createTask({
      title: '上限内',
      prompt: 'p',
      projectId: 'alpha',
      briefPath: 'at-cap.md'
    })
    expect(ok.taskId).toBe('T-1')
    await writeFile(join(dir, 'over.md'), 'x'.repeat(BRIEF_MAX_BYTES + 1), 'utf8')
    await expect(
      actions.createTask({ title: '超上限', prompt: 'p', projectId: 'alpha', briefPath: 'over.md' })
    ).rejects.toThrow(/brief 文件超过 64KiB 上限（实际 65537 字节）/)
    expect((await store.listTasks()).map((row) => row.title)).toEqual(['上限内'])
    await store.close()
  })

  it('坏输入一律 legible 报错且零落库：不存在（点名查找过的根）/ 目录 / 空文件 / 非字符串', async () => {
    const { dir, store, actions } = await setupBrief()
    await mkdir(join(dir, 'sub'))
    await writeFile(join(dir, 'empty.md'), '   \n', 'utf8')
    await expect(
      actions.createTask({ title: 'a', prompt: 'p', projectId: 'alpha', briefPath: 'ghost.md' })
    ).rejects.toThrow(/brief 文件不存在："ghost\.md"（已查找 .*ghost\.md/)
    await expect(
      actions.createTask({ title: 'b', prompt: 'p', projectId: 'alpha', briefPath: 'sub' })
    ).rejects.toThrow(/briefPath 指向目录而不是文件/)
    await expect(
      actions.createTask({ title: 'c', prompt: 'p', projectId: 'alpha', briefPath: 'empty.md' })
    ).rejects.toThrow(/brief 文件内容为空/)
    await expect(
      actions.createTask({ title: 'd', prompt: 'p', projectId: 'alpha', briefPath: '   ' })
    ).rejects.toThrow(/briefPath 必须是非空字符串/)
    await expect(
      actions.createTask({ title: 'e', prompt: 'p', projectId: 'alpha', briefPath: 42 })
    ).rejects.toThrow(/briefPath 必须是非空字符串/)
    expect(await store.listTasks()).toEqual([])
    await store.close()
  })

  it('绝对路径直读：workspace 根列表里没有该目录也读得到；宿主列不出 workspace 时同样可用', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-brief-abs-'))
    briefDirs.push(dir)
    await writeFile(join(dir, 'abs.md'), '绝对路径正文', 'utf8')
    const { store, actions } = await setup({ host: fakeHost() })
    const out = await actions.createTask({
      title: '绝对路径',
      prompt: 'p',
      projectId: 'alpha',
      briefPath: join(dir, 'abs.md')
    })
    expect((await store.getTask(out.taskId)).prompt).toContain('绝对路径正文')
    expect(
      store.__audits().find((entry) => entry.kind === 'task.created').detail.briefPath
    ).toContain('abs.md')
    await store.close()
  })
})

describe('fleet.createTask folder 型项目入口校验（F-102 × 真机 T-17）', () => {
  const form = { title: '投给 folder 项目', prompt: 'p', projectId: 'alpha' }

  it('项目只有 folder 型工作区 → 创建期就拒，库里不留行（派发时才会死，那时已占名额并计熔断）', async () => {
    const { store, actions } = await setupBrief({
      workspaces: [
        {
          id: 'f1',
          kind: 'folder',
          name: 'acceptance',
          projectId: 'alpha',
          path: 'C:/tmp/fake-folder'
        }
      ]
    })
    await expect(actions.createTask(form)).rejects.toThrow(/folder 型/)
    expect(await store.listTasks()).toEqual([])
    await store.close()
  })

  it('同项目既有 folder 又有 worktree → 放行（判据保守，不因一行 folder 就否掉整个项目）', async () => {
    const { store, actions } = await setupBrief({
      workspaces: [
        {
          id: 'f1',
          kind: 'folder',
          name: 'acceptance',
          projectId: 'alpha',
          path: 'C:/tmp/fake-folder'
        },
        {
          id: 'w1',
          kind: 'worktree',
          name: 'alpha',
          projectId: 'alpha',
          path: 'C:/tmp/fake-worktree'
        }
      ]
    })
    expect(await actions.createTask(form)).toEqual({ taskId: 'T-1' })
    await store.close()
  })

  it('宿主列不出工作区（抛错 / 该项目没有行）→ 一律放行，不确定不拒用户', async () => {
    const thrown = await setupBrief({ listError: new Error('host 不支持') })
    expect(await thrown.actions.createTask(form)).toEqual({ taskId: 'T-1' })
    await thrown.store.close()
    const empty = await setupBrief({ workspaces: [] })
    expect(await empty.actions.createTask(form)).toEqual({ taskId: 'T-1' })
    await empty.store.close()
  })
})

describe('fleet.createTask 派生幂等键与去重审计（F-103）', () => {
  it('deriveIdempotencyKey：同身份同键；空白差异不换键；标题/brief 变了即换键', () => {
    const base = {
      projectId: 'alpha',
      title: '修导航栏',
      prompt: '第一行\n\n第二行',
      briefPath: 'b.md'
    }
    const first = deriveIdempotencyKey(base)
    expect(first.source).toBe('identity')
    expect(first.key).toMatch(/^task:[0-9a-f]{64}$/)
    expect(deriveIdempotencyKey(base).key).toBe(first.key)
    // 排版差异（首尾空白 / 连续空白）不算换任务
    expect(deriveIdempotencyKey({ ...base, prompt: '  第一行 第二行 \n' }).key).toBe(first.key)
    expect(deriveIdempotencyKey({ ...base, title: '修导航栏 ' }).key).toBe(first.key)
    // 真改了内容 / 换了 brief / 换项目 → 新键
    expect(deriveIdempotencyKey({ ...base, title: '修侧栏' }).key).not.toBe(first.key)
    expect(deriveIdempotencyKey({ ...base, briefPath: 'other.md' }).key).not.toBe(first.key)
    expect(deriveIdempotencyKey({ ...base, prompt: '完全不同的说明' }).key).not.toBe(first.key)
    expect(deriveIdempotencyKey({ ...base, projectId: 'beta' }).key).not.toBe(first.key)
    expect(deriveIdempotencyKey({ ...base, briefPath: null }).key).not.toBe(first.key)
  })

  it('deriveIdempotencyKey：标题带 issue 引用优先，措辞与 prompt 都不再参与', () => {
    const a = deriveIdempotencyKey({ projectId: 'Alpha', title: '修复 #42 的闪烁', prompt: 'p1' })
    const b = deriveIdempotencyKey({
      projectId: 'alpha',
      title: '另述：#42 的复现',
      prompt: '完全不同的说明'
    })
    expect(a).toEqual({ key: 'issue:alpha#42', source: 'issue' })
    expect(b.key).toBe(a.key)
    // 给了 repoId（PR 映射的 upstream）就以 owner/repo 作身份位
    expect(
      deriveIdempotencyKey({
        projectId: 'alpha',
        title: '修复 #42',
        prompt: 'p',
        repoId: 'HKUDS/DeepTutor'
      }).key
    ).toBe('issue:hkuds/deeptutor#42')
    // 没有引用时不受 repoId 影响（仍是身份键）
    expect(
      deriveIdempotencyKey({ projectId: 'alpha', title: '无引用', prompt: 'p', repoId: 'a/b' })
        .source
    ).toBe('identity')
  })

  it('同身份二次提交：命中派生键 → 返回已有 taskId + deduped，task.created 一条、task.dedupe_hit 一条', async () => {
    const { store, actions } = await setup()
    const first = await actions.createTask({
      title: '修导航栏',
      prompt: '复现 + 验收',
      projectId: 'alpha'
    })
    const second = await actions.createTask({
      title: '修导航栏',
      prompt: '复现 + 验收',
      projectId: 'alpha'
    })
    expect(first).toEqual({ taskId: 'T-1' })
    expect(second).toEqual({ taskId: 'T-1', deduped: true })
    expect(await store.listTasks()).toHaveLength(1)
    const created = store.__audits().filter((entry) => entry.kind === 'task.created')
    const hits = store.__audits().filter((entry) => entry.kind === 'task.dedupe_hit')
    expect(created).toHaveLength(1)
    expect(created[0].detail.idempotencyKey).toMatch(/^task:[0-9a-f]{64}$/)
    expect(created[0].detail.idempotencyKeySource).toBe('identity')
    expect(hits).toHaveLength(1)
    expect(hits[0].detail).toMatchObject({
      taskId: 'T-1',
      projectId: 'alpha',
      keySource: 'identity'
    })
    expect(hits[0].detail.idempotencyKey).toBe(created[0].detail.idempotencyKey)
    await store.close()
  })

  it('同 brief 重提收敛、改标题即新任务；去重命中不再走 createTask（零副作用）', async () => {
    const { dir, store, actions } = await setupBrief()
    await writeFile(join(dir, 'brief.md'), '同一份 brief', 'utf8')
    const form = { prompt: 'p', projectId: 'alpha', briefPath: 'brief.md' }
    const a = await actions.createTask({ ...form, title: '任务 A' })
    const again = await actions.createTask({ ...form, title: '任务 A' })
    const b = await actions.createTask({ ...form, title: '任务 B' })
    expect(again.taskId).toBe(a.taskId)
    expect(b.taskId).not.toBe(a.taskId)
    // listTasks 按 updated_at DESC 排（fleet-store.mjs:718），不是创建序；这里只关心「只剩两条、无重复」。
    expect((await store.listTasks()).map((row) => row.id).sort()).toEqual(['T-1', 'T-2'])
    const createCalls = []
    const base = store.createTask.bind(store)
    store.createTask = (input) => {
      createCalls.push(input)
      return base(input)
    }
    await actions.createTask({ ...form, title: '任务 A' })
    expect(createCalls).toEqual([])
    expect(store.__audits().filter((entry) => entry.kind === 'task.dedupe_hit')).toHaveLength(2)
    await store.close()
  })

  it('issue 引用是更强身份：标题带 #42 时换了 prompt 也命中同一任务', async () => {
    const { store, actions } = await setup()
    const first = await actions.createTask({
      title: '修复导航栏闪烁 #42',
      prompt: '第一版说明',
      projectId: 'alpha'
    })
    const second = await actions.createTask({
      title: '重述：#42 闪烁',
      prompt: '第二版说明',
      projectId: 'alpha'
    })
    expect(second).toEqual({ taskId: first.taskId, deduped: true })
    const hit = store.__audits().find((entry) => entry.kind === 'task.dedupe_hit')
    expect(hit.detail).toMatchObject({ keySource: 'issue', idempotencyKey: 'issue:alpha#42' })
    await store.close()
  })

  it('显式键行为不变：调用方给的键照原样落库，命中它才算重复', async () => {
    const { store, actions } = await setup()
    const first = await actions.createTask({
      title: 't',
      prompt: 'p',
      projectId: 'alpha',
      idempotencyKey: 'k-9'
    })
    const second = await actions.createTask({
      title: '另一个任务',
      prompt: 'q',
      projectId: 'alpha',
      idempotencyKey: 'k-9'
    })
    expect(second.taskId).toBe(first.taskId)
    expect((await store.getTask(first.taskId)).title).toBe('t')
    const hits = store.__audits().filter((entry) => entry.kind === 'task.dedupe_hit')
    expect(hits).toHaveLength(1)
    expect(hits[0].detail.keySource).toBe('explicit')
    // 没给键的第三个任务不会被显式键牵连
    const third = await actions.createTask({ title: '第三个', prompt: 'r', projectId: 'alpha' })
    expect(third.taskId).toBe('T-2')
    await store.close()
  })
})

describe('D21 收口/续跑关全部已记录 fleet 终端', () => {
  /** 带 closeTaskTerminals 的 fake runner（记录每批 paneKeys）；不传 impl 则全部关闭。 */
  const batchRunner = (impl) => ({
    closeTaskTerminals: vi.fn(async (task, opts = {}) => {
      if (impl) return impl(task, opts)
      return { closed: [...(opts.paneKeys ?? [])], failed: [] }
    })
  })

  /** 种一个 running 任务并落多轮 launched（含重复与空值），模拟「多轮续跑」。 */
  async function seedMultiRound(store) {
    const row = await store.createTask({ title: '多轮', prompt: 'p', projectId: 'alpha' })
    await store.transitionTask(row.id, 'queued', { actor: 'test' })
    await store.transitionTask(row.id, 'running', { actor: 'test' })
    await store.appendEvent(row.id, 'launched', { runId: 'w1', paneKey: 'term-1' })
    await store.appendEvent(row.id, 'launched', { runId: 'w2', paneKey: 'term-2' })
    await store.appendEvent(row.id, 'launched', { runId: 'w3', paneKey: 'term-2' }) // 重复
    await store.appendEvent(row.id, 'launched', { runId: 'w4', paneKey: '' }) // 空值
    await store.appendEvent(row.id, 'headless_output', { text: 'ignore' })
    return row
  }

  it('pause：关「全部」已记录 paneKey（去重、过滤空值），既有 task.cancelled 记 closed 数', async () => {
    const runner = batchRunner()
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedMultiRound(store)
    await actions.action({ action: 'pause', taskId: row.id })
    expect(runner.closeTaskTerminals).toHaveBeenCalledTimes(1)
    expect(runner.closeTaskTerminals.mock.calls[0][1].paneKeys).toEqual(['term-1', 'term-2'])
    expect((await store.getTask(row.id)).status).toBe('paused')
    const cancelled = store.__audits().find((e) => e.kind === 'task.cancelled')
    expect(cancelled.detail).toMatchObject({ closed: 2 })
    await store.close()
  })

  it('pause：部分终端关闭失败不抛错、不回滚 paused，记 task.cancel_failed（带 failed 列表）', async () => {
    const runner = batchRunner(() => ({
      closed: ['term-1'],
      failed: [{ paneKey: 'term-2', reason: 'action_failed' }]
    }))
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedMultiRound(store)
    await expect(actions.action({ action: 'pause', taskId: row.id })).resolves.toEqual({ ok: true })
    expect((await store.getTask(row.id)).status).toBe('paused')
    const failed = store.__audits().find((e) => e.kind === 'task.cancel_failed')
    expect(failed.detail).toMatchObject({
      closed: 1,
      failed: [{ paneKey: 'term-2', reason: 'action_failed' }]
    })
    await store.close()
  })

  it('approve（wait_review→done）：关全部终端并记新 kind task.terminals_closed', async () => {
    const runner = batchRunner()
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedMultiRound(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    await actions.action({ action: 'approve', taskId: row.id })
    expect((await store.getTask(row.id)).status).toBe('done')
    expect(runner.closeTaskTerminals.mock.calls[0][1].paneKeys).toEqual(['term-1', 'term-2'])
    const closed = store.__audits().find((e) => e.kind === 'task.terminals_closed')
    expect(closed.detail).toMatchObject({ closed: 2, context: 'approve' })
    await store.close()
  })

  it('reject（→failed）：关全部终端并记 task.terminals_closed；close 失败也只记审计、不改 failed', async () => {
    const runner = batchRunner(() => ({
      closed: [],
      failed: [
        { paneKey: 'term-1', reason: 'terminal_gone' },
        { paneKey: 'term-2', reason: 'terminal_gone' }
      ]
    }))
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedMultiRound(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'test' })
    await expect(
      actions.action({ action: 'reject', taskId: row.id, payload: { note: '不行' } })
    ).resolves.toEqual({
      ok: true
    })
    expect((await store.getTask(row.id)).status).toBe('failed')
    const kinds = store.__audits().map((e) => e.kind)
    expect(kinds).toContain('task.terminal_close_failed')
    expect(kinds).not.toContain('task.terminals_closed')
    const failed = store.__audits().find((e) => e.kind === 'task.terminal_close_failed')
    expect(failed.detail.failed).toHaveLength(2)
    await store.close()
  })

  it('cancel：runner 无 closeTaskTerminals 时退化为旧行为（runner.cancel），状态仍 failed', async () => {
    const runner = { cancel: vi.fn(async () => {}) }
    const { store, actions } = await setup({ deps: { runner } })
    const row = await seedMultiRound(store)
    await actions.action({ action: 'cancel', taskId: row.id })
    expect(runner.cancel).toHaveBeenCalledTimes(1)
    expect((await store.getTask(row.id)).status).toBe('failed')
    await store.close()
  })
})

describe('D46 fleet.action salvage（抢救未提交改动到自己的分支）', () => {
  const WT = 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-106'
  const DIRTY = { total: 6, staged: 2, unstaged: 4, untracked: 3 }

  /** 假抢救器：记录每次入参（证明路径只从任务行来），结果/抛错可脚本化。 */
  function fakeSalvager(result) {
    const calls = []
    return {
      calls,
      salvage: vi.fn(async (input) => {
        calls.push(input)
        if (result instanceof Error) throw result
        return typeof result === 'function' ? result(input) : result
      })
    }
  }

  /** 实现层 SalvageError 的形状（message 给人看、salvageCode 机读）。 */
  const salvageError = (message, salvageCode) =>
    Object.assign(new Error(message), { name: 'SalvageError', salvageCode })

  /**
   * 种一条带工作树的任务并推到指定状态（走真实状态机，pending_approval→queued→running→…）。
   * @param {ReturnType<typeof createInMemoryFleetStore>} store
   * @param {string} status
   */
  async function seedAt(store, status) {
    const row = await store.createTask({ title: '抢救样本', prompt: 'p', projectId: 'alpha' })
    const chains = {
      pending_approval: [],
      queued: ['queued'],
      running: ['queued', 'running'],
      paused: ['queued', 'running', 'paused'],
      wait_review: ['queued', 'running', 'wait_review'],
      done: ['queued', 'running', 'wait_review', 'done'],
      failed: ['queued', 'running', 'failed']
    }
    for (const step of chains[status]) {
      await store.transitionTask(row.id, step, { actor: 'test' })
    }
    if (status !== 'pending_approval' && status !== 'queued') {
      await store.setTaskWorktree(row.id, {
        worktreePath: WT,
        branch: `fleet-agent/agent-${row.id}`,
        base: 'main'
      })
    }
    return await store.getTask(row.id)
  }

  /** 该任务的全部抢救时间线事件（kind='salvage'）。 */
  const salvageEvents = async (store, taskId) =>
    (await store.listEvents(taskId)).filter((event) => event.kind === SALVAGE_EVENT_KIND)

  const salvageAudits = (store, kind) => store.__audits().filter((audit) => audit.kind === kind)

  it('committed：返回明细、状态不变、落一条事件 + 一条审计 + 一次快照推送', async () => {
    const salvager = fakeSalvager({
      committed: true,
      dirty: DIRTY,
      files: ['worker/github/token-shape.mjs', 'worker/secrets-inject.test.mjs'],
      commit: '9c67ef5f',
      subject: 'chore(fleet): salvage 未提交改动（T-106 由舰队代为收拢，非 agent 自提交）'
    })
    const { store, actions, observer } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    const out = await actions.action({ action: 'salvage', taskId: row.id })
    expect(out).toEqual({
      ok: true,
      salvage: {
        committed: true,
        commit: '9c67ef5f',
        dirtyFiles: 6,
        files: ['worker/github/token-shape.mjs', 'worker/secrets-inject.test.mjs'],
        branch: `fleet-agent/agent-${row.id}`,
        subject: expect.stringContaining('非 agent 自提交')
      }
    })
    expect((await store.getTask(row.id)).status).toBe('failed')
    const events = await salvageEvents(store, row.id)
    expect(events).toHaveLength(1)
    const payload = events[0].payload
    expect(payload).toMatchObject({
      outcome: 'committed',
      commit: '9c67ef5f',
      dirtyFiles: 6,
      fromStatus: 'failed',
      branch: `fleet-agent/agent-${row.id}`,
      worktreePath: WT
    })
    // 投影层只搬 payload.text（其余键在 TaskEventView 处被丢掉），结论必须写进 text。
    expect(payload.text).toContain('已抢救 6 项未提交改动')
    expect(payload.text).toContain('commit 9c67ef5f')
    expect(payload.text).toContain('未 push、未删工作树')
    expect(salvageAudits(store, 'task.salvaged')).toHaveLength(1)
    expect(salvageAudits(store, 'task.salvaged')[0].detail).toMatchObject({
      taskId: row.id,
      outcome: 'committed',
      dirtyFiles: 6
    })
    const interventions = (await store.listEvents(row.id)).filter(
      (event) => event.kind === 'intervention' && event.payload?.kind === 'salvage'
    )
    expect(interventions).toHaveLength(1)
    expect(observer.emit).toHaveBeenCalledTimes(1)
  })

  it('抢救从不碰状态机：transitionTask 一次都没被调用', async () => {
    const salvager = fakeSalvager({ committed: true, dirty: DIRTY, files: [], commit: 'abc1234' })
    const { store, actions } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    const spy = vi.spyOn(store, 'transitionTask')
    await actions.action({ action: 'salvage', taskId: row.id })
    expect(spy).not.toHaveBeenCalled()
    expect((await store.getTask(row.id)).status).toBe('failed')
  })

  it('wait_review 也开放，抢完仍是 wait_review', async () => {
    const salvager = fakeSalvager({ committed: true, dirty: DIRTY, files: [], commit: 'abc1234' })
    const { store, actions } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'wait_review')
    await expect(actions.action({ action: 'salvage', taskId: row.id })).resolves.toMatchObject({
      ok: true,
      salvage: { committed: true }
    })
    expect((await store.getTask(row.id)).status).toBe('wait_review')
  })

  it('running 必须拒绝（agent 还在写同一棵树），不动 git、不落账、不推快照', async () => {
    const salvager = fakeSalvager({ committed: true, dirty: DIRTY, files: [], commit: 'x' })
    const { store, actions, observer } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'running')
    const before = (await store.listEvents(row.id)).length
    await expect(actions.action({ action: 'salvage', taskId: row.id })).rejects.toThrow(/不能抢救/)
    expect(salvager.salvage).not.toHaveBeenCalled()
    expect((await store.listEvents(row.id)).length).toBe(before)
    expect(store.__audits().some((audit) => audit.kind.startsWith('task.salvage'))).toBe(false)
    expect(observer.emit).not.toHaveBeenCalled()
  })

  it('pending_approval/queued/paused 拒绝，done 给点名「已放行」的文案', async () => {
    const salvager = fakeSalvager({ committed: true, dirty: DIRTY, files: [], commit: 'x' })
    const { store, actions } = await setup({ deps: { salvager } })
    for (const status of ['pending_approval', 'queued', 'paused']) {
      const row = await seedAt(store, status)
      await expect(actions.action({ action: 'salvage', taskId: row.id })).rejects.toThrow(
        new RegExp(`当前状态 ${status}，不能抢救`)
      )
    }
    const done = await seedAt(store, 'done')
    await expect(actions.action({ action: 'salvage', taskId: done.id })).rejects.toThrow(/已 done/)
    expect(salvager.salvage).not.toHaveBeenCalled()
  })

  it('路径只取 tasks.worktree_path：payload 里塞外部路径既不会被用，也会被当面拒绝（D49）', async () => {
    const salvager = fakeSalvager({ committed: true, dirty: DIRTY, files: [], commit: 'abc1234' })
    const { store, actions } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    // D49 之前这里是「静默忽略」：动作照常成功、外部路径不看。现在 salvage 的 payload 是空闭集，
    // 塞路径直接拒绝执行——安全属性只会更强（既不生效，也不留一次成功的假象）。
    await expect(
      actions.action({
        action: 'salvage',
        taskId: row.id,
        payload: { worktreePath: 'D:/project/ai-fleet-console', path: '../../.git', cwd: WT }
      })
    ).rejects.toThrow(/不接受任何键/)
    expect(salvager.calls).toEqual([])
    expect((await store.getTask(row.id)).status).toBe('failed')
  })

  it('行里没有 worktreePath 时原样交给抢救器，本层不猜路径', async () => {
    const salvager = fakeSalvager(
      salvageError('抢救失败：任务记录里没有 worktreePath', 'missing_worktree')
    )
    const { store, actions } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    await store.setTaskWorktree(row.id, { worktreePath: null })
    await expect(actions.action({ action: 'salvage', taskId: row.id })).rejects.toThrow(
      /worktreePath/
    )
    expect(salvager.calls[0].worktreePath).toBe('') // 行里的 null 归一成空串，仍由抢救器判 missing_worktree
    expect(salvageAudits(store, 'task.salvage_failed')[0].detail.code).toBe('missing_worktree')
  })

  it('幂等：干净树返回「无可抢救改动」，再点一次仍是空转，没有第二笔提交', async () => {
    const salvager = fakeSalvager({ committed: false, dirty: { total: 0 }, files: [] })
    const { store, actions } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    const first = await actions.action({ action: 'salvage', taskId: row.id })
    expect(first.salvage).toEqual({
      committed: false,
      reason: 'nothing_to_salvage',
      dirtyFiles: 0,
      message: '无可抢救改动'
    })
    const second = await actions.action({ action: 'salvage', taskId: row.id })
    expect(second.salvage.committed).toBe(false)
    expect(salvageAudits(store, 'task.salvage_clean')).toHaveLength(2)
    expect(salvageAudits(store, 'task.salvaged')).toHaveLength(0)
    const events = await salvageEvents(store, row.id)
    expect(events).toHaveLength(2)
    expect(events[0].payload.text).toContain('工作树没有未提交改动，无可抢救改动')
    expect(events.every((event) => event.payload.outcome === 'clean')).toBe(true)
    expect((await store.getTask(row.id)).status).toBe('failed')
  })

  it('commit 失败：抛可读错误、状态不变、记审计与事件、快照仍推', async () => {
    const salvager = fakeSalvager(
      salvageError(
        '抢救失败：git commit 被拒（pre-commit hook failed）——任务状态未变',
        'commit_failed'
      )
    )
    const { store, actions, observer } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    await expect(actions.action({ action: 'salvage', taskId: row.id })).rejects.toThrow(
      /fleet\.action salvage: 抢救失败：git commit 被拒/
    )
    expect((await store.getTask(row.id)).status).toBe('failed')
    expect(salvageAudits(store, 'task.salvage_failed')).toHaveLength(1)
    expect(salvageAudits(store, 'task.salvage_failed')[0].detail).toMatchObject({
      code: 'commit_failed',
      outcome: 'failed'
    })
    const events = await salvageEvents(store, row.id)
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({ outcome: 'failed', code: 'commit_failed' })
    expect(observer.emit).toHaveBeenCalledTimes(1)
  })

  it('抢救器抛的非 SalvageError 也收口成 task.salvage_failed + 通用 code', async () => {
    const salvager = fakeSalvager(new Error('spawn git ENOENT'))
    const { store, actions } = await setup({ deps: { salvager } })
    const row = await seedAt(store, 'failed')
    await expect(actions.action({ action: 'salvage', taskId: row.id })).rejects.toThrow(/spawn git/)
    expect(salvageAudits(store, 'task.salvage_failed')[0].detail.code).toBe('salvage_failed')
  })

  it('salvager 未接线时给清晰错误，绝不自己 spawn git，也不留半条记录', async () => {
    const { store, actions } = await setup()
    const row = await seedAt(store, 'failed')
    await expect(actions.action({ action: 'salvage', taskId: row.id })).rejects.toThrow(
      /抢救通道未接线/
    )
    expect(await salvageEvents(store, row.id)).toHaveLength(0)
    expect(store.__audits().some((audit) => audit.kind.startsWith('task.salvage'))).toBe(false)
  })

  it('salvage 已进动作白名单（未知动作的错误文案会把它列出来）', async () => {
    const { store, actions } = await setup({ deps: { salvager: fakeSalvager({}) } })
    const row = await seedAt(store, 'failed')
    await expect(actions.action({ action: 'salvagex', taskId: row.id })).rejects.toThrow(/salvage/)
  })

  it('记账通道挂了不影响抢救结果（事件/干预抛错被吞，ok 照常返回）', async () => {
    const salvager = fakeSalvager({ committed: true, dirty: DIRTY, files: [], commit: 'abc1234' })
    const store = createInMemoryFleetStore()
    await store.open()
    const row = await seedAt(store, 'failed')
    const baseAppendEvent = store.appendEvent.bind(store)
    store.appendEvent = async (taskId, kind, payload, opts) => {
      if (kind === SALVAGE_EVENT_KIND || kind === 'intervention') throw new Error('事件表被锁')
      return baseAppendEvent(taskId, kind, payload, opts)
    }
    const { actions } = await setup({ store, deps: { salvager } })
    await expect(actions.action({ action: 'salvage', taskId: row.id })).resolves.toMatchObject({
      ok: true,
      salvage: { committed: true, commit: 'abc1234' }
    })
    await store.close()
  })
})

/**
 * D49：fleet.action 的入参键名闭集。真机 EV 5229 的形状是「人工把驳回理由写在顶层 reason 上，
 * 而契约要 payload.note」，旧行为是静默忽略未知键 → ok:true + detail:{note:null}，
 * 评审人写的理由整段消失、看板上还读成「打回时没给理由」。
 * 这组钉三件事：拼错必须响亮失败且文案指路；理由仍进持久面；「真没写理由」与「写了但键错」
 * 在库里是两种可辨形态（后者压根不产生迁移行）。detail 只在真库上断言（内存兜底 store 不落 detail）。
 */
describe('D49 fleet.action 入参键名闭集（未知键拒绝执行，不做静默别名）', () => {
  async function sqliteSetup() {
    const store = await createFleetStore(':memory:')
    return await setupWith(store)
  }

  /** 种一条 wait_review 的任务（EV 5229 的现场：人工正要驳回，只差理由写错了键）。 */
  async function seedReview(store) {
    const row = await seedRunningTask(store)
    await store.transitionTask(row.id, 'wait_review', { actor: 'agent' })
    return row
  }

  const transitions = async (store, taskId) =>
    (await store.listEvents(taskId)).filter((event) => event.kind === 'transition')

  it('闭集表覆盖全部动作且按语义分组（新增动作漏登记会在这里红）', () => {
    expect(Object.keys(ACTION_PAYLOAD_KEYS)).toEqual([...KNOWN_ACTIONS])
    expect(ACTION_PAYLOAD_KEYS.approve).toEqual(['note'])
    expect(ACTION_PAYLOAD_KEYS.reject).toEqual(['note'])
    expect(ACTION_PAYLOAD_KEYS.inject).toEqual(['text'])
    expect(ACTION_PAYLOAD_KEYS.answer).toEqual(['text'])
    for (const name of ['pause', 'resume', 'cancel', 'focus', 'markSeen', 'salvage']) {
      expect(ACTION_PAYLOAD_KEYS[name]).toEqual([])
    }
    expect(ACTION_TOP_LEVEL_KEYS).toEqual(['action', 'taskId', 'payload'])
  })

  it('EV 5229 的原始形状：顶层 reason 不再被静默忽略，而是拒绝执行并点名 payload.note', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    const message = await actions
      .action({ action: 'reject', taskId: row.id, reason: '漏了回归，重做' })
      .catch((cause) => cause.message)
    expect(message).toContain('未知顶层键 "reason"')
    expect(message).toContain('fleet.action 只接受 action、taskId、payload')
    // 可行动提示：直接说这个动作的理由该写在哪儿，而不是让人回去翻协议文档。
    expect(message).toContain('reject 的 payload 只接受 note')
    expect(message).toContain('你想写的「reason」在这个动作上叫 payload.note')
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    await store.close()
  })

  it('payload 内未知键同样被拒，文案列出该动作真正接受的键', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    const message = await actions
      .action({ action: 'approve', taskId: row.id, payload: { comment: '可以', reson: '手滑' } })
      .catch((cause) => cause.message)
    expect(message).toContain('payload 有未知键 "comment"、"reson"')
    expect(message).toContain('approve 的 payload 只接受 note')
    expect(message).toContain('不做静默别名')
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    await store.close()
  })

  it('note 与 reason 同时出现也不放行：不猜哪个是对的', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    await expect(
      actions.action({ action: 'reject', taskId: row.id, payload: { note: '甲', reason: '乙' } })
    ).rejects.toThrow(/未知键 "reason"/)
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    await store.close()
  })

  it('无入参动作上写任何 payload 键都被拒，文案说「不接受任何键」', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    for (const name of ['pause', 'resume', 'cancel', 'focus', 'markSeen', 'salvage']) {
      const message = await actions
        .action({ action: name, taskId: row.id, payload: { note: 'x' } })
        .catch((cause) => cause.message)
      expect(message).toContain(`${name} 的 payload 不接受任何键`)
      expect(message).toContain('未知键 "note"')
    }
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    await store.close()
  })

  it('错误消息只报键名与类型，绝不回显值（未知键里可能装的是凭据）', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    const secret = 'ghp_SUPERSECRETVALUE_0123456789abcdef'
    const message = await actions
      .action({
        action: 'reject',
        taskId: row.id,
        payload: { note: 'ok', token: secret, PAT: secret }
      })
      .catch((cause) => cause.message)
    expect(message).toContain('"token"')
    expect(message).toContain('"PAT"')
    expect(message).not.toContain(secret)
    expect(message).not.toContain('ghp_')
    await store.close()
  })

  it('payload 传成字符串/数组：报形状错误，而不是当成空对象静默放行', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: '在吗' })
    ).rejects.toThrow(/payload 必须是对象或省略（收到 string）/)
    await expect(
      actions.action({ action: 'inject', taskId: row.id, payload: ['在吗'] })
    ).rejects.toThrow(/payload 必须是对象或省略（收到 array）/)
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    await store.close()
  })

  it('payload.note 传非字符串：响亮报错，不静默丢成空理由', async () => {
    const { store, actions } = await setup()
    const row = await seedReview(store)
    await expect(
      actions.action({ action: 'reject', taskId: row.id, payload: { note: 7 } })
    ).rejects.toThrow(/payload\.note 必须是字符串（收到 number）/)
    await expect(
      actions.action({ action: 'approve', taskId: row.id, payload: { note: { text: '对象' } } })
    ).rejects.toThrow(/收到 object/)
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    await store.close()
  })

  it('闭集校验排在读库之前：拼错键报「键不对」而不是「任务不存在」', async () => {
    const { store, actions } = await setup()
    await expect(
      actions.action({ action: 'reject', taskId: 'T-404', reason: '拼错' })
    ).rejects.toThrow(/未知顶层键 "reason"/)
    // 对照组：键名写对、任务不存在时，才轮到「不存在」这条错误。
    await expect(actions.action({ action: 'reject', taskId: 'T-404' })).rejects.toThrow(/不存在/)
    await store.close()
  })

  it('真库：合法 note 逐字落到迁移事件的 detail.note（评审面上看得见理由）', async () => {
    const { store, actions } = await sqliteSetup()
    const row = await seedReview(store)
    expect(
      await actions.action({ action: 'reject', taskId: row.id, payload: { note: '漏了回归' } })
    ).toEqual({ ok: true })
    expect((await transitions(store, row.id)).at(-1).payload).toEqual({
      from: 'wait_review',
      to: 'failed',
      reason: 'review_rejected',
      actor: 'user',
      detail: { note: '漏了回归' }
    })
    await store.close()
  })

  it('真库：拼错键不落下 note:null 的假象，也不写任何审计；改对键名后原地重试即接得上', async () => {
    const { store, actions } = await sqliteSetup()
    const row = await seedReview(store)
    const before = await transitions(store, row.id)
    const auditCount = (await store.listAudits({ taskId: row.id })).length
    await expect(
      actions.action({ action: 'reject', taskId: row.id, reason: '漏了回归' })
    ).rejects.toThrow(/未知顶层键/)
    // 拒绝执行 = 库里一条新行都不加：既没有「驳回了但理由消失」的迁移，也没有额外审计。
    expect(await transitions(store, row.id)).toHaveLength(before.length)
    expect((await store.listAudits({ taskId: row.id })).length).toBe(auditCount)
    expect((await store.getTask(row.id)).status).toBe('wait_review')
    // 指路文案是有用的：换成契约里的键名，同一次驳回立刻落库且理由可见。
    await actions.action({ action: 'reject', taskId: row.id, payload: { note: '漏了回归' } })
    expect((await transitions(store, row.id)).at(-1).payload.detail).toEqual({ note: '漏了回归' })
    await store.close()
  })

  it('「真没写理由」与「写了但键错」在持久面上是两种形态：前者落 note:null，后者不产生迁移', async () => {
    const { store, actions } = await sqliteSetup()
    const omitted = await seedReview(store)
    await actions.action({ action: 'reject', taskId: omitted.id })
    const blank = await seedReview(store)
    await actions.action({ action: 'reject', taskId: blank.id, payload: { note: '' } })
    // 合法空理由：迁移照落，detail.note 显式为 null（「审核人没给理由」是真实事实，可信）。
    expect((await transitions(store, omitted.id)).at(-1).payload.detail).toEqual({ note: null })
    expect((await transitions(store, blank.id)).at(-1).payload.detail).toEqual({ note: null })
    const misspelled = await seedReview(store)
    const before = await transitions(store, misspelled.id)
    await expect(
      actions.action({ action: 'reject', taskId: misspelled.id, payload: { reson: '漏了回归' } })
    ).rejects.toThrow(/未知键 "reson"/)
    // 拼错键：一条迁移都没有，why 链不可能把它读成「没给理由」。
    expect(await transitions(store, misspelled.id)).toHaveLength(before.length)
    expect((await store.getTask(misspelled.id)).status).toBe('wait_review')
    await store.close()
  })
})
