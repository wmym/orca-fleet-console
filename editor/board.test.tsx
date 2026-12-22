// @vitest-environment happy-dom
// FleetBoard（vanilla-DOM 版）渲染测试。
// board.tsx 为真机（orca 1.4.295 editor frame 无 import map、无挂载逻辑，见其文件头 JSDoc）改成了
// 「零 bare import、零 JSX、mountBoard(container, orcaApi)」的入口，所以本文件不再用
// @testing-library/react 渲染 React 组件，而是：
//   1. 用 testing/orca-stub.tsx 追加的 makeFakeFrameOrca() 构造 fake frame orca（window.orca 形状）；
//   2. mountBoard(container, fake) 注入；
//   3. 断言全部改用 container.querySelector + data-testid 等价物（等价于旧 screen.getByTestId）。
// 旧 18 个行为用例等价保留，另加 dispose 回归与 document ack（消 shot 的
// "never asked for its document" 告警）两条。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, REQUESTS } from '../shared/fleet-protocol.mjs'
import { BOARD_LANES, TASK_STATUSES, laneForStatus } from '../shared/fleet-core.mjs'
import { RECYCLABLE_STATUSES as WORKER_RECYCLABLE } from '../worker/surface/cleanup.mjs'
import { RECYCLABLE_STATUSES as MINI_RECYCLABLE } from '../src/mini-projection.mjs'
import {
  mountBoard,
  HOST_ENV_NOISE,
  HOST_ENV_PATH_REDACTION,
  HOST_ENV_PATH_TOKENS,
  isHostEnvNoiseLine,
  maskHostEnvPaths,
  stripHostEnvNoise as boardStrip
} from './board'
import {
  HOST_ENV_NOISE as WORKER_HOST_ENV_NOISE,
  HOST_ENV_PATH_REDACTION as WORKER_HOST_ENV_PATH_REDACTION,
  HOST_ENV_PATH_TOKENS as WORKER_HOST_ENV_PATH_TOKENS,
  isHostEnvNoiseLine as WORKER_IS_NOISE_LINE,
  maskHostEnvPaths as workerMask,
  stripHostEnvNoise as workerStrip
} from '../worker/observer/observer.mjs'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import { STATUS_COLORS } from './board-tree-dom-types'
import type { OrcaFrameApi } from 'orca/frame'

/** 构造 TaskView（shared/fleet-protocol.mjs 形状）。 */
function task(overrides = {}) {
  return {
    id: 'T-1',
    title: 'terminal.read 增量游标',
    status: 'running',
    lane: 'running',
    projectId: 'p-orca',
    agentKind: 'qodercli 无头',
    base: 'main',
    branch: 'agent/T-1',
    worktreeName: 'agent-T-1',
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:12:00.000Z',
    elapsedMs: 732000,
    timeoutSec: 1800,
    usage: { turns: 24, tokens: 183000 },
    needsYou: null,
    review: null,
    lastEvent: '跑完 vitest orchestration — 42 passed',
    unseen: false,
    ...overrides
  }
}

function snapshot(
  tasks,
  projects = [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }],
  extras = {}
) {
  return { revision: 7, tasks, projects, ...extras }
}

const STANDARD = [
  task({
    id: 'T-30',
    title: '修 #20832 事件丢失',
    status: 'wait_review',
    lane: 'review',
    branch: 'agent/T-30',
    unseen: true,
    usage: { turns: 24, tokens: 99000 }
  }),
  task({
    id: 'T-31',
    title: '修 #24526 文件链接误判',
    status: 'pending_approval',
    lane: 'needs_you',
    branch: 'agent/T-31',
    needsYou: { kind: 'approve', question: 'base 用 main 还是 dev？' },
    unseen: true
  }),
  task({ id: 'T-32', status: 'running', lane: 'running', branch: 'agent/T-32' }),
  // 带结构化 events 的任务（M2 契约：新→旧，≤20 条；paused 不占并发名额，不影响其他用例的计数）
  task({
    id: 'T-33',
    title: '抽屉事件流渲染',
    status: 'paused',
    lane: 'needs_you',
    branch: 'agent/T-33',
    lastEvent: 'paused: 等用户答复',
    events: [
      { kind: 'paused', text: '等用户答复', at: '2026-12-07T10:05:00.000Z' },
      { kind: 'weird_kind', text: '未知 kind 原样显示', at: '2026-12-07T10:03:00.000Z' },
      { kind: 'launched', text: '', at: '2026-12-07T10:01:00.000Z' }
    ]
  }),
  task({
    id: 'T-34',
    title: 'agent.usage 成本护栏',
    status: 'queued',
    lane: 'queued',
    branch: 'agent/T-34'
  }),
  task({
    id: 'T-28',
    title: '补 plugin 文档示例',
    status: 'done',
    lane: 'done',
    elapsedMs: 3900000,
    review: { diffStat: '+12 −3', prUrl: null }
  }),
  task({
    id: 'T-29',
    title: '无头 CLI 权限模式',
    status: 'failed',
    lane: 'done',
    branch: 'agent/T-29',
    elapsedMs: 60000
  })
]

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null
let snapshotCalls: number
/** D13：board 经 fleet.reportMetric 上报的指标（默认处理器按调用顺序收进来，便于断言次数/口径）。 */
let metricReports: Array<{ name: string; ms: number }>

/** 挂一块新板：可选 snapshot 处理器；默认计数并返回 STANDARD 快照。 */
function setup(
  handler?: (input: unknown) => unknown,
  typography?: Record<string, unknown> | null,
  metricHandler?: (input: unknown) => unknown,
  /** E1：mount **前**注册额外请求面（fetchTokenStatus 在 mount 里同步就发，事后注册赶不上）。 */
  beforeMount?: (f: FakeFrameOrca) => void
): void {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  // F-508：显式传入才注入 host 编辑器字体；不传 = 宿主没有该方法（has=false），
  // 既有用例一律走这条兜底路径，行为与 F-508 之前完全一致。
  if (typography !== undefined) fake.__setTypography(typography)
  snapshotCalls = 0
  fake.plugin.__setHandler(
    REQUESTS.snapshot,
    handler ??
      (() => {
        snapshotCalls += 1
        return snapshot(STANDARD)
      })
  )
  // wave2 默认处理器：抽屉打开即发 fleet.diff / fleet.why（board 契约），不注册 stub 会 reject
  // 落成行内错误、污染既有断言。需要定制分页/错误路径的用例再 __setHandler 覆盖。
  fake.plugin.__setHandler(REQUESTS.diff, (input) => ({
    pages: 1,
    page: (input as { page?: number }).page ?? 1,
    lines: 0,
    patch: ''
  }))
  fake.plugin.__setHandler(REQUESTS.why, (input) => ({
    taskId: (input as { taskId?: string }).taskId ?? '',
    chain: []
  }))
  // F-405 默认处理器：终态（done/failed）任务开抽屉会发 fleet.command(fleet.cleanup)，不注册
  // 同样会 reject 落成行内错误、污染既有断言。回收区专项用例再 __setHandler 覆盖。
  fake.plugin.__setHandler(REQUESTS.command, () => ({
    ok: true,
    command: 'fleet.cleanup',
    message: '工作区可回收（默认提示）',
    path: null
  }))
  // D13：默认收下上报；需要断言失败路径的用例传 metricHandler 覆盖（如抛错/拒绝）。
  metricReports = []
  fake.plugin.__setHandler(
    REQUESTS.reportMetric,
    metricHandler ??
      ((input) => {
        metricReports.push(input as { name: string; ms: number })
        return { ok: true }
      })
  )
  // E1 默认处理器：挂载即发 fleet.githubTokenStatus（工具栏三态 pill 的数据源），不注册会 reject
  // 落成「宿主读失败」——既有用例不断言这块，但默认给一份「健康机器」的读数更贴近真机。
  fake.plugin.__setHandler(REQUESTS.githubTokenStatus, () => ({
    ok: true,
    key: 'github_token',
    configured: true,
    state: 'present',
    length: 40,
    protection: 'os-keyring',
    setAt: '2026-12-09T06:30:00.000Z',
    setAtSource: 'orca.storage'
  }))
  beforeMount?.(fake)
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
  vi.useRealTimers()
})

const queryByTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const byTestId = (id: string): HTMLElement => {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}
const laneBody = (lane: string): HTMLElement => byTestId(`lane-body-${lane}`)
/** 过滤后空 lane：无卡片，且给出「没有匹配的任务」提示（不是一片空白）。 */
const expectLaneEmpty = (lane: string): void => {
  expect(laneBody(lane).querySelector('.card')).toBeNull()
  expect(laneBody(lane).textContent).toContain('没有匹配的任务')
}
const cardShown = (id: string) => (): boolean => queryByTestId(`card-${id}`) !== null

describe('F-106 拆单依赖的 DOM 证据（徽标 + 抽屉依赖区真的画出来了）', () => {
  const deps = [
    task({ id: 'T-28', title: '上游甲', status: 'done', lane: 'done' }),
    task({ id: 'T-29', title: '上游乙', status: 'failed', lane: 'done' }),
    task({
      id: 'T-40',
      title: '依赖两个上游',
      status: 'queued',
      lane: 'queued',
      dependsOn: ['T-28', 'T-29']
    }),
    task({
      id: 'T-41',
      title: '依赖全满足',
      status: 'queued',
      lane: 'queued',
      dependsOn: ['T-28']
    }),
    task({ id: 'T-42', title: '没有上游', status: 'queued', lane: 'queued' })
  ]

  it('卡片徽标：全满足写「依赖 1」，有未满足写「依赖 1/2」；无上游的任务不挂徽标', async () => {
    setup(() => snapshot(deps))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(byTestId('card-T-40').textContent).toContain('依赖 1/2')
    expect(byTestId('card-T-41').textContent).toContain('依赖 1')
    expect(byTestId('card-T-42').textContent).not.toContain('依赖')
  })

  it('抽屉依赖区：dep-item-<id> 逐行列上游，dep-summary 说清「未全部完成前不会被认领」', async () => {
    setup(() => snapshot(deps))
    await waitUntil(cardShown('T-40'))
    click(byTestId('card-T-40'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    const drawer = byTestId('drawer')
    expect(drawer.textContent).toContain('依赖')
    expect(byTestId('dep-item-T-28').textContent).toContain('T-28')
    expect(byTestId('dep-item-T-29').textContent).toContain('T-29')
    // T-29 是 failed：门控口径与 worker 的认领判定一致，摘要必须写「仅完成 1 条」而不是放行
    expect(byTestId('dep-summary').textContent).toContain('仅完成 1 条')
    expect(drawer.querySelectorAll('.dep-row')).toHaveLength(3)
  })
})
const click = (node: HTMLElement): void => {
  node.click()
}
/** 等价旧 fireEvent.change(input, { target: { value } })：置值后派发 input 事件。 */
function typeText(node: HTMLElement, value: string): void {
  const input = node as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
/** 轮询直到条件成立（条件抛错视同未达成）；不使用 waitFor/RTL。 */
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

describe('lane 渲染与分组', () => {
  it('mount 拉 snapshot 后渲染五个固定 lane，卡按状态分组，badge 记可见卡数', async () => {
    setup()
    // 初始 snapshot 是异步拉的，到位前是空态（横幅 + 五条空 lane），到位后整体重绘
    await waitUntil(cardShown('T-31'))
    expect(byTestId('lane-needs_you')).toBeTruthy()
    expect(byTestId('lane-running')).toBeTruthy()
    expect(byTestId('lane-review')).toBeTruthy()
    expect(byTestId('lane-queued')).toBeTruthy()
    expect(byTestId('lane-done')).toBeTruthy()
    expect(laneBody('running').textContent).toContain('T-32')
    expect(laneBody('needs_you').textContent).toContain('T-31')
    expect(laneBody('review').textContent).toContain('T-30')
    expect(laneBody('queued').textContent).toContain('T-34')
    expect(laneBody('done').textContent).toContain('T-28')
    expect(byTestId('lane-count-running').textContent).toBe('1')
    expect(byTestId('lane-count-done').textContent).toBe('2')
    expect(snapshotCalls).toBe(1)
  })

  it('卡片显示标题、状态 pill、agentKind、分支与 elapsed', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    const card = byTestId('card-T-32')
    expect(card.textContent).toContain('T-32 · terminal.read 增量游标')
    expect(card.getAttribute('data-status')).toBe('running')
    expect(card.textContent).toContain('运行中')
    expect(card.textContent).toContain('qodercli 无头')
    expect(card.textContent).toContain('agent/T-32')
    expect(card.textContent).toContain('12m')
  })

  it('并发用量「运行中 x / 名额 y」与 meter 宽度；新建任务按钮启用', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    // 名额口径 = running + wait_review（queued 不占名额）：T-32 运行、T-30 待审 → 2；T-34 排队不计
    expect(byTestId('concurrency').textContent.replace(/\s+/g, ' ')).toContain('运行中 2 / 名额 3')
    // 口径写在 title 里，别让「名额」是个猜不透的数
    expect(byTestId('concurrency').getAttribute('title')).toContain('运行中 + 待审 2 个')
    const create = byTestId('create-task')
    // M1：新建任务走 fleet.createTask，按钮不再是「M2 后启用」的占位
    expect(create.hasAttribute('disabled')).toBe(false)
  })

  it('空快照：顶部横幅「还没有任务」+ 引导按钮，五条 lane 保留并各自给流程提示', async () => {
    setup(() => ({ revision: 0, tasks: [], projects: [] }))
    await waitUntil(() => byTestId('empty').textContent === '还没有任务')
    expect(byTestId('board')).toBeTruthy()
    expect(byTestId('empty-create')).toBeTruthy()
    for (const lane of ['needs_you', 'running', 'review', 'queued', 'done']) {
      expect(byTestId(`lane-${lane}`)).toBeTruthy()
      expect(laneBody(lane).querySelector('.card')).toBeNull()
      expect(laneBody(lane).textContent).not.toBe('')
    }
    expect(laneBody('needs_you').textContent).toContain('批准派发')
    expect(laneBody('done').textContent).toContain('归档')
  })

  it('snapshot 请求失败：错误条叠在顶部、不再画「还没有任务」、计数走占位符', async () => {
    setup(() => {
      throw new Error('unavailable')
    })
    await waitUntil(() => queryByTestId('frame-error') !== null)
    // 让被拒绝的 request 走完 board 侧 catch，再确认板面没有被清空、也没冒充空库
    expect(queryByTestId('frame-error')).toBeTruthy()
    expect(byTestId('frame-error').textContent).toBe('快照拉取失败：unavailable')
    expect(queryByTestId('empty')).toBeNull()
    expect(byTestId('board')).toBeTruthy()
    expect(byTestId('lane-count-needs_you').textContent).toBe('–')
  })
})

describe('全局并发名额（snapshot.globalCap）', () => {
  it('globalCap < Σ项目 limit：名额压到 globalCap，title 注明受全局上限约束', async () => {
    setup(() =>
      snapshot(STANDARD, [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }], { globalCap: 2 })
    )
    await waitUntil(cardShown('T-32'))
    expect(byTestId('concurrency').textContent.replace(/\s+/g, ' ')).toContain('运行中 2 / 名额 2')
    expect(byTestId('concurrency').getAttribute('title')).toContain('受全局上限 2 约束')
  })

  it('globalCap ≥ Σ项目 limit：名额维持 Σlimit，title 不提全局上限', async () => {
    setup(() =>
      snapshot(STANDARD, [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }], { globalCap: 8 })
    )
    await waitUntil(cardShown('T-32'))
    expect(byTestId('concurrency').textContent.replace(/\s+/g, ' ')).toContain('运行中 2 / 名额 3')
    const title = byTestId('concurrency').getAttribute('title') ?? ''
    expect(title).toContain('运行中 + 待审 2 个 / 名额 3 个')
    expect(title).not.toContain('全局上限')
  })
})

describe('unseen 标记', () => {
  it('unseen 卡带 data-unseen 与左侧色条、标题加粗类；非 unseen 卡没有', async () => {
    setup()
    await waitUntil(cardShown('T-30'))
    const unseen = byTestId('card-T-30')
    expect(unseen.getAttribute('data-unseen')).toBe('true')
    expect(unseen.querySelectorAll('[data-testid="unseen-bar"]')).toHaveLength(1)
    // 色条是装饰，别让读屏念一遍
    expect(unseen.querySelector('[data-testid="unseen-bar"]')?.getAttribute('aria-hidden')).toBe(
      'true'
    )
    expect(unseen.querySelector('.card-title')?.className).toContain('unseen')
    const seen = byTestId('card-T-32')
    expect(seen.getAttribute('data-unseen')).toBeNull()
    expect(seen.querySelectorAll('[data-testid="unseen-bar"]')).toHaveLength(0)
  })
})

describe('markSeen 接线（打开抽屉上报已读）', () => {
  it('unseen 卡开抽屉发出 markSeen；上报失败静默（不弹错误、抽屉照常）', async () => {
    const calls: Array<{ action?: string; taskId?: string }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input as { action?: string; taskId?: string })
      throw new Error('worker 暂时不可用')
    })
    await waitUntil(cardShown('T-30'))
    click(byTestId('card-T-30'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'markSeen', taskId: 'T-30' })
    // fire-and-forget：失败静默——不出现任何行内错误，抽屉照常打开
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(queryByTestId('action-error')).toBeNull()
    expect(queryByTestId('card-error-T-30')).toBeNull()
    expect(queryByTestId('drawer')).toBeTruthy()
  })

  it('非 unseen 卡开抽屉不发 markSeen', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('card-T-32'))
    expect(queryByTestId('drawer')).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toEqual([])
  })
})

describe('failed 卡留在 done lane', () => {
  it('failed 卡在 done lane、data-status=failed、带红色「失败」badge', async () => {
    setup()
    await waitUntil(cardShown('T-29'))
    const failed = byTestId('card-T-29')
    expect(failed.getAttribute('data-status')).toBe('failed')
    expect(laneBody('done').querySelector('[data-testid="card-T-29"]')).toBeTruthy()
    expect(byTestId('failed-badge').textContent).toBe('失败')
    expect(failed.className).toContain('t-failed')
    expect(byTestId('card-T-28').className).toContain('t-done')
  })
})

describe('过滤 chips（多选 lane）', () => {
  it('点 chip 只显示所选 lane 的卡，再点恢复；chip 计数是未过滤总数', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    expect(byTestId('lane-count-running').textContent).toBe('1')
    click(byTestId('lane-chip-running'))
    expect(byTestId('lane-chip-running').getAttribute('aria-pressed')).toBe('true')
    expect(byTestId('lane-count-running').textContent).toBe('1')
    expectLaneEmpty('needs_you')
    expectLaneEmpty('review')
    expectLaneEmpty('queued')
    expectLaneEmpty('done')
    // chip 上的计数仍是未过滤总数（needs_you=2：T-31 + T-33，done=2）
    expect(byTestId('lane-chip-needs_you').textContent).toContain('2')
    expect(byTestId('lane-chip-done').textContent).toContain('2')
    // 多选：再点 done → running 与 done 都可见
    click(byTestId('lane-chip-done'))
    expect(laneBody('running').textContent).toContain('T-32')
    expect(laneBody('done').textContent).toContain('T-29')
    expectLaneEmpty('needs_you')
    // 取消选择恢复全部
    click(byTestId('lane-chip-running'))
    click(byTestId('lane-chip-done'))
    expect(laneBody('needs_you').textContent).toContain('T-31')
    expect(byTestId('lane-count-done').textContent).toBe('2')
  })
})

describe('搜索', () => {
  it('按标题不区分大小写过滤，清空恢复', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    typeText(byTestId('search'), 'TERMINAL')
    expect(laneBody('running').textContent).toContain('T-32')
    expectLaneEmpty('review')
    expectLaneEmpty('done')
    expect(byTestId('lane-count-review').textContent).toBe('0')
    // 重绘后 search 是新节点，重新按 testid 取再清空
    typeText(byTestId('search'), '')
    expect(laneBody('review').textContent).toContain('T-30')
  })

  it('按分支过滤', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    typeText(byTestId('search'), 't-34')
    expect(laneBody('queued').textContent).toContain('T-34')
    expectLaneEmpty('running')
  })
})

