// D79 回归：main.mjs 的装配点必须把**同一份** hook 配置同时交给 createTaskActions 与
// createFleetHookHandlers。
//
// 缺陷不在「模板算错」而在「装配漏传」：task-actions 的 JSDoc 声称 deps.hookConfig 与钩子的
// config 同一份，而 main.mjs 的 createTaskActions({...}) 里根本没有这个字段 ⇒ 生产上 PR head 的
// 回退档恒用 DEFAULT_BRANCH_TEMPLATE，运维改过模板后钩子建 A 分支、PR 推 B 分支。
// 两侧配置在单测里向来是各自注入的，照不出这种漏接，所以这里只验装配：把两个消费者的入参捞出来。

import { describe, expect, it, vi } from 'vitest'

/** activate 期间 createTaskActions / createFleetHookHandlers 实际收到的 deps（替身只做记录后透传真实现）。 */
const taskActionsDeps = []
const hookHandlersDeps = []

vi.mock('./host/task-actions.mjs', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createTaskActions: (deps) => {
      taskActionsDeps.push(deps)
      return actual.createTaskActions(deps)
    }
  }
})

vi.mock('./hooks/fleet-hooks.mjs', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createFleetHookHandlers: (deps) => {
      hookHandlersDeps.push(deps)
      return actual.createFleetHookHandlers(deps)
    }
  }
})

import activate, { createInMemoryFleetStore } from './main.mjs'
import { DEFAULT_BRANCH_TEMPLATE, AGENT_WORKTREE_PREFIX } from './hooks/fleet-hooks.mjs'
import { HEAD_BRANCH_SOURCES, resolvePrHeadBranch } from './host/task-actions.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/** 最小 fake orca：只覆盖 activate 触碰的 host/panels/events/storage/secrets/hooks 六面。 */
function fakeOrca() {
  const registrations = []
  return {
    registrations,
    orca: {
      host: {
        call: vi.fn(async (method) => {
          if (method === 'workspace.list') return { workspaces: [], truncated: false }
          if (method === 'agents.list') return { agents: [] }
          if (method === 'terminal.read') return { lines: [], truncated: false }
          return {}
        }),
        has: vi.fn(() => true)
      },
      panels: { handle: vi.fn(), post: vi.fn() },
      events: { on: vi.fn(() => ({ dispose() {} })) },
      storage: {
        get: vi.fn(),
        set: vi.fn(),
        delete: vi.fn(),
        keys: vi.fn(),
        onDidChange: vi.fn()
      },
      secrets: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
      hooks: {
        on: vi.fn((event, handler) => registrations.push({ event, handler }))
      }
    }
  }
}

/**
 * 起跑 worker 并捞出两侧装配入参：钩子注册的处理器 + createTaskActions 的 deps。
 * @param {{ hookConfig?: object }} [options] 透传给 activate 的 overrides（D79 的注入通道）
 */
async function boot(options = {}) {
  taskActionsDeps.length = 0
  hookHandlersDeps.length = 0
  const fake = fakeOrca()
  const store = createInMemoryFleetStore()
  await store.open()
  const row = await store.createTask({ title: '接线', prompt: 'p', projectId: 'alpha' })
  const ctx = await activate(fake.orca, {
    store,
    schedulerModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000,
    ...options
  })
  const workspaceCreateBefore = fake.registrations.find(
    (entry) => entry.event === 'workspace.create.before'
  )?.handler
  return {
    ctx,
    store,
    row,
    taskActions: taskActionsDeps[0],
    hookHandlers: hookHandlersDeps[0],
    /** 用真实钩子处理器跑一次 F-305 规范化，取回它改写后的 branch。 */
    async hookBranchFor(name, branch) {
      let changed = null
      await workspaceCreateBefore(
        { kind: 'worktree', projectId: 'alpha', name, branch },
        (event) => {
          changed = event ?? null
          return event
        }
      )
      return changed?.branch ?? null
    }
  }
}

describe('D79：main.mjs 把同一份 hook 配置接到 PR 通道', () => {
  it('装配点交出的是同一个引用（不是复制品，也不是第二次解析）', async () => {
    const config = { branchTemplate: 'fleet/wip-<taskId>' }
    const { ctx, taskActions, hookHandlers } = await boot({ hookConfig: config })
    try {
      expect(taskActions).toBeTruthy()
      expect(hookHandlers).toBeTruthy()
      expect(taskActions.hookConfig).toBe(hookHandlers.config)
      // 原对象直达两边：装配点若先 resolveFleetHookConfig 一遍，这里就会变成一个副本。
      expect(taskActions.hookConfig).toBe(config)
    } finally {
      ctx.observer.stop()
      await ctx.store.close()
    }
  })

  it('自定义模板经装配点生效：钩子建出的分支名 = PR head 回退推导的分支名', async () => {
    const { ctx, row, taskActions, hookBranchFor } = await boot({
      hookConfig: { branchTemplate: 'fleet/wip-<taskId>' }
    })
    try {
      const hookBranch = await hookBranchFor(`${AGENT_WORKTREE_PREFIX}${row.id}`, 'stale/branch')
      // 靶心：branch 缺失的单子，PR head 用自定义模板而不是默认模板。
      const head = resolvePrHeadBranch({ id: row.id }, taskActions.hookConfig)
      expect(head).toEqual({
        headBranch: `fleet/wip-${row.id}`,
        source: HEAD_BRANCH_SOURCES.templateFallback
      })
      expect(head.headBranch).toBe(hookBranch)
      expect(head.headBranch).not.toContain('fleet-agent/agent-')
    } finally {
      ctx.observer.stop()
      await ctx.store.close()
    }
  })

  it('tasks.branch 存在时装配点传来的模板不参与：head 仍取宿主权威值', async () => {
    const { ctx, row, taskActions } = await boot({
      hookConfig: { branchTemplate: 'fleet/wip-<taskId>' }
    })
    try {
      const hostBranch = `fleet-agent/agent-${row.id}-2`
      const head = resolvePrHeadBranch({ id: row.id, branch: hostBranch }, taskActions.hookConfig)
      expect(head).toEqual({ headBranch: hostBranch, source: HEAD_BRANCH_SOURCES.host })
    } finally {
      ctx.observer.stop()
      await ctx.store.close()
    }
  })

  it('不传 hookConfig 时回落 DEFAULT_BRANCH_TEMPLATE（既有行为不退化）', async () => {
    const { ctx, row, taskActions, hookBranchFor } = await boot()
    try {
      // 装配点没配模板 → 动作面拿到的是 null，两边都走 fleet-hooks 的默认口径（不得变成硬编码值）。
      const expected = DEFAULT_BRANCH_TEMPLATE.replace('<taskId>', row.id)
      expect(taskActions.hookConfig ?? null).toBe(null)
      const head = resolvePrHeadBranch({ id: row.id }, taskActions.hookConfig)
      expect(head.headBranch).toBe(expected)
      expect(head.source).toBe(HEAD_BRANCH_SOURCES.templateFallback)
      expect(await hookBranchFor(`${AGENT_WORKTREE_PREFIX}${row.id}`, 'stale/branch')).toBe(
        expected
      )
    } finally {
      ctx.observer.stop()
      await ctx.store.close()
    }
  })
})
