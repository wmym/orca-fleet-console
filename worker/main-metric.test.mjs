// D13：fleet.reportMetric 的 worker 侧行为——合法输入写一条 board.metric 审计，非法输入被拒绝且不写。
// D41：补上界/整数校验（脏数据不入库）、surface 字段、append-only 重复上报与「不属于任何 task 的观测
// 走 listAudits() 全量通道」这条取数口径。
// D42：上限从 60000 收到 10000（挡真机 46760ms 那类挂起间隔），越界值改记 board.metric.rejected 观测。
// 接线用真 activate + 内存 store；scheduler 模块用不存在的 URL 走降级路径，避免依赖并行目录进度。

import { describe, expect, it, vi } from 'vitest'

import activate, { createInMemoryFleetStore } from './main.mjs'
import { REQUESTS } from '../shared/fleet-protocol.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/** 最小 fake orca：worker/main.mjs 接线所需的 host/panels/events/storage/secrets。 */
function fakeOrca() {
  const handlers = new Map()
  return {
    handlers,
    orca: {
      host: {
        call: vi.fn(async (method) => {
          if (method === 'workspace.list') return { workspaces: [], truncated: false }
          if (method === 'agents.list') return { agents: [] }
          return {}
        }),
        has: vi.fn(() => true)
      },
      panels: {
        handle: vi.fn((name, handler) => handlers.set(name, handler)),
        post: vi.fn()
      },
      events: { on: vi.fn() },
      storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), keys: vi.fn(), onDidChange: vi.fn() },
      secrets: { get: vi.fn(async () => null), set: vi.fn(), delete: vi.fn() }
    }
  }
}

async function boot() {
  const store = createInMemoryFleetStore()
  const fake = fakeOrca()
  const ctx = await activate(fake.orca, {
    store,
    schedulerModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000
  })
  return {
    ctx,
    store,
    handler: fake.handlers.get(REQUESTS.reportMetric),
    boardMetrics: () => store.__audits().filter((entry) => entry.kind === 'board.metric'),
    rejectedMetrics: () =>
      store.__audits().filter((entry) => entry.kind === 'board.metric.rejected')
  }
}

