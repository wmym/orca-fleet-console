// 纯函数投影测试（node 环境）：分组、计数、过滤、搜索、空快照、时长格式化、F-106 依赖呈现。
import { describe, expect, it } from 'vitest'
import { SLOT_STATUSES, BOARD_LANES, laneForStatus } from '../shared/fleet-core.mjs'
import {
  ALL_PROJECTS,
  EMPTY_FILTER,
  FAIL_CLASSES,
  LINEAGE,
  NO_PROJECT_ID,
  dependencyIdsOf,
  dependencyView,
  eventReasonInfo,
  failClassOf,
  formatDuration,
  formatElapsed,
  formatStarvationAge,
  formatTokenSetAt,
  filterCards,
  hasParentColumn,
  matchesProjectFilter,
  matchesQuery,
  parentTaskView,
  projectBoard,
  projectBucketOf,
  projectTree,
  starvationLine,
  starvationSubtitle,
  statusIndexById,
  taskFailureView,
  taskTerminationReason,
  tokenClearReceipt,
  tokenStateOf,
  tokenView,
  tokenWriteReceipt,
  treeRows
} from './board-projection.mjs'

/** 构造一个 TaskView（shared/fleet-protocol.mjs 形状），只填投影关心的字段。 */
function task(overrides = {}) {
  return {
    id: 'T-1',
    title: '修 #20832 事件丢失',
    status: 'queued',
    lane: 'queued',
    projectId: 'p-orca',
    agentKind: 'claude',
    base: 'main',
    branch: 'agent/T-1',
    worktreeName: 'agent-T-1',
    startedAt: null,
    updatedAt: '2026-12-07T10:00:00.000Z',
    elapsedMs: 0,
    timeoutSec: 1800,
    usage: { turns: null, tokens: null },
    needsYou: null,
    review: null,
    lastEvent: null,
    unseen: false,
    ...overrides
  }
}

const snapshot = (tasks, projects = [], extras = {}) => ({
  revision: 1,
  tasks,
  projects,
  ...extras
})

describe('分组与计数', () => {
  it('按 laneForStatus 分进五个固定顺序的 lane，lane 带 title 与数量', () => {
    const result = projectBoard(
      snapshot([
        task({ id: 'T-a', status: 'pending_approval' }),
        task({ id: 'T-b', status: 'running' }),
        task({ id: 'T-c', status: 'wait_review' }),
        task({ id: 'T-d', status: 'queued' }),
        task({ id: 'T-e', status: 'done' })
      ])
    )
    expect(result.lanes.map((lane) => lane.id)).toEqual(BOARD_LANES)
    expect(result.lanes.map((lane) => lane.total)).toEqual([1, 1, 1, 1, 1])
    expect(result.lanes[0].title).toBe('需要你')
    expect(result.lanes[1].title).toBe('运行中')
    expect(result.lanes[2].title).toBe('待审')
    expect(result.lanes[3].title).toBe('排队')
    expect(result.lanes[4].title).toBe('完成')
    expect(result.counts).toEqual({
      all: 5,
      needs_you: 1,
      running: 1,
      review: 1,
      queued: 1,
      done: 1
    })
    expect(result.visibleCount).toBe(5)
  })

  it('failed 留在 done lane（fleet-core 映射），paused 落 needs_you；未知状态兜底 queued', () => {
    expect(laneForStatus('failed')).toBe('done')
    expect(laneForStatus('paused')).toBe('needs_you')
    const result = projectBoard(
      snapshot([task({ id: 'T-f', status: 'failed' }), task({ id: 'T-p', status: 'paused' })])
    )
    expect(result.lanes.find((lane) => lane.id === 'done').cards.map((c) => c.id)).toEqual(['T-f'])
    expect(result.lanes.find((lane) => lane.id === 'needs_you').cards.map((c) => c.id)).toEqual([
      'T-p'
    ])
  })

  it('lane 内按 updatedAt 新→旧排序，同刻按 id 兜底', () => {
    const result = projectBoard(
      snapshot([
        task({ id: 'T-old', updatedAt: '2026-12-07T09:00:00.000Z' }),
        task({ id: 'T-new', updatedAt: '2026-12-07T11:00:00.000Z' }),
        task({ id: 'T-tie-a', updatedAt: '2026-12-07T10:00:00.000Z' }),
        task({ id: 'T-tie-b', updatedAt: '2026-12-07T10:00:00.000Z' })
      ])
    )
    expect(result.lanes.find((lane) => lane.id === 'queued').cards.map((c) => c.id)).toEqual([
      'T-new',
      'T-tie-a',
      'T-tie-b',
      'T-old'
    ])
  })

  it('投影卡携带 lane 字段与原 TaskView 字段（unseen、branch 等）', () => {
    const result = projectBoard(snapshot([task({ id: 'T-9', unseen: true, branch: 'agent/T-9' })]))
    const card = result.lanes.find((lane) => lane.id === 'queued').cards[0]
    expect(card.lane).toBe('queued')
    expect(card.unseen).toBe(true)
    expect(card.branch).toBe('agent/T-9')
    expect(card.title).toBe('修 #20832 事件丢失')
  })

  it('并发用量：SLOT_STATUSES 占名额（running/wait_review，queued 不占），上限 = project limit 之和', () => {
    expect(SLOT_STATUSES).toEqual(['running', 'wait_review'])
    const result = projectBoard(
      snapshot(
        [
          task({ id: 'T-1', status: 'running' }),
          task({ id: 'T-2', status: 'queued' }),
          task({ id: 'T-3', status: 'wait_review' }),
          task({ id: 'T-4', status: 'done' }),
          task({ id: 'T-5', status: 'failed' }),
          task({ id: 'T-6', status: 'paused' })
        ],
        [
          { id: 'p-1', name: 'orca', active: 2, limit: 2 },
          { id: 'p-2', name: 'fleet', active: 0, limit: 1 }
        ]
      )
    )
    expect(result.concurrency).toEqual({ used: 2, cap: 3 })
  })
})

describe('过滤 chips（多选 lane）', () => {
  const cards = [
    task({ id: 'T-1', status: 'running', lane: 'running' }),
    task({ id: 'T-2', status: 'queued', lane: 'queued' }),
    task({ id: 'T-3', status: 'done', lane: 'done' })
  ]

  it('空选择 = 不过滤（全部可见）', () => {
    expect(filterCards(cards, EMPTY_FILTER)).toHaveLength(3)
    expect(filterCards(cards)).toHaveLength(3)
  })

  it('单选 lane 只留该 lane 的卡', () => {
    expect(filterCards(cards, { lanes: ['running'], query: '' }).map((c) => c.id)).toEqual(['T-1'])
  })

  it('多选 lane 累计可见（不含未选的）', () => {
    const visible = filterCards(cards, { lanes: ['running', 'done'], query: '' })
    expect(visible.map((c) => c.id)).toEqual(['T-1', 'T-3'])
  })

  it('投影里未选 lane 的可见卡清零（badge 归零），chips 计数不变', () => {
    const result = projectBoard(snapshot(cards), { lanes: ['running'], query: '' })
    const total = (lane) => result.lanes.find((l) => l.id === lane).total
    expect(result.visibleCount).toBe(1)
    expect(result.lanes.find((l) => l.id === 'running').cards.map((c) => c.id)).toEqual(['T-1'])
    expect(total('queued')).toBe(1)
    expect(result.counts.queued).toBe(1)
  })
})

