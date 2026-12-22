// @vitest-environment happy-dom
/**
 * S4（PRD F-705 / F-706）板内洞察的口径测试。
 *
 * 钉的是**计数口径**，不是长相：
 * - 失败分类聚合：一个任务只进一格，格数之和恒等于 failed 任务数；`taskFailureView` 返回 null
 *   的一条都不许进（把 running 标上 failClass 也不能混成失败）；
 * - `usage` 是 `number | null`：null 不进分子也不进分母，全空时是 null 而不是 0；
 * - 底座可用性只有三档（未验证 / 最近一次成功 / 最近一次失败），且
 *   **无观测 ≠ 可用**——不许出现「可用 / 不可用」这种插件侧无法自证的判词；
 * - 洞察不发任何请求（协议面数见 shared/fleet-protocol.mjs 头，洞察带自己一格都不新增），板面数字与卡片数对得上；
 * - F-708 起洞察带**默认折叠**：摘要与展开态同源（逐格取 .insight-head 文本）、全量重绘后
 *   开关状态保持、折叠不改任何计数。渲染类用例走 setup() 的自动展开，折叠态用例走 mountCollapsed()。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, REQUESTS } from '../shared/fleet-protocol.mjs'
import { CREATE_AGENT_KINDS, DEFAULT_CREATE_AGENT_KIND } from '../worker/host/task-actions.mjs'
import {
  FAIL_CLASSES,
  FAIL_CLASS_META,
  TERMINATION_REASON_LABELS,
  starvationLine,
  taskFailureView
} from './board-projection.mjs'
import {
  AGENT_KIND_OPTIONS,
  AGENT_KIND_TIER_LABELS,
  AGENT_KIND_TIERS,
  DEFAULT_AGENT_KIND,
  NO_EVIDENCE_CLASS,
  agentKindEvidence,
  failureInsight,
  mountBoard,
  unknownAgentKinds,
  usageInsight
} from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

/** 构造 TaskView（shared/fleet-protocol.mjs 形状）；failClass/failReason 是 worker 投影的结构化字段。 */
function task(overrides: Record<string, unknown> = {}): FleetTaskView {
  return {
    id: 'T-1',
    title: '某任务',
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
    lastEvent: null,
    unseen: false,
    ...overrides
  } as unknown as FleetTaskView
}

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null = null
/** 洞察区发过的请求：本单的铁律是「洞察不新增请求面」，所以这块必须一直是空/仅既有请求。 */
let requested: string[]

function queryByTestId(id: string): HTMLElement | null {
  return container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
}
function byTestId(id: string): HTMLElement {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}

