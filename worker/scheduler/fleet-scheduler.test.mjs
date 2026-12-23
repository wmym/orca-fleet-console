/**
 * fleet-scheduler 回归测试（PRD F-102/F-104/F-301/F-404 + handleAgentEvent 映射）。
 * store / runner / clock 全部内存 fake，不 import worker/store 的 sqlite 实现（并行开发中）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { canTransition, TASK_STATUSES } from '../../shared/fleet-core.mjs'
import {
  AGENT_EVENT_MAP,
  AUTO_RESUME_CONTINUE_TEXT,
  circuitNotified,
  countConsecutiveFailures,
  CIRCUIT_FAILURE_REASONS,
  createFleetScheduler,
  DEFAULT_SCHEDULER_CONFIG,
  DISPATCH_FAILURE_AUDIT_KIND,
  EMPTY_SPIN_AUDIT_KIND,
  EMPTY_SPIN_REASON,
  LAUNCH_ORPHAN_GRACE_MS,
  planResumeDispatch,
  PROMPT_FILE_AUDIT_KIND,
  PROMPT_FILE_FALLBACK_AUDIT_KIND,
  RESUME_QUEUE_REASONS,
  TERMINAL_GONE_AUDIT_KIND,
  TERMINAL_GONE_REASON
} from './fleet-scheduler.mjs'
import { RUNNER_USAGE_UNSUPPORTED } from '../host/usage.mjs'
// WP3.2 收尾指令：注入判据与 runner 共用纯函数，测试要拿同一份常量当基准。
import { FLEET_WRAP_UP_DIRECTIVE, FLEET_WRAP_UP_MARKER } from '../hooks/fleet-hooks.mjs'
import {
  buildHeadlessCommand,
  DEFAULT_HEADLESS_MAX_TURNS,
  dispatchPointerText,
  fleetDispatchPromptPath,
  HOST_TERMINAL_COMMAND_MAX,
  WRAP_UP_PROMPT_MAX_LENGTH
} from '../host/orca-runner.mjs'

const BASE_MS = 1_700_000_000_000

/**
 * 内存 fake store：实现 fleet-store-contract.mjs 的全部方法。
 * claim 语义对齐 sqlite 版：事务性领取最老 queued（createdAt 升序、id 兜底），
 * 受 projectLimit/globalLimit 限制，领取即置 running 并在同一"事务"内写 startedAt。
 *
 * 与契约字面的有意偏差（见任务汇报）：
 * - "占用/在跑"口径只数 running + wait_review，不含 queued。契约字面 ACTIVE_STATUSES 含
 *   queued，但排队任务本身就在等派发，计入会把派发门槛永久封死（10 个 queued 顶满
 *   globalLimit=8 后再也不派发）；F-104 验收（"同时只有 N 个 running"）数的也是 running。
 * - finishedAt 在 done/failed 写入、回到 queued（复用/续跑）时清零；契约未规定生命周期。
 * - claimNextQueued 也写一条 transition 事件（契约未要求，便于时间线断言）。
 * - appendEvent/transitionTask/bumpResumedCount/updateUsage 对未知 taskId 抛错（契约未规定，从严抓 bug）。
 */
const OCCUPYING_STATUSES = ['running', 'wait_review']

function createFakeStore({ now = Date.now } = {}) {
  const iso = () => new Date(now()).toISOString()
  const tasks = new Map()
  const events = []
  const audits = []
  const interventions = []
  const usage = new Map()
  /** kv 替身（D8 的 `starve.seen` 去重键走这条通道）：语义对齐 sqlite 版，缺省返回 null。 */
  const kv = new Map()
  /** setTaskWorktree 的调用流水（{ taskId, patch } 快照），供「patch 里有没有 base」的断言。 */
  const setTaskWorktreeCalls = []
  let taskSeq = 0
  let eventSeq = 0
  let auditSeq = 0
  let interventionSeq = 0

  const cloneRow = (row) => ({ ...row })
  const taskIdNum = (id) => Number(id.slice(2))
  const occupancy = (projectId) => {
    let count = 0
    for (const t of tasks.values()) {
      if (!OCCUPYING_STATUSES.includes(t.status)) continue
      if (projectId != null && t.projectId !== projectId) continue
      count++
    }
    return count
  }

  return {
    // —— 契约之外的测试便利方法 ——
    /** setTaskWorktree 调用流水（每次 { taskId, patch } 的浅拷贝）。 */
    async worktreePatches() {
      return setTaskWorktreeCalls.map((c) => ({ taskId: c.taskId, patch: { ...c.patch } }))
    },
    async listAudit() {
      return audits.map((a) => ({ ...a }))
    },
    async listInterventions() {
      return interventions.map((i) => ({ ...i }))
    },

    // —— fleet-store 契约方法 ——
    async open() {},
    async close() {},

    async createTask(input = {}) {
      if (input.idempotencyKey) {
        for (const t of tasks.values()) {
          if (t.idempotencyKey === input.idempotencyKey) return cloneRow(t)
        }
      }
      taskSeq += 1
      const ts = iso()
      const row = {
        id: `T-${taskSeq}`,
        title: input.title ?? '',
        prompt: input.prompt ?? '',
        projectId: input.projectId ?? 'default',
        status: 'pending_approval',
        agentKind: input.agentKind ?? 'claude-code',
        base: input.base ?? null,
        branch: input.branch ?? null,
        worktreeName: input.worktreeName ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        timeoutSec: input.timeoutSec ?? null,
        maxTurns: input.maxTurns ?? null,
        budgetUsd: input.budgetUsd ?? null,
        resumedCount: 0,
        startedAt: null,
        finishedAt: null,
        createdAt: ts,
        updatedAt: ts
      }
      tasks.set(row.id, row)
      return cloneRow(row)
    },

    async getTask(taskId) {
      const t = tasks.get(taskId)
      return t ? cloneRow(t) : null
    },

    async listTasks(filter = {}) {
      let rows = [...tasks.values()]
      if (filter.projectId != null) rows = rows.filter((t) => t.projectId === filter.projectId)
      if (filter.status != null) {
        const wanted = Array.isArray(filter.status) ? filter.status : [filter.status]
        rows = rows.filter((t) => wanted.includes(t.status))
      }
      return rows
        .sort((a, b) =>
          a.updatedAt > b.updatedAt
            ? -1
            : a.updatedAt < b.updatedAt
              ? 1
              : taskIdNum(a.id) - taskIdNum(b.id)
        )
        .map(cloneRow)
    },

    async transitionTask(taskId, to, meta = {}) {
      const t = tasks.get(taskId)
      if (!t) throw new Error(`transitionTask: 未知任务 ${taskId}`)
      if (!canTransition(t.status, to)) throw new Error(`非法迁移 ${t.status} → ${to}（${taskId}）`)
      const from = t.status
      t.status = to
      if (to === 'queued') {
        t.startedAt = null
        t.finishedAt = null
      }
      if (to === 'running' && !t.startedAt) t.startedAt = iso()
      if (to === 'done' || to === 'failed') t.finishedAt = iso()
      t.updatedAt = iso()
      eventSeq += 1
      events.push({
        id: eventSeq,
        taskId,
        kind: 'transition',
        payload: {
          from,
          to,
          reason: meta.reason ?? null,
          actor: meta.actor ?? null,
          detail: meta.detail ?? null
        },
        at: iso()
      })
      return cloneRow(t)
    },

    /**
     * 派发产物落库，语义对齐 sqlite 版（fleet-store.mjs setTaskWorktree）：
     * 只认 base/branch/worktreeName/worktreePath，undefined 保持、null 清空、其余值抛 TypeError。
     */
    async setTaskWorktree(taskId, patch = {}) {
      setTaskWorktreeCalls.push({ taskId, patch: { ...patch } })
      const t = tasks.get(taskId)
      if (!t) throw new Error(`setTaskWorktree: 未知任务 ${taskId}`)
      for (const key of ['base', 'branch', 'worktreeName', 'worktreePath']) {
        const value = patch[key]
        if (value === undefined) continue
        if (value !== null && typeof value !== 'string') {
          throw new TypeError(`setTaskWorktree: patch.${key} 必须是字符串或 null`)
        }
        t[key] = value
      }
      t.updatedAt = iso()
      return cloneRow(t)
    },

    async claimNextQueued(limits = {}) {
      const { projectLimit, globalLimit } = limits
      if (typeof globalLimit === 'number' && occupancy() >= globalLimit) return null
      const queued = [...tasks.values()]
        .filter((t) => t.status === 'queued')
        .sort((a, b) =>
          a.createdAt < b.createdAt
            ? -1
            : a.createdAt > b.createdAt
              ? 1
              : taskIdNum(a.id) - taskIdNum(b.id)
        )
      for (const t of queued) {
        if (typeof projectLimit === 'number' && occupancy(t.projectId) >= projectLimit) continue
        t.status = 'running'
        t.startedAt = iso()
        t.updatedAt = iso()
        eventSeq += 1
        events.push({
          id: eventSeq,
          taskId: t.id,
          kind: 'transition',
          payload: {
            from: 'queued',
            to: 'running',
            reason: 'claim',
            actor: 'store.claimNextQueued',
            detail: null
          },
          at: iso()
        })
        return cloneRow(t)
      }
      return null
    },

    async countActive(projectId) {
      return { active: occupancy(projectId) }
    },

    async appendEvent(taskId, kind, payload = null, opts = {}) {
      if (!tasks.has(taskId)) throw new Error(`appendEvent: 未知任务 ${taskId}`)
      eventSeq += 1
      // runId 对齐 sqlite v5（F-601 事件可按 run 查询）：调用方不传 opts 时保持 NULL。
      events.push({ id: eventSeq, taskId, kind, payload, at: iso(), runId: opts?.runId ?? null })
    },

    async listEvents(taskId) {
      return events.filter((e) => e.taskId === taskId).map((e) => ({ ...e }))
    },

    /** 对齐 sqlite setEventPayload（D83 launched 补记就地更新）：改不到行返回 null。 */
    async setEventPayload(taskId, eventId, payload) {
      const event = events.find((e) => e.taskId === taskId && e.id === eventId)
      if (!event) return null
      event.payload = payload ?? null
      return { ...event }
    },

    async updateUsage(taskId, usageDelta = {}) {
      if (!tasks.has(taskId)) throw new Error(`updateUsage: 未知任务 ${taskId}`)
      const cur = usage.get(taskId) ?? { turns: null, tokens: null }
      if (usageDelta.turns != null) cur.turns = (cur.turns ?? 0) + usageDelta.turns
      if (usageDelta.tokens != null) cur.tokens = (cur.tokens ?? 0) + usageDelta.tokens
      usage.set(taskId, cur)
    },

    async bumpResumedCount(taskId) {
      const t = tasks.get(taskId)
      if (!t) throw new Error(`bumpResumedCount: 未知任务 ${taskId}`)
      t.resumedCount += 1
      t.updatedAt = iso()
      return t.resumedCount
    },

    async getUsage(taskId) {
      const cur = usage.get(taskId)
      return { turns: cur?.turns ?? null, tokens: cur?.tokens ?? null }
    },

    async recordIntervention(taskId, kind, detail = null) {
      interventionSeq += 1
      interventions.push({ id: interventionSeq, taskId, kind, detail, at: iso() })
    },

    async appendAudit(kind, detail = null) {
      auditSeq += 1
      audits.push({ id: auditSeq, kind, detail, at: iso() })
    },

    // —— 契约外扩展（sqlite 版同名方法；D8 的 queue_starved 去重键用得到）——
    async kvSet(key, value) {
      kv.set(key, value === undefined ? null : value)
    },
    async kvGet(key) {
      return kv.has(key) ? kv.get(key) : null
    }
  }
}

/** fake runner：记录全部调用、可编程让 launch 抛错。 */
function createFakeRunner() {
  const calls = []
  /** 无头模型档位透传的观测面（不进 calls，免得既有 toEqual 断言被新字段扰动）。 */
  const launchModels = []
  const resumeModels = []
  /**
   * E6 观测面：每次 launch 收到的 reuseWorkspaceId（缺 → null）。
   * 同样不进 calls——「有没有偷偷新建工作树」只能从入参读，返回值里宿主不告诉插件。
   */
  const launchReuse = []
  let seq = 0
  let failuresLeft = 0
  let failureError = null
  let dispatchFailures = []
  let goneTerminals = []
  let emptySpins = []
  return {
    calls,
    launchModels,
    launchReuse,
    resumeModels,
    /** 让接下来 n 次 launch 抛错（模拟 worktree / 进程起不来）。 */
    failNextLaunch(n = 1, error = new Error('launch failed')) {
      failuresLeft = n
      failureError = error
    },
    /** D22：下一次 pollDispatchFailures 返回的派发失败候选（默认空，即「没有派发失败」）。 */
    setDispatchFailures(list) {
      dispatchFailures = Array.isArray(list) ? list : []
    },
    async pollDispatchFailures() {
      return dispatchFailures
    },
    /** D84：下一次 pollGoneTerminals 返回的「终端读不到且零事件」判死候选（默认空）。 */
    setGoneTerminals(list) {
      goneTerminals = Array.isArray(list) ? list : []
    },
    async pollGoneTerminals() {
      return goneTerminals
    },
    /** D84 空转正：下一次 pollEmptySpins 返回的「终端可读且零产出」判死候选（默认空）。 */
    setEmptySpins(list) {
      emptySpins = Array.isArray(list) ? list : []
    },
    async pollEmptySpins() {
      return emptySpins
    },
    async launch(task) {
      // prompt 入流水：WP3.2 的「派发文本带收尾指令、库里原文不动」两条断言都读它。
      // promptFile（D22c）：调度器写好提示词文件后交给 runner 的路径。
      calls.push({
        op: 'launch',
        taskId: task.id,
        projectId: task.projectId,
        prompt: task.prompt,
        promptFile: task.promptFile ?? null
      })
      launchModels.push(task.model ?? null)
      launchReuse.push(typeof task.reuseWorkspaceId === 'string' ? task.reuseWorkspaceId : null)
      if (failuresLeft > 0) {
        failuresLeft--
        throw failureError
      }
      seq += 1
      return { runId: `run-${seq}`, paneKey: `pane-${task.id}` }
    },
    async resume(task, opts = {}) {
      calls.push({
        op: 'resume',
        taskId: task.id,
        answer: opts?.answer ?? null,
        prompt: task.prompt,
        text: task.text ?? null
      })
      resumeModels.push(task.model ?? null)
      seq += 1
      return { runId: `run-${seq}` }
    },
    async cancel(task) {
      calls.push({ op: 'cancel', taskId: task.id })
    }
  }
}

/**
 * 内存 fs（D22c 文件通道的注入替身）：正常路径记录写入内容，可编程让写入/删除抛错。
 * 调度器只依赖 mkdir/writeFile/unlink 三个方法（orca-runner 的 write/removeDispatchPromptFile）。
 */
function createMemoryFs({ failWrite = false, failUnlink = false } = {}) {
  const files = new Map()
  const calls = { mkdir: [], writeFile: [], unlink: [] }
  return {
    files,
    calls,
    async mkdir(path) {
      calls.mkdir.push(path)
    },
    async writeFile(path, text) {
      calls.writeFile.push({ path, text })
      if (failWrite) throw new Error('EACCES: permission denied')
      files.set(path, text)
    },
    async unlink(path) {
      calls.unlink.push(path)
      if (failUnlink) throw new Error('EPERM: operation not permitted')
      files.delete(path)
    }
  }
}

/** 组装被测环境：手动 clock（advance 推进）+ fake store + fake runner。 */
function makeEnv({ config, fs, autoSalvage } = {}) {
  let currentMs = BASE_MS
  const advance = (ms) => {
    currentMs += ms
  }
  const clock = () => currentMs
  const store = createFakeStore({ now: () => currentMs })
  const runner = createFakeRunner()
  const fileFs = fs ?? createMemoryFs()
  const scheduler = createFleetScheduler({ store, runner, clock, config, fs: fileFs, autoSalvage })
  return { store, runner, scheduler, clock, advance, fs: fileFs, now: () => currentMs }
}

/** 造 count 个已批准（queued）任务；extra 透传给 createTask。 */
async function seedTasks(store, count, { projectId = 'p1', approve = true, ...extra } = {}) {
  const ids = []
  for (let i = 0; i < count; i++) {
    const row = await store.createTask({
      title: `${projectId} 任务 ${i + 1}`,
      prompt: 'test prompt',
      projectId,
      idempotencyKey: `${projectId}#${i}`,
      ...extra
    })
    if (approve) await store.transitionTask(row.id, 'queued', { reason: 'approve', actor: 'test' })
    ids.push(row.id)
  }
  return ids
}

describe('派发丢失孤儿行（F-603 回收 × F-304 护栏之间的缝）', () => {
  it('running 且本 run 没有 launched，超过宽限期 → 快速收口 failed(launch_lost)', async () => {
    const { store, scheduler, advance } = makeEnv()
    const [id] = await seedTasks(store, 1)
    // 手工认领：模拟「worker 在 runner.launch 的 await 期间被回收」——running 与 startedAt 已落库，
    // 但 launched 事件与 launch audit 永远补不上（调度器正常派发时才会写它们）。
    const claimed = await store.claimNextQueued({ projectLimit: 3, globalLimit: 8 })
    expect(claimed?.id).toBe(id)
    const running = await store.getTask(id)
    expect(running.status).toBe('running')
    expect(running.startedAt).toBeTruthy()

    advance(LAUNCH_ORPHAN_GRACE_MS + 1)
    await scheduler.tick()

    const after = await store.getTask(id)
    expect(after.status).toBe('failed')
    const events = await store.listEvents(id)
    const lost = events.find((e) => e.kind === 'transition' && e.payload?.reason === 'launch_lost')
    expect(lost?.payload?.actor).toBe('scheduler')
    expect(lost?.payload?.detail?.graceMs).toBe(LAUNCH_ORPHAN_GRACE_MS)
  })

  it('launched 已在时间线上（派发确实落了库）→ 宽限期后也不动它', async () => {
    const { store, scheduler, advance } = makeEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 正常派发：running + launched
    expect((await store.getTask(id)).status).toBe('running')

    advance(LAUNCH_ORPHAN_GRACE_MS + 1)
    await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('running')
  })

  it('宽限期内（派发仍在途）不收口', async () => {
    const { store, scheduler, advance } = makeEnv()
    const [id] = await seedTasks(store, 1)
    await store.claimNextQueued({ projectLimit: 3, globalLimit: 8 })
    advance(LAUNCH_ORPHAN_GRACE_MS - 1)
    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')
  })
})

describe('配置', () => {
  it('DEFAULT_SCHEDULER_CONFIG 默认值且冻结', () => {
    expect(DEFAULT_SCHEDULER_CONFIG).toEqual({
      projectLimit: 3,
      globalLimit: 8,
      timeoutSec: 1800,
      autoResumeMax: 1,
      circuitFailureLimit: 3,
      tickIntervalMs: 5000,
      dispatchFailureWindowMs: 60_000,
      headlessModel: 'Efficient'
    })
    expect(Object.isFrozen(DEFAULT_SCHEDULER_CONFIG)).toBe(true)
    expect(Object.isFrozen(AGENT_EVENT_MAP)).toBe(true)
  })

  it('createFleetScheduler 校验必填参数', () => {
    expect(() => createFleetScheduler({})).toThrow()
    expect(() => createFleetScheduler({ store: createFakeStore(), runner: null })).toThrow()
  })

  it('config 可覆盖默认上限', async () => {
    const { store, runner, scheduler } = makeEnv({ config: { projectLimit: 2, globalLimit: 2 } })
    await seedTasks(store, 4)
    await scheduler.tick()
    expect((await store.countActive()).active).toBe(2)
    expect(runner.calls).toHaveLength(2)
    expect(await store.listTasks({ status: 'queued' })).toHaveLength(2)
  })
})

describe('派发与并发上限 (F-104)', () => {
  it('双项目 10 任务：每项目最多 3 个在跑', async () => {
    const { store, runner, scheduler } = makeEnv()
    await seedTasks(store, 5, { projectId: 'p1' })
    await seedTasks(store, 5, { projectId: 'p2' })

    await scheduler.tick()

    const running = await store.listTasks({ status: 'running' })
    expect(running).toHaveLength(6)
    expect(running.filter((t) => t.projectId === 'p1')).toHaveLength(3)
    expect(running.filter((t) => t.projectId === 'p2')).toHaveLength(3)
    expect(runner.calls).toHaveLength(6)
    expect(await store.listTasks({ status: 'queued' })).toHaveLength(4)

    // 再 tick 不超发
    await scheduler.tick()
    expect(await store.listTasks({ status: 'running' })).toHaveLength(6)
    expect(runner.calls).toHaveLength(6)
  })

  it('全局最多 8 个在跑：4 项目 × 3 任务 = 12', async () => {
    const { store, runner, scheduler } = makeEnv()
    for (const p of ['pa', 'pb', 'pc', 'pd']) await seedTasks(store, 3, { projectId: p })

    await scheduler.tick()

    const running = await store.listTasks({ status: 'running' })
    expect(running).toHaveLength(8)
    expect((await store.countActive()).active).toBe(8)
    const byProject = {}
    for (const t of running) byProject[t.projectId] = (byProject[t.projectId] ?? 0) + 1
    expect(byProject).toEqual({ pa: 3, pb: 3, pc: 2 })
    expect(running.filter((t) => t.projectId === 'pd')).toHaveLength(0)
    expect(await store.listTasks({ status: 'queued' })).toHaveLength(4)

    await scheduler.tick()
    expect(await store.listTasks({ status: 'running' })).toHaveLength(8)
    expect(runner.calls).toHaveLength(8)
  })

  it('释放名额后补位派发', async () => {
    const { store, runner, scheduler } = makeEnv()
    const ids = await seedTasks(store, 5)
    await scheduler.tick()
    expect(await store.listTasks({ status: 'running' })).toHaveLength(3)

    // 第一个任务走完评审交付
    await store.transitionTask(ids[0], 'wait_review', { reason: 'agent_done' })
    await store.transitionTask(ids[0], 'done', { reason: 'approved', actor: 'user' })

    await scheduler.tick()

    const running = await store.listTasks({ status: 'running' })
    expect(running).toHaveLength(3)
    expect(running.map((t) => t.id)).toContain(ids[3])
    expect(runner.calls).toHaveLength(4)
    expect((await store.getTask(ids[0])).status).toBe('done')
  })

  it('countActive 含排队任务时（契约字面口径）长队列不被饿死', async () => {
    let currentMs = BASE_MS
    const store = createFakeStore({ now: () => currentMs })
    const runner = createFakeRunner()
    // 模拟 sqlite 版：countActive 按契约字面把 queued 也计入"占用"
    const literalStore = {
      ...store,
      async countActive(projectId) {
        const statuses = ['queued', 'running', 'wait_review']
        const rows =
          projectId != null
            ? await store.listTasks({ projectId, status: statuses })
            : await store.listTasks({ status: statuses })
        return { active: rows.length }
      }
    }
    const scheduler = createFleetScheduler({ store: literalStore, runner, clock: () => currentMs })
    await seedTasks(store, 5, { projectId: 'p1' })
    await seedTasks(store, 5, { projectId: 'p2' })

    await scheduler.tick()

    // 10 个 queued 顶着 globalLimit=8：若无兜底，预检会直接断流（0 个在跑）
    expect(await store.listTasks({ status: 'running' })).toHaveLength(6)
    expect(await store.listTasks({ status: 'queued' })).toHaveLength(4)
    expect(runner.calls).toHaveLength(6)
    await scheduler.tick()
    expect(await store.listTasks({ status: 'running' })).toHaveLength(6)
    expect(runner.calls).toHaveLength(6)
  })

  it('派发路径给 launched 事件盖 run 归属（F-601 事件可按 run 查询）', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    // sqlite store 在 claimNextQueued 里自动开 runs 行；fake 用同签名的 listRuns 铺一行未收口。
    store.listRuns = async () => [{ runId: 'run-open', finishedAt: null }]
    await scheduler.tick()
    const launched = (await store.listEvents(id)).find((e) => e.kind === 'launched')
    expect(launched.runId).toBe('run-open')

    // store 没有 listRuns（内存兜底/旧替身）：照常派发，事件归属保持 NULL（读不到就不虚造）
    const env2 = makeEnv()
    const [id2] = await seedTasks(env2.store, 1, { projectId: 'p9' })
    await env2.scheduler.tick()
    const launched2 = (await env2.store.listEvents(id2)).find((e) => e.kind === 'launched')
    expect(launched2.runId).toBeNull()
  })
})

