/**
 * src/panel-mini.tsx 接线回归（F-504）：真数据、不是占位。
 *
 * 面板是 orca components 面板（`ui: "components"`），运行时由宿主绘制组件树，vitest 里 'orca' 走
 * testing/orca-stub.tsx 的内存实现（alias 见 vitest.config.ts）：
 * - `plugin.__setHandler(REQUESTS.snapshot, …)` 假 worker；
 * - `emit(EVENTS.state, snapshot)` 模拟 `orca.panels.post('fleet.state', …)`；
 * - `emit('agent.status.changed', …)` 模拟宿主域事件。
 * 渲染用 react-dom/server 的 renderToString（stub 的组件是真 React 函数组件，输出 HTML 字符串，
 * 断言只看文本/属性，不需要 DOM）。**不发真通知、不碰宿主**。
 *
 * 「有没有白重绘」没有 DOM 可看，于是把 'orca' 的 `set` 包一层记录下来（面板对 atom 的每次写入
 * 就是一次重绘请求：stub 的 set → notify subscribers → 宿主重画）。面板源码不为此多导出测试钩子。
 *
 * 面板状态活在模块级 atom 里（这就是 orca components 面板的官方写法：atom 由宿主在 bundle 作用域里
 * 持有），所以每条用例都用 `freshPanel()` 重新求值模块，避免上一条用例的 atom 值串味。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToString } from 'react-dom/server'
import { EVENTS, REQUESTS } from '../shared/fleet-protocol.mjs'

/** 面板只有三个 atom，用写入值的形状区分（快照带 tasks 数组，notice 是字符串/null，ready 是布尔）。 */
function atomKindOf(value: unknown): 'snapshot' | 'notice' | 'ready' {
  const tasks = (value as { tasks?: unknown } | null)?.tasks
  if (Array.isArray(tasks)) return 'snapshot'
  return typeof value === 'boolean' ? 'ready' : 'notice'
}
const mockAtomWrites: Array<'snapshot' | 'notice' | 'ready'> = []
vi.mock('orca', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../testing/orca-stub')>()
  return {
    ...actual,
    set: (target: Parameters<typeof actual.set>[0], value: unknown): void => {
      mockAtomWrites.push(atomKindOf(value))
      actual.set(target as never, value as never)
    }
  }
})

/** 快照 atom 被写过几次（内容未变而跳过时应当一次都不增加）。 */
function snapshotWrites(): number {
  return mockAtomWrites.filter((kind) => kind === 'snapshot').length
}

type PanelModule = {
  default: ComponentType
  setup: (ctx: unknown) => () => void
}
type StubModule = {
  __reset: () => void
  emit: (event: string, payload?: unknown) => void
  plugin: { __setHandler: (method: string, handler: (input: unknown) => unknown) => void }
}

/** 干净一次：模块重置 + 重新 import 面板与 stub（stub 也要重取，否则 handler 注册在旧实例上）。 */
async function freshPanel(): Promise<{
  FleetMini: PanelModule['default']
  setup: PanelModule['setup']
  stub: StubModule
}> {
  vi.resetModules()
  mockAtomWrites.length = 0
  const panel = (await import('./panel-mini')) as unknown as PanelModule
  const stub = (await import('../testing/orca-stub')) as unknown as StubModule
  // 内存桥的 handler 表是模块级的，被上一条用例没走 cleanup 就抛掉的订阅会串到下一条，
  // 清空后每条用例只听见自己的事件（快照 atom 的写入计数才有意义）。
  stub.__reset()
  return { FleetMini: panel.default, setup: panel.setup, stub }
}

