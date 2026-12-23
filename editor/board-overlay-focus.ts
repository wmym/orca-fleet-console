/**
 * G10 §10.1 —— 覆盖层（新建/拆单、token、派发弹层与抽屉）的焦点迁移与归还。
 *
 * 顺手把 F-702 起就住在 render() 里的「按 testid 还原焦点/光标」那一段一起搬进来：两者管的是同一
 * 件事——整块重绘之后焦点该落在哪儿。板面每次都重建整棵 DOM，旧节点全部失效，所以跨重绘能拿住的
 * 只有 `data-testid`（对象引用一过 render 就是孤儿），归还与还原都按这个口径写。
 *
 * 三条判据：
 * 1. **开层即入层**：覆盖层从无到有时把焦点送进去（优先各层自己的主输入，退到层内首个可交互控件，
 *    再退到容器本身），并把 Tab 圈在层里——只有三个模态层圈，抽屉是非模态侧栏。CodeRabbit 那条
 *    5020704195 报的就是「弹窗打开后 Tab 还在背景里绕」。
 * 2. **关层即归还**：交回开层之前那个背景元素（只在它仍在文档里、且还找得到同 testid 节点时动焦点，
 *    否则宁可让焦点留在原地，也别把它塞进一个已经摘掉的节点）。
 * 3. **同层重绘不抢焦点**：覆盖层身份没变就什么都不做——快照 10s 推一次，抢一下就把用户正在填的
 *    字段打回去了。普通重绘的焦点/光标还原走 restore()。
 *
 * 本模块只碰 DOM 与焦点，不发请求、不读闭包态（覆盖层的开合状态仍归 board.tsx 的 mountBoard）。
 */

/** 覆盖层根 testid → 首选落点 testid（顺序即优先级：互斥层同帧出现时取靠前的那个）。 */
const OVERLAYS: ReadonlyArray<{ root: string; target: string }> = [
  { root: 'new-task-modal', target: 'new-task-title' },
  { root: 'token-modal', target: 'token-input' },
  { root: 'smart-dispatch-modal', target: 'smart-dispatch-input' },
  { root: 'drawer', target: 'inject-input' }
]
const PRIMARY_TARGET = new Map<string, string>(
  OVERLAYS.map((overlay) => [overlay.root, overlay.target])
)

/** 层内兜底落点：约定控件不在（只读态、禁用态）就退到首个可交互元素。 */
const FOCUSABLE =
  'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 拦 Tab 的只有这三个模态层：抽屉是常驻侧栏（非模态），把键盘困在里面反而是新的无障碍问题。
 */
const TRAPPED = new Set(['new-task-modal', 'token-modal', 'smart-dispatch-modal'])

/**
 * 焦点陷阱：Tab 绕到层里最后一个控件后回到第一个，Shift+Tab 反向。挂在层节点上而不是 document——
 * 板面每帧重建整棵 DOM，节点带着监听器一起被丢弃，所以既不泄漏也不用等 dispose 摘。
 */
function trapTab(layer: HTMLElement): void {
  if (!TRAPPED.has(layer.getAttribute('data-testid') ?? '')) return
  layer.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key !== 'Tab') return
    const nodes = Array.from(layer.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (nodes.length === 0) return
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    const active = layer.ownerDocument.activeElement
    if (event.shiftKey && active === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  })
}

/** 该节点当前处在哪个覆盖层里（沿 parentElement 走到 root 为止）；不在任何层里返回 null。 */
function overlayOf(node: Element | null, root: HTMLElement): string | null {
  let current = node
  while (current !== null && current !== root) {
    const testId = current.getAttribute('data-testid')
    if (testId !== null && OVERLAYS.some((overlay) => overlay.root === testId)) return testId
    current = current.parentElement
  }
  return null
}

/** 画出来的覆盖层（按优先级取第一个存在的）。 */
function topOverlay(root: HTMLElement): string | null {
  for (const overlay of OVERLAYS) {
    if (root.querySelector(`[data-testid="${overlay.root}"]`) !== null) return overlay.root
  }
  return null
}

/** 把焦点送进覆盖层：约定控件 → 层内首个可交互控件 → 容器自身。 */
function focusInto(root: HTMLElement, overlayId: string): void {
  const layer = root.querySelector(`[data-testid="${overlayId}"]`)
  if (layer === null) return
  const target =
    layer.querySelector(`[data-testid="${PRIMARY_TARGET.get(overlayId) ?? ''}"]`) ??
    layer.querySelector(FOCUSABLE) ??
    layer
  if (target instanceof HTMLElement) target.focus()
}

/** 重绘之前记下的焦点位置（testid + 光标位），null testid = 焦点不在板面里或那个元素没 testid。 */
export type FocusAnchor = { testId: string | null; caret: number | null }

export type OverlayFocusGuard = {
  /** 重绘前调用：记下当前焦点（供还原），并把「没有覆盖层时」的背景焦点存作归还点。 */
  noteActive(root: HTMLElement): FocusAnchor
  /** 重绘后调用：把焦点/光标还给同 testid 的**新**节点（搜索框、弹层输入连续打字用）。 */
  restore(root: HTMLElement, anchor: FocusAnchor): void
  /** 还原之后调用：覆盖层开合变化时把焦点搬进层里 / 归还给开层前的背景元素。 */
  settle(root: HTMLElement): void
}

export function createOverlayFocusGuard(): OverlayFocusGuard {
  /** 开层之前那个背景元素的 testid（归还点）。只在没有覆盖层挡着时更新。 */
  let opener: string | null = null
  /** 上一次绘制时屏上的覆盖层，用来认出「这一帧刚开层 / 刚关层」。 */
  let shown: string | null = null
  return {
    noteActive: (root) => {
      const active = root.ownerDocument.activeElement
      const testId =
        active instanceof HTMLElement && root.contains(active)
          ? active.getAttribute('data-testid')
          : null
      const caret =
        active instanceof HTMLInputElement && active.selectionStart !== null
          ? active.selectionStart
          : null
      if (testId !== null && overlayOf(active, root) === null) opener = testId
      return { testId, caret }
    },
    restore: (root, anchor) => {
      if (anchor.testId === null) return
      const restored = root.querySelector(`[data-testid="${anchor.testId}"]`)
      if (!(restored instanceof HTMLElement)) return
      restored.focus()
      if (anchor.caret === null || !(restored instanceof HTMLInputElement)) return
      try {
        restored.setSelectionRange(anchor.caret, anchor.caret)
      } catch {
        // 个别 input 类型不支持选区；忽略。
      }
    },
    settle: (root) => {
      const now = topOverlay(root)
      if (now !== null) {
        const layer = root.querySelector(`[data-testid="${now}"]`)
        if (layer instanceof HTMLElement) trapTab(layer)
      }
      if (now === shown) return
      if (now !== null) {
        // 背景 → 层（含 A 层换成 B 层）：归还点保持最初那个背景元素，链式开层也只还一次。
        focusInto(root, now)
      } else if (opener !== null) {
        const back = root.querySelector(`[data-testid="${opener}"]`)
        if (back instanceof HTMLElement && back.isConnected) back.focus()
        opener = null
      }
      shown = now
    }
  }
}