describe('新建任务模态（fleet.createTask）', () => {
  it('点「新建任务」开模态：标题/prompt/项目/智能体齐全，agentKind 默认 qoder 且有四个选项；取消关闭', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    expect(byTestId('modal-layer')).toBeTruthy()
    expect(byTestId('new-task-modal').getAttribute('role')).toBe('dialog')
    expect(queryByTestId('new-task-title')).toBeTruthy()
    expect(queryByTestId('new-task-prompt')).toBeTruthy()
    expect(queryByTestId('new-task-brief')).toBeTruthy()
    const project = byTestId('new-task-project') as HTMLSelectElement
    // 快照第一个项目作为默认值
    expect(project.value).toBe('p-orca')
    const agent = byTestId('new-task-agent') as HTMLSelectElement
    expect(agent.value).toBe('qoder')
    expect(
      Array.from(agent.querySelectorAll('option')).map(
        (option) => (option as HTMLOptionElement).value
      )
    ).toEqual(['qoder', 'qoder-cli', 'claude-code', 'qoder-cn'])
    click(byTestId('new-task-cancel'))
    expect(queryByTestId('new-task-modal')).toBeNull()
    expect(queryByTestId('modal-layer')).toBeNull()
  })

  it('客户端校验：空标题 / 空 prompt 行内报错且不发请求', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input)
      return { taskId: 'T-40' }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    click(byTestId('new-task-submit'))
    expect(byTestId('new-task-error').textContent).toBe('标题不能为空')
    expect(calls).toEqual([])
    // 重新按 testid 取重绘后的输入框，填标题后仍缺 prompt
    typeText(byTestId('new-task-title'), '修导航栏闪烁')
    click(byTestId('new-task-submit'))
    expect(byTestId('new-task-error').textContent).toBe('任务说明（prompt）不能为空')
    expect(calls).toEqual([])
  })

  it('F-101 表单面：超时/回合上限/预算三个数字输入齐全，留空即不发字段（落回 worker 默认）', async () => {
    const calls: Array<Record<string, unknown>> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input as Record<string, unknown>)
      return { taskId: 'T-41' }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    const timeout = byTestId('new-task-timeoutSec') as HTMLInputElement
    expect(timeout.getAttribute('type')).toBe('number')
    expect(timeout.getAttribute('min')).toBe('0')
    expect(timeout.getAttribute('placeholder')).toBe('1800')
    expect((byTestId('new-task-budgetUsd') as HTMLInputElement).getAttribute('step')).toBe('0.1')
    // 文案与 worker 事实对齐（D28）：无头 maxTurns 默认 200；预算无执行者，只记账。
    const labelOf = (id: string): string =>
      byTestId(id).closest('label')?.querySelector('span')?.textContent ?? ''
    expect(labelOf('new-task-timeoutSec')).toBe('超时秒数（留空默认 1800）')
    expect(labelOf('new-task-maxTurns')).toBe('回合上限（无头留空默认 200，TUI 留空不限制）')
    expect(labelOf('new-task-budgetUsd')).toBe('预算 USD（仅记录，暂不拦截）')
    expect(byTestId('new-task-maxTurns').getAttribute('placeholder')).toBe('200')
    expect((byTestId('new-task-budgetUsd') as HTMLInputElement).getAttribute('placeholder')).toBe(
      '2.5'
    )
    typeText(byTestId('new-task-title'), '只给默认预算')
    typeText(byTestId('new-task-prompt'), 'p')
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 1)
    // 留空的字段一个都不发：worker 侧空串会被当非法入参拒绝，默认值也只能由 worker 落。
    expect(Object.keys(calls[0]).sort()).toEqual(['agentKind', 'projectId', 'prompt', 'title'])
  })

  it('填了数字就按类型发（超时/回合取整数、预算保留小数）', async () => {
    const calls: Array<Record<string, unknown>> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input as Record<string, unknown>)
      return { taskId: 'T-42' }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    typeText(byTestId('new-task-title'), '带预算的任务')
    typeText(byTestId('new-task-prompt'), 'p')
    typeText(byTestId('new-task-timeoutSec'), '600')
    typeText(byTestId('new-task-maxTurns'), '8')
    typeText(byTestId('new-task-budgetUsd'), '2.5')
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toMatchObject({ timeoutSec: 600, maxTurns: 8, budgetUsd: 2.5 })
  })

  it('非法数字行内报错且不发请求（超时 0 / 回合上限 1.5），改对后照常提交', async () => {
    const calls: Array<Record<string, unknown>> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input as Record<string, unknown>)
      return { taskId: 'T-43' }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    typeText(byTestId('new-task-title'), '校验兜底')
    typeText(byTestId('new-task-prompt'), 'p')
    typeText(byTestId('new-task-timeoutSec'), '0')
    click(byTestId('new-task-submit'))
    expect(byTestId('new-task-error').textContent).toBe('超时秒数必须是正数')
    expect(calls).toEqual([])
    typeText(byTestId('new-task-timeoutSec'), '600')
    typeText(byTestId('new-task-maxTurns'), '1.5')
    click(byTestId('new-task-submit'))
    expect(byTestId('new-task-error').textContent).toBe('回合上限必须是正整数')
    expect(calls).toEqual([])
    typeText(byTestId('new-task-maxTurns'), '3')
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toMatchObject({ timeoutSec: 600, maxTurns: 3 })
  })

  it('提交成功：createTask 收到表单值与 briefPath（不再自带随机键），模态关闭，新任务随推送出现在「需要你」', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input)
      return { taskId: 'T-40' }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    typeText(byTestId('new-task-title'), '修导航栏闪烁')
    typeText(byTestId('new-task-prompt'), '复现步骤… 验收：无闪烁')
    typeText(byTestId('new-task-brief'), 'docs/briefs/nav.md')
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toMatchObject({
      title: '修导航栏闪烁',
      prompt: '复现步骤… 验收：无闪烁',
      projectId: 'p-orca',
      agentKind: 'qoder',
      briefPath: 'docs/briefs/nav.md'
    })
    // F-103：键由 worker 按任务身份派生，UI 再发随机键会让「同 brief 重提」变成第二个任务。
    expect(Object.keys((calls[0] ?? {}) as object)).not.toContain('idempotencyKey')
    // 成功关模态
    await waitUntil(() => queryByTestId('new-task-modal') === null)
    expect(queryByTestId('modal-layer')).toBeNull()
    // board 不本地猜状态：新任务要等 worker 推快照才出现
    expect(queryByTestId('card-T-40')).toBeNull()
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({ id: 'T-40', title: '修导航栏闪烁', status: 'pending_approval', lane: 'needs_you' })
      ])
    )
    await waitUntil(cardShown('T-40'))
    expect(laneBody('needs_you').textContent).toContain('T-40')
  })

  it('brief 留空时不发 briefPath 字段（worker 侧空串会被当非法入参拒绝）', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input)
      return { taskId: 'T-43' }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    typeText(byTestId('new-task-title'), '无 brief 的任务')
    typeText(byTestId('new-task-prompt'), '说明')
    typeText(byTestId('new-task-brief'), '   ')
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 1)
    expect(Object.keys((calls[0] ?? {}) as object)).not.toContain('briefPath')
  })

  it('提交失败：worker 报错行内显示，模态保持打开，改后重试成功关闭', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input)
      throw new Error('projectId "p-orca" 不在当前快照的项目集合')
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('create-task'))
    typeText(byTestId('new-task-title'), '修导航栏闪烁')
    typeText(byTestId('new-task-prompt'), '复现步骤…')
    click(byTestId('new-task-submit'))
    await waitUntil(() => queryByTestId('new-task-error') !== null)
    expect(byTestId('new-task-error').textContent).toBe('projectId "p-orca" 不在当前快照的项目集合')
    expect(calls.length).toBe(1)
    expect(queryByTestId('new-task-modal')).toBeTruthy()
    expect(queryByTestId('new-task-title')).toBeTruthy()
    // worker 恢复后重试：模态关闭
    fake.plugin.__setHandler(REQUESTS.createTask, () => ({ taskId: 'T-41' }))
    click(byTestId('new-task-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') === null)
    expect(queryByTestId('modal-layer')).toBeNull()
  })

  it('快照没有项目时提交被拦：「请选择项目」且不发请求', async () => {
    const calls: unknown[] = []
    setup(() => ({ revision: 0, tasks: [], projects: [] }))
    await waitUntil(() => queryByTestId('empty') !== null)
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input)
      return { taskId: 'T-42' }
    })
    click(byTestId('create-task'))
    typeText(byTestId('new-task-title'), '标题')
    typeText(byTestId('new-task-prompt'), '说明')
    click(byTestId('new-task-submit'))
    expect(byTestId('new-task-error').textContent).toBe('请选择项目')
    expect(calls).toEqual([])
  })
})

describe('F-712 智能派发（一句话 → 草案预填，失败退回手填）', () => {
  it('工具栏「智能派发」开的是轻输入弹层：一个框两颗钮，且不点提交就一个请求都不发', async () => {
    const draftCalls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, (input) => {
      draftCalls.push(input)
      return { drafts: [{ title: '甲', prompt: '乙' }] }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    expect(queryByTestId('smart-dispatch-modal')).toBeTruthy()
    // 轻弹层不是建单表单：建单弹层此刻不该存在，框里也不该有「项目/智能体/预算」这些字段。
    expect(queryByTestId('new-task-modal')).toBeNull()
    expect(queryByTestId('smart-dispatch-input')).toBeTruthy()
    expect(byTestId('smart-dispatch-submit').textContent).toBe('生成草案')
    expect(draftCalls).toEqual([])
    // 空话提交被拦在面板侧（省一次往返、一条无谓的 worker 审计），并且不建单。
    click(byTestId('smart-dispatch-submit'))
    expect(byTestId('smart-dispatch-note').textContent).toContain('先说一句')
    expect(draftCalls).toEqual([])
  })

  it('理解成功：建单弹层按草案预填，顶部说明写清「是理解出来的、要复核」', async () => {
    const draftCalls: Array<Record<string, unknown>> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, (input) => {
      draftCalls.push(input as Record<string, unknown>)
      return {
        drafts: [
          {
            title: '修导航栏在窄窗口下的闪烁',
            prompt: '目标：消除闪烁\n验收：窄窗口连刷 20 次',
            projectId: 'p-orca',
            agentKind: 'qoder-cli',
            timeoutSec: 1800,
            maxTurns: 40
          }
        ]
      }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '  导航栏一收窄就闪，帮我修了  ')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    // 原话**trim 后**整句交给理解面，面板不替用户改写。
    expect(draftCalls).toEqual([{ naturalLanguage: '导航栏一收窄就闪，帮我修了' }])
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('修导航栏在窄窗口下的闪烁')
    expect((byTestId('new-task-prompt') as HTMLTextAreaElement).value).toBe(
      '目标：消除闪烁\n验收：窄窗口连刷 20 次'
    )
    expect((byTestId('new-task-project') as HTMLSelectElement).value).toBe('p-orca')
    expect((byTestId('new-task-agent') as HTMLSelectElement).value).toBe('qoder-cli')
    expect((byTestId('new-task-timeoutSec') as HTMLInputElement).value).toBe('1800')
    expect((byTestId('new-task-maxTurns') as HTMLInputElement).value).toBe('40')
    expect(byTestId('new-task-note').textContent).toContain('预填')
    // 轻弹层让位，且这一步仍然没有建单：草案只是表单初值，真发归「创建」钮。
    expect(queryByTestId('smart-dispatch-layer')).toBeNull()
  })

  it('草案里的野 projectId / 野 agentKind 不进表单：取值域由面板守着', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, () => ({
      drafts: [
        {
          title: '补文档示例',
          prompt: '目标：补例子',
          projectId: 'p-made-up',
          agentKind: 'cursor'
        }
      ]
    }))
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '给插件文档补点例子')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    // 幻觉项目回落成快照里的默认项目，非法底座回落默认 qoder（选项里根本没有 cursor）。
    expect((byTestId('new-task-project') as HTMLSelectElement).value).toBe('p-orca')
    expect((byTestId('new-task-agent') as HTMLSelectElement).value).toBe('qoder')
  })

  it('理解失败（parse_failed / timeout）：开空弹层手填，顶部说明失败原因，原话留在 prompt 里', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, () => ({ error: 'parse_failed', raw: '一堆散文' }))
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '调研一下事件丢失的成因')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    expect(byTestId('new-task-note').textContent).toContain('智能理解失败')
    expect(byTestId('new-task-note').textContent).toContain('没解析出草案')
    // 不吞输入：原话进 prompt，标题留空由用户给（成功路径的预填此刻一个都不该有）。
    expect((byTestId('new-task-prompt') as HTMLTextAreaElement).value).toBe(
      '调研一下事件丢失的成因'
    )
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('')
    expect((byTestId('new-task-agent') as HTMLSelectElement).value).toBe('qoder')
    // raw 只留给 worker 审计，面板不 Echo 模型散文（长文本会把表单顶下去）。
    expect(byTestId('new-task-note').textContent).not.toContain('一堆散文')
    // 降级后照样能手填提交：走的仍是既有 fleet.createTask。
    const created: unknown[] = []
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      created.push(input)
      return { taskId: 'T-90' }
    })
    typeText(byTestId('new-task-title'), '调研事件丢失')
    click(byTestId('new-task-submit'))
    await waitUntil(() => created.length === 1)
    expect((created[0] as { prompt: string }).prompt).toBe('调研一下事件丢失的成因')
  })

  it('超时同样降级成手填，而等待中点取消：迟到的草案被序号丢弃，不会凭空开出预填弹层', async () => {
    setup()
    let release: ((value: unknown) => void) | null = null
    fake.plugin.__setHandler(
      REQUESTS.draftTask,
      () => new Promise((resolve) => (release = resolve as (value: unknown) => void))
    )
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '把树视图的连线画出来')
    click(byTestId('smart-dispatch-submit'))
    // 等待态：按钮变「理解中」，弹层不关（用户看得见它还挂着）。
    await waitUntil(() =>
      (queryByTestId('smart-dispatch-submit')?.textContent ?? '').includes('理解中')
    )
    click(byTestId('smart-dispatch-cancel'))
    expect(queryByTestId('smart-dispatch-layer')).toBeNull()
    release?.({ drafts: [{ title: '迟到的草案', prompt: '不该出现' }] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(queryByTestId('new-task-modal')).toBeNull()
    // 换成超时形状：面板对 error 的取值只有一句差别，降级动作完全相同。
    fake.plugin.__setHandler(REQUESTS.draftTask, () => ({ error: 'timeout' }))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '把树视图的连线画出来')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    expect(byTestId('new-task-note').textContent).toContain('理解超时')
    expect((byTestId('new-task-prompt') as HTMLTextAreaElement).value).toBe('把树视图的连线画出来')
  })

  it('桥直接抛错（旧 worker 没这一面）也不崩：照样开手填弹层并说明不可用', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, () => {
      throw new Error('unknown request: fleet.draftTask')
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '把设置页滚动条箭头去掉')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    expect(byTestId('new-task-note').textContent).toContain('智能派发不可用')
    expect((byTestId('new-task-prompt') as HTMLTextAreaElement).value).toBe(
      '把设置页滚动条箭头去掉'
    )
    // 顶层不许残留理解弹层的错误态：一次失败只留一条提示，不留两片 scrim。
    expect(queryByTestId('smart-dispatch-layer')).toBeNull()
  })
})

describe('F-723 一句话拆单（草案清单 → 拆单确认面 → 逐张真发）', () => {
  // worker 给的形状：边是**清单下标**（ref 只活到 worker 出口为止），已按先后排好。
  const PLAN = [
    { title: '拆出骨架', prompt: '目标：把板子拆成三块', projectId: 'p-orca', agentKind: 'qoder' },
    { title: '接上依赖', prompt: '目标：把依赖画出来', parentIndex: 0, dependsOn: [0] },
    { title: '补验收截图', prompt: '目标：明暗各一张', parentIndex: 0 }
  ]

  /** 走真入口开拆单面：智能派发 → draftTask 返回多张，不直接摆内部状态。 */
  const openSplit = async (drafts: unknown[] = PLAN): Promise<void> => {
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, () => ({ drafts }))
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '把看板拆成三块，先骨架再依赖再截图')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('split-nav') !== null)
  }

  const createRecorder = (): Array<Record<string, unknown>> => {
    const calls: Array<Record<string, unknown>> = []
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input as Record<string, unknown>)
      return { taskId: `T-9${calls.length}` }
    })
    return calls
  }

  it('拆出多张：开的是拆单面，翻页写明第几张与它跟谁的关系', async () => {
    await openSplit()
    const modal = byTestId('new-task-modal')
    expect(modal.getAttribute('aria-label')).toBe('智能拆单')
    expect(modal.querySelector('.modal-head')?.textContent).toBe('智能拆单')
    expect(byTestId('new-task-note').textContent).toContain('拆成 3 张')
    expect(byTestId('new-task-note').textContent).toContain('仍逐张走校验')
    expect(byTestId('split-count').textContent).toBe('第 1/3 张')
    expect(byTestId('split-rel').textContent).toBe('')
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('拆出骨架')
    expect((byTestId('split-prev') as HTMLButtonElement).disabled).toBe(true)
    expect(byTestId('new-task-submit').textContent).toBe('创建 3 张')
    // 第 2 张的关系按下标回指清单（「第几张」），不是把 worker 的 ref 摊给用户。
    click(byTestId('split-jump-2'))
    expect(byTestId('split-count').textContent).toBe('第 2/3 张')
    expect(byTestId('split-rel').textContent).toBe('父任务 #1 · 依赖 #1')
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('接上依赖')
    click(byTestId('split-jump-3'))
    expect(byTestId('split-rel').textContent).toBe('父任务 #1')
    expect((byTestId('split-next') as HTMLButtonElement).disabled).toBe(true)
  })

  it('翻页翻的是同一份计划：改过的字翻回来还在', async () => {
    await openSplit()
    typeText(byTestId('new-task-title'), '拆出骨架（改过）')
    click(byTestId('split-jump-2'))
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('接上依赖')
    click(byTestId('split-prev'))
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('拆出骨架（改过）')
  })

  it('提交按清单顺序逐张真发：父与上游换成 createTask 回的真 id', async () => {
    await openSplit()
    const calls = createRecorder()
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 3)
    expect(calls.map((c) => c.title)).toEqual(['拆出骨架', '接上依赖', '补验收截图'])
    // 根任务一个边键都不带；下游的边取自「已经建出来」的返回值，绝不是下标。
    expect(calls[0].parentTaskId).toBeUndefined()
    expect(calls[0].dependsOn).toBeUndefined()
    expect(calls[1].parentTaskId).toBe('T-91')
    expect(calls[1].dependsOn).toEqual(['T-91'])
    expect(calls[2].parentTaskId).toBe('T-91')
    expect(calls[2].dependsOn).toBeUndefined()
    await waitUntil(() => queryByTestId('new-task-modal') === null)
  })

  it('跳过这张：它不发，下游对它的边落空（宁可断链也不静默补边）', async () => {
    await openSplit()
    click(byTestId('split-skip'))
    expect(byTestId('split-skip').getAttribute('aria-pressed')).toBe('true')
    expect(byTestId('split-skip').textContent).toBe('已跳过')
    expect(byTestId('split-rel').textContent).toBe('已跳过')
    expect(byTestId('new-task-submit').textContent).toBe('创建 2 张')
    expect(byTestId('split-jump-1').className).toContain('skip')
    const calls = createRecorder()
    click(byTestId('new-task-submit'))
    await waitUntil(() => calls.length === 2)
    expect(calls.map((c) => c.title)).toEqual(['接上依赖', '补验收截图'])
    expect(calls[0].parentTaskId).toBeUndefined()
    expect(calls[0].dependsOn).toBeUndefined()
    expect(calls[1].parentTaskId).toBeUndefined()
  })

  it('有一张没填完：先把它翻到眼前报行内错，一张都不发', async () => {
    await openSplit([PLAN[0], { title: '   ', prompt: '目标：缺标题', parentIndex: 0 }, PLAN[2]])
    const calls = createRecorder()
    click(byTestId('new-task-submit'))
    await waitUntil(() => queryByTestId('new-task-error') !== null)
    expect(byTestId('new-task-error').textContent).toBe('标题不能为空')
    expect(byTestId('split-count').textContent).toBe('第 2/3 张')
    expect(calls).toEqual([])
  })

  it('中途一张失败就停下：已建的记进计划，重试只补剩下的，不重复建', async () => {
    await openSplit()
    const calls: Array<Record<string, unknown>> = []
    let trip = true
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      const item = input as { title: string }
      if (item.title === '接上依赖' && trip) {
        trip = false
        throw new Error('项目并发已满')
      }
      calls.push(item)
      return { taskId: `T-9${calls.length}` }
    })
    click(byTestId('new-task-submit'))
    await waitUntil(() => queryByTestId('new-task-error') !== null)
    expect(calls).toHaveLength(1)
    expect(byTestId('new-task-error').textContent).toBe('已创建 1 张，剩下的没发：项目并发已满')
    expect(queryByTestId('new-task-modal')).toBeTruthy()
    expect(byTestId('split-jump-1').className).toContain('made')
    click(byTestId('new-task-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') === null)
    expect(calls.map((c) => c.title)).toEqual(['拆出骨架', '接上依赖', '补验收截图'])
    // 第 3 张的父指向第一次就建成的那张，而不是重试时新造的。
    expect(calls[2].parentTaskId).toBe('T-91')
  })

  it('createTask 没回 id：停下并报「第几张没回任务 id」，别把子任务挂空', async () => {
    await openSplit()
    const calls: Array<Record<string, unknown>> = []
    fake.plugin.__setHandler(REQUESTS.createTask, (input) => {
      calls.push(input as Record<string, unknown>)
      return { ok: true }
    })
    click(byTestId('new-task-submit'))
    await waitUntil(() => queryByTestId('new-task-error') !== null)
    expect(byTestId('new-task-error').textContent).toBe(
      '已创建 0 张，剩下的没发：第 1 张没回任务 id'
    )
    expect(calls).toHaveLength(1)
  })

  it('只拆出一张时仍是普通预填弹层：没有翻页，标题也不换成「智能拆单」', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, () => ({ drafts: [PLAN[0]] }))
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '把看板骨架拆出来')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    expect(queryByTestId('split-nav')).toBeNull()
    expect(byTestId('new-task-modal').getAttribute('aria-label')).toBe('新建任务')
    expect(byTestId('new-task-submit').textContent).toBe('创建')
  })

  it('清单里混进非对象项：只认对象，其余丢掉，不至于把 undefined 预填进表单', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.draftTask, () => ({ drafts: [null, PLAN[0], 'x'] }))
    await waitUntil(cardShown('T-32'))
    click(byTestId('smart-dispatch'))
    typeText(byTestId('smart-dispatch-input'), '把看板骨架拆出来')
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    expect(queryByTestId('split-nav')).toBeNull()
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('拆出骨架')
  })
})

