// @vitest-environment happy-dom
/**
 * S5（PRD F-707）抽屉「轮次」区的口径测试。
 *
 * 钉的是**口径与诚实性**，不是长相：
 * - run 归并去重跟着 task.events 走（新→旧），一颗钮 = 板面能证实的一个轮次；
 * - 「列表不全」的**两个**原因（最近 20 条窗口 / observer 的按内容折叠）都在文案里，
 *   既不摆看起来完整的轮次总数，也不说「全部轮次」；
 * - runId 整列缺省 或 全为 null → 不出分组，且绝不伪造一个「第 1 轮」；
 * - 按需：开抽屉一条 run 级 fleet.why 都不发，点了才发（input 带 runId），再点收起也不重发；
 * - 带 runId 的链里 `source:'audit'` 的条目有条目标签 + 「含任务级审计」图例——混入不许说成这一轮发生的。
 * 另加一条对拍：板面文案里写的窗口大小必须等于 observer 投影事件用的那个上限，否则是在谎报自己看了多少。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { EVENT_VIEW_MAX } from '../worker/observer/observer.mjs'
import { RUN_WINDOW_EVENTS, mountBoard, runGroupsOf } from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

function task(overrides: Record<string, unknown> = {}): FleetTaskView {
  return {
    id: 'T-1',
    title: '看轮次',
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
    events: RUNNED_EVENTS,
    ...overrides
  } as unknown as FleetTaskView
}

/** 一轮一条的板面事件流（新→旧，observer 的 TaskEventView 形状）。 */
const RUNNED_EVENTS: FleetTaskEventView[] = [
  { kind: 'output', text: '最新一条', at: '2026-12-07T10:09:00.000Z', runId: 'r-2' },
  { kind: 'output', text: '两轮都发过', at: '2026-12-07T10:08:00.000Z', runId: 'r-1' },
  { kind: 'transition', text: 'r2 里的迁移', at: '2026-12-07T10:07:00.000Z', runId: 'r-2' },
  { kind: 'transition', text: 'r1 里的迁移', at: '2026-12-07T10:06:00.000Z', runId: 'r-1' },
  { kind: 'launched', text: '', at: '2026-12-07T10:05:00.000Z', runId: null }
]

/** 任务级链（不带 runId 的既有 fleet.why 响应，F-602）。 */
const TASK_CHAIN = [
  { at: '2026-12-07T10:09:00.000Z', kind: 'output', source: 'event', text: '最新一条' }
]

/** 某一轮的链：一条本轮事件 + 一条**混进来的任务级审计**（audit 行没有 run 归属）。 */
const RUN_CHAINS: Record<string, Array<Record<string, unknown>>> = {
  'r-2': [
    { at: '2026-12-07T10:09:00.000Z', kind: 'output', source: 'event', text: '最新一条' },
    { at: '2026-12-07T10:07:00.000Z', kind: 'transition', source: 'event', text: 'r2 里的迁移' },
    { at: '2026-12-07T10:04:00.000Z', kind: 'circuit_open', source: 'audit', text: '连续失败开闸' }
  ],
  'r-1': [
    { at: '2026-12-07T10:08:00.000Z', kind: 'output', source: 'event', text: '两轮都发过' },
    { at: '2026-12-07T10:06:00.000Z', kind: 'transition', source: 'event', text: 'r1 里的迁移' }
  ]
}

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null = null
/** 发过的 fleet.why 入参（按顺序）。按需展开的铁律就落在这里：未点击时不得出现带 runId 的一条。 */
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

