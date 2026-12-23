// @vitest-environment happy-dom
/**
 * G9 §9.2–§9.8：作战地图画布的回归钉。
 *
 * 这一层原先最容易骗人的地方是「看着像同源」：按钮自己拼了一套 {id,label,tone}、依赖徽标自己数
 * dependsOn、边只画第一条、布局从完整 snapshot 现过滤、键盘事件不分来源一律代劳成节点点击。
 * 每一条在 happy path 上都好看，出错的都是边界。所以这里的断言全部对着**卡片侧 / 投影侧的同一份
 * 事实源**去比（cardActionsFor / projectTree），而不是把画布自己的输出抄一遍当期望。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cardActionsFor } from './board-card-actions'
import { projectTree } from './board-projection.mjs'
import { computeLayout, drawableTree } from './board-tree-dom-layout'
import { buildEdges, depBadgeOf, hasChildren } from './board-tree-dom-nodes'
import { mountTreeDom } from './board-tree-dom'
import {
  TASK_H,
  TASK_W,
  Y_SUB,
  Y_TASK,
  type FleetSnapshot,
  type ProjectTree,
  type TreeCanvasCallbacks,
  type TreeCanvasHandle,
  type TreeCanvasOptions
} from './board-tree-dom-types'

const proj = (id: string, name: string, active = true) => ({ id, name, active, limit: 3 })
const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `任务 ${id}`,
  status: 'queued',
  projectId: 'p-web',
  agentKind: 'codex',
  usage: { turns: 1, tokens: 1200 },
  ...extra
})

let host: HTMLElement
let handle: TreeCanvasHandle | null

afterEach(() => {
  handle?.dispose()
  handle = null
  host?.remove()
})

/** 走一遍真实管线：snapshot → projectTree（含筛选/血缘归一化）→ mountTreeDom。 */
function mount(
  snapshot: FleetSnapshot,
  filter: Record<string, unknown> = {},
  callbacks: TreeCanvasCallbacks = {},
  options: TreeCanvasOptions = {}
): ProjectTree {
  host = document.createElement('div')
  document.body.appendChild(host)
  const tree = projectTree(snapshot, filter) as ProjectTree
  handle = mountTreeDom(host, snapshot, tree, callbacks, options)
  return tree
}

const pill = (id: string): HTMLElement | null =>
  host.querySelector<HTMLElement>(`[data-task-id="${id}"]`)
const pillIds = (): string[] =>
  [...host.querySelectorAll('[data-task-id]')].map((n) => n.getAttribute('data-task-id') ?? '')
const paths = (sel: string): SVGPathElement[] => [
  ...host.querySelectorAll<SVGPathElement>(`.tree-edges path${sel}`)
]
/** 依赖箭头是唯一的无 class path（其余边都带 .edge）。 */
const arrowPaths = (): SVGPathElement[] => paths(':not([class])')
const meta = (): string => host.querySelector('.root-meta')?.textContent ?? ''
const click = (node: Element): void => {
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}
const key = (node: Element, code: string): void => {
  node.dispatchEvent(new KeyboardEvent('keydown', { key: code, bubbles: true }))
}

function makeCallbacks(over: TreeCanvasCallbacks = {}) {
  const calls = {
    node: [] as string[],
    drawer: [] as string[],
    action: [] as [string, string][],
    arm: [] as string[],
    collapse: [] as [string, string][]
  }
  const callbacks: TreeCanvasCallbacks = {
    onNodeClick: (id) => calls.node.push(id),
    onOpenDrawer: (id) => calls.drawer.push(id),
    onAction: (id, action) => calls.action.push([id, action]),
    onArmCancel: (id) => calls.arm.push(id),
    onToggleCollapse: (kind, id) => calls.collapse.push([kind, id]),
    actionSpecsFor: (status) => cardActionsFor(status),
    ...over
  }
  return { calls, callbacks }
}

// ── §9.2 动作按钮与泳道卡同源 ──