describe('M1 卡片快捷动作（fleet.action）', () => {
  it('pending_approval 卡：批准/驳回各发对应 action，不冒泡开抽屉', async () => {
    const calls: Array<{ action?: string; taskId?: string }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input as { action?: string; taskId?: string })
      return { ok: true }
    })
    await waitUntil(cardShown('T-31'))
    expect(byTestId('card-approve-T-31').textContent).toBe('批准')
    expect(byTestId('card-reject-T-31').textContent).toBe('驳回')
    click(byTestId('card-approve-T-31'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'approve', taskId: 'T-31' })
    expect(queryByTestId('drawer')).toBeNull()
    click(byTestId('card-reject-T-31'))
    await waitUntil(() => calls.length === 2)
    expect(calls[1]).toEqual({ action: 'reject', taskId: 'T-31' })
    expect(queryByTestId('drawer')).toBeNull()
  })

  it('pending_approval 批准后随推送变 queued：批准/驳回消失，只剩取消', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.action, () => ({ ok: true }))
    await waitUntil(cardShown('T-31'))
    click(byTestId('card-approve-T-31'))
    const queued = snapshot(
      STANDARD.map((item) =>
        item.id === 'T-31' ? { ...item, status: 'queued', lane: 'queued' } : item
      )
    )
    fake.plugin.__emit(EVENTS.state, queued)
    await waitUntil(() => byTestId('card-T-31').getAttribute('data-status') === 'queued')
    expect(queryByTestId('card-approve-T-31')).toBeNull()
    expect(queryByTestId('card-reject-T-31')).toBeNull()
    // 队列任务仍可取消（唯一的人工入口）
    expect(queryByTestId('card-cancel-T-31')).toBeTruthy()
    // 卡片本体仍在，落到 queued lane
    expect(laneBody('queued').querySelector('[data-testid="card-T-31"]')).toBeTruthy()
  })

  it('裁过的推送帧不清空板面（跳闪回归）：truncated 只触发重拉，不整体替换', async () => {
    setup()
    await waitUntil(cardShown('T-30'))
    const cards = () => container.querySelectorAll('[data-testid^="card-T-"]').length
    const seen = cards()
    expect(seen).toBeGreaterThan(0)
    const pullsAtMount = snapshotCalls

    // worker 侧 fitPost 裁到底那一帧的真实形状：0 行 + truncated（实测 2026-12-14 为 553 字节）。
    fake.plugin.__emit(EVENTS.state, { ...snapshot([]), truncated: true })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(cards()).toBe(seen)

    // 但它仍是「该重拉」的信号：防抖之后恰好一次 fleet.snapshot（拉取侧不过裁剪，是全量）。
    await waitUntil(() => snapshotCalls === pullsAtMount + 1, 'truncated 帧没有触发重拉')
    expect(cards()).toBe(seen)

    // 显式 false 的空帧照旧整体替换——真被清空的库必须能把板面清干净。
    fake.plugin.__emit(EVENTS.state, { ...snapshot([]), truncated: false })
    await waitUntil(() => cards() === 0, 'truncated:false 的空帧没有整体替换')
  })

  it('running 卡：暂停发 pause；注入只开抽屉不发请求', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('card-pause-T-32'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'pause', taskId: 'T-32' })
    click(byTestId('card-inject-T-32'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    expect(calls.length).toBe(1)
    expect(byTestId('drawer').textContent).toContain('T-32')
    // 抽屉里的注入输入框就位（卡片「注入」只负责开抽屉，文本在抽屉里输）
    expect(queryByTestId('inject-input')).toBeTruthy()
  })

  it('wait_review 卡：通过=approve、驳回=reject', async () => {
    const calls: Array<{ action?: string; taskId?: string }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input as { action?: string; taskId?: string })
      return { ok: true }
    })
    await waitUntil(cardShown('T-30'))
    expect(byTestId('card-pass-T-30').textContent).toBe('通过')
    click(byTestId('card-pass-T-30'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'approve', taskId: 'T-30' })
    click(byTestId('card-reject-T-30'))
    await waitUntil(() => calls.length === 2)
    expect(calls[1]).toEqual({ action: 'reject', taskId: 'T-30' })
  })

  it('卡片动作失败：错误挂在任务卡上（card-error 行内），抽屉不开；下次成功清除', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.action, () => {
      throw new Error('只有运行中（running）可以暂停')
    })
    await waitUntil(cardShown('T-31'))
    click(byTestId('card-approve-T-31'))
    await waitUntil(() => queryByTestId('card-error-T-31') !== null)
    expect(byTestId('card-error-T-31').textContent).toBe('只有运行中（running）可以暂停')
    expect(queryByTestId('drawer')).toBeNull()
    // 同一张卡下一次动作成功 → 行内错误被清掉
    fake.plugin.__setHandler(REQUESTS.action, () => ({ ok: true }))
    click(byTestId('card-reject-T-31'))
    await waitUntil(() => queryByTestId('card-error-T-31') === null)
    expect(queryByTestId('drawer')).toBeNull()
  })

  it('paused 卡：续跑发 resume', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-50',
          title: '等输入的任务',
          status: 'paused',
          lane: 'needs_you',
          needsYou: { kind: 'answer', question: '用哪个分支继续？' }
        })
      ])
    )
    await waitUntil(cardShown('T-50'))
    click(byTestId('card-resume-T-50'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'resume', taskId: 'T-50' })
  })

  it('failed 卡：「重试」发 resume（F-404 人工续跑入口），「带答复重试」只开抽屉不派发', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({ id: 'T-51', title: '炸掉的任务', status: 'failed', lane: 'review' })
      ])
    )
    await waitUntil(cardShown('T-51'))
    click(byTestId('card-retry-T-51'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'resume', taskId: 'T-51' })
    click(byTestId('card-retry-answer-T-51'))
    await waitUntil(() => (document.body.textContent ?? '').includes('事件流'))
    expect(calls.length).toBe(1)
  })
})

describe('D46 抢救改动入口（fleet.action salvage：只落提交、不改状态）', () => {
  // 不开抢救的五种状态，判据两条：agent 还在写这棵树（running）/ 人工已按当时内容放行（done）/
  // 压根还没派发（pending_approval、queued、paused 里前两者没有工作树）。
  const NO_SALVAGE: Array<{ id: string; status: string; lane: string }> = [
    { id: 'S-approve', status: 'pending_approval', lane: 'needs_you' },
    { id: 'S-queued', status: 'queued', lane: 'queued' },
    { id: 'S-running', status: 'running', lane: 'running' },
    { id: 'S-paused', status: 'paused', lane: 'needs_you' },
    { id: 'S-done', status: 'done', lane: 'done' }
  ]

  it('failed 卡：「抢救改动」排在「重试」前面，点击只发 { action, taskId }（不带 payload）', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true, salvage: { committed: true, commit: '9c67ef5f', dirtyFiles: 6 } }
    })
    await waitUntil(cardShown('T-29'))
    const order = Array.from(byTestId('card-actions-T-29').querySelectorAll('button')).map(
      (btn) => btn.textContent
    )
    // 先抢救再重跑：重派会另开 `-N` 目录、不继承这棵脏树（审计 §37）。
    expect(order).toEqual(['抢救改动', '重试', '带答复重试'])
    click(byTestId('card-salvage-T-29'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'salvage', taskId: 'T-29' })
  })

  it('只有 failed/wait_review 摆抢救按钮，其余五种状态一个都不给', async () => {
    setup(() =>
      snapshot([
        task({ id: 'S-fail', status: 'failed', lane: 'done' }),
        task({ id: 'S-review', status: 'wait_review', lane: 'review' }),
        ...NO_SALVAGE.map((entry) => task({ id: entry.id, status: entry.status, lane: entry.lane }))
      ])
    )
    await waitUntil(cardShown('S-fail'))
    expect(byTestId('card-salvage-S-fail').textContent).toBe('抢救改动')
    expect(byTestId('card-salvage-S-review').textContent).toBe('抢救改动')
    for (const entry of NO_SALVAGE) {
      await waitUntil(cardShown(entry.id))
      expect(queryByTestId(`card-salvage-${entry.id}`)).toBeNull()
    }
  })

  it('抽屉抢救失败：错误进行内提示、按钮不减（worker 不动状态机，卡还在原 lane）', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      throw new Error(
        'fleet.action salvage: 抢救失败：git commit 被拒（pre-commit hook failed）——改动已暂存但没落提交，任务状态未变'
      )
    })
    click(await firstCard('T-29'))
    expect(byTestId('action-salvage').textContent).toBe('抢救改动')
    click(byTestId('action-salvage'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'salvage', taskId: 'T-29' })
    expect(byTestId('action-error').textContent).toContain('任务状态未变')
    expect(byTestId('action-salvage')).toBeTruthy()
    expect(byTestId('card-T-29').getAttribute('data-status')).toBe('failed')
  })

  it('时间线把 kind=salvage 翻成「已抢救改动：…」，不露原始 kind', async () => {
    const text = '已把 6 项未提交改动落到 fleet-agent/agent-T-95（commit 9c67ef5f），任务状态未变'
    setup(() =>
      snapshot([
        task({
          id: 'T-95',
          status: 'failed',
          lane: 'done',
          lastEvent: `salvage: ${text}`,
          events: [{ kind: 'salvage', text, at: '2026-12-09T06:00:00.000Z' }]
        })
      ])
    )
    click(await firstCard('T-95'))
    expect(byTestId('timeline').textContent).toContain(`已抢救改动：${text}`)
    expect(byTestId('timeline').textContent).not.toContain('salvage:')
  })
})

describe('两步取消入口（fleet.action cancel，不可逆）', () => {
  // 与 worker/host/task-actions.mjs 的 CANCELLABLE_STATUSES 对齐的五种状态。
  const CANCEL_CASES: Array<{ status: string; lane: string }> = [
    { status: 'pending_approval', lane: 'needs_you' },
    { status: 'queued', lane: 'queued' },
    { status: 'running', lane: 'running' },
    { status: 'paused', lane: 'needs_you' },
    { status: 'wait_review', lane: 'review' }
  ]

  it('五种可取消状态都看得到「取消」，done/failed 终态看不到', async () => {
    const tasks = CANCEL_CASES.map((entry, index) =>
      task({
        id: `C-${index}`,
        title: `取消-${entry.status}`,
        status: entry.status,
        lane: entry.lane
      })
    )
    tasks.push(
      task({ id: 'C-done', title: '已完成', status: 'done', lane: 'done' }),
      task({ id: 'C-failed', title: '已失败', status: 'failed', lane: 'done' })
    )
    setup(() => snapshot(tasks))
    await waitUntil(cardShown('C-0'))
    for (const entry of tasks.slice(0, CANCEL_CASES.length)) {
      expect(queryByTestId(`card-cancel-${entry.id}`)).toBeTruthy()
    }
    expect(queryByTestId('card-cancel-C-done')).toBeNull()
    expect(queryByTestId('card-cancel-C-failed')).toBeNull()
  })

  it('卡片取消两步：首点不发请求且变「确认取消」，再点才发 cancel（无 payload）', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('card-cancel-T-32'))
    // 首点只武装：不发请求，按钮换成低调的确认态
    expect(calls).toEqual([])
    expect(queryByTestId('card-cancel-T-32')).toBeNull()
    const confirm = byTestId('card-cancel-confirm-T-32')
    expect(confirm.textContent).toBe('确认取消')
    expect(confirm.className).toContain('danger')
    expect(confirm.getAttribute('aria-label')).toContain('确认取消')
    // 再点同一位才真正发 cancel，且不带任何 payload
    click(confirm)
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'cancel', taskId: 'T-32' })
    // 发完回到非确认态（未等快照也先本地还原成 ghost「取消」）
    await waitUntil(() => queryByTestId('card-cancel-T-32') !== null)
  })

  it('快照把任务状态改成别的之后，取消武装态被复位', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.action, () => ({ ok: true }))
    await waitUntil(cardShown('T-32'))
    click(byTestId('card-cancel-T-32'))
    expect(byTestId('card-cancel-confirm-T-32')).toBeTruthy()
    // 推新快照：T-32 变 paused（仍是可取消状态，但武装必须复位）
    fake.plugin.__emit(
      EVENTS.state,
      snapshot(
        STANDARD.map((item) =>
          item.id === 'T-32' ? { ...item, status: 'paused', lane: 'needs_you' } : item
        )
      )
    )
    await waitUntil(() => byTestId('card-T-32').getAttribute('data-status') === 'paused')
    expect(queryByTestId('card-cancel-confirm-T-32')).toBeNull()
    expect(queryByTestId('card-cancel-T-32')).toBeTruthy()
  })

  it('抽屉取消同源两步；输入了答复文本也只发 cancel，不带文本 payload', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    click(byTestId('card-T-32'))
    expect(queryByTestId('drawer')).toBeTruthy()
    // running 抽屉有注入输入框：先输入一段文本，取消绝不该把它当 payload 发出去
    typeText(byTestId('inject-input'), '这段文本不应随取消发出')
    click(byTestId('action-cancel'))
    expect(calls).toEqual([])
    const confirm = byTestId('action-cancel-confirm')
    expect(confirm.textContent).toBe('确认取消')
    expect(confirm.className).toContain('danger')
    click(confirm)
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'cancel', taskId: 'T-32' })
  })

  it('queued 任务此前无按钮，现在卡片上能取消', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.action, () => ({ ok: true }))
    await waitUntil(cardShown('T-34'))
    expect(byTestId('card-T-34').getAttribute('data-status')).toBe('queued')
    expect(queryByTestId('card-cancel-T-34')).toBeTruthy()
  })
})

describe('详情抽屉', () => {
  it('点击卡片开抽屉：标题、统计、事件流；无 diffStat 时不摆 diff 面板，也不再露实现说明', async () => {
    setup()
    click(await firstCard('T-30'))
    expect(byTestId('drawer')).toBeTruthy()
    expect(byTestId('scrim')).toBeTruthy()
    expect(byTestId('drawer').textContent).toContain('T-30 · 修 #20832 事件丢失')
    expect(byTestId('stat-duration').textContent).toContain('运行时长')
    expect(byTestId('stat-turns').textContent).toContain('24')
    expect(byTestId('stat-tokens').textContent).toContain('99000')
    expect(byTestId('timeline').textContent).toContain('跑完 vitest orchestration')
    // T-30 没有 review.diffStat：diff 面板整个不出现，更不能拿「M2 占位」当内容
    expect(queryByTestId('diff')).toBeNull()
    expect(byTestId('drawer').textContent).not.toContain('占位')
    // 关闭按钮在标题行
    click(byTestId('drawer-close'))
    expect(queryByTestId('drawer')).toBeNull()
  })

  it('diffStat 有值时显示在 diff 头部', async () => {
    setup()
    click(await firstCard('T-28'))
    expect(byTestId('diff').textContent).toContain('+12 −3')
  })

  it('事件流把机器 kind 翻译成人话：launched → 已启动', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-60',
          title: '刚派发的任务',
          status: 'running',
          lane: 'running',
          lastEvent: 'launched'
        })
      ])
    )
    click(await firstCard('T-60'))
    expect(byTestId('timeline').textContent).toContain('已启动')
    // 卡片正文不露裸 kind
    expect(byTestId('card-T-60').textContent).not.toContain('launched')
  })

  it('timeout_final → 超时收尾：抽屉翻译、卡片正文不露裸 kind', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-62',
          title: '超时收尾的任务',
          status: 'failed',
          lane: 'done',
          lastEvent: 'timeout_final'
        })
      ])
    )
    click(await firstCard('T-62'))
    expect(byTestId('timeline').textContent).toContain('超时收尾')
    expect(byTestId('card-T-62').textContent).not.toContain('timeout_final')
  })

  it('卡片正文不重复问答块已经展示的那句提问', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-61',
          title: '等答复的任务',
          status: 'paused',
          lane: 'needs_you',
          needsYou: { kind: 'answer', question: '用哪个分支继续？' },
          lastEvent: 'needs_you: 用哪个分支继续？'
        })
      ])
    )
    await waitUntil(cardShown('T-61'))
    const card = byTestId('card-T-61')
    expect(card.querySelectorAll('.ask')).toHaveLength(1)
    expect(card.querySelector('.card-body')).toBeNull()
  })

  it('还没开跑的任务（待确认/排队）不显示 0s 冒充进度', async () => {
    setup()
    await waitUntil(cardShown('T-34'))
    expect(byTestId('card-T-34').querySelector('.card-foot')?.textContent).toBe('—')
    expect(byTestId('card-T-31').querySelector('.card-foot')?.textContent).toBe('—')
    expect(byTestId('card-T-32').querySelector('.card-foot')?.textContent).toBe('12m')
  })

  it('Escape 先关弹层、再关抽屉', async () => {
    setup()
    await waitUntil(cardShown('T-30'))
    click(byTestId('card-T-30'))
    expect(queryByTestId('drawer')).toBeTruthy()
    click(byTestId('create-task'))
    expect(queryByTestId('new-task-modal')).toBeTruthy()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(queryByTestId('new-task-modal')).toBeNull()
    expect(queryByTestId('drawer')).toBeTruthy()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(queryByTestId('drawer')).toBeNull()
  })
})

describe('详情抽屉事件流（task.events）', () => {
  it('有 events 时按新→旧逐条渲染：kind 翻译、未知 kind 原样、空 text 只留标签、时间本地 HH:mm', async () => {
    setup()
    click(await firstCard('T-33'))
    const timeline = byTestId('timeline')
    const rows = timeline.querySelectorAll('.event')
    expect(rows).toHaveLength(3)
    const msgs = Array.from(rows).map((row) => row.querySelector('.msg')?.textContent)
    expect(msgs).toEqual(['已暂停：等用户答复', 'weird_kind：未知 kind 原样显示', '已启动'])
    // 时间列是本地 HH:mm（不断言具体时区数字），新→旧逐条都有
    for (const row of rows) {
      expect(row.querySelector('.event-time')?.textContent ?? '').toMatch(/^\d{2}:\d{2}$/)
    }
    // 未知 kind 的裸文本不逃逸到别处：只在这一行的 msg 里
    expect(timeline.textContent).toContain('weird_kind')
  })

  it('events 为空数组时保持现状：单行 lastEvent', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({ id: 'T-62', title: '空事件数组', status: 'running', lane: 'running', events: [] })
      ])
    )
    click(await firstCard('T-62'))
    const rows = byTestId('timeline').querySelectorAll('.event')
    expect(rows).toHaveLength(1)
    expect(byTestId('timeline').textContent).toContain('跑完 vitest orchestration')
  })
})

describe('D64：卡片正文的机器令牌抑制（判定方向已反转成「默认不显示」）', () => {
  /**
   * 真机普查（只读生产库 events 表）的 kind 全集：tool_call 一个 kind 占约 74% 的事件流量，
   * headless_output / headless_result / circuit_open / dependency 也都在其中——这五个正是修复前
   * 不在 EVENT_KIND_LABELS 那 23 个键里、于是一律裸奔进卡片正文的元凶。
   * 其余是标签表既有键与 worker 摘要通道会写出的 kind（agent_state 见 D65），
   * 一起测防的是「又补了一张名单、下次漏一个还是裸奔」——反转后的规则不依赖名单完整。
   */
  const CENSUS_KINDS = [
    'tool_call',
    'headless_output',
    'transition',
    'launched',
    'change_summary',
    'recycle_hint',
    'headless_result',
    'merge_pending',
    'timeout',
    'timeout_final',
    'auto_resumed',
    'salvage',
    'circuit_open',
    'dependency',
    'created',
    'approved',
    'rejected',
    'claimed',
    'queued',
    'paused',
    'resumed',
    'answered',
    'injected',
    'needs_you',
    'done',
    'failed',
    'seen',
    'note',
    'output',
    'intervention',
    'agent_state'
  ]

  /** 挂一张只有 lastEvent 可变的卡，返回卡片节点。 */
  async function cardWith(lastEvent: string, overrides: object = {}): Promise<HTMLElement> {
    setup(() =>
      snapshot([task({ id: 'T-200', status: 'running', lane: 'running', lastEvent, ...overrides })])
    )
    await waitUntil(cardShown('T-200'))
    return byTestId('card-T-200')
  }
  const bodyOf = (card: HTMLElement): string => card.querySelector('.card-body')?.textContent ?? ''

  it.each(CENSUS_KINDS)(
    '验收 a：裸 kind「%s」单独作 lastEvent 时卡片正文整块不出现',
    async (kind) => {
      const card = await cardWith(kind)
      // 要么是人话要么是空：裸令牌没有任何可显示内容，所以连 .card-body 节点都不该有。
      expect(bodyOf(card)).toBe('')
      expect(card.querySelector('.card-body')).toBeNull()
      expect(card.textContent).not.toContain(kind)
    }
  )

  it.each(CENSUS_KINDS)('验收 a：「%s: 文本」只显示那句人话，kind 令牌不上卡片', async (kind) => {
    const text = '已把两处超时口径对齐'
    const card = await cardWith(`${kind}: ${text}`)
    expect(bodyOf(card)).toBe(text)
    expect(bodyOf(card)).not.toContain(kind)
  })

  it('验收 b：现场编的未知 kind 既不裸奔、也不给空壳', async () => {
    const bare = await cardWith('brand_new_kind')
    expect(bare.querySelector('.card-body')).toBeNull()
    expect(bare.textContent).not.toContain('brand_new_kind')
    expect(bare.textContent).not.toContain('未知')

    const withText = await cardWith('brand_new_kind: 正在跑第 3 个用例')
    expect(bodyOf(withText)).toBe('正在跑第 3 个用例')
    expect(bodyOf(withText)).not.toContain('brand_new_kind')

    // 摘要串被 trim 成 `kind:`（正文为空）时同样按机器前缀拆掉，不留空壳。
    const emptyBody = await cardWith('brand_new_kind: ')
    expect(emptyBody.querySelector('.card-body')).toBeNull()
  })

  it('验收 c：真机 T-116 那条串进不了卡片正文', async () => {
    const card = await cardWith('agent: 管理员：C:\\Windows\\System32\\')
    expect(card.querySelector('.card-body')).toBeNull()
    expect(card.textContent).not.toContain('System32')
    expect(card.textContent).not.toContain('管理员')
  })

  it('散文正文照留（反转后放行的是「能证明是人话」，不是「认识 kind」）', async () => {
    expect(bodyOf(await cardWith('跑完 vitest orchestration — 42 passed'))).toBe(
      '跑完 vitest orchestration — 42 passed'
    )
    // 冒号前的前缀不是机器令牌形状 ⇒ 那是普通文本里的冒号，别乱拆。
    expect(bodyOf(await cardWith('见日志: 第 3 行开始）'))).toBe('见日志: 第 3 行开始）')
  })

  it('卡片侧也自带一道宿主环境泄露过滤（不信任任何来源的文本）', async () => {
    expect(bodyOf(await cardWith('管理员：C:\\Windows\\System32\\'))).toBe('')
    expect(bodyOf(await cardWith('D:/project/orca-fleet-console/plugins'))).toBe('')
    expect(bodyOf(await cardWith('headless_output: PS C:\\Users\\Admin\\orca>'))).toBe('')
    // 提到路径的人话不误杀
    expect(bodyOf(await cardWith('change_summary: 改完 src/main/foo.ts 的加载顺序'))).toBe(
      '改完 src/main/foo.ts 的加载顺序'
    )
  })
})

