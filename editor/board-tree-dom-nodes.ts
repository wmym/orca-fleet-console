import {
  BUS_PROJ,
  BUS_SUB,
  BUS_TASK,
  PROJ_H,
  ROOT_H,
  TASK_H,
  Y_PROJ,
  Y_ROOT,
  Y_SUB,
  Y_TASK,
  type FleetSnapshot,
  type ProjectTree,
  type ProjectTreeNode,
  type TreeCanvasActionSpec,
  type TreeCanvasCallbacks,
  type TreeRow
} from './board-tree-dom-types'
import { el, formatTokens, withTestId, type LayoutResult } from './board-tree-dom-layout'

// ── 节点构建 ──

export function buildRootCard(meta: string): HTMLElement {
  const card = el('div', 'root-node')
  card.innerHTML = `
    <div class="root-mark">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
        <rect x="3" y="3" width="7" height="7" rx="1.5"/>
        <rect x="14" y="3" width="7" height="7" rx="1.5"/>
        <rect x="3" y="14" width="7" height="7" rx="1.5"/>
        <rect x="14" y="14" width="7" height="7" rx="1.5"/>
      </svg>
      <i class="live"></i>
    </div>
    <div class="root-copy">
      <div class="root-title">指挥台</div>
      <div class="root-meta">${meta}</div>
    </div>
  `
  return card
}

export function buildProjectCard(
  project: { id: string; name: string; meta: string },
  isOpen: boolean,
  colorIndex: number
): HTMLElement {
  const card = el('button', `projcard${isOpen ? ' open' : ''}`)
  card.setAttribute('data-project-id', project.id)
  card.setAttribute('tabindex', '0')
  const colors = ['#5e8ca8', '#6e9a7c', '#a98f5e', '#b07882']
  card.innerHTML = `
    <i class="pkey" style="background:${colors[colorIndex % 4]}"></i>
    <span class="pcopy">
      <span class="pname">${project.name}</span>
      <span class="pmeta">${project.meta}</span>
    </span>
    <span class="pexp">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
        <path d="M6 9l6 6 6-6"/>
      </svg>
    </span>
  `
  return card
}

/** 投影节点的 children 已在 §9.5 之前按血缘归一化与筛选算好，这里只问「有没有」。 */
export function hasChildren(task: ProjectTreeNode): boolean {
  return Array.isArray(task.children) && task.children.length > 0
}

/**
 * 依赖徽标（§9.3）：读的是投影挂在节点上的 `dependencyView` 结果，与泳道卡 / 抽屉同一个口径。
 * dep 缺省时才按 dependsOn 兜底，且**快照里查不到的上游一律算未满足**——宁可少报满足数，
 * 也不能把「不知道上游活没活」念成「等着吧没事」。
 */
export function depBadgeOf(task: ProjectTreeNode): string {
  const dep = task.dep
  if (dep && typeof dep.badge === 'string') return dep.badge
  const ids = Array.isArray(task.dependsOn) ? task.dependsOn : []
  if (ids.length === 0) return ''
  const satisfied = dep && typeof dep.satisfied === 'number' ? dep.satisfied : 0
  return satisfied >= ids.length ? `依赖 ${ids.length}` : `依赖 ${satisfied}/${ids.length}`
}

/** CardActionSpec.className → 画布 act-btn 的语义色（样式表只有 neg / warn 两档，success 走默认态）。 */
function actToneOf(className: string): string {
  if (className.includes('danger')) return ' act-neg'
  if (className.includes('warning')) return ' act-warn'
  return ''
}

/**
 * 一个卡片动作 → 画布上的 act-btn。三条语义与泳道卡逐字对齐（§9.2）：
 * twoStep 首点只武装、再点才发；opensDrawer 只开抽屉不发请求；其余走 onAction。
 */