/** 挂一块板；why 处理器按入参分叉（带 runId → 这一轮的链，不带 → 任务级链），并记下每一次入参。 */
function setup(tasks: FleetTaskView[], whyHandler?: (input: unknown) => unknown): void {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  whyCalls = []
  const handler = (name: string, input: unknown): unknown => {
    switch (name) {
      case REQUESTS.snapshot:
        return {
          revision: 7,
          tasks,
          projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
        }
      case REQUESTS.why: {
        whyCalls.push((input ?? {}) as Record<string, unknown>)
        if (whyHandler) return whyHandler(input)
        const runId = (input as { runId?: unknown }).runId
        return {
          taskId: 'T-1',
          chain: typeof runId === 'string' ? (RUN_CHAINS[runId] ?? []) : TASK_CHAIN
        }
      }
      case REQUESTS.diff:
        return { pages: 1, page: 1, lines: 0, patch: '' }
      case REQUESTS.command:
        return { ok: true, command: 'fleet.cleanup', message: '', path: null }
      case REQUESTS.githubTokenStatus:
        return {
          ok: true,
          key: 'github_token',
          configured: true,
          state: 'present',
          length: 40,
          protection: 'os-keyring',
          setAt: '2026-12-09T06:30:00.000Z',
          setAtSource: 'orca.storage'
        }
      default:
        return { ok: true }
    }
  }
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => handler(name, input))
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
}

/** 挂板 + 开抽屉：轮次区只在抽屉里，所以每条用例都得先点到卡。 */
async function openTask(target: FleetTaskView): Promise<void> {
  setup([target])
  await waitUntil(shown(`card-${target.id}`), '卡片没出来')
  click(byTestId(`card-${target.id}`))
  await waitUntil(shown('runs'), '轮次区没出来')
}

