// F-753 §2.2 的执法格：干跑把「apply 时收尾器接得住」的残留壳预报出来
// （skip 条目 directory:present + totals.shellsPending 数这些条目）。
//
// 为什么不按 brief §2.4 走「从 recycle.test.mjs export 夹具复用」：实测把 `import './recycle.test.mjs'`
// 放进另一格，vitest 会按模块顶层注册把那 55 条用例**在本格再收集一遍**（探针：1 文件 / 56 用例），
// 评审侧的文件数与用例数两把尺当场失真。本格只需只读应答，替身比那一格的队列桩小一个量级，
// 且不含第二份判据——reason 集合与计数都只在 recycle-contract.mjs 里写了一次。
//
// 连带面实测：新增的 totals 键只撞了 recycle.test.mjs:1334 的精确 toEqual（同格 :1347 的键差集跟着补一项）；
// 六处 items 精确断言（main-wiring:2191 / observer:3023 / recycle.git:168 / recycle.test:1034、1065、1316）
// 分别是空清单、非 recycle 条目与 candidate 条目，一条没红，recycle.git.test.mjs 保持零 diff。
// G3 的两次改动也走这两格：§3.2 的新 totals 键撞的还是上面那两处；§3.4 把 `repo_unresolved`
// 从「必数」改成「看归属许可」，于是下面那条正向用例换成了对照格（目录事实仍照报）。

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { sweepDepsShell } from '../host/deps-shell.mjs'
import { createRecycleSurface } from './recycle.mjs'
import { forecastShell, RECYCLE_DIRECTORY_STATES } from './recycle-contract.mjs'

// 结构尺要求的「收尾器没被调过」：包一层现成的模块出口，不为预报另开注入缝。
vi.mock('../host/deps-shell.mjs', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, sweepDepsShell: vi.fn(real.sweepDepsShell) }
})

const MAIN = '/repo'
const WT = '/repo/.wt/T-1'
const BRANCH = 'fleet-agent/T-1'
const HEAD = '0'.repeat(40)

/** 登记表应答：首条即主工作树（git 的固定顺序），其余按给的 path 挂上。 */
const listed = (...paths) =>
  paths
    .map((p, i) => `worktree ${p}\nHEAD ${HEAD}\nbranch refs/heads/${i === 0 ? 'main' : BRANCH}\n`)
    .join('')

const row = (over = {}) => ({
  id: 'T-1',
  status: 'done',
  branch: BRANCH,
  worktreePath: WT,
  ...over
})
const openGate = { isEnabled: async () => true, refusal: (action) => `闸门拒绝：${action}` }

/**
 * 只读 git 替身：`answer(命令)` 给字符串即 stdout，给数字即非零退出码，答不上来按 128 抛
 * （没登记的命令一律算失败，逼用例承认每一次调用）。写命令只在 writes() 里被数一遍。
 */
function readGit(answer) {
  const calls = []
  return {
    calls,
    writes: () => calls.filter((c) => c.startsWith('worktree remove') || c.startsWith('branch -d')),
    execFile: async (_file, args) => {
      const command = args.filter((a) => a !== '--no-optional-locks').join(' ')
      calls.push(command)
      const reply = answer(command)
      if (typeof reply === 'string') return { stdout: reply, stderr: '' }
      throw Object.assign(new Error(`git ${command} 失败`), { code: reply ?? 128, stderr: '' })
    }
  }
}

/** 跑一次回收：闸门默认开着、目录默认存在（预报只吃这两样），params 默认干跑。 */
async function run({ answer, rows, pathExists = () => true, params = {} }) {
  const git = readGit(answer)
  const surface = createRecycleSurface({
    store: { listTasks: async () => rows, getTask: async () => rows[0] },
    execFile: git.execFile,
    directGit: openGate,
    pathExists
  })
  return { git, out: await surface.recycle(params) }
}

const apply = { apply: true, allRepos: true }
/** 目录在册外（git 认不出这棵树）= F-748 那两个可收尾 reason 之一。 */
const unregistered = () => listed(MAIN)

beforeEach(() => {
  vi.mocked(sweepDepsShell).mockClear()
})

