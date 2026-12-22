// 测试专用：把 'orca' 模块映射为 DOM 渲染 + 内存桥实现（vitest alias）。
// 只需覆盖插件实际用到的 API；board/panel 用到新组件时在此补最小实现。
import type { ReactNode } from 'react'

type P = Record<string, unknown> & { children?: ReactNode }

const wrap = (tag: string, extra?: (props: P) => Record<string, unknown>) => {
  const C = (props: P) => {
    const domProps = extra ? extra(props) : {}
    return (
      <div data-orca={tag} {...domProps}>
        {props.children}
      </div>
    )
  }
  C.displayName = tag
  return C
}

export const Stack = wrap('stack', (p) => ({ 'data-gap': p.gap }))
export const Row = wrap('row', (p) => ({ 'data-gap': p.gap, 'data-justify': p.justify }))
export const Text = wrap('text', (p) => ({ 'data-tone': p.tone }))
export const Heading = wrap('heading', (p) => ({ 'data-size': p.size }))
export const Badge = wrap('badge', (p) => ({ 'data-tone': p.tone }))
export const Button = wrap('button', (p) => ({ 'data-variant': p.variant, onClick: p.onClick }))
export const IconButton = wrap('icon-button', (p) => ({
  onClick: p.onClick,
  'aria-label': p.label
}))
export const Input = wrap('input')
export const Progress = wrap('progress', (p) => ({ 'data-value': p.value }))
export const Card = wrap('card')
export const Toggle = wrap('toggle')
export const Select = wrap('select')

// ---- 追加（src/panel-mini.tsx 用；纯增量，不动上面任何既有导出） ----
export const List = wrap('list', (p) => ({ 'data-label': p.label }))
export const ListItem = wrap('list-item', (p) => ({
  'data-title': p.title,
  'data-description': p.description,
  onClick: p.onPress
}))
export const Separator = wrap('separator')
export const EmptyState = wrap('empty-state', (p) => ({ 'data-title': p.title }))

// ---- 响应式原语（内存版，够测试驱动） ----
type Atom<T> = { current: T; subs: Set<() => void> }
const notify = (a: Atom<unknown>) => {
  a.subs.forEach((fn) => fn())
}

export function atom<T>(initial: T): Atom<T> {
  return { current: initial, subs: new Set() }
}
export function read<T>(a: Atom<T>): T {
  return a.current
}
export function set<T>(a: Atom<T>, v: T): void {
  a.current = v
  notify(a)
}
export function update<T>(a: Atom<T>, fn: (v: T) => T): void {
  a.current = fn(a.current)
  notify(a)
}
export function subscribe<T>(a: Atom<T>, fn: () => void): () => void {
  a.subs.add(fn)
  return () => a.subs.delete(fn)
}

type Handler = (payload: unknown) => void
const hostHandlers = new Map<string, Set<Handler>>()

/** frame 事件订阅（host 事件 + worker 推送统一入口的内存版）。 */
export const on = (key: string, cb: Handler): (() => void) => {
  const set_ = hostHandlers.get(key) ?? new Set()
  set_.add(cb)
  hostHandlers.set(key, set_)
  return () => set_.delete(cb)
}

/** 测试注入：模拟 host/worker 推送一条事件。 */
export const emit = (key: string, payload: unknown): void => {
  hostHandlers.get(key)?.forEach((cb) => cb(payload))
}

// ---- worker 请求桥（内存版；worker 侧测试用 fake orca，不走这里） ----
type RequestHandler = (input: unknown) => unknown
const requestHandlers = new Map<string, RequestHandler>()

export const plugin = {
  request: async (name: string, input?: unknown) => {
    const h = requestHandlers.get(name)
    if (!h) throw new Error(`未注册的请求: ${name}`)
    return h(input)
  },
  on: (name: string, cb: Handler): (() => void) => on(name, cb),
  __setHandler: (name: string, h: RequestHandler) => requestHandlers.set(name, h)
}

export const ui = { has: (_name: string) => false }

// ---- 追加（fleet-console editor 测试用）：整体清空内存桥，避免用例间串扰 ----
export const __reset = (): void => {
  hostHandlers.clear()
  requestHandlers.clear()
}

export default {}