describe('搜索（标题/分支不区分大小写）', () => {
  const cards = [
    task({ id: 'T-1', title: '修 Terminal.read 游标', branch: 'agent/T-1' }),
    task({ id: 'T-2', title: '回收 worktree', branch: 'agent/T-32' }),
    task({ id: 'T-3', title: '成本护栏', branch: null, worktreeName: 'agent-catalog' })
  ]

  it('空查询恒命中', () => {
    expect(matchesQuery(cards[0], '')).toBe(true)
    expect(matchesQuery(cards[0], '   ')).toBe(true)
  })

  it('命中标题（大小写不敏感）', () => {
    expect(matchesQuery(cards[0], 'TERMINAL')).toBe(true)
    expect(matchesQuery(cards[0], '游标')).toBe(true)
  })

  it('命中分支与 worktree；null 分支不炸', () => {
    expect(matchesQuery(cards[1], 't-32')).toBe(true)
    expect(matchesQuery(cards[2], 'CATALOG')).toBe(true)
    expect(matchesQuery(cards[2], 'agent/T-3')).toBe(false)
  })

  it('不命中时排除', () => {
    expect(matchesQuery(cards[2], 'cursor')).toBe(false)
  })

  it('投影搜索：只留匹配卡', () => {
    const result = projectBoard(snapshot(cards), { lanes: [], query: 'WORKTREE' })
    expect(result.visibleCount).toBe(1)
    expect(result.lanes.find((l) => l.id === 'queued').cards[0].id).toBe('T-2')
  })

  it('lane 过滤与搜索叠加生效', () => {
    const result = projectBoard(snapshot(cards), { lanes: ['queued'], query: '护栏' })
    expect(result.visibleCount).toBe(1)
    const filtered = projectBoard(snapshot(cards), { lanes: ['done'], query: '护栏' })
    expect(filtered.visibleCount).toBe(0)
  })
})

describe('空快照与异常输入', () => {
  it('空快照：五个 lane 全 0、并发 0/0、可见 0', () => {
    const result = projectBoard({ revision: 0, tasks: [], projects: [] })
    expect(result.lanes).toHaveLength(5)
    expect(result.lanes.every((lane) => lane.total === 0 && lane.cards.length === 0)).toBe(true)
    expect(result.counts).toEqual({
      all: 0,
      needs_you: 0,
      running: 0,
      review: 0,
      queued: 0,
      done: 0
    })
    expect(result.concurrency).toEqual({ used: 0, cap: 0 })
    expect(result.visibleCount).toBe(0)
    expect(result.revision).toBe(0)
  })

  it('snapshot 为 null/缺字段时不炸（tasks/projects 缺省为空）', () => {
    expect(projectBoard(null).counts.all).toBe(0)
    expect(projectBoard({}).visibleCount).toBe(0)
    expect(projectBoard(snapshot([task()], undefined)).concurrency.cap).toBe(0)
  })

  it('filter 缺 lanes/query 字段时按不过滤处理', () => {
    const cards = [task({ id: 'T-1' })]
    expect(filterCards(cards, {})).toHaveLength(1)
    expect(filterCards(cards, { lanes: null })).toHaveLength(1)
    expect(filterCards(cards, { query: 42 })).toHaveLength(1)
  })
})

describe('全局并发名额（snapshot.globalCap）', () => {
  // 两个占名额任务（running/wait_review），项目名额合计 3。
  const slots = [task({ id: 'T-1', status: 'running' }), task({ id: 'T-2', status: 'wait_review' })]
  const projects = [
    { id: 'p-1', name: 'orca', active: 1, limit: 2 },
    { id: 'p-2', name: 'fleet', active: 0, limit: 1 }
  ]

  it('globalCap < Σ项目 limit：名额压到 globalCap，capSource=global', () => {
    const result = projectBoard(snapshot(slots, projects, { globalCap: 2 }))
    expect(result.concurrency).toEqual({ used: 2, cap: 2 })
    expect(result.capSource).toBe('global')
  })

  it('globalCap ≥ Σ项目 limit：名额维持 Σlimit（全局上限未真正压低，capSource=projects）', () => {
    const result = projectBoard(snapshot(slots, projects, { globalCap: 8 }))
    expect(result.concurrency).toEqual({ used: 2, cap: 3 })
    expect(result.capSource).toBe('projects')
  })

  it('globalCap 缺省：维持 Σlimit，capSource=projects', () => {
    const result = projectBoard(snapshot(slots, projects))
    expect(result.concurrency).toEqual({ used: 2, cap: 3 })
    expect(result.capSource).toBe('projects')
  })

  it('globalCap 非有限正数（0/负数/Infinity/NaN/非数值）不参与：一律退回 Σlimit', () => {
    for (const bad of [0, -2, Number.POSITIVE_INFINITY, Number.NaN, '8', null]) {
      const result = projectBoard(snapshot(slots, projects, { globalCap: bad }))
      expect(result.concurrency.cap).toBe(3)
      expect(result.capSource).toBe('projects')
    }
  })
})

describe('时长格式化', () => {
  it('formatElapsed：秒/分/时，无效值为 —', () => {
    expect(formatElapsed(0)).toBe('0s')
    expect(formatElapsed(42000)).toBe('42s')
    expect(formatElapsed(720000)).toBe('12m')
    expect(formatElapsed(3600000)).toBe('1h')
    expect(formatElapsed(3900000)).toBe('1h 05m')
    expect(formatElapsed(null)).toBe('—')
    expect(formatElapsed(-1)).toBe('—')
  })

  it('formatDuration：mm:ss，超一小时 h:mm:ss', () => {
    expect(formatDuration(0)).toBe('00:00')
    expect(formatDuration(1102000)).toBe('18:22')
    expect(formatDuration(3900000)).toBe('1:05:00')
    expect(formatDuration(null)).toBe('—')
  })
})

