/**
 * src/mini-projection.mjs 回归（F-504 右栏迷你面板投影）。
 * 全部硬编码期望值：计数口径 / 名额口径 / 行序 / 文案一改就红（用户硬性要求：每个新能力配
 * fail-on-revert 测试）。fixture 用与 editor/board.test.tsx 同一类形状（shared/fleet-protocol.mjs
 * 的 TaskView），并额外断言与 projectBoard（board 的投影）计数一致——面板和地图不可能各算一套。
 */
import { describe, expect, it } from 'vitest'
import { projectBoard } from '../editor/board-projection.mjs'
import {
  ATTENTION_STATUSES,
  MINI_CLEANUP_LIMIT,
  MINI_TASK_LIMIT,
  cleanupHint,
  cleanupHints,
  headerBadge,
  miniCapacity,
  miniCounts,
  miniRows,
  miniView,
  toneForStatus
} from './mini-projection.mjs'

function task(overrides = {}) {
  return {
    id: 'T-1',
    title: 'terminal.read 增量游标',
    status: 'running',
    lane: 'running',
    projectId: 'p-orca',
    agentKind: 'qoder',
    base: 'main',
    branch: 'agent/T-1',
    worktreeName: 'agent-T-1',
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:12:00.000Z',
    elapsedMs: 732000,
    timeoutSec: 1800,
    usage: { turns: 24, tokens: 183000 },
    needsYou: null,
    review: null,
    lastEvent: null,
    unseen: false,
    ...overrides
  }
}

/** 一条覆盖全部 lane 的快照：需要你 2（pending_approval + paused）、待审 1、运行中 1、排队 1、完成 2。 */
const SNAPSHOT = {
  revision: 42,
  tasks: [
    task({
      id: 'T-31',
      title: '待确认的新任务',
      status: 'pending_approval',
      lane: 'needs_you',
      branch: 'agent/T-31',
      worktreeName: 'agent-T-31',
      updatedAt: '2026-12-07T10:05:00.000Z',
      unseen: true,
      elapsedMs: 0
    }),
    task({
      id: 'T-33',
      title: '暂停等答复',
      status: 'paused',
      lane: 'needs_you',
      branch: null,
      worktreeName: null,
      updatedAt: '2026-12-07T09:00:00.000Z',
      unseen: false
    }),
    task({
      id: 'T-30',
      title: '修 #20832 事件丢失',
      status: 'wait_review',
      lane: 'review',
      branch: 'agent/T-30',
      updatedAt: '2026-12-07T10:11:00.000Z',
      unseen: true,
      review: { diffStat: '+12 −3', prUrl: null }
    }),
    task({
      id: 'T-32',
      title: '护栏黑名单',
      status: 'running',
      lane: 'running',
      updatedAt: '2026-12-07T10:12:00.000Z'
    }),
    task({
      id: 'T-34',
      title: '成本护栏',
      status: 'queued',
      lane: 'queued',
      elapsedMs: 0,
      updatedAt: '2026-12-07T10:01:00.000Z'
    }),
    task({
      id: 'T-28',
      title: '补 plugin 文档示例',
      status: 'done',
      lane: 'done',
      elapsedMs: 3900000,
      updatedAt: '2026-12-07T08:30:00.000Z'
    }),
    task({
      id: 'T-29',
      title: '无头 CLI 权限模式',
      status: 'failed',
      lane: 'done',
      elapsedMs: 60000,
      updatedAt: '2026-12-07T08:20:00.000Z'
    })
  ],
  projects: [{ id: 'p-orca', name: 'orca', active: 3, limit: 3 }]
}

describe('miniCounts：面板计数与 board 同口径', () => {
  it('按 lane 计数，attention = 需要你 + 待审', () => {
    const counts = miniCounts(SNAPSHOT)
    expect(counts).toMatchObject({
      all: 7,
      needs_you: 2,
      review: 1,
      running: 1,
      queued: 1,
      done: 2,
      attention: 3,
      failed: 1,
      unseen: 2,
      recyclable: 2
    })
  })

  it('lane 计数逐项等于 projectBoard 的 counts（面板与地图不可能两套口径）', () => {
    const counts = miniCounts(SNAPSHOT)
    const board = projectBoard(SNAPSHOT)
    expect(counts.needs_you).toBe(board.counts.needs_you)
    expect(counts.review).toBe(board.counts.review)
    expect(counts.running).toBe(board.counts.running)
    expect(counts.queued).toBe(board.counts.queued)
    expect(counts.done).toBe(board.counts.done)
    expect(counts.all).toBe(board.counts.all)
  })

  it('缺 tasks / 非数组时全 0，不抛', () => {
    expect(miniCounts()).toMatchObject({
      all: 0,
      needs_you: 0,
      review: 0,
      running: 0,
      queued: 0,
      attention: 0,
      failed: 0,
      unseen: 0,
      recyclable: 0
    })
    expect(miniCounts({ tasks: 'nope' }).all).toBe(0)
  })

  it('wait_review 占并发名额（SLOT_STATUSES 口径）', () => {
    expect(ATTENTION_STATUSES).toEqual(['pending_approval', 'paused', 'wait_review'])
  })
})