// ---- 追加（editor board 真机改版测试用；追加式，不改上面任何既有导出） ----
// editor/board.tsx 已改为「零 bare import、零 JSX、mountBoard(container, orcaApi)」的 frame 入口，
// 不再 import 'orca'，因此测试不走上面的 alias 内存桥，而是构造 fake frame orca（全局 window.orca
// 的形状，类型见 plugins/fleet-console/.orca/types/orca-frame/index.d.ts）直接注入。
// 订阅返回沿用真机的 Disposable 对象形状（plugin-panel-shell.ts:115 的 Object.freeze({dispose})），
// 顺带回归 board.tsx 对「对象 / 函数」两种 dispose 形状的兼容。

export type FakeFrameHandler = (payload: unknown) => void
export type FakeFrameOrca = ReturnType<typeof makeFakeFrameOrca>

/** 构造 fake frame orca：{ api, locale, document.get, host, on, plugin.{request,on} } + 测试注入口。 */
export function makeFakeFrameOrca() {
  const hostHandlers = new Map<string, Set<FakeFrameHandler>>()
  const pushHandlers = new Map<string, Set<FakeFrameHandler>>()
  const requestHandlers = new Map<string, (input: unknown) => unknown>()
  let documentGets = 0
  // F-508（editor.readTypography）host 桥：默认未注入 → has=false，board 走旧宿主兜底路径；
  // probes/reads 计数供兜底用例断言「探测确实发生过」。
  let typography: Record<string, unknown> | null = null
  const probes: string[] = []
  let typographyReads = 0
  return {
    api: { major: 1, minor: 0 },
    locale: 'zh-CN',
    document: {
      get: async () => {
        documentGets += 1
        return { version: 1, readOnly: false, content: { kind: 'text' as const, text: '' } }
      }
    },
    host: {
      has(method: string) {
        probes.push(method)
        return method === 'editor.readTypography' && typography !== null
      },
      async call(method: string) {
        if (method !== 'editor.readTypography' || typography === null) {
          throw new Error(`未 stub 的 host 方法: ${method}`)
        }
        typographyReads += 1
        return { ...typography }
      }
    },
    /** host 事件订阅（orca.on）：'agent.status.changed' 等域事件走这里。 */
    on(event: string, handler: FakeFrameHandler) {
      const set = hostHandlers.get(event) ?? new Set<FakeFrameHandler>()
      set.add(handler)
      hostHandlers.set(event, set)
      return { dispose: () => set.delete(handler) }
    },
    plugin: {
      request: async (name: string, input?: unknown) => {
        const handler = requestHandlers.get(name)
        if (!handler) throw new Error(`未注册的请求: ${name}`)
        return handler(input)
      },
      /** worker 推送订阅（orca.plugin.on）：EVENTS.state 等走这里。 */
      on(event: string, handler: FakeFrameHandler) {
        const set = pushHandlers.get(event) ?? new Set<FakeFrameHandler>()
        set.add(handler)
        pushHandlers.set(event, set)
        return { dispose: () => set.delete(handler) }
      },
      /** 注册 worker 请求处理器（对齐旧 stub 的 plugin.__setHandler 用法）。 */
      __setHandler(name: string, handler: (input: unknown) => unknown): void {
        requestHandlers.set(name, handler)
      },
      /** 模拟 worker 推送一条事件（orca.panels.post → plugin.on 订阅者）。 */
      __emit(event: string, payload: unknown): void {
        pushHandlers.get(event)?.forEach((handler) => handler(payload))
      }
    },
    /** 模拟 host 域事件（orca.on 订阅者，如 'agent.status.changed'）。 */
    __emitHost(event: string, payload: unknown): void {
      hostHandlers.get(event)?.forEach((handler) => handler(payload))
    },
    /** orca.document.get 的调用计数（回归 mount 时 ack 文档恰好一次）。 */
    __documentGets: (): number => documentGets,
    /** 注入/撤销 host 编辑器字体（null = 宿主没有 editor.readTypography）。mount 前调用。 */
    __setTypography(payload: Record<string, unknown> | null): void {
      typography = payload
    },
    /** host.has 被问过哪些方法（按调用顺序）。 */
    __hostProbes: (): string[] => [...probes],
    /** editor.readTypography 被读了几次（回归 mount 恰好读一次）。 */
    __typographyReads: (): number => typographyReads
  }
}
