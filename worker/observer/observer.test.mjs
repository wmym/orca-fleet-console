// worker/observer/observer.mjs 回归测试：TaskView 字段/lane 映射、events 时间线（新→旧/≤20/摘要）、
// review.diffStat（PR 落库优先 + getDiffStat 现算 + 缓存）、globalCap、revision 自增、256KiB 裁剪、
// 限速（丢弃并计数）、轮询驱动的全量补发、外部 agent 事件合成与轮询容错、宿主门禁失败的
// hostIssue 投影（一次事故一条审计、全绿一轮即收回）、projects 占槽口径（D66：active =
// running + wait_review，含 queued 的活跃总数另记 activeIncludingQueued）。
// store 一律注入内存 fake（契约方法，见 shared/fleet-store-contract.mjs），不 import worker/store。

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe as vitestDescribe, expect, it, vi } from 'vitest'

import { SLOT_STATUSES, TASK_STATUSES } from '../../shared/fleet-core.mjs'
// D66 对照：饥饿判定与 observer 用的是同一个生产函数（starvation.mjs 可静态依赖，
// fleet-scheduler.mjs 不可以——worker/observer 下所有 .mjs 受 D12 的模块图扫描）。
import { computeStarvation } from '../scheduler/starvation.mjs'
import {
  createObserver,
  EVENT_VIEW_MAX,
  eventSessionId,
  eventSessionLost,
  eventViewText,
  FAIL_CLASSES,
  FAIL_CLASS_BY_REASON,
  failClassOf,
  failProjectionOf,
  hostDenialCodeOf,
  HOST_DENIAL_CODES,
  HOST_ENV_NOISE,
  HOST_ENV_PATH_REDACTION,
  HOST_ENV_PATH_TOKENS,
  isHostEnvNoiseLine,
  maskHostEnvPaths,
  stripHostEnvNoise,
  summarizeAgentNote
} from './observer.mjs'

const T0 = 1_700_000_000_000
const iso = (ms) => new Date(ms).toISOString()
// D84 判据对拍要读调度器源码（只读文本，不 import —— D12 禁 observer 模块图静态依赖 fleet-scheduler.mjs）。
const hereDir = import.meta.dirname
const pluginDir = resolve(hereDir, '../..')
const collectedHere = String(expect.getState().testPath ?? '').endsWith('/observer.test.mjs')
/** 被 F-756 新格 import 出去当夹具复用时不登记第二遍自己的用例（否则 121 条跑两遍）；判据失手 → 0 用例 → 红。 */
const describe = collectedHere ? vitestDescribe : () => undefined

/** 导出给 F-756 新格复用（夹具不抄第二份）。@returns {FleetStoreLike} */
export function fakeStore(rows = []) {
  const tasks = rows.map((row) => ({
    id: row.id,
    title: row.title ?? `任务 ${row.id}`,
    prompt: '做点事',
    projectId: row.projectId ?? 'alpha',
    status: row.status ?? 'queued',
    agentKind: row.agentKind ?? 'claude-code',
    base: row.base ?? 'main',
    branch: row.branch ?? `agent/${row.id}`,
    worktreeName: row.worktreeName ?? `agent-${row.id.toLowerCase()}`,
    worktreePath: row.worktreePath ?? null,
    prUrl: row.prUrl ?? null,
    diffStat: row.diffStat ?? null,
    idempotencyKey: null,
    timeoutSec: row.timeoutSec ?? 1800,
    maxTurns: null,
    budgetUsd: null,
    resumedCount: 0,
    startedAt: row.startedAt ?? null,
    finishedAt: null,
    createdAt: row.createdAt ?? iso(T0),
    updatedAt: row.updatedAt ?? row.createdAt ?? iso(T0),
    ...row.extra
  }))
  const usage = new Map(rows.filter((r) => r.usage).map((r) => [r.id, r.usage]))
  const events = new Map(rows.filter((r) => r.events).map((r) => [r.id, r.events]))
  const audits = []
  return {
    async open() {},
    async close() {},
    async createTask() {
      throw new Error('fake store 不实现 createTask')
    },
    async getTask(taskId) {
      return tasks.find((row) => row.id === taskId) ?? null
    },
    async listTasks() {
      return tasks
    },
    async transitionTask() {
      throw new Error('fake store 不实现 transitionTask')
    },
    async claimNextQueued() {
      return null
    },
    async countActive(projectId) {
      const active = ['queued', 'running', 'wait_review']
      return {
        active: tasks.filter(
          (row) =>
            active.includes(row.status) && (projectId === undefined || row.projectId === projectId)
        ).length
      }
    },
    async appendEvent() {},
    async listEvents(taskId) {
      return events.get(taskId) ?? []
    },
    async updateUsage() {},
    async bumpResumedCount() {
      return 0
    },
    async getUsage(taskId) {
      return usage.get(taskId) ?? { turns: null, tokens: null }
    },
    async recordIntervention() {},
    async appendAudit(kind, detail) {
      audits.push({ kind, detail })
    },
    __audits: audits,
    __tasks: tasks
  }
}

/** 导出给 F-756 新格复用（夹具不抄第二份）。@returns {FleetOrcaHost 形状的 fake} */
export function fakeHost({
  workspaces = [],
  agents = [],
  agentsByWorkspace = {},
  workspaceListError = null,
  rejectIncludeStatus = false
} = {}) {
  return {
    has: () => true,
    workspace: {
      list: vi.fn(async (params) => {
        if (workspaceListError) throw workspaceListError
        if (rejectIncludeStatus && params?.includeStatus) {
          throw Object.assign(new Error('invalid_params: includeStatus'), {
            code: 'invalid_params'
          })
        }
        return { workspaces, truncated: false }
      })
    },
    agent: {
      // 无参 = 焦点 workspace；带 workspaceId = D14 的跨 workspace 查询（值可以是 Error 模拟失败）。
      list: vi.fn(async (params) => {
        const workspaceId = params?.workspaceId
        if (typeof workspaceId === 'string') {
          const scoped = agentsByWorkspace[workspaceId]
          if (scoped instanceof Error) throw scoped
          return { agents: scoped ?? [] }
        }
        return { agents }
      }),
      launch: vi.fn(),
      resume: vi.fn()
    },
    terminal: { create: vi.fn(), sendText: vi.fn(), read: vi.fn() },
    notifications: { show: vi.fn() }
  }
}

/** 受控时钟。 */
function fakeClock() {
  const clock = { value: T0 }
  const now = () => clock.value
  const advance = (ms) => {
    clock.value += ms
  }
  return { clock, now, advance }
}

/** 创建已接好 post 收集器的 observer（F-756 新格复用替身，一并导出；传 postError 即换成会抛错的桥）。 */
export function build({ store, host, postError = null, ...options } = {}) {
  const { now, advance } = fakeClock()
  const posted = []
  const observer = createObserver({
    store: store ?? fakeStore(),
    host: host ?? fakeHost(),
    post: (payload) => {
      if (postError !== null) throw postError
      return posted.push(payload)
    },
    now,
    ...options
  })
  return { observer, posted, advance, now }
}

const TASK_VIEW_KEYS = [
  'id',
  'title',
  'status',
  'lane',
  'projectId',
  'agentKind',
  'base',
  'branch',
  'worktreeName',
  'startedAt',
  'updatedAt',
  'elapsedMs',
  'timeoutSec',
  'usage',
  'needsYou',
  'review',
  'paneKey',
  'lastEvent',
  'unseen',
  'events'
].sort()

describe('TaskView 合成：字段与 lane 映射', () => {
  it('每个状态映射到 laneForStatus 的 lane，且 TaskView 字段集合符合协议', async () => {
    const { observer, posted } = build({
      store: fakeStore(TASK_STATUSES.map((status) => ({ id: `T-${status}`, status })))
    })
    await observer.emit()
    expect(posted).toHaveLength(1)
    const snapshot = posted[0]
    expect(snapshot.revision).toBe(1)
    expect(snapshot.tasks).toHaveLength(TASK_STATUSES.length)
    for (const view of snapshot.tasks) {
      expect(Object.keys(view).sort()).toEqual(TASK_VIEW_KEYS)
    }
    const laneOf = Object.fromEntries(snapshot.tasks.map((view) => [view.status, view.lane]))
    expect(laneOf).toEqual({
      pending_approval: 'needs_you',
      paused: 'needs_you',
      running: 'running',
      wait_review: 'review',
      queued: 'queued',
      done: 'done',
      failed: 'done'
    })
  })

  it('字段取值：usage/needsYou/review/lastEvent/elapsedMs/timeoutSec/startedAt', async () => {
    const { observer, posted, now } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'pending_approval',
          timeoutSec: 900,
          updatedAt: iso(T0 - 1000)
        },
        {
          id: 'T-2',
          status: 'running',
          startedAt: iso(T0 - 60_000),
          updatedAt: iso(T0 - 500),
          usage: { turns: 3, tokens: 1500 },
          events: [
            { id: 1, taskId: 'T-2', kind: 'launched', payload: null, at: iso(T0 - 60_000) },
            {
              id: 2,
              taskId: 'T-2',
              kind: 'output',
              payload: { text: '构建完成' },
              at: iso(T0 - 1000)
            }
          ]
        },
        { id: 'T-3', status: 'wait_review', updatedAt: iso(T0 - 100) },
        { id: 'T-4', status: 'paused', updatedAt: iso(T0 - 90) }
      ])
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))

    expect(views['T-1'].needsYou).toEqual({ kind: 'approve', question: null })
    expect(views['T-1'].elapsedMs).toBe(0)
    expect(views['T-1'].startedAt).toBeNull()
    expect(views['T-1'].timeoutSec).toBe(900)
    expect(views['T-1'].lastEvent).toBeNull()
    expect(views['T-1'].usage).toEqual({ turns: null, tokens: null })
    expect(views['T-1'].updatedAt).toBe(iso(T0 - 1000))
    expect(views['T-1'].base).toBe('main')
    expect(views['T-1'].branch).toBe('agent/T-1')
    expect(views['T-1'].worktreeName).toBe('agent-t-1')

    expect(views['T-2'].elapsedMs).toBe(60_000)
    expect(views['T-2'].usage).toEqual({ turns: 3, tokens: 1500 })
    expect(views['T-2'].lastEvent).toBe('output: 构建完成')
    expect(views['T-2'].needsYou).toBeNull()
    expect(views['T-2'].review).toBeNull()
    expect(now()).toBe(T0)

    expect(views['T-3'].review).toEqual({ diffStat: null, prUrl: null })
    expect(views['T-4'].needsYou).toEqual({ kind: 'paused', question: null })
  })
})

describe('TaskView.elapsedMs 的三态终点（store finishedAt）', () => {
  it('已结束任务有 finishedAt：连续两轮 emit 时长相同，且 = finishedAt − startedAt', async () => {
    const store = fakeStore([
      {
        id: 'T-1',
        status: 'done',
        startedAt: iso(T0 - 7_200_000),
        updatedAt: iso(T0 - 7_080_000),
        // store 在 done/failed 落库 finished_at（worker/store/fleet-store.mjs:494、:64）。
        extra: { finishedAt: iso(T0 - 7_080_000) }
      },
      // startedAt 缺失的既有口径不许动：仍然 0，不因 finishedAt 有值就瞎算。
      { id: 'T-2', status: 'done', extra: { finishedAt: iso(T0 - 1_000) } }
    ])
    const { observer, posted, advance } = build({ store })
    await observer.emit()
    advance(3_600_000)
    store.__tasks[1].title = '第二帧的标题（F-756：内容没变就不发，故造出内容差）'
    await observer.emit()
    expect(posted).toHaveLength(2)
    expect(posted[1].revision).toBe(2)

    // 跑了 2 分钟就结束：两帧都是 2 分钟，不会随 now 一路涨成「73h 12m」。
    expect(posted[0].tasks[0].elapsedMs).toBe(120_000)
    expect(posted[1].tasks[0].elapsedMs).toBe(120_000)
    expect(posted[0].tasks[1].elapsedMs).toBe(0)
    expect(posted[1].tasks[1].elapsedMs).toBe(0)
  })

  it('finishedAt 为 null（running）：时长仍随 now 增长', async () => {
    const { observer, posted, advance } = build({
      // fakeStore 的 finishedAt 一律是 null，正是「还在跑」的形状。
      store: fakeStore([{ id: 'T-1', status: 'running', startedAt: iso(T0 - 60_000) }])
    })
    await observer.emit()
    advance(45_000)
    await observer.emit()
    expect(posted[0].tasks[0].elapsedMs).toBe(60_000)
    expect(posted[1].tasks[0].elapsedMs).toBe(105_000)
  })

  it('行上没有 finishedAt 字段（老库 / 替身）：口径不变，仍按 now 算，绝不塌成 0', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'done', startedAt: iso(T0 - 60_000) }])
    store.__tasks.forEach((row) => delete row.finishedAt)
    expect('finishedAt' in store.__tasks[0]).toBe(false)

    const { observer, posted, advance } = build({ store })
    await observer.emit()
    advance(30_000)
    await observer.emit()
    expect(posted[0].tasks[0].elapsedMs).toBe(60_000)
    expect(posted[1].tasks[0].elapsedMs).toBe(90_000)
  })

  it('finishedAt 是不可解析字符串：与字段缺席同口径退回 now', async () => {
    const { observer, posted, advance } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'done',
          startedAt: iso(T0 - 60_000),
          extra: { finishedAt: 'not-a-timestamp' }
        }
      ])
    })
    await observer.emit()
    advance(15_000)
    await observer.emit()
    expect(posted[0].tasks[0].elapsedMs).toBe(60_000)
    expect(posted[1].tasks[0].elapsedMs).toBe(75_000)
  })
})

describe('TaskView.events 时间线', () => {
  it('eventViewText 摘要口径：text → reason → from/to → agent state → launched worktree 元数据；截 512；无文本为空串', () => {
    expect(eventViewText({ kind: 'output', payload: { text: '构建完成' }, at: iso(T0) })).toBe(
      '构建完成'
    )
    expect(
      eventViewText({ kind: 'timeout', payload: { reason: 'timeout_auto_resume' }, at: iso(T0) })
    ).toBe('timeout_auto_resume')
    expect(
      eventViewText({
        kind: 'transition',
        payload: { from: 'pending_approval', to: 'queued' },
        at: iso(T0)
      })
    ).toBe('pending_approval → queued')
    expect(eventViewText({ kind: 'agent', payload: { state: 'blocked' }, at: iso(T0) })).toBe(
      'agent blocked'
    )
    expect(
      eventViewText({
        kind: 'launched',
        payload: {
          runId: 'w9',
          paneKey: 't9',
          worktreeName: 'agent-T-9',
          branch: 'fleet-agent/agent-T-9'
        },
        at: iso(T0)
      })
    ).toBe('agent-T-9 · fleet-agent/agent-T-9')
    expect(
      eventViewText({ kind: 'launched', payload: { runId: 'w9', paneKey: 't9' }, at: iso(T0) })
    ).toBe('')
    expect(eventViewText({ kind: 'note', payload: null, at: iso(T0) })).toBe('')
    expect(
      eventViewText({ kind: 'note', payload: { text: 'x'.repeat(600) }, at: iso(T0) })
    ).toHaveLength(512)
  })

  it('events 取最近 20 条（新→旧）、kind/text/at 齐全；无事件为空数组', async () => {
    const events = []
    for (let i = 1; i <= 25; i += 1) {
      events.push({
        id: i,
        taskId: 'T-1',
        kind: `k${i}`,
        payload: { text: `第 ${i} 条` },
        at: iso(T0 + i)
      })
    }
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'running', events },
        { id: 'T-2', status: 'queued' }
      ])
    })
    await observer.emit()
    const view = posted[0].tasks.find((v) => v.id === 'T-1')
    expect(view.events).toHaveLength(EVENT_VIEW_MAX)
    expect(view.events[0]).toEqual({ kind: 'k25', text: '第 25 条', at: iso(T0 + 25) })
    expect(view.events[1].kind).toBe('k24')
    expect(view.events.at(-1).kind).toBe('k6') // 20 条窗口 = k6..k25
    const empty = posted[0].tasks.find((v) => v.id === 'T-2')
    expect(empty.events).toEqual([])
  })

  it('D36 读侧不去重：同一 kind 的两条概要各占一行，最新那条排最前并顶掉 lastEvent', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'wait_review',
          worktreePath: 'C:/repo/wt-1',
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'change_summary',
              payload: { text: '变更概要：0 个提交 · 无改动统计（相对 abc1234）', commitCount: 0 },
              at: iso(T0 + 1)
            },
            {
              id: 2,
              taskId: 'T-1',
              kind: 'change_summary',
              payload: {
                text: '变更概要：1 个提交 · 1 file changed（相对 abc1234）',
                commitCount: 1,
                revision: 2,
                refreshed: true
              },
              at: iso(T0 + 2)
            }
          ]
        }
      ])
    })
    await observer.emit()
    const view = posted[0].tasks.find((v) => v.id === 'T-1')
    // 投影只切「最近 20 条 + 反转」，不按 kind 归并（board.tsx 的 buildEventRow 逐行渲染、
    // main.mjs 的 buildWhyChain 同样全量入链），所以刷新条目天然出现在最前面。
    expect(view.events.map((event) => event.kind)).toEqual(['change_summary', 'change_summary'])
    expect(view.events[0].text).toContain('1 个提交')
    expect(view.events[1].text).toContain('0 个提交')
    expect(view.lastEvent).toContain('1 个提交')
  })

  it('时间线文本单条截 512（payload.text 超长）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'output',
              payload: { text: '长'.repeat(600) },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0].events[0].text).toHaveLength(512)
  })
})

