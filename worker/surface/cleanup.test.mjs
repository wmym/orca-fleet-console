// F-405 + D21/A3：回收提示必须同时点明两类终端——本任务的 fleet 终端已关闭，
// worktree 自带的主终端（宿主补的裸 PowerShell）插件无权关闭、需随目录一并删除。
// D53：有 path 的可回收态必须带未提交警示（done 态抢救关门，这段提示是唯一出口），
// 且脏读数缺席/失败时逐字退回旧文案。
// F-758：list()/hintFor() 从此先判盘上实存。既有各档口径（脏读、并发、预算、索引兜底）的用例不
// 关心目录还在不在，一律走下面的 liveSurface 把判据钉成「都在」；三分账本身另有专组用例。
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { DEFAULT_DIRTY_CONCURRENCY, createCleanupSurface, recycleHint } from './cleanup.mjs'

const DIR = { isDirectory: () => true }
const FILE = { isDirectory: () => false }
const statError = (code) => Object.assign(new Error(code), { code })

/** 按路径给 stat 结果：Error 就抛、对象就返回，没安排的路径抛非 ENOENT 错（落 unknown）。 */
const statOf = (table) => async (path) => {
  const hit = table[path] ?? statError('ENOTARRANGED')
  if (hit instanceof Error) throw hit
  return hit
}

/** 只关心脏读/并发/预算的用例用它：存在性替身恒为「目录都在」，免得 F-758 的判据串味。 */
function liveSurface(deps) {
  return createCleanupSurface({ ...deps, statPath: async () => DIR })
}

const row = {
  id: 'T-1',
  status: 'done',
  worktreeName: 'agent-T-1',
  branch: 'fleet-agent/agent-T-1',
  worktreePath: 'D:/wt/agent-T-1'
}

describe('recycleHint 终端口径', () => {
  it('终态提示区分 fleet 终端与宿主主终端，并保留目录回收命令', () => {
    const text = recycleHint(row)
    expect(text).toContain('本任务的 fleet 终端已关闭')
    expect(text).toContain('worktree 自带的主终端（宿主补的裸 PowerShell）插件无权关闭')
    expect(text).toContain('请随目录一并删除')
    expect(text).toContain('git worktree remove "D:/wt/agent-T-1"')
  })

  it('非回收态或缺 worktree 线索返回 null', () => {
    expect(recycleHint({ ...row, status: 'running' })).toBeNull()
    expect(recycleHint({ id: 'T-1', status: 'done' })).toBeNull()
    expect(recycleHint(null)).toBeNull()
  })

  it('hintFor 复用同一文案', async () => {
    const surface = liveSurface({
      store: { getTask: async (id) => (id === 'T-1' ? row : null) }
    })
    const detail = await surface.hintFor('T-1')
    expect(detail.hint).toBe(recycleHint(row))
    expect(await surface.hintFor('missing')).toBeNull()
  })
})