describe('miniCapacity：运行中 n / 名额 N（F-505 同一条文案）', () => {
  it('used = running + wait_review；cap = Σ 项目 limit（无 globalCap 时）', () => {
    expect(miniCapacity(SNAPSHOT)).toEqual({
      used: 2,
      cap: 3,
      capSource: 'projects',
      label: '运行中 2 / 名额 3'
    })
  })

  it('globalCap 压低名额时标 global', () => {
    const snapshot = { ...SNAPSHOT, globalCap: 1 }
    expect(miniCapacity(snapshot)).toEqual({
      used: 2,
      cap: 1,
      capSource: 'global',
      label: '运行中 2 / 名额 1'
    })
  })

  it('globalCap 非法（0 / 负数 / 非数）退回 Σ 项目 limit', () => {
    for (const globalCap of [0, -3, 'eight', Number.NaN]) {
      expect(miniCapacity({ ...SNAPSHOT, globalCap }).cap).toBe(3)
      expect(miniCapacity({ ...SNAPSHOT, globalCap }).capSource).toBe('projects')
    }
  })

  it('没有项目时 cap 0，label 仍是完整句子（状态栏 text ≤64 字符）', () => {
    const capacity = miniCapacity({ tasks: [], projects: [] })
    expect(capacity).toEqual({ used: 0, cap: 0, capSource: 'projects', label: '运行中 0 / 名额 0' })
    expect(capacity.label.length).toBeLessThanOrEqual(64)
  })
})

describe('headerBadge：有待审就告警（F-504 头部 + F-505 变色同源）', () => {
  it('有需要你/待审 → warning + 合计条数', () => {
    expect(headerBadge(SNAPSHOT)).toEqual({ tone: 'warning', text: '3 需要处理', attention: 3 })
  })

  it('只剩运行中 → accent', () => {
    const snapshot = {
      ...SNAPSHOT,
      tasks: [task({ id: 'T-9', status: 'running', lane: 'running' })]
    }
    expect(headerBadge(snapshot)).toEqual({ tone: 'accent', text: '1 运行中', attention: 0 })
  })

  it('空队列 / 缺省快照 → neutral 空闲', () => {
    expect(headerBadge({ tasks: [], projects: [] })).toEqual({
      tone: 'neutral',
      text: '空闲',
      attention: 0
    })
    expect(headerBadge().tone).toBe('neutral')
  })
})

describe('toneForStatus：状态 → Badge tone', () => {
  it('需要人的三态 warning，done success，failed danger，未知 neutral', () => {
    expect(toneForStatus('pending_approval')).toBe('warning')
    expect(toneForStatus('paused')).toBe('warning')
    expect(toneForStatus('wait_review')).toBe('warning')
    expect(toneForStatus('running')).toBe('accent')
    expect(toneForStatus('queued')).toBe('neutral')
    expect(toneForStatus('done')).toBe('success')
    expect(toneForStatus('failed')).toBe('danger')
    expect(toneForStatus('brand_new_status')).toBe('neutral')
    expect(toneForStatus(undefined)).toBe('neutral')
  })
})

describe('miniRows：紧急度优先 + 前若干条（F-504「前若干任务」）', () => {
  it('行序 needs_you → review → running → queued → done', () => {
    const rows = miniRows(SNAPSHOT, { limit: 20 })
    expect(rows.map((row) => row.id)).toEqual([
      'T-31',
      'T-33',
      'T-30',
      'T-32',
      'T-34',
      'T-28',
      'T-29'
    ])
  })

  it('同一 lane 内 updatedAt 新→旧（T-31 10:05 在 T-33 09:00 前）', () => {
    const rows = miniRows(SNAPSHOT, { limit: 20 })
    expect(rows[0].lane).toBe('needs_you')
    expect(rows[1].lane).toBe('needs_you')
    expect(rows[0].updatedAt > rows[1].updatedAt).toBe(true)
  })

  it('默认只出 MINI_TASK_LIMIT 条，行字段是面板可直接渲染的成品', () => {
    expect(MINI_TASK_LIMIT).toBe(6)
    const rows = miniRows(SNAPSHOT)
    expect(rows.length).toBe(6)
    expect(rows[0]).toEqual({
      id: 'T-31',
      title: '待确认的新任务',
      status: 'pending_approval',
      lane: 'needs_you',
      laneTitle: '需要你',
      label: '待确认',
      tone: 'warning',
      // 没跑过 = elapsedMs 0 → board 的 formatElapsed 口径是 '0s'（不是 '—'：'—' 只给非法值）。
      elapsed: '0s',
      updatedAt: '2026-12-07T10:05:00.000Z',
      unseen: true,
      attention: true,
      paneKey: null,
      branch: 'agent/T-31'
    })
  })

  it('paneKey 进模型（有终端才允许面板挂聚焦动作）；时长走 board 的 formatElapsed 口径', () => {
    const rows = miniRows({
      ...SNAPSHOT,
      tasks: [task({ id: 'T-7', elapsedMs: 732000, paneKey: 'term-7' })]
    })
    expect(rows[0].paneKey).toBe('term-7')
    expect(rows[0].elapsed).toBe('12m')
  })

  it('缺 title 回落 id；缺 updatedAt/elapsedMs 不抛', () => {
    const rows = miniRows({ tasks: [{ id: 'T-2', status: 'queued' }], projects: [] })
    expect(rows[0].title).toBe('T-2')
    expect(rows[0].elapsed).toBe('0s')
    expect(
      miniRows({ tasks: [{ id: 'T-3', status: 'queued', elapsedMs: -5 }], projects: [] })[0].elapsed
    ).toBe('—')
    expect(rows[0].lane).toBe('queued')
  })
})

