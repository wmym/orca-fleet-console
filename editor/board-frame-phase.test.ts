// @vitest-environment happy-dom
/**
 * F-755 §1.1 / §1.2 —— 帧相位、错误文案对拍与失败退避的执法点，兼本单**唯一一份**挂载 / DOM 夹具
 * （§1.3 的滚动用例与两条板面级证据——同一帧推两次不重绘、滚动位置跨重绘——也落在这里；
 * board-rerender-guard.test.ts 只测纯函数，不带第二份夹具）。
 *
 * 两组证据：
 * 1. **纯函数层**：三态判据（loading / error / ready）、占位符闸门、`retryDelayMs` 序列与
 *    `createSnapshotRetry` 的定时器行为，全用假时钟钉死节奏；`errorText` 与侧栏
 *    `src/panel-mini.tsx:101-106` 逐字对拍（板面是复制品，改一个字就红），两条文案常量也在
 *    panel-mini 源码里比对，不许板面另造一套话。
 * 2. **板面层**：真挂载 `mountBoard` + fake frame，在 worker 冷启动窗口里断言
 *    「还没有任务」不再出现、计数不是 `0`；失败时错误条叠在顶部而**上一份快照还在屏上**；
 *    成功一帧才出现空态横幅；退避重拉走的是既有那条 `refresh()`（按请求次数计数，不是看内部字段），
 *    并且成功后不再有定时器（回归「不许做成 setInterval 常驻轮询」）。
 *
 * 夹具不抄第二份：本文件自带一个只注册 `fleet.snapshot` 的最小 mount，`board.test.tsx` 那份
 * setup() 没有 export，把它导出会吃掉那 11 行余量，而这里用不到它的 diff / why / command 默认桩。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EVENTS, REQUESTS } from '../shared/fleet-protocol.mjs'
import { makeFakeFrameOrca } from '../testing/orca-stub'
import { mountBoard } from './board'
import {
  buildFrameNotice,
  CONNECTING_LABEL,
  createFramePhase,
  createSnapshotRetry,
  errorText,
  FRAME_NOTICE_TEST_IDS,
  RETRY_DELAYS_MS,
  retryDelayMs,
  SNAPSHOT_FAILURE_PREFIX,
  COUNT_PLACEHOLDER,
  type FramePhaseState
} from './board-frame-phase'
import type { OrcaFrameApi } from 'orca/frame'
import {
  collectScrollPositions,
  createRerenderGuard,
  restoreScrollPositions,
  SCROLL_REGIONS
} from './board-rerender-guard'

describe('F-755 §1.1 帧相位判据', () => {
  it('挂载后还没成功过 = loading：给连接提示、不报数、不当空库', () => {
    const state = createFramePhase()
    expect(state.phase()).toBe('loading')
    expect(state.notice()).toEqual({ kind: 'connecting', text: '正在连接 fleet worker…' })
    expect(state.countText('0')).toBe(COUNT_PLACEHOLDER)
    expect(state.countText('0')).toBe('–')
    expect(state.isEmptyLibrary()).toBe(false)
  })

  it('最近一次失败且没快照 = error：文案与侧栏逐字同判据', () => {
    const state = createFramePhase()
    state.failed(Object.assign(new Error('worker 未就绪'), { code: 'timeout' }))
    expect(state.phase()).toBe('error')
    expect(state.notice()).toEqual({
      kind: 'failure',
      text: `${SNAPSHOT_FAILURE_PREFIX}timeout: worker 未就绪`
    })
    expect(state.countText('3')).toBe('–')
    expect(state.isEmptyLibrary()).toBe(false)
  })

  it('成功一帧 = ready：清错误条、清 loading、开始报真数（0 也是真数）', () => {
    const state = createFramePhase()
    state.failed(new Error('unavailable'))
    state.succeeded()
    expect(state.phase()).toBe('ready')
    expect(state.notice()).toBeNull()
    expect(state.countText('0')).toBe('0')
    expect(state.isEmptyLibrary()).toBe(true)
  })

  it('ready 之后再失败：相位仍是 ready（旧快照照常渲染），但错误条照挂', () => {
    const state = createFramePhase()
    state.succeeded()
    state.failed(new Error('桥断了'))
    expect(state.phase()).toBe('ready')
    expect(state.notice()).toEqual({ kind: 'failure', text: '快照拉取失败：桥断了' })
    expect(state.countText('7')).toBe('7')
    expect(state.isEmptyLibrary()).toBe(true)
  })

  it('errorText：有 code 走 `code: message`，无 code 走 message，非对象也不崩', () => {
    expect(errorText(Object.assign(new Error('宿主不给'), { code: 'capability_denied' }))).toBe(
      'capability_denied: 宿主不给'
    )
    // 只有 Error 才交出 message，空 code 不拼前缀（与侧栏同一处判据，不许在这儿"顺手修好"）
    expect(errorText(Object.assign(new Error('空 code 不算数'), { code: '' }))).toBe(
      '空 code 不算数'
    )
    expect(errorText(new Error('unavailable'))).toBe('unavailable')
    expect(errorText('字符串错误')).toBe('字符串错误')
    expect(errorText(null)).toBe('null')
    expect(errorText({ code: 'timeout' })).toBe('timeout: [object Object]')
  })

  it('errorText 与侧栏逐字同源（复制品不许自改判据），两条文案也在 panel-mini 里比对', () => {
    const mini = moduleSource('../src/panel-mini.tsx')
    const copied = moduleSource('board-frame-phase.ts')
    expect(stripSpace(declarationBody(copied, 'function errorText', ': string {'))).toBe(
      stripSpace(declarationBody(mini, 'function errorText', ': string {'))
    )
    expect(mini).toContain('`快照拉取失败：${errorText(error)}`')
    expect(mini).toContain('正在连接 fleet worker…')
  })

  it('提示条 DOM：loading / error 各一个 testid，ready 且无失败时交出空片段（板面无条件 append）', () => {
    const doc = document
    const loading = createFramePhase()
    expect(buildFrameNotice(loading, doc).childNodes).toHaveLength(1)
    expect(frameNode(loading)).toMatchObject({
      testId: FRAME_NOTICE_TEST_IDS.loading,
      text: CONNECTING_LABEL,
      className: 'frame-notice is-loading'
    })
    const failed = createFramePhase()
    failed.succeeded()
    failed.failed(new Error('桥断了'))
    // ready 档 + 失败：错误条而不是连接中（手里有旧快照，板面照常渲染）
    expect(buildFrameNotice(failed, doc).childNodes).toHaveLength(1)
    expect(frameNode(failed)).toMatchObject({
      testId: FRAME_NOTICE_TEST_IDS.error,
      text: '快照拉取失败：桥断了',
      className: 'frame-notice is-error'
    })
    const ready = createFramePhase()
    ready.succeeded()
    expect(buildFrameNotice(ready, doc).childNodes).toHaveLength(0)
  })
})

describe('F-755 §1.2 失败退避', () => {
  it('序列 2s → 5s → 10s 封顶，越界与脏值都落在末项', () => {
    expect(RETRY_DELAYS_MS).toEqual([2000, 5000, 10000])
    expect([1, 2, 3, 4, 9].map(retryDelayMs)).toEqual([2000, 5000, 10000, 10000, 10000])
    expect(retryDelayMs(0)).toBe(2000)
    expect(retryDelayMs(-5)).toBe(2000)
    expect(retryDelayMs(Number.NaN)).toBe(10000)
  })

  it('定时器：按序列重拉、成功即复位、dispose 清空，同一次失败不叠加两条定时器', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const retry = createSnapshotRetry(() => fired.push(1))
    expect(retry.pendingDelayMs()).toBeNull()

    retry.failed()
    expect(retry.pendingDelayMs()).toBe(2000)
    vi.advanceTimersByTime(1999)
    expect(fired).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(fired).toHaveLength(1)
    expect(retry.pendingDelayMs()).toBeNull()

    retry.failed()
    expect(retry.pendingDelayMs()).toBe(5000)
    vi.advanceTimersByTime(5000)
    retry.failed()
    expect(retry.pendingDelayMs()).toBe(10000)
    vi.advanceTimersByTime(10000)
    retry.failed()
    expect(retry.pendingDelayMs()).toBe(10000)
    expect(fired).toHaveLength(3)
    vi.advanceTimersByTime(10000)
    expect(fired).toHaveLength(4)

    // 成功复位：排着的定时器立刻作废，档位回到首档
    retry.succeeded()
    expect(retry.pendingDelayMs()).toBeNull()
    vi.advanceTimersByTime(60000)
    expect(fired).toHaveLength(4)
    retry.failed()
    expect(retry.pendingDelayMs()).toBe(2000)

    // 连续失败只保留最新那条（一次失败 = 一次重拉，绝不叠加）
    retry.failed()
    expect(retry.pendingDelayMs()).toBe(5000)
    vi.advanceTimersByTime(4999)
    expect(fired).toHaveLength(4)
    vi.advanceTimersByTime(1)
    expect(fired).toHaveLength(5)

    retry.failed()
    retry.dispose()
    expect(retry.pendingDelayMs()).toBeNull()
    vi.advanceTimersByTime(60000)
    expect(fired).toHaveLength(5)
    vi.useRealTimers()
  })
})

describe('F-755 §1.1 板面三态的 DOM 证据', () => {
  afterEach(cleanup)

  it('冷启动窗口：首帧前不出现「还没有任务」，计数是占位符，lane 骨架照常', async () => {
    let release: ((value: unknown) => void) | null = null
    mount(
      () =>
        new Promise((resolveFrame) => {
          release = resolveFrame
        })
    )
    // 挂载后同步那一绘（refresh 还没回来）就是真机冷启动窗口，不等任何 tick
    expect(query('empty')).toBeNull()
    expect(query(FRAME_NOTICE_TEST_IDS.loading)).not.toBeNull()
    expect(text(FRAME_NOTICE_TEST_IDS.loading)).toBe(CONNECTING_LABEL)
    expect(text('lane-count-running')).toBe(COUNT_PLACEHOLDER)
    expect(text('concurrency').includes('0')).toBe(false)
    expect(query('board')).not.toBeNull()

    release?.({ revision: 1, tasks: [], projects: [] })
    await settle()
    expect(query(FRAME_NOTICE_TEST_IDS.loading)).toBeNull()
    expect(query('empty')).not.toBeNull()
    expect(text('lane-count-running')).toBe('0')
  })

  it('失败一帧：错误条叠在顶部，上一份快照照常留在屏上（不许清空板面）', async () => {
    let calls = 0
    mount(() => {
      calls += 1
      if (calls === 1) return oneTaskSnapshot()
      throw new Error('worker 掉了')
    })
    await settle()
    expect(query('card-T-1')).not.toBeNull()
    expect(text('lane-count-running')).toBe('1')
    expect(query(FRAME_NOTICE_TEST_IDS.error)).toBeNull()

    // agent.status.changed → 既有 500ms 防抖重拉 → 这一次失败
    vi.useFakeTimers()
    emitAgentStatus()
    await vi.advanceTimersByTimeAsync(600)
    vi.useRealTimers()
    expect(calls).toBe(2)
    expect(text(FRAME_NOTICE_TEST_IDS.error)).toBe('快照拉取失败：worker 掉了')
    expect(query('card-T-1')).not.toBeNull()
    expect(text('lane-count-running')).toBe('1')
    expect(query('empty')).toBeNull()
  })

  it('成功一帧即清错误条：错误条 + 空态都不会与 ready 并存', async () => {
    vi.useFakeTimers()
    let mode = 'fail'
    mount(() => {
      if (mode === 'fail') throw new Error('还没起')
      return { revision: 2, tasks: [], projects: [] }
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(text(FRAME_NOTICE_TEST_IDS.error)).toBe('快照拉取失败：还没起')
    expect(query('empty')).toBeNull()
    mode = 'ok'
    await vi.advanceTimersByTimeAsync(2000)
    expect(query(FRAME_NOTICE_TEST_IDS.error)).toBeNull()
    expect(query(FRAME_NOTICE_TEST_IDS.loading)).toBeNull()
    expect(query('empty')).not.toBeNull()
  })

  it('退避重拉走的是既有那条 refresh：2s/5s/10s 各一次，成功后不再有定时器（不是常驻轮询）', async () => {
    vi.useFakeTimers()
    let calls = 0
    let mode = 'fail'
    mount(() => {
      calls += 1
      if (mode === 'fail') throw new Error('worker 未起')
      return oneTaskSnapshot()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    // 首档 2s
    await vi.advanceTimersByTimeAsync(1999)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toBe(2)
    // 第二档 5s
    await vi.advanceTimersByTimeAsync(4999)
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toBe(3)
    // 第三档 10s
    await vi.advanceTimersByTimeAsync(9999)
    expect(calls).toBe(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toBe(4)
    // 封顶：第四次失败仍旧等 10s，不翻倍
    await vi.advanceTimersByTimeAsync(9999)
    expect(calls).toBe(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toBe(5)

    mode = 'ok'
    await vi.advanceTimersByTimeAsync(10000)
    expect(calls).toBe(6)
    expect(query(FRAME_NOTICE_TEST_IDS.error)).toBeNull()
    expect(query('card-T-1')).not.toBeNull()
    await vi.advanceTimersByTimeAsync(300000)
    expect(calls).toBe(6)
    vi.useRealTimers()
  })
})

describe('F-755 §1.3 板面级证据：整帧跳过与滚动保留', () => {
  afterEach(cleanup)

  it('同一份快照推两次：第二次整帧跳过（钉 DOM 节点身份，不钉「看起来一样」）', async () => {
    mount(() => oneTaskSnapshot())
    await settle()
    const card = must('card-T-1')
    push(oneTaskSnapshot())
    await settle()
    expect(query('card-T-1')).toBe(card)
    // 内容变了就得重绘：K4（摘要恒为常量）注入后这条必红
    push({ revision: 9, tasks: [{ id: 'T-1', title: '换了标题' }], projects: [] })
    await settle()
    expect(query('card-T-1')).not.toBe(card)
  })

  it('泳道滚到 120：内容变了重绘之后仍是 120，而且是重建出来的新节点', async () => {
    mount(() => oneTaskSnapshot())
    await settle()
    const lane = must('lane-body-running')
    lane.scrollTop = 120
    push({
      revision: 2,
      tasks: [
        { id: 'T-1', title: '首帧三态', status: 'running' },
        { id: 'T-2', title: '多一条', status: 'running' }
      ],
      projects: [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }]
    })
    await settle()
    const after = must('lane-body-running')
    expect(after).not.toBe(lane)
    expect(after.scrollTop).toBe(120)
    expect(query('card-T-2')).not.toBeNull()
  })
})

describe('F-755 §1.3 滚动位置跨重绘（DOM 夹具随本单的挂载夹具放在一起）', () => {
  it('滚动键清单：稳定标识而不是下标，brief 点的区域一个都不缺', () => {
    expect(SCROLL_REGIONS.map((r) => `${r.selector}|${r.from}|${r.key}`)).toEqual([
      '.lane-body|lane|lane:',
      '[data-testid="board"]|testid|',
      '.detail-body|fixed|detail-body',
      '[data-testid="timeline"]|testid|',
      '[data-testid="why"]|testid|',
      '[data-testid="diff-patch"]|testid|',
      '.tree-canvas-wrap|fixed|tree-canvas-wrap'
    ])
  })

  it('采集与还原按同一套键走；零偏移不记、被筛掉那条不套、缺标识的节点整条跳过', () => {
    const root = buildRegions()
    region(root, '[data-lane="running"] .lane-body').scrollTop = 120
    region(root, '[data-testid="board"]').scrollLeft = 340
    region(root, '.detail-body').scrollTop = 77
    region(root, '[data-testid="timeline"]').scrollTop = 12
    region(root, '[data-testid="why"]').scrollTop = 30
    region(root, '[data-testid="diff-patch"]').scrollTop = 250
    region(root, '.tree-canvas-wrap').scrollLeft = 90
    const saved = createRerenderGuard().captureScroll(root)
    expect([...saved.keys()].sort().join(' ')).toBe(
      'board detail-body diff-patch lane:running timeline tree-canvas-wrap why'
    )
    expect(saved.get('lane:running')).toEqual({ top: 120, left: 0 })

    // 重绘 = 整棵 DOM 重建：新节点天生全是 0，还原按键回去（needs_you 没滚过，得留在 0）
    const rebuilt = buildRegions()
    restoreScrollPositions(rebuilt, saved)
    expect(region(rebuilt, '[data-lane="running"] .lane-body').scrollTop).toBe(120)
    expect(region(rebuilt, '[data-testid="board"]').scrollLeft).toBe(340)
    expect(region(rebuilt, '.detail-body').scrollTop).toBe(77)
    expect(region(rebuilt, '[data-testid="timeline"]').scrollTop).toBe(12)
    expect(region(rebuilt, '[data-testid="why"]').scrollTop).toBe(30)
    expect(region(rebuilt, '[data-testid="diff-patch"]').scrollTop).toBe(250)
    expect(region(rebuilt, '.tree-canvas-wrap').scrollLeft).toBe(90)
    expect(region(rebuilt, '[data-lane="needs_you"] .lane-body').scrollTop).toBe(0)

    // 那条泳道被筛掉了：旧值丢掉就行，绝不许套到活着的泳道上
    const filtered = buildRegions()
    region(filtered, '[data-lane="running"]').remove()
    restoreScrollPositions(filtered, saved)
    expect(region(filtered, '[data-lane="needs_you"] .lane-body').scrollTop).toBe(0)

    // 没有 data-lane 祖先的 .lane-body：宁可丢一次偏移，也不按下标猜
    const nameless = document.createElement('div')
    const orphan = document.createElement('div')
    orphan.className = 'lane-body'
    nameless.appendChild(orphan)
    expect(collectScrollPositions(nameless).size).toBe(0)
    restoreScrollPositions(nameless, saved)
    expect(orphan.scrollTop).toBe(0)
  })
})

// ── 夹具 ──

let container: HTMLElement | null = null
let disposeBoard: (() => void) | null = null
let fake: ReturnType<typeof makeFakeFrameOrca> | null = null

function oneTaskSnapshot(): Record<string, unknown> {
  return {
    revision: 1,
    tasks: [
      {
        id: 'T-1',
        title: '首帧三态',
        status: 'running',
        lane: 'running',
        projectId: 'p-orca',
        agentKind: 'qoder',
        branch: 'agent/T-1',
        updatedAt: '2026-12-16T10:00:00.000Z',
        elapsedMs: 60000
      }
    ],
    projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
  }
}

function mount(handler: (input: unknown) => unknown): void {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  fake.plugin.__setHandler(REQUESTS.snapshot, handler)
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
}

function cleanup(): void {
  disposeBoard?.()
  disposeBoard = null
  container = null
  fake = null
  document.body.innerHTML = ''
  vi.useRealTimers()
}

function emitAgentStatus(): void {
  fake?.__emitHost('agent.status.changed', { agentId: 'a-1' })
}

/** worker 全量推送（未经裁剪的帧走整体替换路径，与拉取同一套判据）。 */
function push(payload: Record<string, unknown>): void {
  fake?.plugin.__emit(EVENTS.state, payload)
}