describe('D13 fleet.reportMetric 上报', () => {
  it('合法输入：写一条 board.metric 审计（detail 含 name/ms/surface）并回 { ok: true }', async () => {
    const { ctx, handler, boardMetrics } = await boot()
    try {
      expect(handler).toBeTypeOf('function')
      await expect(handler({ name: 'first-frame-ms', ms: 42 })).resolves.toEqual({ ok: true })
      await expect(handler({ name: 'first-data-frame-ms', ms: 0 })).resolves.toEqual({ ok: true })
      expect(boardMetrics()).toEqual([
        expect.objectContaining({
          kind: 'board.metric',
          detail: { name: 'first-frame-ms', ms: 42, surface: 'editor' }
        }),
        expect.objectContaining({
          kind: 'board.metric',
          detail: { name: 'first-data-frame-ms', ms: 0, surface: 'editor' }
        })
      ])
    } finally {
      ctx.observer.stop()
    }
  })

  it('非法 name 被拒绝且不写审计', async () => {
    const { ctx, handler, boardMetrics } = await boot()
    try {
      await expect(handler({ name: 'first-paint-ms', ms: 10 })).rejects.toThrow(/name/)
      await expect(handler({ ms: 10 })).rejects.toThrow(/name/)
      expect(boardMetrics()).toHaveLength(0)
    } finally {
      ctx.observer.stop()
    }
  })

  it('非法 ms（负数/非有限/非数字/非整数/缺失）被拒绝且不写审计', async () => {
    const { ctx, handler, boardMetrics } = await boot()
    try {
      for (const ms of [
        -1,
        -0.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        '10',
        true,
        {},
        42.5,
        undefined
      ]) {
        await expect(handler({ name: 'first-frame-ms', ms })).rejects.toThrow(/ms/)
      }
      expect(boardMetrics()).toHaveLength(0)
    } finally {
      ctx.observer.stop()
    }
  })

  it('D42 上限口径：恰好 10000ms 入账，10001ms 不入账（边界两侧都查）', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      await expect(handler({ name: 'first-frame-ms', ms: 10_000 })).resolves.toEqual({ ok: true })
      expect(boardMetrics().map((row) => row.detail)).toEqual([
        { name: 'first-frame-ms', ms: 10_000, surface: 'editor' }
      ])
      expect(rejectedMetrics()).toHaveLength(0)

      await expect(handler({ name: 'first-frame-ms', ms: 10_001 })).rejects.toThrow(/10000/)
      expect(boardMetrics()).toHaveLength(1)
      expect(rejectedMetrics()).toHaveLength(1)
    } finally {
      ctx.observer.stop()
    }
  })

  it('D42 真机脏样本 46760/46761：不写 board.metric，改记可复核的拒绝观测', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      await expect(handler({ name: 'first-frame-ms', ms: 46_760 })).rejects.toThrow(/超过渲染上限/)
      await expect(handler({ name: 'first-data-frame-ms', ms: 46_761 })).rejects.toThrow(
        /超过渲染上限/
      )
      expect(boardMetrics()).toHaveLength(0)
      expect(rejectedMetrics().map((row) => row.detail)).toEqual([
        {
          name: 'first-frame-ms',
          rejectedMs: 46_760,
          ceilingMs: 10_000,
          reason: 'exceeds-render-ceiling',
          surface: 'editor'
        },
        {
          name: 'first-data-frame-ms',
          rejectedMs: 46_761,
          ceilingMs: 10_000,
          reason: 'exceeds-render-ceiling',
          surface: 'editor'
        }
      ])
      for (const row of rejectedMetrics()) {
        expect(row.at).toEqual(expect.any(String))
      }
    } finally {
      ctx.observer.stop()
    }
  })

  it('D42 真机有效量级 461/462ms：照常入账并带 surface（收紧上限不许把正常样本一起挡掉）', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      await expect(handler({ name: 'first-frame-ms', ms: 461 })).resolves.toEqual({ ok: true })
      await expect(handler({ name: 'first-data-frame-ms', ms: 462 })).resolves.toEqual({
        ok: true
      })
      expect(boardMetrics().map((row) => row.detail)).toEqual([
        { name: 'first-frame-ms', ms: 461, surface: 'editor' },
        { name: 'first-data-frame-ms', ms: 462, surface: 'editor' }
      ])
      expect(rejectedMetrics()).toHaveLength(0)
    } finally {
      ctx.observer.stop()
    }
  })

  it('D42 拒绝观测同属板级观测：不带 taskId，只在 listAudits() 全量通道可见', async () => {
    const { ctx, handler, store } = await boot()
    try {
      await expect(handler({ name: 'first-frame-ms', ms: 46_760 })).rejects.toThrow(/10000/)
      const task = await store.createTask({ title: '别的任务', prompt: 'p' })
      await store.appendAudit('launch', { taskId: task.id })

      const all = await store.listAudits()
      expect(all.filter((row) => row.kind === 'board.metric.rejected')).toHaveLength(1)
      expect(all.find((row) => row.kind === 'board.metric.rejected').detail.taskId).toBeUndefined()
      expect((await store.listAudits({ taskId: task.id })).map((row) => row.kind)).toEqual([
        'launch'
      ])
    } finally {
      ctx.observer.stop()
    }
  })

  it('非法形状仍只抛不记（坏调用不等于一次测量，别拿它冒充拒绝观测）', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      for (const ms of [-1, 42.5, Number.NaN, '100000', undefined]) {
        await expect(handler({ name: 'first-frame-ms', ms })).rejects.toThrow(/ms/)
      }
      await expect(handler({ name: 'first-paint-ms', ms: 20_000 })).rejects.toThrow(/name/)
      expect(boardMetrics()).toHaveLength(0)
      expect(rejectedMetrics()).toHaveLength(0)
    } finally {
      ctx.observer.stop()
    }
  })

  it('入参形状不对（非对象/null）也被拒绝且不抛到调用方之外', async () => {
    const { ctx, handler, boardMetrics } = await boot()
    try {
      for (const input of [undefined, null, 'first-frame-ms', 42]) {
        await expect(handler(input)).rejects.toThrow(/name/)
      }
      expect(boardMetrics()).toHaveLength(0)
    } finally {
      ctx.observer.stop()
    }
  })

  it('同一 surface 重复上报：audit append-only，各自成行（不去重）', async () => {
    const { ctx, handler, boardMetrics } = await boot()
    try {
      await handler({ name: 'first-frame-ms', ms: 300 })
      await handler({ name: 'first-frame-ms', ms: 300 })
      await handler({ name: 'first-frame-ms', ms: 900 })
      const rows = boardMetrics()
      expect(rows).toHaveLength(3)
      expect(rows.map((row) => row.detail)).toEqual([
        { name: 'first-frame-ms', ms: 300, surface: 'editor' },
        { name: 'first-frame-ms', ms: 300, surface: 'editor' },
        { name: 'first-frame-ms', ms: 900, surface: 'editor' }
      ])
      // 每行有自己的自增 id 与时刻，取数方按 id/at 排序即可（最新一条 = 最近一次挂载）。
      expect(new Set(rows.map((row) => row.id)).size).toBe(3)
      for (const row of rows) {
        expect(row.at).toEqual(expect.any(String))
      }
    } finally {
      ctx.observer.stop()
    }
  })

  it('观测不属于任何 task：detail 不带 taskId，仍能从 listAudits() 全量通道读回', async () => {
    const { ctx, handler, store } = await boot()
    try {
      await handler({ name: 'first-frame-ms', ms: 461 })
      const task = await store.createTask({ title: '别的任务', prompt: 'p' })
      await store.appendAudit('launch', { taskId: task.id })

      const all = await store.listAudits()
      const metrics = all.filter((row) => row.kind === 'board.metric')
      expect(metrics).toHaveLength(1)
      expect(metrics[0].detail).toEqual({ name: 'first-frame-ms', ms: 461, surface: 'editor' })
      expect(metrics[0].detail.taskId).toBeUndefined()
      // 按 taskId 过滤时它不该出现（audit 表没有 task_id 列，只有 detail.taskId 约定）——
      // 这条是「板级观测不混进单任务 why 链」的护栏。
      expect((await store.listAudits({ taskId: task.id })).map((row) => row.kind)).toEqual([
        'launch'
      ])
    } finally {
      ctx.observer.stop()
    }
  })
})