const SNAPSHOT = {
  revision: 7,
  tasks: [
    {
      id: 'T-31',
      title: '待确认的新任务',
      status: 'pending_approval',
      lane: 'needs_you',
      projectId: 'p-orca',
      agentKind: 'qoder',
      base: 'main',
      branch: 'agent/T-31',
      worktreeName: 'agent-T-31',
      startedAt: null,
      updatedAt: '2026-12-08T09:00:00.000Z',
      elapsedMs: 0,
      timeoutSec: 1800,
      usage: { turns: null, tokens: null },
      needsYou: { kind: 'approve', question: null },
      review: null,
      paneKey: null,
      lastEvent: null,
      unseen: true
    },
    {
      id: 'T-30',
      title: '修 #20832 事件丢失',
      status: 'wait_review',
      lane: 'review',
      projectId: 'p-orca',
      agentKind: 'qoder',
      base: 'main',
      branch: 'agent/T-30',
      worktreeName: 'agent-T-30',
      startedAt: '2026-12-08T08:00:00.000Z',
      updatedAt: '2026-12-08T08:40:00.000Z',
      elapsedMs: 2400000,
      timeoutSec: 1800,
      usage: { turns: 20, tokens: 90000 },
      needsYou: null,
      review: { diffStat: '+12 −3', prUrl: null },
      paneKey: 'term-30',
      lastEvent: null,
      unseen: true
    },
    {
      id: 'T-32',
      title: '护栏黑名单',
      status: 'running',
      lane: 'running',
      projectId: 'p-orca',
      agentKind: 'qoder',
      base: 'main',
      branch: 'agent/T-32',
      worktreeName: 'agent-T-32',
      startedAt: '2026-12-08T08:30:00.000Z',
      updatedAt: '2026-12-08T08:41:00.000Z',
      elapsedMs: 600000,
      timeoutSec: 1800,
      usage: { turns: 4, tokens: 12000 },
      needsYou: null,
      review: null,
      paneKey: 'term-32',
      lastEvent: null,
      unseen: false
    },
    {
      id: 'T-28',
      title: '补 plugin 文档示例',
      status: 'done',
      lane: 'done',
      projectId: 'p-orca',
      agentKind: 'qoder',
      base: 'main',
      branch: 'agent/T-28',
      worktreeName: 'agent-T-28',
      startedAt: null,
      updatedAt: '2026-12-08T07:00:00.000Z',
      elapsedMs: 3900000,
      timeoutSec: null,
      usage: { turns: 9, tokens: 40000 },
      needsYou: null,
      review: null,
      paneKey: null,
      lastEvent: null,
      unseen: false
    },
    {
      id: 'T-33',
      title: '右栏 mini 面板',
      status: 'queued',
      lane: 'queued',
      projectId: 'p-orca',
      agentKind: 'claude',
      base: 'main',
      branch: 'agent/T-33',
      worktreeName: 'agent-T-33',
      startedAt: null,
      updatedAt: '2026-12-08T08:55:00.000Z',
      elapsedMs: null,
      timeoutSec: 1800,
      usage: { turns: null, tokens: null },
      needsYou: null,
      review: null,
      paneKey: null,
      lastEvent: null,
      unseen: false
    }
  ],
  projects: [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }],
  globalCap: 8
}

/**
 * 内容逐字相同、但对象身份全新的一帧（emit 每轮都重建整棵树，revision 还可以自增）：
 * 判据只看内容时这一帧不该写 atom。
 * @param {number} revision
 */
function sameContent(revision: number) {
  return {
    revision,
    tasks: SNAPSHOT.tasks.map((task) => ({ ...task })),
    projects: SNAPSHOT.projects.map((project) => ({ ...project })),
    globalCap: SNAPSHOT.globalCap
  }
}

/**
 * 内容变了的一帧：T-32 由 running 落成 done（计数 / 名额 / 行序全跟着变）。
 * @param {number} revision
 */
function changedContent(revision: number) {
  const frame = sameContent(revision)
  return {
    ...frame,
    tasks: frame.tasks.map((task) =>
      task.id === 'T-32' ? { ...task, status: 'done', lane: 'done' } : task
    )
  }
}

function makeContext() {
  return {
    subscriptions: [] as Array<{ dispose(): void } | (() => void)>,
    signal: new AbortController().signal,
    visible: {},
    panel: { id: 'fleet-mini' }
  }
}

