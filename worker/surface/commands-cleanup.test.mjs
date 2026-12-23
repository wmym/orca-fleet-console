// fleet.cleanup 无参汇总的「盘上分账」文案回归（PRD §2.1，从 commands.test.mjs 拆出：
// 那一格已顶到体积闸额度 1450，拆文件是 size-budget 给的唯一正路）。
// 钉的是措辞权限：unknown = stat 读不到（EACCES/EPERM…）时路径**可能还在盘上**，一条没核实就
// 不许把「没扫到可回收目录」洗成「盘上没有待回收的目录」这种确认性结论。
import { describe, expect, it } from 'vitest'

import { FLEET_COMMANDS, createSurfaceCommands } from './commands.mjs'

/** 只给回收面的最小接线：list() 的返回值由用例直接指定（gone/unknown/count 三档正交）。 */
function surfaceWith(listed) {
  return createSurfaceCommands({
    orca: {},
    call: null,
    store: {},
    observer: {
      async snapshot() {
        return { revision: 0, tasks: [] }
      }
    },
    taskActions: {
      async createTask() {
        return { taskId: 'T-9' }
      }
    },
    cleanup: {
      async hintFor() {
        return null
      },
      async list() {
        const items = Array.from({ length: listed.count }, (_, i) => ({
          id: `T-${i}`,
          hint: `T-${i} 回收提示`,
          path: `/w/T-${i}`
        }))
        return { count: listed.count, items, gone: listed.gone ?? 0, unknown: listed.unknown ?? 0 }
      }
    }
  })
}

const CONFIRMED_CLAIMS = ['盘上没有待回收的目录', '没有待回收的 worktree']

describe('fleet.cleanup 汇总：unknown 不许被说成「盘上没有」（PRD §2.1）', () => {
  it('count=0 且只有 unknown → 未确认 + 保留 unknown 计数 + 要人核验', async () => {
    const out = await surfaceWith({ count: 0, unknown: 3 }).run(FLEET_COMMANDS.cleanup)
    expect(out).toEqual({
      ok: true,
      command: 'fleet.cleanup',
      message:
        '未确认到可回收的 worktree（3 条无法核实）——仍有 3 条路径无法核实，无法断定它们不在盘上，请人工核验后再回收。',
      path: null
    })
    for (const claim of CONFIRMED_CLAIMS) expect(out.message).not.toContain(claim)
  })

  it('count=0 且 gone + unknown 都有 → 两条分账都保留，结论仍是未确认', async () => {
    const out = await surfaceWith({ count: 0, gone: 166, unknown: 3 }).run(FLEET_COMMANDS.cleanup)
    expect(out.message).toContain('166 条记录的工作区已不在盘上、3 条无法核实')
    expect(out.message).toContain('仍有 3 条路径无法核实')
    expect(out.message).toContain('请人工核验')
    expect(out.path).toBeNull()
    for (const claim of CONFIRMED_CLAIMS) expect(out.message).not.toContain(claim)
  })

  it('count=0 且 unknown=0 → 才允许给出「盘上没有待回收的目录」的确认结论', async () => {
    const goneOnly = await surfaceWith({ count: 0, gone: 5 }).run(FLEET_COMMANDS.cleanup)
    expect(goneOnly.message).toBe('5 条记录的工作区已不在盘上——盘上没有待回收的目录。')
    const nothing = await surfaceWith({ count: 0 }).run(FLEET_COMMANDS.cleanup)
    expect(nothing.message).toBe('没有待回收的 worktree。')
  })

  it('count>0 → 待回收数打头，unknown 只作分账不作断言', async () => {
    const out = await surfaceWith({ count: 1, gone: 2, unknown: 4 }).run(FLEET_COMMANDS.cleanup)
    expect(out.message).toBe(
      '待回收 1 个；另有 2 条记录的工作区已不在盘上、4 条无法核实：T-0 回收提示'
    )
    expect(out.path).toBe('/w/T-0')
    for (const claim of CONFIRMED_CLAIMS) expect(out.message).not.toContain(claim)
  })
})
