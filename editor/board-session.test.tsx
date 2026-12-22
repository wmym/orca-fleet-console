// @vitest-environment happy-dom
/**
 * S5b（PRD F-707 剩下那一半）+ S5d（失效单独一档）抽屉「轮次」区的**会话锚点**口径测试。
 *
 * 钉的是判据与诚实性，不是长相：
 * - 每轮取「最新一条**满足判据**的 launched」（最新那条常常是 null 的无头首轮，取它会说成没有锚点）；
 * - 「本来就没有」与「D84 判它失效」**不再共用一档**（S5d）：同一行 launched 投影出的 `sessionLost`
 *   为 true 时念「已失效」，为 false / 缺省时才念「还没有可复用的会话锚点」——44% 的 launched 天生
 *   没有 id，那是常态，不能拿来给故障背书；点开链后按 audit kind 数出的那条失效说明照旧保留
 *   （链内行级证据，audit 行没有 run 归属，不归到某一轮，跟关抽屉档位不是替代关系）；
 * - 别的 kind 的 payload 带 sessionId / sessionLost 也不算锚点、也不分失效档（调度侧只读 launched）；
 *   整列缺省说「无从得知」不说「没有」；脏值 `'true'` / `1` 由 observer 按 false 投影；
 * - 有 sid 却拿不到 run 归属的锚点落「未归属轮次」，不许静默丢掉；完整 id 只在 title 里；
 * - 按需不许退化：锚点（含失效档）全部来自已在手上的 task.events，未点击轮次钮时 run 级 fleet.why
 *   仍是 0 条；
 * - 失效审计只按 entry.kind 数条（绝不解析 auditChainText 兜底出的紧凑 JSON 抠锚点）。
 * 另加两条对拍：轮次区的锚点列名 = observer 投影用的那个；抄来的审计 kind = runner 导出的那两个常量。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import {
  SESSION_DISPLACED_AUDIT_KIND,
  SESSION_LOST_AUDIT_KIND
} from '../worker/host/orca-runner.mjs'
import { eventSessionId, eventSessionLost } from '../worker/observer/observer.mjs'
import { mountBoard, runGroupsOf, SESSION_AUDIT_KINDS } from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

function task(overrides: Record<string, unknown> = {}): FleetTaskView {
  return {
    id: 'T-1',
    title: '看锚点',
    status: 'running',
    lane: 'running',
    projectId: 'p-orca',
    agentKind: 'qoder',
    base: 'main',
    branch: 'agent/T-1',
    worktreeName: 'agent-T-1',
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:12:00.000Z',
    elapsedMs: 732000,
    timeoutSec: 1800,
    usage: { turns: 4, tokens: 1000 },
    needsYou: null,
    review: null,
    lastEvent: 'output: 最新一条',
    unseen: false,
    events: ANCHORED_EVENTS,
    ...overrides
  } as unknown as FleetTaskView
}

/** 板面事件流（新→旧，observer 的 TaskEventView 形状）。 */
const ANCHORED_EVENTS: FleetTaskEventView[] = [
  { kind: 'output', text: '最新一条', at: '2026-12-07T10:10:00.000Z', runId: 'r-2' },
  // r-2：最新一条 launched 是续跑轮的无 id 记录，上一轮补记的那条才带 id → 锚点取后者（最新满足判据）。
  { kind: 'launched', text: '', at: '2026-12-07T10:09:00.000Z', runId: 'r-2', sessionId: null },
  {
    kind: 'launched',
    text: 'agent-T-1 · agent/T-1',
    at: '2026-12-07T10:08:00.000Z',
    runId: 'r-2',
    sessionId: '702a39e1-4c1f-4a2b-9d3e-lockeddown'
  },
  // r-1：只有无头首轮那条（sessionId 恒 null）→ 「还没有可复用的会话锚点」。
  { kind: 'launched', text: '', at: '2026-12-07T10:05:00.000Z', runId: 'r-1', sessionId: null },
  // 有真锚点但拿不到 run 归属（真机 346 条 launched 里 14 条如此）→ 落「未归属轮次」。
  {
    kind: 'launched',
    text: '',
    at: '2026-12-07T10:04:00.000Z',
    runId: null,
    sessionId: 'sess-orphan'
  }
]