// D53：回收提示适用集合含 done，而 D46 的抢救在 done 关门——不读脏就劝人删目录，
// 未提交的活会静默消失。脏读数走 worker/host/git-diff.mjs 的 createWorktreeDirtyProbe 注入。
describe('recycleHint 未提交警示（D53）', () => {
  it('不传 dirty / 传 null 时逐字等于旧文案', () => {
    const legacy =
      `${row.id} 已结束（done）：工作区 ${row.worktreePath} 可回收——` +
      `git worktree remove "${row.worktreePath}"（或手动删除目录）；` +
      '本任务的 fleet 终端已关闭；worktree 自带的主终端（宿主补的裸 PowerShell）插件无权关闭，请随目录一并删除。'
    expect(recycleHint(row)).toBe(legacy)
    expect(recycleHint(row, null)).toBe(legacy)
  })

  it('total 为 0 或读数形状不对 → 不加警示', () => {
    expect(recycleHint(row, { total: 0 })).toBe(recycleHint(row))
    expect(recycleHint(row, {})).toBe(recycleHint(row))
    expect(recycleHint(row, { total: null })).toBe(recycleHint(row))
  })

  it('脏时警示前置：数量 + -uall 口径 + 先看再删的指路，且保留手动删目录并写明丢弃', () => {
    const text = recycleHint(row, { total: 3 })
    expect(text.indexOf('⚠ 该工作树有 3 个未提交改动')).toBe(0)
    expect(text).toContain('未跟踪目录按 -uall 展开成文件计数')
    expect(text).toContain(`git -C "${row.worktreePath}" status --porcelain --untracked-files=all`)
    expect(text).toContain(`git -C "${row.worktreePath}" stash`)
    expect(text).toContain('（或手动删除目录——会连同上述未提交内容一起丢弃，不可恢复）')
    expect(text.indexOf('已结束（done）')).toBeGreaterThan(text.indexOf('⚠'))
  })

  it('truncated 写成下界「≥N」，不谎称精确值', () => {
    const text = recycleHint(row, { total: 500, truncated: true })
    expect(text).toContain('⚠ 该工作树有 ≥500 个未提交改动（读数被上限截断，500 是下界）')
    expect(text).not.toMatch(/[^≥]\b500 个未提交改动/)
  })

  it('done 与 failed 两态都警示', () => {
    for (const status of ['done', 'failed']) {
      const text = recycleHint({ ...row, status }, { total: 1 })
      expect(text).toContain(`已结束（${status}）`)
      expect(text.startsWith('⚠ 该工作树有 1 个未提交改动')).toBe(true)
    }
  })

  it('非回收态即使带脏读数也返回 null（不变）', () => {
    expect(recycleHint({ ...row, status: 'running' }, { total: 4 })).toBeNull()
    expect(recycleHint(null, { total: 4 })).toBeNull()
  })

  it('无 path 时不加警示、也不谎称检查过', () => {
    const noPath = { id: 'T-1', status: 'done', worktreeName: 'agent-T-1' }
    const text = recycleHint(noPath, { total: 9 })
    expect(text).toContain('在 orca 侧栏删除该工作区（或手动删除目录）；')
    expect(text).not.toContain('⚠')
    expect(text).not.toContain('未提交')
  })
})

describe('createCleanupSurface 的 dirtyProbe 注入（D53）', () => {
  /** 探针桩：记录收到的入参，返回固定读数或抛错。 */
  function probe(get, calls = []) {
    return async (input) => {
      calls.push(input)
      const got = get(input)
      if (got instanceof Error) throw got
      return got
    }
  }

  it('探针缺席 → hintFor 输出逐字等于旧文案', async () => {
    const surface = liveSurface({ store: { getTask: async () => row } })
    expect((await surface.hintFor('T-1')).hint).toBe(recycleHint(row))
  })

  it('探针只在拿到 path 的可回收态被调，入参是 { worktreePath }', async () => {
    const calls = []
    const surface = liveSurface({
      store: {
        getTask: async (id) =>
          id === 'T-1' ? row : { id: 'T-2', status: 'running', worktreePath: 'D:/wt/agent-T-2' }
      },
      dirtyProbe: probe(() => ({ total: 2 }), calls)
    })
    await surface.hintFor('T-1')
    expect(await surface.hintFor('T-2')).toBeNull()
    expect(calls).toEqual([{ worktreePath: 'D:/wt/agent-T-1' }])
  })

  it('workspace.list 兜底补出的 path 同样参与读脏', async () => {
    const calls = []
    const surface = liveSurface({
      store: { getTask: async () => ({ id: 'T-1', status: 'done', worktreeName: 'agent-T-1' }) },
      host: {
        workspace: {
          list: async () => ({ workspaces: [{ name: 'agent-T-1', path: 'D:/wt/found' }] })
        }
      },
      dirtyProbe: probe(() => ({ total: 1 }), calls)
    })
    const detail = await surface.hintFor('T-1')
    expect(calls).toEqual([{ worktreePath: 'D:/wt/found' }])
    expect(detail.path).toBe('D:/wt/found')
    expect(detail.hint).toContain('⚠ 该工作树有 1 个未提交改动')
  })

  it('探针返回 null（闸门关闭/读不到）→ 退化为旧文案', async () => {
    const surface = liveSurface({
      store: { getTask: async () => row },
      dirtyProbe: probe(() => null)
    })
    expect((await surface.hintFor('T-1')).hint).toBe(recycleHint(row))
  })

  it('探针抛错 → 不崩，hint 仍可用', async () => {
    const surface = liveSurface({
      store: { getTask: async () => row },
      dirtyProbe: probe(() => new Error('git spawn EACCES'))
    })
    const detail = await surface.hintFor('T-1')
    expect(detail.path).toBe('D:/wt/agent-T-1')
    expect(detail.hint).toBe(recycleHint(row))
  })

  it('探针返回值形状不对 → 不警示、不崩', async () => {
    const surface = liveSurface({
      store: { getTask: async () => row },
      dirtyProbe: probe(() => '500')
    })
    expect((await surface.hintFor('T-1')).hint).toBe(recycleHint(row))
  })

  it('list() 带脏读数：items[].hint 前置警示', async () => {
    const surface = liveSurface({
      store: {
        listTasks: async () => [
          { id: 'T-1', status: 'done', worktreePath: 'D:/wt/agent-T-1' },
          { id: 'T-2', status: 'failed', worktreePath: 'D:/wt/agent-T-2' }
        ],
        getTask: async (id) => ({
          id,
          status: id === 'T-1' ? 'done' : 'failed',
          worktreePath: `D:/wt/agent-${id}`
        })
      },
      dirtyProbe: probe((input) =>
        input.worktreePath.endsWith('agent-T-2') ? { total: 500, truncated: true } : { total: 2 }
      )
    })
    const listed = await surface.list()
    expect(listed.count).toBe(2)
    expect(listed.items[0].hint).toContain('⚠ 该工作树有 2 个未提交改动')
    expect(listed.items[1].hint).toContain('⚠ 该工作树有 ≥500 个未提交改动')
    expect(listed.items[1].hint).toContain('（读数被上限截断，500 是下界）')
  })
})

