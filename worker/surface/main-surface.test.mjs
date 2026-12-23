// 波次 3 展示面在 worker/main.mjs 的接线回归：fake orca 注入（不发真通知、不碰真状态栏、
// 不开真编辑器）。覆盖：activate 首帧重放（statusBar.update）、post 包装（emit → 状态栏 +
// 通知去重）、fleet.snapshot 读路径 reflect、fleet.command 请求面复用 commands.mjs handler、
// orca.commands.register 五条全挂、宿主不支持展示面调用时静默降级（activate 照常成功）。
import { describe, expect, it, vi } from 'vitest'

import activate, { createInMemoryFleetStore, createSurfaceCaller } from '../main.mjs'
import { REQUESTS } from '../../shared/fleet-protocol.mjs'
import { FLEET_COMMANDS } from './commands.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/** 让 fire-and-forget 的 reflect 微任务队列跑完（有限次让出，超时即失败断言兜底）。 */
async function flush(times = 25) {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function fakeSurfaceOrca({ hasMethod } = {}) {
  const calls = []
  const handlers = new Map()
  const registered = new Map()
  const posted = []
  const orca = {
    host: {
      call: vi.fn(async (method, params) => {
        calls.push({ method, params })
        if (method === 'workspace.list') {
          return {
            workspaces: [
              {
                id: 'w-1',
                kind: 'worktree',
                name: 'alpha',
                projectId: 'alpha',
                path: '/x/alpha',
                branch: 'main',
                hostId: null
              }
            ],
            truncated: false
          }
        }
        if (method === 'agents.list') return { agents: [] }
        if (method === 'workspace.readContext')
          return { workspaceId: 'w-1', branch: 'main', displayName: 'alpha', terminals: [] }
        return {}
      }),
      has: vi.fn((method) => (typeof hasMethod === 'function' ? hasMethod(method) : true))
    },
    panels: {
      handle: vi.fn((name, handler) => handlers.set(name, handler)),
      post: vi.fn((event, payload) => posted.push({ event, payload }))
    },
    events: { on: vi.fn() },
    hooks: { on: vi.fn() },
    commands: { register: vi.fn((id, handler) => registered.set(id, handler)) },
    storage: { get: vi.fn(async () => undefined), set: vi.fn(), delete: vi.fn(), keys: vi.fn() },
    secrets: { get: vi.fn(async () => null) }
  }
  return {
    orca,
    calls,
    handlers,
    registered,
    posted,
    callsOf: (method) => calls.filter((entry) => entry.method === method)
  }
}

async function boot(options = {}) {
  const fake = fakeSurfaceOrca(options)
  const store = createInMemoryFleetStore()
  const ctx = await activate(fake.orca, {
    store,
    schedulerModuleUrl: MISSING_MODULE_URL,
    storeModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000,
    getDiffStat: async () => null,
    ...options.overrides
  })
  return { fake, ctx, store }
}

describe('main.mjs 展示面接线', () => {
  it('activate 首帧重放：statusBar.update 两条（无任务 → 名额 1、告警隐藏）', async () => {
    const { fake, ctx } = await boot()
    await flush()
    const updates = fake.callsOf('statusBar.update')
    expect(updates.length).toBeGreaterThanOrEqual(2)
    // 首帧取决于 workspace.list 的异步时序，只钉形状：running 项文本口径 + 告警先隐藏
    //（PRD §2.2：隐藏帧也显式带常态 tooltip，覆盖事故期写下的宿主授权文案）。
    expect(updates[0].params.id).toBe('fleet-running')
    expect(updates[0].params.text).toMatch(/^运行中 \d+ \/ 名额 \d+$/)
    expect(updates[1].params).toEqual({
      id: 'fleet-alert',
      visible: false,
      tooltip: expect.any(String)
    })
    expect(updates[1].params.tooltip).not.toContain('重新批准')
    expect(ctx.surface.commandsRegistered).toBe(5)
    expect([...fake.registered.keys()].sort()).toEqual(Object.values(FLEET_COMMANDS).sort())
    ctx.observer.stop()
  })

  it('createTask → emit → post 包装驱动通知（needs_you 一次、重复快照不再发）', async () => {
    const { fake, ctx } = await boot()
    await flush()
    const created = await fake.handlers.get(REQUESTS.createTask)({
      title: '接线冒烟',
      prompt: '走一遍 createTask',
      projectId: 'alpha'
    })
    expect(created.taskId).toBe('T-1')
    await flush()
    const first = fake.callsOf('notifications.show')
    expect(first).toHaveLength(1)
    expect(first[0].params).toEqual({
      title: `Fleet：${created.taskId} 需要你`,
      body: '「接线冒烟」等待批准派发。'
    })

    // fleet.snapshot 读路径也 reflect：同状态不应再发通知，但状态栏文本要跟上「需要你 1」。
    const snapshot = await fake.handlers.get(REQUESTS.snapshot)({})
    expect(snapshot.tasks[0].status).toBe('pending_approval')
    await flush()
    expect(fake.callsOf('notifications.show')).toHaveLength(1)
    expect(
      fake
        .callsOf('statusBar.update')
        .some((entry) => entry.params.id === 'fleet-alert' && entry.params.visible === true)
    ).toBe(true)
    ctx.observer.stop()
  })

  it('fleet.command 请求面复用 commands.mjs：openBoard 先核验文件存在，确认不存在就不发 editor.open', async () => {
    const { fake, ctx } = await boot()
    await flush()
    // D63：假宿主的工作区 path 是 /x/alpha，本机没有 /x/alpha/fleet.fleet → 不许再回 ok:true。
    await expect(
      fake.handlers.get(REQUESTS.command)({ command: 'fleet.openBoard' })
    ).rejects.toMatchObject({ code: 'board_missing' })
    expect(fake.callsOf('editor.open')).toEqual([])
    await expect(
      fake.handlers.get(REQUESTS.command)({ command: 'fleet.missing' })
    ).rejects.toMatchObject({
      code: 'invalid_params'
    })
    ctx.observer.stop()
  })

  it('宿主不支持 statusBar.update / notifications.show（host.has=false）：静默降级、activate 成功、命令面照常', async () => {
    const { fake, ctx } = await boot({
      hasMethod: (method) => method !== 'statusBar.update' && method !== 'notifications.show'
    })
    await flush()
    expect(fake.callsOf('statusBar.update')).toHaveLength(0)
    expect(fake.callsOf('notifications.show')).toHaveLength(0)
    expect(ctx.storeKind).toBe('injected')
    const cleanup = await fake.handlers.get(REQUESTS.command)({ command: 'fleet.cleanup' })
    expect(cleanup.message).toBe('没有待回收的 worktree。')
    ctx.observer.stop()
  })

  it('createSurfaceCaller：host.call 缺失返回 null；has=false 抛 Unsupported；透传 call 结果', async () => {
    expect(createSurfaceCaller({})).toBeNull()
    const caller = createSurfaceCaller({
      host: { call: async (method) => ({ method }), has: (method) => method !== 'editor.open' }
    })
    await expect(caller('editor.open', {})).rejects.toMatchObject({
      name: 'OrcaHostUnsupportedMethodError'
    })
    expect(await caller('statusBar.update', { id: 'x' })).toEqual({ method: 'statusBar.update' })
  })
})