function buildActionButton(
  task: ProjectTreeNode,
  spec: TreeCanvasActionSpec,
  callbacks: TreeCanvasCallbacks
): HTMLElement {
  const armed = spec.twoStep === true && callbacks.cancelArmed?.(task.id) === true
  const label = armed ? '确认取消' : spec.label
  const test = armed ? `${spec.test}-confirm` : spec.test
  const btn = withTestId(
    el('button', `act-btn${armed ? ' act-neg' : actToneOf(spec.className)}`),
    `tree-act-${test}-${task.id}`
  )
  btn.setAttribute('type', 'button')
  btn.setAttribute('data-action', spec.action)
  btn.setAttribute('aria-label', `${label} ${task.id}`)
  btn.textContent = label
  btn.addEventListener('click', (event: Event) => {
    // 点动作按钮 ≠ 打开抽屉，也 ≠ 点节点。
    event.stopPropagation()
    if (spec.twoStep === true && callbacks.onArmCancel) {
      if (armed) callbacks.onAction?.(task.id, spec.action)
      else callbacks.onArmCancel(task.id)
      return
    }
    if (spec.opensDrawer === true) {
      callbacks.onOpenDrawer?.(task.id)
      return
    }
    callbacks.onAction?.(task.id, spec.action)
  })
  return btn
}

export function buildTaskPill(
  task: ProjectTreeNode,
  isOpen: boolean,
  isSelected: boolean,
  callbacks: TreeCanvasCallbacks = {},
  expandable = true
): HTMLElement {
  const pill = el(
    'button',
    `taskpill p-${task.status}${isOpen ? ' open' : ''}${isSelected ? ' sel' : ''}`
  )
  pill.setAttribute('data-task-id', task.id)
  pill.setAttribute('tabindex', '0')
  pill.setAttribute('type', 'button')

  const children = Array.isArray(task.children) ? task.children : []
  const r1 = el('div', 'r1')
  // §9.6：展开 / 折叠只看**这条任务自己**有没有子，且它是一颗独立按钮——点它不先开抽屉。
  if (expandable && children.length > 0 && callbacks.onToggleCollapse) {
    const exp = withTestId(el('button', 'act-btn exp'), `tree-expand-${task.id}`)
    exp.setAttribute('type', 'button')
    exp.setAttribute('aria-expanded', String(isOpen))
    exp.setAttribute('aria-label', `${isOpen ? '折叠' : '展开'} ${task.id} 的子任务`)
    exp.title = isOpen ? '折叠子任务' : '展开子任务'
    exp.textContent = isOpen ? '▾' : '▸'
    exp.addEventListener('click', (event: Event) => {
      event.stopPropagation()
      callbacks.onToggleCollapse!('task', task.id)
    })
    r1.appendChild(exp)
  }
  const tid = el('span', 'tid')
  tid.textContent = task.id
  const ti = el('span', 'ti')
  ti.textContent = task.title
  r1.append(tid, ti)
  pill.appendChild(r1)

  const turns = task.usage?.turns ?? 0
  const badge = depBadgeOf(task)
  const r2 = el('div', 'r2')
  if (badge === '') {
    const plain = el('span')
    plain.textContent = `${turns} 轮 · ${formatTokens(task.usage?.tokens)} · ${task.agentKind || '—'}`
    r2.appendChild(plain)
  } else {
    const head = el('span')
    head.textContent = `${turns} 轮`
    const dep = el('span', 'dep')
    dep.textContent = badge
    r2.append(head, dep)
  }
  pill.appendChild(r2)

  // 事件文本（来自 describeEvent callback，worker 原文，只走 textContent）
  const eventText = callbacks.describeEvent?.(task) ?? ''
  if (eventText !== '') {
    const evt = el('div', 'evt')
    evt.textContent = eventText
    pill.appendChild(evt)
  }

  const specs = callbacks.actionSpecsFor?.(task.status) ?? []
  if (specs.length > 0) {
    const acts = el('div', 'acts')
    for (const spec of specs) acts.appendChild(buildActionButton(task, spec, callbacks))
    pill.appendChild(acts)
  }

  return pill
}

// ── 边构建 ──

export type Edge = {
  d: string
  ids: string
  kind: 'flow' | 'plain' | 'dep'
  /** §9.7：依赖边的显式两端。render 拿 depTo 去 positions 里找箭头落点，不再拆 ids 猜。 */
  depFrom?: string
  depTo?: string
}

const ROW_BOTTOM: Record<TreeRow, number> = { task: Y_TASK + TASK_H, sub: Y_SUB + TASK_H }