describe('D64/D65 取舍边界：卡片（概览面）vs 抽屉（明细面）', () => {
  /** 无结构化 events 时抽屉落到单行 lastEvent（eventLineText），返回那行的文本。 */
  async function drawerLine(lastEvent: string): Promise<string> {
    setup(() =>
      snapshot([
        task({
          id: 'T-201',
          status: 'running',
          lane: 'running',
          lastEvent,
          events: []
        })
      ])
    )
    await waitUntil(cardShown('T-201'))
    click(byTestId('card-T-201'))
    return byTestId('timeline').querySelector('.msg')?.textContent ?? ''
  }
  async function cardBody(lastEvent: string): Promise<string | null> {
    setup(() => snapshot([task({ id: 'T-201', status: 'running', lane: 'running', lastEvent })]))
    await waitUntil(cardShown('T-201'))
    return byTestId('card-T-201').querySelector('.card-body')?.textContent ?? null
  }

  it('未登记 kind 的令牌：卡片整块隐去，抽屉保留原始 kind 当一手证据', async () => {
    expect(await cardBody('brand_new_kind')).toBeNull()
    expect(await drawerLine('brand_new_kind')).toBe('brand_new_kind')
    // 已登记 kind 两面都翻成人话（抽屉给标签，卡片只给正文）
    expect(await drawerLine('launched')).toBe('已启动')
    expect(await cardBody('launched')).toBeNull()
  })

  it('宿主环境泄露：两面都挡（安全边界不因明细面放宽），抽屉留占位、卡片留空', async () => {
    const leaked = 'headless_output: 管理员：C:\\Windows\\System32\\'
    expect(await cardBody(leaked)).toBeNull()
    const line = await drawerLine(leaked)
    expect(line).not.toContain('System32')
    expect(line).not.toContain('管理员')
    // 抽屉让读者看得见「这里被过滤了」，而不是以为没有内容
    expect(line).toContain('（宿主环境行已隐藏）')
    expect(line).toContain('无头输出')
  })

  it('结构化 events 同一条边界：未知 kind 原样、泄露替换成占位', async () => {
    setup(() =>
      snapshot([
        task({
          id: 'T-202',
          status: 'running',
          lane: 'running',
          events: [
            {
              kind: 'headless_output',
              text: 'C:\\Users\\Admin\\orca\\workspaces\\agent-T-202',
              at: '2026-12-09T06:00:00.000Z'
            },
            { kind: 'brand_new_kind', text: '未知 kind 的正文照留', at: '2026-12-09T05:59:00.000Z' }
          ]
        })
      ])
    )
    await waitUntil(cardShown('T-202'))
    click(byTestId('card-T-202'))
    const msgs = Array.from(byTestId('timeline').querySelectorAll('.msg')).map(
      (node) => node.textContent
    )
    expect(msgs).toEqual(['无头输出：（宿主环境行已隐藏）', 'brand_new_kind：未知 kind 的正文照留'])
  })
})

describe('D71 宿主环境判据：卡片侧与 worker 侧不许分叉', () => {
  // 真机抓到的样本 + 判据边界样本：前段应当保留，后段应当整行挡。
  const SAMPLES = [
    'D:/project/orca-fleet-console 里改完了',
    'note: C:/Users/Admin/x 目录已清理',
    'injected: 请看 C:/Users/Admin/orca-fleet-console 的 README',
    '改完 src/main/foo.ts 的加载顺序',
    '已把 6 项未提交改动落到 fleet-agent/agent-T-95（commit 9c67ef5f），任务状态未变',
    '跑完 vitest orchestration — 42 passed',
    '看这里的 token 说明（没有等号，不是凭据）',
    'C:/Program Files/Git/bin',
    '管理员：C:\\Windows\\System32\\',
    '管理员: 命令提示符 - C:\\Windows\\System32',
    'C:\\Users\\Admin\\orca\\workspaces\\orca-fleet-console\\agent-T-116',
    'D:/project/orca-fleet-console/plugins/fleet-console',
    'PS C:\\Users\\Admin\\orca>',
    'root@build-box:/srv/app#',
    'Admin@ORCA-PC MINGW64 ~$',
    '/tmp/fleet-scratch/outbox/',
    '\\\\nas01\\builds\\orca\\release',
    '$',
    'Authorization: Bearer ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    '拉取 https://api.github.com/x?token=abcdefghijklmnopqrstuvwxyz0123456789 失败',
    'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  ]

  it('判据表逐字一致（两侧不能互相 import，一致性只能靠对拍钉住）', () => {
    expect(HOST_ENV_NOISE.map((c) => c.name)).toEqual(WORKER_HOST_ENV_NOISE.map((c) => c.name))
    expect(HOST_ENV_NOISE.map((c) => c.re.source)).toEqual(
      WORKER_HOST_ENV_NOISE.map((c) => c.re.source)
    )
    expect(HOST_ENV_NOISE.map((c) => c.re.flags)).toEqual(
      WORKER_HOST_ENV_NOISE.map((c) => c.re.flags)
    )
  })

  it('同一批样本两侧结论一致；worker 的 strip 到空 ⇔ 卡片侧判成泄露', () => {
    for (const s of SAMPLES) {
      expect(isHostEnvNoiseLine(s), s).toBe(WORKER_IS_NOISE_LINE(s))
      expect(workerStrip(s) === '', s).toBe(isHostEnvNoiseLine(s))
    }
  })

  it('带路径的人话整条留在看板上（遮路径、不吞行、不留整行占位）', async () => {
    // `note:` 前缀按 D64 拆掉是另一回事；这里要钉的是 D71 + D77 两条不变量同时成立：
    // 路径本身不许挂上会截图进验收档案的看板，而这半句正文一个字都不许少。
    const kept: Array<[string, string]> = [
      ['D:/project/orca-fleet-console 里改完了', '（路径已隐藏） 里改完了'],
      ['note: C:/Users/Admin/x 目录已清理', '（路径已隐藏） 目录已清理'],
      [
        'node v24.23.0 在 C:\\Program Files\\nodejs\\node.exe 跑的',
        'node v24.23.0 在 （路径已隐藏） 跑的'
      ]
    ]
    for (const [lastEvent, body] of kept) {
      setup(() => snapshot([task({ id: 'T-210', status: 'running', lane: 'running', lastEvent })]))
      await waitUntil(cardShown('T-210'))
      expect(byTestId('card-T-210').querySelector('.card-body')?.textContent).toBe(body)
      expect(byTestId('card-T-210').textContent).not.toMatch(/[A-Za-z]:[\\/]/)
      click(byTestId('card-T-210'))
      await waitUntil(() => queryByTestId('timeline') !== null)
      expect(byTestId('timeline').textContent).not.toContain('（宿主环境行已隐藏）')
    }
  })

  it('D77 对拍：同一批样行喂两侧，遮蔽结果逐字符一致', () => {
    expect(HOST_ENV_PATH_TOKENS.map((t) => t.name)).toEqual(
      WORKER_HOST_ENV_PATH_TOKENS.map((t) => t.name)
    )
    expect(HOST_ENV_PATH_TOKENS.map((t) => t.re.source)).toEqual(
      WORKER_HOST_ENV_PATH_TOKENS.map((t) => t.re.source)
    )
    expect(HOST_ENV_PATH_TOKENS.map((t) => t.re.flags)).toEqual(
      WORKER_HOST_ENV_PATH_TOKENS.map((t) => t.re.flags)
    )
    expect(HOST_ENV_PATH_REDACTION).toBe(WORKER_HOST_ENV_PATH_REDACTION)
    const D77_SAMPLES = [
      'C:\\Program Files\\X',
      'C:/Program Files/Git/bin',
      'C:\\Users\\Admin\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe',
      'node v24.23.0 在 C:\\Program Files\\nodejs\\node.exe 跑的',
      '装在 C:\\Program Files 下面',
      'C:\\Program Files (x86)\\Common\\Microsoft',
      'D:\\',
      'D: 没有后续',
      '宽: 16:9',
      '超时 30:25',
      '端口 8080:3000',
      './plugins/fleet-console/worker',
      'https://api.github.com/meta',
      'board.tsx:412 里改了判据',
      'D:/project/orca-fleet-console 里改完了',
      'note: C:/Users/Admin/x 目录已清理',
      '管理员：C:\\Windows\\System32\\',
      'PS C:\\Users\\Admin> node C:\\Program Files\\x.js',
      '跑完 vitest orchestration — 42 passed'
    ]
    for (const s of D77_SAMPLES) {
      expect(boardStrip(s), s).toBe(workerStrip(s))
      expect(maskHostEnvPaths(s), s).toBe(workerMask(s))
    }
  })

  it('提权窗口标题仍是整行泄露：卡片空、抽屉留占位', async () => {
    const leaked = '管理员：C:\\Windows\\System32\\'
    expect(isHostEnvNoiseLine(leaked)).toBe(true)
    setup(() =>
      snapshot([task({ id: 'T-211', status: 'running', lane: 'running', lastEvent: leaked })])
    )
    await waitUntil(cardShown('T-211'))
    expect(byTestId('card-T-211').querySelector('.card-body')).toBeNull()
    expect(byTestId('card-T-211').textContent).not.toContain('System32')
  })

  it('凭据形态两侧都整行挡（收紧路径判据后多放行的行不能带令牌）', () => {
    const creds = [
      'Authorization: Bearer ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '拉取 https://api.github.com/x?token=abcdefghijklmnopqrstuvwxyz0123456789 失败',
      'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    ]
    for (const line of creds) {
      expect(isHostEnvNoiseLine(line), line).toBe(true)
      expect(workerStrip(line), line).toBe('')
    }
    // 只是提到「token」两个字，不是凭据形状，不许顺手当泄露吃掉
    expect(isHostEnvNoiseLine('看这里的 token 说明（没有等号，不是凭据）')).toBe(false)
  })
})

describe('操作按钮（抽屉：fleet.action 行内提示）', () => {
  it('approve 请求被拒：显示行内 alert，抽屉不崩', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      throw new Error('fleet.action approve 尚未实现（M2）')
    })
    click(await firstCard('T-30'))
    click(byTestId('action-pass'))
    await waitUntil(() => queryByTestId('action-error') !== null)
    expect(byTestId('action-error').textContent).toBe('fleet.action approve 尚未实现（M2）')
    // 打开抽屉先上报 markSeen（T-30 unseen），再发 approve；markSeen 失败也静默不落 action-error
    expect(calls).toEqual([
      { action: 'markSeen', taskId: 'T-30' },
      { action: 'approve', taskId: 'T-30' }
    ])
    expect(queryByTestId('drawer')).toBeTruthy()
    // 换个动作：错误被下一次请求替换
    fake.plugin.__setHandler(REQUESTS.action, () => ({ ok: true }))
    click(byTestId('action-reject'))
    await waitUntil(() => queryByTestId('action-error') === null)
    expect(queryByTestId('drawer')).toBeTruthy()
  })

  it('成功路径不显示错误；running 抽屉 inject 带输入文本，空文本先被拦', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    click(await firstCard('T-32'))
    // 空文本：客户端先拦，不发请求
    click(byTestId('action-inject'))
    expect(calls).toEqual([])
    expect(byTestId('action-error').textContent).toBe('先输入要注入的文本')
    typeText(byTestId('inject-input'), '先补回归测试')
    click(byTestId('action-inject'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({
      action: 'inject',
      taskId: 'T-32',
      payload: { text: '先补回归测试' }
    })
    expect(queryByTestId('action-error')).toBeNull()
    // inject 的 runAction 入口会重绘抽屉：重新按 testid 取暂停按钮；注入文本已清空，不会误带
    click(byTestId('action-pause'))
    await waitUntil(() => calls.length === 2)
    expect(calls[1]).toEqual({ action: 'pause', taskId: 'T-32' })
    expect(queryByTestId('action-error')).toBeNull()
    expect(queryByTestId('drawer')).toBeTruthy()
  })

  it('抽屉动作按状态裁剪：wait_review 有通过/驳回/取消，done 没有动作区', async () => {
    setup()
    click(await firstCard('T-30'))
    expect(byTestId('action-pass').textContent).toBe('通过')
    expect(byTestId('action-reject').textContent).toBe('驳回')
    expect(byTestId('action-cancel').textContent).toBe('取消')
    expect(queryByTestId('action-approve')).toBeNull()
    expect(queryByTestId('action-pause')).toBeNull()
    expect(queryByTestId('action-inject')).toBeNull()
    expect(queryByTestId('action-resume')).toBeNull()
    // 终态任务不摆一排点不动的按钮（done 也没有取消）
    click(byTestId('drawer-close'))
    click(await firstCard('T-28'))
    expect(queryByTestId('action-pass')).toBeNull()
    expect(queryByTestId('action-reject')).toBeNull()
    expect(queryByTestId('action-cancel')).toBeNull()
    expect(queryByTestId('inject-input')).toBeNull()
  })

  it('通过/驳回按钮都在抽屉里且逐个发起请求', async () => {
    const calls: Array<{ action?: string }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input as { action?: string })
      return { ok: true }
    })
    click(await firstCard('T-30'))
    click(byTestId('action-pass'))
    // approve 的 runAction 入口会重绘抽屉：重新按 testid 取驳回按钮
    click(byTestId('action-reject'))
    // 开抽屉先发 markSeen（T-30 unseen），再逐个发起通过/驳回
    await waitUntil(() => calls.length === 3)
    expect(calls.map((call) => call.action)).toEqual(['markSeen', 'approve', 'reject'])
  })

  it('paused 任务抽屉「续跑」：输入了答复文本走 answer，否则纯 resume', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-50',
          title: '等输入的任务',
          status: 'paused',
          lane: 'needs_you',
          needsYou: { kind: 'answer', question: '用哪个分支继续？' }
        })
      ])
    )
    await waitUntil(cardShown('T-50'))
    click(byTestId('card-T-50'))
    expect(byTestId('drawer')).toBeTruthy()
    // 没输入文本：paused 卡的「续跑」= resume（paused→queued）
    click(byTestId('action-resume'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'resume', taskId: 'T-50' })
    // 输入答复文本再点「续跑」：走 answer（terminal.sendText + paused→queued）
    typeText(byTestId('inject-input'), '就用 main 分支继续')
    click(byTestId('action-resume'))
    await waitUntil(() => calls.length === 2)
    expect(calls[1]).toEqual({
      action: 'answer',
      taskId: 'T-50',
      payload: { text: '就用 main 分支继续' }
    })
  })
})

describe('聚焦终端（fleet.action focus，F-503）', () => {
  it('有 paneKey 的任务抽屉给「聚焦终端」，点击发 focus 且抽屉保持打开（视图动作不改状态）', async () => {
    const calls: Array<{ action?: string; taskId?: string }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input as { action?: string; taskId?: string })
      return { ok: true }
    })
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-70',
          title: '带终端的任务',
          status: 'running',
          lane: 'running',
          branch: 'agent/T-70',
          paneKey: 'term-70'
        })
      ])
    )
    await waitUntil(cardShown('T-70'))
    click(byTestId('card-T-70'))
    expect(queryByTestId('drawer')).toBeTruthy()
    expect(byTestId('action-focus').textContent).toBe('聚焦终端')
    click(byTestId('action-focus'))
    await waitUntil(() => calls.length === 1)
    expect(calls[0]).toEqual({ action: 'focus', taskId: 'T-70' })
    expect(queryByTestId('drawer')).toBeTruthy()
    expect(queryByTestId('action-error')).toBeNull()
  })

  it('没有 paneKey 就不给聚焦按钮（连 done 的终态任务也一样）', async () => {
    setup()
    click(await firstCard('T-28'))
    expect(queryByTestId('action-focus')).toBeNull()
    // done 任务没有任何状态动作，抽屉也不该因为缺 paneKey 摆出一个空 foot
    expect(queryByTestId('inject-input')).toBeNull()
  })

  it('聚焦失败：worker 报错落行内 alert，抽屉不崩', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.action, () => {
      throw new Error("时间线没有可用的终端记录（'launched' 事件的 paneKey）")
    })
    await waitUntil(cardShown('T-32'))
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-70',
          title: '带终端的任务',
          status: 'running',
          lane: 'running',
          paneKey: 'term-70'
        })
      ])
    )
    await waitUntil(cardShown('T-70'))
    click(byTestId('card-T-70'))
    click(byTestId('action-focus'))
    await waitUntil(() => queryByTestId('action-error') !== null)
    expect(byTestId('action-error').textContent).toContain('时间线没有可用的终端记录')
    expect(queryByTestId('drawer')).toBeTruthy()
  })
})

describe('详情抽屉 diff 分页查看（fleet.diff，F-401/F-402）', () => {
  it('打开即拉第 1 页：patch 进 pre、指示「第 1/2 页」、上一页禁用；下一页翻页后自身禁用', async () => {
    const calls: Array<{ taskId?: string; page?: number }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.diff, (input) => {
      calls.push(input as { taskId?: string; page?: number })
      const page = (input as { page?: number }).page ?? 1
      return page >= 2
        ? { pages: 2, page: 2, lines: 6, patch: 'diff --git a/b.ts b.ts\n+export const b = 2' }
        : { pages: 2, page: 1, lines: 6, patch: 'diff --git a/a.ts a.ts\n+export const a = 1' }
    })
    click(await firstCard('T-28'))
    await waitUntil(() => (byTestId('diff-patch').textContent ?? '').includes('export const a = 1'))
    expect(byTestId('diff-page').textContent).toBe('第 1/2 页')
    expect(byTestId('diff-prev').hasAttribute('disabled')).toBe(true)
    expect(byTestId('diff-next').hasAttribute('disabled')).toBe(false)
    expect(calls).toEqual([{ taskId: 'T-28', page: 1 }])
    click(byTestId('diff-next'))
    await waitUntil(() => (byTestId('diff-patch').textContent ?? '').includes('export const b = 2'))
    expect(byTestId('diff-page').textContent).toBe('第 2/2 页')
    expect(byTestId('diff-next').hasAttribute('disabled')).toBe(true)
    expect(byTestId('diff-prev').hasAttribute('disabled')).toBe(false)
    expect(calls[1]).toEqual({ taskId: 'T-28', page: 2 })
    click(byTestId('diff-prev'))
    await waitUntil(() => (byTestId('diff-patch').textContent ?? '').includes('export const a = 1'))
    expect(calls[2]).toEqual({ taskId: 'T-28', page: 1 })
  })

  it('worker 返回 {error}：diff 区行内 alert 显示原因，不崩、不出 patch', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.diff, () => ({
      error: 'git diff main...HEAD 失败: exit 128'
    }))
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('diff-error') !== null)
    expect(byTestId('diff-error').getAttribute('role')).toBe('alert')
    expect(byTestId('diff-error').textContent).toBe('git diff main...HEAD 失败: exit 128')
    expect(queryByTestId('diff-patch')).toBeNull()
    expect(queryByTestId('drawer')).toBeTruthy()
  })

  it('diff 请求被拒（worker 未起）：行内 alert 显示原因，重新打开抽屉恢复', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.diff, () => {
      throw new Error('worker 未起')
    })
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('diff-error') !== null)
    expect(byTestId('diff-error').textContent).toBe('worker 未起')
    // worker 恢复：关抽屉再开 → 新一轮拉取回到 ready（错误态不粘住）
    fake.plugin.__setHandler(REQUESTS.diff, () => ({
      pages: 1,
      page: 1,
      lines: 3,
      patch: '+const ok = 1'
    }))
    click(byTestId('drawer-close'))
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('diff-patch') !== null)
    expect((byTestId('diff-patch').textContent ?? '').includes('+const ok = 1')).toBe(true)
    expect(queryByTestId('diff-error')).toBeNull()
  })

  it('没有 diffStat 就不发 diff 请求、不摆 diff 面板', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.diff, (input) => {
      calls.push(input)
      return { pages: 1, page: 1, lines: 0, patch: '' }
    })
    click(await firstCard('T-32'))
    // 给打开时可能的异步拉取留一拍：不应有 fleet.diff 请求
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toEqual([])
    expect(queryByTestId('diff')).toBeNull()
  })
})

describe('详情抽屉为什么（fleet.why，F-602）', () => {
  it('打开抽屉即拉决策链：新→旧渲染「kind：text」行（时间本地 HH:mm），请求带 taskId', async () => {
    const calls: Array<{ taskId?: string }> = []
    setup()
    fake.plugin.__setHandler(REQUESTS.why, (input) => {
      calls.push(input as { taskId?: string })
      return {
        taskId: 'T-33',
        chain: [
          {
            at: '2026-12-07T10:05:00.000Z',
            kind: 'intervention',
            source: 'intervention',
            text: '注入了补充说明'
          },
          {
            at: '2026-12-07T10:01:00.000Z',
            kind: 'launched',
            source: 'event',
            text: '调度器派发 agent'
          }
        ]
      }
    })
    click(await firstCard('T-33'))
    await waitUntil(() => byTestId('why').textContent.includes('注入了补充说明'))
    const rows = byTestId('why').querySelectorAll('.event')
    expect(rows).toHaveLength(2)
    const msgs = Array.from(rows).map((row) => row.querySelector('.msg')?.textContent)
    expect(msgs).toEqual(['intervention：注入了补充说明', 'launched：调度器派发 agent'])
    for (const row of rows) {
      expect(row.querySelector('.event-time')?.textContent ?? '').toMatch(/^\d{2}:\d{2}$/)
    }
    expect(calls).toEqual([{ taskId: 'T-33' }])
  })

  it('why 请求失败：why 区行内 alert，抽屉不崩', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.why, () => {
      throw new Error('worker 未起')
    })
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('why-error') !== null)
    expect(byTestId('why-error').getAttribute('role')).toBe('alert')
    expect(byTestId('why-error').textContent).toBe('worker 未起')
    expect(queryByTestId('drawer')).toBeTruthy()
  })

  it('链为空：给「暂无记录」空态行', async () => {
    setup()
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('why-empty') !== null)
    expect(byTestId('why-empty').textContent).toBe('暂无记录')
    expect(queryByTestId('why-loading')).toBeNull()
    expect(queryByTestId('why-error')).toBeNull()
  })
})