/** 等 setup 里的首轮 plugin.request 微任务落地。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

/** react-dom/server 会在相邻文本节点间插 `<!-- -->` 分隔注释，断言前抹掉，文案按人看到的形状比。 */
function render(FleetMini: ComponentType): string {
  return renderToString(createElement(FleetMini)).replaceAll('<!-- -->', '')
}

/** 把元素树里所有 children 的文本拼起来（元素未渲染，props 就是面板写进去的原值）。 */
function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object' && 'props' in (node as Record<string, unknown>)) {
    const props = (node as { props?: { children?: unknown } }).props
    return textOf(props?.children)
  }
  return ''
}

/**
 * 取组件树里所有带 onPress 的可按压节点（Button / ListItem）。
 * 面板由宿主绘制，测试里点不到真按钮，于是直接按 onPress —— 等价于用户在右栏点了一下。
 */
function pressTargets(node: unknown, out: Array<{ text: string; onPress: () => unknown }> = []) {
  if (Array.isArray(node)) {
    node.forEach((child) => pressTargets(child, out))
    return out
  }
  if (!node || typeof node !== 'object') return out
  const props = (node as { props?: Record<string, unknown>; children?: unknown }).props
  if (!props) return out
  if (typeof props.onPress === 'function') {
    out.push({
      text: textOf(props.children).trim() || String(props.title ?? ''),
      onPress: props.onPress as () => unknown
    })
  }
  pressTargets(props.children, out)
  return out
}

const STANDARD_ACTIONS = [REQUESTS.snapshot, REQUESTS.action, REQUESTS.command]

/**
 * 直接调组件函数拿它返回的元素树（不是 createElement 的壳），
 * 这样才看得到面板写进 props 的 onPress；宿主绘制时走的就是同一棵 `atom` 快照树。
 */
function pressable(FleetMini: ComponentType): Array<{ text: string; onPress: () => unknown }> {
  return pressTargets((FleetMini as unknown as () => unknown)())
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
})