// D75：board.tsx 新增两条归因读数（snapshot-rpc-ms / data-to-frame-ms）。它们必须进
// BOARD_METRIC_NAMES——漏一条的后果不是报错，是那条读数在 worker 侧被 name 校验拒掉、
// 静默落不了库（frame 的 .catch 把错误吞干净），首屏根因就永远查不下去。
describe('D75 归因读数进白名单（snapshot-rpc-ms / data-to-frame-ms）', () => {
  it('两个新名字都在 BOARD_METRIC_NAMES 内：合法值照常写 board.metric', async () => {
    const { ctx, handler, boardMetrics } = await boot()
    try {
      // 真机首屏量级（2521/2917/3350ms 超 §4.2 线）——白名单缺名会在这里抛 /name/。
      await expect(handler({ name: 'snapshot-rpc-ms', ms: 2521 })).resolves.toEqual({ ok: true })
      await expect(handler({ name: 'data-to-frame-ms', ms: 41 })).resolves.toEqual({ ok: true })
      expect(boardMetrics().map((row) => row.detail)).toEqual([
        { name: 'snapshot-rpc-ms', ms: 2521, surface: 'editor' },
        { name: 'data-to-frame-ms', ms: 41, surface: 'editor' }
      ])
    } finally {
      ctx.observer.stop()
    }
  })

  it('新读数越界同样落 board.metric.rejected，rejectedMs 存的是原值而非上限/9999', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      await expect(handler({ name: 'snapshot-rpc-ms', ms: 10_001 })).rejects.toThrow(/10000/)
      await expect(handler({ name: 'data-to-frame-ms', ms: 46_760 })).rejects.toThrow(
        /超过渲染上限/
      )
      expect(boardMetrics()).toHaveLength(0)
      expect(rejectedMetrics().map((row) => row.detail)).toEqual([
        {
          name: 'snapshot-rpc-ms',
          rejectedMs: 10_001,
          ceilingMs: 10_000,
          reason: 'exceeds-render-ceiling',
          surface: 'editor'
        },
        {
          name: 'data-to-frame-ms',
          rejectedMs: 46_760,
          ceilingMs: 10_000,
          reason: 'exceeds-render-ceiling',
          surface: 'editor'
        }
      ])
    } finally {
      ctx.observer.stop()
    }
  })

  it('上限只挡越界那半：同批里正常的归因读数照常入账（不许连坐拆掉分解）', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      // 首屏总时长 33500ms 越界（frame 被挂起），但拆出来的 RPC 2500ms 是有效归因证据。
      await expect(handler({ name: 'first-data-frame-ms', ms: 33_500 })).rejects.toThrow(/10000/)
      await expect(handler({ name: 'snapshot-rpc-ms', ms: 2500 })).resolves.toEqual({ ok: true })
      expect(boardMetrics().map((row) => row.detail)).toEqual([
        { name: 'snapshot-rpc-ms', ms: 2500, surface: 'editor' }
      ])
      expect(rejectedMetrics().map((row) => row.detail.name)).toEqual(['first-data-frame-ms'])
    } finally {
      ctx.observer.stop()
    }
  })

  it('新读数的非法形状（非整数/负数/缺失）仍只抛不记，不冒充一次拒绝观测', async () => {
    const { ctx, handler, boardMetrics, rejectedMetrics } = await boot()
    try {
      for (const ms of [-1, 42.5, Number.NaN, '3000', undefined]) {
        await expect(handler({ name: 'snapshot-rpc-ms', ms })).rejects.toThrow(/ms/)
        await expect(handler({ name: 'data-to-frame-ms', ms })).rejects.toThrow(/ms/)
      }
      expect(boardMetrics()).toHaveLength(0)
      expect(rejectedMetrics()).toHaveLength(0)
    } finally {
      ctx.observer.stop()
    }
  })
})