describe('TaskView.paneKey（F-503 投影）', () => {
  it('多次 launched 取最新一条的 payload.paneKey（F-206 续跑会追加新 launched）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'launched',
              payload: { runId: 'w1', paneKey: 'term-old' },
              at: iso(T0 - 100)
            },
            {
              id: 2,
              taskId: 'T-1',
              kind: 'output',
              payload: { text: '中间的输出不算' },
              at: iso(T0 - 50)
            },
            {
              id: 3,
              taskId: 'T-1',
              kind: 'launched',
              payload: { runId: 'w2', paneKey: 'term-new', sessionId: 'sess-2' },
              at: iso(T0 - 10)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0].paneKey).toBe('term-new')
  })

  it('没有 launched / launched 缺 paneKey / paneKey 为空串 → paneKey 为 null', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'pending_approval' },
        {
          id: 'T-2',
          status: 'running',
          events: [
            { id: 1, taskId: 'T-2', kind: 'launched', payload: { runId: 'w2' }, at: iso(T0) }
          ]
        },
        {
          id: 'T-3',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-3',
              kind: 'launched',
              payload: { runId: 'w3', paneKey: '' },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((v) => [v.id, v]))
    expect(views['T-1'].paneKey).toBeNull()
    expect(views['T-2'].paneKey).toBeNull()
    expect(views['T-3'].paneKey).toBeNull()
  })
})

describe('TaskView.dependsOn（F-106 拆单依赖投影）', () => {
  it('store 行带 depends_on 列 → 投影出归一后的任务 id 数组（去重、去空串/空白、保序）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'queued',
          extra: { dependsOn: ['T-2', 'T-1', 'T-2', '', '   ', 7, null, undefined, 'T-3'] }
        },
        { id: 'T-2', status: 'done', extra: { dependsOn: [] } }
      ])
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    expect(views['T-1'].dependsOn).toEqual(['T-2', 'T-1', 'T-3'])
    expect(views['T-2'].dependsOn).toEqual([])
  })

  it('空/脏值归一为空数组且不抛错；行上没有 depends_on 列（老库/替身）时字段缺省、不解析事件文本', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'queued', extra: { dependsOn: null } },
        { id: 'T-2', status: 'queued', extra: { dependsOn: 'T-1' } },
        { id: 'T-3', status: 'queued', extra: { dependsOn: ['', '  ', 7, null, {}] } },
        { id: 'T-4', status: 'queued', extra: { depends_on: '["T-1","T-1",""]' } },
        { id: 'T-5', status: 'queued', extra: { depends_on: '不是 JSON' } },
        {
          id: 'T-6',
          status: 'queued',
          events: [
            {
              id: 1,
              taskId: 'T-6',
              kind: 'dependency',
              payload: { text: '依赖 T-1、T-2', dependsOn: ['T-1', 'T-2'] },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    const result = await observer.emit()
    expect(result.posted).toBe(true)
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    expect(views['T-1'].dependsOn).toEqual([])
    expect(views['T-2'].dependsOn).toEqual([])
    expect(views['T-3'].dependsOn).toEqual([])
    expect(views['T-4'].dependsOn).toEqual(['T-1'])
    expect(views['T-5'].dependsOn).toEqual([])
    // 没有 depends_on 列：字段整体缺省（不编造），时间线事件照旧投影。
    expect(views['T-6']).not.toHaveProperty('dependsOn')
    expect(views['T-6'].events[0]).toEqual({
      kind: 'dependency',
      text: '依赖 T-1、T-2',
      at: iso(T0)
    })
  })

  it('带 depends_on 列不改动其余字段：键集合 = 协议键 + dependsOn，paneKey/lastEvent/事件顺序照旧', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          extra: { dependsOn: ['T-9'] },
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'launched',
              payload: { runId: 'w1', paneKey: 'term-1' },
              at: iso(T0 - 100)
            },
            { id: 2, taskId: 'T-1', kind: 'output', payload: { text: '构建完成' }, at: iso(T0) }
          ]
        }
      ])
    })
    await observer.emit()
    const view = posted[0].tasks[0]
    expect(Object.keys(view).sort()).toEqual([...TASK_VIEW_KEYS, 'dependsOn'].sort())
    expect(view.paneKey).toBe('term-1')
    expect(view.lastEvent).toBe('output: 构建完成')
    expect(view.events.map((event) => event.kind)).toEqual(['output', 'launched'])
  })
})

describe('TaskView.parentTaskId（F-701 拆单血缘投影）', () => {
  it('行上带该列 → 投影出父任务 id；camelCase（两套 store 的行形状）与 snake_case 裸行同口径', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'done' },
        { id: 'T-2', status: 'queued', extra: { parentTaskId: 'T-1' } },
        { id: 'T-3', status: 'queued', extra: { parent_task_id: 'T-1' } },
        { id: 'T-4', status: 'queued', extra: { parentTaskId: '', parent_task_id: 'T-1' } }
      ])
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    expect(views['T-2'].parentTaskId).toBe('T-1')
    expect(views['T-3'].parentTaskId).toBe('T-1')
    // 空串按「无父」归一，不把空串原样写进 string|null 的协议字段。
    expect(views['T-4'].parentTaskId).toBeNull()
  })

  it('无父任务（列在、值为 null）→ 投影成 null，不是缺省', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'queued', extra: { parentTaskId: null } },
        { id: 'T-2', status: 'queued', extra: { parent_task_id: null } }
      ])
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    for (const id of ['T-1', 'T-2']) {
      expect(views[id]).toHaveProperty('parentTaskId', null)
    }
  })

  it('老库/替身没有该列 → 字段整体缺省（不是 null），键集合 = 协议键，不解析事件文本', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'queued',
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'dependency',
              payload: { text: '从 T-9 拆出', dependsOn: ['T-9'] },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    const view = posted[0].tasks[0]
    expect(view).not.toHaveProperty('parentTaskId')
    expect(Object.keys(view).sort()).toEqual(TASK_VIEW_KEYS)
    expect(view.events[0].text).toBe('从 T-9 拆出')
  })
})

describe('TaskEventView.runId（F-707 轮次归属的加性投影）', () => {
  /** 一行 store 事件行（listEvents 契约口径），extra 用来加/换 run 归属列。 */
  const row = (id, text, at, extra = {}) => ({
    id,
    taskId: 'T-1',
    kind: 'output',
    payload: { text },
    at,
    ...extra
  })

  // §1.5.1 的那条沟：库列名 run_id，但两套 store 的 listEvents 出口都改名成驼峰 runId。
  // 读错字段名不会红——它让三态整体退化成「字段缺省」，于是板面永远不出轮次分组。这条专门钉住命名。
  it('钉字段名：只认驼峰 event.runId；库里那列 run_id 出现在行上也当没有这一列', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '甲', iso(T0), { runId: 'r-1' }),
            row(2, '乙', iso(T0 + 1), { run_id: 'r-9' })
          ]
        }
      ])
    })
    await observer.emit()
    const events = posted[0].tasks[0].events
    // 新→旧：第 2 行在前。它只带 snake_case → 视图里整个字段缺省（既不投影值，也不写 null）。
    expect(events[0]).not.toHaveProperty('runId')
    // 只有驼峰那一条投影出了轮次，且原样是 'r-1'。
    expect(events[1]).toEqual({ kind: 'output', text: '甲', at: iso(T0), runId: 'r-1' })
  })

  it('有值 → 非空字符串原样投影；空串 / 非字符串 / null → null（= 确认这条不属任何一轮）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '有轮次', iso(T0 + 3), { runId: 'r-1' }),
            row(2, '空串', iso(T0 + 2), { runId: '' }),
            row(3, '非字符串', iso(T0 + 1), { runId: 7 }),
            row(4, '显式无', iso(T0), { runId: null })
          ]
        }
      ])
    })
    await observer.emit()
    const byText = Object.fromEntries(posted[0].tasks[0].events.map((event) => [event.text, event]))
    expect(byText['有轮次'].runId).toBe('r-1')
    for (const text of ['空串', '非字符串', '显式无']) {
      expect(byText[text]).toHaveProperty('runId', null)
    }
  })

  // S5c 真机取证：生产库 128 条 change_summary 行的 run_id 列装着工作区身份（`identity:wt2:local:<uuid>`），
  // 不是派发回合 UUID。写侧已修（T-154），但历史脏数据仍在。读侧过滤：`identity:` 前缀一律当 null。
  it('读侧过滤历史脏数据：runId 以 identity: 开头 → 当 null（不进轮次分组）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '真轮次', iso(T0 + 2), { runId: 'r-1' }),
            row(2, '工作区身份', iso(T0 + 1), {
              runId: 'identity:wt2:local:7f2b921f-0000-4000-8000-000000000000'
            }),
            row(3, '另一个工作区', iso(T0), { runId: 'identity:wt3:local:abc' })
          ]
        }
      ])
    })
    await observer.emit()
    const byText = Object.fromEntries(posted[0].tasks[0].events.map((event) => [event.text, event]))
    expect(byText['真轮次'].runId).toBe('r-1')
    expect(byText['工作区身份']).toHaveProperty('runId', null)
    expect(byText['另一个工作区']).toHaveProperty('runId', null)
  })

  it('老替身快照（整列没有 runId）→ 字段整体缺省而不是 null，其余投影照常、板面不崩', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'running', events: [row(1, '旧快照事件', iso(T0))] },
        { id: 'T-2', status: 'queued' }
      ])
    })
    const result = await observer.emit()
    expect(result.posted).toBe(true)
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    expect(Object.keys(views['T-1']).sort()).toEqual(TASK_VIEW_KEYS)
    expect(views['T-1'].events).toEqual([{ kind: 'output', text: '旧快照事件', at: iso(T0) }])
    expect(views['T-1'].events[0]).not.toHaveProperty('runId')
    expect(views['T-2'].events).toEqual([])
  })

  // §1.5.3：task.events 过 D83 去重（键 kind|payload、只留最后一条），而 why 链用原始行。
  // 5020704455：键里必须有 runId。上一版只比 kind|payload，于是同一句话在两轮里各出现一次时
  // 前一轮被整条抹掉——轮次分组（F-707）看到的正是「这一轮什么都没干」的假象。
  it('D83 折叠按轮分家：同内容跨两轮都保留，各自带自己的 runId', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '同一句话', iso(T0), { runId: 'r-1' }),
            row(2, '同一句话', iso(T0 + 100), { runId: 'r-2' })
          ]
        }
      ])
    })
    await observer.emit()
    const events = posted[0].tasks[0].events
    expect(events).toHaveLength(2)
    // 视图新→旧：后一轮在前。
    expect(events.map((event) => event.runId)).toEqual(['r-2', 'r-1'])
  })

  it('同一 run 里的重复仍然折叠成一条（保留最后一条），不把去重整个废掉', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '同一句话', iso(T0), { runId: 'r-1' }),
            row(2, '同一句话', iso(T0 + 100), { runId: 'r-1' }),
            row(3, '同一句话', iso(T0 + 200), { runId: 'r-2' })
          ]
        }
      ])
    })
    await observer.emit()
    const events = posted[0].tasks[0].events
    expect(events).toHaveLength(2)
    expect(events.map((event) => [event.runId, event.at])).toEqual([
      ['r-2', iso(T0 + 200)],
      ['r-1', iso(T0 + 100)]
    ])
  })

  it('没有 runId 的行按空串归一：旧库重复照折叠，有轮次的与无轮次的各算一条', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '旧库重复', iso(T0)),
            row(2, '旧库重复', iso(T0 + 100), { runId: '' }),
            row(3, '旧库重复', iso(T0 + 200), { runId: 'r-1' })
          ]
        }
      ])
    })
    await observer.emit()
    const events = posted[0].tasks[0].events
    // 缺列与空串是同一条判据（都归到空串）→ 折叠留最后一条；带 r-1 的那条属另一轮 → 保留。
    expect(events).toHaveLength(2)
    expect(events.map((event) => event.at)).toEqual([iso(T0 + 200), iso(T0 + 100)])
  })

  it('脏 runId（identity: 前缀）与投影口径同一档：按无轮次归一，不会各留一份', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            row(1, '同一句话', iso(T0)),
            row(2, '同一句话', iso(T0 + 100), { runId: 'identity:wt2:local:abc' })
          ]
        }
      ])
    })
    await observer.emit()
    const events = posted[0].tasks[0].events
    expect(events).toHaveLength(1)
    expect(events[0]).toHaveProperty('runId', null)
  })
})