/**
 * 母线 + 依赖边。前三段（根→项目、项目→任务、任务→子任务）是**层级**边，走展开路径的固定档；
 * 依赖边（§9.4）改成遍历投影的 `tree.edges`——那才是全量依赖清单，旧版只挑第一条
 * 且只在展开项目里找上游，多依赖的卡看上去就像没等任何人。
 */
export function buildEdges(layout: LayoutResult, snapshot: FleetSnapshot, tree: ProjectTree): Edge[] {
  const edges: Edge[] = []
  const { shift, rootCx, projCenters, taskCenters, subCenters, openProjectId, openTaskId } = layout
  const projects = layout.projects
  const projectNodes = layout.projectNodes
  const subNodes = layout.subNodes
  // 项目的 active 是宿主给的配额位（布尔 / 计数都可能出现），投影那侧按数字收过一遍，
  // 画流动线要的是原字段，所以这里回读 snapshot（不参与筛选口径，只是同一份未过滤总量）。
  const snapshotProject = (id: string | null) =>
    id === null ? undefined : snapshot?.projects?.find((p) => p.id === id)
  const openProject = snapshotProject(openProjectId)
  const expCx = openProject ? projCenters[projects.findIndex((p) => p.id === openProject.id)] : rootCx
  const expTaskCx = openTaskId ? taskCenters[projectNodes.findIndex((t) => t.id === openTaskId)] : expCx

  // 根 → 项目
  projects.forEach((p, i) => {
    const cx = projCenters[i] + shift
    const source = snapshotProject(p.id)
    const isActive = source === undefined ? (p.active ?? 0) > 0 : Boolean(source.active)
    edges.push({
      d: `M ${cx} ${Y_PROJ} L ${cx} ${BUS_PROJ} L ${rootCx + shift} ${BUS_PROJ} L ${rootCx + shift} ${Y_ROOT + ROOT_H}`,
      ids: `root,${p.id}`,
      kind: isActive ? 'flow' : 'plain'
    })
  })

  // 项目 → 任务
  projectNodes.forEach((t, i) => {
    const cx = taskCenters[i] + shift
    edges.push({
      d: `M ${cx} ${Y_TASK} L ${cx} ${BUS_TASK} L ${expCx + shift} ${BUS_TASK} L ${expCx + shift} ${Y_PROJ + PROJ_H}`,
      ids: layout.positions.get(t.id)?.chain ?? `root,${openProjectId},${t.id}`,
      kind: t.status === 'running' ? 'flow' : 'plain'
    })
  })

  // 任务 → 子任务
  subNodes.forEach((s, i) => {
    const cx = subCenters[i] + shift
    edges.push({
      d: `M ${cx} ${Y_SUB} L ${cx} ${BUS_SUB} L ${expTaskCx + shift} ${BUS_SUB} L ${expTaskCx + shift} ${Y_TASK + TASK_H}`,
      ids: layout.positions.get(s.id)?.chain ?? `root,${openProjectId},${openTaskId},${s.id}`,
      kind: s.status === 'running' ? 'flow' : 'plain'
    })
  })

  // 依赖边：两端都在场（有坐标）才画，走底部 U 形外沿；跨项目 / 快照外 / 被折掉的那端直接跳过。
  const drawn = new Set<string>()
  for (const dep of Array.isArray(tree?.edges) ? tree.edges : []) {
    const fromId = typeof dep?.from === 'string' ? dep.from : ''
    const toId = typeof dep?.to === 'string' ? dep.to : ''
    if (fromId === '' || toId === '' || fromId === toId) continue
    const key = `${fromId}→${toId}`
    if (drawn.has(key)) continue
    const from = layout.positions.get(fromId)
    const to = layout.positions.get(toId)
    if (!from || !to) continue
    drawn.add(key)
    const fromBottom = ROW_BOTTOM[from.row]
    const toBottom = ROW_BOTTOM[to.row]
    // 外沿压到两行里更低的那一条底下，别从别的 pill 身上穿过去。
    const baseline = Math.max(fromBottom, toBottom) + 24
    edges.push({
      d: `M ${from.cx} ${fromBottom} L ${from.cx} ${baseline} L ${to.cx} ${baseline} L ${to.cx} ${toBottom + 7}`,
      ids: from.chain,
      kind: 'dep',
      depFrom: fromId,
      depTo: toId
    })
  }

  return edges
}
