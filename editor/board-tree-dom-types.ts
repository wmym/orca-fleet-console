// 动作形状与泳道卡同源：卡片侧 cardActionsFor 返回的就是 CardActionSpec，画布直接吃同一份。
import type { CardActionSpec } from './board-card-actions'

// ── 布局常量（世界坐标，缩放前）──

export const ROOT_W = 200
export const ROOT_H = 80
export const PROJ_W = 190
export const PROJ_H = 64
export const TASK_W = 200
export const TASK_H = 44
export const GAP_P = 24
export const GAP_T = 10
export const Y_ROOT = 24
export const Y_PROJ = 150
export const Y_TASK = 276
export const Y_SUB = 402
export const BUS_PROJ = Y_PROJ - 28
export const BUS_TASK = Y_TASK - 24
export const BUS_SUB = Y_SUB - 20

// ── 状态色（与泳道口径同源）──

export const STATUS_COLORS = {
  running: '#facc15',
  pending_approval: '#f97316',
  needsYou: '#f97316',
  wait_review: '#60a5fa',
  queued: '#737373',
  paused: '#737373',
  failed: '#e40014',
  done: '#16a34a'
}

// ── 类型声明（与 Canvas 版同名，board.tsx 只改 import 路径）──

/** dependencyView 的返回体（board-projection.mjs），projectTree 已挂到每个节点的 dep 上。 */
export type DependencyView = {
  ids: string[]
  total: number
  satisfied: number
  blocked: { id: string; status: string | null }[]
  ok: boolean
  rows: { id: string; status: string | null; label: string; satisfied: boolean }[]
  badge: string
}

export type FleetTaskView = {
  id: string
  title: string
  status: string
  projectId: string
  parentTaskId?: string
  dependsOn?: string[]
  agentKind: string
  usage?: { turns: number; tokens: number }
  lastEvent?: { kind: string; text: string }
  elapsed?: number
  timeout?: number
  branch?: string
  worktreePath?: string
}

/**
 * projectTree 投影出来的节点：在 TaskView 之上多了血缘（lineage / claimedParentId / depth）、
 * 命中与可见性（matched / visible / context）、归一化后的 children，以及 dep 这份依赖读数。
 * 画布的布局与渲染只吃这一层（§9.5），不再自己从 snapshot 过滤。
 */
export type ProjectTreeNode = FleetTaskView & {
  lineage?: string
  lineageNote?: string
  claimedParentId?: string | null
  depth?: number
  children?: ProjectTreeNode[]
  matched?: boolean
  visible?: boolean
  context?: boolean
  dep?: DependencyView
}

/** 投影里的一个项目桶（含合成桶：未归项目 / 快照里没声明的 projectId）。 */
export type TreeProjectBucket = {
  id: string
  name: string
  known?: boolean
  limit?: number | null
  active?: number | null
  total?: number
  matchedCount?: number
  roots: ProjectTreeNode[]
}

/** 投影的 dependsOn 边（呈现层，不做门控）；跨项目与快照外上游都在里面。 */
export type TreeDependencyEdge = {
  from: string
  to: string
  fromProject?: string
  toProject?: string | null
  status?: string | null
  satisfied?: boolean
}

export type ProjectTree = {
  view?: string
  projects: TreeProjectBucket[]
  projectOptions?: TreeProjectBucket[]
  nodesById?: Map<string, ProjectTreeNode>
  edges: TreeDependencyEdge[]
  anomalies?: unknown[]
  counts: { all: number } & Record<string, unknown>
  nodeCount?: number
  visibleCount: number
  contextCount: number
  selectedProjectId?: string
  revision?: number
}

/** 动作按钮与泳道卡同源（§9.2）：字段全取 CardActionSpec，画布不再自造一套形状。 */
export type TreeCanvasActionSpec = CardActionSpec

/** F-724 第 2 轮：快照 hostSessions 的单行（与 shared/fleet-protocol.mjs 的 @typedef 同形）。 */
export type HostSessionItem = {
  sessionId: string
  agent: string | null
  title: string | null
  branch: string | null
  updatedAt: string | null
}

/** F-724 第 2 轮：本机宿主活跃会话读数。字段缺省 = 没读到，`items: []` = 确实没有。 */
export type HostSessions = { items: HostSessionItem[]; truncated: boolean }

export type FleetSnapshot = {
  projects: {
    id: string
    name: string
    active: boolean
    limit: number
    activeIncludingQueued?: number
  }[]
  tasks: FleetTaskView[]
  hostSessions?: HostSessions
}

export type TreeCanvasNode = {
  id: string
  x: number
  y: number
  w: number
  h: number
}

export type TreeCanvasLayout = {
  worldW: number
  worldH: number
  scale: number
  offsetX: number
  offsetY: number
}

export type TreeCanvasCallbacks = {
  onNodeClick?: (taskId: string) => void
  onOpenDrawer?: (taskId: string) => void
  onToggleCollapse?: (kind: 'project' | 'task', id: string) => void
  onAction?: (taskId: string, action: string) => void
  onArmCancel?: (taskId: string) => void
  actionSpecsFor?: (status: string) => TreeCanvasActionSpec[]
  cancelArmed?: (taskId: string) => boolean
  failureToneFor?: (task: FleetTaskView) => string
  describeEvent?: (task: FleetTaskView) => string
}

export type TreeCanvasCollapse = { projects?: string[]; tasks?: string[] }

/** Q4：done 任务默认不上图（原型无 done 档，审批放行后任务从地图消失）；开关打开才画。 */
export type TreeCanvasOptions = { collapsed?: TreeCanvasCollapse; showDone?: boolean }

export type TreeCanvasViewport = { scale: number; offsetX: number; offsetY: number }

export type TreeCanvasHandle = {
  update(snapshot: FleetSnapshot, tree: ProjectTree, options?: TreeCanvasOptions): void
  setCollapsed(collapsed: TreeCanvasCollapse): void
  setSelected(taskId: string | null): void
  dispose(): void
}