/**
 * WP3.2（真机 T-37 的修法）：收尾指令在**派发时刻**注入，agent.prompt.before 钩子降级为兜底。
 * 四条验收：① runner 收到的派发文本带标记且原始提示词完整作前缀；② 库里的 tasks.prompt 不动
 * （看板 / fleet.why / 审计继续显示用户原文）；③ 重跑派发不长出第二份标记；
 * ④ 逼近 32KB 上限时原样发送 + 留 prompt.wrap_up_skipped 审计，绝不静默截断。
 */
describe('WP3.2 派发注入收尾指令（dispatch 发送时刻）', () => {
  const markerCount = (text) => text.split(FLEET_WRAP_UP_MARKER).length - 1
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)

  it('派发文本带收尾指令且原文完整作前缀；库里的 tasks.prompt 保持原文', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { prompt: '把登录页重构掉' })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.taskId).toBe(id)
    expect(launch.prompt).toContain(FLEET_WRAP_UP_MARKER)
    expect(launch.prompt.startsWith('把登录页重构掉')).toBe(true)
    expect(launch.prompt).toBe(`把登录页重构掉${FLEET_WRAP_UP_DIRECTIVE}`)
    // 硬要求：注入只活在交给 runner 的那份浅拷贝里，行本身（= 库）仍是用户原文。
    expect((await store.getTask(id)).prompt).toBe('把登录页重构掉')
    expect(await store.listTasks({})).toHaveLength(1)
    for (const row of await store.listTasks({}))
      expect(row.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    // 审计留痕（不落原文，只记长度）：rawLength 是原文，sentLength 才是实际发出的文本；
    // promptLength 保留原文长度以兼容既有读取方。
    const wrapAudit = await auditOf(store, 'prompt.wrap_up')
    expect(wrapAudit).toHaveLength(1)
    expect(wrapAudit[0].detail).toEqual({
      taskId: id,
      promptLength: 7,
      rawLength: 7,
      sentLength: 7 + FLEET_WRAP_UP_DIRECTIVE.length,
      via: 'dispatch'
    })
    expect(wrapAudit[0].detail.sentLength).toBe(
      wrapAudit[0].detail.rawLength + FLEET_WRAP_UP_DIRECTIVE.length
    )
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
  })

  it('幂等：重跑派发两次不产生两份标记；prompt 已带标记的行也只有一份', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { prompt: '第一轮提示词' })
    await scheduler.tick()
    // 同一任务再派发一轮（回收名额 → 重新入队），拼的是库里的原文，不会叠加上一轮的尾巴
    await store.transitionTask(id, 'wait_review', { reason: 'agent_done' })
    await store.transitionTask(id, 'queued', { reason: 'approve', actor: 'user' })
    await scheduler.tick()

    const launches = runner.calls.filter((c) => c.op === 'launch')
    expect(launches).toHaveLength(2)
    for (const c of launches) expect(markerCount(c.prompt)).toBe(1)
    expect((await store.getTask(id)).prompt).toBe('第一轮提示词')

    // 上游已经拼过（runner/钩子那条通道拼过一遍）的行：调度器不再拼第二份
    const [preId] = await seedTasks(store, 1, {
      projectId: 'p2',
      prompt: `预拼提示词${FLEET_WRAP_UP_DIRECTIVE}`
    })
    await scheduler.tick()
    const pre = runner.calls.find((c) => c.op === 'launch' && c.taskId === preId)
    expect(markerCount(pre.prompt)).toBe(1)
    expect(pre.prompt).toBe(`预拼提示词${FLEET_WRAP_UP_DIRECTIVE}`)
    // 'already' 不记注入审计（否则审计看着像注入了两次）；行本身仍是拼好的那一份
    const wrapTaskIds = (await auditOf(store, 'prompt.wrap_up')).map((a) => a.detail.taskId)
    expect(wrapTaskIds).toEqual([id, id]) // 两轮派发各一条注入审计
    expect(wrapTaskIds).not.toContain(preId)
    expect(
      (await auditOf(store, 'prompt.wrap_up_skipped')).some((a) => a.detail.taskId === preId)
    ).toBe(false)
    expect((await store.getTask(preId)).prompt).toBe(`预拼提示词${FLEET_WRAP_UP_DIRECTIVE}`)
  })

  it('尺寸护栏：prompt 逼近 32KB → 原样发送（不截断）并留 prompt.wrap_up_skipped {reason:"size"}', async () => {
    const { store, runner, scheduler } = makeEnv()
    const huge = '长'.repeat(WRAP_UP_PROMPT_MAX_LENGTH - FLEET_WRAP_UP_DIRECTIVE.length + 1)
    const [id] = await seedTasks(store, 1, { prompt: huge })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.prompt).toBe(huge)
    expect(launch.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    expect((await store.getTask(id)).prompt).toBe(huge)
    const skipped = await auditOf(store, 'prompt.wrap_up_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].detail).toEqual({
      taskId: id,
      promptLength: huge.length,
      rawLength: huge.length,
      sentLength: huge.length,
      reason: 'size'
    })
    expect(skipped[0].detail.sentLength).toBe(skipped[0].detail.rawLength)
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(0)
  })

  it('空提示词不注入：不写 prompt.wrap_up，也不写 prompt.wrap_up_skipped', async () => {
    const { store, runner, scheduler } = makeEnv()
    await seedTasks(store, 1, { prompt: '' })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.prompt).toBe('')
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(0)
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
  })

  it('首轮 only：续跑通道（resume 的 text / answer）不追加收尾指令', async () => {
    const store = createFakeStore()
    const runner = createFakeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const [id] = await seedTasks(store, 1, { prompt: '首轮提示词' })
    await scheduler.tick()
    // launched 补上 sessionId（F-206 续跑判据）后走 resume 分支
    await store.appendEvent(id, 'launched', {
      runId: 'run-1',
      paneKey: `pane-${id}`,
      sessionId: 'sess-1'
    })
    await store.transitionTask(id, 'paused', { reason: 'paused_by_user', actor: 'user' })
    await store.transitionTask(id, 'queued', { reason: 'answered', actor: 'user' })
    await scheduler.tick()

    const resumes = runner.calls.filter((c) => c.op === 'resume')
    expect(resumes).toHaveLength(1)
    expect(resumes[0].prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    expect(resumes[0].prompt).toBe('首轮提示词')
    expect((await store.getTask(id)).prompt).toBe('首轮提示词')
    // 注入审计只在首轮 launch 记一次；resume 这一轮既不注入也不补记
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(1)
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
  })
})

/**
 * D15（T-54 真机）：无头命令（buildHeadlessCommand 的整行）超过宿主 terminal.create 的 4096 字符
 * 上限，收尾指令（+161）是压垮它的最后一根稻草。调度器必须在派发前规划并留审计：
 * 原样（4096）/ 去收尾指令（4097）/ 截断（超长）。
 */