describe('§9.2 画布动作按钮吃 CardActionSpec', () => {
  const snap: FleetSnapshot = {
    projects: [proj('p-web', 'Web')],
    tasks: [task('T-1', { status: 'running' })]
  }

  it('按钮集合 / 标签 / data-action / testid 逐字对齐 cardActionsFor，没有 undefined', () => {
    const { callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    const specs = cardActionsFor('running')
    const btns = [...pill('T-1')!.querySelectorAll<HTMLElement>('.acts .act-btn')]
    expect(btns.map((b) => b.getAttribute('data-action'))).toEqual(specs.map((s) => s.action))
    expect(btns.map((b) => b.textContent)).toEqual(specs.map((s) => s.label))
    expect(btns.map((b) => b.getAttribute('data-testid'))).toEqual(
      specs.map((s) => `tree-act-${s.test}-T-1`)
    )
    for (const btn of btns) {
      const action = btn.getAttribute('data-action') ?? ''
      expect(action).not.toBe('')
      expect(action).not.toBe('undefined')
      expect(specs.some((s) => s.action === action)).toBe(true)
    }
  })

  it('pause 走 onAction；inject 只开抽屉不发请求；点按钮都不算点节点', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    const btns = [...pill('T-1')!.querySelectorAll<HTMLElement>('.acts .act-btn')]
    const byAction = (action: string) =>
      btns.find((b) => b.getAttribute('data-action') === action)!
    click(byAction('pause'))
    expect(calls.action).toEqual([['T-1', 'pause']])
    click(byAction('inject'))
    expect(calls.drawer).toEqual(['T-1'])
    expect(calls.action).toEqual([['T-1', 'pause']])
    expect(calls.node).toEqual([])
  })

  it('twoStep 取消：首点只武装，再点才发 cancel，武装态文案换成「确认取消」', () => {
    let armed = false
    const { calls, callbacks } = makeCallbacks({ cancelArmed: () => armed })
    mount(snap, {}, callbacks)
    const cancel = () =>
      [...pill('T-1')!.querySelectorAll<HTMLElement>('.acts .act-btn')].find(
        (b) => b.getAttribute('data-action') === 'cancel'
      )!
    click(cancel())
    expect(calls.arm).toEqual(['T-1'])
    expect(calls.action).toEqual([])
    expect(cancel().textContent).toBe('取消')

    armed = true
    handle!.update(snap, projectTree(snap) as ProjectTree, {})
    const confirm = pill('T-1')!.querySelector<HTMLElement>(
      '[data-testid="tree-act-cancel-confirm-T-1"]'
    )!
    expect(confirm.textContent).toBe('确认取消')
    click(confirm)
    expect(calls.action).toEqual([['T-1', 'cancel']])
    expect(calls.arm).toEqual(['T-1'])
    expect(calls.node).toEqual([])
  })

  it('语义色取 className：danger → act-neg，warning → act-warn，success / ghost 不额外上色', () => {
    const approval: FleetSnapshot = {
      projects: [proj('p-web', 'Web')],
      tasks: [task('T-2', { status: 'pending_approval' })]
    }
    const { callbacks } = makeCallbacks()
    mount(approval, {}, callbacks)
    const btns = [...pill('T-2')!.querySelectorAll<HTMLElement>('.acts .act-btn')]
    const tones = btns.map((b) => ({
      action: b.getAttribute('data-action'),
      neg: b.classList.contains('act-neg'),
      warn: b.classList.contains('act-warn')
    }))
    expect(tones).toEqual([
      { action: 'approve', neg: false, warn: false },
      { action: 'reject', neg: true, warn: false },
      { action: 'cancel', neg: false, warn: false }
    ])
  })

  it('没注入 actionSpecsFor 时画布不自己造动作', () => {
    const { callbacks } = makeCallbacks({ actionSpecsFor: undefined })
    mount(snap, {}, callbacks)
    expect(pill('T-1')!.querySelector('.acts')).toBe(null)
  })
})

// ── §9.3 依赖徽标取 dependencyView ──