describe('TaskEventView.sessionId（S5b 会话锚点的加性投影，只认 launched + 过 D84 闸门）', () => {
  /** 一行 launched 事件（store listEvents 契约口径）；extra 用来加/换 payload 字段与 run 归属列。 */
  const launched = (id, payload, at, extra = {}) => ({
    id,
    taskId: 'T-1',
    kind: 'launched',
    ...(payload === undefined ? {} : { payload }),
    at,
    ...extra
  })
  const viewOf = async (events) => {
    const { observer, posted } = build({
      store: fakeStore([{ id: 'T-1', status: 'running', events }])
    })
    await observer.emit()
    return posted[0].tasks[0].events
  }

  it('三态：非空字符串原样投影；空串 / 非字符串 / null → null；没有 payload 或没这个键 → 字段整体缺省', async () => {
    expect(eventSessionId(launched(1, { sessionId: '702a39e1' }, iso(T0)))).toBe('702a39e1')
    for (const payload of [
      { sessionId: '' },
      { sessionId: null },
      { sessionId: 7 },
      { sessionId: {} }
    ]) {
      expect(eventSessionId(launched(1, payload, iso(T0)))).toBeNull()
    }
    // 「没有这一列」与「确认没有锚点」不互相冒充：键不存在 / 行上没 payload / payload 不是对象 → undefined。
    expect(eventSessionId(launched(1, { paneKey: 'term-1' }, iso(T0)))).toBeUndefined()
    expect(eventSessionId({ id: 1, taskId: 'T-1', kind: 'launched', at: iso(T0) })).toBeUndefined()
    expect(eventSessionId(launched(1, null, iso(T0)))).toBeUndefined()
    expect(eventSessionId(launched(1, '不是对象', iso(T0)))).toBeUndefined()
    expect(eventSessionId(null)).toBeUndefined()
    // 投影面同口径：缺省那两条整个字段不写进视图（store 契约是旧→新，视图才是新→旧）。
    const events = await viewOf([
      { id: 3, taskId: 'T-1', kind: 'launched', payload: null, at: iso(T0), runId: 'r-1' },
      launched(2, { paneKey: 'term-1' }, iso(T0 + 1), { runId: 'r-1' }),
      launched(1, { sessionId: 'sess-a' }, iso(T0 + 2), { runId: 'r-1' })
    ])
    expect(events[0]).toEqual({
      kind: 'launched',
      text: '',
      at: iso(T0 + 2),
      runId: 'r-1',
      sessionId: 'sess-a'
    })
    expect(events[1]).not.toHaveProperty('sessionId')
    expect(events[2]).not.toHaveProperty('sessionId')
  })

  it('只认 launched：别的 kind 的 payload 带真 sessionId 也不许投影成事件级锚点', async () => {
    // 调度侧只从最后一条 'launched' 读锚点（fleet-scheduler.mjs:319-324）；agent.status.changed 的
    // 观测行、无头 result 行都可能带 sessionId，投影出来就等于给板面一条认领从没读过的「锚点」。
    const events = await viewOf([
      launched(1, { sessionId: 'sess-real' }, iso(T0), { runId: 'r-1' }),
      {
        id: 2,
        taskId: 'T-1',
        kind: 'transition',
        payload: { from: 'running', to: 'queued', sessionId: 'sess-real', sessionLost: true },
        at: iso(T0 + 1),
        runId: 'r-1'
      },
      {
        id: 3,
        taskId: 'T-1',
        kind: 'headless_result',
        payload: { sessionId: 'sess-x' },
        at: iso(T0 + 2)
      }
    ])
    expect(events.map((event) => event.kind)).toEqual(['headless_result', 'transition', 'launched'])
    expect(events[0]).not.toHaveProperty('sessionId')
    expect(events[1]).not.toHaveProperty('sessionId')
    expect(events[2].sessionId).toBe('sess-real')
  })

  // 判据同源钉死：调度器 planResumeDispatch 认锚点的三个字面条件（fleet-scheduler.mjs:328-332）。
  // observer 抄的是同一段字面量而不是 import 它（D12 禁止 worker/observer 静态依赖 fleet-scheduler.mjs），
  // 所以这里逐字对拍两段源码——改了调度器那段而忘了这里，这条用例就红，而不是静默显示一个失效锚点。
  it('D84 闸门与调度侧同源：sessionLost:true 的 launched 落 null，判据字面量两边逐字对拍', () => {
    // 行为：尸体 id 绝不当可用锚点（带真 id + sessionLost 也一律 null）。
    expect(
      eventSessionId(launched(1, { sessionId: 'corpse', sessionLost: true }, iso(T0)))
    ).toBeNull()
    expect(eventSessionId(launched(1, { sessionId: null, sessionLost: true }, iso(T0)))).toBeNull()
    // sessionLost 而 payload 连 sessionId 键都没有 → 仍是「没有这一列」（undefined），不写 null 冒充确认过。
    expect(eventSessionId(launched(1, { sessionLost: true }, iso(T0)))).toBeUndefined()
    // sessionLost 只有严格 true 才算（字符串/1 是脏数据，不许顺手当成失效）。
    expect(eventSessionId(launched(1, { sessionId: 'live', sessionLost: 'true' }, iso(T0)))).toBe(
      'live'
    )
    // S5d 的失效列走同一道闸门：同一行 payload，true 才算失效，脏值照旧按 false。
    expect(eventSessionLost(launched(1, { sessionId: 'corpse', sessionLost: true }, iso(T0)))).toBe(
      true
    )
    expect(eventSessionLost(launched(1, { sessionId: 'live', sessionLost: 'true' }, iso(T0)))).toBe(
      false
    )
    const normalize = (source) => source.replace(/\?\./g, '.').replace(/\s+/g, ' ')
    const scheduler = normalize(
      readFileSync(resolve(pluginDir, 'worker/scheduler/fleet-scheduler.mjs'), 'utf8')
    )
    const observer = normalize(readFileSync(resolve(hereDir, 'observer.mjs'), 'utf8'))
    for (const literal of [
      'const lostSession = payload.sessionLost === true',
      "const sessionId = !lostSession && typeof payload.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId : null"
    ]) {
      expect(scheduler, `调度侧判据变了：fleet-scheduler.mjs 里找不到 ${literal}`).toContain(
        literal
      )
      expect(observer, `observer 的 D84 判据与调度侧脱钩：找不到 ${literal}`).toContain(literal)
    }
    // 同一套对拍按**函数体**再收一遍：S5d 多了一个抄判据的投影函数，只查「文件里还有这行字面量」
    // 会让 eventSessionLost 自己改写判据也照样绿（另一处还留着旧字面量）。
    const raw = readFileSync(resolve(hereDir, 'observer.mjs'), 'utf8')
    for (const name of ['eventSessionId', 'eventSessionLost']) {
      const start = raw.indexOf(`export function ${name}(`)
      expect(start, `observer.mjs 里找不到 ${name}`).toBeGreaterThan(-1)
      const body = normalize(raw.slice(start, raw.indexOf('\n}', start)))
      expect(
        body,
        `${name} 的 D84 判据与调度侧脱钩：fleet-scheduler.mjs:328 那行字面量不在函数体里`
      ).toContain('const lostSession = payload.sessionLost === true')
    }
  })

  it('同一轮两条 launched（首轮 null + 追加真 id）两行都留在时间线，各自投影（板面要取最新可用那条）', async () => {
    const events = await viewOf([
      launched(1, { sessionId: null, paneKey: 'term-1' }, iso(T0), { runId: 'r-1' }),
      launched(2, { sessionId: 'sess-2', paneKey: 'term-1' }, iso(T0 + 1), { runId: 'r-1' })
    ])
    // D83 的折叠键是 kind|payload，两条 payload 不同 → 都留下，且新→旧排列。
    expect(events).toHaveLength(2)
    expect(events[0].sessionId).toBe('sess-2')
    expect(events[1].sessionId).toBeNull()
  })

  it('老替身 / 裸 launched 行不崩：整列缺省，时间线其余投影照常', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [{ id: 1, taskId: 'T-1', kind: 'launched', at: iso(T0) }]
        },
        { id: 'T-2', status: 'queued' }
      ])
    })
    const result = await observer.emit()
    expect(result.posted).toBe(true)
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    expect(views['T-1'].events).toEqual([{ kind: 'launched', text: '', at: iso(T0) }])
    expect(views['T-2'].events).toEqual([])
  })
})

describe('TaskEventView.sessionLost（S5d：把「D84 判失效」从 sessionId 的 null 里拆出来单独投影）', () => {
  /** 一行 launched 事件（store listEvents 契约口径，旧→新）；extra 加 run 归属列。 */
  const launched = (id, payload, at, extra = {}) => ({
    id,
    taskId: 'T-1',
    kind: 'launched',
    ...(payload === undefined ? {} : { payload }),
    at,
    ...extra
  })
  const viewOf = async (events) => {
    const { observer, posted } = build({
      store: fakeStore([{ id: 'T-1', status: 'running', events }])
    })
    await observer.emit()
    return posted[0].tasks[0].events
  }

  it('三态：launched 带这个键 → 布尔；没 payload / payload 不是对象 / 没这个键 → undefined', () => {
    expect(eventSessionLost(launched(1, { sessionLost: true }, iso(T0)))).toBe(true)
    expect(eventSessionLost(launched(1, { sessionLost: false }, iso(T0)))).toBe(false)
    // 「这一列没说法」与「确认没失效」不互相冒充：缺键就是缺键，不补 false。
    expect(eventSessionLost(launched(1, { sessionId: 'sess-a' }, iso(T0)))).toBeUndefined()
    expect(eventSessionLost(launched(1, null, iso(T0)))).toBeUndefined()
    expect(eventSessionLost(launched(1, '不是对象', iso(T0)))).toBeUndefined()
    expect(
      eventSessionLost({ id: 1, taskId: 'T-1', kind: 'launched', at: iso(T0) })
    ).toBeUndefined()
    expect(eventSessionLost(null)).toBeUndefined()
  })

  it('非 launched 行 payload 带 sessionLost:true → 整个字段缺省，绝不写 false 冒充「确认没失效」', async () => {
    // 别的 kind 从没参与 D84 判定（调度侧只读最后一条 launched），写个 false 就是给它一条肯定结论。
    const events = await viewOf([
      launched(1, { sessionId: 'sess-real' }, iso(T0), { runId: 'r-1' }),
      {
        id: 2,
        taskId: 'T-1',
        kind: 'transition',
        payload: { from: 'running', to: 'queued', sessionLost: true },
        at: iso(T0 + 1),
        runId: 'r-1'
      },
      {
        id: 3,
        taskId: 'T-1',
        kind: 'headless_result',
        payload: { sessionLost: true },
        at: iso(T0 + 2)
      }
    ])
    expect(events.map((event) => event.kind)).toEqual(['headless_result', 'transition', 'launched'])
    expect(events[0]).not.toHaveProperty('sessionLost')
    expect(events[1]).not.toHaveProperty('sessionLost')
    expect(events[2]).not.toHaveProperty('sessionLost')
  })

  it('脏值 sessionLost:"true" / 1 按 false，可用锚点照常投影成字符串（不许把脏值读成失效）', async () => {
    const events = await viewOf([
      launched(1, { sessionId: 'sess-a', sessionLost: 'true' }, iso(T0), { runId: 'r-1' }),
      launched(2, { sessionId: 'sess-b', sessionLost: 1 }, iso(T0 + 1), { runId: 'r-2' })
    ])
    expect(events[0]).toEqual({
      kind: 'launched',
      text: '',
      at: iso(T0 + 1),
      runId: 'r-2',
      sessionId: 'sess-b',
      sessionLost: false
    })
    expect(events[1].sessionId).toBe('sess-a')
    expect(events[1].sessionLost).toBe(false)
  })

  it('同一行两个字段一起给：sessionLost:true 的 launched → sessionId 落 null 且 sessionLost 落 true', async () => {
    const events = await viewOf([
      launched(1, { sessionId: 'corpse', sessionLost: true }, iso(T0), { runId: 'r-1' })
    ])
    expect(events[0].sessionId).toBeNull()
    expect(events[0].sessionLost).toBe(true)
    // 无头首轮那条（payload 没这个键）→ 只有 sessionId: null，失效那一列整个不写。
    const headless = await viewOf([
      launched(1, { sessionId: null, paneKey: 'term-1' }, iso(T0), { runId: 'r-1' })
    ])
    expect(headless[0].sessionId).toBeNull()
    expect(headless[0]).not.toHaveProperty('sessionLost')
  })
})

describe('TaskView.review 与 diffStat', () => {
  it('wait_review/done + worktreePath → 调 getDiffStat({ worktreePath, base }) 填 diffStat', async () => {
    const getDiffStat = vi.fn(async () => '2 files changed, 10 insertions(+)')
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'wait_review', worktreePath: 'C:/wt/T-1', base: 'main' },
        { id: 'T-2', status: 'done', worktreePath: 'C:/wt/T-2', base: 'dev' }
      ]),
      getDiffStat
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((v) => [v.id, v]))
    expect(views['T-1'].review).toEqual({
      diffStat: '2 files changed, 10 insertions(+)',
      prUrl: null
    })
    expect(views['T-2'].review).toEqual({
      diffStat: '2 files changed, 10 insertions(+)',
      prUrl: null
    })
    expect(getDiffStat).toHaveBeenCalledTimes(2)
    expect(getDiffStat).toHaveBeenCalledWith({ worktreePath: 'C:/wt/T-1', base: 'main' })
    expect(getDiffStat).toHaveBeenCalledWith({ worktreePath: 'C:/wt/T-2', base: 'dev' })
  })

  it('非 wait_review/done、无 worktreePath、未注入 getDiffStat 时不算 diff（review 形状保持契约）', async () => {
    const getDiffStat = vi.fn(async () => 'x')
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'running', worktreePath: 'C:/wt/T-1' },
        { id: 'T-2', status: 'wait_review' },
        { id: 'T-3', status: 'wait_review', worktreePath: 'C:/wt/T-3' }
      ]),
      getDiffStat
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((v) => [v.id, v]))
    expect(views['T-1'].review).toBeNull()
    expect(views['T-2'].review).toEqual({ diffStat: null, prUrl: null })
    expect(views['T-3'].review).toEqual({ diffStat: 'x', prUrl: null })
    expect(getDiffStat).toHaveBeenCalledTimes(1) // 只有 T-3 满足条件

    const { observer: bare, posted: barePosted } = build({
      store: fakeStore([{ id: 'T-9', status: 'wait_review', worktreePath: 'C:/wt/T-9' }])
    })
    await bare.emit()
    expect(barePosted[0].tasks[0].review).toEqual({ diffStat: null, prUrl: null })
  })

  it('TaskRow.diffStat（PR 通道 setTaskReview 落库）优先，且不 spawn git；prUrl 直通', async () => {
    const getDiffStat = vi.fn(async () => 'computed')
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'wait_review',
          worktreePath: 'C:/wt/T-1',
          prUrl: 'https://github.com/x/y/pull/7'
        },
        { id: 'T-2', status: 'wait_review', worktreePath: 'C:/wt/T-2', diffStat: '1 file changed' }
      ]),
      getDiffStat
    })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((v) => [v.id, v]))
    expect(views['T-1'].review).toEqual({
      diffStat: 'computed',
      prUrl: 'https://github.com/x/y/pull/7'
    })
    expect(views['T-2'].review).toEqual({ diffStat: '1 file changed', prUrl: null })
    expect(getDiffStat).toHaveBeenCalledTimes(1)
  })

  it('缓存：同一行重复 emit 只算一次；行 updatedAt 变化后重算；失败结果按 ttl 过期重试', async () => {
    const { observer, posted, advance, now } = build({
      store: fakeStore([
        { id: 'T-1', status: 'wait_review', worktreePath: 'C:/wt/T-1', base: 'main' }
      ]),
      getDiffStat: vi.fn(async () => 'stable'),
      diffFailureTtlMs: 1000
    })
    await observer.emit()
    await observer.emit()
    expect(posted[0].tasks[0].review.diffStat).toBe('stable')
    expect(observer.stats().posted).toBe(1) // F-756：两轮内容一致 ⇒ 第二轮不发帧（缓存另测）
    // 失败值缓存：不每次 spawn，ttl 过期后重试（obs2 复用同一假时钟，advance 才能驱动 ttl）。
    const failing = vi.fn(async () => {
      throw new Error('git 挂了')
    })
    const obs2 = createObserver({
      store: fakeStore([
        { id: 'T-1', status: 'wait_review', worktreePath: 'C:/wt/T-1', base: 'main' }
      ]),
      host: fakeHost(),
      post: () => {},
      now,
      getDiffStat: failing,
      diffFailureTtlMs: 1000
    })
    await obs2.emit()
    await obs2.emit()
    await obs2.emit()
    expect(failing).toHaveBeenCalledTimes(1) // 失败被缓存，不每次 spawn
    advance(1001)
    await obs2.emit()
    expect(failing).toHaveBeenCalledTimes(2) // ttl 过期后重试一次
    // 行变化（updatedAt 变）后即使成功值也重算。
    const store2 = fakeStore([
      { id: 'T-1', status: 'wait_review', worktreePath: 'C:/wt/T-1', base: 'main' }
    ])
    const counting = vi.fn(async () => 'v1')
    const obs3 = createObserver({
      store: store2,
      host: fakeHost(),
      post: () => {},
      getDiffStat: counting
    })
    await obs3.emit()
    await obs3.emit()
    expect(counting).toHaveBeenCalledTimes(1)
    store2.__tasks[0].updatedAt = iso(T0 + 5000)
    await obs3.emit()
    expect(counting).toHaveBeenCalledTimes(2)
  })

  it('getDiffStat 抛错 → diffStat null，快照照常', async () => {
    const { observer, posted } = build({
      store: fakeStore([{ id: 'T-1', status: 'wait_review', worktreePath: 'C:/wt/T-1' }]),
      getDiffStat: vi.fn(async () => {
        throw new Error('boom')
      })
    })
    const result = await observer.emit()
    expect(result.posted).toBe(true)
    expect(posted[0].tasks[0].review).toEqual({ diffStat: null, prUrl: null })
  })

  it('getDiffStat 非函数 / globalCap 非法时构造抛 TypeError', () => {
    expect(() => build({ getDiffStat: 'nope' })).toThrow(TypeError)
    expect(() => build({ globalCap: -1 })).toThrow(TypeError)
  })
})