describe('D15 无头命令长度护栏（prompt.wrap_up 审计）', () => {
  const HEADLESS = { agentKind: 'qoder-cli' }
  // 命令 = CLI 前缀 + 引号(2) + prompt（'a' 无转义，overhead 恒定）。
  const OVERHEAD = buildHeadlessCommand({ ...HEADLESS, prompt: 'x' }).length - 1
  const rawAtTotal = (total) => 'a'.repeat(total - OVERHEAD - FLEET_WRAP_UP_DIRECTIVE.length)
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)

  it('刚好 4096：照常注入收尾指令，审计 prompt.wrap_up 带 commandLength 4096', async () => {
    // D22c 之后 D15 阶梯只在「文件通道写不进去」的兜底路径生效；用失败 fs 命中该分支。
    const { store, runner, scheduler } = makeEnv({ fs: createMemoryFs({ failWrite: true }) })
    const raw = rawAtTotal(HOST_TERMINAL_COMMAND_MAX)
    const [id] = await seedTasks(store, 1, {
      projectId: 'ph1',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.prompt).toBe(`${raw}${FLEET_WRAP_UP_DIRECTIVE}`)
    const wrap = await auditOf(store, 'prompt.wrap_up')
    expect(wrap).toHaveLength(1)
    expect(wrap[0].detail).toEqual({
      taskId: id,
      promptLength: raw.length,
      rawLength: raw.length,
      sentLength: raw.length + FLEET_WRAP_UP_DIRECTIVE.length,
      commandLength: HOST_TERMINAL_COMMAND_MAX,
      via: 'dispatch'
    })
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
  })

  it('4097：先去掉收尾指令，审计 reason=command_limit，交给 runner 的文本不带标记', async () => {
    const { store, runner, scheduler } = makeEnv({ fs: createMemoryFs({ failWrite: true }) })
    const raw = rawAtTotal(HOST_TERMINAL_COMMAND_MAX + 1)
    const [id] = await seedTasks(store, 1, {
      projectId: 'ph2',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.prompt).toBe(raw)
    expect(launch.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    const skipped = await auditOf(store, 'prompt.wrap_up_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].detail).toEqual({
      taskId: id,
      promptLength: raw.length,
      rawLength: raw.length,
      sentLength: raw.length,
      commandLength: HOST_TERMINAL_COMMAND_MAX + 1 - FLEET_WRAP_UP_DIRECTIVE.length,
      reason: 'command_limit'
    })
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(0)
  })

  it('超长 prompt：去掉指令仍超限 → 截断，审计 reason=command_truncated 记裁剪字符数', async () => {
    const { store, runner, scheduler } = makeEnv({ fs: createMemoryFs({ failWrite: true }) })
    const raw = 'b'.repeat(6000)
    const [id] = await seedTasks(store, 1, {
      projectId: 'ph3',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(raw.startsWith(launch.prompt)).toBe(true)
    expect(launch.prompt.length).toBeLessThan(raw.length)
    expect(launch.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    const skipped = await auditOf(store, 'prompt.wrap_up_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].detail).toMatchObject({
      taskId: id,
      promptLength: raw.length,
      rawLength: raw.length,
      sentLength: launch.prompt.length,
      reason: 'command_truncated',
      truncatedChars: raw.length - launch.prompt.length
    })
    expect(skipped[0].detail.commandLength).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    expect(skipped[0].detail.truncatedChars).toBeGreaterThan(0)
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(0)
  })
})

/**
 * D22c：提示词改走文件通道（真机 T-75：PowerShell 5.1 重拼命令行吃掉内嵌双引号，引用不是无损载体）。
 * 调度器负责把最终提示词整份写入临时目录的任务文件，命令行只承载指针 + --attachment。
 * 只有文件写入失败（目录不可写/磁盘故障）才退回内联引用 + D15 阶梯，并留 prompt.file_fallback。
 */
describe('D22c 提示词文件通道（调度器侧）', () => {
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)

  it('正常路径：最终提示词整份写入 <tmp>/fleet-dispatch/<taskId>.prompt.txt，正文不进命令；审计只记路径与长度', async () => {
    const fs = createMemoryFs()
    const { store, runner, scheduler } = makeEnv({ fs })
    const raw = '修 "重跑" 与 "再试"\n选项 --hard 与 --force-with-lease\r\n反斜杠 C:\\wt\\a'
    const [id] = await seedTasks(store, 1, {
      projectId: 'pf1',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    const expected = `${raw}${FLEET_WRAP_UP_DIRECTIVE}`
    // 交给 runner 的仍是最终全文（含收尾指令），但命令由 promptFile 决定拼指针
    expect(launch.prompt).toBe(expected)
    const promptFile = fleetDispatchPromptPath(id)
    expect(launch.promptFile).toBe(promptFile)
    expect(promptFile).toMatch(/\/fleet-dispatch\/.+\.prompt\.txt$/)
    expect(promptFile).not.toContain('\\')
    expect(promptFile.startsWith('C:/') || promptFile.startsWith('/')).toBe(true)
    // 文件内容与最终提示词逐字一致（引号/反斜杠/换行都原样）
    expect(fs.files.get(promptFile)).toBe(expected)

    const fileAudit = await auditOf(store, PROMPT_FILE_AUDIT_KIND)
    expect(fileAudit).toHaveLength(1)
    expect(fileAudit[0].detail).toEqual({
      taskId: id,
      promptFile,
      promptLength: expected.length,
      commandLength: expect.any(Number),
      // D33：派发审计带上真正拼进命令行的模型值，真机一眼对账
      model: 'Efficient'
    })
    expect(fileAudit[0].detail.commandLength).toBeGreaterThan(0)
    // 审计绝不落正文
    expect(JSON.stringify(fileAudit[0].detail)).not.toContain('重跑')
    // 正常路径不产生兜底审计；收尾指令注入审计照旧
    expect(await auditOf(store, PROMPT_FILE_FALLBACK_AUDIT_KIND)).toHaveLength(0)
    const wrap = await auditOf(store, 'prompt.wrap_up')
    expect(wrap).toHaveLength(1)
    expect(wrap[0].detail).toMatchObject({
      taskId: id,
      rawLength: raw.length,
      sentLength: expected.length,
      via: 'dispatch'
    })
  })

  it('无头模型档位透传：默认 Efficient 到 runner，config.headlessModel 覆盖后命令串跟随', async () => {
    const first = makeEnv({ fs: createMemoryFs() })
    await seedTasks(first.store, 1, { projectId: 'pm1', agentKind: 'qoder-cli', prompt: '跑一下' })
    await first.scheduler.tick()
    expect(first.runner.launchModels).toEqual(['Efficient'])
    const launch = first.runner.calls.find((c) => c.op === 'launch')
    // 与 runner 同一组装函数：模型值确实落在 -- 终止符之前
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: launch.prompt,
      promptFile: launch.promptFile,
      model: first.runner.launchModels[0]
    })
    expect(command).toContain('-m Efficient')
    expect(command.indexOf('-m Efficient')).toBeLessThan(command.indexOf(' -- '))

    const second = makeEnv({ config: { headlessModel: 'DeepSeek-Flash' }, fs: createMemoryFs() })
    await seedTasks(second.store, 1, { projectId: 'pm2', agentKind: 'qoder-cli', prompt: '跑一下' })
    await second.scheduler.tick()
    expect(second.runner.launchModels).toEqual(['DeepSeek-Flash'])
  })

  it('超长提示词：正常路径整份落文件、一字不截（D23 尾部截断不再触发），命令长度与提示词解耦', async () => {
    const fs = createMemoryFs()
    const { store, runner, scheduler } = makeEnv({ fs })
    const raw = 'b'.repeat(6000)
    const [id] = await seedTasks(store, 1, {
      projectId: 'pf2',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    const expected = `${raw}${FLEET_WRAP_UP_DIRECTIVE}`
    expect(launch.prompt).toBe(expected) // 尾部完整保留
    expect(fs.files.get(launch.promptFile)).toBe(expected)
    expect(launch.promptFile.length).toBeLessThan(200) // 命令行只多一个短路径
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
    const fileAudit = await auditOf(store, PROMPT_FILE_AUDIT_KIND)
    expect(fileAudit).toHaveLength(1)
    expect(fileAudit[0].detail.commandLength).toBeLessThan(HOST_TERMINAL_COMMAND_MAX)
  })

  it('写入抛错 → 退回内联引用 + D15 阶梯，记 prompt.file_fallback；不产生 prompt.dispatch_file', async () => {
    const fs = createMemoryFs({ failWrite: true })
    const { store, runner, scheduler } = makeEnv({ fs })
    const raw = '提示 "引号" 与 --hard 原样'
    const [id] = await seedTasks(store, 1, {
      projectId: 'pf3',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.promptFile).toBeNull() // 兜底不传文件，正文回命令行
    expect(launch.prompt).toBe(`${raw}${FLEET_WRAP_UP_DIRECTIVE}`)
    const fallback = await auditOf(store, PROMPT_FILE_FALLBACK_AUDIT_KIND)
    expect(fallback).toHaveLength(1)
    expect(fallback[0].detail).toEqual({
      taskId: id,
      promptFile: fleetDispatchPromptPath(id),
      promptLength: raw.length,
      reason: 'write_failed'
    })
    expect(await auditOf(store, PROMPT_FILE_AUDIT_KIND)).toHaveLength(0)
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(1)
  })

  it('终态收口删除提示词文件（接在 D21 关终端旁）：dispatch_failed 后文件被清掉', async () => {
    const fs = createMemoryFs()
    const { store, runner, scheduler } = makeEnv({ fs })
    const [id] = await seedTasks(store, 1, { projectId: 'pf4', agentKind: 'qoder-cli' })
    await scheduler.tick() // 正常派发：提示词文件已写入
    const promptFile = fleetDispatchPromptPath(id)
    expect(fs.files.has(promptFile)).toBe(true)

    const launchedPane = (await store.listEvents(id)).find((e) => e.kind === 'launched')?.payload
      ?.paneKey
    runner.setDispatchFailures([
      {
        taskId: id,
        paneKey: launchedPane,
        reason: 'cli_error',
        matched: 'unknown option',
        excerpt: 'x'
      }
    ])
    await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('failed')
    expect(fs.calls.unlink).toContain(promptFile)
    expect(fs.files.has(promptFile)).toBe(false)
  })

  it('删除抛错不中断收口：任务仍 failed、派发失败审计照常落库', async () => {
    const fs = createMemoryFs({ failUnlink: true })
    const { store, runner, scheduler } = makeEnv({ fs })
    const [id] = await seedTasks(store, 1, { projectId: 'pf5', agentKind: 'qoder-cli' })
    await scheduler.tick()
    const launchedPane = (await store.listEvents(id)).find((e) => e.kind === 'launched')?.payload
      ?.paneKey
    runner.setDispatchFailures([
      {
        taskId: id,
        paneKey: launchedPane,
        reason: 'cli_error',
        matched: 'unknown option',
        excerpt: 'x'
      }
    ])

    await scheduler.tick()

    expect(fs.calls.unlink).toContain(fleetDispatchPromptPath(id))
    expect((await store.getTask(id)).status).toBe('failed')
    expect(await auditOf(store, DISPATCH_FAILURE_AUDIT_KIND)).toHaveLength(1)
  })

  it('非终态轮次（new_round）不删本轮提示词文件', async () => {
    const fs = createMemoryFs()
    const { store, scheduler } = makeEnv({ fs })
    const [id] = await seedTasks(store, 1, { projectId: 'pf6', agentKind: 'qoder-cli' })

    await scheduler.tick()

    expect(fs.files.has(fleetDispatchPromptPath(id))).toBe(true)
    expect(fs.calls.unlink).toHaveLength(0)
  })

  it('agent 报错收口（handleAgentEvent failed）同样删除提示词文件', async () => {
    const fs = createMemoryFs()
    const { store, scheduler } = makeEnv({ fs })
    const [id] = await seedTasks(store, 1, { projectId: 'pf7', agentKind: 'qoder-cli' })
    await scheduler.tick()
    const promptFile = fleetDispatchPromptPath(id)
    expect(fs.files.has(promptFile)).toBe(true)

    expect(await scheduler.handleAgentEvent({ taskId: id, state: 'error' })).toBe(true)

    expect((await store.getTask(id)).status).toBe('failed')
    expect(fs.files.has(promptFile)).toBe(false)
  })
})

/**
 * D31：尺寸护栏（`applyFleetWrapUp` 的 32KiB）的理由是「正文逼近宿主提示词上限、整次启动被拒」。
 * D22c 之后无头派发把正文写进任务文件、命令行只剩指针 + --attachment，前提不再成立：
 * 超长简报在文件通道下必须照样带收尾指令（否则 agent 不提交，F-401/F-402 断链），
 * 而内联兜底路径（写文件失败）继续受 32KiB 与 4096 约束——老行为一字不动地保住。
 */
describe('D31 超长简报在文件通道下仍带收尾指令', () => {
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)
  const overCap = '简报正文'.repeat(11_000) // 44_000 字符，远超 WRAP_UP_PROMPT_MAX_LENGTH

  it('4 万字级提示词 + 文件通道：文件里含收尾指令全文，命令行仍是短指针，且不产生 wrap_up_skipped', async () => {
    expect(overCap.length).toBeGreaterThan(WRAP_UP_PROMPT_MAX_LENGTH)
    const fs = createMemoryFs()
    const { store, runner, scheduler } = makeEnv({ fs })
    const [id] = await seedTasks(store, 1, {
      projectId: 'pd31',
      agentKind: 'qoder-cli',
      prompt: overCap
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    const promptFile = fleetDispatchPromptPath(id)
    expect(launch.promptFile).toBe(promptFile)
    // 写进文件的文本 = 原文 + 收尾指令全文，一字不截
    const fileText = fs.files.get(promptFile)
    expect(fileText).toBe(`${overCap}${FLEET_WRAP_UP_DIRECTIVE}`)
    expect(fileText.endsWith(FLEET_WRAP_UP_DIRECTIVE)).toBe(true)
    // 命令行仍是短指针：长度与正文解耦，正文一个字都不进 argv
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: launch.prompt,
      promptFile
    })
    expect(command).toContain(dispatchPointerText(promptFile))
    expect(command.length).toBeLessThan(HOST_TERMINAL_COMMAND_MAX)
    expect(command).not.toContain('简报正文')
    // 审计口径：注入记一条，skipped 一条都不产生（「走文件通道所以不需要跳过」）
    const wrap = await auditOf(store, 'prompt.wrap_up')
    expect(wrap).toHaveLength(1)
    expect(wrap[0].detail).toMatchObject({
      taskId: id,
      rawLength: overCap.length,
      sentLength: overCap.length + FLEET_WRAP_UP_DIRECTIVE.length,
      via: 'dispatch'
    })
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
    // 幂等 + 不回写：库里仍是用户原文
    expect((await store.getTask(id)).prompt).toBe(overCap)
  })

  it('同样长度 + 内联兜底（写文件失败）：仍跳过追加并记 prompt.wrap_up_skipped {reason:"size"}', async () => {
    const fs = createMemoryFs({ failWrite: true })
    const { store, runner, scheduler } = makeEnv({ fs })
    const [id] = await seedTasks(store, 1, {
      projectId: 'pd31b',
      agentKind: 'qoder-cli',
      prompt: overCap
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.promptFile).toBeNull() // 兜底不传文件，正文回命令行
    expect(launch.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    const skipped = await auditOf(store, 'prompt.wrap_up_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].detail).toMatchObject({
      taskId: id,
      promptLength: overCap.length,
      rawLength: overCap.length,
      reason: 'size'
    })
    // D15 阶梯在兜底路径照常裁剪，裁剪量如实记出（「超限没拼」不再被 command_truncated 盖掉）
    expect(skipped[0].detail.sentLength).toBeLessThan(overCap.length)
    expect(skipped[0].detail.truncatedChars).toBeGreaterThan(0)
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(0)
    expect(await auditOf(store, PROMPT_FILE_FALLBACK_AUDIT_KIND)).toHaveLength(1)
    expect((await store.getTask(id)).prompt).toBe(overCap)
  })

  it('已带收尾标记的超长提示词：文件里只有一份标记，不重复追加、也不记注入审计', async () => {
    const fs = createMemoryFs()
    const { store, runner, scheduler } = makeEnv({ fs })
    const raw = 'z'.repeat(WRAP_UP_PROMPT_MAX_LENGTH) + FLEET_WRAP_UP_DIRECTIVE
    const [id] = await seedTasks(store, 1, {
      projectId: 'pd31c',
      agentKind: 'qoder-cli',
      prompt: raw
    })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.prompt).toBe(raw)
    const fileText = fs.files.get(fleetDispatchPromptPath(id))
    expect(fileText).toBe(raw)
    expect(fileText.split(FLEET_WRAP_UP_MARKER).length - 1).toBe(1)
    expect(await auditOf(store, 'prompt.wrap_up')).toHaveLength(0)
    expect(await auditOf(store, 'prompt.wrap_up_skipped')).toHaveLength(0)
  })

  it('TUI 底座的 32KiB 护栏不受影响（正文仍走 workspace.create 的 prompt 通道）', async () => {
    const { store, runner, scheduler } = makeEnv()
    await seedTasks(store, 1, { projectId: 'pd31d', agentKind: 'claude-code', prompt: overCap })

    await scheduler.tick()

    const launch = runner.calls.find((c) => c.op === 'launch')
    expect(launch.prompt).toBe(overCap)
    const skipped = await auditOf(store, 'prompt.wrap_up_skipped')
    expect(skipped).toHaveLength(1)
    expect(skipped[0].detail).toMatchObject({ reason: 'size' })
  })
})

/**
 * D33：模型档位经 FLEET_CONSOLE_HEADLESS_MODEL 从进程环境流进 `-m <值>` 裸 token，而这条命令行
 * 是整串交给宿主 shell 执行、且带 bypass_permissions。派发审计因此要记「真正拼进命令行那个值」。
 */
describe('D33 派发审计记实际下发的模型值', () => {
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)

  it('launch 与 prompt.dispatch_file 都记 model，值随 config.headlessModel', async () => {
    const fs = createMemoryFs()
    const { store, scheduler } = makeEnv({ config: { headlessModel: 'DeepSeek-Flash' }, fs })
    await seedTasks(store, 1, { projectId: 'pd33', agentKind: 'qoder-cli', prompt: '跑一下' })

    await scheduler.tick()

    const launch = (await auditOf(store, 'launch'))[0]
    expect(launch.detail.model).toBe('DeepSeek-Flash')
    const file = (await auditOf(store, PROMPT_FILE_AUDIT_KIND))[0]
    expect(file.detail.model).toBe('DeepSeek-Flash')
    expect(launch.detail.maxTurns).toBeDefined() // D17 字段未被挤掉
  })

  it('脏模型值（含分号/管道）不进命令行：runner 收到的与审计记的都是回落值 Efficient', async () => {
    const fs = createMemoryFs()
    const dirty = 'Efficient | Invoke-Expression (Get-Content x)'
    const { store, runner, scheduler } = makeEnv({ config: { headlessModel: dirty }, fs })
    const [id] = await seedTasks(store, 1, {
      projectId: 'pd33b',
      agentKind: 'qoder-cli',
      prompt: '跑一下'
    })

    await scheduler.tick()

    expect(runner.launchModels).toEqual(['Efficient'])
    const launch = runner.calls.find((c) => c.op === 'launch')
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: launch.prompt,
      promptFile: launch.promptFile,
      model: runner.launchModels[0]
    })
    expect(command).toContain(`-m Efficient`)
    expect(command).not.toContain('Invoke-Expression')
    expect(command).not.toContain('|')
    const fileAudit = (await auditOf(store, PROMPT_FILE_AUDIT_KIND))[0]
    expect(fileAudit.detail.model).toBe('Efficient')
    expect((await auditOf(store, 'launch'))[0].detail.model).toBe('Efficient')
    expect((await store.getTask(id)).status).toBe('running')
  })

  it('TUI 底座的 launch 审计不记 model（无头才有 -m 旗标）', async () => {
    const { store, scheduler } = makeEnv({ config: { headlessModel: 'DeepSeek-Flash' } })
    await seedTasks(store, 1, { projectId: 'pd33c', agentKind: 'qoder', prompt: '跑一下' })

    await scheduler.tick()

    const launch = (await auditOf(store, 'launch'))[0]
    expect(launch.detail).not.toHaveProperty('model')
  })
})

describe('D17 无头派发补默认回合上限（launch 审计）', () => {
  const launchAudit = async (store) => (await store.listAudit()).find((a) => a.kind === 'launch')

  it('未给 maxTurns：审计读到默认上限与来源 default', async () => {
    const { store, scheduler } = makeEnv()
    await seedTasks(store, 1, { projectId: 'p17a', agentKind: 'qoder-cli', prompt: 'p' })

    await scheduler.tick()

    const audit = await launchAudit(store)
    expect(audit?.detail).toMatchObject({
      maxTurns: DEFAULT_HEADLESS_MAX_TURNS,
      maxTurnsSource: 'default'
    })
  })

  it('显式正数：审计读到原值与来源 explicit（原样透传）', async () => {
    const { store, scheduler } = makeEnv()
    await seedTasks(store, 1, {
      projectId: 'p17b',
      agentKind: 'qoder-cli',
      prompt: 'p',
      maxTurns: 42
    })

    await scheduler.tick()

    const audit = await launchAudit(store)
    expect(audit?.detail).toMatchObject({ maxTurns: 42, maxTurnsSource: 'explicit' })
  })

  it('显式 0：沿用既有判据不下发，审计如实记 maxTurns=null / explicit', async () => {
    const { store, scheduler } = makeEnv()
    await seedTasks(store, 1, {
      projectId: 'p17c',
      agentKind: 'qoder-cli',
      prompt: 'p',
      maxTurns: 0
    })

    await scheduler.tick()

    const audit = await launchAudit(store)
    expect(audit?.detail).toMatchObject({ maxTurns: null, maxTurnsSource: 'explicit' })
  })

  it('TUI 底座不记 maxTurns 字段（回合计数归 hooks，不在无头命令里）', async () => {
    const { store, scheduler } = makeEnv()
    await seedTasks(store, 1, { projectId: 'p17d', agentKind: 'qoder', prompt: 'p' })

    await scheduler.tick()

    const audit = await launchAudit(store)
    expect(audit?.detail).not.toHaveProperty('maxTurns')
    expect(audit?.detail).not.toHaveProperty('maxTurnsSource')
  })
})

describe('超时护栏与自动续跑 (F-301)', () => {
  it('超时自动续跑一次（paused→queued→重新 launch），第二次超时落 failed 不再续', async () => {
    const { store, runner, scheduler, advance } = makeEnv({ config: { timeoutSec: 60 } })
    const [id] = await seedTasks(store, 1)

    await scheduler.tick()
    const startedAtBefore = (await store.getTask(id)).startedAt
    expect(startedAtBefore).not.toBeNull()

    // 第一次超时：resumedCount 0→1，paused→queued 自动续跑，重新 claim + launch
    advance(61_000)
    const summary = await scheduler.tick()

    const resumed = await store.getTask(id)
    expect(resumed.status).toBe('running')
    expect(resumed.resumedCount).toBe(1)
    expect(resumed.startedAt).not.toBe(startedAtBefore)
    const events = await store.listEvents(id)
    expect(events.filter((e) => e.kind === 'timeout')).toHaveLength(1)
    const tos = events.filter((e) => e.kind === 'transition').map((e) => e.payload.to)
    // approve(queued) → claim(running) → 超时收口(paused→queued) → 重新 claim(running)
    expect(tos).toEqual(['queued', 'running', 'paused', 'queued', 'running'])
    expect(summary).toMatchObject({ timeoutResumed: 1 })
    // G8 §8.2：续跑轮之前必须 cancel 旧进程
    expect(runner.calls.map((c) => c.op)).toEqual(['launch', 'cancel', 'launch'])
    expect(
      (await store.listAudit()).some((a) => a.kind === 'timeout_resume' && a.detail?.taskId === id)
    ).toBe(true)
    // 自动续跑落一条独立事件行（看板 EVENT_KIND_LABELS.auto_resumed = 「自动续跑」才有数据可渲染）。
    const autoResumedRows = (await store.listEvents(id)).filter((e) => e.kind === 'auto_resumed')
    expect(autoResumedRows).toHaveLength(1)
    expect(autoResumedRows[0].payload).toMatchObject({ resumedCount: 1, timeoutSec: 60 })

    // 第二次超时：不再续，直接 failed
    advance(61_000)
    const summary2 = await scheduler.tick()

    const final = await store.getTask(id)
    expect(final.status).toBe('failed')
    expect(final.resumedCount).toBe(1)
    expect(final.finishedAt).not.toBeNull()
    const events2 = await store.listEvents(id)
    expect(events2.filter((e) => e.kind === 'timeout_final')).toHaveLength(1)
    expect(events2.filter((e) => e.kind === 'timeout')).toHaveLength(1)
    const tos2 = events2.filter((e) => e.kind === 'transition').map((e) => e.payload.to)
    expect(tos2).toEqual(['queued', 'running', 'paused', 'queued', 'running', 'failed'])
    expect(runner.calls.map((c) => c.op)).toEqual(['launch', 'cancel', 'launch', 'cancel'])
    const audits = await store.listAudit()
    expect(audits.filter((a) => a.kind === 'timeout_resume')).toHaveLength(1)
    expect(audits.some((a) => a.kind === 'timeout_final' && a.detail?.taskId === id)).toBe(true)
    expect(summary2).toMatchObject({ timeoutFailed: 1 })
  })

  it('autoResumeMax=0 时首次超时即 failed，不续跑', async () => {
    const { store, runner, scheduler, advance } = makeEnv({
      config: { timeoutSec: 60, autoResumeMax: 0 }
    })
    const [id] = await seedTasks(store, 1)

    await scheduler.tick()
    advance(61_000)
    await scheduler.tick()

    const t = await store.getTask(id)
    expect(t.status).toBe('failed')
    expect(t.resumedCount).toBe(0)
    const tos = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition')
      .map((e) => e.payload.to)
    expect(tos).toEqual(['queued', 'running', 'failed'])
    // 不续跑也要停旧进程（收口 failed 后遗留终端 = 孤儿 pane）
    expect(runner.calls.map((c) => c.op)).toEqual(['launch', 'cancel'])
  })

  it('任务级 timeoutSec 覆盖全局默认', async () => {
    const { store, runner, scheduler, advance } = makeEnv() // 全局默认 1800s
    const fast = await store.createTask({
      title: 'fast',
      prompt: 'p',
      projectId: 'p1',
      timeoutSec: 30,
      idempotencyKey: 'fast'
    })
    await store.transitionTask(fast.id, 'queued', {})
    const [slowId] = await seedTasks(store, 1, { idempotencyKey: 'slow' })

    await scheduler.tick()
    advance(31_000)
    await scheduler.tick()

    const fastRow = await store.getTask(fast.id)
    expect(fastRow.status).toBe('running')
    expect(fastRow.resumedCount).toBe(1)
    const slowRow = await store.getTask(slowId)
    expect(slowRow.status).toBe('running')
    expect(slowRow.resumedCount).toBe(0)
    // 初始 2 次派发 + fast 超时先 cancel 再续跑 1 次；slow 未到期不受影响
    expect(runner.calls.map((c) => c.op)).toEqual(['launch', 'launch', 'cancel', 'launch'])
  })
})

describe('G8 §8.2 超时续跑前先停旧进程并确认停止', () => {
  /**
   * 单一有序流水：runner 的 launch/resume/cancel/关终端与 store 的 transition 混在一条序列里。
   * 「先停再续」是顺序问题，分开记两个数组就没法证明 cancel 真的排在入队之前。
   */
  function makeStopEnv({ closeImpl, cancelImpl, config } = {}) {
    let ms = BASE_MS
    /** @type {string[]} */
    const log = []
    const store = createFakeStore({ now: () => ms })
    const transition = store.transitionTask.bind(store)
    store.transitionTask = async (taskId, to, meta = {}) => {
      log.push(`transition:${to}`)
      return transition(taskId, to, meta)
    }
    let seq = 0
    const runner = {
      async launch() {
        seq += 1
        log.push('launch')
        return { runId: 'ws-1', paneKey: `term-${seq}` }
      },
      async resume() {
        log.push('resume')
        return { runId: 'ws-1', paneKey: `term-r${seq + 1}` }
      },
      async cancel(task) {
        log.push('cancel')
        if (cancelImpl) return cancelImpl(task)
      },
      async closeTaskTerminals(task, { paneKeys }) {
        log.push(`close:${paneKeys.join('+')}`)
        if (closeImpl) return closeImpl(task, { paneKeys })
        return { closed: [...paneKeys], failed: [] }
      }
    }
    const scheduler = createFleetScheduler({ store, runner, clock: () => ms, config })
    const advance = (delta) => {
      ms += delta
    }
    return { store, runner, scheduler, log, advance }
  }

  it('自动续跑：cancel 与终端关闭都排在 queued 入队与下一轮 launch 之前', async () => {
    const { store, scheduler, log, advance } = makeStopEnv({ config: { timeoutSec: 60 } })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 首派 → launched term-1
    log.length = 0
    advance(61_000)
    const summary = await scheduler.tick() // 同 tick：超时 → 停旧进程 → 入队 → 认领重开

    expect(summary).toMatchObject({ timeoutResumed: 1, launchFailed: 0 })
    expect(log).toEqual([
      'cancel',
      'close:term-1',
      'transition:paused',
      'transition:queued',
      'launch'
    ])
    expect((await store.getTask(id)).status).toBe('running')
    expect((await store.getTask(id)).resumedCount).toBe(1)
  })

  it('终端关闭有未确认项 → 不自动续跑：failed(timeout_stop_unconfirmed)，本轮不 launch、不烧续跑预算', async () => {
    const { store, scheduler, log, advance } = makeStopEnv({
      config: { timeoutSec: 60 },
      closeImpl: (task, { paneKeys }) => ({
        closed: [],
        failed: paneKeys.map((paneKey) => ({ paneKey, reason: 'EBUSY' }))
      })
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    log.length = 0
    advance(61_000)
    const summary = await scheduler.tick()

    expect(summary).toMatchObject({ timeoutResumed: 0, timeoutFailed: 1, launched: 0 })
    expect(log).toEqual(['cancel', 'close:term-1', 'transition:failed'])
    const row = await store.getTask(id)
    expect(row.status).toBe('failed')
    expect(row.resumedCount).toBe(0) // 没续跑就不该把 autoResumeMax 额度吃掉

    const events = await store.listEvents(id)
    expect(events.some((e) => e.kind === 'timeout_stop_unconfirmed')).toBe(true)
    expect(events.some((e) => e.kind === 'timeout')).toBe(false)
    expect(events.some((e) => e.kind === 'auto_resumed')).toBe(false)
    const failed = events
      .filter((e) => e.kind === 'transition' && e.payload?.to === 'failed')
      .at(-1)
    expect(failed.payload.reason).toBe('timeout_stop_unconfirmed')
    expect(failed.payload.detail).toMatchObject({
      timeoutSec: 60,
      terminalsFailed: [{ paneKey: 'term-1', reason: 'EBUSY' }]
    })
    const audit = (await store.listAudit()).find((a) => a.kind === 'timeout_stop_unconfirmed')
    expect(audit.detail).toMatchObject({
      taskId: id,
      terminalsFailed: [{ paneKey: 'term-1', reason: 'EBUSY' }]
    })
  })

  it('closeTaskTerminals 抛错（一个都没确认关掉）同样不许自动续跑', async () => {
    const { store, scheduler, advance } = makeStopEnv({
      config: { timeoutSec: 60 },
      closeImpl: () => {
        throw new Error('terminal.close boom')
      }
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    advance(61_000)
    await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('failed')
    const failed = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition' && e.payload?.to === 'failed')
      .at(-1)
    expect(failed.payload.reason).toBe('timeout_stop_unconfirmed')
    expect(failed.payload.detail.terminalsFailed[0]).toMatchObject({ reason: 'terminal.close boom' })
  })

  it('runner.cancel 抛错 = 停不住：即便终端全关掉也不自动续跑', async () => {
    const { store, scheduler, log, advance } = makeStopEnv({
      config: { timeoutSec: 60 },
      cancelImpl: () => {
        throw new Error('agent 进程杀不掉')
      }
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    log.length = 0
    advance(61_000)
    await scheduler.tick()

    expect(log).toEqual(['cancel', 'close:term-1', 'transition:failed'])
    const failed = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition' && e.payload?.to === 'failed')
      .at(-1)
    expect(failed.payload.reason).toBe('timeout_stop_unconfirmed')
    expect(failed.payload.detail).toMatchObject({ cancelError: 'agent 进程杀不掉' })
  })

  it('runner 没实现 closeTaskTerminals：按既有缺省 close 行为放行，自动续跑不回退', async () => {
    const { store, runner, scheduler, advance } = makeEnv({ config: { timeoutSec: 60 } })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    advance(61_000)
    const summary = await scheduler.tick()

    expect(summary).toMatchObject({ timeoutResumed: 1 })
    expect((await store.getTask(id)).status).toBe('running')
    expect(runner.calls.map((c) => c.op)).toEqual(['launch', 'cancel', 'launch'])
  })

  it('timeout_final 收口同样先 cancel（关终端与删提示词文件的既有口径不变）', async () => {
    const { store, scheduler, log, advance } = makeStopEnv({
      config: { timeoutSec: 60, autoResumeMax: 0 }
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    log.length = 0
    advance(61_000)
    const summary = await scheduler.tick()

    expect(summary).toMatchObject({ timeoutResumed: 0, timeoutFailed: 1 })
    expect(log).toEqual(['cancel', 'close:term-1', 'transition:failed'])
    expect((await store.getTask(id)).status).toBe('failed')
    expect(
      (await store.listAudit()).some(
        (a) => a.kind === 'task.terminals_closed' && a.detail?.context === 'timeout_final'
      )
    ).toBe(true)
  })
})

describe('熔断：连续失败转人工 (F-306)', () => {
  it('countConsecutiveFailures：自动失败连计数；wait_review/done 与人工驳回停表；续跑/认领不停表', () => {
    const ev = (to, reason, actor = 'scheduler') => ({
      kind: 'transition',
      payload: { from: 'x', to, reason, actor }
    })
    expect(countConsecutiveFailures([])).toBe(0)
    expect(countConsecutiveFailures([ev('running', 'claim'), ev('failed', 'agent_error')])).toBe(1)
    // 超时自动续跑链路（running→paused→queued→running）不重置连败
    expect(
      countConsecutiveFailures([
        ev('failed', 'agent_error'),
        ev('running', 'claim'),
        ev('paused', 'timeout'),
        ev('queued', 'timeout_auto_resume'),
        ev('running', 'claim'),
        ev('failed', 'timeout_final')
      ])
    ).toBe(2)
    // 一轮跑成清零；人工驳回（非自动收口）也停表
    expect(
      countConsecutiveFailures([ev('failed', 'agent_error'), ev('wait_review', 'agent_done')])
    ).toBe(0)
    expect(
      countConsecutiveFailures([ev('failed', 'agent_error'), ev('failed', 'rejected', 'user')])
    ).toBe(0)
    // 非 transition 事件与脏 payload 不影响计数
    expect(
      countConsecutiveFailures([
        null,
        { kind: 'launched', payload: null },
        ev('failed', 'agent_error')
      ])
    ).toBe(1)
    expect(CIRCUIT_FAILURE_REASONS).toEqual(['timeout_final', 'agent_error', 'launch_failed'])
  })

  it('circuitNotified：当前连败窗口内有 circuit_open 即已通知；窗口重置后为 false', () => {
    const ev = (kind, to, reason) => ({ kind, payload: to ? { from: 'x', to, reason } : null })
    expect(circuitNotified([ev('launched'), ev('transition', 'failed', 'agent_error')])).toBe(false)
    expect(
      circuitNotified([
        ev('launched'),
        ev('transition', 'failed', 'agent_error'),
        ev('circuit_open'),
        ev('transition', 'failed', 'agent_error')
      ])
    ).toBe(true)
    expect(
      circuitNotified([
        ev('circuit_open'),
        ev('transition', 'wait_review', 'agent_done'),
        ev('transition', 'failed', 'agent_error')
      ])
    ).toBe(false)
    expect(circuitNotified([ev('circuit_open'), ev('transition', 'failed', 'rejected')])).toBe(
      false
    )
  })

  it('agent_error 连续 3 次：第 3 次记 circuit_open 事件 + intervention needs_you + audit；第 4 次不重复记', async () => {
    const { store, runner, scheduler } = makeEnv() // circuitFailureLimit 默认 3
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')

    for (let i = 0; i < 3; i++) {
      expect(await scheduler.handleAgentEvent({ taskId: id, state: 'error' })).toBe(true)
      await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
      await scheduler.tick() // 重新派发（fake runner 每次都成功）
    }
    // 3 连败后熔断：事件 + intervention + audit 各一条
    const events = await store.listEvents(id)
    const circuitEvents = events.filter((e) => e.kind === 'circuit_open')
    expect(circuitEvents).toHaveLength(1)
    expect(circuitEvents[0].payload).toMatchObject({
      streak: 3,
      limit: 3,
      lastReason: 'agent_error'
    })
    expect(typeof circuitEvents[0].payload.reason).toBe('string')
    const interventions = await store.listInterventions()
    expect(
      interventions.filter(
        (i) => i.taskId === id && i.kind === 'needs_you' && i.detail?.reason === 'circuit_open'
      )
    ).toHaveLength(1)
    expect((await store.listAudit()).filter((a) => a.kind === 'circuit_open')).toHaveLength(1)

    // 第 4 次失败（任务在跑）：不再重复记 needs_you
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
    expect((await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')).toHaveLength(1)
    expect(
      (await store.listInterventions()).filter((i) => i.taskId === id && i.kind === 'needs_you')
    ).toHaveLength(1)
    expect(runner.calls.filter((c) => c.taskId === id)).toHaveLength(4)
  })

  it('熔断打开后超时不再自动续跑：即便 resumedCount < autoResumeMax 也直接 timeout_final', async () => {
    const { store, runner, scheduler, advance } = makeEnv({
      config: { timeoutSec: 60, autoResumeMax: 5 }
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()

    // 先攒出 3 连败（每次失败后人工重新入队；时间线里连败窗口不被认领/续跑打断）
    for (let i = 0; i < 3; i++) {
      await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
      if (i < 2) {
        await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
        await scheduler.tick()
      }
    }
    const circuit = (await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')
    expect(circuit).toHaveLength(1)

    // 人工再入队并让任务超时：resumedCount=0 < autoResumeMax=5，但熔断打开 → 不续跑，直接 failed
    await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')
    expect((await store.getTask(id)).resumedCount).toBe(0)

    advance(61_000)
    const summary = await scheduler.tick()
    expect(summary).toMatchObject({ timeoutFailed: 1, timeoutResumed: 0 })
    const row = await store.getTask(id)
    expect(row.status).toBe('failed')
    expect(row.resumedCount).toBe(0)
    // 初始 1 + 两次重派 + 熔断前最后入队那次 = 4 次派发；熔断打开后超时只停进程，无第 5 次派发
    expect(runner.calls.map((c) => c.op)).toEqual(['launch', 'launch', 'launch', 'launch', 'cancel'])
    expect((await store.listEvents(id)).filter((e) => e.kind === 'timeout')).toHaveLength(0)
    expect((await store.listEvents(id)).filter((e) => e.kind === 'timeout_final')).toHaveLength(1)
    expect((await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')).toHaveLength(1) // 不重复
  })

  it('成功一轮后连败窗口重置：2 败 → wait_review → 1 败不熔断', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    for (let i = 0; i < 2; i++) {
      await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
      await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
      await scheduler.tick()
    }
    // 第 3 次跑成了
    await scheduler.handleAgentEvent({ taskId: id, state: 'done' })
    await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
    await scheduler.tick()
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })

    expect((await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')).toHaveLength(0)
    expect((await store.listInterventions()).filter((i) => i.kind === 'needs_you')).toHaveLength(0)
    expect(runner.calls).toHaveLength(4)
  })

  it('launch_failed 也计入连败（派发即失败 3 次熔断）', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { projectId: 'solo' })
    for (let i = 0; i < 3; i++) {
      runner.failNextLaunch(1, new Error('起不来'))
      await scheduler.tick() // 认领 → launch 抛错 → failed
      if (i < 2) await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
    }
    expect((await store.getTask(id)).status).toBe('failed')
    expect((await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')).toHaveLength(1)
    expect(
      (await store.listInterventions()).some(
        (i) => i.taskId === id && i.kind === 'needs_you' && i.detail?.lastReason === 'launch_failed'
      )
    ).toBe(true)
  })
})

describe('launched 事件 sessionId 透传（无头底座 F-203 契约）', () => {
  it('runner 返回 sessionId: null → launched payload 带 sessionId: null；不返回 → payload 不变', async () => {
    const { store, scheduler } = makeEnv()
    const headlessRunner = {
      async launch(task) {
        return task.agentKind === 'qoder-cli'
          ? { runId: 'ws-h1', paneKey: 'term-h1', sessionId: null, branch: 'fleet-agent/agent-T-1' }
          : { runId: 'ws-t1', paneKey: 'term-t1' }
      },
      async resume() {
        return { runId: 'x' }
      },
      async cancel() {}
    }
    const sched = createFleetScheduler({ store, runner: headlessRunner, fs: createMemoryFs() })
    const headless = await store.createTask({
      title: 'h',
      prompt: 'p',
      projectId: 'p1',
      agentKind: 'qoder-cli',
      idempotencyKey: 'h1'
    })
    const tui = await store.createTask({
      title: 't',
      prompt: 'p',
      projectId: 'p1',
      agentKind: 'qoder',
      idempotencyKey: 't1'
    })
    await store.transitionTask(headless.id, 'queued', { reason: 'approve', actor: 'test' })
    await store.transitionTask(tui.id, 'queued', { reason: 'approve', actor: 'test' })

    await sched.tick()
    const launched = (await store.listEvents(headless.id)).find((e) => e.kind === 'launched')
    expect(launched?.payload).toEqual({
      runId: 'ws-h1',
      paneKey: 'term-h1',
      sessionId: null,
      branch: 'fleet-agent/agent-T-1',
      baseSource: null
    })
    // TUI 任务（无 sessionId 返回）payload 形状与此前契约一致
    const tuiLaunched = (await store.listEvents(tui.id)).find((e) => e.kind === 'launched')
    expect(tuiLaunched?.payload).toEqual({ runId: 'ws-t1', paneKey: 'term-t1', baseSource: null })
  })
})

describe('base 记账：缺省 base 用解析出的主线，观测 head 只作对照（D69）', () => {
  const SHA_MAIN = '213110a8f0c1d2e3a4b5c6d7e8f90a1b2c3d4e5f'
  // 真机 T-114…T-117 的坏基线：宿主给项目注册的上游 orca 快照，比主线落后 261 个提交。
  const SHA_WRONGBASE = '661efe8b9a6f1224ac54d5918c2823d24d65cb48'

  /** 只回 launch 编排值的 runner（head/baseResolution 来自 orca-runner 的回查与主线解析）。 */
  function metaRunner(result) {
    return {
      async launch() {
        return result
      },
      async resume() {
        return { runId: 'x' }
      },
      async cancel() {}
    }
  }

  const auditsOf = async (store, kind) =>
    (await store.listAudit()).filter((row) => row.kind === kind)

  it('缺省 base + runner 解析到主线 → 落的是主线 sha，baseSource: repo-mainline，不加任何基线噪声', async () => {
    const { store } = makeEnv()
    const sched = createFleetScheduler({
      store,
      runner: metaRunner({
        runId: 'ws-h18',
        paneKey: 'term-h18',
        sessionId: null,
        head: SHA_MAIN,
        baseResolution: { ref: 'feat/fleet-console', sha: SHA_MAIN, reason: 'ok' }
      })
    })
    const [id] = await seedTasks(store, 1) // seedTasks 不带 base → 行是 null（真机 T-114…T-117 的形状）
    expect((await store.getTask(id)).base).toBeNull()

    await sched.tick()
    expect(await store.worktreePatches()).toEqual([{ taskId: id, patch: { base: SHA_MAIN } }])
    expect((await store.getTask(id)).base).toBe(SHA_MAIN)
    const launched = (await store.listEvents(id)).find((e) => e.kind === 'launched')
    expect(launched?.payload).toEqual({
      runId: 'ws-h18',
      paneKey: 'term-h18',
      sessionId: null,
      base: SHA_MAIN,
      baseSource: 'repo-mainline'
    })
    expect(await auditsOf(store, 'base_suspect')).toHaveLength(0)
    expect(await auditsOf(store, 'base_unresolved')).toHaveLength(0)
  })

  it('真机缺陷形态：runner 只回观测 head（宿主按自己的默认基线切的）→ head 绝不进 base，降级可查', async () => {
    const { store } = makeEnv()
    const sched = createFleetScheduler({
      store,
      runner: metaRunner({ runId: 'ws-t117', paneKey: 'term-t117', head: SHA_WRONGBASE })
    })
    const [id] = await seedTasks(store, 1)
    await sched.tick()
    // D69 的病灶就是这一行：坏 fork 点被当基线写进库里，change_summary 于是按它算出 199 个提交。
    expect((await store.getTask(id)).base).toBeNull()
    expect(await store.worktreePatches()).toEqual([])
    const launched = (await store.listEvents(id)).find((e) => e.kind === 'launched')
    expect(launched?.payload).toEqual({ runId: 'ws-t117', paneKey: 'term-t117', baseSource: null })
    const unresolved = await auditsOf(store, 'base_unresolved')
    expect(unresolved).toHaveLength(1)
    expect(unresolved[0].detail).toMatchObject({
      taskId: id,
      reason: 'runner-without-resolution',
      baseObservedHead: SHA_WRONGBASE
    })
  })

  it('解析成功但 fork 点 ≠ 主线 → baseMismatch + baseObservedHead 可辨，并落可疑审计与时间线', async () => {
    const { store } = makeEnv()
    const sched = createFleetScheduler({
      store,
      runner: metaRunner({
        runId: 'ws-m1',
        paneKey: 'term-m1',
        head: SHA_WRONGBASE,
        baseResolution: { ref: 'feat/fleet-console', sha: SHA_MAIN, reason: 'ok' }
      })
    })
    const [id] = await seedTasks(store, 1)
    await sched.tick()
    // 基线取解析出的主线，不取 fork 点：审核面的数字才是这个分支自己的工作量。
    expect((await store.getTask(id)).base).toBe(SHA_MAIN)
    const launched = (await store.listEvents(id)).find((e) => e.kind === 'launched')
    expect(launched?.payload).toMatchObject({
      base: SHA_MAIN,
      baseSource: 'repo-mainline',
      baseMismatch: true,
      baseObservedHead: SHA_WRONGBASE
    })
    const suspect = await auditsOf(store, 'base_suspect')
    expect(suspect).toHaveLength(1)
    expect(suspect[0].detail).toMatchObject({
      taskId: id,
      baseRef: 'feat/fleet-console',
      baseResolved: SHA_MAIN,
      baseObservedHead: SHA_WRONGBASE
    })
    expect(suspect[0].detail.conclusion).toContain('基线可疑')
    expect(JSON.stringify(suspect[0].detail)).not.toMatch(/token|secret|password/i)
    const event = (await store.listEvents(id)).find((e) => e.kind === 'base_suspect')
    expect(event?.payload?.reason).toContain('基线可疑')
  })

  it('任务有显式 base → patch 绝不带 base（行是权威），payload 标 baseSource: explicit，不记基线审计', async () => {
    const { store } = makeEnv()
    const sched = createFleetScheduler({
      store,
      runner: metaRunner({
        runId: 'ws-e1',
        paneKey: 'term-e1',
        head: SHA_WRONGBASE,
        worktreePath: 'C:/wt/agent-T-1'
      })
    })
    const row = await store.createTask({
      title: '有基线',
      prompt: 'p',
      projectId: 'p1',
      base: 'main',
      idempotencyKey: 'explicit-base'
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approve', actor: 'test' })

    await sched.tick()
    const patches = await store.worktreePatches()
    expect(patches).toHaveLength(1)
    expect(patches[0].taskId).toBe(row.id)
    expect('base' in patches[0].patch).toBe(false) // 显式 base 永不被观测 head 覆盖
    expect(patches[0].patch).toEqual({ worktreePath: 'C:/wt/agent-T-1' })
    expect((await store.getTask(row.id)).base).toBe('main')
    const launched = (await store.listEvents(row.id)).find((e) => e.kind === 'launched')
    expect(launched?.payload).toEqual({
      runId: 'ws-e1',
      paneKey: 'term-e1',
      worktreePath: 'C:/wt/agent-T-1',
      baseSource: 'explicit'
    })
    // 显式 base 下「分支名 vs sha」形状不同不是证据，不许刷可疑审计。
    expect(await auditsOf(store, 'base_suspect')).toHaveLength(0)
    expect(await auditsOf(store, 'base_unresolved')).toHaveLength(0)
  })

  it('宿主没给 head（旧宿主/回查失败）→ 主线照落，不虚标可疑', async () => {
    const { store } = makeEnv()
    const sched = createFleetScheduler({
      store,
      runner: metaRunner({
        runId: 'ws-n1',
        paneKey: 'term-n1',
        branch: 'fleet-agent/agent-T-1',
        baseResolution: { ref: 'feat/fleet-console', sha: SHA_MAIN, reason: 'ok' }
      })
    })
    const [id] = await seedTasks(store, 1)
    await sched.tick()
    expect(await store.worktreePatches()).toEqual([
      { taskId: id, patch: { branch: 'fleet-agent/agent-T-1', base: SHA_MAIN } }
    ])
    const launched = (await store.listEvents(id)).find((e) => e.kind === 'launched')
    expect(launched?.payload).toMatchObject({ base: SHA_MAIN, baseSource: 'repo-mainline' })
    expect('baseMismatch' in launched.payload).toBe(false)
    expect(await auditsOf(store, 'base_suspect')).toHaveLength(0)
  })

  it('base 只有空白的行等同于没给 base（trim 后才认）', async () => {
    const { store } = makeEnv()
    const sched = createFleetScheduler({
      store,
      runner: metaRunner({
        runId: 'ws-b1',
        paneKey: 'term-b1',
        head: SHA_MAIN,
        baseResolution: { ref: 'feat/fleet-console', sha: SHA_MAIN, reason: 'ok' }
      })
    })
    const row = await store.createTask({
      title: '空白基线',
      prompt: 'p',
      projectId: 'p1',
      base: '  ',
      idempotencyKey: 'blank-base'
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approve', actor: 'test' })
    await sched.tick()
    expect((await store.getTask(row.id)).base).toBe(SHA_MAIN)
    const launched = (await store.listEvents(row.id)).find((e) => e.kind === 'launched')
    expect(launched?.payload?.baseSource).toBe('repo-mainline')
  })

  it('解析带回报错原因（闸门关闭 / 非 git 仓库）→ 降级审计如实记那个 reason', async () => {
    for (const [reason, resolution] of [
      ['gate_closed', { ref: null, sha: null, reason: 'gate_closed' }],
      ['empty', { ref: '  ', sha: '', reason: 'ok' }]
    ]) {
      const { store } = makeEnv()
      const sched = createFleetScheduler({
        store,
        runner: metaRunner({ runId: `ws-${reason}`, paneKey: 'term', baseResolution: resolution })
      })
      const [id] = await seedTasks(store, 1)
      await sched.tick()
      expect((await store.getTask(id)).base).toBeNull()
      const unresolved = await auditsOf(store, 'base_unresolved')
      expect(unresolved).toHaveLength(1)
      expect(unresolved[0].detail.reason).toBe(
        reason === 'empty' ? 'empty-resolution' : 'gate_closed'
      )
    }
  })
})

describe('无头事件回流 (F-203/F-303 ingest)', () => {
  /** 带 pollEvents 的 runner：返回编排好的批次。 */
  function runnerWithPollEvents(batches, { throwOnPoll = false } = {}) {
    let pollCount = 0
    return {
      pollCount: () => pollCount,
      async pollEvents() {
        pollCount += 1
        if (throwOnPoll) throw new Error('terminal 挂了')
        return batches
      },
      async launch() {
        return { runId: 'ws-x', paneKey: 'term-x' }
      },
      async resume() {
        return { runId: 'x' }
      },
      async cancel() {}
    }
  }

  it('assistant → headless_output 时间线；result → updateUsage 累计 + headless_result + done 迁移', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    const runner = runnerWithPollEvents([
      {
        taskId: id,
        events: [
          { kind: 'assistant', text: '已修复登录跳转' },
          { kind: 'result', isError: false, numTurns: 4, tokens: 1200 }
        ]
      }
    ])
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick() // 初始派发（无 pollEvents）
    expect((await store.getTask(id)).status).toBe('running')

    const summary = await sched.tick()
    expect(summary.ingested).toBe(2)
    const events = await store.listEvents(id)
    expect(events.filter((e) => e.kind === 'headless_output')).toHaveLength(1)
    expect(events.find((e) => e.kind === 'headless_output')?.payload?.text).toBe('已修复登录跳转')
    expect(events.filter((e) => e.kind === 'headless_result')).toHaveLength(1)
    expect(events.find((e) => e.kind === 'headless_result')?.payload).toEqual({
      isError: false,
      turns: 4,
      tokens: 1200
    })
    const usage = await store.getUsage(id)
    expect(usage).toEqual({ turns: 4, tokens: 1200 })
    // result（成功）→ wait_review
    expect((await store.getTask(id)).status).toBe('wait_review')
    const tos = events.filter((e) => e.kind === 'transition').map((e) => e.payload.to)
    expect(tos).toEqual(['queued', 'running', 'wait_review'])
  })

  it('D19：headless_result 落 subtype/terminal_reason/error_code/errors，error_max_turns → failed', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    const runner = runnerWithPollEvents([
      {
        taskId: id,
        events: [
          {
            kind: 'result',
            isError: true,
            numTurns: 3,
            subtype: 'error_max_turns',
            terminal_reason: 'max_turns',
            error_code: '47902',
            errors: ['Reached maximum number of turns (3)']
          }
        ]
      }
    ])
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick() // 初始派发
    await sched.tick()
    const events = await store.listEvents(id)
    expect(events.find((e) => e.kind === 'headless_result')?.payload).toEqual({
      isError: true,
      turns: 3,
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902',
      errors: ['Reached maximum number of turns (3)']
    })
    expect((await store.getTask(id)).status).toBe('failed')
  })

  // G8 §8.1：收口判据必须与 runner/main 同一把尺（isHeadlessResultError）。真机形状是
  // qodercli 的 result 行只给 subtype/terminal_reason、is_error 缺席（undefined），
  // 只看 isError === true 就把回合耗尽报成 done → wait_review，人评审一条根本没跑完的活。
  it('§8.1：只带 subtype/terminal_reason 的 result（is_error 缺席）→ failed 且取证随迁移落库', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    const runner = runnerWithPollEvents([
      {
        taskId: id,
        events: [
          {
            kind: 'result',
            numTurns: 30,
            subtype: 'error_max_turns',
            terminal_reason: 'max_turns'
          }
        ]
      }
    ])
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick()
    await sched.tick()

    expect((await store.getTask(id)).status).toBe('failed')
    const failed = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition' && e.payload?.to === 'failed')
      .at(-1)
    expect(failed.payload.reason).toBe('agent_error')
    expect(failed.payload.detail).toMatchObject({
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns'
    })
  })

  it('§8.1：terminal_reason 指向日志里的失败/中止（非 max_turns）同样收口 failed', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    const runner = runnerWithPollEvents([
      { taskId: id, events: [{ kind: 'result', numTurns: 8, terminal_reason: 'turn_limit' }] }
    ])
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick()
    await sched.tick()
    expect((await store.getTask(id)).status).toBe('failed')
  })

  it('§8.1：成功结束的形状不被误判——isError:false / 无信号 / completed 仍 wait_review', async () => {
    for (const result of [
      { kind: 'result', isError: false, numTurns: 4, tokens: 1200 },
      { kind: 'result', numTurns: 4, tokens: 1200 },
      { kind: 'result', numTurns: 4, subtype: 'success', terminal_reason: 'completed' }
    ]) {
      const { store, scheduler } = makeEnv()
      const [id] = await seedTasks(store, 1)
      const sched = createFleetScheduler({
        store,
        runner: runnerWithPollEvents([{ taskId: id, events: [result] }])
      })
      await scheduler.tick()
      await sched.tick()
      expect((await store.getTask(id)).status).toBe('wait_review')
    }
  })

  it('§8.1：isError:true 的既有收口不回退（failed + detail 带 result_line 证据）', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    const runner = runnerWithPollEvents([
      { taskId: id, events: [{ kind: 'result', isError: true, numTurns: 2, error_code: '1' }] }
    ])
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick()
    await sched.tick()
    expect((await store.getTask(id)).status).toBe('failed')
    const failed = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition' && e.payload?.to === 'failed')
      .at(-1)
    expect(failed.payload.detail).toMatchObject({ signal: 'result_line', isError: true })
  })

  it('assistant 的 toolCalls → tool_call 事件逐条落时间线并归属当前 run（F-601）', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    const runner = runnerWithPollEvents([
      {
        taskId: id,
        events: [
          {
            kind: 'assistant',
            text: '先看一眼',
            toolCalls: [{ tool: 'Read', toolUseId: 'call_1' }]
          },
          { kind: 'assistant', toolCalls: [{ tool: 'Bash' }, { tool: 42 }, {}] }
        ]
      }
    ])
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick()
    const summary = await sched.tick()
    // 1 条 headless_output + 2 条合法 tool_call（脏条目忽略）
    expect(summary.ingested).toBe(3)
    const events = await store.listEvents(id)
    const calls = events.filter((e) => e.kind === 'tool_call')
    expect(calls.map((e) => e.payload)).toEqual([
      { tool: 'Read', toolUseId: 'call_1' },
      { tool: 'Bash' }
    ])
    // 无文本、只有工具调用的那条也要落账（不能因为 text 为空就整条丢掉）。
    expect(events.filter((e) => e.kind === 'headless_output')).toHaveLength(1)
    const launched = events.find((e) => e.kind === 'launched')
    expect(calls.every((e) => e.runId === launched?.runId)).toBe(true)
  })

  it('usage 跨 run 累计；result 失败 → failed 并计入熔断（isError 触发 agent_error 记账）', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    let poll = 0
    const runner = {
      async pollEvents() {
        poll += 1
        if (poll === 1) {
          return [
            { taskId: id, events: [{ kind: 'result', isError: false, numTurns: 2, tokens: 100 }] }
          ]
        }
        if (poll === 2) {
          return [
            { taskId: id, events: [{ kind: 'result', isError: true, numTurns: 3, tokens: 150 }] }
          ]
        }
        return []
      },
      async launch() {
        return { runId: 'ws-x', paneKey: 'term-x' }
      },
      async resume() {
        return { runId: 'x' }
      },
      async cancel() {}
    }
    const sched = createFleetScheduler({ store, runner })
    await scheduler.tick()
    await sched.tick()
    expect((await store.getTask(id)).status).toBe('wait_review')
    // 驳回复用再跑一轮，失败的 result
    await store.transitionTask(id, 'failed', { reason: 'rejected', actor: 'user' })
    await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
    await scheduler.tick()
    await sched.tick()
    expect(await store.getUsage(id)).toEqual({ turns: 5, tokens: 250 })
    expect((await store.getTask(id)).status).toBe('failed')
    // 连败窗口里只有这 1 次自动失败（驳回停表）→ 未熔断
    expect((await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')).toHaveLength(0)
  })

  it('pollEvents 抛错 / 未知 taskId / 缺 pollEvents：tick 不受影响', async () => {
    const { store, runner, scheduler, clock } = makeEnv()
    await seedTasks(store, 1)
    await scheduler.tick()
    expect((await store.getTask('T-1')).status).toBe('running')

    const boomRunner = runnerWithPollEvents([], { throwOnPoll: true })
    const boomSched = createFleetScheduler({ store, runner: boomRunner, clock })
    await expect(boomSched.tick()).resolves.toMatchObject({
      ingested: 0,
      timeoutResumed: 0,
      launched: 0
    })
    expect(boomRunner.pollCount()).toBe(1)

    const ghostRunner = runnerWithPollEvents([
      { taskId: 'T-999', events: [{ kind: 'assistant', text: '幽灵' }] },
      { taskId: 'T-1', events: [{ kind: 'unknown', text: '未知类型' }] }
    ])
    const ghostSched = createFleetScheduler({ store, runner: ghostRunner, clock })
    const summary = await ghostSched.tick()
    expect(summary.ingested).toBe(0)
    expect((await store.getTask('T-1')).status).toBe('running')
    expect(runner.calls).toHaveLength(1)
  })
})

describe('T-149 回合耗尽自动抢救的触发点', () => {
  /** 记账端口：真判据/真抢都在 host/auto-salvage.test.mjs，这里只钉「什么时候被叫到、拿到什么」。 */
  function recordingPort(throwOnCall = false) {
    return {
      calls: [],
      async maybeSalvageOnTurnExhaustion(task, evidence) {
        this.calls.push({ status: task.status, worktreePath: task.worktreePath ?? null, evidence })
        if (throwOnCall) throw new Error('抢救端口自己炸了')
        return { skipped: false, outcome: 'committed', reason: 'committed' }
      }
    }
  }

  it('failed 收口后叫一次，证据就是这条迁移自己的 detail（调度侧不再抄一份判据）', async () => {
    const port = recordingPort()
    const { store, scheduler } = makeEnv({ autoSalvage: port })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // queued → running
    await store.setTaskWorktree(id, { worktreePath: '/tmp/wt/T-1', branch: 'fleet-agent/T-1' })

    await expect(
      scheduler.handleAgentEvent({
        taskId: id,
        state: 'error',
        detail: { signal: 'result_line', subtype: 'error_max_turns' }
      })
    ).resolves.toBe(true)

    expect(port.calls).toHaveLength(1)
    // 传的是**收口后**从库里读回的行（状态已是 failed、工作树字段齐），不是迁移前的旧快照。
    expect(port.calls[0]).toEqual({
      status: 'failed',
      worktreePath: '/tmp/wt/T-1',
      evidence: { signal: 'result_line', subtype: 'error_max_turns' }
    })
  })

  it('非 failed 的迁移（done / review）一次都不叫；缺 detail 也照叫，由端口按闭集判否', async () => {
    const port = recordingPort()
    const { store, scheduler } = makeEnv({ autoSalvage: port })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    await scheduler.handleAgentEvent({ taskId: id, state: 'review' })
    await scheduler.handleAgentEvent({ taskId: id, state: 'done' })
    expect(port.calls).toHaveLength(0)

    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
    expect(port.calls).toEqual([{ status: 'failed', worktreePath: null, evidence: undefined }])
  })

  it('无头 result 行的回合耗尽证据并进迁移 detail（ingestBatch 主通道，真机最常见形状）', async () => {
    const port = recordingPort()
    const { store, scheduler } = makeEnv({ autoSalvage: port })
    const [id] = await seedTasks(store, 1)
    const runner = {
      async pollEvents() {
        return [
          {
            taskId: id,
            events: [
              {
                kind: 'result',
                isError: true,
                numTurns: 210,
                subtype: 'error_max_turns',
                terminal_reason: 'max_turns'
              }
            ]
          }
        ]
      },
      async launch() {
        return { runId: 'ws-x', paneKey: 'term-x' }
      },
      async resume() {
        return { runId: 'x' }
      },
      async cancel() {}
    }
    const sched = createFleetScheduler({ store, runner, autoSalvage: port })
    await scheduler.tick() // 初始派发
    await sched.tick() // 回流 → failed

    expect((await store.getTask(id)).status).toBe('failed')
    expect(port.calls).toHaveLength(1)
    expect(port.calls[0].evidence).toMatchObject({
      signal: 'result_line',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns'
    })
  })

  it('端口抛错 / 未接线都不影响收口（抢救是伴生通道，不是收口前置条件）', async () => {
    const boom = recordingPort(true)
    const { store, scheduler } = makeEnv({ autoSalvage: boom })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    await expect(
      scheduler.handleAgentEvent({
        taskId: id,
        state: 'error',
        detail: { subtype: 'error_max_turns' }
      })
    ).resolves.toBe(true)
    expect(boom.calls).toHaveLength(1)
    expect((await store.getTask(id)).status).toBe('failed')

    // 缺省（宿主没给端口）时行为与此前一字不差。
    const bare = makeEnv()
    const [other] = await seedTasks(bare.store, 1)
    await bare.scheduler.tick()
    await expect(bare.scheduler.handleAgentEvent({ taskId: other, state: 'error' })).resolves.toBe(
      true
    )
    expect((await bare.store.getTask(other)).status).toBe('failed')
  })
})

describe('D24 收口前单任务 ingest（ingestTaskEvents：只入账、不迁移、不限 running）', () => {
  function ingestRunner(batch, { throwOnPoll = false } = {}) {
    return {
      async pollTaskEvents() {
        if (throwOnPoll) throw new Error('terminal gone')
        return batch
      },
      async launch() {
        return { runId: 'ws-x', paneKey: 'term-x' }
      },
      async resume() {
        return { runId: 'x' }
      },
      async cancel() {}
    }
  }

  it('任务已是 wait_review（tick 再也扫不到）时，补读仍把 result 入账且不二次迁移', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick() // 派发 → running
    await store.transitionTask(id, 'wait_review', { reason: 'agent_done', actor: 'scheduler' })
    const before = (await store.listEvents(id)).filter((e) => e.kind === 'transition').length

    const sched = createFleetScheduler({
      store,
      runner: ingestRunner({
        taskId: id,
        events: [
          { kind: 'assistant', text: '收尾中' },
          {
            kind: 'result',
            isError: true,
            numTurns: 3,
            subtype: 'error_max_turns',
            terminal_reason: 'max_turns'
          }
        ]
      })
    })
    expect(await sched.ingestTaskEvents(id)).toBe(true)

    const events = await store.listEvents(id)
    expect(events.filter((e) => e.kind === 'headless_result')).toHaveLength(1)
    expect(events.find((e) => e.kind === 'headless_result')?.payload).toMatchObject({
      isError: true,
      subtype: 'error_max_turns'
    })
    expect(await store.getUsage(id)).toEqual({ turns: 3, tokens: null })
    // 只入账不迁移：补读不写 transition，也不改状态（收口交给 main 的 done 路径）
    expect((await store.listEvents(id)).filter((e) => e.kind === 'transition').length).toBe(before)
    expect((await store.getTask(id)).status).toBe('wait_review')
  })

  it('runner 无 pollTaskEvents / 抛错 / 空批：返回 false 且不影响其它流程', async () => {
    const { store } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    const noMethod = createFleetScheduler({
      store,
      runner: { async launch() {}, async resume() {}, async cancel() {} }
    })
    expect(await noMethod.ingestTaskEvents(id)).toBe(false)
    const boom = createFleetScheduler({ store, runner: ingestRunner(null, { throwOnPoll: true }) })
    expect(await boom.ingestTaskEvents(id)).toBe(false)
    const empty = createFleetScheduler({ store, runner: ingestRunner({ taskId: id, events: [] }) })
    expect(await empty.ingestTaskEvents(id)).toBe(false)
  })
})

describe('无头 sessionId 并进 launched（F-206 续跑判据的补录通道）', () => {
  /**
   * 无头 runner 桩：首轮 launched 的 sessionId 恒 null（真机即如此，见 orca-runner 文件头），
   * 真会话 id 只随 result 回流。batchesByPoll 逐次编排 pollEvents 的返回（越界回空批）。
   */
  function headlessMergeRunner(batchesByPoll) {
    let poll = 0
    return {
      async launch() {
        return {
          runId: 'ws-h',
          paneKey: 'term-h',
          sessionId: null,
          branch: 'fleet-agent/agent-T-1'
        }
      },
      async resume() {
        return { runId: 'ws-h', paneKey: 'term-h' }
      },
      async cancel() {},
      async pollEvents() {
        const batch = poll < batchesByPoll.length ? batchesByPoll[poll] : []
        poll += 1
        return batch
      }
    }
  }

  const resultBatch = (id, extra = {}) => [
    { taskId: id, events: [{ kind: 'result', isError: false, numTurns: 3, tokens: 900, ...extra }] }
  ]

  const launchedRows = async (store, id) =>
    (await store.listEvents(id)).filter((e) => e.kind === 'launched')

  it('result 带 sessionId → 就地更新那一条 launched（runId/paneKey/branch 原样保留，一条运行一条 launched）', async () => {
    const store = createFakeStore()
    store.listRuns = async () => [{ runId: 'run-open', finishedAt: null }]
    const [id] = await seedTasks(store, 1)
    const scheduler = createFleetScheduler({
      store,
      runner: headlessMergeRunner([[], resultBatch(id, { sessionId: 'sess-77' })])
    })

    await scheduler.tick() // 首轮派发（poll 1 还没结果）
    expect((await launchedRows(store, id))[0].payload).toEqual({
      runId: 'ws-h',
      paneKey: 'term-h',
      sessionId: null,
      branch: 'fleet-agent/agent-T-1',
      baseSource: null
    })
    const launchedId = (await launchedRows(store, id))[0].id

    await scheduler.tick() // result 回流 → D83：setEventPayload 改的就是那一条，不再插第二条
    const launched = await launchedRows(store, id)
    expect(launched).toHaveLength(1)
    expect(launched[0].id).toBe(launchedId)
    expect(launched[0].payload).toEqual({
      runId: 'ws-h',
      paneKey: 'term-h',
      sessionId: 'sess-77',
      branch: 'fleet-agent/agent-T-1',
      baseSource: null
    })
    expect(launched[0].runId).toBe('run-open') // 就地更新不动 run 归属（F-601）
    // 补录的意义：这一轮之后，人工答复入队才命中得了续跑判据（PRD F-206「sessionId 不变」）
    await store.transitionTask(id, 'queued', { reason: 'answered', actor: 'user' })
    expect(planResumeDispatch(await store.listEvents(id))).toEqual({
      sessionId: 'sess-77',
      workspaceId: 'ws-h',
      paneKey: 'term-h',
      text: null
    })
  })

  it('store 没实现 setEventPayload（内存替身 / 老 store）→ 退回追加，行为与 D83 前逐字相同', async () => {
    const store = createFakeStore()
    delete store.setEventPayload
    const [id] = await seedTasks(store, 1)
    const scheduler = createFleetScheduler({
      store,
      runner: headlessMergeRunner([[], resultBatch(id, { sessionId: 'sess-77' })])
    })
    await scheduler.tick()
    await scheduler.tick()
    const launched = await launchedRows(store, id)
    expect(launched).toHaveLength(2)
    expect(launched[0].payload.sessionId).toBeNull()
    expect(launched[1].payload.sessionId).toBe('sess-77')
  })

  it('同一 sessionId 重复 ingest 不再追加（pollEvents 每轮重读旧行，去重是防刷屏的前提）', async () => {
    const store = createFakeStore()
    const [id] = await seedTasks(store, 1)
    const batch = resultBatch(id, { sessionId: 'sess-77' })
    const scheduler = createFleetScheduler({
      store,
      runner: headlessMergeRunner([[], batch, batch])
    })

    await scheduler.tick()
    await scheduler.tick()
    await scheduler.tick()
    expect(await launchedRows(store, id)).toHaveLength(1)
    expect((await store.listEvents(id)).filter((e) => e.kind === 'headless_result')).toHaveLength(2)
  })

  it('会话又回来一个不同 id（同一次运行的进程级 id）→ 不追加，锚点仍是第一个', async () => {
    const store = createFakeStore()
    const [id] = await seedTasks(store, 1)
    const scheduler = createFleetScheduler({
      store,
      runner: headlessMergeRunner([
        [],
        resultBatch(id, { sessionId: 'sess-a' }),
        resultBatch(id, { sessionId: 'sess-b' })
      ])
    })
    await scheduler.tick()
    await scheduler.tick()
    // 任务已收进 wait_review（不再有派发噪声），第三轮回流的是同一次运行的第二个会话 id
    await scheduler.tick()
    // D84 残尾（锚点单向化）：sess-b 是真机那种外层进程级 id（projects 下没有 transcript），
    // 补进来就成了下一轮的续跑锚点 → 只允许记录，绝不允许覆盖（审计 §48.31）。
    const launched = await launchedRows(store, id)
    expect(launched).toHaveLength(1)
    expect(launched.map((e) => e.payload.sessionId)).toEqual(['sess-a'])
  })

  it('result 没有 sessionId / 只有空串 → 不追加（首轮 launched 形状保持不变）', async () => {
    for (const extra of [{}, { sessionId: '' }, { sessionId: 42 }]) {
      const store = createFakeStore()
      const [id] = await seedTasks(store, 1, { projectId: 'p2' })
      const scheduler = createFleetScheduler({
        store,
        runner: headlessMergeRunner([[], resultBatch(id, extra)])
      })
      await scheduler.tick()
      await scheduler.tick()
      const launched = await launchedRows(store, id)
      expect(launched).toHaveLength(1)
      expect('sessionId' in launched[0].payload).toBe(true) // 还是首轮那条的 null，不是补录
      expect(launched[0].payload.sessionId).toBeNull()
    }
  })

  it('时间线没有 launched / store 没实现 listEvents：静默放弃，result 收口照常', async () => {
    const store = createFakeStore()
    const row = await store.createTask({
      title: '无 launched',
      prompt: 'p',
      projectId: 'p3',
      idempotencyKey: 'k3'
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
    await store.transitionTask(row.id, 'running', { reason: 'claim', actor: 'test' }) // 派发没落库的脏现场
    const scheduler = createFleetScheduler({
      store,
      runner: headlessMergeRunner([resultBatch(row.id, { sessionId: 'sess-x' })])
    })
    const summary = await scheduler.tick()
    expect(await launchedRows(store, row.id)).toHaveLength(0)
    expect((await store.listEvents(row.id)).some((e) => e.kind === 'headless_result')).toBe(true)
    expect(summary.ingested).toBe(1)
    expect((await store.getTask(row.id)).status).toBe('wait_review')

    const blind = createFakeStore()
    const [blindId] = await seedTasks(blind, 1, { projectId: 'p4' })
    const blindSched = createFleetScheduler({
      store: Object.assign(blind, { listEvents: undefined }),
      runner: headlessMergeRunner([[], resultBatch(blindId, { sessionId: 'sess-y' })])
    })
    await expect(blindSched.tick()).resolves.toMatchObject({ launched: 1 })
    await expect(blindSched.tick()).resolves.toMatchObject({ ingested: 1 })
    expect((await blind.getTask(blindId)).status).toBe('wait_review')
  })
})

describe('handleAgentEvent 状态映射', () => {
  it('done/review→wait_review；waiting→paused；error→failed；working 纠偏 queued→running', async () => {
    const { store, scheduler } = makeEnv()
    const [a, b, c, d] = await seedTasks(store, 4)
    await scheduler.tick()

    expect(await scheduler.handleAgentEvent({ taskId: a, state: 'review' })).toBe(true)
    expect((await store.getTask(a)).status).toBe('wait_review')
    expect(await scheduler.handleAgentEvent({ taskId: b, state: 'done' })).toBe(true)
    expect((await store.getTask(b)).status).toBe('wait_review')
    expect(await scheduler.handleAgentEvent({ taskId: c, state: 'waiting' })).toBe(true)
    expect((await store.getTask(c)).status).toBe('paused')
    expect(await scheduler.handleAgentEvent({ taskId: c, state: 'needs_input' })).toBe(false)
    expect(await scheduler.handleAgentEvent({ taskId: d, state: 'error' })).toBe(true)
    expect((await store.getTask(d)).status).toBe('failed')

    const [late] = await seedTasks(store, 1, { projectId: 'p2' }) // 还在 queued，没人 claim
    expect(await scheduler.handleAgentEvent({ taskId: late, state: 'working' })).toBe(true)
    expect((await store.getTask(late)).status).toBe('running')
  })

  it('未知 taskId / 未知 state / 非法迁移 / 缺参 → false 且不写入', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)

    expect(await scheduler.handleAgentEvent({ taskId: 'T-999', state: 'done' })).toBe(false)
    await scheduler.tick()
    expect(await scheduler.handleAgentEvent({ taskId: id, state: 'vibing' })).toBe(false)
    expect((await store.getTask(id)).status).toBe('running')

    const [queuedId] = await seedTasks(store, 1, { projectId: 'p2' }) // queued：queued→wait_review 非法
    expect(await scheduler.handleAgentEvent({ taskId: queuedId, state: 'review' })).toBe(false)
    expect((await store.getTask(queuedId)).status).toBe('queued')

    expect(await scheduler.handleAgentEvent(null)).toBe(false)
    expect(await scheduler.handleAgentEvent({ state: 'done' })).toBe(false)
    expect(await scheduler.handleAgentEvent({ taskId: id, state: 42 })).toBe(false)
  })
})

describe('驳回答复复用与终态 (F-404)', () => {
  it('failed → queued 合法且可再次派发；done 不可再动', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    await scheduler.handleAgentEvent({ taskId: id, state: 'review' })

    // 驳回：wait_review → failed，记答复，failed → queued 带答复复用
    await store.transitionTask(id, 'failed', { reason: 'rejected', actor: 'user' })
    await store.recordIntervention(id, 'answer', { text: '把 X 改成 Y 再跑' })
    await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })

    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')
    expect(runner.calls).toHaveLength(2)
    expect((await store.listInterventions()).some((i) => i.kind === 'answer')).toBe(true)

    // done 是唯一终点：任何迁移都被拒绝
    const [t2] = await seedTasks(store, 1, { projectId: 'p2' })
    await scheduler.tick()
    await scheduler.handleAgentEvent({ taskId: t2, state: 'done' })
    await store.transitionTask(t2, 'done', { reason: 'approved', actor: 'user' })
    for (const to of TASK_STATUSES) {
      expect(canTransition('done', to)).toBe(false)
      await expect(store.transitionTask(t2, to, {})).rejects.toThrow()
    }
    expect((await store.getTask(t2)).status).toBe('done')
  })
})

describe('D21 收口/续跑关本任务全部 fleet 终端', () => {
  /** 带可选 closeTaskTerminals 的环境：记录每批 paneKeys；可编程 launch 失败 / close 失败。 */
  function makeCloseEnv({ closeImpl, config, fs } = {}) {
    let currentMs = BASE_MS
    const advance = (ms) => {
      currentMs += ms
    }
    const clock = () => currentMs
    const store = createFakeStore({ now: () => currentMs })
    const fileFs = fs ?? createMemoryFs()
    const closeCalls = []
    const calls = []
    let seq = 0
    let failuresLeft = 0
    let failureError = null
    /** E6 观测面：每次 launch 是否带着「复用哪个 workspace」下来（null = 首派新建）。 */
    const launchReuse = []
    const runner = {
      closeCalls,
      calls,
      launchReuse,
      failNextLaunch(error = new Error('launch failed')) {
        failuresLeft = 1
        failureError = error
      },
      async launch(task) {
        calls.push({ op: 'launch', taskId: task.id })
        launchReuse.push(typeof task.reuseWorkspaceId === 'string' ? task.reuseWorkspaceId : null)
        if (failuresLeft > 0) {
          failuresLeft -= 1
          throw failureError
        }
        seq += 1
        return { runId: `run-${seq}`, paneKey: `new-${task.id}-${seq}` }
      },
      async resume(task) {
        calls.push({ op: 'resume', taskId: task.id })
        seq += 1
        return { runId: `run-${seq}`, paneKey: `new-${task.id}-${seq}` }
      },
      async cancel(task) {
        calls.push({ op: 'cancel', taskId: task.id })
      },
      async closeTaskTerminals(task, { paneKeys }) {
        closeCalls.push({ taskId: task.id, paneKeys: [...paneKeys] })
        if (closeImpl) return closeImpl(task, { paneKeys })
        return { closed: [...paneKeys], failed: [] }
      }
    }
    const scheduler = createFleetScheduler({ store, runner, clock, config, fs: fileFs })
    return { store, runner, scheduler, advance, fs: fileFs }
  }

  const launchedPaneKeys = async (store, id) =>
    (await store.listEvents(id)).filter((e) => e.kind === 'launched').map((e) => e.payload?.paneKey)

  it('timeout_final：关闭全部已记录 paneKey（含多轮历史）并记 task.terminals_closed', async () => {
    const { store, runner, scheduler, advance } = makeCloseEnv({
      config: { timeoutSec: 60, autoResumeMax: 0 }
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 首轮 launch → launched new-<id>-1
    await store.appendEvent(id, 'launched', { runId: 'old', paneKey: 'old-T' })
    advance(61_000)
    await scheduler.tick() // 首次超时即 failed

    expect((await store.getTask(id)).status).toBe('failed')
    const lastClose = runner.closeCalls.at(-1)
    expect(lastClose.taskId).toBe(id)
    expect(lastClose.paneKeys).toEqual([`new-${id}-1`, 'old-T'])
    const audit = (await store.listAudit()).find(
      (a) => a.kind === 'task.terminals_closed' && a.detail?.context === 'timeout_final'
    )
    expect(audit.detail).toMatchObject({ taskId: id, closed: 2, context: 'timeout_final' })
  })

  it('agent_error：收口到 failed 时关闭全部已记录终端', async () => {
    const { store, runner, scheduler } = makeCloseEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    await store.appendEvent(id, 'launched', { runId: 'old', paneKey: 'old-T' })

    expect(await scheduler.handleAgentEvent({ taskId: id, state: 'error' })).toBe(true)
    expect((await store.getTask(id)).status).toBe('failed')
    expect(runner.closeCalls.at(-1).paneKeys).toEqual([`new-${id}-1`, 'old-T'])
    expect(
      (await store.listAudit()).some(
        (a) => a.kind === 'task.terminals_closed' && a.detail?.context === 'agent_error'
      )
    ).toBe(true)
  })

  it('wait_review：不关任何终端（评审还要看现场）', async () => {
    const { store, runner, scheduler } = makeCloseEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()

    expect(await scheduler.handleAgentEvent({ taskId: id, state: 'done' })).toBe(true)
    expect((await store.getTask(id)).status).toBe('wait_review')
    expect(runner.closeCalls).toHaveLength(0)
    const kinds = (await store.listAudit()).map((a) => a.kind)
    expect(kinds).not.toContain('task.terminals_closed')
    expect(kinds).not.toContain('task.terminal_close_failed')
  })

  it('新轮次顶替（超时自动续跑）：只关历史 paneKey，排除本轮新终端，且不新建工作树', async () => {
    const { store, runner, scheduler, advance } = makeCloseEnv({
      config: { timeoutSec: 60, autoResumeMax: 1 }
    })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 首轮 new-<id>-1（新建工作树）
    advance(61_000)
    await scheduler.tick() // 自动续跑 → 第二轮 new-<id>-2（同树新终端）

    expect((await store.getTask(id)).status).toBe('running')
    const close = runner.closeCalls.find((c) => c.taskId === id)
    expect(close.paneKeys).toEqual([`new-${id}-1`])
    const keys = await launchedPaneKeys(store, id)
    expect(keys).toContain(`new-${id}-2`)
    expect(close.paneKeys).not.toContain(`new-${id}-2`)
    // E6：`new-<id>-2` 是 fake runner 的**终端**计数器（不是工作树名）；关键在第二轮带着
    // 「复用首轮 workspace」下去——旧口径这里是 reuse=null（等于让宿主撞名建 `-2` 新树）。
    expect(runner.launchReuse).toEqual([null, 'run-1'])
    const launched = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(launched.at(-1).payload.worktreeReused).toBe(true)
  })

  it('续跑成功（resume）：只关历史 paneKey，排除本次新终端', async () => {
    const { store, runner, scheduler } = makeCloseEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 首轮 new-<id>-1
    await store.transitionTask(id, 'paused', { reason: 'paused_by_user', actor: 'user' })
    await store.appendEvent(id, 'launched', {
      runId: `run-1`,
      paneKey: `new-${id}-1`,
      sessionId: 's1'
    })
    await store.transitionTask(id, 'queued', { reason: 'answered', actor: 'user' })
    await scheduler.tick() // planResume 命中 → resume

    expect(runner.calls.some((c) => c.op === 'resume')).toBe(true)
    expect((await store.getTask(id)).status).toBe('running')
    const close = runner.closeCalls.find((c) => c.taskId === id)
    expect(close.paneKeys).toEqual([`new-${id}-1`])
    const keys = await launchedPaneKeys(store, id)
    expect(keys).toContain(`new-${id}-2`)
    expect(close.paneKeys).not.toContain(`new-${id}-2`)
  })

  it('launch_failed：关闭历史轮次终端；close 抛错也不影响 failed 迁移', async () => {
    const { store, runner, scheduler } = makeCloseEnv({
      closeImpl: () => {
        throw new Error('close boom')
      }
    })
    const row = await store.createTask({
      title: 'x',
      prompt: 'p',
      projectId: 'p1',
      idempotencyKey: 'x'
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approve', actor: 'test' })
    await store.appendEvent(row.id, 'launched', { runId: 'old', paneKey: 'old-1' })
    runner.failNextLaunch()

    const summary = await scheduler.tick()
    expect(summary.launchFailed).toBe(1)
    expect((await store.getTask(row.id)).status).toBe('failed')
    expect(runner.closeCalls.at(-1).paneKeys).toEqual(['old-1'])
    const failed = (await store.listAudit()).find((a) => a.kind === 'task.terminal_close_failed')
    expect(failed.detail.failed[0]).toMatchObject({ paneKey: 'old-1', reason: 'close boom' })
  })

  it('runner 无 closeTaskTerminals：退化为旧行为，不做关闭也不记终端审计', async () => {
    const { store, scheduler } = makeEnv() // 默认 fake runner 没有 closeTaskTerminals
    const [id] = await seedTasks(store, 1)
    await scheduler.tick()
    expect(await scheduler.handleAgentEvent({ taskId: id, state: 'error' })).toBe(true)
    expect((await store.getTask(id)).status).toBe('failed')
    const kinds = (await store.listAudit()).map((a) => a.kind)
    expect(kinds).not.toContain('task.terminals_closed')
    expect(kinds).not.toContain('task.terminal_close_failed')
  })
})

describe('G8 §8.4 派发成功后的记账失败不改判 launch_failed', () => {
  /**
   * 真机形状：runner.launch 已经成功、agent 正在跑，之后某类写库调用崩了（磁盘满 / SQL 变量上限 /
   * 连接被宿主回收）。这类失败原先和 launch 抛错共用一个 catch → 任务被改判 failed(launch_failed)，
   * 顺手把**刚起来的那条终端**关掉，看板还在说"派发失败"，实际 agent 被杀。
   */
  function makeBookkeepEnv({ breakMethods = [] } = {}) {
    let currentMs = BASE_MS
    const clock = () => currentMs
    const store = createFakeStore({ now: () => currentMs })
    /** 每批被关的 paneKeys —— 「有没有关掉本轮终端」只能从这里看。 */
    const closeCalls = []
    const calls = []
    let seq = 0
    let failuresLeft = 0
    let failureError = null
    const runner = {
      closeCalls,
      calls,
      failNextLaunch(error = new Error('spawn failed')) {
        failuresLeft = 1
        failureError = error
      },
      async launch(task) {
        calls.push('launch')
        seq += 1
        if (failuresLeft > 0) {
          failuresLeft -= 1
          throw failureError
        }
        return { runId: `run-${seq}`, paneKey: `pane-${task.id}-${seq}`, branch: 'fleet/x' }
      },
      async resume(task) {
        calls.push('resume')
        seq += 1
        return { runId: `run-${seq}`, paneKey: `pane-${task.id}-${seq}` }
      },
      async cancel() {
        calls.push('cancel')
      },
      async closeTaskTerminals(task, { paneKeys }) {
        closeCalls.push([...paneKeys])
        return { closed: [...paneKeys], failed: [] }
      }
    }
    for (const method of breakMethods) {
      if (typeof store[method] !== 'function') continue
      store[method] = async () => {
        throw new Error(`${method}: database is locked`)
      }
    }
    const scheduler = createFleetScheduler({ store, runner, clock, fs: createMemoryFs() })
    return { store, runner, scheduler, closeCalls, calls }
  }

  const failedReason = async (store, id) => {
    const row = await store.getTask(id)
    if (row.status !== 'failed') return null
    const last = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition' && e.payload?.to === 'failed')
      .at(-1)
    return last?.payload?.reason ?? null
  }

  it('首轮派发：appendAudit 抛错后任务仍 running，launched 已落库且不记 launch_failed', async () => {
    const { store, runner, scheduler } = makeBookkeepEnv({ breakMethods: ['appendAudit'] })
    const [id] = await seedTasks(store, 1)

    const summary = await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('running')
    expect(await failedReason(store, id)).toBeNull()
    expect((await store.listEvents(id)).filter((e) => e.kind === 'launched')).toHaveLength(1)
    expect(runner.calls).toEqual(['launch'])
    expect(summary).toMatchObject({ launched: 1, launchFailed: 0 })
  })

  it('第二轮派发：appendAudit 抛错不得关掉本轮刚起来的终端（旧实现连带 close 历史终端）', async () => {
    const { store, runner, scheduler } = makeBookkeepEnv({ breakMethods: ['appendAudit'] })
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 首轮：pane-<id>-1
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
    await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })

    const summary = await scheduler.tick() // 第二轮：launch 成功，launch 审计写不进

    expect((await store.getTask(id)).status).toBe('running')
    const newPane = `pane-${id}-2`
    const closed = runner.closeCalls.flat()
    expect(closed).not.toContain(newPane)
    // 历史终端该关的仍然关（隔离只针对"本轮已启动"的那条）
    expect(closed).toContain(`pane-${id}-1`)
    expect(summary).toMatchObject({ launched: 1, launchFailed: 0 })
  })

  it("appendEvent('launched') 抛错：仍算派发成功，不落 launch_failed 事件/审计", async () => {
    const { store, runner, scheduler } = makeBookkeepEnv({ breakMethods: ['appendEvent'] })
    const [id] = await seedTasks(store, 1)

    const summary = await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('running')
    expect(runner.calls).toEqual(['launch'])
    expect((await store.listAudit()).filter((a) => a.kind === 'launch_failed')).toHaveLength(0)
    const tos = (await store.listEvents(id))
      .filter((e) => e.kind === 'transition')
      .map((e) => e.payload.to)
    expect(tos).toEqual(['queued', 'running'])
    expect(summary).toMatchObject({ launched: 1, launchFailed: 0 })
  })

  it('setTaskWorktree 抛错：派发照旧成功，工作树元数据只是缺失（既有容错不回退）', async () => {
    const { store, runner, scheduler } = makeBookkeepEnv({ breakMethods: ['setTaskWorktree'] })
    const [id] = await seedTasks(store, 1)

    await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('running')
    expect(runner.calls).toEqual(['launch'])
    expect((await store.getTask(id)).branch ?? null).toBeNull()
  })

  it('真·runner.launch 抛错仍是 launch_failed，并按终态关掉历史终端（隔离没有放宽这条）', async () => {
    const { store, runner, scheduler } = makeBookkeepEnv()
    const [id] = await seedTasks(store, 1)
    await scheduler.tick() // 首轮终端 pane-<id>-1 还在跑
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
    await store.transitionTask(id, 'queued', { reason: 'answer_reuse', actor: 'user' })
    runner.failNextLaunch(new Error('spawn failed'))

    const summary = await scheduler.tick()

    expect(await failedReason(store, id)).toBe('launch_failed')
    expect(runner.closeCalls.flat()).toContain(`pane-${id}-1`)
    expect(summary).toMatchObject({ launched: 0, launchFailed: 1 })
  })
})

describe('入队审批与全链路 (F-102)', () => {
  it('pending_approval 不被调度；approve 后 queued→running 全链路 + 幂等创建', async () => {
    const { store, runner, scheduler } = makeEnv()
    const t = await store.createTask({
      title: 'x',
      prompt: 'y',
      projectId: 'p1',
      idempotencyKey: 'k1'
    })
    expect(t.status).toBe('pending_approval')

    await scheduler.tick()
    expect((await store.getTask(t.id)).status).toBe('pending_approval')
    expect(runner.calls).toHaveLength(0)
    expect((await store.countActive()).active).toBe(0)

    // 幂等：同 idempotencyKey 重复创建返回原任务（F-103）
    const again = await store.createTask({
      title: 'x',
      prompt: 'y',
      projectId: 'p1',
      idempotencyKey: 'k1'
    })
    expect(again.id).toBe(t.id)

    await store.transitionTask(t.id, 'queued', { reason: 'approve', actor: 'user' })
    await scheduler.tick()

    const row = await store.getTask(t.id)
    expect(row.status).toBe('running')
    expect(row.startedAt).not.toBeNull()
    const launched = (await store.listEvents(t.id)).find((e) => e.kind === 'launched')
    expect(launched?.payload?.runId).toBe('run-1')
    expect(launched?.payload?.paneKey).toBe(`pane-${t.id}`)
    expect((await store.countActive()).active).toBe(1)

    // 走完评审交付收尾
    await scheduler.handleAgentEvent({ taskId: t.id, state: 'review' })
    await store.transitionTask(t.id, 'done', { reason: 'approved', actor: 'user' })
    expect((await store.getTask(t.id)).finishedAt).not.toBeNull()
  })
})

describe('launch 失败收口', () => {
  it('launch 抛错 → 任务 failed + 审计有记录，其余任务继续补位', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [first, second] = await seedTasks(store, 2)
    runner.failNextLaunch(1, new Error('worktree 创建失败'))

    const summary = await scheduler.tick()
    expect(summary).toMatchObject({ launched: 1, launchFailed: 1 })

    const failedRow = await store.getTask(first)
    expect(failedRow.status).toBe('failed')
    expect(failedRow.finishedAt).not.toBeNull()
    const failTransition = (await store.listEvents(first)).find(
      (e) => e.kind === 'transition' && e.payload?.to === 'failed'
    )
    expect(failTransition?.payload?.reason).toBe('launch_failed')
    expect((await store.getTask(second)).status).toBe('running')

    const audits = await store.listAudit()
    expect(
      audits.some(
        (a) =>
          a.kind === 'launch_failed' &&
          a.detail?.taskId === first &&
          /worktree/.test(a.detail?.message ?? '')
      )
    ).toBe(true)

    // failed 任务不会被再次认领
    await scheduler.tick()
    expect((await store.getTask(first)).status).toBe('failed')
    expect(runner.calls).toHaveLength(2)
  })
})

describe('start/stop/dispose 定时器', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stop 后 tick 定时器不再触发', async () => {
    vi.useFakeTimers()
    const { store, runner, scheduler } = makeEnv()
    await seedTasks(store, 1)

    scheduler.start(50)
    await vi.advanceTimersByTimeAsync(120)
    expect(runner.calls).toHaveLength(1) // 定时器确实在驱动 tick

    scheduler.stop()
    const callsAtStop = runner.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(runner.calls).toHaveLength(callsAtStop)
    expect((await store.getTask('T-1')).status).toBe('running')
  })

  it('dispose 后 start 不再拉起定时器', async () => {
    vi.useFakeTimers()
    const { store, runner, scheduler } = makeEnv()
    await seedTasks(store, 1)

    scheduler.dispose()
    scheduler.start(50)
    await vi.advanceTimersByTimeAsync(500)
    expect(runner.calls).toHaveLength(0)
    expect((await store.countActive()).active).toBe(0)
  })
})

describe('F-206 答复续跑接线：认领 queued 后走 runner.resume', () => {
  /** 记录调用顺序的 runner；resume 可编程抛错（模拟宿主拒绝/无头底座）。 */
  function makeRunner({ resumeThrows = false } = {}) {
    const calls = []
    /**
     * resume 收到的入参投影（接线契约的可观测面）：scheduler 该把续跑定位三元组 + 答复正文
     * 合并进任务行传给 runner。`hasText` 区分「没带 text 键」与「带了空串」——后者会污染
     * runner 侧 `text ?? prompt` 的回退。
     */
    const resumeArgs = []
    /** launch 收到的复用入参（E6：超时轮该带着「复用哪个 workspace」下来）。 */
    const launchArgs = []
    return {
      calls,
      resumeArgs,
      launchArgs,
      async launch(task) {
        calls.push({ op: 'launch', taskId: task.id })
        launchArgs.push({
          id: task.id,
          reuseWorkspaceId: task.reuseWorkspaceId ?? null,
          prompt: task.prompt
        })
        return { runId: 'ws-new', paneKey: 'term-new' }
      },
      async resume(task) {
        calls.push({ op: 'resume', taskId: task.id })
        resumeArgs.push({
          id: task.id,
          agentKind: task.agentKind,
          prompt: task.prompt,
          hasText: 'text' in task,
          text: task.text ?? null,
          sessionId: task.sessionId ?? null,
          workspaceId: task.workspaceId ?? null,
          paneKey: task.paneKey ?? null
        })
        if (resumeThrows) throw new Error('runner.resume: 任务没有 sessionId 记录')
        return { runId: 'ws-old', paneKey: 'term-resumed' }
      },
      async cancel() {}
    }
  }

  /**
   * 造「续跑现场」：派发过（launched 带 sessionId）→ running → paused → queued。
   * @param {ReturnType<typeof createFakeStore>} store
   * @param {{ queueReason?: string|null, sessionId?: string|null }} [opts]
   *   queueReason=null 表示入队不带 reason（approve 首派等旧形状）；sessionId=null 表示 launched 不带 sessionId。
   */
  async function seedResumableTask(
    store,
    { queueReason = 'answered', sessionId = 'sess-1', agentKind = 'qoder' } = {}
  ) {
    const row = await store.createTask({
      title: '答复续跑任务',
      prompt: 'p',
      projectId: 'p1',
      agentKind
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
    await store.transitionTask(row.id, 'running', { reason: 'claim', actor: 'test' })
    await store.appendEvent(row.id, 'launched', {
      runId: 'ws-old',
      paneKey: 'term-old',
      ...(sessionId ? { sessionId } : {})
    })
    await store.transitionTask(row.id, 'paused', {
      reason: 'agent_waiting_input',
      actor: 'scheduler'
    })
    await store.transitionTask(row.id, 'queued', {
      ...(queueReason === null ? {} : { reason: queueReason }),
      actor: 'user'
    })
    return row.id
  }

  /**
   * 造「人工重试现场」（F-404 的 failed→queued，task-actions 落库形状逐字对齐）：
   * 派发过（launched 带 sessionId）→ running → failed(agent_error) → queued(resumed_by_user, detail.text)。
   * `text` 不传 = 纯 resume（不带答复）；传空串 = 脏数据，接线层必须当成没带。
   * @param {ReturnType<typeof createFakeStore>} store
   */
  async function seedRetryableTask(
    store,
    { text, sessionId = 'sess-9', agentKind = 'qoder' } = {}
  ) {
    const row = await store.createTask({
      title: '失败重试任务',
      prompt: '原任务提示词',
      projectId: 'p1',
      agentKind
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
    await store.transitionTask(row.id, 'running', { reason: 'claim', actor: 'test' })
    await store.appendEvent(row.id, 'launched', {
      runId: 'ws-old',
      paneKey: 'term-old',
      ...(sessionId ? { sessionId } : {})
    })
    await store.transitionTask(row.id, 'failed', { reason: 'agent_error', actor: 'scheduler' })
    await store.transitionTask(row.id, 'queued', {
      reason: 'resumed_by_user',
      actor: 'user',
      detail: { from: 'failed', ...(text === undefined ? {} : { text }) }
    })
    return row.id
  }

  it('无头任务续跑同样透传模型档位（默认 Efficient；config.headlessModel 覆盖跟随）', async () => {
    const first = makeEnv({ fs: createMemoryFs() })
    await seedResumableTask(first.store, { agentKind: 'qoder-cli' })
    await first.scheduler.tick()
    expect(first.runner.resumeModels).toEqual(['Efficient'])

    const second = makeEnv({ config: { headlessModel: 'Qwen4-Max' }, fs: createMemoryFs() })
    await seedResumableTask(second.store, { agentKind: 'qoder-cli' })
    await second.scheduler.tick()
    expect(second.runner.resumeModels).toEqual(['Qwen4-Max'])
  })

  it('D33：续跑沿用同一模型口径——脏值回落 Efficient，命令行不多出可执行片段', async () => {
    const env = makeEnv({
      config: { headlessModel: 'Efficient; Remove-Item -Recurse C:\\' },
      fs: createMemoryFs()
    })
    await seedResumableTask(env.store, { agentKind: 'qoder-cli' })
    await env.scheduler.tick()

    expect(env.runner.resumeModels).toEqual(['Efficient'])
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: '答复正文',
      resumeSessionId: 'sess-1',
      model: env.runner.resumeModels[0]
    })
    expect(command).toContain('-m Efficient')
    expect(command).not.toContain('Remove-Item')
    expect(command).not.toContain(';')
  })

  it('答复入队（answered）+ launched 带 sessionId：只调 resume 不调 launch', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store)

    const summary = await scheduler.tick()
    expect(runner.calls).toEqual([{ op: 'resume', taskId: id }])
    expect(summary).toMatchObject({ resumed: 1, launched: 0, launchFailed: 0 })
    // 任务照常占槽（claim 已置 running），不是停在队列里空转
    expect((await store.getTask(id)).status).toBe('running')
    const audits = (await store.listAudit()).map((a) => a.kind)
    expect(audits).toContain('resume')
    expect(audits).not.toContain('launch')
  })

  it('resume 成功后追加的 launched 保留 sessionId/runId 并换新 paneKey（下一次续跑判据不断链）', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store)

    await scheduler.tick()
    const launched = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(launched).toHaveLength(2)
    expect(launched[1].payload).toEqual({
      runId: 'ws-old',
      paneKey: 'term-resumed',
      sessionId: 'sess-1',
      // D84 锚点契约：续跑轮必须带 resumed 标记，runner/调度器据此把「观测到新会话」判成
      // 接不上原会话（而不是首轮那种合法补记）。见 runner-contract.mjs 文件头。
      resumed: true
    })
  })

  it('人工 resume 入队（resumed_by_user）同样续跑，不重开 worktree', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    await seedResumableTask(store, { queueReason: 'resumed_by_user' })

    await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume'])
  })

  it('launched 缺 sessionId：压根不调 resume（判据与 runner 同源），直接 launch', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store, { sessionId: null })

    const summary = await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['launch'])
    expect(summary).toMatchObject({ resumed: 0, launched: 1 })
    const audits = (await store.listAudit()).map((a) => a.kind)
    expect(audits).not.toContain('resume_fallback_launch')
  })

  it('resume 抛错：回退 launch 并记 audit resume_fallback_launch，任务不失败', async () => {
    const store = createFakeStore()
    const runner = makeRunner({ resumeThrows: true })
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store)

    const summary = await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume', 'launch'])
    expect(summary).toMatchObject({ resumed: 0, launched: 1, launchFailed: 0 })
    expect((await store.getTask(id)).status).toBe('running')
    const fallback = (await store.listAudit()).find((a) => a.kind === 'resume_fallback_launch')
    expect(fallback.detail.taskId).toBe(id)
    expect(fallback.detail.sessionId).toBe('sess-1')
    expect(fallback.detail.reason).toMatch(/sessionId/)
  })

  it('超时自动续跑（timeout_auto_resume）复用原工作树：有会话锚点就接回同一会话，不新建工作树', async () => {
    // 决议已变（E6 / PRD 28·29②），不是这条测试原先写错。旧断言是 `['launch']` 且不带任何复用
    // 入参——超时轮因此走 workspace.create，宿主撞名加 `-2`/`-3` 后缀另起一棵树，setTaskWorktree
    // 把库里唯一的树指针刷成新树，原树连同未提交改动一起变成孤儿（真机 agent-T-51-2/-51-3）。
    // 新契约：时间线里有会话锚点 → 走 runner.resume（同树同会话）；锚点缺失 → 带 reuseWorkspaceId
    // 的 launch（同树新会话）。两条都不许新建工作树，见下一条与再下一条。
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store, { queueReason: 'timeout_auto_resume' })

    const summary = await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume'])
    expect(runner.resumeArgs).toEqual([
      {
        id,
        agentKind: 'qoder',
        prompt: 'p',
        hasText: true,
        // 超时轮没有人工答复，用续跑指令顶上（无头 resume 必须有新一轮输入）
        text: AUTO_RESUME_CONTINUE_TEXT,
        sessionId: 'sess-1',
        workspaceId: 'ws-old',
        paneKey: 'term-old'
      }
    ])
    expect(summary).toMatchObject({ resumed: 1, launched: 0, launchFailed: 0 })
    expect((await store.getTask(id)).status).toBe('running')
    const launched = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(launched.at(-1).payload).toMatchObject({
      runId: 'ws-old',
      paneKey: 'term-resumed',
      worktreeReused: true,
      resumed: true
    })
    expect(await store.listAudit()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'resume_fallback_launch' })])
    )
  })

  it('超时轮 launched 没有 sessionId（无头首轮的真实形状）：不回退成新树，直接同树重开', async () => {
    // 承重：headless launch 的 sessionId 恒 null，锚点要等 headless_result 才补得上——
    // 会撞墙钟的那一轮恰恰常是没跑出 result 的那一轮。缺锚点只能降级「重开会话」，不能换树。
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store, {
      queueReason: 'timeout_auto_resume',
      sessionId: null
    })

    await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['launch'])
    expect(runner.launchArgs[0].reuseWorkspaceId).toBe('ws-old')
  })

  it('超时轮 resume 抛错：降级同树重开（记 auto_resume_reuse_degraded），仍不新建工作树', async () => {
    // 堵「静默回退」：旧代码 resume 抛错 → return false → 落回全量 launch = 又建一棵树。
    // 现在超时轮的回退目标是**同一棵树**，且审计名要说真话（这里没有 fallback 到 launch 建新树）。
    const store = createFakeStore()
    const runner = makeRunner({ resumeThrows: true })
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store, { queueReason: 'timeout_auto_resume' })

    const summary = await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume', 'launch'])
    expect(runner.launchArgs[0].reuseWorkspaceId).toBe('ws-old')
    expect((await store.getTask(id)).status).toBe('running')
    expect(summary).toMatchObject({ launched: 1, launchFailed: 0 })
    const audits = await store.listAudit()
    const degraded = audits.find((a) => a.kind === 'auto_resume_reuse_degraded')
    expect(degraded.detail).toMatchObject({
      taskId: id,
      sessionId: 'sess-1',
      workspaceId: 'ws-old'
    })
    // 旧审计名在这里是假的（并没有回落到「新建工作树的 launch」），不许再出现。
    expect(audits.map((a) => a.kind)).not.toContain('resume_fallback_launch')
  })

  it('超时轮不双计 resumedCount（入队时已 bump，resume 成功不再 bump）', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedResumableTask(store, { queueReason: 'timeout_auto_resume' })
    await store.bumpResumedCount(id) // enforceTimeouts 在入队那一刻做的那一次

    await scheduler.tick()
    expect((await store.getTask(id)).resumedCount).toBe(1)
  })

  it('首派（approved 入队）走 launch，不进续跑分支', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const row = await store.createTask({ title: '新任务', prompt: 'p', projectId: 'p1' })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'user' })

    await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['launch'])
  })

  it('runner 没有 resume 方法（旧 RunnerPort 实现）：照常 launch，不炸', async () => {
    const store = createFakeStore()
    const calls = []
    const scheduler = createFleetScheduler({
      store,
      runner: {
        async launch(task) {
          calls.push(task.id)
          return { runId: 'ws-a' }
        },
        async cancel() {}
      }
    })
    await seedResumableTask(store)
    const summary = await scheduler.tick()
    expect(calls).toHaveLength(1)
    expect(summary).toMatchObject({ launched: 1, resumed: 0 })
  })

  it('store.listEvents 抛错：判定失败退化为 launch，派发不受影响', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const boom = createFleetScheduler({
      store: Object.assign(store, {
        listEvents: async () => {
          throw new Error('时间线读不到')
        }
      }),
      runner
    })
    const id = await seedResumableTask(store)
    const summary = await boom.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['launch'])
    expect((await store.getTask(id)).status).toBe('running')
  })

  it('failed 人工重试（resumed_by_user + detail.text）：走 resume 并把正文传到 runner，不调 launch', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedRetryableTask(store, { text: '把 X 改成 Y 再跑' })

    const summary = await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume'])
    expect(summary).toMatchObject({ resumed: 1, launched: 0, launchFailed: 0 })
    // 契约形状：任务行 + sessionId/workspaceId/paneKey + text（无头分支据此拼 --resume 的新 prompt）
    expect(runner.resumeArgs).toEqual([
      {
        id,
        agentKind: 'qoder',
        prompt: '原任务提示词',
        hasText: true,
        text: '把 X 改成 Y 再跑',
        sessionId: 'sess-9',
        workspaceId: 'ws-old',
        paneKey: 'term-old'
      }
    ])
    expect((await store.getTask(id)).status).toBe('running')
  })

  it('纯 resume（detail 没有 text）：不带 text 键（空串会顶掉 runner 的 prompt 回退），prompt 原样传下去', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    await seedRetryableTask(store) // text 未给

    await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume'])
    expect(runner.resumeArgs[0].hasText).toBe(false)
    expect(runner.resumeArgs[0].text).toBeNull()
    expect(runner.resumeArgs[0].prompt).toBe('原任务提示词')
  })

  it('detail.text 是空串（脏落库）：等同没带答复，不传空串', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    await seedRetryableTask(store, { text: '' })

    await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume'])
    expect(runner.resumeArgs[0].hasText).toBe(false)
  })

  it('resume 成功才 +1 resumed_count（回退 launch 的那一次不加，一次派发只记一笔）', async () => {
    const store = createFakeStore()
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedRetryableTask(store, { text: '再来一轮' })
    expect((await store.getTask(id)).resumedCount).toBe(0)

    await scheduler.tick()
    expect((await store.getTask(id)).resumedCount).toBe(1)
    // 真机核对入口：audit('resume') 带上当轮计数，不用查库就能看出这是第几次续跑
    const resumeAudit = (await store.listAudit()).find((a) => a.kind === 'resume')
    expect(resumeAudit.detail).toMatchObject({ taskId: id, sessionId: 'sess-9', resumedCount: 1 })

    // 第二轮：failed → queued → resume，计数继续 +1（不是每 tick 无脑自增）
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
    await store.transitionTask(id, 'queued', {
      reason: 'resumed_by_user',
      actor: 'user',
      detail: { from: 'failed', text: '第三轮' }
    })
    await scheduler.tick()
    expect((await store.getTask(id)).resumedCount).toBe(2)
    expect(runner.calls.filter((c) => c.op === 'resume')).toHaveLength(2)
    expect(runner.calls.filter((c) => c.op === 'launch')).toHaveLength(0)
  })

  it('resume 抛错回退 launch：resumed_count 不动（失败的续跑不算一轮续跑）', async () => {
    const store = createFakeStore()
    const runner = makeRunner({ resumeThrows: true })
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedRetryableTask(store, { text: '再试' })

    const summary = await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume', 'launch'])
    expect(summary).toMatchObject({ resumed: 0, launched: 1 })
    expect((await store.getTask(id)).resumedCount).toBe(0)
  })

  it('store 没有 bumpResumedCount（旧替身）：续跑照常，只是不计数', async () => {
    const store = createFakeStore()
    delete store.bumpResumedCount
    const runner = makeRunner()
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedRetryableTask(store, { text: '再试' })

    const summary = await scheduler.tick()
    expect(summary).toMatchObject({ resumed: 1, launched: 0 })
    expect((await store.getTask(id)).status).toBe('running')
  })
})

