/**
 * G10 §10.3 副产：抽屉「回收」区的呈现段从 board.tsx 的 mountBoard 闭包搬出来。
 *
 * 搬的理由有两层。一是体积闸——board.tsx 的额度 2650 行已贴到顶（见 size-budget.test.ts 那一格
 * 的实测注），而 §10.3 要加的「终态随快照到来时对账回收提示」必须落在闭包里（它读 selectedId /
 * cleanupView），一出一入才腾得下地方。二是接缝：这一段本来就只有三个读数（phase / message /
 * path）加一个复制按钮，闭包态仍归 board.tsx，本模块只产 DOM——与 buildTokenModal、
 * buildNewTaskModal 同一口径（模块里不碰 plugin.request，见 board-task-modals.test.ts 那条闸）。
 *
 * `CleanupSectionState` 是回收提示的唯一形状定义，board.tsx 的 `CleanupViewState` 是它的别名，
 * 不留第二份副本。
 */
import { el, withTestId } from './board-tree-dom-layout'

/** 回收提示的三态（loading 含「还没问过」：fetchCleanupHint 发起前 board.tsx 会同步置 loading）。 */
export type CleanupSectionState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; message: string; path: string | null }

/**
 * 画回收区：提示文案 +（有路径时）worktree 绝对路径与复制按钮。文案与路径都来自
 * fleet.cleanup 单任务路径（worker/surface/cleanup.mjs），本模块不解释其内容。
 * @param {CleanupSectionState | null} view null 与 loading 同呈现
 * @param copy 复制到剪贴板（仍留在 board.tsx，那里有 navigator 缺席时的按钮回写）
 */
export function buildCleanupSection(
  view: CleanupSectionState | null,
  copy: (text: string, button: HTMLElement) => void
): HTMLElement {
  const section = el('div')
  const label = el('div', 'section-label')
  label.textContent = '回收'
  section.appendChild(label)
  const box = withTestId(el('div'), 'cleanup')
  if (view === null || view.phase === 'loading') {
    const loading = withTestId(el('div', 'diff-note'), 'cleanup-loading')
    loading.textContent = '查询回收提示中…'
    box.appendChild(loading)
  } else if (view.phase === 'error') {
    const error = withTestId(el('div', 'diff-note action-error'), 'cleanup-error')
    error.setAttribute('role', 'alert')
    error.textContent = view.message
    box.appendChild(error)
  } else {
    const hint = withTestId(el('div', 'event'), 'cleanup-hint')
    hint.textContent = view.message
    box.appendChild(hint)
    if (view.path !== null) {
      const pathRow = el('div', 'event')
      const pathEl = withTestId(el('code', 'tabular'), 'cleanup-path')
      pathEl.textContent = view.path
      pathRow.appendChild(pathEl)
      const copyBtn = withTestId(el('button', 'btn ghost'), 'cleanup-copy')
      copyBtn.setAttribute('type', 'button')
      copyBtn.setAttribute('aria-label', '复制 worktree 路径')
      copyBtn.textContent = '复制路径'
      const pathSnapshot = view.path
      copyBtn.addEventListener('click', () => void copy(pathSnapshot, copyBtn))
      pathRow.appendChild(copyBtn)
      box.appendChild(pathRow)
    }
  }
  section.appendChild(box)
  return section
}