describe('cleanupHint / cleanupHints：worktree 回收提示（F-405 提示层）', () => {
  // F-758 §0.1：旧文案那句「上游 workspace.remove 未开放给插件」是错的——shared/fleet-protocol.mjs
  // 早已开放 fleet.recycle（本插件唯一的破坏性请求面）。侧栏仍只做提示、不自动回收，别把原因写错。
  it('done 带 worktree 与分支 → 指明删哪个、为什么这里不自动删', () => {
    expect(
      cleanupHint(
        task({ id: 'T-28', status: 'done', worktreeName: 'agent-T-28', branch: 'agent/T-28' })
      )
    ).toBe(
      'T-28 已结束：手动删除工作区 agent-T-28（分支 agent/T-28）（回收走 fleet.recycle 或手删目录，侧栏只做提示、不自动回收）'
    )
  })

  it('failed 只有分支时也提示（驳回保留分支，F-404）', () => {
    expect(
      cleanupHint(task({ id: 'T-29', status: 'failed', worktreeName: null, branch: 'agent/T-29' }))
    ).toBe(
      'T-29 已结束：手动删除工作区 agent/T-29（回收走 fleet.recycle 或手删目录，侧栏只做提示、不自动回收）'
    )
  })

  it('未结束 / 无 worktree 线索 / 缺参 → null（不给噪音）', () => {
    expect(cleanupHint(task({ status: 'running' }))).toBeNull()
    expect(cleanupHint(task({ status: 'wait_review' }))).toBeNull()
    expect(cleanupHint(task({ status: 'done', worktreeName: null, branch: null }))).toBeNull()
    expect(cleanupHint(null)).toBeNull()
    expect(cleanupHint(undefined)).toBeNull()
  })

  it('汇总计数 + 默认只列 MINI_CLEANUP_LIMIT 条', () => {
    expect(MINI_CLEANUP_LIMIT).toBe(3)
    const summary = cleanupHints(SNAPSHOT)
    expect(summary.count).toBe(2)
    expect(summary.shown).toBe(2)
    expect(summary.items.map((item) => item.id)).toEqual(['T-28', 'T-29'])
    const many = cleanupHints({
      tasks: Array.from({ length: 5 }, (_, index) =>
        task({
          id: `T-${index}`,
          status: 'done',
          worktreeName: `wt-${index}`,
          branch: `agent/T-${index}`
        })
      )
    })
    expect(many).toMatchObject({ count: 5, shown: 3 })
    expect(many.items.length).toBe(3)
  })

  it('空快照 → 0 条，不抛', () => {
    expect(cleanupHints()).toEqual({ count: 0, shown: 0, items: [] })
  })
})

describe('miniView：面板一次取全的视图模型', () => {
  it('未就绪（null）时空态 + stale，供面板显示「正在连接」', () => {
    const view = miniView(null)
    expect(view.ready).toBe(false)
    expect(view.stale).toBe(true)
    expect(view.rows).toEqual([])
    expect(view.revision).toBe(0)
    expect(view.badge).toEqual({ tone: 'neutral', text: '空闲', attention: 0 })
    expect(view.capacity.label).toBe('运行中 0 / 名额 0')
    expect(view.cleanup.count).toBe(0)
  })

  it('有快照时带 revision / rest / 计数字段齐全', () => {
    const view = miniView(SNAPSHOT)
    expect(view).toMatchObject({
      ready: true,
      stale: false,
      revision: 42,
      attention: 3,
      review: 1,
      running: 1,
      queued: 1,
      failed: 1,
      unseen: 2,
      recyclable: 2,
      rest: 1
    })
    expect(view.rows.length).toBe(MINI_TASK_LIMIT)
    expect(view.badge.tone).toBe('warning')
  })

  it('任务数不超过 limit 时 rest = 0', () => {
    expect(miniView({ tasks: [task()], projects: [] }).rest).toBe(0)
  })
})