describe('panel-mini：真实快照渲染（F-504 不再是占位）', () => {
  it('setup 立即拉 fleet.snapshot，渲染出需要你/待审/运行中/排队计数', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    const handler = vi.fn(() => SNAPSHOT)
    stub.plugin.__setHandler(REQUESTS.snapshot, handler)
    const cleanup = setup(makeContext())
    await flush()

    expect(handler).toHaveBeenCalledTimes(1)
    const html = render(FleetMini)
    expect(html).toContain('需要你 1')
    expect(html).toContain('待审 1')
    expect(html).toContain('运行中 1')
    expect(html).toContain('排队 1')
    // 名额取「项目 limit 之和」与「globalCap」的较小者，快照里没有这句话，写死就露馅。
    expect(html).toContain('运行中 2 / 名额 3')
    // 需要处理 = pending_approval + wait_review（与作战地图同一口径）。
    expect(html).toContain('2 需要处理')
    // 占位版的痕迹必须彻底消失。
    expect(html).not.toContain('M0')
    expect(html).not.toContain('M1 接入摘要')
    cleanup()
  })

  it('任务行进列表：带 id + 标题 + 状态/时长/分支/未读，且紧急度靠前', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const cleanup = setup(makeContext())
    await flush()
    const html = render(FleetMini)
    expect(html).toContain('T-31 待确认的新任务')
    expect(html).toContain('待确认 · 0s · agent/T-31 · 未读')
    // needs_you → review → running → queued， urgent 的永远压在排队的前面。
    expect(html.indexOf('T-31')).toBeLessThan(html.indexOf('T-30'))
    expect(html.indexOf('T-30')).toBeLessThan(html.indexOf('T-32'))
    expect(html.indexOf('T-32')).toBeLessThan(html.indexOf('T-33'))
    cleanup()
  })

  it('worker 推 fleet.state 时整体替换计数（不等下一次请求）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const cleanup = setup(makeContext())
    await flush()
    expect(render(FleetMini)).toContain('需要你 1')

    stub.emit(EVENTS.state, {
      ...SNAPSHOT,
      revision: 8,
      tasks: SNAPSHOT.tasks.filter((task) => task.status !== 'pending_approval')
    })
    const html = render(FleetMini)
    expect(html).toContain('需要你 0')
    expect(html).toContain('待审 1')
    expect(html).not.toContain('T-31')
    cleanup()
  })

  it('裁过的推送帧（truncated）不写空快照，只安排一次重拉', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    let pulls = 0
    stub.plugin.__setHandler(REQUESTS.snapshot, () => {
      pulls += 1
      return SNAPSHOT
    })
    const cleanup = setup(makeContext())
    await flush()
    expect(pulls).toBe(1)
    expect(snapshotWrites()).toBe(1)

    // worker 为塞进 256KiB 把非活动任务裁光后推的这一帧：0 行 + truncated。
    stub.emit(EVENTS.state, {
      revision: 9,
      tasks: [],
      projects: SNAPSHOT.projects,
      truncated: true
    })
    expect(snapshotWrites()).toBe(1)
    expect(render(FleetMini)).toContain('需要你 1')

    // 防抖之后重拉一次，侧栏数据回来（拉取侧不过裁剪）。
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(pulls).toBe(2)
    expect(render(FleetMini)).toContain('需要你 1')

    // 显式 false 的空帧照旧写进去：真清空时侧栏必须跟着空。
    const writesBeforeClear = snapshotWrites()
    stub.emit(EVENTS.state, { ...SNAPSHOT, revision: 10, tasks: [], truncated: false })
    expect(snapshotWrites()).toBe(writesBeforeClear + 1)
    expect(render(FleetMini)).not.toContain('需要你 1')
    cleanup()
  })

  /**
   * G10 §10.7：裁过的帧是**局部**视图（非活动任务先被丢，极端时整列裁空），它一次都不算「连上了」。
   * 提前 writeReady(true) 会把「还没看到全量」画成「队列是空的」——用户读到的是「没有任务」。
   */
  it('首帧还没落地时只收到截断帧：既不报就绪，也不宣称空队列；随后全量快照才 ready', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    let deliver: ((value: unknown) => void) | null = null
    stub.plugin.__setHandler(
      REQUESTS.snapshot,
      () =>
        new Promise((resolve) => {
          deliver = resolve
        })
    )
    const cleanup = setup(makeContext())
    await flush()

    stub.emit(EVENTS.state, {
      revision: 9,
      tasks: [],
      projects: SNAPSHOT.projects,
      truncated: true
    })
    const waiting = render(FleetMini)
    expect(waiting).toContain('正在连接 fleet worker…')
    expect(waiting).toContain('等待首批任务…')
    expect(waiting).not.toContain('队列是空的')
    // 一次 ready 都不许写：就绪只能来自完整快照。
    expect(mockAtomWrites.filter((kind) => kind === 'ready')).toEqual([])

    // 全量快照回来才就绪，文案跟着换成真读数。
    deliver?.(SNAPSHOT)
    await flush()
    const readyHtml = render(FleetMini)
    expect(readyHtml).not.toContain('正在连接 fleet worker…')
    expect(readyHtml).toContain('需要你 1')
    // 空库文案只在真实的全量空快照上出现。
    stub.emit(EVENTS.state, { ...SNAPSHOT, revision: 11, tasks: [], truncated: false })
    expect(render(FleetMini)).toContain('队列是空的')
    cleanup()
  })

  it('agent.status.changed 防抖 500ms 后重拉一次（多条事件只问一次）', async () => {
    const { setup, stub } = await freshPanel()
    vi.useFakeTimers()
    const handler = vi.fn(() => SNAPSHOT)
    stub.plugin.__setHandler(REQUESTS.snapshot, handler)
    const cleanup = setup(makeContext())
    await vi.advanceTimersByTimeAsync(0)
    expect(handler).toHaveBeenCalledTimes(1)

    stub.emit('agent.status.changed', { paneKey: 'term-32', state: 'done' })
    stub.emit('agent.status.changed', { paneKey: 'term-30', state: 'blocked' })
    await vi.advanceTimersByTimeAsync(499)
    expect(handler).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2)
    expect(handler).toHaveBeenCalledTimes(2)
    cleanup()
  })

  it('首帧拉取失败：写宿主错误码 + 连接中提示，不抛', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => {
      throw Object.assign(new Error('worker 未就绪'), { code: 'unavailable' })
    })
    const cleanup = setup(makeContext())
    await flush()
    const html = render(FleetMini)
    expect(html).toContain('unavailable: worker 未就绪')
    expect(html).toContain('正在连接 fleet worker…')
    // 没数据就是零计数，不许拿假任务凑数。
    expect(html).toContain('需要你 0')
    expect(html).not.toContain('T-31')
    cleanup()
  })

  it('后续刷新失败：保留上一次快照，只追加错误行', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    vi.useFakeTimers()
    const handler = vi
      .fn()
      .mockReturnValueOnce(SNAPSHOT)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('worker 重启中'), { code: 'unavailable' })
      })
    stub.plugin.__setHandler(REQUESTS.snapshot, handler)
    const cleanup = setup(makeContext())
    await vi.advanceTimersByTimeAsync(0)
    expect(render(FleetMini)).toContain('需要你 1')

    stub.emit('agent.status.changed', { paneKey: 'term-32', state: 'done' })
    await vi.advanceTimersByTimeAsync(600)
    const html = render(FleetMini)
    expect(html).toContain('unavailable: worker 重启中')
    expect(html).toContain('需要你 1')
    expect(html).toContain('T-31 待确认的新任务')
    cleanup()
  })

  it('清理后不再接收推送（subscriptions 与返回函数两条路都 dispose）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const ctx = makeContext()
    const cleanup = setup(ctx)
    await flush()
    expect(render(FleetMini)).toContain('需要你 1')

    cleanup()
    expect(ctx.subscriptions.length).toBe(2)
    ctx.subscriptions.forEach((subscription) =>
      typeof subscription === 'function' ? subscription() : subscription.dispose()
    )
    stub.emit(EVENTS.state, { ...SNAPSHOT, tasks: [] })
    // 面板已退订：atom 不变，渲染仍是旧数据（没有「未 dispose 就继续写 state」的泄漏）。
    expect(render(FleetMini)).toContain('需要你 1')
  })
})