/**
 * S5d 的失效档素材：r-3 最新那条 launched 被 D84 判失效（sessionId null + sessionLost true），
 * r-1 仍是无头首轮那条（sessionId null、失效列缺省）。两轮必须念成两句话。
 */
const LOST_EVENTS: FleetTaskEventView[] = [
  { kind: 'output', text: '最新一条', at: '2026-12-07T10:11:00.000Z', runId: 'r-3' },
  {
    kind: 'launched',
    text: '',
    at: '2026-12-07T10:10:00.000Z',
    runId: 'r-3',
    sessionId: null,
    sessionLost: true
  },
  { kind: 'launched', text: '', at: '2026-12-07T10:05:00.000Z', runId: 'r-1', sessionId: null }
]

/** 一条链：本轮事件 + 两条**任务级**会话失效审计（正文是 auditChainText 兜底出的紧凑 JSON）。 */
const RUN_CHAIN = [
  { at: '2026-12-07T10:10:00.000Z', kind: 'output', source: 'event', text: '最新一条' },
  {
    at: '2026-12-07T10:09:30.000Z',
    kind: SESSION_LOST_AUDIT_KIND,
    source: 'audit',
    text: `{"oldSessionId":"sess-corpse","newSessionId":"sess-new","paneKey":"term-1"}`
  },
  {
    at: '2026-12-07T10:09:40.000Z',
    kind: SESSION_DISPLACED_AUDIT_KIND,
    source: 'audit',
    text: '{"anchorSessionId":"702a39e1","observedSessionId":"9a697ada","paneKey":"term-1","terminalId":"t-9"}'
  }
]

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null = null
/** 发过的 fleet.why 入参（按顺序）：按需的铁律就落在这里——未点击不得出现带 runId 的一条。 */
let whyCalls: Array<Record<string, unknown>>

const queryByTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const byTestId = (id: string): HTMLElement => {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}
const click = (node: HTMLElement): void => {
  node.click()
}
const shown = (id: string) => (): boolean => queryByTestId(id) !== null

async function waitUntil(
  condition: () => boolean,
  message = 'condition not met in time'
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let ok = false
    try {
      ok = condition()
    } catch {
      ok = false
    }
    if (ok) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

function setup(target: FleetTaskView): void {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  whyCalls = []
  const handler = (name: string, input: unknown): unknown => {
    switch (name) {
      case REQUESTS.snapshot:
        return {
          revision: 7,
          tasks: [target],
          projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
        }
      case REQUESTS.why: {
        const call = (input ?? {}) as Record<string, unknown>
        whyCalls.push(call)
        return { taskId: target.id, chain: 'runId' in call ? RUN_CHAIN : [] }
      }
      case REQUESTS.diff:
        return { pages: 1, page: 1, lines: 0, patch: '' }
      case REQUESTS.command:
        return { ok: true, command: 'fleet.cleanup', message: '', path: null }
      case REQUESTS.githubTokenStatus:
        return { ok: true, key: 'github_token', configured: true, state: 'present', length: 40 }
      default:
        return { ok: true }
    }
  }
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => handler(name, input))
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
}