describe('详情抽屉回收区（fleet.command → fleet.cleanup，F-405）', () => {
  /**
   * 三方对拍：board.tsx 里的 BOARD_RECYCLABLE_STATUSES 是模块私有常量（frame 只能零 bare
   * import，没法复用 worker 的），同步关系靠这条行为断言钉死——任一状态在 worker/mini 名单里
   * 而抽屉不出现（或反过来），立即红。
   */
  it('回收区出现条件与 worker/surface/cleanup.mjs、src/mini-projection.mjs 的 RECYCLABLE_STATUSES 一致', async () => {
    expect([...WORKER_RECYCLABLE]).toEqual([...MINI_RECYCLABLE])
    const recyclable = new Set(WORKER_RECYCLABLE)
    for (const status of TASK_STATUSES) {
      const calls: unknown[] = []
      const id = `T-parity-${status}`
      setup(() => snapshot([task({ id, status, lane: laneForStatus(status) })]))
      fake.plugin.__setHandler(REQUESTS.command, (input) => {
        calls.push(input)
        return { ok: true, command: 'fleet.cleanup', message: `${status} 可回收`, path: null }
      })
      click(await firstCard(id))
      if (recyclable.has(status)) {
        await waitUntil(() => queryByTestId('cleanup') !== null)
        await waitUntil(() => queryByTestId('cleanup-hint') !== null)
        expect(queryByTestId('cleanup-loading')).toBeNull()
        expect(queryByTestId('cleanup-error')).toBeNull()
        expect(calls).toEqual([{ command: 'fleet.cleanup', args: { taskId: id } }])
      } else {
        // 非终态：留一拍给可能的异步请求
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(queryByTestId('cleanup')).toBeNull()
        expect(calls).toEqual([])
      }
      disposeBoard?.()
      disposeBoard = null
      document.body.innerHTML = ''
    }
  })

  it('done 任务：抽屉打开即拉单任务回收提示，文案 + worktree 绝对路径 + 复制按钮同区渲染', async () => {
    const calls: unknown[] = []
    setup()
    fake.plugin.__setHandler(REQUESTS.command, (input) => {
      calls.push(input)
      return {
        ok: true,
        command: 'fleet.cleanup',
        message:
          'T-28 已结束（done）：工作区 C:/w/agent-T-28 可回收——git worktree remove "C:/w/agent-T-28"（或手动删除目录）；插件不会自动回收。',
        path: 'C:/w/agent-T-28'
      }
    })
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('cleanup-hint') !== null)
    expect(calls).toEqual([{ command: 'fleet.cleanup', args: { taskId: 'T-28' } }])
    expect(byTestId('cleanup-hint').textContent).toContain('插件不会自动回收')
    expect(byTestId('cleanup-path').textContent).toBe('C:/w/agent-T-28')
    expect(byTestId('cleanup-copy').getAttribute('aria-label')).toBe('复制 worktree 路径')
    expect(queryByTestId('cleanup-loading')).toBeNull()
    expect(queryByTestId('cleanup-error')).toBeNull()
  })

  it('worker 兜不到 path：只给文案，不出路径行与复制按钮', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.command, () => ({
      ok: true,
      command: 'fleet.cleanup',
      message:
        'T-29 已结束（failed）：工作区 agent-T-29 可回收——在 orca 侧栏删除该工作区（或手动删除目录）；插件不会自动回收。',
      path: null
    }))
    click(await firstCard('T-29'))
    await waitUntil(() => queryByTestId('cleanup-hint') !== null)
    expect(byTestId('cleanup-hint').textContent).toContain('在 orca 侧栏删除该工作区')
    expect(queryByTestId('cleanup-path')).toBeNull()
    expect(queryByTestId('cleanup-copy')).toBeNull()
  })

  it('command 请求被拒：cleanup-error 行内 alert、抽屉不崩；重开抽屉恢复 ready（错误不粘住）', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.command, () => {
      throw new Error('worker 未起')
    })
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('cleanup-error') !== null)
    expect(byTestId('cleanup-error').getAttribute('role')).toBe('alert')
    expect(byTestId('cleanup-error').textContent).toBe('worker 未起')
    expect(queryByTestId('drawer')).toBeTruthy()
    fake.plugin.__setHandler(REQUESTS.command, () => ({
      ok: true,
      command: 'fleet.cleanup',
      message: '可回收',
      path: null
    }))
    click(byTestId('drawer-close'))
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('cleanup-hint') !== null)
    expect(queryByTestId('cleanup-error')).toBeNull()
  })

  it('响应缺 message：落「cleanup 响应格式异常」，不留一片空白', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.command, () => ({ ok: true }))
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('cleanup-error') !== null)
    expect(byTestId('cleanup-error').textContent).toBe('cleanup 响应格式异常')
  })

  it('复制路径：clipboard 可用写入绝对路径并回执「已复制」；不可用给行内回退文案（绝不静默）', async () => {
    setup()
    fake.plugin.__setHandler(REQUESTS.command, () => ({
      ok: true,
      command: 'fleet.cleanup',
      message: 'T-28 已结束（done）',
      path: 'C:/w/agent-T-28'
    }))
    click(await firstCard('T-28'))
    await waitUntil(() => queryByTestId('cleanup-copy') !== null)
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          written.push(text)
        }
      }
    })
    click(byTestId('cleanup-copy'))
    await waitUntil(() => byTestId('cleanup-copy').textContent === '已复制')
    expect(written).toEqual(['C:/w/agent-T-28'])
    // clipboard 缺席（旧 webview / happy-dom）：同一按钮改写成回退文案，用户知道要手动选
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    click(byTestId('cleanup-copy'))
    await waitUntil(() => byTestId('cleanup-copy').textContent === '复制失败，请手动选择')
  })

  it('时间线 recycle_hint（task-actions 终态落库）在事件流里翻成「回收提示：…」', async () => {
    const id = 'T-70'
    setup(() =>
      snapshot([
        task({
          id,
          status: 'done',
          lane: 'done',
          lastEvent: 'done: T-70 已结束（done）：工作区 agent-T-70 可回收',
          events: [
            {
              kind: 'recycle_hint',
              text: 'T-70 已结束（done）：工作区 agent-T-70 可回收——在 orca 侧栏删除该工作区；插件不会自动回收。',
              at: '2026-12-08T10:00:00.000Z'
            },
            { kind: 'done', text: '', at: '2026-12-08T09:59:00.000Z' }
          ]
        })
      ])
    )
    click(await firstCard(id))
    const rows = byTestId('timeline').querySelectorAll('.event')
    expect(rows).toHaveLength(2)
    const msgs = Array.from(rows).map((row) => row.querySelector('.msg')?.textContent)
    expect(msgs[0]).toContain('回收提示：T-70 已结束（done）')
    expect(msgs[1]).toBe('已完成')
  })

  it('时间线 merge_pending（D38b：文案只说插件行为）翻成「合入需人工：…」，两条都按时间全量渲染', async () => {
    const id = 'T-97'
    const pendingText =
      '本插件不会自动合入主线；若该分支尚未合入，请人工 merge fleet-agent/agent-T-97'
    setup(() =>
      snapshot([
        task({
          id,
          status: 'done',
          lane: 'done',
          lastEvent: `merge_pending: ${pendingText}`,
          events: [
            { kind: 'merge_pending', text: pendingText, at: '2026-12-09T05:00:00.000Z' },
            { kind: 'merge_pending', text: pendingText, at: '2026-12-09T04:10:11.800Z' },
            { kind: 'done', text: '', at: '2026-12-09T04:10:11.567Z' }
          ]
        })
      ])
    )
    click(await firstCard(id))
    const rows = byTestId('timeline').querySelectorAll('.event')
    expect(rows).toHaveLength(3)
    const msgs = Array.from(rows).map((row) => row.querySelector('.msg')?.textContent)
    expect(msgs[0]).toBe(`合入需人工：${pendingText}`)
    expect(msgs[0]).not.toContain('待人工合入')
    expect(msgs[0]).not.toContain('尚未合入主线')
    expect(msgs[1]).toBe(msgs[0])
    expect(msgs[2]).toBe('已完成')
    expect(byTestId('timeline').textContent).not.toContain('merge_pending:')
  })
})

describe('数据流：推送、防抖与 dispose', () => {
  it('EVENTS.state 推送整体替换快照', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    expect(queryByTestId('card-T-99')).toBeNull()
    const next = snapshot([
      ...STANDARD,
      task({
        id: 'T-99',
        title: '新推送的任务',
        status: 'queued',
        lane: 'queued',
        branch: 'agent/T-99'
      })
    ])
    fake.plugin.__emit(EVENTS.state, next)
    await waitUntil(cardShown('T-99'))
    expect(byTestId('lane-count-queued').textContent).toBe('2')
    // 名额 = running + wait_review：STANDARD 的 T-30/T-32 占 2，推送的 T-99 是排队不占 → 仍 2
    expect(byTestId('concurrency').textContent.replace(/\s+/g, ' ')).toContain('运行中 2 / 名额 3')
  })

  it('agent.status.changed 防抖 500ms 重拉 snapshot（fake timers）', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    expect(snapshotCalls).toBe(1)
    vi.useFakeTimers()
    fake.__emitHost('agent.status.changed', { paneKey: 'x', state: 'working' })
    fake.__emitHost('agent.status.changed', { paneKey: 'x', state: 'blocked' })
    await vi.advanceTimersByTimeAsync(500)
    // 防抖：两次事件合并，只重拉一次
    expect(snapshotCalls).toBe(2)
    await vi.advanceTimersByTimeAsync(700)
    expect(snapshotCalls).toBe(2)
  })

  it('推送替换后抽屉里的任务跟随最新快照', async () => {
    setup()
    click(await firstCard('T-30'))
    const done = snapshot(
      STANDARD.map((item) =>
        item.id === 'T-30'
          ? { ...item, status: 'done', lane: 'done', review: { diffStat: '+130 −31', prUrl: null } }
          : item
      )
    )
    fake.plugin.__emit(EVENTS.state, done)
    await waitUntil(() => byTestId('card-T-30').getAttribute('data-status') === 'done')
    expect(byTestId('drawer').textContent).toContain('+130 −31')
  })

  it('dispose 后事件不再触发：推送/域事件/防抖全失效，DOM 摘除', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    expect(snapshotCalls).toBe(1)
    disposeBoard?.()
    disposeBoard = null
    fake.plugin.__emit(
      EVENTS.state,
      snapshot([
        ...STANDARD,
        task({
          id: 'T-77',
          title: 'dispose 后推送',
          status: 'queued',
          lane: 'queued',
          branch: 'agent/T-77'
        })
      ])
    )
    fake.__emitHost('agent.status.changed', { paneKey: 'x', state: 'working' })
    // 越过 500ms 防抖窗口：若 timer 未被清掉，这里会多拉一次
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(snapshotCalls).toBe(1)
    expect(queryByTestId('card-T-77')).toBeNull()
    expect(queryByTestId('fleet-board')).toBeNull()
  })
})

describe('真机入口约束', () => {
  it('mount 即 ack 文档：orca.document.get 恰好调一次（消 shot 的 never-asked 告警）', async () => {
    setup(() => ({ revision: 0, tasks: [], projects: [] }))
    await waitUntil(() => queryByTestId('empty') !== null)
    expect(fake.__documentGets()).toBe(1)
  })
})

describe('PRD 4.2 首屏渲染计时（first-frame-ms / first-data-frame-ms）', () => {
  type MetricWindow = Window & {
    __fleetBoardFirstFrameMs?: number
    __fleetBoardFirstDataFrameMs?: number
  }
  const metricWindow = (): MetricWindow => window as MetricWindow
  const resetMetrics = (): void => {
    delete metricWindow().__fleetBoardFirstFrameMs
    delete metricWindow().__fleetBoardFirstDataFrameMs
  }
  // happy-dom 的 rAF 走 setImmediate，真实耗时不足半毫秒会被 Math.round 抹成 0；
  // 用单调递增的假时钟钉住「有限正数」口径（仍走真实 mount → render → rAF 链路）。
  const stubClock = (): void => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1))
  }
  const consoleLines = (spy: ReturnType<typeof vi.spyOn>): string[] =>
    (spy.mock.calls as unknown[][]).map((call) => String(call[0]))

  it('空态首帧：写入有限正数毫秒并打固定前缀日志', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup(() => ({ revision: 0, tasks: [], projects: [] }))
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstFrameMs === 'number')
      const ms = metricWindow().__fleetBoardFirstFrameMs as number
      expect(Number.isFinite(ms)).toBe(true)
      expect(ms).toBeGreaterThan(0)
      expect(consoleLines(info)).toContain(`[fleet-board] first-frame-ms=${ms}`)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('带数据首帧：存在、有限，且不小于空态首帧值', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      await waitUntil(
        () =>
          typeof metricWindow().__fleetBoardFirstFrameMs === 'number' &&
          typeof metricWindow().__fleetBoardFirstDataFrameMs === 'number'
      )
      const first = metricWindow().__fleetBoardFirstFrameMs as number
      const data = metricWindow().__fleetBoardFirstDataFrameMs as number
      expect(Number.isFinite(data)).toBe(true)
      expect(data).toBeGreaterThan(0)
      expect(data).toBeGreaterThanOrEqual(first)
      const lines = consoleLines(info)
      expect(lines).toContain(`[fleet-board] first-frame-ms=${first}`)
      expect(lines).toContain(`[fleet-board] first-data-frame-ms=${data}`)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('后续快照推送与过滤切换不覆盖两个值，也不重复报数', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstDataFrameMs === 'number')
      const first = metricWindow().__fleetBoardFirstFrameMs as number
      const data = metricWindow().__fleetBoardFirstDataFrameMs as number
      fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
      click(byTestId('lane-chip-running'))
      click(byTestId('lane-chip-running'))
      fake.__emitHost('agent.status.changed', { paneKey: 'x', state: 'working' })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(metricWindow().__fleetBoardFirstFrameMs).toBe(first)
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBe(data)
      const lines = consoleLines(info)
      expect(lines.filter((line) => line.startsWith('[fleet-board] first-frame-ms='))).toHaveLength(
        1
      )
      expect(
        lines.filter((line) => line.startsWith('[fleet-board] first-data-frame-ms='))
      ).toHaveLength(1)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('快照始终为空（无 tasks 无 projects）：不报带数据首帧', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup(() => ({ revision: 0, tasks: [], projects: [] }))
      await waitUntil(() => queryByTestId('empty') !== null)
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstFrameMs === 'number')
      // 给空快照落地后的若干帧留时间：带数据首帧仍不许出现。
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(metricWindow().__fleetBoardFirstFrameMs).toBeGreaterThan(0)
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBeUndefined()
      const lines = consoleLines(info)
      expect(lines.some((line) => line.startsWith('[fleet-board] first-data-frame-ms='))).toBe(
        false
      )
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('D13 板首屏指标经 fleet.reportMetric 上报', () => {
  type MetricWindow = Window & {
    __fleetBoardFirstFrameMs?: number
    __fleetBoardFirstDataFrameMs?: number
  }
  const metricWindow = (): MetricWindow => window as MetricWindow
  const resetMetrics = (): void => {
    delete metricWindow().__fleetBoardFirstFrameMs
    delete metricWindow().__fleetBoardFirstDataFrameMs
  }
  const stubClock = (): void => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1))
  }

  it('两个指标各只上报一次，上报的 name/ms 与 window 记录一致', async () => {
    resetMetrics()
    stubClock()
    try {
      setup()
      await waitUntil(
        () =>
          metricReports.some((report) => report.name === 'first-frame-ms') &&
          metricReports.some((report) => report.name === 'first-data-frame-ms')
      )
      const first = metricWindow().__fleetBoardFirstFrameMs as number
      const data = metricWindow().__fleetBoardFirstDataFrameMs as number
      const firstReports = metricReports.filter((report) => report.name === 'first-frame-ms')
      const dataReports = metricReports.filter((report) => report.name === 'first-data-frame-ms')
      expect(firstReports).toEqual([{ name: 'first-frame-ms', ms: first }])
      expect(dataReports).toEqual([{ name: 'first-data-frame-ms', ms: data }])
      // 后续推送与过滤切换不再重复上报（口径不变：每个指标一次）。
      fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
      click(byTestId('lane-chip-running'))
      click(byTestId('lane-chip-running'))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(metricReports.filter((report) => report.name === 'first-frame-ms')).toHaveLength(1)
      expect(metricReports.filter((report) => report.name === 'first-data-frame-ms')).toHaveLength(
        1
      )
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('上报失败（请求抛错）被吞掉：渲染与首帧计时照常', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup(undefined, undefined, () => {
        throw new Error('report channel down')
      })
      await waitUntil(() => cardShown('T-30')())
      expect(queryByTestId('fleet-board')).not.toBeNull()
      await waitUntil(
        () =>
          typeof metricWindow().__fleetBoardFirstFrameMs === 'number' &&
          typeof metricWindow().__fleetBoardFirstDataFrameMs === 'number'
      )
      expect(metricWindow().__fleetBoardFirstFrameMs as number).toBeGreaterThan(0)
      expect(metricWindow().__fleetBoardFirstDataFrameMs as number).toBeGreaterThan(0)
      const lines = (info.mock.calls as unknown[][]).map((call) => String(call[0]))
      expect(lines.some((line) => line.startsWith('[fleet-board] first-frame-ms='))).toBe(true)
      expect(lines.some((line) => line.startsWith('[fleet-board] first-data-frame-ms='))).toBe(true)
    } finally {
      vi.restoreAllMocks()
    }
  })

  // D41：§4.2 的取数口径是「库里那条 audit」，所以这里钉住上报请求本身——
  // 方法名必须走协议里的 REQUESTS.reportMetric，且 ms 是 worker 愿意入库的非负整数。
  it('上报请求走 fleet.reportMetric，每个口径恰好一次且 ms 是非负整数', async () => {
    resetMetrics()
    stubClock()
    setup()
    // mount 里首次 snapshot 请求是同步发出的，装 spy 时已经错过；上报排在 rAF，必被记到。
    const requests = vi.spyOn(fake.plugin, 'request')
    try {
      await waitUntil(
        () =>
          metricReports.some((report) => report.name === 'first-frame-ms') &&
          metricReports.some((report) => report.name === 'first-data-frame-ms')
      )
      const reported = requests.mock.calls.filter((call) => call[0] === REQUESTS.reportMetric)
      expect(reported.map((call) => (call[1] as { name: string }).name).sort()).toEqual([
        'data-to-frame-ms',
        'first-data-frame-ms',
        'first-frame-ms',
        'snapshot-rpc-ms'
      ])
      for (const call of reported) {
        const ms = (call[1] as { ms: number }).ms
        expect(Number.isInteger(ms)).toBe(true)
        expect(ms).toBeGreaterThanOrEqual(0)
      }
    } finally {
      requests.mockRestore()
    }
  })

  it('后续快照推送不再补报（once 口径：库里的数只代表首次挂载）', async () => {
    resetMetrics()
    stubClock()
    setup()
    const requests = vi.spyOn(fake.plugin, 'request')
    try {
      await waitUntil(() => metricReports.length >= 2)
      const before = requests.mock.calls.filter((call) => call[0] === REQUESTS.reportMetric).length
      expect(before).toBeGreaterThan(0)
      fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
      fake.plugin.__emit(EVENTS.state, snapshot(STANDARD, undefined, { revision: 8 }))
      await new Promise((resolve) => setTimeout(resolve, 50))
      const after = requests.mock.calls.filter((call) => call[0] === REQUESTS.reportMetric).length
      expect(after).toBe(before)
      expect(metricReports.filter((report) => report.name === 'first-frame-ms')).toHaveLength(1)
    } finally {
      requests.mockRestore()
    }
  })

  it('上报通道抛错：window 落点与 console 行照写，dispose 仍能干净摘掉订阅', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup(undefined, undefined, () => {
        throw new Error('report channel down')
      })
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstFrameMs === 'number')
      const first = metricWindow().__fleetBoardFirstFrameMs as number
      const lines = (info.mock.calls as unknown[][]).map((call) => String(call[0]))
      expect(lines).toContain(`[fleet-board] first-frame-ms=${first}`)
      expect(byTestId('fleet-board')).not.toBeNull()

      disposeBoard?.()
      disposeBoard = null
      const pulls = snapshotCalls
      fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
      await new Promise((resolve) => setTimeout(resolve, 50))
      // 上报失败没有把生命周期搞坏：订阅已摘、DOM 已卸，推送不再驱动重拉。
      expect(snapshotCalls).toBe(pulls)
      expect(queryByTestId('fleet-board')).toBeNull()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('D30 后台挂载（计时窗口内文档隐藏）的首屏样本被丢弃', () => {
  type MetricWindow = Window & {
    __fleetBoardFirstFrameMs?: number
    __fleetBoardFirstDataFrameMs?: number
  }
  const metricWindow = (): MetricWindow => window as MetricWindow
  const resetMetrics = (): void => {
    delete metricWindow().__fleetBoardFirstFrameMs
    delete metricWindow().__fleetBoardFirstDataFrameMs
  }
  const stubClock = (): void => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1))
  }
  const consoleLines = (spy: ReturnType<typeof vi.spyOn>): string[] =>
    (spy.mock.calls as unknown[][]).map((call) => String(call[0]))
  // happy-dom 的 Document 把 visibilityState/hidden 做成 prototype getter；在自己的实例上覆盖
  // 同名 own getter 即可模拟后台，删除 own 属性即回到默认 visible。不引全局 mock。
  const setVisibility = (state: 'visible' | 'hidden'): void => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => state === 'hidden'
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const resetVisibility = (): void => {
    delete (document as unknown as { visibilityState?: unknown }).visibilityState
    delete (document as unknown as { hidden?: unknown }).hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }

  it('挂载即隐藏：不发起 fleet.reportMetric、不写 window，且留下可见性丢弃痕迹', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setVisibility('hidden')
      setup()
      await waitUntil(cardShown('T-30'))
      // 两个终点都排在 rAF；给它们足够帧落地后再断言「零上报、零 window 值」。
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(metricReports).toHaveLength(0)
      expect(metricWindow().__fleetBoardFirstFrameMs).toBeUndefined()
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBeUndefined()
      const lines = consoleLines(info)
      expect(lines).toContain(
        '[fleet-board] first-frame-ms=discarded:document-hidden-during-measurement'
      )
      expect(lines).toContain(
        '[fleet-board] first-data-frame-ms=discarded:document-hidden-during-measurement'
      )
    } finally {
      resetVisibility()
      vi.restoreAllMocks()
    }
  })

  it('挂载后先隐藏再可见：这一帧仍按后台丢弃，不外报（不报快也不报慢）', async () => {
    resetMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      // 挂载时可见，首帧 rAF 回调落地前文档被切到后台再切回；窗口内出现过隐藏就该丢弃。
      setup()
      setVisibility('hidden')
      setVisibility('visible')
      await waitUntil(cardShown('T-30'))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(metricReports).toHaveLength(0)
      expect(metricWindow().__fleetBoardFirstFrameMs).toBeUndefined()
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBeUndefined()
      const lines = consoleLines(info)
      expect(
        lines.filter(
          (line) =>
            line === '[fleet-board] first-frame-ms=discarded:document-hidden-during-measurement'
        )
      ).toHaveLength(1)
    } finally {
      resetVisibility()
      vi.restoreAllMocks()
    }
  })
})