describe('§9.3 依赖徽标与泳道卡同口径', () => {
  const snap: FleetSnapshot = {
    projects: [proj('p-web', 'Web')],
    tasks: [
      task('T-1', { status: 'done' }),
      task('T-3', { status: 'running' }),
      task('T-2', { status: 'queued', dependsOn: ['T-1', 'T-3'] }),
      task('T-4', { status: 'queued', dependsOn: ['T-1'] }),
      task('T-5', { status: 'queued', dependsOn: ['T-ghost'] }),
      task('T-6', { status: 'queued' })
    ]
  }
  const badgeOf = (id: string): string | null =>
    pill(id)?.querySelector('.r2 .dep')?.textContent ?? null

  it('全满足 / 部分满足 / 快照外上游分别念成「依赖 n」「依赖 s/n」「依赖 0/1」', () => {
    const tree = mount(snap, {})
    expect(depBadgeOf(tree.nodesById.get('T-4'))).toBe('依赖 1')
    expect(depBadgeOf(tree.nodesById.get('T-2'))).toBe('依赖 1/2')
    expect(depBadgeOf(tree.nodesById.get('T-5'))).toBe('依赖 0/1')
    expect(badgeOf('T-4')).toBe('依赖 1')
    expect(badgeOf('T-2')).toBe('依赖 1/2')
    expect(badgeOf('T-5')).toBe('依赖 0/1')
  })

  it('无依赖的 pill 不摆徽标，仍念轮次 / token / agent', () => {
    mount(snap, {})
    expect(badgeOf('T-6')).toBe(null)
    expect(pill('T-6')!.querySelector('.r2')!.textContent).toBe('1 轮 · 1.2k · codex')
  })

  it('dep 缺省时按 dependsOn 兜底，未知上游算未满足', () => {
    expect(depBadgeOf({ id: 'X' })).toBe('')
    expect(depBadgeOf({ id: 'X', dependsOn: ['A', 'B'] })).toBe('依赖 0/2')
    expect(depBadgeOf({ id: 'X', dependsOn: ['A', 'B'], dep: { satisfied: 1 } })).toBe('依赖 1/2')
    expect(depBadgeOf({ id: 'X', dependsOn: ['A'], dep: { satisfied: 1 } })).toBe('依赖 1')
    expect(depBadgeOf({ id: 'X', dependsOn: ['A'], dep: { badge: '依赖 A' } })).toBe('依赖 A')
  })
})

// ── §9.4 / §9.7 依赖边全量绘制 + 显式两端 ──

describe('§9.4 §9.7 依赖边遍历投影 edges，箭头按 depTo 落点', () => {
  const snap: FleetSnapshot = {
    projects: [proj('p-web', 'Web'), proj('p-api', 'API', false)],
    tasks: [
      task('T-1', { status: 'running' }),
      task('T-3', { status: 'failed' }),
      task('C-1', { status: 'queued', parentTaskId: 'T-1', dependsOn: ['T-1', 'T-3', 'A-1'] }),
      task('C-2', { status: 'queued', parentTaskId: 'T-1', dependsOn: ['T-ghost'] }),
      task('A-1', { status: 'done', projectId: 'p-api' })
    ]
  }

  it('多依赖的上游逐个成边，端点不在图上的（跨项目 / 快照外）跳过', () => {
    const tree = mount(snap, {})
    const layout = computeLayout(drawableTree(tree, false))
    const deps = buildEdges(layout, snap, tree).filter((e) => e.kind === 'dep')
    expect(tree.edges.length).toBe(4)
    expect(deps.map((e) => [e.depFrom, e.depTo])).toEqual([
      ['C-1', 'T-1'],
      ['C-1', 'T-3']
    ])
    expect(paths('.dep').length).toBe(2)
    expect(arrowPaths().length).toBe(2)
  })

  it('同一对 from→to 重复出现只画一条', () => {
    const tree = mount(snap, {})
    const layout = computeLayout(drawableTree(tree, false))
    const doubled = { ...tree, edges: [...tree.edges, ...tree.edges] } as ProjectTree
    expect(buildEdges(layout, snap, doubled).filter((e) => e.kind === 'dep')).toHaveLength(2)
  })

  it('层级母线（flow / plain）不因依赖边改动而丢失', () => {
    mount(snap, {})
    // flow = 根→p-web（active）+ 项目→T-1（running）；plain = 根→p-api + 项目→T-3 + 任务→两个子
    expect(paths('.flow').length).toBe(2)
    expect(paths('.plain').length).toBe(4)
    expect(paths('.dep').length).toBe(2)
    for (const p of paths('.dep')) expect(p.getAttribute('data-ids')).toContain('root,p-web,T-1,C-1')
  })

  it('依赖边走两行里更低那条的底下外沿，箭头按 depTo 的中心与行底定位', () => {
    mount(snap, {})
    const subBottom = Y_SUB + TASK_H
    const dep = paths('.dep')[0]
    expect(dep.getAttribute('d')).toContain(` ${subBottom + 24} L `)
    const arrows = arrowPaths().map((a) => a.getAttribute('d'))
    for (const to of ['T-1', 'T-3']) {
      const node = pill(to)!
      const cx = Number.parseFloat(node.style.left) + TASK_W / 2
      const bottom = node.style.top === `${Y_SUB}px` ? Y_SUB + TASK_H : Y_TASK + TASK_H
      expect(arrows).toContain(
        `M ${cx - 3.5} ${bottom + 7} L ${cx} ${bottom + 1} L ${cx + 3.5} ${bottom + 7} Z`
      )
    }
  })
})