describe('panel-mini：F-405 回收提示与 F-506 命令入口', () => {
  // F-758 §1.3：面板没有路径、没有判据，count 只是「有终态任务留下 worktree 线索」这个必要条件，
  // 拿它渲染「185 个待回收」就是假账（真机盘上只剩 19 个目录）。提示行改口不含计数，门控照旧。
  it('有线索时提示行只说「留下了 worktree 记录」，不许渲染任何「N 个…待回收」', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const cleanup = setup(makeContext())
    await flush()
    const html = render(FleetMini)
    expect(html).toContain('有已结束任务留下了 worktree 记录')
    expect(html).not.toMatch(/\d+\s*个[^\s<][^<]*待回收/)
    expect(html).toContain('回收提示')
    expect(html).toContain('打开作战地图')
    cleanup()
  })

  it('没有已结束任务时不出现回收提示（不是常驻噪声）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => ({
      ...SNAPSHOT,
      tasks: SNAPSHOT.tasks.filter((task) => task.status !== 'done')
    }))
    const cleanup = setup(makeContext())
    await flush()
    const html = render(FleetMini)
    expect(html).not.toContain('待回收')
    expect(html).not.toContain('回收提示')
    cleanup()
  })

  it('面板按钮经 fleet.command 复用 worker 侧命令 handler（不是面板自己开 editor）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    const calls: unknown[] = []
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    stub.plugin.__setHandler(REQUESTS.command, (input) => {
      calls.push(input)
      return { ok: true, command: (input as { command: string }).command }
    })
    const cleanup = setup(makeContext())
    await flush()
    expect(STANDARD_ACTIONS).toContain(REQUESTS.command)

    // 真机由宿主绘制按钮，这里从组件树里取 onPress 直接按（等价于点「打开作战地图」）。
    const press = pressable(FleetMini)
    const openBoard = press.find((entry) => entry.text === '打开作战地图')
    expect(openBoard, '面板要有打开作战地图的按钮').toBeTruthy()
    await openBoard?.onPress?.()
    await flush()
    expect(calls).toEqual([{ command: 'fleet.openBoard' }])

    // 回收按钮只在有已结束任务时出现，并按 fleet.cleanup。
    const recycle = press.find((entry) => entry.text === '回收提示')
    expect(recycle, '有已结束任务时要有回收提示按钮').toBeTruthy()
    await recycle?.onPress?.()
    await flush()
    expect(calls).toEqual([{ command: 'fleet.openBoard' }, { command: 'fleet.cleanup' }])
    cleanup()
  })

  it('点任务行走 fleet.action focus（把终端面板拉到前台）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    const calls: unknown[] = []
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    stub.plugin.__setHandler(REQUESTS.action, (input) => {
      calls.push(input)
      return { ok: true }
    })
    const cleanup = setup(makeContext())
    await flush()

    const row = pressable(FleetMini).find((entry) => entry.text.includes('T-30'))
    expect(row, '待审任务行要可点').toBeTruthy()
    await row?.onPress?.()
    await flush()
    expect(calls).toEqual([{ action: 'focus', taskId: 'T-30' }])
    cleanup()
  })

  it('fleet.command 失败只写提示行，不影响其余渲染', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    stub.plugin.__setHandler(REQUESTS.command, () => {
      throw Object.assign(new Error('没有活动工作区'), { code: 'invalid_params' })
    })
    const cleanup = setup(makeContext())
    await flush()
    const openBoard = pressable(FleetMini).find((entry) => entry.text === '打开作战地图')
    await openBoard?.onPress?.()
    await flush()
    const html = render(FleetMini)
    expect(html).toContain('fleet.openBoard 执行失败：invalid_params: 没有活动工作区')
    expect(html).toContain('需要你 1')
    cleanup()
  })
})