/**
 * 认领 agent-T-45 / 057bd40a 的落点边界：主线（0709f0d0 + D13 + D30）已覆盖「有没有报」，
 * 这里钉的是「报几次、报成什么形状、坏了一路时另一路还在不在」。
 */
describe('PRD 4.2 首屏计时的落点边界', () => {
  type MetricWindow = Window & {
    __fleetBoardFirstFrameMs?: number
    __fleetBoardFirstDataFrameMs?: number
    __fleetBoardSnapshotRpcMs?: number
    __fleetBoardDataToFrameMs?: number
  }
  const metricKeys = [
    '__fleetBoardFirstFrameMs',
    '__fleetBoardFirstDataFrameMs',
    '__fleetBoardSnapshotRpcMs',
    '__fleetBoardDataToFrameMs'
  ] as const
  const metricWindow = (): MetricWindow => window as MetricWindow
  const wipeMetrics = (): void => {
    for (const key of metricKeys) {
      delete (metricWindow() as unknown as Record<string, unknown>)[key]
    }
  }
  const consoleLines = (spy: ReturnType<typeof vi.spyOn>): string[] =>
    (spy.mock.calls as unknown[][]).map((call) => String(call[0]))
  const framePrefix = (lines: string[], name: string): string[] =>
    lines.filter((line) => line.startsWith(`[fleet-board] ${name}=`))
  /** 等过两个 rAF 排帧 + 防抖窗口，确认「之后」真的没有再来一笔。 */
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const stubClock = (): void => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 1))
  }

  it('每个落点各写一次 window：再推快照 / 切过滤 / 发域事件都不会补写补报', async () => {
    wipeMetrics()
    // 「值没变」挡不住同值重写，所以直接把 window 做成计数器数写次数。
    const writes: Record<string, number> = {
      __fleetBoardFirstFrameMs: 0,
      __fleetBoardFirstDataFrameMs: 0,
      __fleetBoardSnapshotRpcMs: 0,
      __fleetBoardDataToFrameMs: 0
    }
    for (const key of metricKeys) {
      let value: number | undefined
      Object.defineProperty(window, key, {
        configurable: true,
        get: () => value,
        set: (next: number) => {
          value = next
          writes[key] += 1
        }
      })
    }
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstDataFrameMs === 'number')
      fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
      click(byTestId('lane-chip-running'))
      click(byTestId('lane-chip-running'))
      fake.__emitHost('agent.status.changed', { paneKey: 'x', state: 'working' })
      await settle()
      expect(writes.__fleetBoardFirstFrameMs).toBe(1)
      expect(writes.__fleetBoardFirstDataFrameMs).toBe(1)
      expect(writes.__fleetBoardSnapshotRpcMs).toBe(1)
      expect(writes.__fleetBoardDataToFrameMs).toBe(1)
      expect(framePrefix(consoleLines(info), 'first-frame-ms')).toHaveLength(1)
      expect(framePrefix(consoleLines(info), 'first-data-frame-ms')).toHaveLength(1)
      expect(framePrefix(consoleLines(info), 'snapshot-rpc-ms')).toHaveLength(1)
      expect(framePrefix(consoleLines(info), 'data-to-frame-ms')).toHaveLength(1)
      expect(metricReports.map((report) => report.name).sort()).toEqual([
        'data-to-frame-ms',
        'first-data-frame-ms',
        'first-frame-ms',
        'snapshot-rpc-ms'
      ])
    } finally {
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('真值口径是非负整数（真实时钟：量到 0 也合法，但必须是整数）', async () => {
    wipeMetrics()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstFrameMs === 'number')
      const ms = metricWindow().__fleetBoardFirstFrameMs as number
      expect(Number.isInteger(ms)).toBe(true)
      expect(ms).toBeGreaterThanOrEqual(0)
      expect(framePrefix(consoleLines(info), 'first-frame-ms')).toEqual([
        `[fleet-board] first-frame-ms=${ms}`
      ])
    } finally {
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('宿主没有 requestAnimationFrame：退回 setTimeout(0) 后仍按同一口径上报', async () => {
    wipeMetrics()
    vi.stubGlobal('requestAnimationFrame', undefined)
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      await waitUntil(() => typeof metricWindow().__fleetBoardFirstFrameMs === 'number')
      const ms = metricWindow().__fleetBoardFirstFrameMs as number
      expect(Number.isInteger(ms)).toBe(true)
      expect(ms).toBeGreaterThan(0)
      expect(framePrefix(consoleLines(info), 'first-frame-ms')).toEqual([
        `[fleet-board] first-frame-ms=${ms}`
      ])
      expect(metricReports).toContainEqual({ name: 'first-frame-ms', ms })
    } finally {
      vi.unstubAllGlobals()
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('window 落点写入抛错：异常被计时路径自己吞掉，带数据首帧与渲染、清理都不受影响', async () => {
    wipeMetrics()
    Object.defineProperty(window, '__fleetBoardFirstFrameMs', {
      configurable: true,
      get: (): number | undefined => undefined,
      set: () => {
        throw new Error('window not writable')
      }
    })
    // 自己收下帧回调再手动敲：异常若漏出 board 的 catch，会逃到这里被记下来，
    // 而不是被 happy-dom 的 rAF 兜住——只有这样才能证明吞异常的是 board。
    const frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      frames.push(callback)
      return frames.length
    })
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      await waitUntil(cardShown('T-30'))
      let escaped: unknown = null
      for (const frame of frames) {
        try {
          frame()
        } catch (error) {
          escaped = error
        }
      }
      expect(frames.length).toBeGreaterThan(0)
      expect(escaped).toBeNull()
      expect(queryByTestId('fleet-board')).not.toBeNull()
      expect(metricWindow().__fleetBoardFirstFrameMs).toBeUndefined()
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBeGreaterThan(0)
      const lines = consoleLines(info)
      expect(framePrefix(lines, 'first-frame-ms')).toEqual([])
      expect(framePrefix(lines, 'first-data-frame-ms')).toHaveLength(1)
      // 带数据首帧这一批（主口径 + D75 两条归因）共用同一次帧回调，一次成功就三条都成。
      expect(metricReports.map((report) => report.name).sort()).toEqual([
        'data-to-frame-ms',
        'first-data-frame-ms',
        'snapshot-rpc-ms'
      ])
      expect(() => disposeBoard?.()).not.toThrow()
      disposeBoard = null
      expect(queryByTestId('fleet-board')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('帧回调排到队上但 board 已 dispose：这一帧作废，两个落点都不写不外报', async () => {
    wipeMetrics()
    stubClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setup()
      const dispose = disposeBoard
      disposeBoard = null
      dispose?.()
      await settle()
      expect(metricWindow().__fleetBoardFirstFrameMs).toBeUndefined()
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBeUndefined()
      expect(metricReports).toHaveLength(0)
      expect(framePrefix(consoleLines(info), 'first-frame-ms')).toEqual([])
    } finally {
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })
})

// D75：first-data-frame-ms 真机 2521/2917/3350ms 超 §4.2 线，但「RPC 慢」和「拿到数据后
// 帧回调才迟」这两个候选根因用现有两个数分不开。这里钉住两条新读数的**可归因性**：
// 每段耗时只进自己那一条，谁慢谁是主因，且都受同一套丢弃/封顶口径管。
describe('D75 首屏归因读数（snapshot-rpc-ms / data-to-frame-ms）', () => {
  type MetricWindow = Window & {
    __fleetBoardFirstFrameMs?: number
    __fleetBoardFirstDataFrameMs?: number
    __fleetBoardSnapshotRpcMs?: number
    __fleetBoardDataToFrameMs?: number
  }
  const metricKeys = [
    '__fleetBoardFirstFrameMs',
    '__fleetBoardFirstDataFrameMs',
    '__fleetBoardSnapshotRpcMs',
    '__fleetBoardDataToFrameMs'
  ] as const
  const metricWindow = (): MetricWindow => window as MetricWindow
  const wipeMetrics = (): void => {
    for (const key of metricKeys) {
      delete (metricWindow() as unknown as Record<string, unknown>)[key]
    }
  }
  const reportsOf = (name: string): Array<{ name: string; ms: number }> =>
    metricReports.filter((report) => report.name === name)
  /** 恰好一条，否则先失败——「只报一次」和「报了什么」都要被这条钉住。 */
  const msOf = (name: string): number => {
    const rows = reportsOf(name)
    expect(rows).toHaveLength(1)
    return rows[0].ms
  }
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  /**
   * 手动推的假时钟：不自己走，只让用例在**已知位置**跳表。这样每条读数都是精确期望值，
   * 不需要真等、也不受 CI 机器快慢影响（真计时器测不出「归因对不对」，只能测出「有没有数」）。
   */
  const manualClock = (start = 1000): { advance: (ms: number) => void } => {
    let value = start
    vi.spyOn(performance, 'now').mockImplementation(() => value)
    return {
      advance: (ms: number) => {
        value += ms
      }
    }
  }
  // happy-dom 的 Document 把 visibilityState 做成 prototype getter，own 覆盖即可模拟后台。
  const setVisibility = (state: 'visible' | 'hidden'): void => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => state === 'hidden'
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const resetVisibility = (): void => {
    delete (document as unknown as { visibilityState?: unknown }).visibilityState
    delete (document as unknown as { hidden?: unknown }).hidden
  }

  it('两条读数都是 first-data-frame-ms 窗口内的子区间，之和不超过总时长', async () => {
    wipeMetrics()
    const clock = manualClock()
    setup(() => {
      clock.advance(900)
      return snapshot(STANDARD)
    })
    await waitUntil(
      () =>
        typeof metricWindow().__fleetBoardSnapshotRpcMs === 'number' &&
        typeof metricWindow().__fleetBoardDataToFrameMs === 'number'
    )
    const data = metricWindow().__fleetBoardFirstDataFrameMs as number
    const rpc = metricWindow().__fleetBoardSnapshotRpcMs as number
    const toFrame = metricWindow().__fleetBoardDataToFrameMs as number
    for (const value of [data, rpc, toFrame]) {
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
    expect(rpc).toBeLessThanOrEqual(data)
    expect(toFrame).toBeLessThanOrEqual(data)
    expect(rpc + toFrame).toBeLessThanOrEqual(data)
  })

  it('snapshot 往返慢：慢全额记进 snapshot-rpc-ms，data-to-frame-ms 保持 0（RPC 侧胜出）', async () => {
    wipeMetrics()
    const clock = manualClock()
    setup(() => {
      clock.advance(2500)
      return snapshot(STANDARD)
    })
    await waitUntil(() => typeof metricWindow().__fleetBoardSnapshotRpcMs === 'number')
    expect(msOf('snapshot-rpc-ms')).toBe(2500)
    expect(msOf('data-to-frame-ms')).toBe(0)
    expect(metricWindow().__fleetBoardSnapshotRpcMs).toBe(2500)
  })

  it('帧回调被压后：慢全额记进 data-to-frame-ms，snapshot-rpc-ms 保持 0（合成/帧侧胜出）', async () => {
    wipeMetrics()
    const clock = manualClock()
    const frames: Array<() => void> = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      frames.push(callback)
      return frames.length
    })
    try {
      setup()
      await waitUntil(cardShown('T-30'))
      // 数据已到手、render 已同步提交、帧回调还压在队列里：这一跳表就是纯帧调度延迟。
      clock.advance(3000)
      for (const frame of frames) frame()
      expect(msOf('data-to-frame-ms')).toBe(3000)
      expect(msOf('snapshot-rpc-ms')).toBe(0)
      expect(metricWindow().__fleetBoardDataToFrameMs).toBe(3000)
    } finally {
      vi.unstubAllGlobals()
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('宿主没有 requestAnimationFrame：setTimeout 回退路上两条读数照样出', async () => {
    wipeMetrics()
    vi.stubGlobal('requestAnimationFrame', undefined)
    const clock = manualClock()
    try {
      setup(() => {
        clock.advance(1200)
        return snapshot(STANDARD)
      })
      await waitUntil(
        () =>
          typeof metricWindow().__fleetBoardSnapshotRpcMs === 'number' &&
          typeof metricWindow().__fleetBoardDataToFrameMs === 'number'
      )
      expect(msOf('snapshot-rpc-ms')).toBe(1200)
      expect(msOf('data-to-frame-ms')).toBe(0)
      expect(metricWindow().__fleetBoardFirstDataFrameMs).toBe(1200)
    } finally {
      vi.unstubAllGlobals()
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('同一帧内重复触发（再推带数据快照 / 域事件重拉）：两条读数各只上报一次', async () => {
    wipeMetrics()
    const clock = manualClock()
    setup(() => {
      clock.advance(1500)
      return snapshot(STANDARD)
    })
    await waitUntil(() => reportsOf('snapshot-rpc-ms').length === 1)
    fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
    fake.plugin.__emit(EVENTS.state, snapshot(STANDARD, undefined, { revision: 9 }))
    fake.__emitHost('agent.status.changed', { paneKey: 'x', state: 'working' })
    await settle()
    expect(reportsOf('snapshot-rpc-ms')).toHaveLength(1)
    expect(reportsOf('data-to-frame-ms')).toHaveLength(1)
    // 后续那次防抖重拉真的发生了，但没有改写已经交卷的首屏归因数字。
    expect(msOf('snapshot-rpc-ms')).toBe(1500)
  })

  it('慢读数原样外报：46760ms 不在 board 侧被夹成 9999 之类的线内数字（拒收归 worker）', async () => {
    wipeMetrics()
    const clock = manualClock()
    setup(() => {
      clock.advance(46_760)
      return snapshot(STANDARD)
    })
    await waitUntil(() => typeof metricWindow().__fleetBoardSnapshotRpcMs === 'number')
    expect(msOf('snapshot-rpc-ms')).toBe(46_760)
    expect(msOf('first-data-frame-ms')).toBe(46_760)
  })

  it('计时窗口内文档隐藏：两条归因读数一起丢弃，不拿后台时长冒充首屏', async () => {
    wipeMetrics()
    const clock = manualClock()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      setVisibility('hidden')
      setup(() => {
        clock.advance(2500)
        return snapshot(STANDARD)
      })
      await waitUntil(cardShown('T-30'))
      await settle()
      expect(metricReports).toHaveLength(0)
      expect(metricWindow().__fleetBoardSnapshotRpcMs).toBeUndefined()
      expect(metricWindow().__fleetBoardDataToFrameMs).toBeUndefined()
      const lines = (info.mock.calls as unknown[][]).map((call) => String(call[0]))
      expect(lines).not.toContain('[fleet-board] snapshot-rpc-ms=2500')
      expect(lines).not.toContain('[fleet-board] data-to-frame-ms=0')
    } finally {
      resetVisibility()
      wipeMetrics()
      vi.restoreAllMocks()
    }
  })

  it('快照始终为空：两条归因读数都不报（它们只挂在带数据首帧那一次上）', async () => {
    wipeMetrics()
    const clock = manualClock()
    setup(() => {
      clock.advance(2500)
      return { revision: 0, tasks: [], projects: [] }
    })
    await waitUntil(() => typeof metricWindow().__fleetBoardFirstFrameMs === 'number')
    await settle()
    expect(reportsOf('snapshot-rpc-ms')).toHaveLength(0)
    expect(reportsOf('data-to-frame-ms')).toHaveLength(0)
    expect(metricWindow().__fleetBoardFirstDataFrameMs).toBeUndefined()
  })
})

/** editor.readTypography / editor.typography.changed payload（形状 = pluginEditorTypographySchema）。 */
const TYPE = {
  fontFamily: 'JetBrains Mono',
  cssFontFamily: '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace',
  fontSize: 14,
  fontWeight: '500',
  lineHeight: 20,
  fontLigatures: true,
  wordWrap: 'on',
  minimap: false
}

describe('F-508 编辑器字体对齐', () => {
  const rootStyle = (name: string): string => byTestId('fleet-board').style.getPropertyValue(name)

  it('mount 读一次 host 编辑器字体并把 --fleet-* 变量写到根节点', async () => {
    setup(undefined, TYPE)
    await waitUntil(() => rootStyle('--fleet-font-size') !== '')
    expect(fake.__typographyReads()).toBe(1)
    expect(rootStyle('--fleet-font-family')).toBe(TYPE.cssFontFamily)
    expect(rootStyle('--fleet-font-size')).toBe('14px')
    expect(rootStyle('--fleet-line-height')).toBe('20px')
    expect(rootStyle('--fleet-font-weight')).toBe('500')
    // ligatures 开着 → 不写覆盖变量，沿用样式表 normal。
    expect(rootStyle('--fleet-ligatures')).toBe('')
    expect(rootStyle('--fleet-ligature-features')).toBe('')
  })

  it('editor.typography.changed 推送后重新应用变量；自动行高 0 回退样式表', async () => {
    setup(undefined, TYPE)
    await waitUntil(() => rootStyle('--fleet-font-size') === '14px')
    fake.__emitHost('editor.typography.changed', {
      cssFontFamily: 'Menlo, ui-monospace, monospace',
      fontSize: 12.5,
      fontWeight: '300',
      lineHeight: 0,
      fontLigatures: false
    })
    expect(rootStyle('--fleet-font-family')).toBe('Menlo, ui-monospace, monospace')
    expect(rootStyle('--fleet-font-size')).toBe('12.5px')
    expect(rootStyle('--fleet-font-weight')).toBe('300')
    // lineHeight=0 是宿主「行高自动」（plugin-host-api-editor-typography.ts:27-28）：
    // 写进变量会把行高压塌成 0，必须清掉、回退样式表的 1.45。
    expect(rootStyle('--fleet-line-height')).toBe('')
    expect(rootStyle('--fleet-ligatures')).toBe('none')
  })

  it('旧宿主无 editor.readTypography（has=false）：探而不读，无变量且照常渲染', async () => {
    setup(undefined, null)
    await waitUntil(cardShown('T-32'))
    expect(fake.__hostProbes()).toContain('editor.readTypography')
    expect(fake.__typographyReads()).toBe(0)
    expect(rootStyle('--fleet-font-family')).toBe('')
    expect(rootStyle('--fleet-font-size')).toBe('')
  })

  it('frame 没有 host 成员（更旧的运行时）：typeof 守卫下挂载不崩、照常出卡', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    fake = makeFakeFrameOrca()
    fake.plugin.__setHandler(REQUESTS.snapshot, () => snapshot(STANDARD))
    const bare: Record<string, unknown> = { ...fake }
    delete bare.host
    disposeBoard = mountBoard(container, bare as unknown as OrcaFrameApi)
    await waitUntil(cardShown('T-32'))
    expect(rootStyle('--fleet-font-family')).toBe('')
  })

  it('fontLigatures=false 关掉 liga/calt；推回 true 恢复默认', async () => {
    setup(undefined, { ...TYPE, fontLigatures: false })
    await waitUntil(() => rootStyle('--fleet-ligatures') === 'none')
    expect(rootStyle('--fleet-ligature-features')).toBe('"liga" 0, "calt" 0')
    fake.__emitHost('editor.typography.changed', { ...TYPE, fontLigatures: true })
    expect(rootStyle('--fleet-ligatures')).toBe('')
    expect(rootStyle('--fleet-ligature-features')).toBe('')
  })

  it('dispose 后 typography.changed 不再写变量', async () => {
    setup(undefined, TYPE)
    await waitUntil(() => rootStyle('--fleet-font-size') === '14px')
    const root = byTestId('fleet-board')
    disposeBoard?.()
    disposeBoard = null
    fake.__emitHost('editor.typography.changed', { ...TYPE, fontSize: 21 })
    expect(root.style.getPropertyValue('--fleet-font-size')).toBe('14px')
  })
})

describe('D8 队列饥饿副标题（snapshot.starvation）', () => {
  const STARVED = {
    projectId: 'p-orca',
    projectLimit: 3,
    blockedCount: 5,
    oldestQueuedAt: '2026-12-07T05:12:00.000Z',
    holders: [
      { taskId: 'T-8', status: 'wait_review', ageSec: 32400 },
      { taskId: 'T-9', status: 'wait_review', ageSec: 32000 },
      { taskId: 'T-11', status: 'wait_review', ageSec: 30000 }
    ]
  }

  it('starvation 缺省：排队区不显示副标题', async () => {
    setup()
    await waitUntil(cardShown('T-32'))
    expect(queryByTestId('starvation')).toBeNull()
  })

  it('有值：排队区副标题与同文案 tooltip；其它 lane 不摆', async () => {
    setup(() => snapshot(STANDARD, undefined, { starvation: [STARVED] }))
    await waitUntil(cardShown('T-32'))
    const sub = byTestId('starvation')
    const expected = '被 3 条待评审挡住：T-8 / T-9 / T-11（最长 9 小时）'
    expect(sub.textContent).toBe(expected)
    expect(sub.getAttribute('title')).toBe(expected)
    expect(byTestId('lane-queued').contains(sub)).toBe(true)
    for (const lane of ['needs_you', 'running', 'review', 'done']) {
      expect(byTestId(`lane-${lane}`).querySelector('[data-testid="starvation"]')).toBeNull()
    }
  })

  it('holders 超过 3 条：列前 3 条再加「等 N 条」', async () => {
    setup(() =>
      snapshot(STANDARD, undefined, {
        starvation: [
          {
            ...STARVED,
            holders: [
              ...STARVED.holders,
              { taskId: 'T-12', status: 'wait_review', ageSec: 28000 },
              { taskId: 'T-13', status: 'wait_review', ageSec: 27000 }
            ]
          }
        ]
      })
    )
    await waitUntil(cardShown('T-32'))
    expect(byTestId('starvation').textContent).toBe(
      '被 5 条待评审挡住：T-8 / T-9 / T-11 等 2 条（最长 9 小时）'
    )
  })
})

describe('D6 失败原因标签（transition 的 reason / actor）', () => {
  const failedWith = (id: string, reason: string, actor: string) =>
    task({
      id,
      title: `失败原因 ${reason}`,
      status: 'failed',
      lane: 'done',
      branch: `agent/${id}`,
      lastEvent: reason,
      events: [{ kind: 'transition', text: reason, reason, actor, at: '2026-12-08T10:00:00.000Z' }]
    })

  const badgeOf = (id: string): HTMLElement =>
    byTestId(`card-${id}`).querySelector('[data-testid="failed-badge"]') as HTMLElement

  it('卡片失败徽标区分人拒与跑挂，title 摆 reason/actor；无线索仍退回「失败」', async () => {
    setup(() =>
      snapshot([
        ...STANDARD,
        failedWith('T-80', 'rejected', 'user'),
        failedWith('T-81', 'agent_error', 'scheduler')
      ])
    )
    await waitUntil(cardShown('T-80'))
    expect(badgeOf('T-80').textContent).toBe('派发前驳回')
    expect(badgeOf('T-80').getAttribute('data-reason')).toBe('rejected')
    expect(badgeOf('T-80').getAttribute('title')).toBe('reason=rejected · actor=user')
    expect(badgeOf('T-81').textContent).toBe('agent 异常')
    expect(badgeOf('T-81').getAttribute('data-reason')).toBe('agent_error')
    expect(badgeOf('T-29').textContent).toBe('失败')
  })

  it('抽屉事件流：transition 行给人话标签 + reason/actor tooltip，不再露机器 reason', async () => {
    setup(() => snapshot([...STANDARD, failedWith('T-80', 'rejected', 'user')]))
    await waitUntil(cardShown('T-80'))
    click(byTestId('card-T-80'))
    await waitUntil(() => queryByTestId('timeline') !== null)
    const tag = byTestId('timeline').querySelector('[data-testid="reason-tag"]') as HTMLElement
    expect(tag.textContent).toBe('派发前驳回')
    expect(tag.getAttribute('title')).toBe('reason=rejected · actor=user')
    expect(byTestId('timeline').textContent).toContain('状态变更')
    expect(byTestId('timeline').textContent).not.toContain('rejected')
  })
})

describe('D47 failed 分类的显示层：三类可辨 + 红色只留给真故障', () => {
  const failedWith = (id: string, reason: string, actor = 'scheduler') =>
    task({
      id,
      title: `失败分类 ${reason}`,
      status: 'failed',
      lane: 'done',
      branch: `agent/${id}`,
      lastEvent: reason,
      events: [{ kind: 'transition', text: reason, reason, actor, at: '2026-12-09T02:00:00.000Z' }]
    })

  const cardOf = (id: string): HTMLElement => {
    const node = byTestId(`card-${id}`)
    expect(node.textContent).toContain(id)
    return node
  }
  const badgeOf = (id: string): HTMLElement =>
    cardOf(id).querySelector('[data-testid="failed-badge"]') as HTMLElement

  it('人工判定退出红色（琥珀），运行期故障保持红色；done lane 两条一眼分得出', async () => {
    setup(() =>
      snapshot([
        ...STANDARD,
        failedWith('T-90', 'rejected', 'user'),
        failedWith('T-91', 'agent_error')
      ])
    )
    await waitUntil(cardShown('T-90'))
    const human = cardOf('T-90')
    const system = cardOf('T-91')
    expect(human.className).toContain('t-fail-human')
    expect(human.className).not.toContain('t-failed')
    expect(system.className).toContain('t-failed')
    expect(badgeOf('T-90').className).toContain('mini-fail-human')
    expect(badgeOf('T-91').className).toContain('mini-failed')
    expect(human.querySelector('.dot')?.className).toContain('d-fail-human')
    expect(human.querySelector('[data-testid="status-pill"]')?.className).toContain('p-fail-human')
    expect(system.querySelector('[data-testid="status-pill"]')?.className).toContain('p-failed')
    expect(human.getAttribute('data-fail-class')).toBe('human_decision')
    expect(system.getAttribute('data-fail-class')).toBe('runtime_failure')
  })

  it('派发/运行期两类同为红，靠徽标文案区分（色只表达「要不要人看」）', async () => {
    setup(() =>
      snapshot([
        ...STANDARD,
        failedWith('T-92', 'launch_failed'),
        failedWith('T-93', 'timeout_final'),
        failedWith('T-94', 'cancelled_by_user', 'user')
      ])
    )
    await waitUntil(cardShown('T-92'))
    expect(badgeOf('T-92').textContent).toBe('启动失败')
    expect(badgeOf('T-93').textContent).toBe('超时终止')
    expect(badgeOf('T-94').textContent).toBe('人工取消')
    expect(cardOf('T-92').className).toContain('t-failed')
    expect(cardOf('T-93').className).toContain('t-failed')
    expect(cardOf('T-94').className).toContain('t-fail-human')
    expect(cardOf('T-92').getAttribute('data-fail-class')).toBe('dispatch_failure')
    expect(cardOf('T-93').getAttribute('data-fail-class')).toBe('runtime_failure')
    expect(cardOf('T-94').getAttribute('data-fail-class')).toBe('human_decision')
  })

  it('rejected 与 review_rejected 在显示层仍是两条：同类不同标签，不并成一个词', async () => {
    setup(() =>
      snapshot([
        ...STANDARD,
        failedWith('T-95', 'rejected', 'user'),
        failedWith('T-96', 'review_rejected', 'user')
      ])
    )
    await waitUntil(cardShown('T-95'))
    expect(badgeOf('T-95').textContent).toBe('派发前驳回')
    expect(badgeOf('T-96').textContent).toBe('验收驳回')
    expect(badgeOf('T-95').getAttribute('data-fail-class')).toBe('human_decision')
    expect(badgeOf('T-96').getAttribute('data-fail-class')).toBe('human_decision')
    expect(badgeOf('T-95').textContent).not.toBe(badgeOf('T-96').textContent)
  })

  it('表外 reason 落「原因未登记」并留在红色侧（兜底不许悄悄算成人工判定）', async () => {
    setup(() => snapshot([...STANDARD, failedWith('T-97', 'mystery_reason', 'cron')]))
    await waitUntil(cardShown('T-97'))
    expect(badgeOf('T-97').textContent).toBe('原因未登记')
    expect(badgeOf('T-97').getAttribute('data-fail-class')).toBe('unclassified')
    expect(cardOf('T-97').className).toContain('t-failed')
    expect(cardOf('T-97').className).not.toContain('t-fail-human')
    // 闭集枚举给颜色，原文 reason 只进属性（审计要看得到真值，但不印在人话看板上）
    expect(badgeOf('T-97').getAttribute('data-reason')).toBe('mystery_reason')
    expect(badgeOf('T-97').getAttribute('title')).toBe('reason=mystery_reason · actor=cron')
  })

  it('老形状：failed 且读不出任何原因证据 → 泛化「失败」+ 红，不猜分类', async () => {
    setup(() =>
      snapshot([
        task({
          id: 'T-98',
          status: 'failed',
          lane: 'done',
          branch: 'agent/T-98',
          lastEvent: '跑完 vitest orchestration — 42 passed',
          events: []
        })
      ])
    )
    await waitUntil(cardShown('T-98'))
    expect(badgeOf('T-98').textContent).toBe('失败')
    expect(badgeOf('T-98').getAttribute('data-fail-class')).toBe('unknown')
    expect(badgeOf('T-98').getAttribute('title')).toBe('transition 里读不出 reason')
    expect(cardOf('T-98').className).toContain('t-failed')
    expect(cardOf('T-98').hasAttribute('data-fail-class')).toBe(false)
  })

  it('worker 投影好的三字段优先于本地兜底（分类来自真值，不看 lastEvent 猜）', async () => {
    setup(() =>
      snapshot([
        ...STANDARD,
        task({
          id: 'T-99',
          status: 'failed',
          lane: 'done',
          branch: 'agent/T-99',
          lastEvent: '跑完 vitest orchestration — 42 passed',
          failClass: 'human_decision',
          failReason: 'review_rejected',
          failActor: 'user',
          events: []
        })
      ])
    )
    await waitUntil(cardShown('T-99'))
    expect(badgeOf('T-99').textContent).toBe('验收驳回')
    expect(badgeOf('T-99').getAttribute('data-reason')).toBe('review_rejected')
    expect(badgeOf('T-99').getAttribute('title')).toBe('reason=review_rejected · actor=user')
    expect(cardOf('T-99').className).toContain('t-fail-human')
  })

  it('非 failed lane 不受分色影响；抽屉的 pill 与卡片同一判据', async () => {
    setup(() => snapshot([...STANDARD, failedWith('T-100', 'rejected', 'user')]))
    await waitUntil(cardShown('T-100'))
    expect(cardOf('T-32').className).toContain('t-working')
    expect(cardOf('T-100').querySelector('[data-testid="failed-badge"]')).not.toBeNull()
    click(byTestId('card-T-100'))
    await waitUntil(() => queryByTestId('timeline') !== null)
    const pill = byTestId('drawer').querySelector('.detail-meta .pill') as HTMLElement
    expect(pill.className).toContain('p-fail-human')
    expect(pill.textContent).toBe('失败')
  })
})

/** 等价旧 screen.findByTestId(`card-${id}`)：等卡出现再返回其节点。 */
async function firstCard(id: string): Promise<HTMLElement> {
  await waitUntil(cardShown(id))
  return byTestId(`card-${id}`)
}

// ── E1 GitHub token 一次性注入（M3 的唯一合规注入通道）────────────────────────
//
// 这一组用例的重心不是「按钮能点」，而是**凭据纪律**：假 token 只允许活在输入框的 value 里，
// 提交瞬间即从 DOM 与闭包 state 清掉；渲染出的文本/属性、localStorage/sessionStorage、console
// 参数、序列化后的 HTML 都不许出现它。所有断言都只看**长度、键名、调用次数**，绝不比对内容。
describe('E1 GitHub token 一次性注入（凭据纪律 + 三态状态面）', () => {
  /** 形状合规的假值：只用于「它没有出现在这里」的断言，从不用它当期望值比对内容。 */
  const FAKE_TOKEN = `ghp_${'faketokenvalue'.repeat(4)}`
  const RECEIPT_LENGTH = 40

  let statusCalls: number
  let setCalls: Array<Record<string, unknown>>
  let clearCalls: number
  let clearArgs: unknown[]

  const statusPayload = (overrides: Record<string, unknown> = {}) => ({
    ok: true,
    key: 'github_token',
    configured: true,
    state: 'present',
    length: RECEIPT_LENGTH,
    protection: 'os-keyring',
    setAt: '2026-12-09T06:30:00.000Z',
    setAtSource: 'orca.storage',
    ...overrides
  })

  /**
   * mount **前**注册三个凭据面（fetchTokenStatus 在 mount 里同步就发，事后注册赶不上）。
   * 传 null = 用默认（健康机器：已配置 + os-keyring / 清除成功）。
   */
  function mountWithToken(
    status?: ((input: unknown) => unknown) | null,
    set?: ((input: unknown) => unknown) | null,
    clear?: ((input: unknown) => unknown) | null
  ): void {
    statusCalls = 0
    setCalls = []
    clearCalls = 0
    clearArgs = []
    setup(undefined, undefined, undefined, (f) => {
      f.plugin.__setHandler(REQUESTS.githubTokenStatus, (input) => {
        statusCalls += 1
        return status ? status(input) : statusPayload()
      })
      f.plugin.__setHandler(REQUESTS.setGithubToken, (input) => {
        setCalls.push((input ?? {}) as Record<string, unknown>)
        if (set) return set(input)
        return {
          ok: true,
          key: 'github_token',
          protection: 'os-keyring',
          length: FAKE_TOKEN.length,
          verified: true,
          readBackLength: FAKE_TOKEN.length
        }
      })
      f.plugin.__setHandler(REQUESTS.clearGithubToken, (input) => {
        // 无入参面：收到任何东西都是前端自己多塞了字段（含值就是凭据纪律事故）。
        clearCalls += 1
        clearArgs.push(input)
        if (clear) return clear(input)
        return clearPayload()
      })
    })
  }

  const clearPayload = (overrides: Record<string, unknown> = {}) => ({
    ok: true,
    key: 'github_token',
    cleared: true,
    presentBefore: true,
    confirmedAbsent: true,
    hadSetAt: true,
    setAtCleared: true,
    protection: 'os-keyring',
    ...overrides
  })

  /** 弹层状态行只有「标签+值」两段，取值列。 */
  const rowValue = (testId: string): string =>
    (byTestId(testId).querySelector('.v')?.textContent ?? '').trim()

  const openTokenDialog = async (): Promise<void> => {
    click(byTestId('token-chip'))
    await waitUntil(() => queryByTestId('token-modal') !== null)
    // 开弹层会再发一次状态请求并在返回后整体重绘：等它落定再操作，别把草稿打在将被换掉的节点上。
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  /**
   * 泄漏面扫描：可见文本 + 任何元素的任何属性 +（可选）序列化 HTML。
   * 输入框自身也在扫描范围内——草稿只许待在 value 属性/序列化结果之外的地方：
   * 真机 innerHTML 会把脏值写回去，所以「输入中」只关属性与文本，提交后再全量扫。
   */
  function leaks(needle: string, options: { includeHtml?: boolean } = {}): boolean {
    const { includeHtml = true } = options
    if ((document.body.textContent ?? '').includes(needle)) return true
    for (const node of Array.from(document.body.querySelectorAll('*'))) {
      if ((node.textContent ?? '').includes(needle)) return true
      for (const attr of Array.from(node.attributes)) {
        if (attr.value.includes(needle)) return true
      }
    }
    return includeHtml && document.body.innerHTML.includes(needle)
  }

  const storageKeys = (store: Storage): string[] =>
    Array.from({ length: store.length }, (_, i) => store.key(i) ?? '')

  it('挂载即读状态面：工具栏 pill 显示「已配置」，title 带长度与 protection 而不含内容', async () => {
    mountWithToken()
    await waitUntil(() => byTestId('token-chip').textContent === 'token 已配置')
    expect(statusCalls).toBe(1)
    const title = byTestId('token-chip').getAttribute('title') ?? ''
    expect(title).toContain(`长度 ${RECEIPT_LENGTH}`)
    expect(title).toContain('os-keyring')
    expect(title).toContain('2026-12-09')
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  it('configured=null（宿主读失败）渲染成「宿主读失败」，绝不塌成「未配置」', async () => {
    mountWithToken(() =>
      statusPayload({ configured: null, state: undefined, length: null, setAt: null })
    )
    await waitUntil(() => byTestId('token-chip').textContent === 'token 宿主读失败')
    expect(byTestId('token-chip').textContent).not.toContain('未配置')
    await openTokenDialog()
    expect(rowValue('token-status-state')).toBe('宿主读失败')
    expect(rowValue('token-status-length')).toBe('—')
    expect(rowValue('token-status-setat')).toBe('—')
  })

  it('state=absent 才叫未配置；state=unreadable 是第三态而不是未配置', async () => {
    mountWithToken(() =>
      statusPayload({ configured: false, state: 'absent', length: null, setAt: null })
    )
    await waitUntil(() => byTestId('token-chip').textContent === 'token 未配置')
    await openTokenDialog()
    expect(rowValue('token-status-state')).toBe('未配置')
    disposeBoard?.()
    disposeBoard = null

    mountWithToken(() => statusPayload({ configured: false, state: 'unreadable' }))
    await waitUntil(() => byTestId('token-chip').textContent === 'token 宿主读失败')
  })

  it('状态请求整个失败：pill 走宿主读失败 + 行内说明，看板照常渲染不崩', async () => {
    mountWithToken(() => {
      throw new Error('worker 未就绪')
    })
    await waitUntil(() => byTestId('token-chip').textContent === 'token 宿主读失败')
    await openTokenDialog()
    expect(byTestId('token-status-note').textContent).toContain('worker 未就绪')
    expect(rowValue('token-status-state')).toBe('宿主读失败')
    // 读不到状态不等于不能提交：闸只在显式 unavailable 时落下（由 worker 响亮拒绝）
    expect(byTestId('token-submit').hasAttribute('disabled')).toBe(false)
    expect(queryByTestId('token-unavailable')).toBe(null)
    expect(byTestId('board')).toBeTruthy()
  })

  it('输入框是密码态且无占位回显；草稿只活在 input.value，重绘也不外溢到文本/属性', async () => {
    mountWithToken()
    await openTokenDialog()
    const input = byTestId('token-input') as HTMLInputElement
    expect(input.getAttribute('type')).toBe('password')
    expect(input.getAttribute('placeholder')).toBe(null)
    expect(input.getAttribute('title')).toBe(null)
    expect(input.getAttribute('aria-label') ?? '').not.toContain(FAKE_TOKEN)
    expect(input.getAttribute('autocomplete')).toBe('new-password')

    typeText(input, FAKE_TOKEN)
    expect(input.value.length).toBe(FAKE_TOKEN.length)
    // 草稿只许待在 value 里：任何属性（含输入框自己的 title/aria-label/value）都不许带上它。
    expect(input.getAttribute('value')).toBe(null)
    expect(leaks(FAKE_TOKEN, { includeHtml: false })).toBe(false)

    // 快照推送走全量重绘：草稿原样回到输入框，但仍然只在输入框里（不进 title/aria/文本）
    fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
    await waitUntil(
      () => (byTestId('token-input') as HTMLInputElement).value.length === FAKE_TOKEN.length
    )
    expect(leaks(FAKE_TOKEN, { includeHtml: false })).toBe(false)
  })

  it('提交体只含 token 一个字段；发完即清 DOM 与 state，回执只画无内容字段', async () => {
    mountWithToken()
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    typeText(byTestId('token-input') as HTMLInputElement, FAKE_TOKEN)
    click(byTestId('token-submit'))
    await waitUntil(() => setCalls.length === 1)

    expect(setCalls).toHaveLength(1)
    expect(Object.keys(setCalls[0])).toEqual(['token'])
    const sent = setCalls[0].token
    expect(typeof sent).toBe('string')
    expect((sent as string).length).toBe(FAKE_TOKEN.length)

    const after = byTestId('token-input') as HTMLInputElement
    expect(after.value).toBe('')
    await waitUntil(() => queryByTestId('token-result') !== null)
    // 重绘（提交态复位 + 状态刷新）也不该把已清空的草稿复活
    fake.plugin.__emit(EVENTS.state, snapshot(STANDARD))
    await waitUntil(() => queryByTestId('token-result') !== null)
    expect((byTestId('token-input') as HTMLInputElement).value).toBe('')
    const receipt = byTestId('token-result').textContent ?? ''
    expect(receipt).toContain('已写入')
    expect(receipt).toContain(`长度 ${FAKE_TOKEN.length}`)
    expect(receipt).toContain('os-keyring')
    expect(receipt).toContain('回读长度一致')
    expect(byTestId('token-result-key').textContent).toContain('github_token')
    // 写成功后必须再读一次状态面，看板说的「已配置」来自宿主读数而不是本地提交结果
    expect(statusCalls).toBeGreaterThan(1)
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  it('worker 按闭集原因拒绝：原文进行内提示，输入框仍为空，页面不含内容', async () => {
    mountWithToken(null, () => {
      throw new Error(
        'fleet.setGithubToken: token 形状不合格（not-a-pat-shape）——需要 GitHub PAT。输入内容不回显。'
      )
    })
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    typeText(byTestId('token-input') as HTMLInputElement, FAKE_TOKEN)
    click(byTestId('token-submit'))
    await waitUntil(() => queryByTestId('token-error') !== null)
    expect(byTestId('token-error').getAttribute('role')).toBe('alert')
    expect(byTestId('token-error').textContent).toContain('not-a-pat-shape')
    expect(queryByTestId('token-result')).toBe(null)
    expect((byTestId('token-input') as HTMLInputElement).value).toBe('')
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  it('前端只做最小拦截：空值与纯空白都不发请求，形状判定留给 worker', async () => {
    mountWithToken()
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    click(byTestId('token-submit'))
    await waitUntil(() => queryByTestId('token-error') !== null)
    expect(byTestId('token-error').textContent).toContain('先粘贴 GitHub token')
    expect(setCalls).toHaveLength(0)

    typeText(byTestId('token-input') as HTMLInputElement, '   ')
    click(byTestId('token-submit'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(setCalls).toHaveLength(0)
    // 形状不合（超长/含空白）前端不拦、也不复述一套校验语义：照样发给 worker 判
    typeText(byTestId('token-input') as HTMLInputElement, 'password123')
    click(byTestId('token-submit'))
    await waitUntil(() => setCalls.length === 1)
    expect((setCalls[0].token as string).length).toBe('password123'.length)
  })

  it('protection=unavailable：降级警示 + 提交禁用，硬点也不发请求', async () => {
    mountWithToken(() =>
      statusPayload({
        configured: false,
        state: 'absent',
        length: null,
        setAt: null,
        protection: 'unavailable'
      })
    )
    await waitUntil(() => byTestId('token-chip').textContent === 'token 未配置')
    expect(byTestId('token-chip').getAttribute('title') ?? '').toContain('加密存储不可用')
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'unavailable')
    const warning = byTestId('token-unavailable')
    expect(warning.getAttribute('role')).toBe('alert')
    expect(warning.textContent).toContain('本机宿主加密存储不可用，写入会被宿主拒绝')
    expect(byTestId('token-submit').hasAttribute('disabled')).toBe(true)
    expect(byTestId('token-submit').getAttribute('title') ?? '').toContain('会被拒绝')

    const input = byTestId('token-input') as HTMLInputElement
    typeText(input, FAKE_TOKEN)
    click(byTestId('token-submit'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(setCalls).toHaveLength(0)
    expect(queryByTestId('token-error')).toBe(null)

    // 回车是第二个提交入口：函数内的闸必须自己挡住，不能只靠按钮 disabled（漏一次就写进宿主）
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(setCalls).toHaveLength(0)
    expect((byTestId('token-input') as HTMLInputElement).value).toBe('')
    expect(byTestId('token-error').textContent).toContain('写入会被宿主拒绝')
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  // ── 清除面（fleet.clearGithubToken）：同一个 false 的三种成因不许共用一个口径 ────────
  it('清除入口常驻弹层：无入参调用，回执只画无内容字段并重读状态面', async () => {
    mountWithToken()
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    const statusReadsBefore = statusCalls
    click(byTestId('token-clear'))
    await waitUntil(() => queryByTestId('token-clear-result') !== null)

    expect(clearCalls).toBe(1)
    // 无入参面：请求体里多出任何东西，都是前端自己往凭据通道塞字段。
    expect(clearArgs).toEqual([undefined])
    const receipt = byTestId('token-clear-result')
    expect(receipt.getAttribute('role')).toBe('status')
    expect(receipt.textContent).toContain('已清除')
    expect(receipt.textContent).toContain('宿主删掉了这条键')
    expect(receipt.textContent).toContain('os-keyring')
    expect(byTestId('token-clear-result-key').textContent).toContain('github_token')
    // 「清空了」只能来自状态面重读，不是本地假设；旧的写入回执同时作废
    expect(statusCalls).toBeGreaterThan(statusReadsBefore)
    expect(queryByTestId('token-result')).toBe(null)
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  it('cleared:false 且键本来不存在 = 幂等成功，不报成失败', async () => {
    mountWithToken(
      () => statusPayload({ configured: false, state: 'absent', length: null, setAt: null }),
      null,
      () =>
        clearPayload({
          cleared: false,
          presentBefore: false,
          confirmedAbsent: true,
          hadSetAt: false
        })
    )
    await openTokenDialog()
    click(byTestId('token-clear'))
    await waitUntil(() => queryByTestId('token-clear-result') !== null)

    const receipt = byTestId('token-clear-result')
    expect(receipt.getAttribute('role')).toBe('status')
    expect(receipt.textContent).toContain('无需清除')
    expect(receipt.textContent).toContain('幂等成功')
    expect(receipt.textContent).not.toContain('失败')
    // 幂等不是异常：既不开清除的 alert 槽，也不许污染注入那一路的错误位
    expect(queryByTestId('token-clear-error')).toBe(null)
    expect(queryByTestId('token-error')).toBe(null)
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  it('键本来在、回读没确认没了 = 未确认清除，绝不借用 cleared:false 说成已清除', async () => {
    mountWithToken(null, null, () =>
      clearPayload({ cleared: false, presentBefore: true, confirmedAbsent: false })
    )
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    click(byTestId('token-clear'))
    await waitUntil(() => queryByTestId('token-clear-result') !== null)

    const receipt = byTestId('token-clear-result')
    expect(receipt.getAttribute('role')).toBe('alert')
    expect(receipt.textContent).toContain('未确认清除')
    expect(receipt.textContent).not.toContain('已清除')
    expect(clearCalls).toBe(1)
  })

  it('清除抛错：worker 原文进行内提示，页面不含刚注入过的那个值', async () => {
    mountWithToken(null, null, () => {
      throw new Error(
        'fleet.clearGithubToken: 宿主 secrets.delete 失败（protection=os-keyring）: keychain denied [redacted]'
      )
    })
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    // 先注入再清除：值确实进过这块面板，清除的文案若回显就当场露馅
    typeText(byTestId('token-input') as HTMLInputElement, FAKE_TOKEN)
    click(byTestId('token-submit'))
    await waitUntil(() => setCalls.length === 1)
    click(byTestId('token-clear'))
    await waitUntil(() => queryByTestId('token-clear-error') !== null)

    const alertEl = byTestId('token-clear-error')
    expect(alertEl.getAttribute('role')).toBe('alert')
    expect(alertEl.textContent).toContain('secrets.delete 失败')
    expect(alertEl.textContent).toContain('[redacted]')
    expect(queryByTestId('token-clear-result')).toBe(null)
    expect((byTestId('token-input') as HTMLInputElement).value).toBe('')
    expect(leaks(FAKE_TOKEN)).toBe(false)
  })

  it('清除在途：注入与清除双向闸住，重复点击不多发请求', async () => {
    const deferred: { resolve?: (value: unknown) => void } = {}
    const pending = new Promise((resolve) => {
      deferred.resolve = resolve
    })
    mountWithToken(null, null, () => pending)
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')

    click(byTestId('token-clear'))
    expect(byTestId('token-clear').hasAttribute('disabled')).toBe(true)
    expect(byTestId('token-clear').textContent).toBe('清除中…')
    expect(byTestId('token-submit').hasAttribute('disabled')).toBe(true)
    click(byTestId('token-clear'))
    expect(clearCalls).toBe(1)

    deferred.resolve?.(clearPayload())
    await waitUntil(() => queryByTestId('token-clear-result') !== null)
    expect(byTestId('token-clear').hasAttribute('disabled')).toBe(false)
    expect(byTestId('token-submit').hasAttribute('disabled')).toBe(false)
    expect(clearCalls).toBe(1)
  })

  it('关弹层丢弃清除回执：重开不把上一条「已清除」当现状展示', async () => {
    mountWithToken()
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    click(byTestId('token-clear'))
    await waitUntil(() => queryByTestId('token-clear-result') !== null)

    click(byTestId('token-close'))
    expect(queryByTestId('token-modal')).toBe(null)
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    expect(queryByTestId('token-clear-result')).toBe(null)
    expect(clearCalls).toBe(1)
  })

  it('凭据卫生：提交全程不落 storage、不进 console', async () => {
    const localBefore = storageKeys(localStorage)
    const sessionBefore = storageKeys(sessionStorage)
    const logged: string[] = []
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => String(a)).join(' '))
      })
    }
    mountWithToken()
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    typeText(byTestId('token-input') as HTMLInputElement, FAKE_TOKEN)
    click(byTestId('token-submit'))
    await waitUntil(() => setCalls.length === 1)
    await waitUntil(() => queryByTestId('token-result') !== null)

    expect(logged.some((line) => line.includes(FAKE_TOKEN))).toBe(false)
    expect(storageKeys(localStorage)).toEqual(localBefore)
    expect(storageKeys(sessionStorage)).toEqual(sessionBefore)
    for (const key of storageKeys(localStorage)) {
      expect(localStorage.getItem(key) ?? '').not.toContain(FAKE_TOKEN)
    }
    for (const key of storageKeys(sessionStorage)) {
      expect(sessionStorage.getItem(key) ?? '').not.toContain(FAKE_TOKEN)
    }
    vi.restoreAllMocks()
  })

  it('卸载丢弃未提交草稿：弹层与草稿都不会带到下一块板上', async () => {
    mountWithToken()
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    typeText(byTestId('token-input') as HTMLInputElement, FAKE_TOKEN)
    disposeBoard?.()
    disposeBoard = null
    document.body.innerHTML = ''

    mountWithToken()
    await waitUntil(() => byTestId('token-chip').textContent === 'token 已配置')
    expect(queryByTestId('token-modal')).toBe(null)
    await openTokenDialog()
    await waitUntil(() => rowValue('token-status-protection') === 'os-keyring')
    expect((byTestId('token-input') as HTMLInputElement).value).toBe('')
  })
})

// ── F-702 / F-703：项目树视图 + 项目筛选器（板面冒烟，只验「节点出得来、计数不被筛掉」）──

describe('F-702/F-703 项目树板面', () => {
  const treeProjects = [
    { id: 'p-orca', name: 'orca', active: 2, limit: 3 },
    { id: 'p-web', name: 'web 控制台', active: 1, limit: 2 }
  ]

  /** 一份把边界都塞进去的快照：父子、孤儿、成环、跨项目、未知项目、未归项目。 */
  const treeTasks = () => [
    task({ id: 'T-1', title: '父任务', status: 'running', lane: 'running', parentTaskId: null }),
    task({
      id: 'T-2',
      title: '子任务',
      status: 'wait_review',
      lane: 'review',
      parentTaskId: 'T-1',
      dependsOn: ['T-1']
    }),
    task({
      id: 'T-3',
      title: '孤儿任务',
      status: 'queued',
      lane: 'queued',
      parentTaskId: 'T-gone'
    }),
    task({
      id: 'C-1',
      title: '环甲',
      status: 'pending_approval',
      lane: 'needs_you',
      parentTaskId: 'C-2'
    }),
    task({
      id: 'C-2',
      title: '环乙',
      status: 'pending_approval',
      lane: 'needs_you',
      parentTaskId: 'C-1'
    }),
    task({
      id: 'W-1',
      title: 'web 任务',
      projectId: 'p-web',
      status: 'done',
      lane: 'done',
      parentTaskId: null
    }),
    task({
      id: 'G-1',
      title: '幽灵项目',
      projectId: 'p-ghost',
      status: 'queued',
      lane: 'queued',
      parentTaskId: null
    }),
    task({
      id: 'N-1',
      title: '未归项目任务',
      projectId: '',
      status: 'paused',
      lane: 'needs_you',
      parentTaskId: null
    })
  ]

  function fireOnCanvas(type: string, init: Record<string, unknown> = {}): void {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, init)
    byTestId('tree-canvas').dispatchEvent(event)
  }

  async function mountTreeWith(tasks = treeTasks(), projects = treeProjects): Promise<void> {
    setup(() => snapshot(tasks, projects))
    await waitUntil(() => queryByTestId('view-tree') !== null, '视图切换钮没出来')
    click(byTestId('view-tree'))
    await waitUntil(() => queryByTestId('tree-canvas') !== null, '树画布没出来')
  }

  it('默认仍是泳道视图，工具栏给「泳道 / 项目树」两个切换钮（树不替换泳道）', async () => {
    setup(() => snapshot(treeTasks(), treeProjects))
    await waitUntil(() => queryByTestId('lane-body-queued') !== null)
    expect(byTestId('board')).toBeTruthy()
    expect(queryByTestId('tree')).toBe(null)
    expect(queryByTestId('tree-canvas')).toBe(null)
    expect(byTestId('view-lanes').getAttribute('aria-pressed')).toBe('true')
    expect(byTestId('view-tree').getAttribute('aria-pressed')).toBe('false')
    expect(byTestId('project-filter')).toBeTruthy()
  })

  it('切到项目树：树区只剩一张画布，摘要与断边台账仍是原来的 DOM 口径', async () => {
    await mountTreeWith()
    // DOM 渲染器用 div 而非 canvas（F-715 DOM+SVG 方案）
    expect(byTestId('tree-canvas').tagName.toLowerCase()).toBe('div')
    // 八条卡全在画布上，DOM 里一条行都不该再有（旧版每行一个 div，160 条时把板面撑爆）。
    expect(queryByTestId('tree-row-T-1')).toBe(null)
    expect(byTestId('tree-summary').textContent).toContain('命中 8 / 共 8 条')
    expect(byTestId('tree-summary').textContent).toContain('依赖边 1 条')
    expect(byTestId('tree-summary').textContent).toContain('滚轮缩放')
    expect(byTestId('tree-anomalies').textContent).toContain('血缘断边')
    expect(byTestId('tree-anomalies').textContent).toContain('成环')
  })

  it('点任务 pill 开的是同一份抽屉（onNodeClick → openDrawer，不是另一种详情面）', async () => {
    await mountTreeWith()
    const pill = document.querySelector('[data-task-id="T-1"]')
    expect(pill).not.toBe(null)
    click(pill as HTMLElement)
    await waitUntil(() => queryByTestId('drawer') !== null, '抽屉没开')
    expect(byTestId('drawer').textContent).toContain('父任务')
  })

  it('点项目卡折叠整段：摘要计数一字不变（折叠是呈现，不是筛选）', async () => {
    await mountTreeWith()
    const before = byTestId('tree-summary').textContent
    click(document.querySelector('[data-project-id="p-orca"]') as HTMLElement)
    await waitUntil(() => byTestId('tree-summary').textContent === before)
    expect(byTestId('tree-summary').textContent).toContain('命中 8 / 共 8 条')
    // 同一份折叠状态在快照推送后仍生效（折叠活在 board 的共享闭包里，不是 DOM 残留）。
    fake.plugin.__emit(EVENTS.state, snapshot(treeTasks(), treeProjects))
    expect(byTestId('tree-summary').textContent).toContain('命中 8 / 共 8 条')
  })

  it('Q4：done 默认不上图，开关打开才出现；tree-summary 计数一字不变', async () => {
    const tasks = [
      task({ id: 'T-1', title: '在飞', status: 'running', lane: 'running', parentTaskId: null }),
      task({ id: 'T-9', title: '已完成', status: 'done', lane: 'done', parentTaskId: null })
    ]
    setup(() => snapshot(tasks, treeProjects))
    await waitUntil(() => queryByTestId('view-tree') !== null, '视图切换钮没出来')
    click(byTestId('view-tree'))
    await waitUntil(() => queryByTestId('tree-canvas') !== null, '树画布没出来')
    expect(document.querySelector('[data-task-id="T-1"]')).not.toBe(null)
    expect(document.querySelector('[data-task-id="T-9"]')).toBe(null)
    // F-720：图例只列图上真画出来的档，默认没有「已完成」。
    expect(document.querySelectorAll('.tree-legend .leg')).toHaveLength(5)
    expect(document.querySelector('.tree-legend')!.textContent).not.toContain('已完成')
    const before = byTestId('tree-summary').textContent
    click(byTestId('tree-show-done'))
    await waitUntil(
      () => document.querySelector('[data-task-id="T-9"]') !== null,
      '开关没放出 done'
    )
    expect(byTestId('tree-summary').textContent).toBe(before)
    expect(document.querySelectorAll('.tree-legend .leg')).toHaveLength(6)
    expect(document.querySelector('.tree-legend')!.textContent).toContain('已完成')
  })

  it('F-720：pill 的状态色与图例同源于 STATUS_COLORS', async () => {
    setup(() => snapshot(treeTasks(), treeProjects))
    await waitUntil(() => queryByTestId('view-tree') !== null, '视图切换钮没出来')
    click(byTestId('view-tree'))
    await waitUntil(() => queryByTestId('tree-canvas') !== null, '树画布没出来')
    // 注入的样式表里 .p-running 的色值、图例「执行中」那颗点，都必须来自同一份常量。
    const css = document.getElementById('fleet-tree-dom-styles')!.textContent ?? ''
    const legendDot = document.querySelector('.tree-legend .leg .dot') as HTMLElement
    expect(legendDot.getAttribute('style')).toContain(STATUS_COLORS.running)
    expect(css).toContain(`.taskpill.p-running::before { background: ${STATUS_COLORS.running}; }`)
  })

  it('F-722：树配色走宿主 token，裸色只剩语义状态色', async () => {
    await mountTreeWith()
    const css = document.getElementById('fleet-tree-dom-styles')!.textContent ?? ''
    // token 层本身必须从 --orca-* 取色，深色值只当回退——否则切主题树还是一片黑。
    const tokens = [...css.matchAll(/(--tree-[a-z-]+):([^;]+);/g)]
    expect(tokens.length).toBeGreaterThanOrEqual(9)
    tokens.forEach(([, name, value]) => {
      expect(value, name).toContain('var(--orca-')
    })
    // 把 var(--orca-x, <回退>) 整段折成 TOKEN，剩下的裸色就是真写死的。
    const bare = css.replace(/var\(--orca-[a-z-]+,\s*(?:#[0-9a-f]{3,8}|rgb\([^)]*\))\)/g, 'TOKEN')
    expect(bare).not.toMatch(/rgb\(255 255 255/)
    const raw = [...bare.matchAll(/#[0-9a-f]{3,8}\b/g)].map((m) => m[0])
    const semantic = new Set(Object.values(STATUS_COLORS))
    raw.forEach((color) => {
      expect(semantic.has(color) || semantic.has(color.slice(0, 7)), color).toBe(true)
    })
  })

  it('F-719：hover / focus 某节点，只亮 root → … → 该节点，其余变暗', async () => {
    await mountTreeWith()
    const pill = document.querySelector('[data-task-id="T-2"]') as HTMLElement
    const parent = document.querySelector('[data-task-id="T-1"]') as HTMLElement
    const project = document.querySelector('[data-project-id="p-orca"]') as HTMLElement
    const other = document.querySelector('[data-project-id="p-web"]') as HTMLElement
    expect(pill).not.toBe(null)

    const dimmed = () => document.querySelectorAll('.tree-nodes .dim').length

    pill.dispatchEvent(new Event('mouseenter'))
    // 链是 root → p-orca → T-1 → T-2：自己和祖先都亮，链外的暗。
    expect(pill.classList.contains('dim')).toBe(false)
    expect(parent.classList.contains('dim')).toBe(false)
    expect(project.classList.contains('dim')).toBe(false)
    expect(other.classList.contains('dim')).toBe(true)
    expect(dimmed()).toBeGreaterThan(0)

    pill.dispatchEvent(new Event('mouseleave'))
    expect(dimmed()).toBe(0)

    // 键盘 focus 与指针等价
    pill.dispatchEvent(new Event('focusin'))
    expect(pill.classList.contains('dim')).toBe(false)
    expect(parent.classList.contains('dim')).toBe(false)
    expect(other.classList.contains('dim')).toBe(true)

    pill.dispatchEvent(new Event('focusout'))
    expect(dimmed()).toBe(0)
  })

  it('快照推送走重绘不重建：舞台元素留在原地，缩放后的视图不弹回原点', async () => {
    await mountTreeWith()
    const stage = byTestId('tree-canvas')
    fake.plugin.__emit(EVENTS.state, snapshot(treeTasks(), treeProjects))
    await waitUntil(() => byTestId('tree-canvas') === stage)
    expect(byTestId('tree-canvas')).toBe(stage)
    // 缩放后推快照，world 的 transform 仍是缩放后的值（视图状态存在闭包里，不随重绘重置）。
    fireOnCanvas('wheel', { clientX: 600, clientY: 350, deltaY: -300 })
    const world = stage.querySelector('.tree-world') as HTMLElement
    const zoomed = world.style.transform
    expect(zoomed).not.toBe('')
    fake.plugin.__emit(EVENTS.state, snapshot(treeTasks(), treeProjects))
    await waitUntil(() => byTestId('tree-canvas') === stage)
    expect((stage.querySelector('.tree-world') as HTMLElement).style.transform).toBe(zoomed)
  })

  it('counts 全量口径：筛到某个项目后画布只画它，工具栏 lane 计数一个没少', async () => {
    await mountTreeWith()
    click(byTestId('project-chip-p-web'))
    await waitUntil(
      () => byTestId('tree-summary').textContent?.includes('命中 1 / 共 8 条') ?? false,
      '项目筛选没生效'
    )
    expect(byTestId('project-chip-p-web').getAttribute('aria-pressed')).toBe('true')
    expect(byTestId('lane-chip-queued').textContent).toContain('2')
    expect(byTestId('project-chip-p-orca').textContent).toContain('5')
    expect(queryByTestId('tree-canvas')).not.toBe(null)
    click(byTestId('project-chip-p-web'))
    await waitUntil(
      () => byTestId('tree-summary').textContent?.includes('命中 8 / 共 8 条') ?? false
    )
  })

  it('项目筛选同样收口泳道视图：只留该项目的卡，lane 计数仍是全量', async () => {
    setup(() => snapshot(treeTasks(), treeProjects))
    await waitUntil(() => queryByTestId('view-tree') !== null)
    click(byTestId('project-chip-p-web'))
    await waitUntil(() => queryByTestId('lane-body-done') !== null)
    expect(queryByTestId('card-W-1')).toBeTruthy()
    expect(queryByTestId('card-T-1')).toBe(null)
    expect(byTestId('lane-count-done').textContent).toBe('1')
    expect(byTestId('lane-chip-done').textContent).toContain('1')
  })

  it('视图切换共享同一份 filter：泳道里选的 lane 切到树仍然生效', async () => {
    setup(() => snapshot(treeTasks(), treeProjects))
    await waitUntil(() => queryByTestId('lane-chip-review') !== null)
    click(byTestId('lane-chip-review'))
    await waitUntil(() => queryByTestId('card-T-2') !== null)
    expect(queryByTestId('card-T-3')).toBe(null)
    click(byTestId('view-tree'))
    await waitUntil(() => queryByTestId('tree-canvas') !== null)
    expect(byTestId('tree-summary').textContent).toContain('命中 1 / 共 8 条')
  })

  it('全筛空时画布写「没有匹配的任务」，节点一条都不摆', async () => {
    await mountTreeWith()
    typeText(byTestId('search') as HTMLInputElement, '不存在的关键词')
    await waitUntil(
      () => byTestId('tree-summary').textContent?.includes('命中 0 / 共 8 条') ?? false
    )
    expect(byTestId('tree-empty').textContent).toContain('没有匹配的任务')
  })

  it('切回泳道视图：五条 lane 与逐 lane 计数回到原口径（树不改泳道）', async () => {
    await mountTreeWith()
    click(byTestId('view-lanes'))
    await waitUntil(() => queryByTestId('lane-body-queued') !== null)
    expect(queryByTestId('tree')).toBe(null)
    expect(queryByTestId('tree-canvas')).toBe(null)
    expect(BOARD_LANES.every((lane) => queryByTestId(`lane-body-${lane}`) !== null)).toBe(true)
    expect(byTestId('lane-count-running').textContent).toBe('1')
    expect(byTestId('lane-count-done').textContent).toBe('1')
    expect(byTestId('lane-count-needs_you').textContent).toBe('3')
  })
})