// ── §9.5 布局与渲染只吃投影 ──

describe('§9.5 画布节点集合由 projectTree 决定', () => {
  const snap: FleetSnapshot = {
    projects: [proj('p-web', 'Web'), proj('p-api', 'API', false)],
    tasks: [
      task('W-1', { status: 'running', title: '投影重构' }),
      task('W-5', { status: 'queued', title: '徽标口径修复', parentTaskId: 'W-1' }),
      task('W-2', { status: 'queued', title: '孤儿任务', parentTaskId: 'W-gone' }),
      task('W-4', { status: 'queued', title: '跨项目子', parentTaskId: 'A-1' }),
      task('W-9', { status: 'queued', title: '别的活' }),
      task('W-7', { status: 'done', title: '完成的活' }),
      task('A-1', { status: 'queued', projectId: 'p-api', title: 'API 的活' })
    ]
  }
  const inFlightTotal = snap.tasks.filter((t) => t.status !== 'done').length

  it('选项目后只画该项目的节点，别的项目不再漏出来', () => {
    mount(snap, { projectId: 'p-web' })
    expect(pillIds().sort()).toEqual(['W-1', 'W-2', 'W-4', 'W-5', 'W-9'])
    expect(host.querySelectorAll('[data-project-id]')).toHaveLength(1)
    // 根卡念未过滤总量：切项目不该让它跳数（命中数在 tree-summary）
    expect(meta()).toBe(`2 项目 · ${inFlightTotal} 条在飞`)
  })

  it('搜索只留命中与其祖先链（context），其余节点不上图', () => {
    mount(snap, { query: '徽标' })
    expect(pillIds().sort()).toEqual(['W-1', 'W-5'])
  })

  it('泳道筛选同样由投影收口', () => {
    const lanesSnap: FleetSnapshot = {
      projects: [proj('p-web', 'Web')],
      tasks: [
        task('P-1', { status: 'pending_approval' }),
        task('P-2', { status: 'paused' }),
        task('R-1', { status: 'running' })
      ]
    }
    mount(lanesSnap, { lanes: ['needs_you'] })
    expect(pillIds().sort()).toEqual(['P-1', 'P-2'])
  })

  it('孤儿与跨项目子按归一化结果落在任务行，不再挂到别人的子行下', () => {
    const tree = mount(snap, {})
    expect(tree.counts.orphan).toBe(1)
    expect(tree.counts.crossProject).toBe(1)
    expect(pill('W-2')!.style.top).toBe(`${Y_TASK}px`)
    expect(pill('W-4')!.style.top).toBe(`${Y_TASK}px`)
    expect(pill('W-5')!.style.top).toBe(`${Y_SUB}px`)
  })

  it('done 开关仍然有效，且只影响画出来的节点，不动共享投影', () => {
    const tree = mount(snap, {})
    const rootsBefore = tree.projects[0].roots.length
    expect(pill('W-7')).toBe(null)
    handle!.update(snap, tree, { showDone: true })
    expect(pill('W-7')!.style.top).toBe(`${Y_TASK}px`)
    handle!.update(snap, tree, { showDone: false })
    expect(pill('W-7')).toBe(null)
    expect(tree.projects[0].roots).toHaveLength(rootsBefore)
  })

  it('筛选到空结果时画布只剩骨架，不炸也不留幽灵节点', () => {
    mount(snap, { query: 'zzz-no-hit' })
    expect(pillIds()).toEqual([])
    expect(host.querySelector('[data-testid="tree-canvas"]')).not.toBe(null)
    expect(meta()).toBe(`2 项目 · ${inFlightTotal} 条在飞`)
    expect(host.textContent).not.toContain('undefined')
  })

  it('折叠语义不回退：折项目换开下一个，折任务只藏那一支', () => {
    mount(snap, {})
    handle!.setCollapsed({ tasks: ['W-1'] })
    expect(pill('W-1')).not.toBe(null)
    expect(pill('W-5')).toBe(null)
    handle!.setCollapsed({ projects: ['p-web'] })
    expect(pillIds()).toEqual(['A-1'])
    expect(meta()).toBe(`2 项目 · ${inFlightTotal} 条在飞`)
  })
})