/**
 * G8 §8.3：回落 launch 的那一轮必须保住 queued 的答复正文。
 * 旧口径里 detail.text 只由 planResumeDispatch 带进 runner.resume —— 一旦续跑判据不成立
 * （无会话锚点）或 runner 根本没 resume / resume 抛错，正文就随分岔一起丢掉，回落的那轮
 * launch 只带原始 brief：用户答过的内容 agent 再问一遍，白烧一轮。
 */
describe('G8 §8.3 回落 launch 保住 queued 答复', () => {
  /** launch 收到的提示词即「真正发出去的那份」；库里 tasks.prompt 必须仍是用户原文。 */
  function makeFallbackRunner({ withResume = true, resumeThrows = false } = {}) {
    const calls = []
    const launchArgs = []
    const runner = {
      calls,
      launchArgs,
      async launch(task) {
        calls.push('launch')
        launchArgs.push({
          id: task.id,
          prompt: task.prompt,
          promptFile: task.promptFile ?? null,
          reuseWorkspaceId: task.reuseWorkspaceId ?? null
        })
        return { runId: 'ws-new', paneKey: 'term-new' }
      },
      async cancel() {
        calls.push('cancel')
      }
    }
    if (withResume) {
      runner.resume = async () => {
        calls.push('resume')
        if (resumeThrows) throw new Error('runner.resume: 会话已被宿主回收')
        return { runId: 'ws-old', paneKey: 'term-resumed' }
      }
    }
    return runner
  }

  /** 人工重试现场（task-actions 落库形状）：launched 锚点可摘掉，用于造「续跑判据不成立」。 */
  async function seedAnswered(store, opts = {}) {
    const {
      text,
      sessionId = 'sess-9',
      queueReason = 'resumed_by_user',
      agentKind = 'qoder',
      prompt = '原任务提示词'
    } = opts
    const row = await store.createTask({
      title: '失败重试任务',
      prompt,
      projectId: 'p1',
      agentKind
    })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
    await store.transitionTask(row.id, 'running', { reason: 'claim', actor: 'test' })
    await store.appendEvent(row.id, 'launched', {
      runId: 'ws-old',
      paneKey: 'term-old',
      ...(sessionId ? { sessionId } : {})
    })
    await store.transitionTask(row.id, 'failed', { reason: 'agent_error', actor: 'scheduler' })
    await store.transitionTask(row.id, 'queued', {
      reason: queueReason,
      actor: 'user',
      detail: { from: 'failed', ...(text === undefined ? {} : { text }) }
    })
    return row.id
  }

  function fallbackEnv(runnerOpts, schedulerOpts = {}) {
    const store = createFakeStore()
    const runner = makeFallbackRunner(runnerOpts)
    const fs = createMemoryFs()
    const scheduler = createFleetScheduler({ store, runner, fs, ...schedulerOpts })
    return { store, runner, fs, scheduler }
  }

  it('runner 没有 resume（老宿主）：launch 提示词同时含原 brief 与答复，库里原文不动', async () => {
    const { store, runner, scheduler } = fallbackEnv({ withResume: false })
    const id = await seedAnswered(store, { text: '走 B 方案，别动迁移脚本' })

    await scheduler.tick()

    expect(runner.calls).toEqual(['launch'])
    const prompt = runner.launchArgs[0].prompt
    expect(prompt).toContain('原任务提示词')
    expect(prompt).toContain('走 B 方案，别动迁移脚本')
    // 收尾指令仍排在最后（答复拼在它之前，D83 的幂等前提不被破坏）
    expect(prompt.indexOf(FLEET_WRAP_UP_MARKER)).toBeGreaterThan(
      prompt.indexOf('走 B 方案，别动迁移脚本')
    )
    expect((await store.getTask(id)).prompt).toBe('原任务提示词')
  })

  it('有 resume 但无会话锚点（planResumeDispatch 返回 null）：答复照样跟到回落的 launch', async () => {
    const { store, runner, scheduler } = fallbackEnv()
    await seedAnswered(store, { text: '先只改 worker，前端下一轮', sessionId: null })

    await scheduler.tick()

    expect(runner.calls).toEqual(['launch'])
    expect(runner.launchArgs[0].prompt).toContain('先只改 worker，前端下一轮')
  })

  it('resume 抛错回退 launch：答复随新一轮下发，收尾指令不多拼一份', async () => {
    const { store, runner, scheduler } = fallbackEnv({ resumeThrows: true })
    await seedAnswered(store, { text: '按你上一轮列的第 2 条做' })

    await scheduler.tick()

    expect(runner.calls).toEqual(['resume', 'launch'])
    const prompt = runner.launchArgs[0].prompt
    expect(prompt).toContain('按你上一轮列的第 2 条做')
    expect(prompt.split(FLEET_WRAP_UP_MARKER)).toHaveLength(2)
  })

  it('answered 的文本没落 transition（既有注入通道）：等同没带答复，提示词与不续跑时逐字一致', async () => {
    const answered = fallbackEnv({ withResume: false })
    await seedAnswered(answered.store, { queueReason: 'answered' }) // detail 无 text
    await answered.scheduler.tick()

    const control = fallbackEnv({ withResume: false })
    await seedAnswered(control.store, { queueReason: 'approved' }) // 首次派发现场
    await control.scheduler.tick()

    expect(answered.runner.launchArgs[0].prompt).toBe(control.runner.launchArgs[0].prompt)
    expect(answered.runner.launchArgs[0].prompt).toBe('原任务提示词' + FLEET_WRAP_UP_DIRECTIVE)
  })

  it('无头文件通道（D22c）：合并后的正文写进提示词文件，答复不会因为走文件而丢', async () => {
    const { store, runner, fs, scheduler } = fallbackEnv({ withResume: false })
    await seedAnswered(store, { text: '附件里的第三点是答案', agentKind: 'qoder-cli' })

    await scheduler.tick()

    const promptFile = runner.launchArgs[0].promptFile
    expect(typeof promptFile).toBe('string')
    // 路径由调度器按任务 id 生成，从写入流水取内容（不猜宿主目录）
    const content = fs.calls.writeFile.find((c) => c.path === promptFile)?.text ?? ''
    expect(content).toContain('原任务提示词')
    expect(content).toContain('附件里的第三点是答案')
  })

  it('答复已在任务正文里（宿主合并过）：不重复拼第二份', async () => {
    const { store, runner, scheduler } = fallbackEnv({ withResume: false })
    await seedAnswered(store, {
      prompt: '原任务提示词\n用户答复：走 B 方案',
      text: '走 B 方案'
    })

    await scheduler.tick()

    expect(runner.launchArgs[0].prompt.split('走 B 方案')).toHaveLength(2)
  })
})