describe('F-106 依赖呈现（dependencyIdsOf / dependencyView / parentTaskView）', () => {
  it('statusIndexById：只收有 id 有 status 的行，重复 id 后写覆盖', () => {
    const index = statusIndexById([
      task({ id: 'T-1', status: 'done' }),
      task({ id: 'T-2', status: 'running' }),
      { id: 'T-3' },
      { status: 'done' },
      null
    ])
    expect([...index.entries()]).toEqual([
      ['T-1', 'done'],
      ['T-2', 'running']
    ])
    expect(statusIndexById(undefined).size).toBe(0)
  })

  it('dependencyIdsOf：dependsOn 优先，且剔掉自引用（脏数据不能显示成「等自己」）', () => {
    expect(dependencyIdsOf({ id: 'T-3', dependsOn: ['T-1', 'T-2', 'T-1', 'T-3'] })).toEqual([
      'T-1',
      'T-2'
    ])
    expect(dependencyIdsOf({ id: 'T-3', dependsOn: 'T-1' })).toEqual([])
    expect(dependencyIdsOf({ id: 'T-3', dependsOn: [1, '', '  ', 'T-2'] })).toEqual(['T-2'])
  })

  it('dependencyIdsOf：TaskView 没有 dependsOn 时从 dependency 事件的 text 抠 id（现行快照可用）', () => {
    expect(
      dependencyIdsOf({
        id: 'T-3',
        events: [
          { kind: 'launched', text: 'agent-T-3 · agent/T-3' },
          { kind: 'dependency', text: '依赖 T-1、T-2' },
          { kind: 'dependency', text: '依赖 T-2、T-9' },
          { kind: 'dependency', text: null },
          null,
          { kind: 'dependency', text: '依赖 T-3' }
        ]
      })
    ).toEqual(['T-1', 'T-2', 'T-9'])
    expect(dependencyIdsOf({ id: 'T-3' })).toEqual([])
    expect(dependencyIdsOf(undefined)).toEqual([])
  })

  it('dependencyIdsOf：字段在就只认字段——空数组不回退去猜事件文本', () => {
    // observer 现在按 store 行投影 dependsOn；「没有依赖」是权威事实，不能被时间线里的旧 dependency 事件盖掉。
    expect(
      dependencyIdsOf({
        id: 'T-3',
        dependsOn: [],
        events: [{ kind: 'dependency', text: '依赖 T-1、T-2' }]
      })
    ).toEqual([])
    // 脏值（整列是脏 JSON / 非数组）同样算「字段在」，归一成空而不是回退。
    expect(
      dependencyIdsOf({
        id: 'T-3',
        dependsOn: 'T-1',
        events: [{ kind: 'dependency', text: '依赖 T-9' }]
      })
    ).toEqual([])
  })

  it('dependencyView 全满足：徽标「依赖 2」，ok=true，rows 带状态中文名', () => {
    const index = statusIndexById([
      task({ id: 'T-1', status: 'done' }),
      task({ id: 'T-2', status: 'done' })
    ])
    const view = dependencyView({ id: 'T-3', dependsOn: ['T-1', 'T-2'] }, index)
    expect(view).toMatchObject({ total: 2, satisfied: 2, ok: true, blocked: [], badge: '依赖 2' })
    expect(view.rows).toEqual([
      { id: 'T-1', status: 'done', label: '完成', satisfied: true },
      { id: 'T-2', status: 'done', label: '完成', satisfied: true }
    ])
  })

  it('dependencyView 部分未满足：徽标「满足数/总数」，blocked 点名状态（与认领门控同口径）', () => {
    const index = statusIndexById([
      task({ id: 'T-1', status: 'done' }),
      task({ id: 'T-2', status: 'running' }),
      task({ id: 'T-4', status: 'failed' })
    ])
    const view = dependencyView({ id: 'T-3', dependsOn: ['T-1', 'T-2', 'T-4'] }, index)
    expect(view).toMatchObject({ total: 3, satisfied: 1, ok: false, badge: '依赖 1/3' })
    expect(view.blocked).toEqual([
      { id: 'T-2', status: 'running' },
      { id: 'T-4', status: 'failed' }
    ])
    expect(view.rows.map((row) => [row.id, row.label, row.satisfied])).toEqual([
      ['T-1', '完成', true],
      ['T-2', '运行中', false],
      ['T-4', '失败', false]
    ])
  })

  it('dependencyView 上游不在快照里（被删/未投影）：按未满足算，文案「不在快照」，fail-closed 与调度一致', () => {
    const view = dependencyView({ id: 'T-3', dependsOn: ['T-99'] }, statusIndexById([]))
    expect(view.ok).toBe(false)
    expect(view.badge).toBe('依赖 0/1')
    expect(view.blocked).toEqual([{ id: 'T-99', status: 'missing' }])
    expect(view.rows).toEqual([{ id: 'T-99', status: null, label: '不在快照', satisfied: false }])
  })

  it('dependencyView 无依赖：total 0 且 badge 空串（卡片不摆徽标）；statusById 缺省也能跑', () => {
    expect(dependencyView({ id: 'T-1' })).toEqual({
      ids: [],
      total: 0,
      satisfied: 0,
      blocked: [],
      ok: true,
      rows: [],
      badge: ''
    })
    // 不传索引：有依赖时全部按 missing 阻塞（宁可不显示满足，也不显示一个会骗人的绿）。
    expect(dependencyView({ id: 'T-3', dependsOn: ['T-1'] }).ok).toBe(false)
  })

  it('dependencyView 事件兜底同样进徽标（observer 未投影 dependsOn 时的现网路径）', () => {
    const index = statusIndexById([task({ id: 'T-1', status: 'queued' })])
    const view = dependencyView(
      { id: 'T-2', events: [{ kind: 'dependency', text: '依赖 T-1' }] },
      index
    )
    expect(view.badge).toBe('依赖 0/1')
    expect(view.rows).toEqual([{ id: 'T-1', status: 'queued', label: '排队', satisfied: false }])
  })

  it('parentTaskView：正常带状态名，缺字段/自引用返回 null，未知状态原样', () => {
    const index = statusIndexById([task({ id: 'T-1', status: 'wait_review' })])
    expect(parentTaskView({ id: 'T-2', parentTaskId: 'T-1' }, index)).toEqual({
      id: 'T-1',
      status: 'wait_review',
      label: '待审'
    })
    expect(parentTaskView({ id: 'T-2', parentTaskId: '  T-1  ' }, index).id).toBe('T-1')
    expect(parentTaskView({ id: 'T-2' }, index)).toBeNull()
    expect(parentTaskView({ id: 'T-2', parentTaskId: '' }, index)).toBeNull()
    expect(parentTaskView({ id: 'T-2', parentTaskId: 7 }, index)).toBeNull()
    expect(parentTaskView({ id: 'T-2', parentTaskId: 'T-2' }, index)).toBeNull()
    expect(parentTaskView({ id: 'T-2', parentTaskId: 'T-8' }, index)).toEqual({
      id: 'T-8',
      status: null,
      label: '不在快照'
    })
  })
})

describe('D8 队列饥饿副标题（snapshot.starvation）', () => {
  const holders = (ids: string[], ageSec = 32400) =>
    ids.map((id) => ({ taskId: id, status: 'wait_review', ageSec }))

  it('starvation 缺省 / 空数组：不显示任何东西', () => {
    expect(starvationSubtitle(undefined)).toBe('')
    expect(starvationSubtitle(null)).toBe('')
    expect(starvationSubtitle([])).toBe('')
    expect(projectBoard({ revision: 0, tasks: [], projects: [] }).starvation).toBe('')
  })

  it('有值：被 N 条待评审挡住 + holders + 最长时长（快照投影直接可读）', () => {
    const result = projectBoard(
      snapshot([], [], {
        starvation: [
          {
            projectId: 'p-1',
            projectLimit: 3,
            blockedCount: 5,
            oldestQueuedAt: '2026-12-07T05:12:00.000Z',
            holders: holders(['T-8', 'T-9', 'T-11'])
          }
        ]
      })
    )
    expect(result.starvation).toBe('被 3 条待评审挡住：T-8 / T-9 / T-11（最长 9 小时）')
    expect(starvationLine({ holders: holders(['T-8', 'T-9', 'T-11']) })).toBe(
      '被 3 条待评审挡住：T-8 / T-9 / T-11（最长 9 小时）'
    )
  })

  it('holders 超过 3 条：列前 3 条再加「等 N 条」', () => {
    expect(starvationSubtitle([{ holders: holders(['T-1', 'T-2', 'T-3', 'T-4', 'T-5']) }])).toBe(
      '被 5 条待评审挡住：T-1 / T-2 / T-3 等 2 条（最长 9 小时）'
    )
  })

  it('ageSec 转「X 小时 / Y 分钟」（取最长；无效 holders 被忽略）', () => {
    expect(formatStarvationAge(32400)).toBe('9 小时')
    expect(formatStarvationAge(300)).toBe('5 分钟')
    expect(formatStarvationAge(-5)).toBe('0 分钟')
    expect(
      starvationSubtitle([
        {
          holders: [
            { taskId: 'T-1', ageSec: 300 },
            { taskId: '', ageSec: 99999 },
            { taskId: 'T-2', ageSec: 7200 }
          ]
        }
      ])
    ).toBe('被 2 条待评审挡住：T-1 / T-2（最长 2 小时）')
  })

  it('多项目同时饥饿：用「；」连接，各自点名 holders', () => {
    expect(
      starvationSubtitle([
        { holders: holders(['T-1', 'T-2', 'T-3']) },
        { holders: holders(['T-8', 'T-9', 'T-11']) }
      ])
    ).toBe(
      '被 3 条待评审挡住：T-1 / T-2 / T-3（最长 9 小时）；被 3 条待评审挡住：T-8 / T-9 / T-11（最长 9 小时）'
    )
  })
})