/** 默认那份带轮次的事件流开一次抽屉。 */
async function openDrawer(id = 'T-1'): Promise<void> {
  await openTask(task({ id }))
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('runGroupsOf（轮次归并的纯函数口径）', () => {
  it('按 task.events 的顺序（新→旧）归并去重，只收非空字符串 runId', () => {
    const { groups, ungroupable } = runGroupsOf(RUNNED_EVENTS)
    expect(ungroupable).toBeNull()
    // 首见即收，事件流本身新→旧 → 最近出现的轮次在前；null 那条不进分组。
    expect(groups.map((group) => group.runId)).toEqual(['r-2', 'r-1'])
  })

  it('三态分开：全 null → all-null，整列缺省 → unknown，没有事件 → no-events', () => {
    expect(runGroupsOf([]).ungroupable).toBe('no-events')
    expect(runGroupsOf(undefined).ungroupable).toBe('no-events')
    expect(
      runGroupsOf([
        { kind: 'a', text: '', at: 'x', runId: null },
        { kind: 'b', text: '', at: 'y', runId: null }
      ]).ungroupable
    ).toBe('all-null')
    expect(
      runGroupsOf([
        { kind: 'a', text: '', at: 'x' },
        { kind: 'b', text: '', at: 'y' }
      ]).ungroupable
    ).toBe('unknown')
    // 混着来：只要有一行带非空 runId 就能分组（其余行只是这一条没有轮次）。
    expect(runGroupsOf([{ kind: 'a', text: '', at: 'x', runId: 'r-1' }]).groups).toHaveLength(1)
  })

  // §1.5.1 的沟：读成 snake_case 就永远是 undefined → 判 unknown → 板面永不出分组。
  it('只认驼峰：库里那列 run_id 混进行里也不算轮次归属', () => {
    const rows = [
      { kind: 'a', text: '', at: 'x' },
      { kind: 'b', text: '', at: 'y' }
    ] as unknown as FleetTaskEventView[]
    ;(rows[0] as Record<string, unknown>).run_id = 'r-9'
    expect(runGroupsOf(rows).ungroupable).toBe('unknown')
  })

  it('板面文案里的窗口大小 = observer 投影事件用的上限（对拍，不许谎报）', () => {
    expect(RUN_WINDOW_EVENTS).toBe(EVENT_VIEW_MAX)
  })
})

describe('抽屉轮次区：列表、标注与不分组', () => {
  it('一颗钮一个轮次，按最近出现排序；未点击前一条 run 级 fleet.why 都不发', async () => {
    await openDrawer()
    const buttons = Array.from(byTestId('run-list').querySelectorAll('button'))
    expect(buttons.map((btn) => btn.getAttribute('data-testid'))).toEqual(['run-r-2', 'run-r-1'])
    expect(buttons[0].textContent).toContain('r-2')
    // 抽屉打开即发的只有既有的任务级 why（F-602），run 级必须一条都没有。
    await waitUntil(() => whyCalls.length > 0, '任务级 fleet.why 没发出去')
    expect(whyCalls.filter((call) => 'runId' in call)).toEqual([])
    expect(whyCalls).toEqual([{ taskId: 'T-1' }])
    expect(queryByTestId('run-chain')).toBeNull()
    // 不摆「看起来完整」的轮次总数。
    expect(byTestId('runs').textContent).not.toMatch(/全部轮次|共\s*\d+\s*轮/)
    disposeBoard?.()
    disposeBoard = null
  })

  it('列表不全的两个原因都写明：最近 20 条窗口 + 按内容折叠掉一轮', async () => {
    await openDrawer()
    const note = byTestId('runs-note').textContent ?? ''
    expect(note).toContain(`最近 ${RUN_WINDOW_EVENTS} 条事件`)
    expect(note).toContain('折叠')
    expect(note).toContain('轮')
    // 链与事件流不是同一份账，这一点也提前说清（点开后的图例见下一组用例）。
    disposeBoard?.()
    disposeBoard = null
  })

  it('runId 全为 null → 不出分组，明说无法按轮次分组，且不伪造「第 1 轮」', async () => {
    await openTask(
      task({
        events: [
          { kind: 'output', text: '甲', at: '2026-12-07T10:09:00.000Z', runId: null },
          { kind: 'launched', text: '', at: '2026-12-07T10:08:00.000Z', runId: null }
        ]
      })
    )
    expect(byTestId('runs-ungroupable').textContent).toContain('无法按轮次分组')
    expect(byTestId('runs-ungroupable').textContent).toContain('都没有轮次归属')
    expect(queryByTestId('run-list')).toBeNull()
    expect(byTestId('runs').textContent).not.toContain('第 1 轮')
    disposeBoard?.()
    disposeBoard = null
  })

  it('整列没有 runId（老快照）→ 同样不出分组，说的是「无从得知」而不是「确认没有」', async () => {
    await openTask(
      task({
        events: [
          { kind: 'output', text: '甲', at: '2026-12-07T10:09:00.000Z' },
          { kind: 'launched', text: '', at: '2026-12-07T10:08:00.000Z' }
        ]
      })
    )
    const note = byTestId('runs-ungroupable').textContent ?? ''
    expect(note).toContain('无法按轮次分组')
    expect(note).toContain('无从得知')
    expect(queryByTestId('run-list')).toBeNull()
    expect(byTestId('runs').textContent).not.toContain('第 1 轮')
    disposeBoard?.()
    disposeBoard = null
  })

  it('没有事件流也不崩：轮次区照样给出「无法按轮次分组」', async () => {
    await openTask(task({ events: undefined }))
    expect(byTestId('runs-ungroupable').textContent).toContain('无法按轮次分组')
    disposeBoard?.()
    disposeBoard = null
  })
})

describe('点开某一轮（fleet.why 带 runId，按需）', () => {
  it('点击才发请求，入参是 { taskId, runId }，链落在轮次区里', async () => {
    await openDrawer()
    click(byTestId('run-r-2'))
    await waitUntil(shown('run-chain'))
    expect(byTestId('run-chain').textContent).toContain('r-2')
    const runCalls = whyCalls.filter((call) => 'runId' in call)
    expect(runCalls).toEqual([{ taskId: 'T-1', runId: 'r-2' }])
    await waitUntil(() => byTestId('run-chain').textContent.includes('r2 里的迁移'))
    disposeBoard?.()
    disposeBoard = null
  })

  it('混入的任务级审计：逐条挂标签 + 一条图例，明写不属于这一轮', async () => {
    await openDrawer()
    click(byTestId('run-r-2'))
    await waitUntil(() => byTestId('run-chain').textContent.includes('连续失败开闸'))
    const tags = byTestId('run-chain').querySelectorAll('[data-testid="run-audit-tag"]')
    expect(tags).toHaveLength(1)
    expect(tags[0].textContent).toBe('任务级审计')
    const legend = byTestId('run-audit-note').textContent ?? ''
    expect(legend).toContain('含任务级审计')
    expect(legend).toContain('不属于这一轮')
    // 链里可能出现板面事件流没有的事件，这条也得写在区里。
    expect(byTestId('run-chain-note').textContent).toContain('可能出现上面事件流里没有的事件')
    disposeBoard?.()
    disposeBoard = null
  })

  it('再点同一颗钮收起：不重发请求，链区摘掉', async () => {
    await openDrawer()
    click(byTestId('run-r-2'))
    await waitUntil(() => byTestId('run-chain').textContent.includes('连续失败开闸'))
    expect(whyCalls.filter((call) => 'runId' in call)).toHaveLength(1)
    click(byTestId('run-r-2'))
    await waitUntil(() => queryByTestId('run-chain') === null, '链没收起来')
    expect(whyCalls.filter((call) => 'runId' in call)).toHaveLength(1)
    disposeBoard?.()
    disposeBoard = null
  })

  it('换一轮即换一份链：r-1 里没有 r-2 的条目，且没有审计混入就不摆审计图例', async () => {
    await openDrawer()
    click(byTestId('run-r-2'))
    await waitUntil(() => byTestId('run-chain').textContent.includes('连续失败开闸'))
    click(byTestId('run-r-1'))
    await waitUntil(() => byTestId('run-chain').textContent.includes('r1 里的迁移'))
    expect(byTestId('run-chain').textContent).not.toContain('连续失败开闸')
    expect(queryByTestId('run-audit-note')).toBeNull()
    expect(byTestId('run-chain').querySelectorAll('[data-testid="run-audit-tag"]')).toHaveLength(0)
    expect(whyCalls.filter((call) => 'runId' in call).map((call) => call.runId)).toEqual([
      'r-2',
      'r-1'
    ])
    disposeBoard?.()
    disposeBoard = null
  })

  it('该轮的链为空：给「这一轮暂无记录」空态，不影响任务级 why 区', async () => {
    setup([task()])
    fake.plugin.__setHandler(REQUESTS.why, (input) => {
      whyCalls.push((input ?? {}) as Record<string, unknown>)
      return { taskId: 'T-1', chain: [] }
    })
    await waitUntil(shown('card-T-1'))
    click(byTestId('card-T-1'))
    await waitUntil(shown('runs'))
    click(byTestId('run-r-2'))
    await waitUntil(() => queryByTestId('run-chain-empty') !== null)
    expect(byTestId('run-chain-empty').textContent).toBe('这一轮暂无记录')
    expect(queryByTestId('run-chain-error')).toBeNull()
    disposeBoard?.()
    disposeBoard = null
  })

  it('run 级请求失败：链区行内 alert，抽屉不崩（复用 WhyViewState 的 error 态）', async () => {
    setup([task()])
    fake.plugin.__setHandler(REQUESTS.why, (input) => {
      const call = (input ?? {}) as Record<string, unknown>
      whyCalls.push(call)
      if ('runId' in call) throw new Error('worker 没起')
      return { taskId: 'T-1', chain: TASK_CHAIN }
    })
    await waitUntil(shown('card-T-1'))
    click(byTestId('card-T-1'))
    await waitUntil(shown('runs'))
    click(byTestId('run-r-2'))
    await waitUntil(() => queryByTestId('run-chain-error') !== null)
    expect(byTestId('run-chain-error').getAttribute('role')).toBe('alert')
    expect(byTestId('run-chain-error').textContent).toBe('worker 没起')
    expect(queryByTestId('drawer')).toBeTruthy()
    expect(byTestId('why').textContent).toContain('最新一条')
    disposeBoard?.()
    disposeBoard = null
  })
})