function must(id: string): HTMLElement {
  const node = query(id)
  if (node === null) throw new Error(`板面上没有 ${id}`)
  return node
}

/** §1.3 的滚动区夹具：类名 / testid / `data-lane` 的挂法照 board.tsx 实际画出来的那套。 */
function buildRegions(): HTMLElement {
  const root = document.createElement('div')
  for (const id of ['running', 'needs_you']) {
    const lane = document.createElement('section')
    lane.className = 'lane'
    lane.setAttribute('data-lane', id)
    const body = document.createElement('div')
    body.className = 'lane-body'
    lane.appendChild(body)
    root.appendChild(lane)
  }
  for (const [testid, cls] of [
    ['board', 'board'],
    ['timeline', 'events'],
    ['why', 'events'],
    ['diff-patch', 'diff-patch']
  ] as const) {
    const node = document.createElement(testid === 'diff-patch' ? 'pre' : 'div')
    node.className = cls
    node.setAttribute('data-testid', testid)
    root.appendChild(node)
  }
  for (const cls of ['detail-body', 'tree-canvas-wrap']) {
    const node = document.createElement('div')
    node.className = cls
    root.appendChild(node)
  }
  return root
}

function region(root: Element, selector: string): HTMLElement {
  const node = root.querySelector(selector)
  if (!(node instanceof HTMLElement)) throw new Error(`夹具里没有 ${selector}`)
  return node
}

const query = (id: string): HTMLElement | null =>
  (container ?? document.createElement('div')).querySelector(`[data-testid="${id}"]`)
const text = (id: string): string => query(id)?.textContent ?? ''

/** 让挂载期发出的那几个请求链走完（不推进定时器，所以不会触发退避）。 */
async function settle(): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt += 1) await Promise.resolve()
}

function frameNode(state: FramePhaseState): { testId: string; text: string; className: string } {
  const host = document.createElement('div')
  host.appendChild(buildFrameNotice(state, document))
  const node = host.firstElementChild as HTMLElement | null
  return {
    testId: node?.getAttribute('data-testid') ?? '',
    text: node?.textContent ?? '',
    className: node?.className ?? ''
  }
}

function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function stripSpace(value: string): string {
  return value.replace(/\s+/g, '')
}

/** 声明体：`closer` 处那个 `{` 的内层全部文本（与 board-*.test 同一口径）。 */
function declarationBody(source: string, anchor: string, closer: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const open = source.indexOf(closer, at) + closer.length - 1
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  if (i >= source.length) throw new Error(`${anchor} 没配对到收尾的 }`)
  return source.slice(open + 1, i)
}