describe('FleetSnapshot.globalCap', () => {
  it('默认 8；可配置；emit 与 snapshot() 都带', async () => {
    const { observer, posted } = build({ globalCap: 5 })
    await observer.emit()
    expect(posted[0].globalCap).toBe(5)
    expect(observer.stats().globalCap).toBe(5)
    expect((await observer.snapshot()).globalCap).toBe(5)
    const { observer: fallback, posted: fallbackPosted } = build({})
    await fallback.emit()
    expect(fallbackPosted[0].globalCap).toBe(8)
  })
})

describe('revision 与快照', () => {
  it('每次 emit revision 自增；snapshot() 只读不推进', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'queued' }])
    const { observer, posted } = build({ store })
    await observer.emit()
    store.__tasks[0].title = '第二轮的内容（F-756：没变就不发，这里必须变）'
    await observer.emit()
    expect(posted.map((p) => p.revision)).toEqual([1, 2])
    const read = await observer.snapshot()
    expect(read.revision).toBe(2)
    expect(read).toHaveProperty('tasks')
    expect(read).toHaveProperty('projects')
    expect(posted).toHaveLength(2)
    expect(observer.stats().revision).toBe(2)
  })
})

describe('256KiB 裁剪', () => {
  it('超限快照丢弃非活动任务、保留活动任务并标记 truncated，裁剪后 ≤256KiB', async () => {
    const filler = '长'.repeat(60)
    const rows = [
      { id: 'T-active-1', status: 'running' },
      { id: 'T-active-2', status: 'queued' }
    ]
    for (let i = 0; i < 1500; i += 1) {
      rows.push({ id: `T-done-${i}`, status: 'done', title: `${filler}-${i}` })
    }
    const { observer, posted } = build({ store: fakeStore(rows) })
    const result = await observer.emit()
    expect(result.truncated).toBe(true)
    expect(posted).toHaveLength(1)
    const snapshot = posted[0]
    expect(snapshot.truncated).toBe(true)
    const ids = snapshot.tasks.map((view) => view.id)
    expect(ids).toContain('T-active-1')
    expect(ids).toContain('T-active-2')
    expect(ids).not.toContain('T-done-0')
    expect(snapshot.tasks).toHaveLength(2)
    expect(Buffer.byteLength(JSON.stringify(snapshot), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    expect(observer.stats().truncatedLast).toBe(true)
  })

  it('未超限的快照不带 truncated 字段', async () => {
    const { observer, posted } = build({ store: fakeStore([{ id: 'T-1', status: 'queued' }]) })
    const result = await observer.emit()
    expect(result.truncated).toBe(false)
    expect(posted[0]).not.toHaveProperty('truncated')
    expect(posted[0].tasks).toHaveLength(1)
  })

  // 跳闪的另一半根因：build 曾把 listTasks 读失败吞成 []，于是组装出一帧「truncated 缺省、
  // tasks 空」的**看着合法的全量快照**，两端整体替换就把板面清空了。现在让它抛，走兜底。
  it('listTasks 读失败不再伪装成全空快照：不发帧、不占 revision、拉取侧同样抛', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running' }])
    store.listTasks = async () => {
      throw new Error('SQLITE_BUSY: database is locked')
    }
    const { observer, posted } = build({ store })
    await expect(observer.emit()).rejects.toThrow(/database is locked/)
    expect(posted).toHaveLength(0)
    expect(observer.stats().revision).toBe(0)
    await expect(observer.snapshot()).rejects.toThrow(/database is locked/)
  })

  it('listTasks 读失败的轮询由既有 catch 收口：ok=false 且留 emit_error 审计', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running' }])
    store.listTasks = async () => {
      throw new Error('SQLITE_BUSY: database is locked')
    }
    const { observer, posted } = build({ store })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(false)
    expect(posted).toHaveLength(0)
    expect(store.__audits.some((row) => row.kind === 'observer.emit_error')).toBe(true)
  })
})

describe('限速（200 条 / 10s）与全量补发', () => {
  it('1 秒窗口内灌 205 条：200 条送达、5 条丢弃计数，时钟过窗后轮询补发全量', async () => {
    const store = fakeStore([
      { id: 'T-1', status: 'running' },
      { id: 'T-2', status: 'queued' }
    ])
    const { observer, posted, advance } = build({ store })
    const results = []
    for (let i = 0; i < 205; i += 1) {
      store.__tasks[0].title = `灌限速第 ${i} 轮` // F-756：内容有变才发得出帧，限速才灌得起来
      results.push(await observer.emit())
    }
    expect(observer.stats().posted).toBe(200)
    expect(observer.stats().dropped).toBe(5)
    expect(results.filter((r) => r.posted)).toHaveLength(200)
    expect(results.filter((r) => r.dropped)).toHaveLength(5)
    expect(posted).toHaveLength(200)
    expect(observer.stats().needsResend).toBe(true)

    // 下轮轮询（时钟越过窗口）：全量快照补发成功，needsResend 清零，dropped 不再增加。
    store.__tasks[1].title = '过窗后要补发的内容'
    advance(10_001)
    const resent = await observer.pollNow()
    expect(resent.emit.posted).toBe(true)
    expect(observer.stats().posted).toBe(201)
    expect(observer.stats().dropped).toBe(5)
    expect(observer.stats().needsResend).toBe(false)
    expect(posted).toHaveLength(201)
    expect(posted[200].tasks.map((view) => view.id)).toEqual(['T-1', 'T-2'])
    expect(posted[200].revision).toBe(206)
  })

  it('窗口内的旧时间戳过期后允许继续 post', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'done' }])
    const { observer, posted, advance } = build({ store })
    for (let i = 0; i < 200; i += 1) {
      store.__tasks[0].title = `灌限速第 ${i} 轮` // F-756：内容有变才发得出帧
      await observer.emit()
    }
    expect(observer.stats().posted).toBe(200)
    advance(5_000)
    store.__tasks[0].title = '窗口尾部被丢弃的那一帧'
    const blocked = await observer.emit()
    expect(blocked.dropped).toBe(true)
    advance(5_001)
    const allowed = await observer.emit()
    expect(allowed.posted).toBe(true)
    expect(posted).toHaveLength(201)
  })
})

describe('轮询：workspace.list / agents.list 合成 projects', () => {
  it('projects 取 workspace.projectId 与任务 projectId 的并集，active 走占槽口径、含 queued 另记，limit 用默认 3', async () => {
    const host = fakeHost({
      workspaces: [
        {
          id: 'identity:w1',
          kind: 'worktree',
          name: 'agent-T-1',
          project: 'Alpha 仓库',
          projectId: 'alpha',
          branch: 'agent/T-1',
          hostId: 'local',
          status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: T0 }
        }
      ],
      agents: [
        {
          terminalId: 't1',
          title: 'agent-T-1',
          agent: 'claude',
          state: 'working',
          stateStartedAt: T0
        }
      ]
    })
    const { observer, posted } = build({
      store: fakeStore([
        { id: 'T-1', status: 'running', projectId: 'alpha' },
        { id: 'T-2', status: 'done', projectId: 'beta' }
      ]),
      host
    })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    expect(posted).toHaveLength(1)
    const snapshot = posted[0]
    expect(snapshot.projects).toEqual([
      { id: 'alpha', name: 'Alpha 仓库', active: 1, activeIncludingQueued: 1, limit: 3 },
      { id: 'beta', name: 'beta', active: 0, activeIncludingQueued: 0, limit: 3 }
    ])
    expect(observer.stats().workspaceRows).toBe(1)
    expect(observer.stats().agentsRows).toBe(1)
    expect(host.workspace.list).toHaveBeenCalledWith({ includeStatus: true })
  })

  it('includeStatus 被旧宿主拒绝时降级为不带参轮询', async () => {
    const host = fakeHost({
      workspaces: [
        {
          id: 'w1',
          kind: 'worktree',
          name: 'w',
          project: 'Alpha',
          projectId: 'alpha',
          branch: null,
          hostId: 'local'
        }
      ],
      rejectIncludeStatus: true
    })
    const { observer, posted } = build({ host })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    expect(host.workspace.list).toHaveBeenCalledTimes(2)
    expect(host.workspace.list).toHaveBeenLastCalledWith({})
    expect(posted[0].projects).toEqual([
      { id: 'alpha', name: 'Alpha', active: 0, activeIncludingQueued: 0, limit: 3 }
    ])
  })

  it('宿主轮询失败不抛出：照常发 store 快照并记审计', async () => {
    const host = fakeHost({ workspaceListError: new Error('host 挂了') })
    host.agent.list = vi.fn(async () => {
      throw new Error('agents.list 挂了')
    })
    const store = fakeStore([{ id: 'T-1', status: 'running', projectId: 'alpha' }])
    const { observer, posted } = build({ store, host })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(false)
    expect(posted).toHaveLength(1)
    expect(posted[0].tasks.map((view) => view.id)).toEqual(['T-1'])
    // workspace.list 两连败的错误优先记录（error ??= 语义：首个失败占位）。
    expect(observer.stats().lastError).toContain('host 挂了')
    expect(store.__audits.some((entry) => entry.kind === 'observer.poll_error')).toBe(true)
  })
})

describe('D66：projects[].active = 真实占槽（running + wait_review），queued 另记一字段', () => {
  /**
   * 占槽明细替身（与 store.listSlotOccupancy 同形状）：口径直接取共享常量 SLOT_STATUSES，
   * queued 只累计 blockedCount。与 countActive 的契约口径（含 queued）喂同一批行，互不抄答案。
   */
  function occupancyOf(tasks) {
    const byProject = new Map()
    const entryOf = (projectId) => {
      const known = byProject.get(projectId)
      if (known) return known
      const fresh = { projectId, holders: [], blockedCount: 0, oldestQueuedAt: null }
      byProject.set(projectId, fresh)
      return fresh
    }
    for (const task of tasks) {
      if (SLOT_STATUSES.includes(task.status)) {
        entryOf(task.projectId).holders.push({
          taskId: task.id,
          status: task.status,
          updatedAt: task.updatedAt
        })
        continue
      }
      if (task.status !== 'queued') continue
      const entry = entryOf(task.projectId)
      entry.blockedCount += 1
      if (entry.oldestQueuedAt === null || task.updatedAt < entry.oldestQueuedAt) {
        entry.oldestQueuedAt = task.updatedAt
      }
    }
    return [...byProject.values()]
  }

  function occupancyStore(rows) {
    const store = fakeStore(rows)
    store.listSlotOccupancy = vi.fn(async (projectId) =>
      occupancyOf(store.__tasks).filter(
        (entry) => projectId === undefined || entry.projectId === projectId
      )
    )
    return store
  }

  /** 真机形状（批准三个 wait_review 之后）：running 1 + wait_review 1 + queued 2。 */
  const REAL_ROWS = [
    { id: 'T-1', status: 'running', projectId: 'alpha' },
    { id: 'T-2', status: 'wait_review', projectId: 'alpha' },
    { id: 'T-3', status: 'queued', projectId: 'alpha' },
    { id: 'T-4', status: 'queued', projectId: 'alpha' }
  ]

  const projectOf = (snapshot, id) => snapshot.projects.find((project) => project.id === id)

  it('queued 不计入 active：真机形状读出 2/3 而不是 4/3', async () => {
    const store = occupancyStore(REAL_ROWS)
    const { observer, posted } = build({ store, projectLimit: 3 })
    await observer.pollNow()
    const alpha = projectOf(posted[0], 'alpha')
    expect(alpha.active).toBe(2)
    // D66 的症状本身：active 与它正在比较的 limit 同口径，永远不该顶破名额。
    expect(alpha.active).toBeLessThanOrEqual(alpha.limit)
    // 契约口径（含 queued）确实是 4——错的是拿它当占槽，不是这个数本身。
    expect((await store.countActive('alpha')).active).toBe(4)
    expect(store.listSlotOccupancy).toHaveBeenCalled()
  })

  it('running 与 wait_review 都计入 active；pending_approval / paused / 终态都不占槽', async () => {
    const store = occupancyStore([
      { id: 'W-1', status: 'wait_review', projectId: 'alpha' },
      { id: 'W-2', status: 'wait_review', projectId: 'alpha' },
      { id: 'R-1', status: 'running', projectId: 'alpha' },
      { id: 'P-1', status: 'pending_approval', projectId: 'alpha' },
      { id: 'X-1', status: 'paused', projectId: 'alpha' },
      { id: 'D-1', status: 'done', projectId: 'alpha' },
      { id: 'F-1', status: 'failed', projectId: 'alpha' }
    ])
    const { observer, posted } = build({ store })
    await observer.pollNow()
    const alpha = projectOf(posted[0], 'alpha')
    expect(alpha.active).toBe(3)
    // 没有 queued → 含 queued 的活跃总数与占槽数相等（新字段不是「queued 计数」）。
    expect(alpha.activeIncludingQueued).toBe(3)
  })

  it('activeIncludingQueued 带出含 queued 的活跃总数，排队信息不丢', async () => {
    const store = occupancyStore(REAL_ROWS)
    const { observer, posted } = build({ store })
    await observer.pollNow()
    const alpha = projectOf(posted[0], 'alpha')
    expect(alpha).toMatchObject({ active: 2, activeIncludingQueued: 4 })
    // 差额恰是 queued 数：看板上「4 条活跃、占 2 槽」仍然读得出来。
    expect(alpha.activeIncludingQueued - alpha.active).toBe(
      REAL_ROWS.filter((row) => row.status === 'queued').length
    )
  })

  it('空项目（只有终态任务）两个读数都是 0，不是 undefined', async () => {
    const store = occupancyStore([{ id: 'D-1', status: 'done', projectId: 'beta' }])
    const { observer, posted } = build({ store })
    await observer.pollNow()
    // toEqual 钉死形状：active 缺字段（undefined）与读成 0 是两回事。
    expect(projectOf(posted[0], 'beta')).toEqual({
      id: 'beta',
      name: 'beta',
      active: 0,
      activeIncludingQueued: 0,
      limit: 3
    })
  })

  it('占槽明细不可用（store 缺 listSlotOccupancy / 读失败）时退回任务行现算，口径不变', async () => {
    // 替身没实现 listSlotOccupancy（shared/fleet-store-contract.mjs 里它是契约外扩展）。
    const plain = fakeStore(REAL_ROWS)
    const first = build({ store: plain })
    await first.observer.pollNow()
    expect(projectOf(first.posted[0], 'alpha')).toMatchObject({
      active: 2,
      activeIncludingQueued: 4
    })

    // 有方法但抛错：吞错语义照旧，active 也不该退化成 0 或含 queued 的 4。
    const boom = occupancyStore(REAL_ROWS)
    boom.listSlotOccupancy = vi.fn(async () => {
      throw new Error('occupancy boom')
    })
    const second = build({ store: boom })
    const poll = await second.observer.pollNow()
    expect(poll.ok).toBe(true)
    expect(projectOf(second.posted[0], 'alpha')).toMatchObject({
      active: 2,
      activeIncludingQueued: 4
    })
  })

  it('调度门限与快照 active 同口径：同一 store 同一批行，两边数字必须一致', async () => {
    const rows = [
      { id: 'W-1', status: 'wait_review', projectId: 'alpha', updatedAt: iso(T0 - 7_200_000) },
      { id: 'W-2', status: 'wait_review', projectId: 'alpha', updatedAt: iso(T0 - 3_600_000) },
      { id: 'R-1', status: 'running', projectId: 'alpha', updatedAt: iso(T0 - 60_000) },
      { id: 'Q-1', status: 'queued', projectId: 'alpha', updatedAt: iso(T0 - 9_000_000) },
      { id: 'Q-2', status: 'queued', projectId: 'alpha', updatedAt: iso(T0 - 8_000_000) }
    ]
    const store = occupancyStore(rows)
    const { observer, posted } = build({ store, projectLimit: 3 })
    await observer.pollNow()
    const alpha = projectOf(posted[0], 'alpha')

    // 门限侧：快照读到的占槽数必须与同一批行算出的明细、以及饥饿判定用的是同一把尺子。
    const occupancy = occupancyOf(store.__tasks)
    const entry = occupancy.find((item) => item.projectId === 'alpha')
    const starved = computeStarvation(occupancy, { projectLimit: 3, nowMs: T0 })
    expect(starved.map((item) => item.projectId)).toEqual(['alpha']) // 名额确实被占满
    expect(alpha.active).toBe(entry.holders.length) // 两边数字必须一致
    expect(alpha.active).toBe(starved[0].projectLimit) // 快照也读得出「满」
    // 反向防分叉：queued 一旦被计回 active（D66 复发），上两条立刻炸。
    expect(alpha.active).not.toBe((await store.countActive('alpha')).active)
    expect(alpha.activeIncludingQueued).toBe((await store.countActive('alpha')).active)
  })
})

