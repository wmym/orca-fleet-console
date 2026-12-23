import {
  GAP_P,
  GAP_T,
  PROJ_W,
  ROOT_W,
  TASK_H,
  TASK_W,
  Y_SUB,
  type ProjectTree,
  type ProjectTreeNode,
  type TreeCanvasCollapse,
  type TreeProjectBucket
} from './board-tree-dom-types'

// ── 工具函数 ──

/**
 * createElement + 可选 class / 属性。全板面只有这一份 DOM 底座（board.tsx 与它拆出去的兄弟模块
 * 共用），worker 来的文本一律 textContent，禁止 innerHTML。
 * 标签名写成字面量时返回精确元素类型（`el('input', ...)` 才是 HTMLInputElement），
 * 动态标签退回 HTMLElement。
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  attrs?: Record<string, string>
): HTMLElementTagNameMap[K]
export function el(tag: string, className?: string, attrs?: Record<string, string>): HTMLElement
export function el(tag: string, className?: string, attrs?: Record<string, string>): HTMLElement {
  const node = document.createElement(tag)
  if (className) {
    node.className = className
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v)
    }
  }
  return node
}

/** data-testid 标记（测试断言与无障碍定位用）。 */
export function withTestId<T extends HTMLElement>(node: T, id: string): T {
  node.setAttribute('data-testid', id)
  return node
}

export function svgEl(tag: string, attrs?: Record<string, string>): SVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v)
    }
  }
  return node
}