describe('D6 终止原因标签（transition 的 reason / actor）', () => {
  it('reason=rejected + actor=user → 派发前驳回；reason=agent_error → agent 异常', () => {
    expect(
      eventReasonInfo({ kind: 'transition', reason: 'rejected', actor: 'user', text: 'rejected' })
    ).toEqual({ reason: 'rejected', actor: 'user', label: '派发前驳回' })
    expect(
      eventReasonInfo({
        kind: 'transition',
        reason: 'agent_error',
        actor: 'scheduler',
        text: 'agent_error'
      })
    ).toEqual({ reason: 'agent_error', actor: 'scheduler', label: 'agent 异常' })
    expect(eventReasonInfo({ kind: 'launched', text: 'agent-T-1' })).toBeNull()
    expect(eventReasonInfo(undefined)).toBeNull()
  })

  it('observer 尚未投影结构化字段时，按 text 里的 reason 兜底', () => {
    expect(eventReasonInfo({ kind: 'transition', text: 'rejected' })?.label).toBe('派发前驳回')
    expect(eventReasonInfo({ kind: 'transition', text: 'agent_error' })?.label).toBe('agent 异常')
  })

  it('taskTerminationReason 只认最新 transition，不被更早的旧原因带偏', () => {
    const taskView = {
      id: 'T-1',
      status: 'failed',
      events: [
        { kind: 'note', text: '附注', at: '2026-12-08T10:02:00.000Z' },
        {
          kind: 'transition',
          reason: 'rejected',
          actor: 'user',
          text: 'rejected',
          at: '2026-12-08T10:01:00.000Z'
        },
        {
          kind: 'transition',
          reason: 'agent_error',
          actor: 'scheduler',
          text: 'agent_error',
          at: '2026-12-08T10:00:00.000Z'
        }
      ]
    }
    expect(taskTerminationReason(taskView)?.label).toBe('派发前驳回')
    expect(taskTerminationReason({ status: 'failed', lastEvent: 'agent_error' })?.label).toBe(
      'agent 异常'
    )
    expect(taskTerminationReason({ status: 'failed', lastEvent: 'launched' })).toBeNull()
  })
})

describe('D47 failed 分类（读侧映射的显示层半边）', () => {
  it('三个 reason 家族各归一类，表外与空值落 unclassified（不静默并进人工或故障）', () => {
    expect(failClassOf('review_rejected')).toBe('human_decision')
    expect(failClassOf('rejected')).toBe('human_decision')
    expect(failClassOf('cancelled_by_user')).toBe('human_decision')
    expect(failClassOf('launch_failed')).toBe('dispatch_failure')
    expect(failClassOf('dispatch_failed')).toBe('dispatch_failure')
    expect(failClassOf('launch_lost')).toBe('dispatch_failure')
    expect(failClassOf('agent_error')).toBe('runtime_failure')
    expect(failClassOf('timeout_final')).toBe('runtime_failure')
    expect(failClassOf('timeout')).toBe('runtime_failure')
    for (const unknown of ['brand_new_reason', '', '   ', undefined, null, 7, 'constructor']) {
      expect(failClassOf(unknown), `「${String(unknown)}」不该被认出来`).toBe('unclassified')
    }
    // 兜底桶必须是闭集里显式的一员，而不是「映射失败时的意外值」。
    expect(FAIL_CLASSES).toContain('unclassified')
  })

  it('rejected 与 review_rejected 同类不同标签（派发前驳回 ≠ 验收驳回，D56 改判结论）', () => {
    const before = taskFailureView({
      status: 'failed',
      failReason: 'rejected',
      failClass: 'human_decision',
      failActor: 'user'
    })
    const after = taskFailureView({
      status: 'failed',
      failReason: 'review_rejected',
      failClass: 'human_decision',
      failActor: 'user'
    })
    expect(before?.class).toBe(after?.class)
    expect(before?.label).toBe('派发前驳回')
    expect(after?.label).toBe('验收驳回')
    expect(before?.label).not.toBe(after?.label)
  })

  it('优先用 worker 投影好的三字段；缺省才退回 events / lastEvent', () => {
    expect(
      taskFailureView({
        status: 'failed',
        failClass: 'runtime_failure',
        failReason: 'agent_error',
        failActor: 'scheduler',
        events: [{ kind: 'transition', reason: 'rejected', at: 'x' }]
      })
    ).toEqual({
      class: 'runtime_failure',
      reason: 'agent_error',
      actor: 'scheduler',
      label: 'agent 异常',
      tone: 'system'
    })
    // 只有时间线（老快照）：仍分得出类，tone 一致。
    expect(
      taskFailureView({
        status: 'failed',
        events: [{ kind: 'transition', reason: 'cancelled_by_user', actor: 'user' }]
      })
    ).toEqual({
      class: 'human_decision',
      reason: 'cancelled_by_user',
      actor: 'user',
      label: '人工取消',
      tone: 'human'
    })
    // 只有 lastEvent 是原因令牌（observer 对 rejected 给同名摘要）——D6 既有兜底路径。
    expect(taskFailureView({ status: 'failed', lastEvent: 'review_rejected' })?.label).toBe(
      '验收驳回'
    )
    expect(taskFailureView({ status: 'failed', lastEvent: 'launched' })?.label).toBe('失败')
    expect(
      taskFailureView({
        status: 'done',
        failClass: 'human_decision',
        failReason: 'review_approved'
      })
    ).toBeNull()
  })

  it('真机 46 条 failed 行的 reason 分布：三类可辨且兜底率为 0（只读 SQL 复核，见报告）', () => {
    const census: Array<[string, number]> = [
      ['review_rejected', 17],
      ['launch_failed', 8],
      ['agent_error', 7],
      ['timeout_final', 6],
      ['cancelled_by_user', 4],
      ['rejected', 2],
      ['launch_lost', 1],
      ['dispatch_failed', 1]
    ]
    const total = census.reduce((sum, [, n]) => sum + n, 0)
    expect(total).toBe(46)
    const byClass = census.reduce<Record<string, number>>((acc, [reason, n]) => {
      const cls = failClassOf(reason)
      acc[cls] = (acc[cls] ?? 0) + n
      return acc
    }, {})
    expect(byClass).toEqual({ human_decision: 23, dispatch_failure: 10, runtime_failure: 13 })
    // 兜底率：真机这一轮是 0/46；一旦有 reason 没进表，这里就会 nonzero 并把名字暴露出来。
    const fallback = census.filter(([reason]) => failClassOf(reason) === 'unclassified')
    expect(fallback).toEqual([])
    // 人工判定占一半：这正是「46 条红里有 23 条不是故障」的看板说法。
    expect(byClass.human_decision / total).toBeCloseTo(0.5, 1)
  })

  it('未分类不假装是故障：reason 表外时 label 明写「原因未登记」', () => {
    const view = taskFailureView({
      status: 'failed',
      events: [{ kind: 'transition', reason: 'brand_new_reason', actor: 'scheduler' }]
    })
    expect(view?.class).toBe('unclassified')
    expect(view?.label).toBe('原因未登记')
    expect(view?.reason).toBe('brand_new_reason')
  })
})