/**
 * E6（PRD 决议 28/29②）落地形状：超时自动续跑**复用原工作树**，但**不复用 run**——
 * 新一轮仍是新的墙钟起点、新的 DB run 行、新的 --max-turns 回合预算，resumedCount 语义不变。
 * 旧实现为了拿「干净计数」让宿主撞名新建 `-2`/`-3` 后缀的树（真机 fleet-agent/agent-T-51-2），
 * 代价是 setTaskWorktree 把库里唯一的树指针刷成新树、原树的未提交改动没人带走也没人清理。
 * 这里三条断言分别钉住：①没建新树（reuse 入参 + 指针 patch 次数）、②计数确实重新起算、
 * ③全程不出现破坏性 git 命令（真命令面在 worker/host/orca-runner.test.mjs 的 E6 段）。
 */
describe('E6 超时自动续跑：复用原工作树 + 计时重新起算（端到端）', () => {
  /** 返回真实形状工作树元数据的 runner；`reuse` 流水即「有没有新建工作树」的证据面。 */
  function e6Runner() {
    const reuse = []
    let seq = 0
    return {
      reuse,
      async launch(task) {
        seq += 1
        reuse.push(typeof task.reuseWorkspaceId === 'string' ? task.reuseWorkspaceId : null)
        return {
          // 真机上宿主撞名会在这里返回一个**新的** workspaceId；本 fake 如实照搬调度层的意图：
          // 给了 reuse 就是同一棵树（runId 不变），没给才是首派新建。
          runId: task.reuseWorkspaceId ?? 'ws-1',
          paneKey: `term-${seq}`,
          sessionId: null,
          branch: 'fleet-agent/agent-T-51',
          worktreeName: 'agent-T-51',
          worktreePath: 'C:\\wt\\agent-T-51',
          head: 'a163afde'
        }
      },
      async resume() {
        throw new Error('E6 超时轮（无会话锚点）不该走 resume——那会先抛错再回退，白烧一次判定')
      },
      async cancel() {}
    }
  }

  /** 计时/回合重新起算的观测面：fake store 没有 runs 表，按 claim 次数铺一条未收口 run 行。 */
  function withRunRows(store) {
    let round = 0
    const claim = store.claimNextQueued.bind(store)
    store.claimNextQueued = async (limits) => {
      const row = await claim(limits)
      if (row) round += 1
      return row
    }
    store.listRuns = async () => [{ runId: `run-${round}`, finishedAt: null }]
  }

  it('首轮建工作树、超时轮复用同一 workspace：指针不被覆盖、paneKey 换新的、run 换新的', async () => {
    let ms = BASE_MS
    const store = createFakeStore({ now: () => ms })
    withRunRows(store)
    const runner = e6Runner()
    const scheduler = createFleetScheduler({
      store,
      runner,
      clock: () => ms,
      config: { timeoutSec: 60, autoResumeMax: 1 }
    })
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    const first = await store.getTask(id)
    expect(runner.reuse).toEqual([null]) // 首派确实新建了工作树
    expect(first.worktreeName).toBe('agent-T-51')
    const firstStartedAt = Date.parse(first.startedAt)

    ms += 61_000
    const summary = await scheduler.tick() // 同 tick 内：超时入队 → 复用重开
    expect(summary).toMatchObject({ timeoutResumed: 1, launched: 1, launchFailed: 0 })
    const second = await store.getTask(id)

    // ① 复用：第二轮 launch 带 reuseWorkspaceId，且没有产生第二个 workspace
    expect(runner.reuse).toEqual([null, 'ws-1'])
    // ④ 指针守卫：复用轮一次都不写 setTaskWorktree（首轮那一次是唯一指针来源）
    expect((await store.worktreePatches()).map((p) => Object.keys(p.patch).sort())).toEqual([
      ['branch', 'worktreeName', 'worktreePath']
    ])
    expect(second.worktreeName).toBe('agent-T-51')
    expect(second.worktreePath).toBe('C:\\wt\\agent-T-51')
    expect(second.branch).toBe('fleet-agent/agent-T-51')
    // ② 墙钟 / run / 终端都重新起算——复用工作树不等于复用 run
    expect(Date.parse(second.startedAt)).toBe(ms)
    expect(Date.parse(second.startedAt)).toBeGreaterThan(firstStartedAt)
    const launched = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(launched.map((e) => e.runId)).toEqual(['run-1', 'run-2']) // DB run 行：两轮不同
    expect(launched.map((e) => e.payload.runId)).toEqual(['ws-1', 'ws-1']) // 工作树：两轮相同
    expect(launched.map((e) => e.payload.paneKey)).toEqual(['term-1', 'term-2'])
    expect(launched.at(-1).payload.worktreeReused).toBe(true)
    expect(launched[0].payload.worktreeReused).toBeUndefined()
    // resumedCount 语义不变：一轮超时只 +1（enforceTimeouts bump，复用轮不再 bump）
    expect(second.resumedCount).toBe(1)
  })

  it('连续两轮自动续跑都指着同一棵树：任务行的 worktree 指针不长出 -2/-3 后缀', async () => {
    let ms = BASE_MS
    const store = createFakeStore({ now: () => ms })
    const seen = []
    const runner = {
      async launch(task) {
        seen.push(task)
        return {
          runId: 'ws-1',
          paneKey: `term-${seen.length}`,
          worktreeName: 'agent-T-51',
          worktreePath: 'C:\\wt\\agent-T-51'
        }
      },
      async resume(task) {
        seen.push({ ...task, viaResume: true })
        return { runId: 'ws-1', paneKey: `term-${seen.length}` }
      },
      async cancel() {}
    }
    const scheduler = createFleetScheduler({
      store,
      runner,
      clock: () => ms,
      config: { timeoutSec: 60, autoResumeMax: 2 }
    })
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    for (let round = 0; round < 3; round += 1) {
      await scheduler.tick()
      ms += 61_000
    }
    // 三轮 = 首派 + 两次自动续跑；续跑轮一律指向首轮那棵树，没有任何一轮被刷成带后缀的新树
    expect(seen).toHaveLength(3)
    expect(seen[0].reuseWorkspaceId).toBeUndefined()
    expect(seen.slice(1).every((task) => (task.reuseWorkspaceId ?? 'ws-1') === 'ws-1')).toBe(true)
    const row = await store.getTask(id)
    expect(row.status).toBe('running')
    expect(row.worktreeName).toBe('agent-T-51')
    expect(row.worktreePath).toBe('C:\\wt\\agent-T-51')
    // 三轮里只有首派没带 reuseWorkspaceId（= 只有首派真的建了工作树）
    expect(seen.filter((task) => task.reuseWorkspaceId === undefined)).toHaveLength(1)
    // 未提交改动的纪律在调度层的体现：三轮里从没出现过 stash/checkout/restore/clean/reset 这类
    // 「动工作树」的入参（真命令面的同一断言在 worker/host/orca-runner.test.mjs 的 E6 段）。
    const gitVerbs = ['git stash', 'git checkout', 'git restore', 'git clean', 'git reset']
    const handed = JSON.stringify(
      seen.map((task) => ({
        reuseWorkspaceId: task.reuseWorkspaceId ?? null,
        workspaceId: task.workspaceId ?? null,
        text: task.text ?? null
      }))
    )
    for (const verb of gitVerbs) expect(handed).not.toContain(verb)
  })
})