export function formatTokens(n?: number): string {
  if (n === undefined || n === null) {
    return '—'
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`
  }
  return String(n)
}

// ── 布局计算（与原型 tree.js 同构）──
//
// §9.5：唯一的数据源是 projectTree 的投影，不是完整 snapshot。项目桶（含合成桶）、
// 每个桶的 roots、节点的 children 都是投影算完血缘归一化（孤儿 / 自引用 / 成环 / 跨项目 /
// 血缘未投影一律落项目根）与筛选（lanes + query + projectId，命中者的祖先链留作 context）
// 之后的结果，画布这里再叠一层 done 开关，就不会再画出「投影已经判掉」的节点。

export type TreeRow = 'task' | 'sub'

export type NodePlacement = {
  /** 中心 x（世界坐标，已含 shift）。 */
  cx: number
  row: TreeRow
  /** 这个节点的血缘链，与边的 data-ids 同口径（trace 靠前缀比对谁在链上）。 */
  chain: string
}

export type LayoutResult = {
  worldW: number
  worldH: number
  shift: number
  rootCx: number
  projCenters: number[]
  taskCenters: number[]
  subCenters: number[]
  openProjectId: string | null
  openTaskId: string | null
  /** 图上真会摆出来的三档节点（已按折叠与 done 开关收口）。 */
  projects: TreeProjectBucket[]
  projectNodes: ProjectTreeNode[]
  subNodes: ProjectTreeNode[]
  /** 任务 / 子任务 id → 坐标，供依赖边判定「两端是不是都在场」。 */
  positions: Map<string, NodePlacement>
}

/**
 * done 开关：投影对象是 board.tsx 与树行共用的同一份，这里只造新数组，绝不就地改 roots。
 * 被挡掉的 done 节点若还挂着未完成的子，子也随之不上图——它在这一版布局里只有那一条下钻路径。
 */
export function drawableTree(tree: ProjectTree, showDone: boolean): ProjectTree {
  if (showDone) return tree
  const projects = (Array.isArray(tree?.projects) ? tree.projects : []).map((bucket) => ({
    ...bucket,
    roots: (bucket.roots ?? []).filter((node) => node.status !== 'done')
  }))
  return { ...tree, projects }
}

/** 一个项目桶里投影可见的节点总数（含各层 children），done 另计——项目卡的「在飞」用它。 */
export function bucketActiveCount(bucket: TreeProjectBucket): number {
  let count = 0
  const pending = [...(bucket.roots ?? [])]
  const seen = new Set<ProjectTreeNode>()
  while (pending.length > 0) {
    const node = pending.shift()!
    if (node === null || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    if (node.status !== 'done') count += 1
    pending.push(...(Array.isArray(node.children) ? node.children : []))
  }
  return count
}

export function computeLayout(
  tree: ProjectTree,
  collapsed?: TreeCanvasCollapse
): LayoutResult {
  const projects = Array.isArray(tree?.projects) ? tree.projects : []
  const foldedProjects = Array.isArray(collapsed?.projects) ? collapsed.projects : []
  const foldedTasks = Array.isArray(collapsed?.tasks) ? collapsed.tasks : []

  // 单路径下钻：第一个没被折起来的项目
  const openProject = projects.find((p) => !foldedProjects.includes(p.id)) ?? null
  const openProjectId = openProject?.id ?? null
  const projectNodes = openProject?.roots ?? []
  const hasKids = (t: ProjectTreeNode) => Array.isArray(t.children) && t.children.length > 0
  // 画布只有一行子任务位，展开哪条根得有优先级（用户折掉的那条永远不算候选）：
  // 在跑的且有子 → 第一条有子的 → 就是第一条。默认展开一条没子的根等于把那行白白空着。
  const roots = projectNodes.filter((t) => !foldedTasks.includes(t.id))
  const openTask =
    roots.find((t) => t.status === 'running' && hasKids(t)) ?? roots.find(hasKids) ?? roots[0] ?? null
  const openTaskId = openTask?.id ?? null
  const subNodes = openTask?.children ?? []

  // 项目行
  const projRowW = projects.length * PROJ_W + (projects.length - 1) * GAP_P
  const projCenters = projects.map((_, i) => i * (PROJ_W + GAP_P) + PROJ_W / 2)
  const rootCx = projRowW / 2
  const expCx = openProject ? projCenters[projects.indexOf(openProject)] : rootCx

  // 任务行（按展开项目中心对齐）
  const taskRowW = projectNodes.length * TASK_W + (projectNodes.length - 1) * GAP_T
  const taskCenters = projectNodes.map(
    (_, i) => expCx - taskRowW / 2 + i * (TASK_W + GAP_T) + TASK_W / 2
  )
  const expTaskCx = openTask ? taskCenters[projectNodes.indexOf(openTask)] : expCx

  // 子任务行（按展开任务中心对齐）
  const subRowW = subNodes.length * TASK_W + (subNodes.length - 1) * GAP_T
  const subCenters = subNodes.map(
    (_, i) => expTaskCx - subRowW / 2 + i * (TASK_W + GAP_T) + TASK_W / 2
  )

  // minX 兜底
  const minX = Math.min(
    0,
    rootCx - ROOT_W / 2,
    ...projCenters.map((c) => c - PROJ_W / 2),
    ...taskCenters.map((c) => c - TASK_W / 2),
    ...subCenters.map((c) => c - TASK_W / 2)
  )
  const maxX = Math.max(
    projRowW,
    rootCx + ROOT_W / 2,
    ...taskCenters.map((c) => c + TASK_W / 2),
    ...subCenters.map((c) => c + TASK_W / 2)
  )
  const shift = 40 - minX
  const worldW = maxX + shift + 40
  const worldH = Y_SUB + TASK_H + 40

  const positions = new Map<string, NodePlacement>()
  const place = (node: ProjectTreeNode, i: number, centers: number[], row: TreeRow) => {
    const id = typeof node?.id === 'string' ? node.id : ''
    if (id === '') return
    const chain =
      row === 'task'
        ? `root,${openProjectId},${id}`
        : `root,${openProjectId},${openTaskId},${id}`
    positions.set(id, { cx: centers[i] + shift, row, chain })
  }
  projectNodes.forEach((node, i) => place(node, i, taskCenters, 'task'))
  subNodes.forEach((node, i) => place(node, i, subCenters, 'sub'))

  return {
    worldW,
    worldH,
    shift,
    rootCx,
    projCenters,
    taskCenters,
    subCenters,
    openProjectId,
    openTaskId,
    projects,
    projectNodes,
    subNodes,
    positions
  }
}