describe('F-753 §2.2 干跑预报：只统计不动手', () => {
  it('正向 worktree_unregistered 且目录还在 → directory present，shellsPending 数一条', async () => {
    const { git, out } = await run({ answer: unregistered, rows: [row()] })

    expect(out.items[0]).toMatchObject({
      disposition: 'skip',
      reason: 'worktree_unregistered',
      directory: 'present',
      detail: null
    })
    // 三列口径不许被预报改动：skipped 照旧数 skip，dirPending 仍只认 recycled_dir_pending。
    expect(out.totals).toMatchObject({ skipped: 1, dirPending: 0, shellsPending: 1 })
    expect(out.skippedByReason).toEqual({ worktree_unregistered: 1 })
    expect(RECYCLE_DIRECTORY_STATES).toContain(out.items[0].directory)
    // 结构尺：干跑预报既不发写命令，也不把收尾器叫过来。
    expect(git.writes()).toEqual([])
    expect(sweepDepsShell).not.toHaveBeenCalled()
  })

  it('两条同因壳 → shellsPending 数 2（是条数，不是「有没有」的布尔）', async () => {
    const rows = [
      row(),
      row({ id: 'T-2', branch: 'fleet-agent/T-2', worktreePath: '/repo/.wt/T-2' })
    ]
    const { out } = await run({ answer: unregistered, rows })

    expect(out.items.map((item) => item.directory)).toEqual(['present', 'present'])
    expect(out.totals).toMatchObject({ skipped: 2, shellsPending: 2 })
  })

  it('正向 repo_unresolved：目录照报 present，但归属没问出来 ⇒ 不数进 shellsPending', async () => {
    // PRD §3.4 改了这条口径：旧行为是两个 reason 都数、apply 档一律后扫，于是「问不出归属」的
    // 目录也会被收尾器 rm 掉。现在许可与事实分开记账——预报必须和 apply 会不会动手对得上账，
    // 否则审核人点一次 apply 就发现少清了一个。
    const { git, out } = await run({ answer: () => undefined, rows: [row()] })

    expect(out.items[0]).toMatchObject({ reason: 'repo_unresolved', directory: 'present' })
    expect(out.items[0].detail).toContain('保留依赖壳')
    expect(out.items[0].detail).toContain('归属')
    expect(out.totals).toMatchObject({ skipped: 1, shellsPending: 0 })
    expect(git.writes()).toEqual([])
  })

  it('许可看的是归属而非 reason 名：同是 worktree_unregistered，范围外不数、范围内数', async () => {
    // 上一条的反面：拦下来的不是「某个 reason」，而是「动一个没授权的去向不明的目录」。
    // 少了这组对照，许可写成 reason 黑名单也全绿。
    const outOfScope = await run({
      answer: unregistered,
      rows: [row()],
      params: { repo: '/other' }
    })
    expect(outOfScope.out.items[0]).toMatchObject({
      reason: 'worktree_unregistered',
      directory: 'present'
    })
    expect(outOfScope.out.items[0].detail).toContain('不在本轮授权范围')
    expect(outOfScope.out.totals.shellsPending).toBe(0)

    const inScope = await run({ answer: unregistered, rows: [row()], params: { repo: 'repo' } })
    expect(inScope.out.items[0].detail).toBeNull()
    expect(inScope.out.totals.shellsPending).toBe(1)
  })

  it('反向对照：集合外的 reason（outside_namespace / not_merged）directory 仍是 null', async () => {
    const answer = (c) =>
      c.startsWith('worktree list') ? listed(MAIN, WT) : c.startsWith('merge-base') ? 1 : ''
    const rows = [row({ branch: 'release/x' }), row({ id: 'T-2', branch: 'fleet-agent/T-2' })]
    const { out } = await run({ answer, rows })

    // merge-base 非零 = not_merged；命名空间外的分支连 git 都不问。少了这条对照，
    // 判据写成「所有 skip 都报 present」也全绿。
    expect(out.items.map((item) => [item.reason, item.directory])).toEqual([
      ['outside_namespace', null],
      ['not_merged', null]
    ])
    expect(out.totals).toMatchObject({ skipped: 2, shellsPending: 0 })
  })

  it('反向对照：同一 reason 而目录不在 → 判据自己退成 worktree_dir_absent，一列都不数', async () => {
    const { out } = await run({ answer: unregistered, rows: [row()], pathExists: () => false })

    expect(out.items[0]).toMatchObject({ reason: 'worktree_dir_absent', directory: null })
    expect(out.totals.shellsPending).toBe(0)
  })

  it('候选干跑仍是 unchecked：预报没顺手把 candidates 也标上', async () => {
    const answer = (c) => (c.startsWith('worktree list') ? listed(MAIN, WT) : '')
    const { out } = await run({ answer, rows: [row()] })

    expect(out.items[0]).toMatchObject({
      disposition: 'candidate',
      outcome: 'dry_run',
      directory: 'unchecked'
    })
    expect(out.totals).toMatchObject({ candidates: 1, shellsPending: 0 })
  })

  it('apply 档不预报：directory 仍 null，后扫证词照旧只进 detail，两列不并', async () => {
    const { out } = await run({
      answer: unregistered,
      rows: [row()],
      params: { ...apply, taskId: 'T-1' }
    })

    expect(out.items[0]).toMatchObject({ reason: 'worktree_unregistered', directory: null })
    expect(out.items[0].detail).toMatch(/^depsShell=/)
    expect(out.totals).toMatchObject({ skipped: 1, shellsPending: 0 })
  })

  it('新列恒在场：没预报就是 0，读侧不必判 undefined', async () => {
    const dry = await run({ answer: unregistered, rows: [row({ branch: 'release/x' })] })
    const scan = await run({ answer: unregistered, rows: [row()], params: apply })

    expect([dry.out.totals.shellsPending, scan.out.totals.shellsPending]).toEqual([0, 0])
    // 全量 apply（没点名 taskId）既不预报也不后扫——F-748 的点名纪律没被这一列绕过。
    expect(scan.out.items[0]).toMatchObject({ directory: null, detail: null })
    expect(sweepDepsShell).not.toHaveBeenCalled()
  })
})

describe('F-753 §2.2 判据纯函数：forecastShell 的取值表', () => {
  it('只认那两个 reason：命中报 present 并回 1', () => {
    for (const reason of ['repo_unresolved', 'worktree_unregistered']) {
      const item = { reason, directory: null }
      expect(forecastShell(item, true)).toBe(1)
      expect(item.directory).toBe('present')
    }
  })

  it('集合外一律 0，且条目一个字都不动（含 reason 为空）', () => {
    for (const reason of [
      'outside_namespace',
      'not_merged',
      'worktree_dir_absent',
      null,
      undefined
    ]) {
      const item = { reason, directory: null }
      expect(forecastShell(item, true)).toBe(0)
      expect(item.directory).toBeNull()
    }
  })

  it('dirExists 严格 true 才算数：false / null / 真值字符串都不预报', () => {
    for (const dirExists of [false, null, undefined, 'true', 1]) {
      const item = { reason: 'repo_unresolved', directory: null }
      expect(forecastShell(item, dirExists)).toBe(0)
      expect(item.directory).toBeNull()
    }
  })
})