describe('人工重试 × 熔断（F-306）相互作用', () => {
  function makeRunner() {
    const calls = []
    return {
      calls,
      async launch(task) {
        calls.push({ op: 'launch', taskId: task.id })
        return { runId: 'ws-new', paneKey: 'term-new' }
      },
      async resume(task) {
        calls.push({ op: 'resume', taskId: task.id, text: task.text ?? null })
        return { runId: 'ws-old', paneKey: 'term-resumed' }
      },
      async cancel() {}
    }
  }

  /** failed→queued 人工重试（落库形状与 task-actions 约定逐字一致）。 */
  async function retry(store, taskId, text) {
    await store.transitionTask(taskId, 'queued', {
      reason: 'resumed_by_user',
      actor: 'user',
      detail: { from: 'failed', ...(text ? { text } : {}) }
    })
  }

  it('countConsecutiveFailures：人工重试入队（resumed_by_user）不停表，连败跨轮累计', () => {
    const ev = (to, reason, actor = 'scheduler') => ({
      kind: 'transition',
      payload: { from: 'x', to, reason, actor }
    })
    expect(
      countConsecutiveFailures([
        ev('failed', 'agent_error'),
        ev('queued', 'resumed_by_user', 'user'),
        ev('running', 'claim'),
        ev('failed', 'agent_error')
      ])
    ).toBe(2)
    // answer（paused→queued）同样不停表
    expect(
      countConsecutiveFailures([
        ev('failed', 'timeout_final'),
        ev('queued', 'answered', 'user'),
        ev('failed', 'agent_error')
      ])
    ).toBe(2)
    // 熔断已通知过也不影响计数（通知只是去重标记，不是窗口重置）
    expect(
      circuitNotified([
        ev('failed', 'agent_error'),
        { kind: 'circuit_open', payload: null },
        ev('queued', 'resumed_by_user', 'user'),
        ev('running', 'claim')
      ])
    ).toBe(true)
  })

  it('连败攒到阈值记 circuit_open；此后人工重试仍被调度器照常派发（resume 带正文），熔断只挡自动续跑', async () => {
    let currentMs = BASE_MS
    const store = createFakeStore({ now: () => currentMs })
    const runner = makeRunner()
    // autoResumeMax 故意给足：本轮超时不续跑的唯一原因必须是熔断，不是预算耗尽
    const scheduler = createFleetScheduler({
      store,
      runner,
      clock: () => currentMs,
      config: { timeoutSec: 60, autoResumeMax: 9, circuitFailureLimit: 3 }
    })

    // seed：一次 agent_error（连败 1）+ 人工重试入队
    const id = await (async () => {
      const row = await store.createTask({
        title: '重试链',
        prompt: 'p',
        projectId: 'p1',
        agentKind: 'qoder'
      })
      await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
      await store.transitionTask(row.id, 'running', { reason: 'claim', actor: 'test' })
      await store.appendEvent(row.id, 'launched', {
        runId: 'ws-old',
        paneKey: 'term-old',
        sessionId: 'sess-9'
      })
      await store.transitionTask(row.id, 'failed', { reason: 'agent_error', actor: 'scheduler' })
      await retry(store, row.id, '第 2 轮答复')
      return row.id
    })()

    // 连败 2：人工重试 → resume → agent_error，然后再人工重试一次
    await scheduler.tick()
    expect(runner.calls.map((c) => c.op)).toEqual(['resume'])
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })
    await retry(store, id, '第 3 轮答复')
    // 连败 3 → 熔断打开
    await scheduler.tick()
    await scheduler.handleAgentEvent({ taskId: id, state: 'error' })

    const circuit = (await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')
    expect(circuit).toHaveLength(1)
    expect(circuit[0].payload).toMatchObject({ streak: 3, limit: 3, lastReason: 'agent_error' })
    expect(
      (await store.listInterventions()).filter((i) => i.taskId === id && i.kind === 'needs_you')
    ).toHaveLength(1)

    // 熔断打开后人工重试入口不被调度器阻挡：照样 claim、照样 resume（累计 3 次续跑）
    await retry(store, id, '第 4 轮答复')
    await scheduler.tick()
    expect(runner.calls.filter((c) => c.op === 'resume')).toHaveLength(3)
    expect(runner.calls.filter((c) => c.op === 'launch')).toHaveLength(0)
    expect(runner.calls.filter((c) => c.op === 'resume')[2].text).toBe('第 4 轮答复')
    const afterRetry = await store.getTask(id)
    expect(afterRetry.status).toBe('running')
    // 不重复记 needs_you（同一连败窗口只通知一次）
    expect((await store.listEvents(id)).filter((e) => e.kind === 'circuit_open')).toHaveLength(1)

    // 但这一轮超时不再自动续跑：直接 timeout_final，且没有 paused/queued 的自动续跑链
    currentMs += 61_000
    const summary = await scheduler.tick()
    expect(summary).toMatchObject({ timeoutFailed: 1, timeoutResumed: 0 })
    const kinds = (await store.listEvents(id)).map((e) => e.kind)
    expect(kinds).not.toContain('auto_resumed')
    expect(kinds).not.toContain('timeout')
    expect(kinds.filter((k) => k === 'timeout_final')).toHaveLength(1)
    expect((await store.getTask(id)).status).toBe('failed')
  })
})