describe('宿主门禁失败的快照投影（hostIssue，真机缺陷 D5）', () => {
  /** 宿主真机原文（au 612）：OrcaHostCallError 的包装形状 —— 消息带 [code]、error.code 透传。 */
  const consentError = () =>
    Object.assign(
      new Error(
        'host call "workspace.list" 失败 [consent_required]: plugin is not enabled with current consent'
      ),
      { code: 'consent_required' }
    )

  /** 可控的「拒绝/放行」宿主：deny=true 时两条轮询调用都按 consent_required 被拒。 */
  function gateHost() {
    const state = { deny: true }
    const host = {
      has: () => true,
      workspace: {
        list: vi.fn(async () => {
          if (state.deny) throw consentError()
          return { workspaces: [], truncated: false }
        })
      },
      agent: {
        list: vi.fn(async () => {
          if (state.deny) throw consentError()
          return { agents: [] }
        })
      },
      deny: (next) => {
        state.deny = next
      }
    }
    return host
  }

  const denied = (store) => store.__audits.filter((entry) => entry.kind === 'observer.host_denied')
  const recovered = (store) =>
    store.__audits.filter((entry) => entry.kind === 'observer.host_recovered')
  const pollErrors = (store) =>
    store.__audits.filter((entry) => entry.kind === 'observer.poll_error')

  it('权限类错误码全集钉死（宿主只有这三个是「授权/门禁」类，禁用与指纹过期都折叠进 consent_required）', () => {
    expect([...HOST_DENIAL_CODES]).toEqual([
      'consent_required',
      'capability_denied',
      'not_permitted'
    ])
  })

  it('hostDenialCodeOf：error.code 优先；缺 code 时抠消息里的 [code]，再退回宿主原文关键字', () => {
    expect(hostDenialCodeOf(consentError())).toBe('consent_required')
    // 没有 code 的裸 Error（别的包装层/老宿主）也要认出来。
    expect(hostDenialCodeOf(new Error('host call "agents.list" 失败 [capability_denied]: x'))).toBe(
      'capability_denied'
    )
    expect(hostDenialCodeOf(new Error('plugin is not enabled with current consent'))).toBe(
      'consent_required'
    )
    expect(hostDenialCodeOf(new Error('plugin is no longer enabled'))).toBe('consent_required')
    expect(hostDenialCodeOf(new Error('plugin does not have the "agent:launch" capability'))).toBe(
      'capability_denied'
    )
    expect(hostDenialCodeOf({ code: 'not_permitted' })).toBe('not_permitted')
  })

  it('hostDenialCodeOf：非权限类失败与垃圾入参返回 null（不升级告警）', () => {
    for (const message of [
      'host 挂了',
      'host call "workspace.list" 失败 [invalid_params]: includeStatus',
      'timeout',
      'unavailable'
    ]) {
      expect(hostDenialCodeOf(new Error(message))).toBeNull()
    }
    expect(hostDenialCodeOf(null)).toBeNull()
    expect(hostDenialCodeOf(undefined)).toBeNull()
    expect(hostDenialCodeOf('nope')).toBeNull()
  })

  it('首轮 consent_required：快照带 hostIssue{code,message,since}，并记一条 observer.host_denied', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running', projectId: 'alpha' }])
    const { observer, posted } = build({ store, host: gateHost() })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(false)
    expect(posted).toHaveLength(1)
    expect(posted[0].hostIssue).toEqual({
      code: 'consent_required',
      message:
        'host call "workspace.list" 失败 [consent_required]: plugin is not enabled with current consent',
      since: iso(T0)
    })
    // 任务投影照常（吞错语义不变：store 数据仍发帧）。
    expect(posted[0].tasks.map((view) => view.id)).toEqual(['T-1'])
    expect(denied(store)).toHaveLength(1)
    expect(pollErrors(store)).toHaveLength(1)
    expect(observer.stats().hostIssue).toMatchObject({ code: 'consent_required', polls: 1 })
  })

  it('连续三轮同样失败：since 粘住不变；host_denied 只一条，poll_error 每轮照记（不刷屏也不漏账）', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running' }])
    const { observer, posted, advance } = build({ store, host: gateHost() })
    await observer.pollNow()
    advance(10_000)
    // F-756：三轮都发得出帧，靠的是每轮内容确有变化（hostIssue 本身三轮同值，不构成为「变了」）。
    store.__tasks[0].title = '第二轮的任务标题'
    await observer.pollNow()
    advance(10_000)
    store.__tasks[0].title = '第三轮的任务标题'
    await observer.pollNow()
    expect(posted).toHaveLength(3)
    for (const frame of posted) {
      expect(frame.hostIssue).toMatchObject({ code: 'consent_required', since: iso(T0) })
    }
    expect(denied(store)).toHaveLength(1)
    expect(pollErrors(store)).toHaveLength(3)
    expect(observer.stats().hostIssue).toMatchObject({ since: iso(T0), polls: 3 })
  })

  it('恢复一轮全绿：hostIssue 从快照整体消失（告警收回），记 observer.host_recovered 带中断轮数', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running' }])
    const host = gateHost()
    const { observer, posted, advance } = build({ store, host })
    await observer.pollNow()
    advance(10_000)
    await observer.pollNow()
    host.deny(false)
    advance(10_000)
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    const frame = posted[posted.length - 1]
    expect('hostIssue' in frame).toBe(false)
    expect(denied(store)).toHaveLength(1)
    expect(recovered(store)).toHaveLength(1)
    expect(recovered(store)[0].detail).toMatchObject({
      code: 'consent_required',
      since: iso(T0),
      until: iso(T0 + 20_000),
      polls: 2
    })
    expect(observer.stats().hostIssue).toBeNull()
    // 再绿一轮不会重复记恢复。
    advance(10_000)
    await observer.pollNow()
    expect(recovered(store)).toHaveLength(1)
  })

  it('事故未清时换别的失败原因仍保持同一起事故（全绿才清）', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running' }])
    let mode = 'consent'
    const host = {
      has: () => true,
      workspace: {
        list: vi.fn(async () => {
          if (mode === 'consent') throw consentError()
          if (mode === 'params')
            throw Object.assign(new Error('invalid_params'), { code: 'invalid_params' })
          return { workspaces: [], truncated: false }
        })
      },
      agent: { list: vi.fn(async () => ({ agents: [] })) }
    }
    const { observer, posted } = build({ store, host })
    await observer.pollNow()
    mode = 'params'
    store.__tasks[0].title = '换失败原因的那一轮（F-756：内容有变才发得出第二帧）'
    await observer.pollNow()
    expect(posted[1].hostIssue).toMatchObject({ code: 'consent_required', since: iso(T0) })
    expect(denied(store)).toHaveLength(1)
    expect(recovered(store)).toHaveLength(0)
  })

  it('agents.list 单侧被拒同样投影；snapshot() 读路径也带 hostIssue', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running', projectId: 'alpha' }])
    const host = fakeHost()
    host.agent.list = vi.fn(async () => {
      throw Object.assign(
        new Error(
          'host call "agents.list" 失败 [consent_required]: plugin is not enabled with current consent'
        ),
        { code: 'consent_required' }
      )
    })
    const { observer, posted } = build({ store, host })
    await observer.pollNow()
    expect(posted[0].hostIssue).toMatchObject({ code: 'consent_required' })
    expect(await observer.snapshot()).toMatchObject({ hostIssue: { code: 'consent_required' } })
  })
})

describe('FleetSnapshot.starvation（D8 项目级饿死在快照可见）', () => {
  /** 占槽明细行（与 store.listSlotOccupancy / deriveSlotOccupancy 同形）。 */
  const holder = (taskId, updatedAt, status = 'wait_review') => ({
    taskId,
    status,
    updatedAt,
    title: `卡住的 ${taskId}`
  })
  const occupancy = (projectId, holders, blockedCount, oldestQueuedAt) => ({
    projectId,
    holders,
    blockedCount,
    oldestQueuedAt
  })

  it('没有饥饿（名额未满）时字段整体缺省，但每轮轮询恰好读取一次占槽明细', async () => {
    const store = fakeStore([
      { id: 'T-1', status: 'wait_review', projectId: 'alpha' },
      { id: 'T-2', status: 'running', projectId: 'alpha' }
    ])
    store.listSlotOccupancy = vi.fn(async () => [
      // 2 个占槽 < 上限 3：即便有 queued 在等也不构成饥饿。
      occupancy(
        'alpha',
        [holder('T-1', iso(T0 - 1000)), holder('T-2', iso(T0 - 500), 'running')],
        4,
        iso(T0 - 2000)
      )
    ])
    const { observer, posted } = build({ store })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    expect(store.listSlotOccupancy).toHaveBeenCalledTimes(1)
    expect(posted[0]).not.toHaveProperty('starvation')
    expect(await observer.snapshot()).not.toHaveProperty('starvation')
  })

  it('有饥饿时按契约形状投影：projectName/limit 取快照项目，holders 带年龄', async () => {
    const host = fakeHost({
      workspaces: [
        {
          id: 'w1',
          kind: 'worktree',
          name: 'a',
          project: 'Alpha 仓库',
          projectId: 'alpha',
          branch: null,
          hostId: 'local'
        }
      ]
    })
    const store = fakeStore([
      { id: 'T-1', status: 'wait_review', projectId: 'alpha' },
      { id: 'T-2', status: 'wait_review', projectId: 'alpha' },
      { id: 'T-3', status: 'running', projectId: 'alpha' },
      { id: 'Q-1', status: 'queued', projectId: 'alpha' }
    ])
    store.listSlotOccupancy = vi.fn(async () => [
      occupancy(
        'alpha',
        [
          holder('T-1', iso(T0 - 7_200_000)),
          holder('T-2', iso(T0 - 3_600_000)),
          holder('T-3', iso(T0 - 60_000), 'running')
        ],
        2,
        iso(T0 - 9_000_000)
      )
    ])
    const { observer, posted } = build({ store, host, projectLimit: 3 })
    await observer.pollNow()
    expect(posted[0].starvation).toEqual([
      {
        projectId: 'alpha',
        projectName: 'Alpha 仓库',
        projectLimit: 3,
        blockedCount: 2,
        oldestQueuedAt: iso(T0 - 9_000_000),
        holders: [
          { taskId: 'T-1', status: 'wait_review', title: '卡住的 T-1', ageSec: 7200 },
          { taskId: 'T-2', status: 'wait_review', title: '卡住的 T-2', ageSec: 3600 },
          { taskId: 'T-3', status: 'running', title: '卡住的 T-3', ageSec: 60 }
        ]
      }
    ])
    // 键集合钉死形状（不多不少）。
    expect(Object.keys(posted[0].starvation[0]).sort()).toEqual(
      [
        'blockedCount',
        'holders',
        'oldestQueuedAt',
        'projectId',
        'projectLimit',
        'projectName'
      ].sort()
    )
    expect(Object.keys(posted[0].starvation[0].holders[0]).sort()).toEqual(
      ['ageSec', 'status', 'taskId', 'title'].sort()
    )
  })

  it('listSlotOccupancy 抛错时吞掉：照常发帧、不写审计、不带 starvation', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running', projectId: 'alpha' }])
    store.listSlotOccupancy = vi.fn(async () => {
      throw new Error('occupancy boom')
    })
    const { observer, posted } = build({ store })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    expect(posted).toHaveLength(1)
    expect(posted[0].tasks.map((view) => view.id)).toEqual(['T-1'])
    expect(posted[0]).not.toHaveProperty('starvation')
    expect(store.__audits).toEqual([])
    expect(observer.stats().lastError).toBeNull()
  })
})

describe('外部喂入的 agent 状态事件', () => {
  it('带 taskId 的事件置 unseen、覆盖 lastEvent，并触发一帧推送', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          startedAt: iso(T0 - 60_000),
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'output',
              payload: { text: '旧输出' },
              at: iso(T0 - 1000)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted).toHaveLength(1)
    expect(posted[0].tasks[0].unseen).toBe(false)
    expect(posted[0].tasks[0].lastEvent).toBe('output: 旧输出')

    const matched = observer.observeAgentEvent({
      taskId: 'T-1',
      state: 'blocked',
      at: iso(T0 + 500)
    })
    expect(matched.matched).toBe(true)
    expect(observer.stats().eventsReceived).toBe(1)
    await vi.waitFor(() => expect(posted).toHaveLength(2))
    const view = posted[1].tasks[0]
    expect(view.unseen).toBe(true)
    // D65：前缀是真 kind（agent_state，board.tsx 有标签、splitEventLine 拆得出来），
    // 不再是 main 传来的来源词 'agent'；state 也不再被拼成 `agent: agent blocked` 这种重复串。
    expect(view.lastEvent).toBe('agent_state: blocked')
    expect(view.lastEvent).not.toContain('agent: agent')
    expect(view.lastEvent).not.toBe('output: 旧输出')
  })

  it('带 text 的事件摘要与限速兜底（不发则丢弃计数）', async () => {
    const { observer, posted } = build({
      store: fakeStore([{ id: 'T-1', status: 'running' }]),
      rateMaxPosts: 1
    })
    await observer.emit()
    expect(posted).toHaveLength(1)
    observer.observeAgentEvent({ taskId: 'T-1', text: '等待确认', at: iso(T0 + 100) })
    await vi.waitFor(() => expect(observer.stats().dropped).toBe(1))
    expect(posted).toHaveLength(1)
    expect(observer.stats().needsResend).toBe(true)
  })

  it('不带 taskId 的事件不命中任务、不触发推送', async () => {
    const { observer, posted } = build({ store: fakeStore([{ id: 'T-1', status: 'running' }]) })
    await observer.emit()
    expect(posted).toHaveLength(1)
    const result = observer.observeAgentEvent({ state: 'done', at: iso(T0 + 100) })
    expect(result.matched).toBe(false)
    expect(observer.stats().eventsReceived).toBe(1)
    expect(posted).toHaveLength(1)
  })
})