async function waitUntil(
  condition: () => boolean,
  message = 'condition not met in time'
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      if (condition()) return
    } catch {
      // 条件里查的节点还没建出来：继续等下一次 tick。
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

/** 挂一块板：snapshot 处理器返回给定任务集 + 项目 + extras（starvation / globalCap 等）。
 *  第三个参数 false = 不自动展开洞察带（F-708 默认折叠，折叠态自身的用例要的是裸首帧）。 */
function setup(
  tasks: FleetTaskView[],
  extras: Record<string, unknown> = {},
  expandInsights = true
): void {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  requested = []
  const handler = (name: string, input: unknown): unknown => {
    requested.push(name)
    switch (name) {
      case REQUESTS.snapshot:
        return snapshotBody(tasks, extras)
      case REQUESTS.diff:
        return { pages: 1, page: 1, lines: 0, patch: '' }
      case REQUESTS.why:
        return { taskId: '', chain: [] }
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
  // F-708 起洞察带**默认折叠**；本文件下面的既有用例断言的全是展开态读数，所以开板即展开，
  // 一条既有断言都不必改（折叠自身的回归用例见 describe('F-708 洞察带折叠')）。
  if (expandInsights) queryByTestId('insights-toggle')?.click()
}

/** 快照体（处理器返回的与 worker 推的都是这一份形状）——抽出来好让用例能再推一份新的。 */
function snapshotBody(
  tasks: FleetTaskView[],
  extras: Record<string, unknown> = {},
  revision = 7
): Record<string, unknown> {
  return {
    revision,
    tasks,
    projects: [{ id: 'p-orca', name: 'orca', active: 0, limit: 3 }],
    ...extras
  }
}

/** 模拟 worker 全量推送（走 EVENTS.state → applySnapshot → render() 全量重绘）。 */
function pushSnapshot(tasks: FleetTaskView[], extras: Record<string, unknown> = {}): void {
  fake.plugin.__emit(EVENTS.state, snapshotBody(tasks, extras, 8))
}

async function mount(tasks: FleetTaskView[], extras: Record<string, unknown> = {}): Promise<void> {
  setup(tasks, extras)
  await waitUntil(() => queryByTestId('insights') !== null, '洞察条没出来')
}

/** 折叠态自身的用例：挂一块**不自动展开**的板（首帧即默认态）。 */
async function mountCollapsed(
  tasks: FleetTaskView[],
  extras: Record<string, unknown> = {}
): Promise<void> {
  setup(tasks, extras, false)
  await waitUntil(() => queryByTestId('insights-toggle') !== null, '洞察带开关没出来')
}

/** 展开态的五格（section.insight），按 buildInsights 的固定顺序。 */
function insightGroups(): HTMLElement[] {
  return Array.from(container.querySelectorAll('section.insight')) as HTMLElement[]
}
/** 某一格的 `.insight-head` 文本（展开态的主读数）。 */
function groupHeadText(testId: string): string {
  const head = byTestId(testId).querySelector('.insight-head')
  if (head === null) throw new Error(`[data-testid="${testId}"] 里没有 .insight-head`)
  return (head.textContent ?? '').trim()
}
/** 折叠摘要里的每一格读数（与展开态同 testid 后缀）。 */
function summaryCells(): HTMLElement[] {
  return Array.from(
    container.querySelectorAll('[data-testid^="insights-summary-"]')
  ) as HTMLElement[]
}

const click = (node: HTMLElement): void => {
  node.click()
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
  vi.useRealTimers()
})

/** 聚合行的 count 之和（DOM 侧只认 bucket 行带的 data-count，例子钮不算格）。 */
function domBucketTotal(): number {
  return Array.from(
    container.querySelectorAll('[data-testid^="insight-fail-"][data-count]')
  ).reduce((sum, node) => sum + Number((node as HTMLElement).getAttribute('data-count')), 0)
}
/** 屏上真实画出来的失败卡（卡片自己带 data-status）。 */
function domFailedCardCount(): number {
  return container.querySelectorAll('.card[data-status="failed"]').length
}

describe('F-705 失败分类聚合（纯函数口径）', () => {
  it('一个任务只进一格：各格 count 之和恰好等于 failed 任务数', () => {
    const tasks = [
      task({
        id: 'T-1',
        status: 'failed',
        lane: 'done',
        failClass: 'human_decision',
        failReason: 'review_rejected'
      }),
      task({
        id: 'T-2',
        status: 'failed',
        lane: 'done',
        failClass: 'human_decision',
        failReason: 'cancelled_by_user'
      }),
      task({
        id: 'T-3',
        status: 'failed',
        lane: 'done',
        failClass: 'dispatch_failure',
        failReason: 'launch_failed'
      }),
      task({
        id: 'T-4',
        status: 'failed',
        lane: 'done',
        failClass: 'runtime_failure',
        failReason: 'timeout'
      }),
      task({ id: 'T-5', status: 'done', lane: 'done' }),
      task({ id: 'T-6', status: 'running', lane: 'running' })
    ]
    const insight = failureInsight(tasks)
    expect(insight.failedTotal).toBe(4)
    expect(insight.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(insight.failedTotal)
    // 每条失败任务在例子里只出现一次（同一 id 不许横跨两格）。
    const ids = insight.buckets.flatMap((bucket) => bucket.examples.map((example) => example.id))
    expect(new Set(ids).size).toBe(ids.length)
    expect(insight.buckets.map((bucket) => bucket.count)).toEqual([2, 1, 1])
  })

  it('taskFailureView 返回 null 的不算失败：running 带着 failClass 也一格不进', () => {
    const tasks = [
      task({
        id: 'T-9',
        status: 'running',
        lane: 'running',
        failClass: 'runtime_failure',
        failReason: 'agent_error'
      }),
      task({ id: 'T-10', status: 'queued', lane: 'queued', failClass: 'dispatch_failure' }),
      task({ id: 'T-11', status: 'done', lane: 'done', failReason: 'review_rejected' })
    ]
    for (const entry of tasks) expect(taskFailureView(entry)).toBe(null)
    const insight = failureInsight(tasks)
    expect(insight.failedTotal).toBe(0)
    expect(insight.buckets).toEqual([])
    expect(insight.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(0)
    expect(insight.scanned).toBe(3)
  })

  it('读不出原因（class=null）单列一格，既不并进 unclassified 也不并进人工判定', () => {
    const noEvidence = task({
      id: 'T-20',
      status: 'failed',
      lane: 'done',
      events: [{ kind: 'transition', text: 'running → failed', at: '2026-12-07T10:00:00.000Z' }]
    })
    const unregistered = task({
      id: 'T-21',
      status: 'failed',
      lane: 'done',
      events: [{ kind: 'transition', reason: 'brand_new_reason', at: '2026-12-07T10:00:00.000Z' }]
    })
    expect(taskFailureView(noEvidence)?.class).toBe(null)
    expect(taskFailureView(unregistered)?.class).toBe('unclassified')
    const insight = failureInsight([noEvidence, unregistered])
    expect(insight.failedTotal).toBe(2)
    const keys = insight.buckets.map((bucket) => bucket.key)
    expect(keys).toEqual(['unclassified', NO_EVIDENCE_CLASS])
    expect(insight.buckets.find((bucket) => bucket.key === NO_EVIDENCE_CLASS)?.count).toBe(1)
    expect(FAIL_CLASSES).not.toContain(NO_EVIDENCE_CLASS)
    // 「读不出原因」那格的文案仍由既有标签拼出来，不另造一套分类词。
    expect(insight.buckets.find((bucket) => bucket.key === NO_EVIDENCE_CLASS)?.label).toContain(
      '失败'
    )
  })

  it('例子只列前 N 条，count 仍是全量（收口不改计数）', () => {
    const many = Array.from({ length: 5 }, (_, index) =>
      task({
        id: `T-${index}`,
        status: 'failed',
        lane: 'done',
        failClass: 'runtime_failure',
        failReason: 'agent_error'
      })
    )
    const insight = failureInsight(many)
    expect(insight.buckets).toHaveLength(1)
    expect(insight.buckets[0].count).toBe(5)
    expect(insight.buckets[0].examples.length).toBeLessThan(5)
    expect(insight.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(5)
  })

  it('分类标签取自 FAIL_CLASS_META / TERMINATION_REASON_LABELS，不新造词', () => {
    const insight = failureInsight([
      task({
        id: 'T-1',
        status: 'failed',
        lane: 'done',
        failClass: 'human_decision',
        failReason: 'review_rejected'
      })
    ])
    expect(insight.buckets[0].label).toBe(FAIL_CLASS_META.human_decision.label)
    expect(insight.buckets[0].examples[0].label).toBe(TERMINATION_REASON_LABELS.review_rejected)
    expect(insight.buckets[0].tone).toBe('human')
  })
})

describe('F-705 usage 均值：null 不当 0', () => {
  it('turns 为 null 的任务不进分子也不进分母', () => {
    const usage = usageInsight([
      task({ id: 'T-1', usage: { turns: 10, tokens: 1000 } }),
      task({ id: 'T-2', usage: { turns: 20, tokens: null } }),
      task({ id: 'T-3', usage: { turns: null, tokens: null } })
    ])
    expect(usage.scanned).toBe(3)
    expect(usage.turnSamples).toBe(2)
    expect(usage.avgTurns).toBe(15)
    expect(usage.tokenSamples).toBe(1)
    expect(usage.avgTokens).toBe(1000)
  })

  it('一条有数据都没有 → 均值是 null，不是 0', () => {
    const usage = usageInsight([task({ id: 'T-1', usage: { turns: null, tokens: null } })])
    expect(usage.avgTurns).toBe(null)
    expect(usage.avgTokens).toBe(null)
    expect(usage.turnSamples).toBe(0)
  })

  it('0 是读数、null 不是：tokens=0 计入均值，null 只缩分母', () => {
    const usage = usageInsight([
      task({ id: 'T-1', usage: { turns: 2, tokens: 0 } }),
      task({ id: 'T-2', usage: { turns: 2, tokens: null } })
    ])
    expect(usage.avgTokens).toBe(0)
    expect(usage.tokenSamples).toBe(1)
    expect(usage.turnSamples).toBe(2)
  })

  it('usage 整体缺省 / 非有限数也不参与（老快照不许炸分母）', () => {
    const usage = usageInsight([
      task({ id: 'T-1', usage: undefined }),
      task({ id: 'T-2', usage: { turns: Number.NaN, tokens: Number.POSITIVE_INFINITY } }),
      task({ id: 'T-3', usage: { turns: 3, tokens: 3 } })
    ])
    expect(usage.turnSamples).toBe(1)
    expect(usage.tokenSamples).toBe(1)
    expect(usage.avgTurns).toBe(3)
    expect(usage.scanned).toBe(3)
  })
})

describe('F-706 底座可用性：闭集 + 三档证据', () => {
  it('板面成员表与 worker CREATE_AGENT_KINDS 逐字一致，默认值同源（本单不许增删成员）', () => {
    expect(AGENT_KIND_OPTIONS.map((option) => option.value)).toEqual([...CREATE_AGENT_KINDS])
    expect(DEFAULT_AGENT_KIND).toBe(DEFAULT_CREATE_AGENT_KIND)
  })

  it('快照里一条任务都没有 → 未验证，且不出现「可用 / 不可用」判词', () => {
    const rows = agentKindEvidence([task({ id: 'T-1', agentKind: 'qoder' })])
    const claude = rows.find((row) => row.kind === 'claude-code')
    expect(claude?.tier).toBe('unverified')
    expect(claude?.tierLabel).toBe(AGENT_KIND_TIER_LABELS.unverified)
    expect(claude?.observed).toBe(0)
    expect(claude?.recent).toBe(null)
    expect(claude?.tierLabel).not.toContain('不可用')
    expect(claude?.tierLabel).not.toContain('可用')
    expect(claude?.tierLabel).not.toBe(AGENT_KIND_TIER_LABELS.recent_success)
  })

  it('有任务但都没落终态 → 仍是未验证（进行中 ≠ 成功）', () => {
    const rows = agentKindEvidence([
      task({ id: 'T-1', agentKind: 'claude-code', status: 'running', lane: 'running' }),
      task({ id: 'T-2', agentKind: 'claude-code', status: 'queued', lane: 'queued' })
    ])
    const claude = rows.find((row) => row.kind === 'claude-code')
    expect(claude?.observed).toBe(2)
    expect(claude?.outcomes).toBe(0)
    expect(claude?.tier).toBe('unverified')
  })

  it('最近一次落终态是 done → 最近一次成功；标签取自 STATUS_LABELS', () => {
    const rows = agentKindEvidence([
      task({
        id: 'T-3',
        agentKind: 'qoder-cn',
        status: 'done',
        lane: 'done',
        updatedAt: '2026-12-07T09:00:00.000Z'
      })
    ])
    const qoderCn = rows.find((row) => row.kind === 'qoder-cn')
    expect(qoderCn?.tier).toBe('recent_success')
    expect(qoderCn?.tierLabel).toBe(AGENT_KIND_TIER_LABELS.recent_success)
    expect(qoderCn?.recent?.id).toBe('T-3')
    expect(qoderCn?.recent?.label).toBe('完成')
  })

  it('最近一次落终态是 failed → 只说「最近一次失败」，不升格成不可用', () => {
    const rows = agentKindEvidence([
      task({
        id: 'T-4',
        agentKind: 'qoder-cli',
        status: 'failed',
        lane: 'done',
        failClass: 'dispatch_failure',
        failReason: 'launch_failed'
      })
    ])
    const headless = rows.find((row) => row.kind === 'qoder-cli')
    expect(headless?.tier).toBe('recent_failure')
    expect(headless?.tierLabel).toBe('最近一次失败')
    expect(headless?.tierLabel).not.toContain('不可用')
    expect(headless?.recent?.label).toBe(TERMINATION_REASON_LABELS.launch_failed)
    expect(headless?.tone).toBe('system')
  })

  it('done 与 failed 并存时按 updatedAt 只认最近那一次，旧的那条不许翻案', () => {
    const newerFailed = agentKindEvidence([
      task({
        id: 'T-5',
        agentKind: 'qoder',
        status: 'done',
        lane: 'done',
        updatedAt: '2026-12-07T08:00:00.000Z'
      }),
      task({
        id: 'T-6',
        agentKind: 'qoder',
        status: 'failed',
        lane: 'done',
        updatedAt: '2026-12-07T12:00:00.000Z',
        failClass: 'runtime_failure',
        failReason: 'agent_error'
      })
    ])
    expect(newerFailed.find((row) => row.kind === 'qoder')?.tier).toBe('recent_failure')
    const newerDone = agentKindEvidence([
      task({
        id: 'T-7',
        agentKind: 'qoder',
        status: 'failed',
        lane: 'done',
        updatedAt: '2026-12-07T08:00:00.000Z',
        failClass: 'runtime_failure'
      }),
      task({
        id: 'T-8',
        agentKind: 'qoder',
        status: 'done',
        lane: 'done',
        updatedAt: '2026-12-07T12:00:00.000Z'
      })
    ])
    expect(newerDone.find((row) => row.kind === 'qoder')?.tier).toBe('recent_success')
    expect(newerDone.find((row) => row.kind === 'qoder')?.outcomes).toBe(2)
  })

  it('三档标签互不相同，档位闭集就这三档（没有第四档）', () => {
    expect(Object.keys(AGENT_KIND_TIER_LABELS)).toEqual([...AGENT_KIND_TIERS])
    expect(new Set(Object.values(AGENT_KIND_TIER_LABELS)).size).toBe(3)
    // 混合快照（无观测 / 只有进行中 / done / failed）能产出的档位，一个都不许落到闭集外面。
    const produced = new Set(
      agentKindEvidence([
        task({ id: 'T-1', agentKind: 'qoder', status: 'running', lane: 'running' }),
        task({ id: 'T-2', agentKind: 'qoder-cli', status: 'done', lane: 'done' }),
        task({
          id: 'T-3',
          agentKind: 'claude-code',
          status: 'failed',
          lane: 'done',
          failClass: 'dispatch_failure'
        })
      ]).map((row) => row.tier)
    )
    expect(produced.has('unverified')).toBe(true)
    for (const tier of produced) expect(AGENT_KIND_TIERS).toContain(tier)
  })

  it('闭集之外的 agentKind 单列，不归进上面任何一格', () => {
    const tasks = [
      task({ id: 'T-1', agentKind: 'qodercli 无头' }),
      task({ id: 'T-2', agentKind: 'qodercli 无头' }),
      task({ id: 'T-3', agentKind: '  qoder  ' })
    ]
    const unknown = unknownAgentKinds(tasks)
    expect(unknown).toEqual([{ kind: 'qodercli 无头', count: 2 }])
    expect(agentKindEvidence(tasks).find((row) => row.kind === 'qoder')?.observed).toBe(1)
    expect(
      unknownAgentKinds([task({ id: 'T-4', agentKind: '' }), task({ id: 'T-5', agentKind: null })])
    ).toEqual([])
  })
})

describe('洞察条渲染冒烟（空 / 全成功 / 含三类失败）', () => {
  it('空快照不崩：失败 0、四个底座一律未验证、均值显示无数据', async () => {
    await mount([])
    expect(byTestId('insight-failures-rows').textContent).toContain('无失败任务')
    expect(byTestId('insight-failures-total').textContent).toContain('0')
    expect(byTestId('insight-usage-turns').textContent).toContain('无数据')
    expect(byTestId('insight-usage-tokens').textContent).toContain('无数据')
    expect(byTestId('insight-starvation').textContent).toContain('无饥饿记录')
    for (const option of AGENT_KIND_OPTIONS) {
      expect(byTestId(`insight-kind-${option.value}`).getAttribute('data-tier')).toBe('unverified')
    }
    expect(domBucketTotal()).toBe(0)
  })

  it('全部成功不崩：底落到「最近一次成功」，失败格仍是 0', async () => {
    await mount([
      task({ id: 'T-1', status: 'done', lane: 'done', agentKind: 'qoder' }),
      task({
        id: 'T-2',
        status: 'done',
        lane: 'done',
        agentKind: 'qoder-cn',
        usage: { turns: null, tokens: null }
      })
    ])
    expect(byTestId('insight-kind-qoder').getAttribute('data-tier')).toBe('recent_success')
    expect(byTestId('insight-kind-qoder-cn').getAttribute('data-tier')).toBe('recent_success')
    expect(domBucketTotal()).toBe(0)
    expect(domFailedCardCount()).toBe(0)
    expect(byTestId('insight-failures-total').textContent).toContain('失败 0')
  })

  it('含三类失败：聚合总数 = 屏上失败卡数，一任务一格', async () => {
    await mount([
      task({
        id: 'T-1',
        status: 'failed',
        lane: 'done',
        failClass: 'human_decision',
        failReason: 'review_rejected'
      }),
      task({
        id: 'T-2',
        status: 'failed',
        lane: 'done',
        failClass: 'dispatch_failure',
        failReason: 'dispatch_failed'
      }),
      task({
        id: 'T-3',
        status: 'failed',
        lane: 'done',
        failClass: 'runtime_failure',
        failReason: 'timeout'
      }),
      task({ id: 'T-4', status: 'done', lane: 'done' })
    ])
    await waitUntil(() => domFailedCardCount() === 3, '失败卡没画出来')
    expect(byTestId('insight-failures-total').textContent).toContain('失败 3')
    expect(domBucketTotal()).toBe(domFailedCardCount())
    for (const name of ['human_decision', 'dispatch_failure', 'runtime_failure']) {
      expect(byTestId(`insight-fail-${name}`).getAttribute('data-count')).toBe('1')
    }
  })

  it('项目筛选收窄时洞察跟着走，且仍等于可见卡数', async () => {
    setup(
      [
        task({
          id: 'T-1',
          status: 'failed',
          lane: 'done',
          projectId: 'p-a',
          failClass: 'runtime_failure',
          failReason: 'timeout'
        }),
        task({
          id: 'T-2',
          status: 'failed',
          lane: 'done',
          projectId: 'p-b',
          failClass: 'runtime_failure',
          failReason: 'timeout'
        })
      ],
      {
        projects: [
          { id: 'p-a', name: '甲', active: 0, limit: 3 },
          { id: 'p-b', name: '乙', active: 0, limit: 3 }
        ]
      }
    )
    await waitUntil(() => queryByTestId('project-chip-p-a') !== null)
    expect(domBucketTotal()).toBe(domFailedCardCount())
    click(byTestId('project-chip-p-a'))
    await waitUntil(() => domFailedCardCount() === 1, '项目筛选后只剩一条失败卡')
    expect(domBucketTotal()).toBe(1)
    expect(byTestId('insight-failures-total').textContent).toContain('可见 1')
  })

  it('队列饥饿一格逐字复用 starvationLine，与排队泳道副标题同一句', async () => {
    const starvation = [
      {
        projectId: 'p-orca',
        projectName: 'orca',
        projectLimit: 2,
        blockedCount: 1,
        oldestQueuedAt: '2026-12-06T08:00:00.000Z',
        holders: [{ taskId: 'T-8', status: 'wait_review', title: '占槽', ageSec: 9 * 3600 }]
      }
    ]
    await mount([task({ id: 'T-8', status: 'wait_review', lane: 'review' })], { starvation })
    const line = starvationLine(starvation[0])
    expect(line).not.toBe('')
    await waitUntil(() => queryByTestId('insight-starvation-p-orca') !== null)
    expect(byTestId('insight-starvation-p-orca').textContent).toContain(line)
    expect(byTestId('starvation').textContent).toBe(line)
    expect(byTestId('insight-starvation').getAttribute('title')).toContain(line)
  })

  it('吞吐格的占用说明与工具栏 meter 同源，分母写在读数里', async () => {
    await mount(
      [
        task({ id: 'T-1', status: 'running', lane: 'running', usage: { turns: 10, tokens: null } }),
        task({
          id: 'T-2',
          status: 'running',
          lane: 'running',
          usage: { turns: null, tokens: null }
        })
      ],
      { globalCap: 4 }
    )
    await waitUntil(() => queryByTestId('insight-occupancy') !== null)
    expect(byTestId('insight-occupancy').getAttribute('title')).toBe(
      byTestId('concurrency').getAttribute('title')
    )
    expect(byTestId('insight-occupancy').textContent).toContain('2/3')
    // F-709：分母口径改成操作者读法（「N 条中 M 条有读数」），不再写「分母 x/y」。
    expect(byTestId('insight-usage-turns').textContent).toContain('2 条中 1 条有读数')
    expect(byTestId('insight-usage-tokens').textContent).toContain('无数据')
  })

  it('底座一格一点证据：未验证那档在行文本里拿不到「可用」二字', async () => {
    await mount([task({ id: 'T-1', agentKind: 'qoder', status: 'running', lane: 'running' })])
    await waitUntil(() => queryByTestId('insight-bases') !== null)
    expect(byTestId('insight-bases').textContent).toContain(AGENT_KIND_TIER_LABELS.unverified)
    for (const option of AGENT_KIND_OPTIONS) {
      const row = byTestId(`insight-kind-${option.value}`)
      // 判词只许是三档之一：可用 / 不可用 都超出插件可自证的范围。
      expect(row.textContent).not.toMatch(/不可用|可用/)
    }
    expect(byTestId('insight-kind-qoder').textContent).toContain('都还没落终态')
    expect(byTestId('insight-bases-note').textContent).toContain('没有第四档')
  })

  it('闭集之外的 agentKind 在板面上单列，不并进四格', async () => {
    await mount([task({ id: 'T-1', agentKind: 'qodercli 无头', status: 'done', lane: 'done' })])
    await waitUntil(() => queryByTestId('insight-kind-unknown') !== null)
    expect(byTestId('insight-kind-unknown').textContent).toContain('qodercli 无头')
    for (const option of AGENT_KIND_OPTIONS) {
      expect(byTestId(`insight-kind-${option.value}`).getAttribute('data-tier')).toBe('unverified')
    }
  })
})

describe('指挥输入可达（F-706，不新增请求面）', () => {
  it('失败例子点开抽屉，抽屉里就是注入输入的落点', async () => {
    await mount([
      task({
        id: 'T-2',
        status: 'failed',
        lane: 'done',
        failClass: 'runtime_failure',
        failReason: 'agent_error'
      })
    ])
    await waitUntil(() => queryByTestId('insight-fail-example-T-2') !== null)
    click(byTestId('insight-fail-example-T-2'))
    await waitUntil(() => queryByTestId('drawer') !== null, '例子的抽屉没打开')
    expect(queryByTestId('inject-input')).not.toBe(null)
  })

  it('洞察里的「新建任务」开的是既有弹层，不新造通道', async () => {
    await mount([])
    await waitUntil(() => queryByTestId('insight-command-create') !== null)
    click(byTestId('insight-command-create'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null, '建单弹层没打开')
    expect(queryByTestId('new-task-agent')).not.toBe(null)
  })

  it('洞察不发任何新请求：协议仍 16 请求 + 1 事件（T-163 起），且洞察只用既有面', async () => {
    await mount([task({ id: 'T-1', status: 'done', lane: 'done' })])
    await waitUntil(() => queryByTestId('insight-occupancy') !== null)
    expect(Object.keys(REQUESTS)).toHaveLength(16)
    expect(Object.keys(EVENTS)).toHaveLength(1)
    for (const name of requested) expect(Object.values(REQUESTS)).toContain(name)
    expect(requested.filter((name) => name === REQUESTS.snapshot).length).toBeGreaterThan(0)
  })
})

/** 洞察带的五格 testid（顺序即 buildInsights 的拼装顺序）。 */
const GROUPS = [
  'insight-failures',
  'insight-starvation',
  'insight-throughput',
  'insight-bases',
  'insight-commands'
] as const
const LANES = ['needs_you', 'running', 'review', 'queued', 'done'] as const

/** 一份「有内容可折」的快照：三类失败各一条 + 一条运行中，饿着肚子的名额。 */
function foldTasks(): FleetTaskView[] {
  return [
    task({ id: 'T-1', status: 'running', lane: 'running', usage: { turns: 10, tokens: 500 } }),
    task({
      id: 'T-2',
      status: 'failed',
      lane: 'done',
      projectId: 'p-orca',
      failClass: 'runtime_failure',
      failReason: 'timeout',
      usage: { turns: 18, tokens: null }
    }),
    task({
      id: 'T-3',
      status: 'failed',
      lane: 'done',
      failClass: 'human_decision',
      failReason: 'cancelled_by_user',
      usage: { turns: null, tokens: 900 }
    })
  ]
}

describe('F-708 洞察带折叠（默认折叠、呈现而非筛选）', () => {
  it('① 首帧默认折叠：DOM 里没有五格 section，只剩摘要行 + 开关，aria-expanded=false', async () => {
    await mountCollapsed(foldTasks())
    expect(insightGroups()).toHaveLength(0)
    for (const group of GROUPS) expect(queryByTestId(group)).toBeNull()
    const toggle = byTestId('insights-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('展开洞察带')
    expect(toggle.textContent).toBe('▸ 洞察')
    expect(byTestId('insights-summary').textContent).not.toBe('')
    expect(summaryCells()).toHaveLength(GROUPS.length)
  })

  it('② 点开关 → 五格全部出现且 aria-expanded=true；再点 → 回到折叠', async () => {
    await mountCollapsed(foldTasks())
    click(byTestId('insights-toggle'))
    expect(insightGroups()).toHaveLength(GROUPS.length)
    for (const group of GROUPS) expect(byTestId(group)).not.toBeNull()
    const opened = byTestId('insights-toggle')
    expect(opened.getAttribute('aria-expanded')).toBe('true')
    expect(opened.getAttribute('aria-label')).toBe('收起洞察带')
    expect(opened.textContent).toBe('▾ 洞察')
    expect(queryByTestId('insights-summary')).toBeNull()
    click(byTestId('insights-toggle'))
    expect(insightGroups()).toHaveLength(0)
    expect(byTestId('insights-toggle').getAttribute('aria-expanded')).toBe('false')
    expect(summaryCells()).toHaveLength(GROUPS.length)
  })

  it('③ 快照推送触发全量重绘后开关状态保持（展开仍展开、折叠仍折叠）', async () => {
    await mountCollapsed(foldTasks())
    click(byTestId('insights-toggle'))
    expect(insightGroups()).toHaveLength(GROUPS.length)
    // 推一份新快照：render() 是全量重绘，开关状态必须由闭包而不是 DOM 记住。
    pushSnapshot([...foldTasks(), task({ id: 'T-9', status: 'queued', lane: 'queued' })])
    await waitUntil(() => container.querySelectorAll('.card').length === 4, '推送的卡没画出来')
    expect(insightGroups()).toHaveLength(GROUPS.length)
    expect(byTestId('insights-toggle').getAttribute('aria-expanded')).toBe('true')
    // 折回去再推一份：折叠态也不许被重绘翻回展开。
    click(byTestId('insights-toggle'))
    pushSnapshot([...foldTasks(), task({ id: 'T-9', status: 'queued', lane: 'queued' })])
    await waitUntil(() => summaryCells().length === GROUPS.length, '折叠摘要没在重绘后回来')
    expect(insightGroups()).toHaveLength(0)
    expect(byTestId('insights-toggle').getAttribute('aria-expanded')).toBe('false')
  })

  it('④ 摘要与展开态的 .insight-head 逐格对拍（同一份快照，不许有两套口径）', async () => {
    await mountCollapsed(foldTasks())
    const collapsed = summaryCells().map((cell) => ({
      id: cell.getAttribute('data-testid') ?? '',
      text: (cell.textContent ?? '').trim()
    }))
    expect(collapsed.map((cell) => cell.id)).toEqual(
      GROUPS.map((group) => `insights-summary-${group.replace(/^insight-/, '')}`)
    )
    click(byTestId('insights-toggle'))
    for (let index = 0; index < GROUPS.length; index += 1) {
      expect(collapsed[index].text).toBe(groupHeadText(GROUPS[index]))
    }
  })

  /** 折叠前后必须一字不变的读数集合：泳道数、泳道计数、卡片数、失败卡数、名额。 */
  function boardCounts(): Record<string, unknown> {
    const counts: Record<string, unknown> = {
      cards: container.querySelectorAll('.card').length,
      failedCards: domFailedCardCount(),
      lanes: container.querySelectorAll('section[data-lane]').length,
      concurrency: byTestId('concurrency').textContent
    }
    for (const lane of LANES)
      counts[`lane-${lane}`] = queryByTestId(`lane-count-${lane}`)?.textContent
    return counts
  }

  it('⑤ 折叠是呈现不是筛选：泳道数 / 卡片数 / 名额 / 洞察各格的数一字不变', async () => {
    await mountCollapsed(foldTasks(), { globalCap: 4 })
    const folded = boardCounts()
    click(byTestId('insights-toggle'))
    expect(boardCounts()).toEqual(folded)
    // 展开态自己也得对得上：折叠时摘出来的失败数，点开就是同一句。
    expect(groupHeadText('insight-failures')).toContain('失败 2')
    expect(summaryCells()).toHaveLength(0)
    click(byTestId('insights-toggle'))
    expect(boardCounts()).toEqual(folded)
  })
})

describe('F-709 / F-710 洞察带文案与无名项目', () => {
  it('可见文本里读不到内部字段名（折叠态与展开态同一判据）', async () => {
    const starvation = [
      {
        projectId: 'p-orca',
        projectName: 'orca',
        projectLimit: 1,
        blockedCount: 1,
        oldestQueuedAt: '2026-12-06T08:00:00.000Z',
        holders: [{ taskId: 'T-1', status: 'wait_review', title: '占槽', ageSec: 9 * 3600 }]
      }
    ]
    await mountCollapsed(foldTasks(), { starvation })
    for (const term of ['snapshot.', 'taskFailureView', 'FAIL_CLASS_META']) {
      expect(container.textContent ?? '').not.toContain(term)
    }
    click(byTestId('insights-toggle'))
    expect(insightGroups()).toHaveLength(GROUPS.length)
    for (const term of ['snapshot.', 'taskFailureView', 'FAIL_CLASS_META']) {
      expect(container.textContent ?? '').not.toContain(term)
    }
    // 分母口径改成操作者读法，均值那句仍带着样本数。
    expect(byTestId('insight-usage-tokens').textContent).toContain('3 条中 2 条有读数')
    expect(byTestId('insight-starvation').textContent).not.toContain('snapshot.')
  })

  it('无名项目的 chip 不露完整 UUID：短 id 上屏、完整 id 进 title', async () => {
    const uuid = '97df4acf-f7d4-4c31-8d2d-49ec413ca567'
    setup([task({ id: 'T-7', projectId: uuid, status: 'queued', lane: 'queued' })], {}, false)
    await waitUntil(() => queryByTestId(`project-chip-${uuid}`) !== null, '未知项目 chip 没出来')
    const chip = byTestId(`project-chip-${uuid}`)
    // 未知项目仍要出 chip（option.known===false 的语义不许改）。
    expect(chip.className).toContain('unknown')
    expect(chip.textContent ?? '').not.toContain(uuid)
    expect(chip.textContent ?? '').toContain('未命名项目')
    expect(chip.textContent ?? '').toContain(uuid.slice(0, 8))
    expect(chip.getAttribute('title')).toContain(uuid)
  })
})