describe('planResumeDispatch（F-206 续跑判据，纯函数）', () => {
  const launched = (sessionId) => ({
    kind: 'launched',
    payload: { runId: 'ws-1', paneKey: 'term-1', ...(sessionId ? { sessionId } : {}) }
  })
  const toQueued = (reason) => ({
    kind: 'transition',
    payload: { from: 'paused', to: 'queued', reason }
  })

  it('RESUME_QUEUE_REASONS 含人工续跑与超时自动续跑，仍不含 approved（那是首派）', () => {
    // 决议已变（E6 / PRD 28·29②）：旧集合只有人工两来源，超时轮被刻意留在外面（另起一棵干净树
    // 去换新的墙钟/turn 计数）。E6 保留「干净计数」这个诉求、推翻「另起一棵树」这个手段，
    // 所以 timeout_auto_resume 进闸；approved 是派发批准、从没跑起来过，时间线里没有 launched，
    // 不属于续跑来源——这条边界不随 E6 扩大解释。
    expect([...RESUME_QUEUE_REASONS].sort()).toEqual([
      'answered',
      'resumed_by_user',
      'timeout_auto_resume'
    ])
    expect(RESUME_QUEUE_REASONS).not.toContain('approved')
  })

  it('answered + sessionId → 返回 { sessionId, workspaceId, paneKey, text }（answered 不带正文 → text: null）', () => {
    expect(planResumeDispatch([launched('s9'), toQueued('answered')])).toEqual({
      sessionId: 's9',
      workspaceId: 'ws-1',
      paneKey: 'term-1',
      text: null
    })
  })

  it('人工重试的答复正文从 queued transition 的 detail.text 带出（F-404 failed→queued）', () => {
    expect(
      planResumeDispatch([
        launched('s9'),
        {
          kind: 'transition',
          payload: {
            from: 'failed',
            to: 'queued',
            reason: 'resumed_by_user',
            actor: 'user',
            detail: { from: 'failed', text: '把 X 改成 Y 再跑' }
          }
        }
      ])
    ).toEqual({ sessionId: 's9', workspaceId: 'ws-1', paneKey: 'term-1', text: '把 X 改成 Y 再跑' })
  })

  it('detail 缺失 / detail.text 空串或非字符串 / 空白串以外的脏值 → text: null（判定本身仍续跑）', () => {
    const retry = (detail) => ({
      kind: 'transition',
      payload: { from: 'failed', to: 'queued', reason: 'resumed_by_user', actor: 'user', detail }
    })
    const base = { sessionId: 's9', workspaceId: 'ws-1', paneKey: 'term-1' }
    expect(planResumeDispatch([launched('s9'), retry(undefined)])).toEqual({ ...base, text: null })
    expect(planResumeDispatch([launched('s9'), retry(null)])).toEqual({ ...base, text: null })
    expect(planResumeDispatch([launched('s9'), retry({})])).toEqual({ ...base, text: null })
    // 空串会被无头分支当成「新答复」拼进命令行，必须归 null 让 runner 回退任务 prompt
    expect(planResumeDispatch([launched('s9'), retry({ text: '' })])).toEqual({
      ...base,
      text: null
    })
    expect(planResumeDispatch([launched('s9'), retry({ text: 42 })])).toEqual({
      ...base,
      text: null
    })
    expect(planResumeDispatch([launched('s9'), retry('答复字符串')])).toEqual({
      ...base,
      text: null
    })
    expect(planResumeDispatch([launched('s9'), retry({ text: '再来一轮' })])).toEqual({
      ...base,
      text: '再来一轮'
    })
  })

  it('脏时间线（null 元素 / payload 非对象 / detail 非对象）不炸', () => {
    expect(
      planResumeDispatch([
        null,
        { kind: 'launched', payload: undefined },
        launched('s9'),
        { kind: 'transition', payload: null },
        { kind: 'transition', payload: { to: 'queued', reason: 'resumed_by_user', detail: ['x'] } }
      ])
    ).toEqual({ sessionId: 's9', workspaceId: 'ws-1', paneKey: 'term-1', text: null })
  })

  it('看最后一条入队 reason：answered 之后又被 timeout 入队 → 按超时轮复用（auto 计划）', () => {
    // 决议已变：旧断言是 toBeNull()（超时轮不进复用通道）。现在读的是**最后一条**入队 reason，
    // 它确实是 timeout_auto_resume → 该复用首轮那棵树；会话锚点还在就一并接回，所以 auto 为真
    // 且 sessionId 照旧带出。
    expect(
      planResumeDispatch([
        launched('s9'),
        toQueued('answered'),
        { kind: 'transition', payload: { to: 'running' } },
        toQueued('timeout_auto_resume')
      ])
    ).toEqual({
      sessionId: 's9',
      workspaceId: 'ws-1',
      paneKey: 'term-1',
      text: null,
      auto: true
    })
  })

  it('超时轮看的是工作树不是会话锚点：无 sessionId + 有 runId → auto 计划（sessionId: null）', () => {
    // 无头首轮 launch 的 sessionId 恒 null（真 id 要等 headless_result 回流才补），
    // 按旧判据这里必然 null → 落回 workspace.create 新建工作树。E6 后判据换成 workspaceId。
    expect(planResumeDispatch([launched(), toQueued('timeout_auto_resume')])).toEqual({
      sessionId: null,
      workspaceId: 'ws-1',
      paneKey: 'term-1',
      text: null,
      auto: true
    })
  })

  it('超时轮的会话锚点被判死（sessionLost）：只弃会话，树照旧复用', () => {
    expect(
      planResumeDispatch([
        { kind: 'launched', payload: { runId: 'ws-1', paneKey: 'term-1', sessionLost: true } },
        toQueued('timeout_auto_resume')
      ])
    ).toEqual({ sessionId: null, workspaceId: 'ws-1', paneKey: 'term-1', text: null, auto: true })
  })

  it('超时轮但时间线没有 launched（首轮派发没落库）→ null：无树可复用，交回首派 launch', () => {
    expect(planResumeDispatch([toQueued('timeout_auto_resume')])).toBeNull()
    // launched 在但 runId 缺失/空串：同样没有可复用的 workspace
    expect(
      planResumeDispatch([
        { kind: 'launched', payload: { paneKey: 'term-1' } },
        toQueued('timeout_auto_resume')
      ])
    ).toBeNull()
    expect(
      planResumeDispatch([
        { kind: 'launched', payload: { runId: '', paneKey: 'term-1' } },
        toQueued('timeout_auto_resume')
      ])
    ).toBeNull()
  })

  it('人工续跑仍要求会话锚点（E6 没放宽这条）：answered / resumed_by_user 缺 sessionId → null', () => {
    expect(planResumeDispatch([launched(), toQueued('answered')])).toBeNull()
    expect(planResumeDispatch([launched(), toQueued('resumed_by_user')])).toBeNull()
    expect(
      planResumeDispatch([
        { kind: 'launched', payload: { runId: 'ws-1', sessionLost: true } },
        toQueued('resumed_by_user')
      ])
    ).toBeNull()
  })

  it('非续跑 reason / reason 缺失 / 没有入队事件 → null', () => {
    expect(planResumeDispatch([launched('s9'), toQueued('approved')])).toBeNull()
    expect(
      planResumeDispatch([launched('s9'), { kind: 'transition', payload: { to: 'queued' } }])
    ).toBeNull()
    expect(planResumeDispatch([launched('s9')])).toBeNull()
    expect(planResumeDispatch([])).toBeNull()
    expect(planResumeDispatch(null)).toBeNull()
  })

  it('只看最后一条 launched：它没 sessionId 就不续跑（即使更早的 launched 带 sessionId）', () => {
    expect(planResumeDispatch([launched('s9'), launched(), toQueued('answered')])).toBeNull()
  })

  it('payload 为 null 的事件不炸（脏时间线）', () => {
    expect(
      planResumeDispatch([{ kind: 'launched', payload: null }, toQueued('answered')])
    ).toBeNull()
  })
})