// ── §9.6 独立展开控件与折叠目标 ──

describe('§9.6 展开 / 折叠只看被点任务自己的子级', () => {
  const snap: FleetSnapshot = {
    projects: [proj('p-web', 'Web')],
    tasks: [
      task('W-1', { status: 'running', title: '在跑的父' }),
      task('W-5', { status: 'queued', title: '子', parentTaskId: 'W-1' }),
      task('W-6', { status: 'queued', title: '孙', parentTaskId: 'W-5' }),
      task('W-3', { status: 'queued', title: '另一条有子的根' }),
      task('W-4', { status: 'queued', title: '它的子', parentTaskId: 'W-3' }),
      task('W-9', { status: 'queued', title: '没子的根' })
    ]
  }
  const expander = (id: string) =>
    host.querySelector<HTMLElement>(`[data-testid="tree-expand-${id}"]`)

  it('有子的根任务给出独立控件，点它只报折叠、不开抽屉', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    expect(expander('W-1')).not.toBe(null)
    expect(expander('W-1')!.getAttribute('aria-expanded')).toBe('true')
    click(expander('W-1')!)
    expect(calls.collapse).toEqual([['task', 'W-1']])
    expect(calls.node).toEqual([])
    expect(calls.drawer).toEqual([])
  })

  it('无子的根任务不给控件；子行节点一律不给（画布只有一行子任务位）', () => {
    const tree = mount(snap, {}, makeCallbacks().callbacks)
    expect(expander('W-9')).toBe(null)
    expect(hasChildren(tree.nodesById.get('W-5'))).toBe(true)
    expect(expander('W-5')).toBe(null)
  })

  it('折叠目标是被点那条，不是当前展开的那条', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    click(expander('W-3')!)
    expect(calls.collapse).toEqual([['task', 'W-3']])
    expect(handle).not.toBe(null)
  })

  it('双击按自身 children 生效，没子的双击不报折叠', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    pill('W-3')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(calls.collapse).toEqual([['task', 'W-3']])
    pill('W-9')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(calls.collapse).toEqual([['task', 'W-3']])
    expect(calls.node).toEqual([])
  })
})

// ── §9.8 keydown 只代劳节点自身 ──

describe('§9.8 keydown 校验 e.target === node', () => {
  const snap: FleetSnapshot = {
    projects: [proj('p-web', 'Web')],
    tasks: [task('T-1', { status: 'running' })]
  }
  const btn = (action: string) =>
    [...pill('T-1')!.querySelectorAll<HTMLElement>('.acts .act-btn')].find(
      (b) => b.getAttribute('data-action') === action
    )!

  it('聚焦子按钮按 Enter / Space 不会被节点代劳成一次点击', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    key(btn('pause'), 'Enter')
    key(btn('inject'), ' ')
    key(btn('cancel'), 'Enter')
    // 节点的 keydown 只在 target === 节点自己时代劳点击；子按钮上的键盘归浏览器（按钮原生激活）
    expect(calls.node).toEqual([])
    expect(calls.drawer).toEqual([])
    expect(calls.arm).toEqual([])
    expect(calls.action).toEqual([])
    // 子按钮自己的激活通道不受影响
    click(btn('pause'))
    click(btn('inject'))
    expect(calls.action).toEqual([['T-1', 'pause']])
    expect(calls.drawer).toEqual(['T-1'])
    expect(calls.node).toEqual([])
  })

  it('节点自身的 Enter / Space 仍然等价于点击', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    key(pill('T-1')!, 'Enter')
    expect(calls.node).toEqual(['T-1'])
    key(pill('T-1')!, ' ')
    expect(calls.node).toEqual(['T-1', 'T-1'])
    expect(calls.action).toEqual([])
  })

  it('项目卡键盘激活同样走折叠回调', () => {
    const { calls, callbacks } = makeCallbacks()
    mount(snap, {}, callbacks)
    key(host.querySelector('[data-project-id="p-web"]')!, 'Enter')
    expect(calls.collapse).toEqual([['project', 'p-web']])
  })
})