// D60：D53 让汇总扫描每行多 spawn 一次 git status，真机 106 行串行跑出 7730/7742/7805/16387ms
// （审计 §45.4）。汇总路径改成「按 path 去重 + 有界并发 + 总时间预算」，并且预算耗尽的行必须
// 写明「未逐一核查」——静默退化成无警示就是 D53 的原始缺陷，不许在这儿复发。
describe('createCleanupSurface.list() 的有界并发与时间预算（D60）', () => {
  const rowsOf = (n, pathOf = (i) => `D:/wt/T-${i}`) =>
    Array.from({ length: n }, (_, i) => ({
      id: `T-${i}`,
      status: 'done',
      title: `任务 ${i}`,
      worktreePath: pathOf(i)
    }))

  /**
   * 假探针：数 spawn 次数 + 记录入参顺序 + 观察同时在飞的最大数。
   * onCall 在每次 spawn 前跑（用来推进注入的假时钟），delayMs 用真定时器制造重叠。
   */
  function countingProbe({ read = () => ({ total: 1 }), delayMs = 0, onCall = null } = {}) {
    const state = { spawns: 0, paths: [], inFlight: 0, maxInFlight: 0 }
    const probe = async ({ worktreePath }) => {
      state.spawns += 1
      state.paths.push(worktreePath)
      state.inFlight += 1
      if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight
      if (onCall !== null) onCall(worktreePath)
      try {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
        return read({ worktreePath })
      } finally {
        state.inFlight -= 1
      }
    }
    return { probe, state }
  }

  /** 预算耗尽的构造：每次 spawn 把假时钟推 300ms，预算只够第一棵。 */
  function budgetStarved(rows, read = () => ({ total: 7 })) {
    let clockMs = 0
    const { probe, state } = countingProbe({
      read,
      onCall: () => {
        clockMs += 300
      }
    })
    const surface = liveSurface({
      store: { listTasks: async () => rows },
      dirtyProbe: probe,
      dirtyConcurrency: 6,
      dirtyBudgetMs: 100,
      now: () => clockMs
    })
    return { surface, state }
  }

  it('(a) N 行只 spawn N 次，同 worktreePath 只 spawn 一次，也不再逐行回读 store', async () => {
    let getTaskCalls = 0
    const { probe, state } = countingProbe()
    const surface = liveSurface({
      store: {
        listTasks: async () => [
          ...rowsOf(3),
          { id: 'T-9', status: 'failed', title: '重树', worktreePath: 'D:/wt/T-0' }
        ],
        getTask: async () => {
          getTaskCalls += 1
          return row
        }
      },
      dirtyProbe: probe
    })
    const listed = await surface.list()
    expect(listed.count).toBe(4)
    expect(state.spawns).toBe(3)
    expect(state.paths).toEqual(['D:/wt/T-0', 'D:/wt/T-1', 'D:/wt/T-2'])
    expect(state.maxInFlight).toBeLessThanOrEqual(DEFAULT_DIRTY_CONCURRENCY)
    expect(getTaskCalls).toBe(0)
  })

  it('(b) 并发上限真的限住：在飞最大数 = 注入的上限，且 12 行全都探到', async () => {
    const { probe, state } = countingProbe({ delayMs: 5 })
    const surface = liveSurface({
      store: { listTasks: async () => rowsOf(12) },
      dirtyProbe: probe,
      dirtyConcurrency: 3
    })
    const listed = await surface.list()
    expect(listed.count).toBe(12)
    expect(state.spawns).toBe(12)
    expect(state.maxInFlight).toBeLessThanOrEqual(3)
    expect(state.maxInFlight).toBeGreaterThan(1)
  })

  it('(c) 预算耗尽：剩下的行出「未逐一核查」（带 N/M 与预算值），且不含任何改动数', async () => {
    const { surface, state } = budgetStarved(rowsOf(8))
    const listed = await surface.list()
    expect(state.spawns).toBe(1)
    expect(listed.count).toBe(8)
    expect(listed.items[0].hint).toContain('⚠ 该工作树有 7 个未提交改动')
    for (const item of listed.items.slice(1)) {
      expect(item.hint).toContain('⚠ 该工作树的未提交改动未逐一核查')
      expect(item.hint).toContain('脏读时间预算 100ms 已用尽')
      expect(item.hint).toContain('只探测了 1/8 棵工作树')
      expect(item.hint).toContain('这一棵没轮到')
      expect(item.hint).toContain('status --porcelain --untracked-files=all')
      expect(item.hint).not.toMatch(/\d+ 个未提交改动/)
    }
    expect(listed.items[1].hint).toContain(
      '（或手动删除目录——这一棵有没有未提交内容没核查过，删前自行确认）'
    )
  })

  it('(d) 探针抛错 → 静默不警示；预算耗尽 → 未核查；两种降级态输出可区分', async () => {
    const broken = liveSurface({
      store: { listTasks: async () => rowsOf(2) },
      dirtyProbe: () => Promise.reject(new Error('git spawn EACCES'))
    })
    const brokenList = await broken.list()
    expect(brokenList.count).toBe(2)
    for (const item of brokenList.items) {
      expect(item.hint).not.toContain('⚠')
      expect(item.hint).not.toContain('核查')
      expect(item.hint).toBe(
        recycleHint({ id: item.id, status: 'done', title: item.title, worktreePath: item.path })
      )
    }

    const { surface } = budgetStarved(rowsOf(2))
    const starved = await surface.list()
    expect(starved.items[1].hint).toContain('未逐一核查')
    expect(starved.items[1].hint).not.toBe(brokenList.items[1].hint)
  })

  it('探针返回 null（闸门关闭）仍走静默态，不算预算耗尽', async () => {
    let clockMs = 0
    const { probe } = countingProbe({
      read: () => null,
      onCall: () => {
        clockMs += 300
      }
    })
    const surface = liveSurface({
      store: { listTasks: async () => rowsOf(3) },
      dirtyProbe: probe,
      dirtyBudgetMs: 100,
      now: () => clockMs
    })
    const listed = await surface.list()
    expect(listed.items[0].hint).not.toContain('⚠')
    expect(listed.items[1].hint).toContain('未逐一核查')
  })

  it('缺 path 的行整趟只建一次 workspace 索引（两次 list 也只建一次）', async () => {
    let hostCalls = 0
    const surface = liveSurface({
      store: {
        listTasks: async () => [
          { id: 'T-1', status: 'done', worktreeName: 'agent-T-1' },
          { id: 'T-2', status: 'failed', branch: 'fleet-agent/agent-T-2' }
        ]
      },
      host: {
        workspace: {
          list: async () => {
            hostCalls += 1
            return {
              workspaces: [
                { name: 'agent-T-1', path: 'D:/wt/a' },
                { branch: 'fleet-agent/agent-T-2', path: 'D:/wt/b' }
              ]
            }
          }
        }
      }
    })
    const first = await surface.list()
    const second = await surface.list()
    expect(hostCalls).toBe(1)
    expect(first.items.map((item) => item.path)).toEqual(['D:/wt/a', 'D:/wt/b'])
    expect(second.count).toBe(2)
  })

  it('单任务 hintFor 不套并发/预算（真机基线 503ms 出警示 / 430ms 无提示，不许改慢也不许改哑）', async () => {
    const { probe, state } = countingProbe({ read: () => ({ total: 3 }) })
    const surface = liveSurface({
      store: { getTask: async () => row },
      dirtyProbe: probe,
      dirtyConcurrency: 1,
      dirtyBudgetMs: 0
    })
    const detail = await surface.hintFor('T-1')
    expect(state.spawns).toBe(1)
    expect(detail.hint).toContain('⚠ 该工作树有 3 个未提交改动')
  })

  it('探针卡死也不会把整趟拖过预算：到期行按未核查出，剩下的不再发车', async () => {
    const hanging = new Promise(() => {})
    const surface = liveSurface({
      store: { listTasks: async () => rowsOf(4) },
      dirtyProbe: () => hanging,
      dirtyBudgetMs: 20
    })
    const started = Date.now()
    const listed = await surface.list()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(listed.count).toBe(4)
    for (const item of listed.items) expect(item.hint).toContain('未逐一核查')
    expect(listed.scanned.unchecked).toBe(true)
  })
})