describe('panel-mini：内容未变不重绘（F-504 数据跳动）', () => {
  it('推送内容未变（revision 变了也算）→ 不写任何 atom', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const cleanup = setup(makeContext())
    await flush()
    const writes = mockAtomWrites.length
    expect(writes).toBeGreaterThan(0)
    expect(snapshotWrites()).toBe(1)

    // 真机上 observer.emit() 每轮无条件把 revision +1，内容却可以逐字相同（worker/observer/observer.mjs:1288-1290）：
    // 全新对象树 + 新 revision 仍不该重绘——这才是「10s 空转一次整树重绘」的正解。
    stub.emit(EVENTS.state, sameContent(8))
    expect(mockAtomWrites.length).toBe(writes)
    // 跳过重绘不等于丢这一帧，渲染出来的仍是这份数据。
    expect(render(FleetMini)).toContain('需要你 1')
    expect(render(FleetMini)).toContain('待确认 · 0s · agent/T-31 · 未读')
    cleanup()
  })

  it('推送内容变了 → 写入快照并重绘', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const cleanup = setup(makeContext())
    await flush()
    expect(snapshotWrites()).toBe(1)

    stub.emit(EVENTS.state, changedContent(8))
    expect(snapshotWrites()).toBe(2)
    const html = render(FleetMini)
    expect(html).toContain('运行中 0')
    // done lane 排在 queued 之后：行序也跟着内容一起换了。
    expect(html.indexOf('T-33')).toBeLessThan(html.indexOf('T-32'))
    cleanup()
  })

  it('refresh 拉回同 revision 但内容不同 → 必须写入（T-159 回归）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    vi.useFakeTimers()
    // observer.snapshot() 返回当前 revision 且**不自增**（worker/observer/observer.mjs:1474-1487）：
    // 两次 emit 之间库里变了，拉回来这一帧 revision 仍是 7，内容却是新的。
    const handler = vi.fn().mockReturnValueOnce(SNAPSHOT).mockReturnValueOnce(changedContent(7))
    stub.plugin.__setHandler(REQUESTS.snapshot, handler)
    const cleanup = setup(makeContext())
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshotWrites()).toBe(1)
    expect(render(FleetMini)).toContain('运行中 1')

    stub.emit('agent.status.changed', { paneKey: 'term-32', state: 'done' })
    await vi.advanceTimersByTimeAsync(600)
    expect(handler).toHaveBeenCalledTimes(2)
    // 旧实现（拿 revision 当判据）在这里直接跳过，面板要等下一次 emit（最长 10s）才更新。
    expect(snapshotWrites()).toBe(2)
    expect(render(FleetMini)).toContain('运行中 0')
    cleanup()
  })

  it('refresh 拉回内容相同 → 仍然问 worker，但不写快照', async () => {
    const { setup, stub } = await freshPanel()
    vi.useFakeTimers()
    const handler = vi.fn(() => sameContent(7))
    stub.plugin.__setHandler(REQUESTS.snapshot, handler)
    const cleanup = setup(makeContext())
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshotWrites()).toBe(1)

    stub.emit('agent.status.changed', { paneKey: 'term-32', state: 'done' })
    await vi.advanceTimersByTimeAsync(600)
    // 防抖重拉照旧发生（不许改成「同 revision 就不问」，问才知道内容有没有变）。
    expect(handler).toHaveBeenCalledTimes(2)
    expect(snapshotWrites()).toBe(1)
    cleanup()
  })

  it('拉取失败后收到内容未变的成功推送 → 提示照常收回（跳过重绘不吞状态）', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    vi.useFakeTimers()
    let failing = false
    stub.plugin.__setHandler(REQUESTS.snapshot, () => {
      if (failing) throw Object.assign(new Error('worker 挂了'), { code: 'unavailable' })
      return SNAPSHOT
    })
    const cleanup = setup(makeContext())
    await vi.advanceTimersByTimeAsync(0)
    expect(render(FleetMini)).not.toContain('快照拉取失败')

    failing = true
    stub.emit('agent.status.changed', { paneKey: 'term-32', state: 'done' })
    await vi.advanceTimersByTimeAsync(600)
    expect(render(FleetMini)).toContain('unavailable: worker 挂了')

    // 内容未变的推送：快照跳过，但「成功听到 worker」这件事仍要抹掉错误行。
    failing = false
    const writes = mockAtomWrites.length
    stub.emit(EVENTS.state, sameContent(9))
    const html = render(FleetMini)
    expect(html).not.toContain('快照拉取失败')
    expect(html).toContain('需要你 1')
    expect(snapshotWrites()).toBe(1)
    // 只写了 notice 那一笔（同值不写的 writeReady 没动 ready）。
    expect(mockAtomWrites.length).toBe(writes + 1)
    cleanup()
  })

  it('老 worker / 替身给不出 revision → 照常按内容判：变了写、没变不写', async () => {
    const { FleetMini, setup, stub } = await freshPanel()
    stub.plugin.__setHandler(REQUESTS.snapshot, () => SNAPSHOT)
    const cleanup = setup(makeContext())
    await flush()
    expect(snapshotWrites()).toBe(1)

    const legacy = (tasks: unknown[]) => {
      const frame = { ...SNAPSHOT, tasks }
      delete (frame as { revision?: number }).revision
      return frame
    }
    // 内容判据不依赖 revision：缺了这一列，未变仍然不写。
    stub.emit(EVENTS.state, legacy(SNAPSHOT.tasks.map((task) => ({ ...task }))))
    expect(snapshotWrites()).toBe(1)

    stub.emit(
      EVENTS.state,
      legacy(SNAPSHOT.tasks.map((task) => ({ ...task })).filter((task) => task.id !== 'T-31'))
    )
    expect(snapshotWrites()).toBe(2)
    expect(render(FleetMini)).toContain('需要你 0')
    expect(render(FleetMini)).not.toContain('T-31')
    cleanup()
  })
})