describe('D11：agents.list 对账收口（丢失 agent 状态事件的兜底）', () => {
  const runningTaskWithPane = (over = {}) => ({
    id: 'T-1',
    status: 'running',
    events: [
      {
        id: 1,
        taskId: 'T-1',
        kind: 'launched',
        payload: { runId: 'w1', paneKey: 'term-1' },
        at: iso(T0)
      }
    ],
    ...over
  })

  it('agent done + 任务 running + paneKey 命中：记 reconcile.agent_done 并交给 onAgentEvent', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost({
      agents: [
        {
          terminalId: 'term-1',
          title: 'agent-T-1',
          agent: 'qoder',
          state: 'done',
          stateStartedAt: T0 + 1000,
          sessionId: 'sess-1'
        }
      ]
    })
    const onAgentEvent = vi.fn()
    const { observer } = build({ store, host, onAgentEvent })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    const audits = store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')
    expect(audits).toHaveLength(1)
    expect(audits[0].detail).toEqual({
      taskId: 'T-1',
      terminalId: 'term-1',
      state: 'done',
      stateStartedAt: T0 + 1000,
      source: 'agents.list',
      sessionId: 'sess-1'
    })
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
    expect(onAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalId: 'term-1',
        paneKey: 'term-1',
        state: 'done',
        sessionId: 'sess-1'
      })
    )
    expect(observer.stats().reconciled).toBe(1)
  })

  it('agent 为 working/blocked/waiting 不产出、不写审计', async () => {
    for (const state of ['working', 'blocked', 'waiting']) {
      const store = fakeStore([runningTaskWithPane()])
      const host = fakeHost({ agents: [{ terminalId: 'term-1', state, stateStartedAt: T0 }] })
      const { observer } = build({ store, host, onAgentEvent: vi.fn() })
      await observer.pollNow()
      expect(store.__audits.some((entry) => entry.kind === 'reconcile.agent_done')).toBe(false)
    }
  })

  it('任务已非 running（wait_review/done）不产出', async () => {
    for (const status of ['wait_review', 'done']) {
      const store = fakeStore([runningTaskWithPane({ status })])
      const host = fakeHost({
        agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 }]
      })
      const { observer } = build({ store, host, onAgentEvent: vi.fn() })
      await observer.pollNow()
      expect(store.__audits.some((entry) => entry.kind === 'reconcile.agent_done')).toBe(false)
    }
  })

  it('匹配不到 terminalId 不产出、绝不据此判失败/丢失，任务状态不动', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost({ agents: [{ terminalId: 'other', state: 'done', stateStartedAt: T0 }] })
    const { observer } = build({ store, host, onAgentEvent: vi.fn() })
    await observer.pollNow()
    expect(store.__audits.some((entry) => entry.kind === 'reconcile.agent_done')).toBe(false)
    expect(store.__tasks[0].status).toBe('running')
  })

  it('无头任务（时间线没有 launched）不参与对账', async () => {
    const store = fakeStore([{ id: 'T-1', status: 'running' }])
    const host = fakeHost({ agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 }] })
    const { observer } = build({ store, host, onAgentEvent: vi.fn() })
    await observer.pollNow()
    expect(store.__audits.some((entry) => entry.kind === 'reconcile.agent_done')).toBe(false)
  })

  it('agents.list 失败（consent_required）整轮跳过：不写任何 reconcile 审计、不调回调', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost()
    host.agent.list = vi.fn(async () => {
      throw Object.assign(
        new Error(
          'host call "agents.list" 失败 [consent_required]: plugin is not enabled with current consent'
        ),
        { code: 'consent_required' }
      )
    })
    const onAgentEvent = vi.fn()
    const { observer } = build({ store, host, onAgentEvent })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(false)
    expect(store.__audits.some((entry) => entry.kind === 'reconcile.agent_done')).toBe(false)
    expect(onAgentEvent).not.toHaveBeenCalled()
  })

  it('幂等：同一任务同一 stateStartedAt 重复轮询只处理一次', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost({
      agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 + 1000 }]
    })
    const onAgentEvent = vi.fn()
    const { observer } = build({ store, host, onAgentEvent })
    await observer.pollNow()
    await observer.pollNow()
    await observer.pollNow()
    expect(store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')).toHaveLength(1)
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
    expect(observer.stats().reconciled).toBe(1)
  })

  /**
   * 5020688364：审计去重 ≠ 交付确认。原先 `reconciledKeys` 在记完审计、还没交给 onAgentEvent 之前
   * 就入集合，回调一抛错（catch 掉不回灌轮询）这个回合就永久不再交付——审计说「已收口」，任务却
   * 一直挂在 running。现在两条线分开：审计每 taskId+startedAt 只记一次，交付要成功（或任务确认已
   * 不 running）才算数。
   */
  it('交付抛错 → 下一轮任务仍 running 时重试；成功后不再重投，审计始终一条', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost({
      agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 + 1000 }]
    })
    let broken = true
    const onAgentEvent = vi.fn(async () => {
      if (broken) {
        broken = false
        throw new Error('事件通道忙')
      }
    })
    const { observer } = build({ store, host, onAgentEvent })
    await observer.pollNow()
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
    // 抛错这轮：审计已记（事实发生了），交付没成。
    expect(store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')).toHaveLength(1)
    await observer.pollNow()
    expect(onAgentEvent).toHaveBeenCalledTimes(2)
    expect(store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')).toHaveLength(1)
    expect(observer.stats().reconciled).toBe(1)
    // 第二轮交付成功 → 出表，不再打扰。
    await observer.pollNow()
    await observer.pollNow()
    expect(onAgentEvent).toHaveBeenCalledTimes(2)
  })

  it('交付一直抛错时每轮各试一次，审计与 reconciled 不重复累计', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost({
      agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 + 1000 }]
    })
    const onAgentEvent = vi.fn(async () => {
      throw new Error('事件通道忙')
    })
    const { observer } = build({ store, host, onAgentEvent })
    for (let i = 0; i < 3; i += 1) await observer.pollNow()
    expect(onAgentEvent).toHaveBeenCalledTimes(3)
    expect(store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')).toHaveLength(1)
    expect(observer.stats().reconciled).toBe(1)
  })

  it('交付抛错后任务已收口（不再 running）→ 停止重试', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const host = fakeHost({
      agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 + 1000 }]
    })
    const onAgentEvent = vi.fn(async () => {
      throw new Error('事件通道忙')
    })
    const { observer } = build({ store, host, onAgentEvent })
    await observer.pollNow()
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
    store.__tasks[0].status = 'wait_review'
    await observer.pollNow()
    await observer.pollNow()
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
  })

  it('续跑后同一任务的新回合（stateStartedAt 变了）算新对账：再记一条审计并交付', async () => {
    const store = fakeStore([runningTaskWithPane()])
    const agent = { terminalId: 'term-1', state: 'done', stateStartedAt: T0 + 1000 }
    const host = fakeHost({ agents: [agent] })
    const onAgentEvent = vi.fn(async () => {
      throw new Error('事件通道忙')
    })
    const { observer } = build({ store, host, onAgentEvent })
    await observer.pollNow()
    agent.stateStartedAt = T0 + 9000
    await observer.pollNow()
    const audits = store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')
    expect(audits.map((entry) => entry.detail.stateStartedAt)).toEqual([T0 + 1000, T0 + 9000])
    expect(onAgentEvent).toHaveBeenCalledTimes(2)
    expect(observer.stats().reconciled).toBe(2)
  })

  it('回调缺失时只记审计、绝不自行改任务状态', async () => {
    const store = fakeStore([runningTaskWithPane()])
    store.transitionTask = vi.fn(async () => {})
    const host = fakeHost({
      agents: [{ terminalId: 'term-1', state: 'done', stateStartedAt: T0 + 1000 }]
    })
    const { observer } = build({ store, host }) // 不注入 onAgentEvent
    await observer.pollNow()
    expect(store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')).toHaveLength(1)
    expect(store.transitionTask).not.toHaveBeenCalled()
    expect(store.__tasks[0].status).toBe('running')
  })

  it('onAgentEvent 非函数时构造抛 TypeError', () => {
    expect(() => build({ onAgentEvent: 'nope' })).toThrow(TypeError)
  })
})

describe('D14：只对 running 任务所在 workspace 查 agents.list（真机形状）', () => {
  // 真机形状（审计 §17.1）：launched.paneKey 是 term_ + uuid；任务 worktreePath 与
  // workspace.list 行的 path 同值（各任务自己的 worktree workspace）。
  const PANE = 'term_50a49f58-8c1e-4a3e-9f0e-0a2edf9d1c11'
  const WT_PATH = 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-56'
  const WS_ID = 'identity:w56'
  const runningTuiTask = (over = {}) => ({
    id: 'T-56',
    status: 'running',
    worktreePath: WT_PATH,
    events: [
      {
        id: 1,
        taskId: 'T-56',
        kind: 'launched',
        payload: { runId: WS_ID, paneKey: PANE, worktreePath: WT_PATH },
        at: iso(T0)
      }
    ],
    ...over
  })
  const workspaceRow = (over = {}) => ({
    id: WS_ID,
    kind: 'worktree',
    name: 'agent-T-56',
    project: 'orca-fleet-console',
    projectId: 'orca',
    path: WT_PATH,
    branch: 'fleet-agent/agent-T-56',
    hostId: 'local',
    ...over
  })
  const doneAgent = (terminalId = PANE, over = {}) => ({
    terminalId,
    title: 'agent-T-56',
    agent: 'qoder',
    state: 'done',
    stateStartedAt: T0 + 1000,
    ...over
  })
  const scopedCalls = (host) =>
    host.agent.list.mock.calls.map(([params]) => params?.workspaceId).filter(Boolean)

  it('非焦点 workspace 的任务命中：按 workspace.list 行的 id 调 agents.list{workspaceId}', async () => {
    const store = fakeStore([runningTuiTask()])
    const host = fakeHost({
      workspaces: [workspaceRow()],
      agents: [], // 焦点 workspace 没有该任务的 pane
      agentsByWorkspace: { [WS_ID]: [doneAgent(PANE, { sessionId: 'sess-56' })] }
    })
    const onAgentEvent = vi.fn()
    const { observer } = build({ store, host, onAgentEvent })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true)
    expect(scopedCalls(host)).toEqual([WS_ID])
    const audits = store.__audits.filter((entry) => entry.kind === 'reconcile.agent_done')
    expect(audits).toHaveLength(1)
    expect(audits[0].detail).toMatchObject({
      taskId: 'T-56',
      terminalId: PANE,
      state: 'done',
      source: 'agents.list'
    })
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
  })

  it('launched 没有 runId 时用 worktreePath 归一化匹配（反斜杠/大小写不同也能命中）', async () => {
    const store = fakeStore([
      runningTuiTask({
        worktreePath: 'C:\\Users\\Admin\\orca\\workspaces\\orca-fleet-console\\agent-T-56',
        events: [
          {
            id: 1,
            taskId: 'T-56',
            kind: 'launched',
            payload: { paneKey: PANE },
            at: iso(T0)
          }
        ]
      })
    ])
    const host = fakeHost({
      workspaces: [workspaceRow()],
      agentsByWorkspace: { [WS_ID]: [doneAgent(PANE)] }
    })
    const { observer } = build({ store, host, onAgentEvent: vi.fn() })
    await observer.pollNow()
    expect(scopedCalls(host)).toEqual([WS_ID])
    expect(store.__audits.filter((e) => e.kind === 'reconcile.agent_done')).toHaveLength(1)
  })

  it('缺省兜底仍能工作：解析不到 workspace 时无参 agents.list 照常对账', async () => {
    const store = fakeStore([runningTuiTask({ worktreePath: null })])
    const host = fakeHost({
      workspaces: [], // workspace.list 没给出可解析的行
      agents: [doneAgent(PANE)]
    })
    const onAgentEvent = vi.fn()
    const { observer } = build({ store, host, onAgentEvent })
    await observer.pollNow()
    expect(scopedCalls(host)).toEqual([])
    expect(store.__audits.filter((e) => e.kind === 'reconcile.agent_done')).toHaveLength(1)
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
    const fallback = store.__audits.filter((e) => e.kind === 'reconcile.workspace_fallback')
    expect(fallback).toHaveLength(1)
    expect(fallback[0].detail).toMatchObject({
      reason: 'workspace_unresolved',
      taskIds: ['T-56']
    })
  })

  it('某个 workspace 查询失败：只跳过它，其它 workspace 与任务照常；不判失败、不重复刷审计', async () => {
    const paneA = 'term_aaaaaaaa-1111-4111-8111-111111111111'
    const paneB = 'term_bbbbbbbb-2222-4222-8222-222222222222'
    const pathA = 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-57'
    const pathB = 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-58'
    const task = (id, pane, path, wsId) => ({
      id,
      status: 'running',
      worktreePath: path,
      events: [
        {
          id: 1,
          taskId: id,
          kind: 'launched',
          payload: { runId: wsId, paneKey: pane },
          at: iso(T0)
        }
      ]
    })
    const store = fakeStore([
      task('T-57', paneA, pathA, 'identity:w57'),
      task('T-58', paneB, pathB, 'identity:w58')
    ])
    const host = fakeHost({
      workspaces: [
        workspaceRow({ id: 'identity:w57', name: 'agent-T-57', path: pathA }),
        workspaceRow({ id: 'identity:w58', name: 'agent-T-58', path: pathB })
      ],
      agents: [],
      agentsByWorkspace: {
        'identity:w57': [doneAgent(paneA)],
        'identity:w58': Object.assign(new Error('no workspace has this id'), {
          code: 'action_failed'
        })
      }
    })
    const onAgentEvent = vi.fn()
    const { observer } = build({ store, host, onAgentEvent })
    const poll = await observer.pollNow()
    expect(poll.ok).toBe(true) // 单 workspace 降级不把整轮判失败
    expect(onAgentEvent).toHaveBeenCalledTimes(1)
    const hits = store.__audits.filter((e) => e.kind === 'reconcile.agent_done')
    expect(hits.map((e) => e.detail.taskId)).toEqual(['T-57'])
    const errors = store.__audits.filter((e) => e.kind === 'reconcile.workspace_error')
    expect(errors).toHaveLength(1)
    expect(errors[0].detail).toMatchObject({ workspaceId: 'identity:w58', taskIds: ['T-58'] })
    // 任务绝不因查询失败被改判。
    expect(store.__tasks.map((row) => row.status)).toEqual(['running', 'running'])
    // 同样的失败重复轮询只审计一次（去重），但每个 workspace 仍只查一次/轮。
    await observer.pollNow()
    expect(store.__audits.filter((e) => e.kind === 'reconcile.workspace_error')).toHaveLength(1)
  })

  it('旧宿主 invalid_params（不认 workspaceId）：退回无参兜底并记审计，之后不再白调', async () => {
    const store = fakeStore([runningTuiTask()])
    const host = fakeHost({ workspaces: [workspaceRow()], agents: [doneAgent(PANE)] })
    host.agent.list = vi.fn(async (params) => {
      if (params?.workspaceId) {
        throw Object.assign(
          new Error('host call "agents.list" 失败 [invalid_params]: workspaceId'),
          {
            code: 'invalid_params'
          }
        )
      }
      return { agents: [doneAgent(PANE)] }
    })
    const { observer } = build({ store, host, onAgentEvent: vi.fn() })
    await observer.pollNow()
    expect(store.__audits.filter((e) => e.kind === 'reconcile.agent_done')).toHaveLength(1)
    expect(
      store.__audits.filter(
        (e) =>
          e.kind === 'reconcile.workspace_fallback' && e.detail.reason === 'workspaceId_unsupported'
      )
    ).toHaveLength(1)
    const scopedCallsBefore = host.agent.list.mock.calls.filter(([p]) => p?.workspaceId).length
    expect(scopedCallsBefore).toBe(1)
    await observer.pollNow()
    expect(host.agent.list.mock.calls.filter(([p]) => p?.workspaceId).length).toBe(
      scopedCallsBefore
    )
  })

  it('只对有 running 任务的 workspace 发查询：无头/无终端任务不触发 workspace 查询', async () => {
    const store = fakeStore([{ id: 'T-59', status: 'running', worktreePath: WT_PATH, events: [] }])
    const host = fakeHost({ workspaces: [workspaceRow()], agents: [] })
    const { observer } = build({ store, host, onAgentEvent: vi.fn() })
    await observer.pollNow()
    expect(scopedCalls(host)).toEqual([])
    expect(store.__audits.some((e) => e.kind === 'reconcile.agent_done')).toBe(false)
  })

  it('同一 workspace 的多个 running 任务只查一次', async () => {
    const pane2 = 'term_cccccccc-3333-4333-8333-333333333333'
    const second = runningTuiTask({
      id: 'T-60',
      events: [
        {
          id: 2,
          taskId: 'T-60',
          kind: 'launched',
          payload: { runId: WS_ID, paneKey: pane2 },
          at: iso(T0)
        }
      ]
    })
    const store = fakeStore([runningTuiTask(), second])
    const host = fakeHost({
      workspaces: [workspaceRow()],
      agentsByWorkspace: { [WS_ID]: [doneAgent(PANE), doneAgent(pane2)] }
    })
    const { observer } = build({ store, host, onAgentEvent: vi.fn() })
    await observer.pollNow()
    expect(scopedCalls(host)).toEqual([WS_ID])
    expect(store.__audits.filter((e) => e.kind === 'reconcile.agent_done')).toHaveLength(2)
  })
})