// D70：逐行「未逐一核查」在真实输出里不可达——list() 行序 = store 行序 = probeMany 发车序，
// 命令面只渲染前 5 行，于是被展示的行永远有真读数（真机 96 行、警示 0 行）。预算结论必须由
// list() 随返回体一起交出（scanned = {probed,total,budgetMs,unchecked}），count/items 语义不动。
describe('createCleanupSurface.list() 回报脏读预算结论（D70）', () => {
  const rowsOf = (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: `T-${i}`,
      status: 'done',
      title: `任务 ${i}`,
      worktreePath: `D:/wt/T-${i}`
    }))

  /** 假探针：数 spawn 次数，并允许每次发车前推进注入的假时钟（造出「只够探 N 棵」的量级）。 */
  function countingProbeFor({ read = () => ({ total: 1 }), onCall = null } = {}) {
    const state = { spawns: 0 }
    const probe = async ({ worktreePath }) => {
      state.spawns += 1
      if (onCall !== null) onCall(worktreePath)
      return read({ worktreePath })
    }
    return { probe, state }
  }

  it('(I) 真机量级 96 行 / 预算只够 30 棵：scanned 报 probed=30、total=96、unchecked=true', async () => {
    let clockMs = 0
    const { probe, state } = countingProbeFor({
      read: () => ({ total: 2 }),
      onCall: () => {
        clockMs += 30
      }
    })
    const surface = liveSurface({
      store: { listTasks: async () => rowsOf(96) },
      dirtyProbe: probe,
      dirtyConcurrency: 30,
      dirtyBudgetMs: 900,
      now: () => clockMs
    })
    const listed = await surface.list()
    expect(state.spawns).toBe(30)
    expect(listed.count).toBe(96)
    expect(listed.items).toHaveLength(96)
    expect(listed.scanned).toEqual({ probed: 30, total: 96, budgetMs: 900, unchecked: true })
  })

  it('(H) 预算够用：unchecked=false，items 里一个「未核查」都没有', async () => {
    const { probe } = countingProbeFor({ read: () => ({ total: 4 }) })
    const surface = liveSurface({
      store: { listTasks: async () => rowsOf(40) },
      dirtyProbe: probe,
      dirtyConcurrency: 40
    })
    const listed = await surface.list()
    expect(listed.scanned).toEqual({ probed: 40, total: 40, budgetMs: 800, unchecked: false })
    expect(listed.items.every((item) => !item.hint.includes('核查'))).toBe(true)
    expect(listed.items[0].hint).toContain('⚠ 该工作树有 4 个未提交改动')
  })

  it('探针缺席 / 闸门关闭：不是预算问题 → unchecked=false，不许凭空报降级', async () => {
    const noProbe = liveSurface({ store: { listTasks: async () => rowsOf(2) } })
    expect((await noProbe.list()).scanned).toEqual({
      probed: 0,
      total: 2,
      budgetMs: 800,
      unchecked: false
    })
    const gated = liveSurface({
      store: { listTasks: async () => rowsOf(2) },
      dirtyProbe: async () => null
    })
    const listed = await gated.list()
    expect(listed.scanned.unchecked).toBe(false)
    expect(listed.items.every((item) => !item.hint.includes('⚠'))).toBe(true)
  })

  it('total 是去重后的工作树数（同 path 的多个任务只算一棵）', async () => {
    const { probe } = countingProbeFor()
    const surface = liveSurface({
      store: {
        listTasks: async () => [
          ...rowsOf(2),
          { id: 'T-9', status: 'failed', title: '同树', worktreePath: 'D:/wt/T-0' }
        ]
      },
      dirtyProbe: probe
    })
    const listed = await surface.list()
    expect(listed.count).toBe(3)
    expect(listed.scanned).toMatchObject({ probed: 2, total: 2, unchecked: false })
  })
})