describe('E1 GitHub token 状态面三态（fleet.githubTokenStatus → 看板读数）', () => {
  it('state 优先：present/absent/unreadable 分别映射三态', () => {
    expect(tokenStateOf({ state: 'present', configured: false })).toBe('configured')
    expect(tokenStateOf({ state: 'absent', configured: true })).toBe('absent')
    expect(tokenStateOf({ state: 'unreadable', configured: true })).toBe('unknown')
  })

  it('老契约只有 configured：null = 宿主读失败，绝不塌成 absent', () => {
    expect(tokenStateOf({ configured: true })).toBe('configured')
    expect(tokenStateOf({ configured: false })).toBe('absent')
    // 这一条是简报点名的红线：null 与 false 是两件不同的事。
    expect(tokenStateOf({ configured: null })).toBe('unknown')
    expect(tokenStateOf({})).toBe('unknown')
    expect(tokenStateOf(undefined)).toBe('unknown')
    expect(tokenStateOf('not-an-object')).toBe('unknown')
    expect(tokenStateOf({ configured: 'true' })).toBe('unknown')
  })

  it('tokenView 只翻译无内容字段：长度、写入时刻、protection', () => {
    const view = tokenView({
      ok: true,
      key: 'github_token',
      configured: true,
      state: 'present',
      length: 40,
      protection: 'os-keyring',
      setAt: '2026-12-09T06:30:00.000Z',
      setAtSource: 'orca.storage'
    })
    expect(view).toMatchObject({
      state: 'configured',
      label: '已配置',
      lengthText: '40',
      protection: 'os-keyring',
      protectionText: 'os-keyring',
      unavailable: false,
      keyText: 'github_token'
    })
    expect(view.setAtText).toBe(formatTokenSetAt('2026-12-09T06:30:00.000Z'))
    expect(view.setAtText).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('未配置 / 读不到时长度与时刻退成占位，不拿 0 冒充', () => {
    expect(
      tokenView({ state: 'absent', configured: false, length: null, setAt: null })
    ).toMatchObject({
      label: '未配置',
      lengthText: '—',
      setAtText: '',
      unavailable: false
    })
    expect(tokenView(null)).toMatchObject({
      label: '宿主读失败',
      lengthText: '—',
      protection: null
    })
    expect(tokenView({ state: 'present', length: 0 })).toMatchObject({ lengthText: '—' })
  })

  it('protection 只有显式 unavailable 才闸住提交；null（宿主没这读数）放行让 worker 拒', () => {
    expect(tokenView({ state: 'absent', protection: 'unavailable' }).unavailable).toBe(true)
    expect(tokenView({ state: 'absent', protection: 'os-keyring' }).unavailable).toBe(false)
    expect(tokenView({ state: 'absent', protection: null }).unavailable).toBe(false)
    expect(tokenView({ state: 'absent' }).unavailable).toBe(false)
  })

  it('状态面哪天多回一个含内容的字段，呈现层也不替它把它带进看板', () => {
    // worker 契约是「返回体永不含内容」；这条钉住呈现侧的防御：只挑已知键。
    const view = tokenView({
      state: 'present',
      length: 40,
      protection: 'os-keyring',
      setAt: null,
      token: 'ghp_shouldNeverSurface',
      secretPreview: 'ghp_shouldNeverSurface'
    })
    expect(Object.values(view).some((value) => String(value).includes('shouldNeverSurface'))).toBe(
      false
    )
  })

  it('写后回执同样只有无内容字段（ok/key/protection/length/verified）', () => {
    expect(
      tokenWriteReceipt({
        ok: true,
        key: 'github_token',
        protection: 'os-keyring',
        length: 40,
        verified: true
      })
    ).toEqual({
      lengthText: '40',
      protectionText: 'os-keyring',
      verifiedText: '回读长度一致',
      keyText: 'github_token'
    })
    expect(tokenWriteReceipt({ verified: false })).toMatchObject({ verifiedText: '回读长度不一致' })
    expect(tokenWriteReceipt(null)).toMatchObject({
      lengthText: '—',
      protectionText: '未知',
      verifiedText: '未知',
      keyText: ''
    })
  })

  it('formatTokenSetAt：坏值/空值给空串，让调用方整列省略而不是显示 Invalid Date', () => {
    expect(formatTokenSetAt('')).toBe('')
    expect(formatTokenSetAt(null)).toBe('')
    expect(formatTokenSetAt('昨天下午')).toBe('')
    expect(formatTokenSetAt('2026-13-45T99:99:99.000Z')).toBe('')
  })
})

// ── E1 清除回执（fleet.clearGithubToken 的一个布尔盖不住两种 false）──────────────────
describe('E1 清除回执（fleet.clearGithubToken → 看板文案）', () => {
  it('cleared:true = 已清除，回执只带键名与 protection', () => {
    expect(
      tokenClearReceipt({
        ok: true,
        key: 'github_token',
        cleared: true,
        presentBefore: true,
        confirmedAbsent: true,
        hadSetAt: true,
        setAtCleared: true,
        protection: 'os-keyring'
      })
    ).toEqual({
      outcome: 'cleared',
      label: '已清除',
      ok: true,
      detailText: '宿主删掉了这条键',
      protectionText: 'os-keyring',
      keyText: 'github_token'
    })
  })

  /**
   * 简报点名的红线：键本来不存在时 `cleared` 也是 false，但那是幂等成功，
   * 报成失败会让人以为宿主机上还留着一条凭据（或者反复点清除）。
   */
  it('cleared:false + presentBefore:false = 幂等成功，不算失败', () => {
    const view = tokenClearReceipt({
      ok: true,
      key: 'github_token',
      cleared: false,
      presentBefore: false,
      confirmedAbsent: true,
      hadSetAt: false,
      setAtCleared: true,
      protection: 'os-keyring'
    })
    expect(view).toMatchObject({ outcome: 'noop', ok: true, label: '无需清除' })
    expect(view.detailText).toContain('幂等成功')
  })

  /**
   * §9.1 改的就是这一格的口径：`cleared:false` 单独一条既可能是「本来就没有」也可能是「删了但
   * 没回读到」，老实现拿它当幂等证据，等于替用户宣称这台机器上从来没有过这条凭据。
   */
  it('老契约只有 cleared:false（没给解剖字段）不再虚报幂等', () => {
    const view = tokenClearReceipt({ ok: true, key: 'github_token', cleared: false })
    expect(view).toMatchObject({ outcome: 'unknown', ok: false, label: '清除结果未知' })
    expect(view.detailText).not.toContain('本来就没有')
  })

  it('键本来在、事后没确认没了 = 未确认：绝不借用 cleared:false 说成成功', () => {
    expect(
      tokenClearReceipt({ cleared: false, presentBefore: true, confirmedAbsent: false })
    ).toMatchObject({ outcome: 'unconfirmed', ok: false, label: '未确认清除' })
    expect(
      tokenClearReceipt({ cleared: false, presentBefore: true, confirmedAbsent: null })
    ).toMatchObject({ outcome: 'unconfirmed', ok: false })
  })

  it('事前事后都读不到 = 未知，不拿 false 冒充「本来就没有」', () => {
    expect(
      tokenClearReceipt({ cleared: false, presentBefore: null, confirmedAbsent: null })
    ).toMatchObject({ outcome: 'unknown', ok: false, label: '清除结果未知' })
    expect(tokenClearReceipt(null)).toMatchObject({ outcome: 'unknown', ok: false })
    expect(tokenClearReceipt('not-an-object')).toMatchObject({ outcome: 'unknown' })
    expect(tokenClearReceipt({ cleared: 'false' })).toMatchObject({ outcome: 'unknown' })
  })

  it('setAt 没跟着清掉时回执说破，免得状态面读成「未配置 + 三天前写入」', () => {
    expect(
      tokenClearReceipt({ cleared: true, hadSetAt: true, setAtCleared: false }).detailText
    ).toContain('写入时刻没清掉')
    expect(
      tokenClearReceipt({ cleared: true, hadSetAt: true, setAtCleared: true }).detailText
    ).not.toContain('写入时刻')
  })

  it('返回体哪天多回一个含内容的字段，清除回执也不替它把它带进看板', () => {
    const view = tokenClearReceipt({
      cleared: true,
      presentBefore: true,
      confirmedAbsent: true,
      protection: 'os-keyring',
      key: 'github_token',
      value: 'ghp_shouldNeverSurface',
      removedPreview: 'ghp_shouldNeverSurface'
    })
    expect(Object.values(view).some((v) => String(v).includes('shouldNeverSurface'))).toBe(false)
  })
})

// ── F-702 / F-703：Project → Task → SubTask 树投影（把项目维度搬回看板）──────────

const TREE_PROJECTS = [
  { id: 'p-orca', name: 'orca', active: 2, limit: 3 },
  { id: 'p-web', name: 'web 控制台', active: 1, limit: 2 }
]

/** 迭代展平整棵树（父在前、子紧随），刻意不用递归——深链用例也要能跑。 */
function walkProjects(projects) {
  /** @type {any[]} */
  const nodes = []
  /** @type {any[]} */
  const pending = []
  for (const project of projects) pending.push(...project.roots)
  while (pending.length > 0) {
    const node = pending.shift()
    nodes.push(node)
    for (let i = node.children.length - 1; i >= 0; i -= 1) pending.unshift(node.children[i])
  }
  return nodes
}

const nodeOf = (tree, id) => tree.nodesById.get(id) ?? null
const projectOf = (tree, id) => tree.projects.find((entry) => entry.id === id) ?? null
const idsOf = (nodes) => nodes.map((node) => node.id)
const treeTask = (overrides) => task({ parentTaskId: null, ...overrides })

describe('F-702 projectTree：分组与层级', () => {
  it('项目按 snapshot.projects 顺序成节点，任务按 projectId 归组，counts 是全量口径', () => {
    const tree = projectTree(
      snapshot(
        [
          treeTask({ id: 'T-1' }),
          treeTask({ id: 'T-2', status: 'done', lane: 'done' }),
          treeTask({ id: 'T-9', projectId: 'p-web' })
        ],
        TREE_PROJECTS
      )
    )
    expect(tree.projects.map((entry) => entry.id)).toEqual(['p-orca', 'p-web'])
    expect(tree.projects.map((entry) => entry.name)).toEqual(['orca', 'web 控制台'])
    expect(tree.projects.map((entry) => entry.total)).toEqual([2, 1])
    expect(tree.counts).toEqual({
      all: 3,
      byProject: { 'p-orca': 2, 'p-web': 1 },
      root: 3,
      child: 0,
      orphan: 0,
      self: 0,
      cycle: 0,
      crossProject: 0,
      unknownLineage: 0
    })
    expect(tree.visibleCount).toBe(3)
    expect(tree.nodeCount).toBe(3)
  })

  it('子任务嵌在父任务下（depth 递增），同层按 updatedAt 新→旧、同刻按 id 升序', () => {
    const tree = projectTree(
      snapshot(
        [
          treeTask({ id: 'T-1', updatedAt: '2026-12-07T10:00:00.000Z' }),
          treeTask({ id: 'T-2', parentTaskId: 'T-1', updatedAt: '2026-12-07T11:00:00.000Z' }),
          treeTask({ id: 'T-3', parentTaskId: 'T-1', updatedAt: '2026-12-07T12:00:00.000Z' }),
          treeTask({ id: 'T-4', parentTaskId: 'T-3', updatedAt: '2026-12-07T12:00:00.000Z' })
        ],
        TREE_PROJECTS
      )
    )
    const roots = projectOf(tree, 'p-orca').roots
    expect(idsOf(roots)).toEqual(['T-1'])
    expect(roots[0].depth).toBe(0)
    expect(idsOf(roots[0].children)).toEqual(['T-3', 'T-2'])
    expect(nodeOf(tree, 'T-3').depth).toBe(1)
    expect(nodeOf(tree, 'T-4').depth).toBe(2)
    expect(nodeOf(tree, 'T-4').lineage).toBe(LINEAGE.child)
  })

  it('孙子辈继续下钻，跨层不塌平（Project→Task→SubTask 至少三层可见）', () => {
    const tree = projectTree(
      snapshot(
        [
          treeTask({ id: 'A' }),
          treeTask({ id: 'B', parentTaskId: 'A' }),
          treeTask({ id: 'C', parentTaskId: 'B' })
        ],
        TREE_PROJECTS
      )
    )
    expect(nodeOf(tree, 'C').depth).toBe(2)
    expect(nodeOf(tree, 'B').children.map((node) => node.id)).toEqual(['C'])
  })
})

describe('F-702 projectTree：边界钉死（孤儿 / 自引用 / 成环 / null vs 缺省 / 未知项目）', () => {
  it('父任务不在快照里（已回收 / 已删）→ 子节点按孤儿挂项目根，一张卡都不丢', () => {
    const tree = projectTree(
      snapshot(
        [treeTask({ id: 'T-1', parentTaskId: 'T-gone' }), treeTask({ id: 'T-2' })],
        TREE_PROJECTS
      )
    )
    expect(idsOf(projectOf(tree, 'p-orca').roots)).toEqual(['T-1', 'T-2'])
    expect(nodeOf(tree, 'T-1').lineage).toBe(LINEAGE.orphan)
    expect(nodeOf(tree, 'T-1').claimedParentId).toBe('T-gone')
    expect(nodeOf(tree, 'T-1').lineageNote).toContain('不在快照')
    expect(nodeOf(tree, 'T-1').depth).toBe(0)
    expect(tree.nodeCount).toBe(2)
  })

  it('孤儿进 anomalies 台账（kind + 声称的父），供表头一句「N 条血缘断边」', () => {
    const tree = projectTree(
      snapshot([treeTask({ id: 'T-1', parentTaskId: 'T-gone' })], TREE_PROJECTS)
    )
    expect(tree.anomalies).toEqual([
      { taskId: 'T-1', projectId: 'p-orca', kind: LINEAGE.orphan, claimedParentId: 'T-gone' }
    ])
    expect(tree.counts.orphan).toBe(1)
  })

  it('自引用（parentTaskId === id）→ 断边按根处理，children 不含自己', () => {
    const tree = projectTree(
      snapshot([treeTask({ id: 'T-1', parentTaskId: 'T-1' })], TREE_PROJECTS)
    )
    expect(idsOf(projectOf(tree, 'p-orca').roots)).toEqual(['T-1'])
    expect(nodeOf(tree, 'T-1').children).toEqual([])
    expect(nodeOf(tree, 'T-1').lineage).toBe(LINEAGE.self)
    expect(nodeOf(tree, 'T-1').lineageNote).toContain('自引用')
    expect(tree.counts.self).toBe(1)
  })

  it('两节点成环 A→B→A：恰好断一条边，两条卡都在，depth 有限', () => {
    const tree = projectTree(
      snapshot(
        [
          treeTask({ id: 'T-a', parentTaskId: 'T-b' }),
          treeTask({ id: 'T-b', parentTaskId: 'T-a' })
        ],
        TREE_PROJECTS
      )
    )
    expect(projectOf(tree, 'p-orca').roots).toHaveLength(1)
    expect(nodeOf(tree, 'T-a').children.length + nodeOf(tree, 'T-b').children.length).toBe(1)
    expect(tree.counts.cycle).toBe(1)
    expect(tree.nodeCount).toBe(2)
    const cut = nodeOf(tree, 'T-a').lineage === LINEAGE.cycle ? 'T-a' : 'T-b'
    expect(nodeOf(tree, cut).lineage).toBe(LINEAGE.cycle)
    expect(nodeOf(tree, cut).lineageNote).toContain('成环')
  })

  it('长环（8 节点首尾相连）也只断一条边，且不递归爆栈', () => {
    const chain = Array.from({ length: 8 }, (_, i) =>
      treeTask({ id: `C-${i}`, parentTaskId: `C-${(i + 1) % 8}` })
    )
    const tree = projectTree(snapshot(chain, TREE_PROJECTS))
    expect(tree.counts.cycle).toBe(1)
    expect(tree.nodeCount).toBe(8)
    const nodes = walkProjects(tree.projects)
    expect(nodes).toHaveLength(8)
    expect(Math.max(...nodes.map((node) => node.depth))).toBeLessThan(8)
  })

  it('深链 5000 层（无环）也不爆栈：迭代实现，depth 一路加到底、一张卡不丢', () => {
    const chain = Array.from({ length: 5000 }, (_, i) =>
      treeTask({ id: `D-${i}`, title: `链 ${i}`, parentTaskId: i === 0 ? null : `D-${i - 1}` })
    )
    const tree = projectTree(snapshot(chain, [{ id: 'p-orca', name: 'orca' }]))
    expect(projectOf(tree, 'p-orca').roots).toHaveLength(1)
    expect(tree.nodeCount).toBe(5000)
    expect(nodeOf(tree, 'D-4999').depth).toBe(4999)
  })

  it('parentTaskId 缺省（老库没这列）= 血缘未知，不许当成「已确认的根」', () => {
    const tree = projectTree(
      snapshot([{ id: 'T-1', title: '老库任务', projectId: 'p-orca' }], TREE_PROJECTS)
    )
    expect(nodeOf(tree, 'T-1').lineage).toBe(LINEAGE.unknown)
    expect(nodeOf(tree, 'T-1').lineageNote).toContain('血缘未投影')
    expect(tree.counts.unknownLineage).toBe(1)
    expect(tree.counts.root).toBe(0)
  })

  it('parentTaskId = null（有父列、确认无父）= 真根，与缺省分得开', () => {
    const tree = projectTree(
      snapshot(
        [
          treeTask({ id: 'T-1', parentTaskId: null }),
          { id: 'T-2', title: '老库', projectId: 'p-orca' }
        ],
        TREE_PROJECTS
      )
    )
    expect(nodeOf(tree, 'T-1').lineage).toBe(LINEAGE.root)
    expect(nodeOf(tree, 'T-2').lineage).toBe(LINEAGE.unknown)
    expect(tree.counts).toMatchObject({ all: 2, root: 1, unknownLineage: 1 })
  })

  it('hasParentColumn 分清 null / 缺省 / 显式 undefined', () => {
    expect(hasParentColumn({ id: 'T-1', parentTaskId: null })).toBe(true)
    expect(hasParentColumn({ id: 'T-1' })).toBe(false)
    expect(hasParentColumn({ id: 'T-1', parentTaskId: undefined })).toBe(false)
    expect(hasParentColumn({ id: 'T-1', parentTaskId: 'T-0' })).toBe(true)
    expect(hasParentColumn(null)).toBe(false)
  })

  it('脏值（父列在、值既不是串也不是 null）按血缘未知，不冒充确认过的根', () => {
    const tree = projectTree(snapshot([treeTask({ id: 'T-1', parentTaskId: 7 })], TREE_PROJECTS))
    expect(nodeOf(tree, 'T-1').lineage).toBe(LINEAGE.unknown)
    expect(nodeOf(tree, 'T-1').children).toEqual([])
  })

  it('projectId 在 projects[] 里查不到 → 仍出项目节点，显示名兜底用 projectId', () => {
    const tree = projectTree(
      snapshot([treeTask({ id: 'T-1', projectId: 'p-ghost' })], TREE_PROJECTS)
    )
    const ghost = projectOf(tree, 'p-ghost')
    expect(ghost).not.toBeNull()
    expect(ghost.name).toBe('p-ghost')
    expect(ghost.known).toBe(false)
    expect(idsOf(ghost.roots)).toEqual(['T-1'])
    expect(tree.counts.all).toBe(1)
  })

  it('projectId 缺省 / 空串 → 落进未归项目合成桶，卡不丢', () => {
    const tree = projectTree(
      snapshot(
        [treeTask({ id: 'T-1', projectId: '' }), treeTask({ id: 'T-2', projectId: undefined })],
        TREE_PROJECTS
      )
    )
    const bucket = projectOf(tree, NO_PROJECT_ID)
    expect(bucket.name).toBe('未归项目')
    expect(bucket.known).toBe(false)
    expect(idsOf(bucket.roots).sort()).toEqual(['T-1', 'T-2'])
    expect(tree.nodeCount).toBe(2)
  })

  it('未知项目节点排在 projects[] 已知项目之后（顺序稳定，不闪）', () => {
    const tree = projectTree(
      snapshot(
        [
          treeTask({ id: 'T-1', projectId: 'p-ghost' }),
          treeTask({ id: 'T-2', projectId: 'p-web' })
        ],
        TREE_PROJECTS
      )
    )
    expect(tree.projects.map((entry) => entry.id)).toEqual(['p-orca', 'p-web', 'p-ghost'])
  })

  it('跨项目父子：子留在自己项目的根上并标 cross，既不挪卡也不双计', () => {
    const tree = projectTree(
      snapshot(
        [treeTask({ id: 'T-1' }), treeTask({ id: 'T-2', projectId: 'p-web', parentTaskId: 'T-1' })],
        TREE_PROJECTS
      )
    )
    expect(idsOf(projectOf(tree, 'p-web').roots)).toEqual(['T-2'])
    expect(nodeOf(tree, 'T-2').lineage).toBe(LINEAGE.cross)
    expect(nodeOf(tree, 'T-2').lineageNote).toContain('别的项目')
    expect(nodeOf(tree, 'T-1').children).toEqual([])
    expect(tree.counts.crossProject).toBe(1)
    expect(tree.nodeCount).toBe(2)
    expect(tree.visibleCount).toBe(2)
  })

  it('空快照 / 非数组 tasks / 数组里的 null 都不抛，节点数与卡数对得上', () => {
    expect(projectTree(null).projects).toEqual([])
    expect(projectTree({ tasks: null }).counts.all).toBe(0)
    const withNulls = projectTree(
      snapshot([treeTask({ id: 'T-1' }), null, undefined], TREE_PROJECTS)
    )
    expect(withNulls.nodeCount).toBe(1)
    expect(withNulls.counts.all).toBe(3)
  })
})

describe('F-702 projectTree：dependsOn 只呈现不门控', () => {
  const deps = [
    treeTask({ id: 'T-1', status: 'done', lane: 'done' }),
    treeTask({ id: 'T-2', status: 'failed', lane: 'done' }),
    treeTask({ id: 'T-3', status: 'queued', lane: 'queued', dependsOn: ['T-1', 'T-2'] }),
    treeTask({
      id: 'T-4',
      projectId: 'p-web',
      status: 'queued',
      lane: 'queued',
      dependsOn: ['T-ghost']
    })
  ]

  it('上游 failed / 不在快照时，子节点照旧渲染（看板不替调度器藏卡）', () => {
    const tree = projectTree(snapshot(deps, TREE_PROJECTS))
    expect(nodeOf(tree, 'T-3')).not.toBeNull()
    expect(nodeOf(tree, 'T-3').matched).toBe(true)
    expect(nodeOf(tree, 'T-4').matched).toBe(true)
    expect(tree.nodeCount).toBe(4)
  })

  it('徽标口径直接复用 dependencyView（与卡片、调度器同一把尺）', () => {
    const tree = projectTree(snapshot(deps, TREE_PROJECTS))
    const statusById = statusIndexById(deps)
    expect(nodeOf(tree, 'T-3').dep.badge).toBe(dependencyView(deps[2], statusById).badge)
    expect(nodeOf(tree, 'T-3').dep.ok).toBe(false)
    expect(nodeOf(tree, 'T-4').dep.badge).toContain('依赖')
  })

  it('edges 列出每条依赖边（含跨项目、含快照外的上游），带 satisfied', () => {
    const tree = projectTree(snapshot(deps, TREE_PROJECTS))
    expect(tree.edges).toEqual([
      {
        from: 'T-3',
        to: 'T-1',
        fromProject: 'p-orca',
        toProject: 'p-orca',
        status: 'done',
        satisfied: true
      },
      {
        from: 'T-3',
        to: 'T-2',
        fromProject: 'p-orca',
        toProject: 'p-orca',
        status: 'failed',
        satisfied: false
      },
      {
        from: 'T-4',
        to: 'T-ghost',
        fromProject: 'p-web',
        toProject: null,
        status: null,
        satisfied: false
      }
    ])
  })
})

describe('F-703 projectTree：筛选叠加与计数口径', () => {
  const mixed = [
    treeTask({
      id: 'T-1',
      title: '事件丢失',
      branch: 'agent/T-1',
      status: 'running',
      lane: 'running'
    }),
    treeTask({
      id: 'T-2',
      title: '文件链接',
      branch: 'agent/T-2',
      parentTaskId: 'T-1',
      status: 'wait_review',
      lane: 'review'
    }),
    treeTask({
      id: 'T-3',
      title: '事件重放',
      branch: 'agent/T-3',
      status: 'queued',
      lane: 'queued'
    }),
    treeTask({ id: 'W-1', title: 'web 事件', projectId: 'p-web', status: 'done', lane: 'done' })
  ]
  const base = () => snapshot(mixed, TREE_PROJECTS)

  it('项目筛选：只看某项目时别的项目节点整片不出，但 counts 保持全量', () => {
    const tree = projectTree(base(), { ...EMPTY_FILTER, projectId: 'p-web' })
    expect(tree.projects.map((entry) => entry.id)).toEqual(['p-web'])
    expect(tree.counts).toMatchObject({ all: 4, byProject: { 'p-orca': 3, 'p-web': 1 } })
    expect(tree.visibleCount).toBe(1)
  })

  it('ALL_PROJECTS / 空串 / 缺省 / 空白 / null 都是「不过滤项目」', () => {
    for (const projectId of [ALL_PROJECTS, '', undefined, '   ', null]) {
      expect(projectTree(base(), { projectId }).visibleCount).toBe(4)
    }
  })

  it('matchesProjectFilter / projectBucketOf 的边界', () => {
    expect(projectBucketOf(treeTask({ projectId: ' p-x ' }))).toBe('p-x')
    expect(projectBucketOf(treeTask({ projectId: '' }))).toBe(NO_PROJECT_ID)
    expect(matchesProjectFilter(treeTask({ projectId: 'p-web' }), { projectId: 'p-web' })).toBe(
      true
    )
    expect(matchesProjectFilter(treeTask({ projectId: 'p-web' }), { projectId: 'p-orca' })).toBe(
      false
    )
    expect(matchesProjectFilter(treeTask({ projectId: '' }), { projectId: NO_PROJECT_ID })).toBe(
      true
    )
    expect(matchesProjectFilter(treeTask({ projectId: 'p-web' }), {})).toBe(true)
  })

  it('项目 × lane × query 三个维度可叠加，且与判定顺序无关', () => {
    const byProjectThenLane = projectTree(base(), {
      projectId: 'p-orca',
      lanes: ['running', 'review'],
      query: '事件'
    })
    const byQueryThenProject = projectTree(base(), {
      query: '事件',
      lanes: ['review', 'running'],
      projectId: 'p-orca'
    })
    expect(byProjectThenLane.visibleCount).toBe(1)
    expect(byQueryThenProject.visibleCount).toBe(1)
    expect(nodeOf(byProjectThenLane, 'T-1').matched).toBe(true)
    expect(nodeOf(byProjectThenLane, 'T-2').matched).toBe(false)
  })

  it('父被筛掉、子命中 → 父作为上下文节点留下（context=true），子不丢', () => {
    const tree = projectTree(base(), { ...EMPTY_FILTER, lanes: ['review'] })
    expect(nodeOf(tree, 'T-2').matched).toBe(true)
    expect(nodeOf(tree, 'T-2').visible).toBe(true)
    expect(nodeOf(tree, 'T-1').matched).toBe(false)
    expect(nodeOf(tree, 'T-1').visible).toBe(true)
    expect(nodeOf(tree, 'T-1').context).toBe(true)
    expect(nodeOf(tree, 'T-3').visible).toBe(false)
    expect(tree.visibleCount).toBe(1)
    expect(tree.contextCount).toBe(1)
    expect(projectOf(tree, 'p-orca').matchedCount).toBe(1)
    expect(projectOf(tree, 'p-orca').total).toBe(3)
  })

  it('整棵子树都不命中 → 项目节点 matchedCount=0，节点仍在（筛选器不许把项目变没）', () => {
    const tree = projectTree(base(), { ...EMPTY_FILTER, query: 'zzz-不存在' })
    expect(tree.visibleCount).toBe(0)
    expect(tree.projects.map((entry) => entry.matchedCount)).toEqual([0, 0])
    expect(tree.projects.map((entry) => entry.total)).toEqual([3, 1])
    expect(walkProjects(tree.projects)).toEqual([])
  })

  it('counts 不受筛选影响：同一份快照带筛选与不带筛选的 counts 完全一致', () => {
    const plain = projectTree(base())
    const filtered = projectTree(base(), {
      projectId: 'p-orca',
      lanes: ['queued'],
      query: '重放'
    })
    expect(filtered.counts).toEqual(plain.counts)
    expect(filtered.visibleCount).toBe(1)
  })

  it('revision 透传，供板面判断数据新旧', () => {
    expect(projectTree({ revision: 42, tasks: [], projects: [] }).revision).toBe(42)
  })
})

describe('F-703 treeRows：展平与折叠（纯函数，UI 只做 DOM）', () => {
  const nested = snapshot(
    [
      treeTask({ id: 'T-1', title: '根任务' }),
      treeTask({ id: 'T-2', title: '中间任务', parentTaskId: 'T-1' }),
      treeTask({ id: 'T-3', title: '叶子任务', parentTaskId: 'T-2' }),
      treeTask({ id: 'T-4', title: '另一个根' }),
      treeTask({ id: 'W-1', projectId: 'p-web', title: 'web 任务' })
    ],
    TREE_PROJECTS
  )

  it('行序：项目 → 根 → 子（深度优先，父永远在子前面），depth 带缩进', () => {
    const rows = treeRows(projectTree(nested))
    expect(rows.filter((row) => row.kind === 'project').map((row) => row.project.id)).toEqual([
      'p-orca',
      'p-web'
    ])
    const taskRows = rows.filter((row) => row.kind === 'task')
    expect(idsOf(taskRows.map((row) => row.node))).toEqual(['T-1', 'T-2', 'T-3', 'T-4', 'W-1'])
    expect(taskRows.map((row) => row.depth)).toEqual([1, 2, 3, 1, 1])
    expect(taskRows[0].hasChildren).toBe(true)
    expect(taskRows[3].hasChildren).toBe(false)
  })

  it('折叠任务只藏子树、折叠项目只藏该项目的行；计数一律不动（折叠是呈现，不是筛选）', () => {
    const tree = projectTree(nested)
    const rows = treeRows(tree, { projects: [], tasks: ['T-2'] })
    expect(idsOf(rows.filter((row) => row.kind === 'task').map((row) => row.node))).toEqual([
      'T-1',
      'T-2',
      'T-4',
      'W-1'
    ])
    expect(rows.find((row) => row.node?.id === 'T-2').collapsed).toBe(true)
    const collapsedProject = treeRows(tree, { projects: ['p-orca'], tasks: [] })
    expect(
      idsOf(collapsedProject.filter((row) => row.kind === 'task').map((row) => row.node))
    ).toEqual(['W-1'])
    expect(collapsedProject[0].collapsed).toBe(true)
    expect(treeRows(tree, { projects: ['p-orca'], tasks: ['T-2'] })).not.toHaveLength(rows.length)
  })

  it('上下文行也出来（父被 query 筛掉时给一行，好让命中的子看得见血缘）', () => {
    const hit = projectTree(nested, { ...EMPTY_FILTER, query: '叶子' })
    const rows = treeRows(hit)
    expect(hit.visibleCount).toBe(1)
    expect(hit.contextCount).toBe(2)
    expect(rows.filter((row) => row.kind === 'task' && row.context === true)).toHaveLength(2)
    expect(idsOf(rows.filter((row) => row.kind === 'task').map((row) => row.node))).toEqual([
      'T-1',
      'T-2',
      'T-3'
    ])
  })

  it('命中节点一个不漏：rows 的 matched 行数 === visibleCount', () => {
    for (const filter of [
      EMPTY_FILTER,
      { ...EMPTY_FILTER, query: 'T' },
      { ...EMPTY_FILTER, projectId: 'p-orca' },
      { ...EMPTY_FILTER, lanes: ['review'] },
      { projectId: 'p-web', lanes: ['done'], query: 'web' }
    ]) {
      const tree = projectTree(nested, filter)
      const rows = treeRows(tree)
      expect(rows.filter((row) => row.kind === 'task' && row.matched === true)).toHaveLength(
        tree.visibleCount
      )
    }
  })
})