describe('D65：lastEvent 摘要的前缀语义与宿主环境泄露过滤', () => {
  /**
   * 每条判据一个真机/本机样本（不许凭想象）：第一条就是验收档案 T-116 卡片正文里那行宿主 cmd
   * 提权提示符，其余是这台机器上 Git Bash / PowerShell / cmd 的实际形态。
   * 与 editor/board.test.tsx 的 HOST_LEAK_SAMPLES 同一批数据（显示层那半边各测各的）。
   */
  const SAMPLES_BY_CRITERION = [
    { name: '提权标签 + 路径', sample: '管理员：C:\\Windows\\System32\\' },
    { name: '提权标签 + 路径', sample: '管理员: 命令提示符 - C:\\Windows\\System32' },
    {
      name: '盘符路径独占整行',
      sample: 'C:\\Users\\Admin\\orca\\workspaces\\orca-fleet-console\\agent-T-116'
    },
    { name: '盘符路径独占整行', sample: 'D:/project/orca-fleet-console/plugins/fleet-console' },
    { name: '盘符路径独占整行', sample: 'note: C:/Users/Admin/AppData/Local/Temp' },
    { name: '盘符提示符（以 > 收尾）', sample: 'PS C:\\Users\\Admin\\orca>' },
    { name: 'user@host 提示符', sample: 'root@build-box:/srv/app#' },
    { name: 'user@host 提示符', sample: 'Admin@ORCA-PC MINGW64 ~$' },
    { name: 'POSIX 路径独占整行', sample: '/tmp/fleet-scratch/outbox/' },
    { name: 'UNC 路径独占整行', sample: '\\\\nas01\\builds\\orca\\release' },
    { name: '裸提示符符元', sample: '$' },
    { name: '凭据形态', sample: 'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
    { name: '凭据形态', sample: 'github_pat_11ABCDEFGH0123456789_abcdefghIJKLMNOPQRSTUVWXYZ' },
    { name: '凭据形态', sample: 'Authorization: Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' },
    {
      name: '凭据形态',
      sample: '拉取 https://api.github.com/x?token=abcdefghIJKLMNOPQRSTUVWXYZ 失败'
    }
  ]

  it('八条判据逐条有样本命中，且不空转（每条都能指出吃掉它的那条规则）', () => {
    const covered = new Set()
    for (const { name, sample } of SAMPLES_BY_CRITERION) {
      covered.add(name)
      expect(isHostEnvNoiseLine(sample), `「${name}」没命中样本 ${sample}`).toBe(true)
      expect(
        HOST_ENV_NOISE.some((criterion) => criterion.name === name && criterion.re.test(sample)),
        `吃掉「${sample}」的不是「${name}」`
      ).toBe(true)
    }
    // 判据表里没有测不到的规则：表加一条就得同时加样本
    expect(covered).toEqual(new Set(HOST_ENV_NOISE.map((criterion) => criterion.name)))
  })

  it('不误伤人话：顺带提到路径/工作区名/提交号的进展行照留', () => {
    for (const prose of [
      '改完 src/main/foo.ts 的加载顺序',
      '已把 6 项未提交改动落到 fleet-agent/agent-T-95（commit 9c67ef5f），任务状态未变',
      'T-70 已结束（done）：工作区 agent-T-70 可回收',
      '跑完 vitest orchestration — 42 passed',
      '1 个提交：修复 D64 的裸令牌抑制'
    ]) {
      expect(isHostEnvNoiseLine(prose), `误杀了人话「${prose}」`).toBe(false)
      expect(stripHostEnvNoise(prose)).toBe(prose)
    }
    // D71 的两条真机样本 + D77 的遮蔽：T-117 的「盘符路径前缀」判据会把它们整行吞掉，一条合法
    // 人工注记就此在看板上无声消失。D71 保住行（路径后面还有正文 ⇒ 是人在说话），D77 遮住路径片段
    // ——两头的不变量都要钉住：行不许消失，宿主绝对路径也不许原样挂着。
    for (const [prose, tail] of [
      ['D:/project/orca-fleet-console 里改完了', '里改完了'],
      ['note: C:/Users/Admin/x 目录已清理', '目录已清理'],
      ['injected: 请看 C:/Users/Admin/orca-fleet-console 的 README', '的 README']
    ]) {
      expect(isHostEnvNoiseLine(prose), `误杀了人话「${prose}」`).toBe(false)
      const kept = stripHostEnvNoise(prose)
      expect(kept, `吞了人话「${prose}」`).toContain(tail)
      expect(kept, `漏了宿主路径「${prose}」`).not.toMatch(/[A-Za-z]:[\\/]/)
    }
  })

  // 5020704167：旧 POSIX 判据把组件量词写成 (?:[A-Za-z0-9._~-]+\/?){2,}，嵌套量词在无锚点失败时
  // 指数回溯（本机实测 34 字符 20s）。答案文本要过事件投影、截断发生在过滤之后，所以这条
  // 判据直接坐在宿主机可控的输入上。重写后组件之间必须有显式 `/`，回溯点唯一 ⇒ 线性。
  it('POSIX 路径判据线性：真路径仍命中、普通文本不误伤、恶意串不指数回溯（ReDoS 回归）', () => {
    const posix = HOST_ENV_NOISE.find((criterion) => criterion.name === 'POSIX 路径独占整行')
    expect(posix, 'HOST_ENV_NOISE 里没有 POSIX 路径判据').toBeTruthy()
    // 量词套量词就是这条回溯的根；显式分隔符版本不允许再出现区间量词。
    expect(posix.re.source, `POSIX 判据又出现区间量词：${posix.re.source}`).not.toContain('{')

    for (const path of [
      '/tmp/fleet-scratch/outbox/',
      '/var/log/app.log',
      '/home/user/.orca/plugins-data/fleet-console/fleet.db',
      '/srv/app',
      '/a/b'
    ]) {
      expect(posix.re.test(path), `漏了真路径 ${path}`).toBe(true)
      expect(isHostEnvNoiseLine(path), `整行判据漏了 ${path}`).toBe(true)
      expect(stripHostEnvNoise(path), `${path} 没被整行剔掉`).toBe('')
    }
    for (const keep of [
      '/tmp',
      '/a',
      '/',
      '//',
      '/tmp/',
      'src/main/foo.ts',
      '改完 /tmp/a/b 那一行',
      '/tmp/x y',
      'http://host/a/b'
    ]) {
      expect(posix.re.test(keep), `误伤了 ${keep}`).toBe(false)
    }

    // 恶意串：首段没有可切的分隔符，只能整段失败；长度翻倍耗时不许翻数倍。
    for (const length of [24, 26, 28, 30, 34, 40, 64]) {
      const evil = `/${'a'.repeat(length - 2)}!`
      expect(posix.re.test(evil), `${length} 字符恶意串被判成路径`).toBe(false)
      const started = performance.now()
      expect(isHostEnvNoiseLine(evil)).toBe(false)
      expect(stripHostEnvNoise(evil)).toBe(evil)
      expect(performance.now() - started, `${length} 字符恶意串耗时失控`).toBeLessThan(50)
    }
  })

  it('验收 c：真机 T-116 那条进 lastEvent 后不产出提示符/路径', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-116',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-116',
              kind: 'headless_output',
              // 生产库里 headless_output 的 payload 形状（fleet-store 把 opts.source 并进 payload）
              payload: { text: '管理员：C:\\Windows\\System32\\', source: 'agent' },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    const view = posted[0].tasks[0]
    // 正文被剔光 → 只剩裸 kind（卡片按 D64 隐去、抽屉显示「无头输出」），不产出空壳串。
    expect(view.lastEvent).toBe('headless_output')
    expect(view.lastEvent).not.toContain('System32')
    expect(view.lastEvent).not.toContain('管理员')
    expect(view.lastEvent).not.toContain('agent:')
  })

  it('前缀语义统一成 kind：payload.source 再也不会变成前缀', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'headless_output',
              payload: { text: '开始改 board.tsx', source: 'agent' },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0].lastEvent).toBe('headless_output: 开始改 board.tsx')
  })

  it('多行正文逐行剔泄露，人话行照留', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-1',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-1',
              kind: 'headless_output',
              payload: {
                text: '跑完测试\n管理员：C:\\Windows\\System32\\\n42 passed',
                source: 'agent'
              },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0].lastEvent).toBe('headless_output: 跑完测试\n42 passed')
  })

  it('summarizeAgentNote：来源词 kind 一律不当前缀，正文剔光时只剩裸 kind', () => {
    // main 的 toFleetAgentEvent 恒传 kind='agent'（一个来源词），text 取宿主终端标题。
    expect(summarizeAgentNote({ kind: 'agent', text: '管理员：C:\\Windows\\System32\\' })).toBe(
      'agent_state'
    )
    expect(summarizeAgentNote({ kind: 'agent', state: 'blocked' })).toBe('agent_state: blocked')
    expect(summarizeAgentNote({ kind: 'agent' })).toBe('agent_state')
    expect(summarizeAgentNote({ state: 'done' })).toBe('agent_state: done')
    // 其它来源词同样挡在门外（scheduler/host/user 是 payload.source 的取值，不是事件 kind）
    expect(summarizeAgentNote({ kind: 'host', text: '已完成 3 个文件' })).toBe(
      'agent_state: 已完成 3 个文件'
    )
    // 调用方真给了事件 kind 才沿用，不硬塞 agent_state
    expect(summarizeAgentNote({ kind: 'output', text: '构建完成' })).toBe('output: 构建完成')
    expect(summarizeAgentNote(null)).toBe('agent_state')
  })

  it('eventViewText（抽屉事件流的 worker 侧文本）同口径过滤泄露行', () => {
    const at = iso(T0)
    expect(
      eventViewText({ kind: 'headless_output', payload: { text: 'C:\\Users\\Admin\\x\\y' }, at })
    ).toBe('')
    expect(
      eventViewText({ kind: 'headless_output', payload: { text: '改完 foo.ts 的加载顺序' }, at })
    ).toBe('改完 foo.ts 的加载顺序')
  })
})

describe('D71：路径类判据收紧成「独占整行」后，带路径的人话照进快照', () => {
  /** 一条 headless_output 事件 → lastEvent 摘要串。 */
  const lastEventOf = async (text) => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-171',
          status: 'running',
          events: [
            { id: 1, taskId: 'T-171', kind: 'headless_output', payload: { text }, at: iso(T0) }
          ]
        }
      ])
    })
    await observer.emit()
    return posted[0].tasks[0].lastEvent
  }

  it('人工注记「note: 路径 + 正文」不再被整行吞掉（T-117 的副作用）', async () => {
    // D77 之后路径本身换成占位；这条钉的是 D71 那半边——注记的正文照进快照，事件不无声消失。
    expect(await lastEventOf('note: C:/Users/Admin/x 目录已清理')).toBe(
      'headless_output: note: （路径已隐藏） 目录已清理'
    )
    expect(await lastEventOf('D:/project/orca-fleet-console 里改完了')).toBe(
      'headless_output: （路径已隐藏） 里改完了'
    )
  })

  it('正文就是路径本身的仍然挡（提权窗口标题是这条判据的存在理由）', async () => {
    expect(await lastEventOf('管理员：C:\\Windows\\System32\\')).toBe('headless_output')
    expect(await lastEventOf('C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-116')).toBe(
      'headless_output'
    )
  })

  it('凭据形态不论落在行首还是行中都整行挡（收紧路径判据后多出来的行不能带令牌）', () => {
    const at = iso(T0)
    for (const text of [
      'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '拉取 https://api.github.com/x?token=abcdefghIJKLMNOPQRSTUVWXYZ 失败',
      'Authorization: Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      'github_pat_11ABCDEFGH0123456789_abcdefghIJKLMNOPQRSTUVWXYZ'
    ]) {
      expect(eventViewText({ kind: 'headless_output', payload: { text }, at }), text).toBe('')
      expect(isHostEnvNoiseLine(text), text).toBe(true)
    }
    // 「token」这个词本身不是凭据：没有 `=` 带值就照留，别把人话滤成空。
    expect(
      eventViewText({ kind: 'headless_output', payload: { text: 'token 走 keyring 注入' }, at })
    ).toBe('token 走 keyring 注入')
  })
})