// F-758：待回收以前按库里的历史行数报（真机 185 条记录 / 盘上只剩 19 个目录）。判据写死：解析到路径
// 且 stat 到目录 = live（唯一进 count/items 的一档）；ENOENT/ENOTDIR 或存在却不是目录 = gone；解析不到
// 路径或 stat 抛其它错（EACCES/EPERM/…）= unknown。gone 与 unknown 是两种态，不许合并成一种；
// 三列全空（从未建过工作树）的行三档都不进，沿用「压根没线索就不提示」的旧口径。
describe('createCleanupSurface 的盘上三分账（F-758）', () => {
  const LIVE = 'D:/758/live'
  const GONE = 'D:/758/gone'
  const BLOCKED = 'D:/758/blocked'
  const rows = [
    { id: 'T-1', status: 'done', title: '目录还在', worktreePath: LIVE },
    { id: 'T-2', status: 'failed', title: '目录已删', worktreePath: GONE },
    { id: 'T-3', status: 'done', title: '权限读不到', worktreePath: BLOCKED },
    { id: 'T-4', status: 'done', title: '只有名字没有路径', worktreeName: 'agent-T-4' },
    { id: 'T-5', status: 'done', title: '三列全空（从未建过工作树）' }
  ]
  const LEDGER = { [LIVE]: DIR, [GONE]: statError('ENOENT'), [BLOCKED]: statError('EACCES') }

  /** 三分账桩：statPath 默认按 LEDGER 给，dirtyProbe 记账用来验「判据加在探脏之前」。 */
  function ledgered(stat = statOf(LEDGER)) {
    const probed = []
    const surface = createCleanupSurface({
      store: {
        listTasks: async () => rows,
        getTask: async (id) => rows.find((hit) => hit.id === id) ?? null
      },
      statPath: stat,
      dirtyProbe: async (input) => {
        probed.push(input)
        return { total: 1 }
      }
    })
    return { surface, probed }
  }

  it('三分账：live 进 count/items，ENOENT 进 gone，解析不到路径进 unknown', async () => {
    const { surface, probed } = ledgered()
    const listed = await surface.list()
    expect(listed.count).toBe(1)
    expect(listed.items.map((item) => item.id)).toEqual(['T-1'])
    expect(listed.items[0].path).toBe(LIVE)
    expect(listed.gone).toBe(1)
    expect(listed.unknown).toBe(2) // T-3 抛 EACCES + T-4 解析不到路径
    // T-5 三列全空 → 三档都不进；gone / unknown 的行连脏探针都不发（判据在探脏之前）
    expect(listed.count + listed.gone + listed.unknown).toBe(4)
    expect(probed).toEqual([{ worktreePath: LIVE }])
    expect(listed.scanned).toMatchObject({ probed: 1, total: 1, unchecked: false })
  })

  it('路径存在但不是目录 → gone，不许冒成 unknown', async () => {
    const listed = await ledgered(statOf({ ...LEDGER, [LIVE]: FILE })).surface.list()
    expect(listed.count).toBe(0)
    expect(listed.gone).toBe(2) // LIVE 是文件、GONE 已删：同为「确认不在」，与 unknown 分列
    expect(listed.unknown).toBe(2)
  })

  it('hintFor：live 文案逐字不变，gone/unknown 各说各话，全空仍 null', async () => {
    const { surface } = ledgered()
    expect((await surface.hintFor('T-1')).hint).toBe(recycleHint(rows[0], { total: 1 }))
    const gone = await surface.hintFor('T-2')
    expect(gone.path).toBe(GONE)
    expect(gone.hint).toContain('已不在盘上，无需回收')
    expect(gone.hint).not.toContain('手动删除')
    const blocked = await surface.hintFor('T-3')
    expect(blocked.hint).toContain('无法核实')
    expect(blocked.hint).not.toContain('git worktree remove')
    expect(await surface.hintFor('T-5')).toBeNull()
  })

  it('默认档是真 fs.stat：真目录算 live，不存在的路径算 gone', async () => {
    const here = import.meta.dirname
    const real = [
      { id: 'T-1', status: 'done', title: '真目录', worktreePath: here },
      { id: 'T-2', status: 'done', title: '假路径', worktreePath: join(here, 'nope-758') }
    ]
    const listed = await createCleanupSurface({ store: { listTasks: async () => real } }).list()
    expect(listed).toMatchObject({ count: 1, gone: 1, unknown: 0 })
    expect(listed.items[0].path).toBe(here)
  })
})