/** 挂板 + 开抽屉：锚点只长在轮次区里，所以每条用例都得先点到卡。 */
async function openDrawer(target: FleetTaskView): Promise<void> {
  setup(target)
  await waitUntil(shown(`card-${target.id}`), '卡片没出来')
  click(byTestId(`card-${target.id}`))
  await waitUntil(shown('runs'), '轮次区没出来')
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('runGroupsOf 的会话锚点口径（纯函数）', () => {
  it('同轮两条 launched：最新那条 null、旧那条有 id → 取「最新满足判据」那条', () => {
    const { groups } = runGroupsOf(ANCHORED_EVENTS)
    const r2 = groups.find((group) => group.runId === 'r-2')
    expect(r2?.session).toBe('anchored')
    expect(r2?.sessionId).toBe('702a39e1-4c1f-4a2b-9d3e-lockeddown')
  })

  it('该轮只有无头首轮那条（null）→ 走「没有可用锚点」，不冒充有锚点、也不冒充分组失效', () => {
    const { groups } = runGroupsOf(ANCHORED_EVENTS)
    const r1 = groups.find((group) => group.runId === 'r-1')
    expect(r1?.session).toBe('none')
    expect(r1?.sessionId).toBeNull()
  })

  it('S5d 拆档：sessionLost:true 的 launched 让这一轮走「失效」，同一张卡的无头首轮仍是「没有可用锚点」', () => {
    const { groups } = runGroupsOf(LOST_EVENTS)
    const r3 = groups.find((group) => group.runId === 'r-3')
    expect(r3?.session).toBe('lost')
    expect(r3?.sessionId).toBeNull()
    // 同一份 payload 上两个投影必须同意（worker 侧的 null 从此分得出原因，不靠 audit）。
    const corpse = { kind: 'launched', payload: { sessionId: 'corpse', sessionLost: true } }
    expect(eventSessionId(corpse)).toBeNull()
    expect(eventSessionLost(corpse)).toBe(true)
    expect(groups.find((group) => group.runId === 'r-1')?.session).toBe('none')
  })

  it('S5d 不新造排序：本轮只要有可用锚点仍优先 anchored；最新那条没失效就按最新念常态', () => {
    // 事件流新→旧。既有优先级 = 取最新满足判据那条，失效档只是把 null 那一档再分叉，不引进新排序。
    expect(
      runGroupsOf([
        { kind: 'launched', text: '', at: 'b', runId: 'r-9', sessionId: null, sessionLost: true },
        { kind: 'launched', text: '', at: 'a', runId: 'r-9', sessionId: 'sess-old' }
      ] as unknown as FleetTaskEventView[]).groups[0].session
    ).toBe('anchored')
    expect(
      runGroupsOf([
        { kind: 'launched', text: '', at: 'b', runId: 'r-9', sessionId: null },
        { kind: 'launched', text: '', at: 'a', runId: 'r-9', sessionId: null, sessionLost: true }
      ] as unknown as FleetTaskEventView[]).groups[0].session
    ).toBe('none')
  })

  it('S5d 脏数据：非 launched 行的 sessionLost:true 既不算锚点也不分失效档（投影本就整列缺省）', () => {
    const rows = [
      {
        kind: 'transition',
        text: '',
        at: '2026-12-07T10:10:00.000Z',
        runId: 'r-7',
        sessionLost: true
      },
      { kind: 'launched', text: '', at: '2026-12-07T10:09:00.000Z', runId: 'r-7', sessionId: null }
    ] as unknown as FleetTaskEventView[]
    expect(runGroupsOf(rows).groups[0].session).toBe('none')
    expect(eventSessionLost({ kind: 'transition', payload: { sessionLost: true } })).toBeUndefined()
    // 脏值由 observer 按 false 投影（严格 === true 才算失效），板面拿到的就是常态档。
    expect(
      eventSessionLost({ kind: 'launched', payload: { sessionId: 'live', sessionLost: 'true' } })
    ).toBe(false)
    expect(
      eventSessionId({ kind: 'launched', payload: { sessionId: 'live', sessionLost: 1 } })
    ).toBe('live')
  })

  it('非 launched 行的 payload 带 sessionId 也不算锚点：这一轮只说「没有 launched 记录」', () => {
    // 板面读的是 observer 的投影，而投影只给 launched（见 worker 的 eventSessionId）；
    // 这里同时钉住「就算快照脏了一条非 launched 的 sessionId，板面也只按 launched 分档」。
    const rows = [
      {
        kind: 'headless_result',
        text: '',
        at: '2026-12-07T10:10:00.000Z',
        runId: 'r-3',
        sessionId: 'sess-x'
      },
      { kind: 'output', text: '', at: '2026-12-07T10:09:00.000Z', runId: 'r-3' }
    ] as unknown as FleetTaskEventView[]
    expect(runGroupsOf(rows).groups[0].session).toBe('no-launch')
    expect(
      eventSessionId({ kind: 'headless_result', payload: { sessionId: 'sess-x' } })
    ).toBeUndefined()
  })

  it('launched 整列没带 sessionId（老快照）→ 「无从得知」，不写「没有可用锚点」', () => {
    const { groups } = runGroupsOf([
      { kind: 'launched', text: '', at: '2026-12-07T10:08:00.000Z', runId: 'r-1' }
    ])
    expect(groups[0].session).toBe('unknown')
    expect(groups[0].sessionId).toBeNull()
  })

  it('有 sid 但拿不到 run 归属（runId null / 整列缺省）→ 落 unattributed，不静默丢掉', () => {
    const { unattributed } = runGroupsOf(ANCHORED_EVENTS)
    expect(unattributed).toEqual(['sess-orphan'])
    expect(
      runGroupsOf([
        {
          kind: 'launched',
          text: '',
          at: '2026-12-07T10:08:00.000Z',
          sessionId: 'sess-no-run-column'
        }
      ]).unattributed
    ).toEqual(['sess-no-run-column'])
  })

  it('轮次分组本身不受影响：ungroupable 三态照旧（锚点是加性列，不改 S5 的口径）', () => {
    expect(runGroupsOf(ANCHORED_EVENTS).ungroupable).toBeNull()
    expect(runGroupsOf(ANCHORED_EVENTS).groups.map((group) => group.runId)).toEqual(['r-2', 'r-1'])
    expect(runGroupsOf([]).ungroupable).toBe('no-events')
    expect(
      runGroupsOf([{ kind: 'launched', text: '', at: 'x', runId: null, sessionId: null }])
        .ungroupable
    ).toBe('all-null')
    expect(
      runGroupsOf([{ kind: 'output', text: '', at: 'x', sessionId: 'sess-only' }]).ungroupable
    ).toBe('unknown')
  })

  it('对拍：抄来的审计 kind = runner 导出的那两个（漂移会让失效那条说明静默消失）', () => {
    expect([...SESSION_AUDIT_KINDS].sort()).toEqual(
      [SESSION_LOST_AUDIT_KIND, SESSION_DISPLACED_AUDIT_KIND].sort()
    )
  })
})

describe('抽屉轮次区的锚点一行（只读已有的 task.events）', () => {
  it('有锚点：屏上截断显示，完整 id 只在 title 里（能查到全量）', async () => {
    await openDrawer(task())
    const row = byTestId('run-anchor-r-2')
    expect(row.textContent).toContain('会话锚点')
    expect(row.textContent).toContain('702a39e1-4c1…')
    expect(row.textContent).not.toContain('lockeddown')
    expect(
      byTestId('run-anchor-r-2').querySelector('.run-anchor-id')?.getAttribute('title')
    ).toContain('702a39e1-4c1f-4a2b-9d3e-lockeddown')
    disposeBoard?.()
    disposeBoard = null
  })

  it('拿不到锚点那轮说「还没有可复用」，绝不写「丢失」——44% 的 launched 天生没有 id', async () => {
    await openDrawer(task())
    const none = byTestId('run-anchor-r-1').textContent ?? ''
    expect(none).toContain('这一轮还没有可复用的会话锚点')
    expect(none).toContain('无头首轮不回流')
    expect(byTestId('runs').textContent).not.toContain('丢失')
    disposeBoard?.()
    disposeBoard = null
  })

  it('S5d 关抽屉的失效档：念「已失效（D84…）」，不再念「无头首轮不回流」', async () => {
    await openDrawer(task({ events: LOST_EVENTS }))
    const lost = byTestId('run-anchor-r-3').textContent ?? ''
    expect(lost).toBe('这一轮的会话锚点已失效（D84：续跑没接上原会话）')
    expect(lost).not.toContain('无头首轮不回流')
    expect(byTestId('run-anchor-r-3').getAttribute('class')).toContain('lost')
    disposeBoard?.()
    disposeBoard = null
  })

  it('S5d 常态档逐字不动、且不含「失效」字样：一张卡上两句话各归各的', async () => {
    await openDrawer(task({ events: LOST_EVENTS }))
    const none = byTestId('run-anchor-r-1').textContent ?? ''
    expect(none).toBe('这一轮还没有可复用的会话锚点（无头首轮不回流）')
    expect(none).not.toContain('失效')
    disposeBoard?.()
    disposeBoard = null
  })

  it('归不进轮次的锚点单列一条「未归属轮次」，完整 id 在 title 里', async () => {
    await openDrawer(task())
    const orphan = byTestId('runs-unattributed').textContent ?? ''
    expect(orphan).toContain('未归属轮次')
    expect(orphan).toContain('sess-orphan')
    expect(byTestId('runs-unattributed').getAttribute('title')).toBe('sess-orphan')
    disposeBoard?.()
    disposeBoard = null
  })

  it('老快照（快照没带 sessionId 列）→ 说「无从得知」，不谎称这一轮没有锚点', async () => {
    await openDrawer(
      task({
        events: [
          { kind: 'launched', text: '', at: '2026-12-07T10:08:00.000Z', runId: 'r-1' },
          { kind: 'output', text: '甲', at: '2026-12-07T10:09:00.000Z', runId: 'r-1' }
        ]
      })
    )
    expect(byTestId('run-anchor-r-1').textContent).toContain('无从得知')
    expect(byTestId('runs').textContent).not.toContain('会话锚点（')
    disposeBoard?.()
    disposeBoard = null
  })

  it('锚点不新增请求面：未点击轮次钮时 run 级 fleet.why 仍是 0 条（不许把预取加回来）', async () => {
    await openDrawer(task())
    await waitUntil(() => whyCalls.length > 0, '任务级 fleet.why 没发出去')
    expect(whyCalls.filter((call) => 'runId' in call)).toEqual([])
    expect(queryByTestId('run-chain')).toBeNull()
    disposeBoard?.()
    disposeBoard = null
  })

  it('S5d 失效档也不新增请求面：抽屉关着就能念对，run 级 fleet.why 仍是 0 条', async () => {
    await openDrawer(task({ events: LOST_EVENTS }))
    await waitUntil(() => whyCalls.length > 0, '任务级 fleet.why 没发出去')
    expect(whyCalls.filter((call) => 'runId' in call)).toEqual([])
    expect(queryByTestId('run-chain')).toBeNull()
    // 失效那一行已经写在锚点里了：它靠 snapshot 已有的 sessionLost，不靠再发一次链。
    expect(byTestId('run-anchor-r-3').textContent).toContain('已失效')
    disposeBoard?.()
    disposeBoard = null
  })

  it('点开链：会话失效审计另给一条，明写不归到本轮，也不改写锚点行', async () => {
    await openDrawer(task())
    click(byTestId('run-r-2'))
    await waitUntil(shown('run-anchor-lost'), '失效审计那条说明没出来')
    const lost = byTestId('run-anchor-lost').textContent ?? ''
    expect(lost).toContain('锚点已失效（D84：续跑未接上原会话）')
    expect(lost).toContain('不能确定这属于上面哪一轮')
    // 锚点行仍是投影出来的那条 id，没被审计正文（兜底 JSON）里的 observed/anchor id 顶掉。
    const anchor = byTestId('run-anchor-r-2')
    expect(anchor.getAttribute('class')).toContain('anchored')
    expect(anchor.querySelector('.run-anchor-id')?.getAttribute('title')).not.toContain('sess-new')
    expect(anchor.querySelector('.run-anchor-id')?.getAttribute('title')).not.toContain('term-1')
    disposeBoard?.()
    disposeBoard = null
  })
})