describe('D77：行内含空格的宿主绝对路径按令牌遮蔽，不再整条直通看板', () => {
  /** token 判据逐条有真机样本命中（与 HOST_ENV_NOISE 那条普查同一个口径）。 */
  it('行内判据表每条都有样本命中，且只有这一条', () => {
    expect(HOST_ENV_PATH_TOKENS.map((token) => token.name)).toEqual(['行内盘符路径片段'])
    for (const token of HOST_ENV_PATH_TOKENS) {
      expect(token.re.flags, `「${token.name}」必须带 g 才换得干净`).toBe('g')
      expect(
        maskHostEnvPaths(`在 C:\\Program Files\\nodejs\\node.exe 跑的`),
        `「${token.name}」没命中样本`
      ).toBe(`在 ${HOST_ENV_PATH_REDACTION} 跑的`)
    }
  })

  it('真机形态一：C:\\Program Files\\X 整条遮掉（D71 收紧后这类带空格路径原本直通）', () => {
    expect(maskHostEnvPaths('C:\\Program Files\\X')).toBe(HOST_ENV_PATH_REDACTION)
    expect(maskHostEnvPaths('C:/Program Files/Git/bin')).toBe(HOST_ENV_PATH_REDACTION)
  })

  it('真机形态二：多级带空格目录 C:\\Users\\...\\orca.exe 整条遮掉', () => {
    const line = 'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe --wait'
    expect(maskHostEnvPaths(line)).toBe(`${HOST_ENV_PATH_REDACTION} --wait`)
  })

  it('版本与路径混排：只抹路径，「node v24.23.0 在 … 跑的」那半句一个字不少', () => {
    expect(maskHostEnvPaths('node v24.23.0 在 C:\\Program Files\\nodejs\\node.exe 跑的')).toBe(
      `node v24.23.0 在 ${HOST_ENV_PATH_REDACTION} 跑的`
    )
    // 遮完还在：这条行不会被判成「没有正文」，卡片也不会空掉。
    expect(isHostEnvNoiseLine('node v24.23.0 在 C:\\Program Files\\nodejs\\node.exe 跑的')).toBe(
      false
    )
    expect(stripHostEnvNoise('node v24.23.0 在 C:\\Program Files\\nodejs\\node.exe 跑的')).toBe(
      `node v24.23.0 在 ${HOST_ENV_PATH_REDACTION} 跑的`
    )
  })

  it('盘符结尾没有内容：D:\\ 遮（整行判据先收），D: 没有后续 原样留着', () => {
    expect(maskHostEnvPaths('D:\\')).toBe(HOST_ENV_PATH_REDACTION)
    expect(stripHostEnvNoise('D:\\')).toBe('')
    expect(maskHostEnvPaths('D: 没有后续')).toBe('D: 没有后续')
    expect(stripHostEnvNoise('D: 没有后续')).toBe('D: 没有后续')
  })

  it('误伤防线一：比例/时间/端口这种「冒号+数字」写法不是路径', () => {
    for (const line of ['宽: 16:9', '超时 30:25', '端口 8080:3000', 'ratio 16:9，端口 8080:3000']) {
      expect(maskHostEnvPaths(line), line).toBe(line)
      expect(stripHostEnvNoise(line), line).toBe(line)
    }
  })

  it('误伤防线二：相对路径与 URL 不是宿主绝对路径，不做子串抹除', () => {
    for (const line of [
      './plugins/fleet-console/worker',
      'https://api.github.com/meta',
      '改完 src/main/foo.ts 的加载顺序',
      'board.tsx:412 里改了判据',
      '见 src/foo.ts:12 的 HOST_ENV_NOISE'
    ]) {
      expect(maskHostEnvPaths(line), line).toBe(line)
    }
  })

  it('误伤防线三：段内空格只在后面还有分隔符时才认，宁可剩个尾巴也不吃正文', () => {
    // `Files` 后面没有分隔符了 ⇒ 判据在此收手：漏一个目录名片段，换「不吞人话」这条底线。
    expect(maskHostEnvPaths('装在 C:\\Program Files 下面')).toBe(
      `装在 ${HOST_ENV_PATH_REDACTION} Files 下面`
    )
    // 带括号的真机目录（Program Files (x86)）后面还有分隔符 ⇒ 遮得完整。
    expect(maskHostEnvPaths('C:\\Program Files (x86)\\Common\\Microsoft')).toBe(
      HOST_ENV_PATH_REDACTION
    )
  })

  it('行内遮蔽不许把整行吞掉：同行正文、多行正文都留在快照里', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-177',
          status: 'running',
          events: [
            {
              id: 1,
              taskId: 'T-177',
              kind: 'headless_output',
              payload: {
                text: '装在 C:\\Program Files\\nodejs 里\n跑完 vitest — 42 passed',
                source: 'agent'
              },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0].lastEvent).toBe(
      `headless_output: 装在 ${HOST_ENV_PATH_REDACTION} 里\n跑完 vitest — 42 passed`
    )
    expect(posted[0].tasks[0].lastEvent).not.toContain('Program Files')
  })

  it('整行判据一条没少：D65 那八条仍各自吃掉自己的样本，凭据形态不受本单影响', () => {
    expect(HOST_ENV_NOISE.map((criterion) => criterion.name)).toEqual([
      '提权标签 + 路径',
      '盘符路径独占整行',
      '盘符提示符（以 > 收尾）',
      'user@host 提示符',
      'POSIX 路径独占整行',
      'UNC 路径独占整行',
      '裸提示符符元',
      '凭据形态'
    ])
    // 令牌表不参与整行判定：只提到路径片段的行仍是人话。
    expect(isHostEnvNoiseLine('在 C:\\Program Files\\nodejs 里跑')).toBe(false)
  })
})

describe('D47：failed 的读侧分类投影（不改 schema、不改写侧、不回填）', () => {
  it('三个 reason 家族各归一类；表外/空值落 unclassified，不静默并进任一侧', () => {
    expect(failClassOf('rejected')).toBe('human_decision')
    expect(failClassOf('review_rejected')).toBe('human_decision')
    expect(failClassOf('cancelled_by_user')).toBe('human_decision')
    expect(failClassOf('launch_failed')).toBe('dispatch_failure')
    expect(failClassOf('dispatch_failed')).toBe('dispatch_failure')
    expect(failClassOf('launch_lost')).toBe('dispatch_failure')
    expect(failClassOf('agent_error')).toBe('runtime_failure')
    expect(failClassOf('timeout')).toBe('runtime_failure')
    expect(failClassOf('timeout_final')).toBe('runtime_failure')
    for (const unknown of ['brand_new_reason', '', '  ', undefined, null, 42, 'toString']) {
      expect(failClassOf(unknown), `「${String(unknown)}」不该被认出来`).toBe('unclassified')
    }
    expect([...FAIL_CLASSES].sort()).toEqual(
      ['dispatch_failure', 'human_decision', 'runtime_failure', 'unclassified'].sort()
    )
    // 闭集取值与表里的映射必须一一对得上（改表漏登记时这里先红）。
    for (const mapped of Object.values(FAIL_CLASS_BY_REASON)) {
      expect(FAIL_CLASSES, `映射表产出闭集外的分类 ${mapped}`).toContain(mapped)
    }
  })

  it('真机 46 条 failed 行的 reason 全覆盖：兜底率实测 0/46', () => {
    // 只读 SQL 复核的末次 transition 分布（T-120 报告里的同一张表）。
    const census = [
      ['review_rejected', 17],
      ['launch_failed', 8],
      ['agent_error', 7],
      ['timeout_final', 6],
      ['cancelled_by_user', 4],
      ['rejected', 2],
      ['launch_lost', 1],
      ['dispatch_failed', 1]
    ]
    const split = new Map()
    for (const [reason, n] of census) {
      const cls = failClassOf(reason)
      split.set(cls, (split.get(cls) ?? 0) + n)
    }
    expect(census.reduce((sum, [, n]) => sum + n, 0)).toBe(46)
    expect(split.get('human_decision')).toBe(23)
    expect(split.get('dispatch_failure')).toBe(10)
    expect(split.get('runtime_failure')).toBe(13)
    expect(split.get('unclassified') ?? 0).toBe(0)
  })

  it('TaskView 带出末次迁移的 reason + actor：闭集枚举与原文并存', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-47',
          status: 'failed',
          events: [
            {
              id: 1,
              taskId: 'T-47',
              kind: 'transition',
              payload: { from: 'running', to: 'failed', reason: 'agent_error', actor: 'scheduler' },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0]).toMatchObject({
      failClass: 'runtime_failure',
      failReason: 'agent_error',
      failActor: 'scheduler'
    })
  })

  it('只认末次 transition：更早的旧原因不许给当前失败贴错标签', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-48',
          status: 'failed',
          events: [
            {
              id: 1,
              taskId: 'T-48',
              kind: 'transition',
              payload: {
                from: 'wait_review',
                to: 'failed',
                reason: 'review_rejected',
                actor: 'user'
              },
              at: iso(T0)
            },
            {
              id: 2,
              taskId: 'T-48',
              kind: 'transition',
              payload: { from: 'failed', to: 'queued', reason: 'resumed_by_user', actor: 'user' },
              at: iso(T0 + 1000)
            },
            {
              id: 3,
              taskId: 'T-48',
              kind: 'transition',
              payload: {
                from: 'running',
                to: 'failed',
                reason: 'timeout_final',
                actor: 'scheduler'
              },
              at: iso(T0 + 2000)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0]).toMatchObject({
      failClass: 'runtime_failure',
      failReason: 'timeout_final'
    })
  })

  it('rejected 与 review_rejected 投影出不同原文（写侧三元分叉是刻意的，不许在数据里并掉）', async () => {
    const rows = ['rejected', 'review_rejected'].map((reason, i) => ({
      id: `T-4${i}`,
      status: 'failed',
      events: [
        {
          id: 1,
          taskId: `T-4${i}`,
          kind: 'transition',
          payload: { from: 'queued', to: 'failed', reason, actor: 'user' },
          at: iso(T0)
        }
      ]
    }))
    const { observer, posted } = build({ store: fakeStore(rows) })
    await observer.emit()
    const views = Object.fromEntries(posted[0].tasks.map((view) => [view.id, view]))
    expect(views['T-40'].failReason).toBe('rejected')
    expect(views['T-41'].failReason).toBe('review_rejected')
    expect(views['T-40'].failClass).toBe(views['T-41'].failClass)
  })

  it('老库形状：failed 但时间线里根本没有 transition 事件 → 三个字段整体缺省，不写空串冒充', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-99',
          status: 'failed',
          events: [
            {
              id: 1,
              taskId: 'T-99',
              kind: 'launched',
              payload: { branch: 'agent/T-99' },
              at: iso(T0)
            }
          ]
        },
        { id: 'T-100', status: 'failed', events: [] }
      ])
    })
    await observer.emit()
    for (const view of posted[0].tasks) {
      expect(view.failClass).toBeUndefined()
      expect(view.failReason).toBeUndefined()
      expect(view.failActor).toBeUndefined()
    }
  })

  it('有 transition 但 payload 没 reason → 显式 unclassified（不是「没有原因」也不是「算故障」）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-101',
          status: 'failed',
          events: [
            {
              id: 1,
              taskId: 'T-101',
              kind: 'transition',
              payload: { from: 'running', to: 'failed' },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0]).toMatchObject({ failClass: 'unclassified', failReason: '' })
  })

  it('非 failed 行不投影分类（done 的 review_approved 不是故障原因）', async () => {
    const { observer, posted } = build({
      store: fakeStore([
        {
          id: 'T-102',
          status: 'done',
          events: [
            {
              id: 1,
              taskId: 'T-102',
              kind: 'transition',
              payload: {
                from: 'wait_review',
                to: 'done',
                reason: 'review_approved',
                actor: 'user'
              },
              at: iso(T0)
            }
          ]
        }
      ])
    })
    await observer.emit()
    expect(posted[0].tasks[0].failClass).toBeUndefined()
  })

  it('failProjectionOf：事件数组非数组/含 null 元素也不抛错（读路径一律不炸）', () => {
    expect(failProjectionOf(undefined)).toBeNull()
    expect(failProjectionOf(null)).toBeNull()
    expect(failProjectionOf([null, { kind: 'note', payload: null }])).toBeNull()
    expect(failProjectionOf([{ kind: 'transition', payload: '坏形状' }])).toEqual({
      failClass: 'unclassified',
      failReason: '',
      failActor: ''
    })
  })
})

describe('F-724 第 1 轮：hostSessions（未纳管的本机活跃会话，只读投影）', () => {
  /** 带 agent.listSessions 通道的 host：capability=false 模拟旧宿主 / 没声明 history:read。 */
  function hostWithSessions({ sessions = { sessions: [] }, error = null, capability = true } = {}) {
    const base = fakeHost()
    return {
      ...base,
      has: (method) => (method === 'agent.listSessions' ? capability : true),
      agent: {
        ...base.agent,
        listSessions: vi.fn(async () => {
          if (error) throw error
          return sessions
        })
      }
    }
  }

  /** 宿主 agent.listSessions 的真机行形状（plugin-host-api-agent-history.ts:26-59）。 */
  const session = (sessionId, { running = true, at = T0, title = `会话 ${sessionId}` } = {}) => ({
    sessionId,
    agent: 'claude-code',
    title,
    workspaceId: null,
    hostId: 'local',
    branch: 'main',
    createdAt: at,
    updatedAt: at,
    messageCount: 3,
    totalTokens: 1200,
    running
  })

  const unavailableAudits = (store) =>
    store.__audits.filter((entry) => entry.kind === 'observer.host_sessions_unavailable')

  it('无能力（host.has 回 false）→ 一次都不调，字段整体缺省且不写审计', async () => {
    const store = fakeStore()
    const host = hostWithSessions({
      capability: false,
      sessions: { sessions: [session('sess-running')] }
    })
    const { observer } = build({ store, host })
    await observer.pollNow()
    expect(host.agent.listSessions).not.toHaveBeenCalled()
    expect('hostSessions' in (await observer.snapshot())).toBe(false)
    expect(unavailableAudits(store)).toEqual([])
  })

  it('读失败 → 字段整体缺省 + 一条 observer.host_sessions_unavailable 审计（同一错误不逐轮刷屏）', async () => {
    const store = fakeStore()
    const host = hostWithSessions({
      error: Object.assign(new Error('host call "agent.listSessions" 失败 [consent_required]: x'), {
        code: 'consent_required'
      })
    })
    const { observer, posted } = build({ store, host })
    await observer.pollNow()
    await observer.pollNow()
    expect('hostSessions' in posted[posted.length - 1]).toBe(false)
    const audits = unavailableAudits(store)
    expect(audits).toHaveLength(1)
    expect(audits[0].detail.message).toContain('agent.listSessions')
  })

  it('形状不对（没有 sessions 数组）→ 按读失败处理，绝不虚报空数组', async () => {
    const store = fakeStore()
    const host = hostWithSessions({ sessions: { truncated: false } })
    const { observer, posted } = build({ store, host })
    await observer.pollNow()
    expect('hostSessions' in posted[0]).toBe(false)
    expect(unavailableAudits(store)).toHaveLength(1)
  })

  it('读到但本机确实没有会话 → items: []（「确实没有」与「没读到」不互相冒充）', async () => {
    const host = hostWithSessions({ sessions: { sessions: [] } })
    const { observer, posted } = build({ store: fakeStore(), host })
    await observer.pollNow()
    expect(posted[0].hostSessions).toEqual({ items: [], truncated: false })
    expect((await observer.snapshot()).hostSessions).toEqual({ items: [], truncated: false })
  })

  it('只留 running 且未纳管的：running:false、launched 锚点同 id 的被过滤；sessionLost 的锚点与非 launched 的 sessionId 都不算纳管', async () => {
    const store = fakeStore([
      {
        id: 'T-1',
        status: 'running',
        events: [
          {
            id: 1,
            taskId: 'T-1',
            kind: 'launched',
            payload: { sessionId: 'sess-managed' },
            at: iso(T0)
          }
        ]
      },
      {
        id: 'T-2',
        status: 'running',
        events: [
          {
            id: 2,
            taskId: 'T-2',
            kind: 'launched',
            payload: { sessionId: 'sess-lost', sessionLost: true },
            at: iso(T0)
          }
        ]
      },
      {
        id: 'T-3',
        status: 'running',
        events: [
          // 非 launched 行 payload 里也有 sessionId：调度侧从不据此认领，故不算纳管锚点。
          { id: 3, taskId: 'T-3', kind: 'note', payload: { sessionId: 'sess-note' }, at: iso(T0) }
        ]
      }
    ])
    const host = hostWithSessions({
      sessions: {
        sessions: [
          session('sess-idle', { running: false, at: T0 + 5000 }),
          session('sess-managed', { at: T0 + 4000 }),
          session('sess-lost', { at: T0 + 3000 }),
          session('sess-note', { at: T0 + 2000 })
        ]
      }
    })
    const { observer } = build({ store, host })
    await observer.pollNow()
    const reading = (await observer.snapshot()).hostSessions
    expect(reading.items.map((item) => item.sessionId)).toEqual(['sess-lost', 'sess-note'])
    expect(reading.items[0]).toEqual({
      sessionId: 'sess-lost',
      agent: 'claude-code',
      title: '会话 sess-lost',
      branch: 'main',
      updatedAt: iso(T0 + 3000)
    })
    expect(reading.truncated).toBe(false)
  })

  it('超过 20 条按 updatedAt 倒序截断并置 truncated（发帧与 fleet.snapshot 两条出口同一读数）', async () => {
    const host = hostWithSessions({
      sessions: {
        sessions: Array.from({ length: 25 }, (_, i) => session(`s${i}`, { at: T0 + i * 1000 }))
      }
    })
    const { observer, posted } = build({ store: fakeStore(), host })
    await observer.pollNow()
    for (const reading of [posted[0].hostSessions, (await observer.snapshot()).hostSessions]) {
      expect(reading.items).toHaveLength(20)
      expect(reading.truncated).toBe(true)
      expect(reading.items.map((item) => item.updatedAt)).toEqual(
        Array.from({ length: 20 }, (_, i) => iso(T0 + (24 - i) * 1000))
      )
    }
  })
})

describe('构造校验', () => {
  it('缺 store / host / post 时抛 TypeError', () => {
    expect(() => createObserver({ host: fakeHost(), post: () => {} })).toThrow(TypeError)
    expect(() => createObserver({ store: fakeStore(), post: () => {} })).toThrow(TypeError)
    expect(() => createObserver({ store: fakeStore(), host: fakeHost() })).toThrow(TypeError)
  })
})