describe('F-303 TUI usage 回流（runner.pollUsage 差分入账）', () => {
  /** 最小 runner：usage 观测值可编程；pollUsage 可整体替换（抛错场景）。 */
  function usageRunner({ tokens = () => 1200, pollUsage } = {}) {
    return {
      async launch() {
        return { runId: 'ws-u', paneKey: 'term-u' }
      },
      async resume() {
        return { runId: 'ws-u' }
      },
      async cancel() {},
      async pollUsage() {
        if (pollUsage) return pollUsage()
        return [{ taskId: 'T-1', tokens: tokens() }]
      }
    }
  }

  /** 种一个 running 任务（不经派发分支，隔离 usage 逻辑）。 */
  async function seedRunning(store) {
    const row = await store.createTask({ title: 'u', prompt: 'p', projectId: 'p1' })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
    await store.transitionTask(row.id, 'running', { reason: 'claim', actor: 'test' })
    return row.id
  }

  it('两轮观测 1200 → 1300：入账 1200 再 100，累计 1300（不是 2500 的重复累加）', async () => {
    const store = createFakeStore()
    let observed = 1200
    const scheduler = createFleetScheduler({
      store,
      runner: usageRunner({ tokens: () => observed })
    })
    const id = await seedRunning(store)

    const first = await scheduler.tick()
    expect(first.usageIngested).toBe(1)
    expect(await store.getUsage(id)).toEqual({ turns: null, tokens: 1200 })

    observed = 1300
    const second = await scheduler.tick()
    expect(second.usageIngested).toBe(1)
    expect(await store.getUsage(id)).toEqual({ turns: null, tokens: 1300 })
  })

  it('观测值不变 → 本轮不入账（水位线挡住重复计数）', async () => {
    const store = createFakeStore()
    const scheduler = createFleetScheduler({ store, runner: usageRunner({ tokens: () => 900 }) })
    const id = await seedRunning(store)
    await scheduler.tick()
    const summary = await scheduler.tick()
    expect(summary.usageIngested).toBe(0)
    expect((await store.getUsage(id)).tokens).toBe(900)
  })

  it('观测值变小（会话历史被裁剪）→ 不倒扣、不虚高', async () => {
    const store = createFakeStore()
    let observed = 1000
    const scheduler = createFleetScheduler({
      store,
      runner: usageRunner({ tokens: () => observed })
    })
    const id = await seedRunning(store)
    await scheduler.tick()
    observed = 400
    const summary = await scheduler.tick()
    expect(summary.usageIngested).toBe(0)
    expect((await store.getUsage(id)).tokens).toBe(1000)
  })

  it('只传 tokens 不动 turns：TUI 通道不伪造回合数（turns 归 hooks 的 F-302 计数）', async () => {
    const store = createFakeStore()
    const seen = []
    const originalUpdateUsage = store.updateUsage.bind(store)
    store.updateUsage = async (taskId, usage) => {
      seen.push({ taskId, usage })
      return originalUpdateUsage(taskId, usage)
    }
    const scheduler = createFleetScheduler({ store, runner: usageRunner({ tokens: () => 500 }) })
    await seedRunning(store)
    await scheduler.tick()
    expect(seen).toEqual([{ taskId: 'T-1', usage: { tokens: 500 } }])
  })

  it('runner 没实现 pollUsage（旧 RunnerPort / makeEnv 的 fake runner）：tick 照常', async () => {
    const { store, scheduler } = makeEnv()
    await seedTasks(store, 1)
    const summary = await scheduler.tick()
    expect(summary.usageIngested).toBe(0)
    expect(summary.launched).toBe(1)
  })

  it('宿主不支持会话历史（unsupported code）：静默跳过 + audit 恰好一次，两轮 tick 不刷屏', async () => {
    const store = createFakeStore()
    const runner = usageRunner({
      pollUsage: async () => {
        const error = new Error('runner.pollUsage: 宿主 host.has("agent.listSessions")=false')
        error.code = RUNNER_USAGE_UNSUPPORTED
        throw error
      }
    })
    const scheduler = createFleetScheduler({ store, runner })
    await seedRunning(store)

    await scheduler.tick()
    await scheduler.tick()
    const audits = (await store.listAudit()).filter((a) => a.kind === 'usage.tui_unavailable')
    expect(audits).toHaveLength(1)
    expect(audits[0].detail.reason).toMatch(/agent\.listSessions/)
  })

  it('瞬态抛错（非 unsupported code）：不记 audit，留待下轮重试', async () => {
    const store = createFakeStore()
    let poll = 0
    const runner = usageRunner({
      pollUsage: async () => {
        poll += 1
        if (poll === 1) throw new Error('host call 忙')
        return [{ taskId: 'T-1', tokens: 700 }]
      }
    })
    const scheduler = createFleetScheduler({ store, runner })
    const id = await seedRunning(store)
    await scheduler.tick()
    expect(
      (await store.listAudit()).filter((a) => a.kind === 'usage.tui_unavailable')
    ).toHaveLength(0)
    await scheduler.tick()
    expect((await store.getUsage(id)).tokens).toBe(700)
  })

  it('store 没有 getUsage（拿不到水位线）：整条通道跳过，绝不按观测值全额刷账', async () => {
    const store = createFakeStore()
    delete store.getUsage
    const updates = []
    const originalUpdateUsage = store.updateUsage.bind(store)
    store.updateUsage = async (taskId, usage) => {
      updates.push(usage)
      return originalUpdateUsage(taskId, usage)
    }
    const scheduler = createFleetScheduler({ store, runner: usageRunner({ tokens: () => 1200 }) })
    await seedRunning(store)
    const summary = await scheduler.tick()
    expect(summary.usageIngested).toBe(0)
    expect(updates).toHaveLength(0)
  })

  it('同一轮既补位派发又入账 usage（两条通道互不干扰）', async () => {
    const store = createFakeStore()
    const row = await store.createTask({ title: 'q', prompt: 'p', projectId: 'p1' })
    await store.transitionTask(row.id, 'queued', { reason: 'approved', actor: 'test' })
    const scheduler = createFleetScheduler({
      store,
      runner: {
        async launch() {
          return { runId: 'ws-1', paneKey: 'term-1' }
        },
        async resume() {
          return { runId: 'ws-1' }
        },
        async cancel() {},
        async pollUsage() {
          return [{ taskId: row.id, tokens: 320 }]
        }
      }
    })
    const summary = await scheduler.tick()
    expect(summary).toMatchObject({ launched: 1, usageIngested: 1 })
    expect((await store.getUsage(row.id)).tokens).toBe(320)
  })
})

describe('D22 派发失败检测（B）', () => {
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)
  const transitionOf = async (store, id, reason) =>
    (await store.listEvents(id)).find(
      (e) => e.kind === 'transition' && e.payload?.reason === reason
    )

  it('探针命中 → 任务转 failed(dispatch_failed)，记审计 + needs_you，证据随审计落库', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { projectId: 'pd1', agentKind: 'qoder-cli' })
    await scheduler.tick() // 正常派发：running + launched
    expect((await store.getTask(id)).status).toBe('running')
    const launchedPane = (await store.listEvents(id)).find((e) => e.kind === 'launched')?.payload
      ?.paneKey
    expect(launchedPane).toBe(`pane-${id}`)

    runner.setDispatchFailures([
      {
        taskId: id,
        paneKey: launchedPane,
        reason: 'cli_error',
        matched: ['unknown option'],
        excerpt: 'qodercli: unknown option `--hard`'
      }
    ])
    const summary = await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('failed')
    expect(await transitionOf(store, id, 'dispatch_failed')).toBeTruthy()
    const audit = await auditOf(store, DISPATCH_FAILURE_AUDIT_KIND)
    expect(audit).toHaveLength(1)
    expect(audit[0].detail).toMatchObject({
      taskId: id,
      paneKey: launchedPane,
      reason: 'cli_error',
      excerpt: 'qodercli: unknown option `--hard`'
    })
    // 自动续跑不重试同一派发失败：终态 + 审计显式声明
    expect(audit[0].detail.autoResumeSuppressed).toBe(true)
    const interventions = await store.listInterventions()
    expect(
      interventions.some(
        (i) => i.taskId === id && i.kind === 'needs_you' && i.detail?.reason === 'dispatch_failed'
      )
    ).toBe(true)
    expect(summary.dispatchFailed).toBe(1)

    // 再次 tick 不重复迁移（已是终态，不在 running 列表）
    await scheduler.tick()
    expect(await auditOf(store, DISPATCH_FAILURE_AUDIT_KIND)).toHaveLength(1)
  })

  it('探针没有命中（返回空）→ 保持 running，不记派发失败审计', async () => {
    const { store, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')
    expect(await auditOf(store, DISPATCH_FAILURE_AUDIT_KIND)).toHaveLength(0)
  })

  it('runner 未实现 pollDispatchFailures（旧 fake）→ 不影响派发', async () => {
    const { store } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    const scheduler = createFleetScheduler({
      store,
      runner: {
        async launch() {
          return { runId: 'ws-1', paneKey: 'term-1' }
        },
        async resume() {
          return { runId: 'ws-1' }
        },
        async cancel() {}
      },
      fs: createMemoryFs()
    })
    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')
  })

  it('探针抛错 → 吞掉，不误判（任务仍 running）', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    runner.pollDispatchFailures = async () => {
      throw new Error('probe boom')
    }
    await scheduler.tick()
    expect((await store.getTask(id)).status).toBe('running')
    expect(await auditOf(store, DISPATCH_FAILURE_AUDIT_KIND)).toHaveLength(0)
  })

  it('D29：dispatchFailureWindowMs 配 0 → 不调探针、不迁 failed', async () => {
    const { store, runner, scheduler } = makeEnv({ config: { dispatchFailureWindowMs: 0 } })
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    const probe = vi.fn(async () => [
      {
        taskId: id,
        paneKey: `pane-${id}`,
        reason: 'cli_error',
        matched: ['unknown option'],
        excerpt: "error: unknown option '--hard'"
      }
    ])
    runner.pollDispatchFailures = probe
    const summary = await scheduler.tick()
    expect(probe).not.toHaveBeenCalled()
    expect((await store.getTask(id)).status).toBe('running')
    expect(summary.dispatchFailed).toBe(0)
    expect(await auditOf(store, DISPATCH_FAILURE_AUDIT_KIND)).toHaveLength(0)
  })
})

/**
 * D84：runner 的「terminal.read 连续若干 tick 读不到 + launched 之后零 agent 事件」候选，在调度器
 * 这一侧必须变成**看得见的处置**——真机 T-126 是 40 分钟一个 running、零解释。
 */
describe('D84 终端失联判死收口（terminal_gone）', () => {
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)
  const transitionOf = async (store, id, reason) =>
    (await store.listEvents(id)).find(
      (e) => e.kind === 'transition' && e.payload?.reason === reason
    )

  it('候选命中 → failed(terminal_gone) + 审计带依据与阈值 + needs_you + 关终端，一次收口不重复', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { projectId: 'pd1', agentKind: 'qoder-cli' })
    await scheduler.tick() // 正常派发：running + launched
    const paneKey = `pane-${id}`
    const closed = []
    runner.closeTaskTerminals = async (task, { paneKeys }) => {
      closed.push({ taskId: task.id, paneKeys })
      return { closed: paneKeys, failed: [] }
    }
    runner.setGoneTerminals([{ taskId: id, paneKey, consecutiveReadFailures: 6, tickThreshold: 6 }])
    const summary = await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('failed')
    const transition = await transitionOf(store, id, TERMINAL_GONE_REASON)
    expect(transition).toBeTruthy()
    // reason 里点名依据（看板/事后解释要能看出是基础设施死亡，不是 agent 跑砸）。
    expect(transition.payload.detail).toMatchObject({
      paneKey,
      consecutiveReadFailures: 6,
      tickThreshold: 6
    })
    expect(transition.payload.detail.basis).toContain('连续 6 个 tick')
    const audit = await auditOf(store, TERMINAL_GONE_AUDIT_KIND)
    expect(audit).toHaveLength(1)
    expect(audit[0].detail).toMatchObject({
      taskId: id,
      paneKey,
      consecutiveReadFailures: 6,
      tickThreshold: 6
    })
    const interventions = await store.listInterventions()
    expect(
      interventions.some(
        (i) =>
          i.taskId === id && i.kind === 'needs_you' && i.detail?.reason === TERMINAL_GONE_REASON
      )
    ).toBe(true)
    expect(closed).toEqual([{ taskId: id, paneKeys: [paneKey] }])
    expect(summary.terminalGone).toBe(1)

    // 已是终态：探针仍报候选也不重复迁移、不重复记账（与 dispatch_failed 同口径）。
    const summary2 = await scheduler.tick()
    expect(await auditOf(store, TERMINAL_GONE_AUDIT_KIND)).toHaveLength(1)
    expect(summary2.terminalGone).toBe(0)
  })

  it('先于墙钟收口：terminal_gone 之后 enforceTimeouts 不再叠加 timeout 迁移', async () => {
    const { store, runner, scheduler, advance } = makeEnv({ config: { timeoutSec: 1800 } })
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    runner.setGoneTerminals([{ taskId: id, paneKey: `pane-${id}`, consecutiveReadFailures: 6 }])
    const summary = await scheduler.tick()
    expect(summary.terminalGone).toBe(1)
    // 墙钟早就过够（推进 1 小时）也不会二次收口：running 过滤已把它排除。
    advance(3_600_000)
    const later = await scheduler.tick()
    expect(later.timeoutFailed).toBe(0)
    expect(later.timeoutResumed).toBe(0)
    expect(
      (await store.listEvents(id)).filter((e) => e.payload?.reason === 'timeout_final')
    ).toEqual([])
  })

  it('候选里的脏数据 / 已非 running 的任务：一个都不动', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    await store.transitionTask(id, 'wait_review', { actor: 'agent' }) // 别的通道抢先收口
    runner.setGoneTerminals([
      { taskId: id, paneKey: 'pane-1', consecutiveReadFailures: 9 },
      { taskId: '', paneKey: 'pane-x' },
      { taskId: 'T-不存在', paneKey: 'pane-y', consecutiveReadFailures: 7 },
      null
    ])
    const summary = await scheduler.tick()
    expect(summary.terminalGone).toBe(0)
    expect(await auditOf(store, TERMINAL_GONE_AUDIT_KIND)).toHaveLength(0)
    expect((await store.getTask(id)).status).toBe('wait_review')
  })

  it('runner 未实现 pollGoneTerminals / 探针抛错 → 派发与其余护栏照常（tick 不因它崩）', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    delete runner.pollGoneTerminals
    const summary = await scheduler.tick()
    expect(summary.launched).toBe(1)
    expect((await store.getTask(id)).status).toBe('running')

    runner.pollGoneTerminals = async () => {
      throw new Error('探针炸了')
    }
    await expect(scheduler.tick()).resolves.toMatchObject({ terminalGone: 0 })
    expect((await store.getTask(id)).status).toBe('running')
  })

  it('planResumeDispatch：被标 sessionLost 的 launched 绝不当锚点（退回首轮 launch，不续尸体）', () => {
    const queue = { kind: 'transition', payload: { to: 'queued', reason: 'answered' } }
    const good = { kind: 'launched', payload: { sessionId: 'sess-1', runId: 'ws-1' } }
    expect(planResumeDispatch([queue, good])).toEqual({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      paneKey: null,
      text: null
    })
    // 最后一条 launched 是「续跑没接上」的那条（runner 摘掉 sessionId 后补记的形状）：
    expect(
      planResumeDispatch([queue, good, { kind: 'launched', payload: { sessionLost: true } }])
    ).toBeNull()
    // 即便它还带着 sessionId 也不能用（判据先看标记，标记优先于值）。
    expect(
      planResumeDispatch([
        queue,
        { kind: 'launched', payload: { sessionId: 'corpse', sessionLost: true } }
      ])
    ).toBeNull()
  })

  it('captureHeadlessSessionId 第二道闸：续跑轮（resumed:true）的新会话 id 不补记、不刷锚点', async () => {
    const store = createFakeStore()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    let poll = 0
    const scheduler = createFleetScheduler({
      store,
      runner: {
        async launch() {
          return { runId: 'ws-r', paneKey: 'term-r' }
        },
        async resume() {
          return { runId: 'ws-r', paneKey: 'term-r' }
        },
        async cancel() {},
        async pollEvents() {
          poll += 1
          if (poll < 3) return []
          return [
            {
              taskId: id,
              events: [{ kind: 'result', is_error: false, numTurns: 0, sessionId: 'corpse-1' }]
            }
          ]
        }
      }
    })
    await scheduler.tick() // 首轮派发 → launched（sessionId: null）
    // 手工造「续跑轮已 launched、锚点为 sess-live」的现场（resumeClaimed 写的正是这个形状）。
    await store.appendEvent(id, 'launched', {
      runId: 'ws-r',
      paneKey: 'term-r',
      sessionId: 'sess-live',
      resumed: true
    })
    await scheduler.tick() // 空批（现场留在最后一条 launched 上）
    await scheduler.tick() // 尸体会话回流
    const launched = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(launched).toHaveLength(2)
    expect(launched[1].payload).toMatchObject({ sessionId: 'sess-live', resumed: true })
    expect(launched.some((e) => e.payload?.sessionId === 'corpse-1')).toBe(false)
    // 于是下一轮的续跑判据读到的仍是活会话，不是 0-turn 尸体。
    await store.transitionTask(id, 'queued', { reason: 'answered', actor: 'user' })
    expect(planResumeDispatch(await store.listEvents(id))).toMatchObject({
      sessionId: 'sess-live'
    })
  })

  it('captureHeadlessSessionId 锚点单向化：首轮锚点写定后的第二个会话 id 不再补记（displaced）', async () => {
    const store = createFakeStore()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    let poll = 0
    const scheduler = createFleetScheduler({
      store,
      runner: {
        async launch() {
          return { runId: 'ws-1', paneKey: 'term-1' }
        },
        async cancel() {},
        async pollEvents() {
          poll += 1
          // tick 1 只派发（锚点还是 sessionId:null 的 launched）；tick 2 回内层 agent 级会话
          // （合法补记）；tick 3 回外层进程级会话——真机 T-135 就是这条把锚点顶掉的。
          if (poll === 2)
            return [
              {
                taskId: id,
                events: [{ kind: 'result', is_error: false, numTurns: 3, sessionId: 'sess-inner' }]
              }
            ]
          if (poll === 3)
            return [
              {
                taskId: id,
                events: [{ kind: 'result', is_error: false, numTurns: 3, sessionId: 'sess-outer' }]
              }
            ]
          return []
        }
      }
    })
    await scheduler.tick() // 首轮派发 → launched（sessionId: null，非续跑轮）
    await scheduler.tick() // sess-inner → 合法首次补记（就地更新首轮那条，不插第二条）
    const filled = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(filled).toHaveLength(1)
    expect(filled[0].payload.sessionId).toBe('sess-inner')
    await scheduler.tick() // sess-outer → 锚点已写定，一条都不许追加
    const launched = (await store.listEvents(id)).filter((e) => e.kind === 'launched')
    expect(launched).toHaveLength(1)
    expect(launched.every((e) => e.payload?.sessionId !== 'sess-outer')).toBe(true)
    // 续跑判据读到的仍是第一个 id。
    await store.transitionTask(id, 'queued', { reason: 'answered', actor: 'user' })
    expect(planResumeDispatch(await store.listEvents(id))).toMatchObject({
      sessionId: 'sess-inner'
    })
  })
})

/**
 * D84 空转正（任务 4）：runner 的「terminal.read 读得通、但一轮下来什么都没吐」候选，
 * 必须与 terminal_gone 一样在分钟级收口，而不是等 2700s 墙钟。判据单点在 runner，
 * 这里验的是调度器侧的处置形状（迁移/审计/干预/关终端）。
 */
describe('D84 空转正判死收口（empty_spin）', () => {
  const auditOf = async (store, kind) => (await store.listAudit()).filter((a) => a.kind === kind)
  const transitionOf = async (store, id, reason) =>
    (await store.listEvents(id)).find(
      (e) => e.kind === 'transition' && e.payload?.reason === reason
    )

  it('候选命中 → failed(empty_spin) + 审计带依据与阈值 + needs_you + 关终端，一次收口不重复', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { projectId: 'pd1', agentKind: 'qoder-cli' })
    await scheduler.tick() // 正常派发：running + launched
    const paneKey = `pane-${id}`
    const closed = []
    runner.closeTaskTerminals = async (task, { paneKeys }) => {
      closed.push({ taskId: task.id, paneKeys })
      return { closed: paneKeys, failed: [] }
    }
    runner.setEmptySpins([
      { taskId: id, paneKey, quietTicks: 6, tickThreshold: 6, launchedAt: null }
    ])
    const summary = await scheduler.tick()

    expect((await store.getTask(id)).status).toBe('failed')
    const transition = await transitionOf(store, id, EMPTY_SPIN_REASON)
    expect(transition).toBeTruthy()
    expect(transition.payload.detail).toMatchObject({ paneKey, quietTicks: 6, tickThreshold: 6 })
    expect(transition.payload.detail.basis).toContain('可读且零产出')
    const audit = await auditOf(store, EMPTY_SPIN_AUDIT_KIND)
    expect(audit).toHaveLength(1)
    expect(audit[0].detail).toMatchObject({
      taskId: id,
      paneKey,
      quietTicks: 6,
      tickThreshold: 6
    })
    expect(
      (await store.listInterventions()).some(
        (i) => i.taskId === id && i.kind === 'needs_you' && i.detail?.reason === EMPTY_SPIN_REASON
      )
    ).toBe(true)
    expect(closed).toEqual([{ taskId: id, paneKeys: [paneKey] }])
    expect(summary.emptySpin).toBe(1)

    // 终态后同一候选不再重复迁移/记账。
    runner.setEmptySpins([{ taskId: id, paneKey, quietTicks: 7, tickThreshold: 6 }])
    expect((await scheduler.tick()).emptySpin).toBe(0)
    expect(await auditOf(store, EMPTY_SPIN_AUDIT_KIND)).toHaveLength(1)
  })

  it('先于墙钟收口：empty_spin 之后 enforceTimeouts 不再叠加 timeout 迁移', async () => {
    const { store, runner, scheduler, advance } = makeEnv({ config: { timeoutSec: 2700 } })
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    runner.setEmptySpins([{ taskId: id, paneKey: `pane-${id}`, quietTicks: 6, tickThreshold: 6 }])
    expect((await scheduler.tick()).emptySpin).toBe(1)
    advance(2_701_000) // 墙钟 2700s 也早已跨过：收口已在前面几个 tick 完成，不叠加 timeout
    const later = await scheduler.tick()
    expect(later.timeoutFailed).toBe(0)
    expect(later.timeoutResumed).toBe(0)
    expect(
      (await store.listEvents(id)).filter((e) => e.payload?.reason === 'timeout_final')
    ).toEqual([])
  })

  it('F-735 归因证据：探针格原样落进迁移 detail 与审计（同一组值），缺值是 null 而不是 0', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    await scheduler.tick()
    // runner 没带探针格（老 runner / 行上没有 worktreePath 的仓）：必须是 null，不许拿 0 冒充
    // 「没有转录」——0 字节与「压根没采到样」是两件事，事后复盘误杀要分辨的正是这两件事。
    runner.setEmptySpins([{ taskId: id, paneKey: `pane-${id}`, quietTicks: 6, tickThreshold: 6 }])
    expect((await scheduler.tick()).emptySpin).toBe(1)
    const bare = (await auditOf(store, EMPTY_SPIN_AUDIT_KIND))[0].detail
    expect(bare).toMatchObject({
      transcriptStatus: null,
      transcriptBytes: null,
      transcriptMtimeMs: null,
      transcriptPath: null,
      vetoedCount: null
    })
    expect(bare.transcriptBytes).not.toBe(0)
    expect((await transitionOf(store, id, EMPTY_SPIN_REASON)).payload.detail).toMatchObject({
      transcriptStatus: null,
      vetoedCount: null
    })

    // runner 带了值：迁移 detail 与审计必须写**同一组值**（两套口径迟早对不上号）。
    const [other] = await seedTasks(store, 1, { projectId: 'p2', agentKind: 'qoder-cli' })
    await scheduler.tick()
    const evidence = {
      transcriptStatus: 'quiet',
      transcriptBytes: 0,
      transcriptMtimeMs: 1_700_000_000_000,
      transcriptPath: 'C:\\Users\\Admin\\.qoder\\projects\\k\\s.jsonl',
      transcriptReason: 'bytes_unchanged',
      vetoedCount: 3
    }
    runner.setEmptySpins([
      { taskId: other, paneKey: `pane-${other}`, quietTicks: 6, tickThreshold: 6, ...evidence }
    ])
    expect((await scheduler.tick()).emptySpin).toBe(1)
    const audit = (await auditOf(store, EMPTY_SPIN_AUDIT_KIND)).at(-1).detail
    const detail = (await transitionOf(store, other, EMPTY_SPIN_REASON)).payload.detail
    for (const key of Object.keys(evidence)) {
      expect([audit[key], detail[key]]).toEqual([evidence[key], evidence[key]])
    }
    // 0 字节是探针**真的**量到的值，照写不误（区别于上面那条「没采到样 → null」）。
    expect(audit.transcriptBytes).toBe(0)
  })

  it('runner 未实现 pollEmptySpins / 探针抛错 → tick 不崩，任务照常留在 running', async () => {
    const { store, runner, scheduler } = makeEnv()
    const [id] = await seedTasks(store, 1, { agentKind: 'qoder-cli' })
    delete runner.pollEmptySpins
    expect((await scheduler.tick()).launched).toBe(1)
    runner.pollEmptySpins = async () => {
      throw new Error('探针炸了')
    }
    await expect(scheduler.tick()).resolves.toMatchObject({ emptySpin: 0 })
    expect((await store.getTask(id)).status).toBe('running')
  })
})
