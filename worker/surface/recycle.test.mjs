// D50 的形状层：execFile 桩钉「发了哪些 git 命令、按什么退出码解读」。
// 桩真正钉死的是**破坏性的边界**——干跑一条写命令都不发、未并入的分支永远到不了 remove、
// 假脏（status 报脏而 diff 为空）判成干净。真 git 那一半在 recycle.git.test.mjs。
// T-143 起，`apply:true` 还要显式选仓（repo 或 allRepos:true），所以下面凡是走执行档的用例都带
// `allRepos: true`：那是护栏要求的授权形状，不是判据的一部分（判据一条没变）。

import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { createRecycleSurface } from './recycle.mjs'
import {
  isDirtyGateRefusal,
  matchRepos,
  parseWorktreeList,
  RECYCLE_AUDIT_KINDS,
  RECYCLE_DIRECTORY_STATES,
  RECYCLE_OUTCOMES,
  RECYCLE_SKIP_REASONS,
  recyclePathKey
} from './recycle-contract.mjs'

const MAIN = '/repo'
const WT = '/repo/.wt/T-1'
const BRANCH = 'fleet-agent/T-1'
const DIRTY_GATE = `fatal: '${WT}' contains modified or untracked files, use --force to delete it`

/** `git worktree list --porcelain` 的构造器：首条 = 主工作树（git 的固定顺序）。 */
const wtList = (...entries) => `${entries.join('\n')}\n`
const entry = (path, branch) =>
  `worktree ${path}\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/${branch}\n`
/** detach 态记录（PRD §3.3）：没有 `branch` 行，git 只给 HEAD 与 `detached` 标记。 */
const detachedEntry = (path) =>
  `worktree ${path}\nHEAD 0000000000000000000000000000000000000000\ndetached\n`

/**
 * git 应答桩：`spec` 是「命令前缀 → 应答队列」（数组按调用顺序消费，耗尽后重复末项；函数项按
 * `(command, index, options)` 现算）。应答形如 `{ stdout }` 或 `{ code, stderr }`（非零退出）。
 * 没登记的命令 = 抛错，逼测试承认每一次调用。
 */ function makeGit(spec) {
  const seen = new Map()
  const calls = []
  const execFile = async (file, args, options) => {
    const command = args.filter((a) => a !== '--no-optional-locks').join(' ')
    calls.push({ command, cwd: options?.cwd, args })
    const key = Object.keys(spec).find((k) => command === k || command.startsWith(k))
    if (key === undefined) throw new Error(`未预期的 git 调用：${command}`)
    const queue = Array.isArray(spec[key]) ? spec[key] : [spec[key]]
    const index = seen.get(key) ?? 0
    seen.set(key, index + 1)
    const reply = queue[Math.min(index, queue.length - 1)] ?? {}
    const shaped = typeof reply === 'function' ? reply(command, index, options) : reply
    if (shaped.code !== undefined && shaped.code !== 0) {
      throw Object.assign(new Error(`Command failed: git ${command}`), {
        code: shaped.code,
        stderr: shaped.stderr ?? '',
        stdout: shaped.stdout ?? ''
      })
    }
    return { stdout: shaped.stdout ?? '', stderr: shaped.stderr ?? '' }
  }
  return {
    execFile,
    calls,
    commands: () => calls.map((c) => c.command),
    writes: () =>
      calls
        .map((c) => c.command)
        .filter((c) => c.startsWith('worktree remove') || c.startsWith('branch -d'))
  }
}

const makeStore = (rows) => {
  const audits = []
  return {
    audits,
    store: {
      listTasks: async () => rows,
      getTask: async (id) => rows.find((row) => row.id === id) ?? null,
      appendAudit: async (kind, detail) => {
        audits.push({ kind, detail })
      }
    }
  }
}

const row = (over = {}) => ({
  id: 'T-1',
  status: 'done',
  branch: BRANCH,
  worktreePath: WT,
  ...over
})

const openGate = { isEnabled: async () => true, refusal: (action) => `闸门拒绝：${action}` }
const closedGate = {
  isEnabled: async () => false,
  refusal: (action) => `闸门拒绝：${action}`,
  notice: () => '闸门已关'
}

/** 统一接线：闸门默认开着、目录默认存在（形状层只关心 git 怎么说），注入项按需覆盖。 */
function surfaceOf(deps) {
  return createRecycleSurface({ directGit: openGate, pathExists: () => true, ...deps })
}

/**
 * 一条「已并入 + 干净」候选所需的最小读侧应答；各用例按需覆盖某一条。
 * 登记表队列 = [删前, 删后] 两态（assess 与 execute 重解拓扑取删前，删后复查取末项，队列耗尽后重复末项）；
 * `branch --list` 只在**删之后**复查一次，空输出 = 分支已没了。
 */
const cleanWorld = (over = {}) => ({
  'worktree list --porcelain': [
    { stdout: wtList(entry(MAIN, 'main'), entry(WT, BRANCH)) },
    { stdout: wtList(entry(MAIN, 'main')) }
  ],
  'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
  // PRD §3.3：登记的分支名并入之外，还要证树里当前的 HEAD 也已并入（前缀键同时吃 `HEAD main` / `HEAD trunk`）。
  'merge-base --is-ancestor HEAD': { stdout: '' },
  'status --porcelain --untracked-files=all': { stdout: '' },
  'diff --quiet HEAD --': { stdout: '' },
  'branch --list fleet-agent/T-1': { stdout: '' },
  'worktree remove': { stdout: '' },
  'branch -d': { stdout: `Deleted branch ${BRANCH} (was 0000000).` },
  ...over
})

describe('D50 recycle：判据与命令形状（干跑 / 假脏 / -d 拒删）', () => {
  it('干跑：只发读命令，worktree remove 与 branch -d 一次都不出现', async () => {
    const git = makeGit(cleanWorld())
    const { store, audits } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    expect(out.mode).toBe('dry-run')
    expect(out.apply).toBe(false)
    expect(git.writes()).toEqual([])
    expect(git.commands()).toEqual([
      'worktree list --porcelain',
      'merge-base --is-ancestor fleet-agent/T-1 main',
      // PRD §3.3：分支名并入之后紧跟一次 HEAD 复检，cwd 必须是被评的那棵树（问主仓问不出树里的 HEAD）。
      'merge-base --is-ancestor HEAD main',
      'status --porcelain --untracked-files=all'
    ])
    expect(git.calls.map((c) => c.cwd)).toEqual([WT, MAIN, WT, WT])
    expect(out.totals).toMatchObject({ rows: 1, considered: 1, candidates: 1, skipped: 0 })
    expect(out.repos).toEqual([{ mainPath: MAIN, mainline: 'main' }])
    expect(out.items).toHaveLength(1)
    expect(out.items[0]).toMatchObject({
      disposition: 'candidate',
      reason: null,
      merged: true,
      clean: true,
      eolOnly: false,
      outcome: 'dry_run',
      directory: 'unchecked'
    })
    // 干跑的账目只有一条汇总：100 行候选不该刷 100 条审计。
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.plan])
    expect(audits[0].detail).toMatchObject({ apply: false })
    expect(audits[0].detail.totals.candidates).toBe(1)
  })

  it('显式 apply 才动手：remove + branch -d 各一次，且用的是 -d 不是 -D', async () => {
    const git = makeGit(cleanWorld())
    const { store, audits } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(git.writes()).toEqual([`worktree remove ${WT}`, 'branch -d fleet-agent/T-1'])
    expect(git.commands().some((c) => c.includes('-D'))).toBe(false)
    expect(out.items[0]).toMatchObject({ outcome: 'recycled', directory: 'removed' })
    expect(out.totals.recycled).toBe(1)
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.apply, RECYCLE_AUDIT_KINDS.plan])
    expect(audits[0].detail).toEqual({
      taskId: 'T-1',
      branch: BRANCH,
      worktreePath: WT,
      outcome: 'recycled',
      directory: 'removed'
    })
  })

  it('判据 1：未并入（merge-base 退出 1）短路跳过，remove 根本不发', async () => {
    const git = makeGit(
      cleanWorld({
        'merge-base --is-ancestor fleet-agent/T-1 main': { code: 1, stderr: '' }
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({
      disposition: 'skip',
      reason: 'not_merged',
      merged: false,
      clean: null
    })
    expect(git.commands().some((c) => c.startsWith('status'))).toBe(false)
    expect(git.writes()).toEqual([])
    expect(out.skippedByReason).toEqual({ not_merged: 1 })
  })

  /**
   * PRD §3.3：库里那条分支「已并入」≠ 树里的 HEAD 已并入。detach 之后在树里另起的提交只存在于
   * 这份副本，照旧走 remove 就是把它们一起删掉，而台账上写的可是「已并入 main」。
   * 三条分别钉住：拒绝删除、detach 本身不是保留理由、探针问不出时宁可少删。
   */
  it('判据 1 的 HEAD 复检：登记的分支已并入而树里 HEAD 未并入（detached 另起提交）⇒ 跳过且 remove 不发', async () => {
    const git = makeGit(
      cleanWorld({
        'worktree list --porcelain': [
          { stdout: wtList(entry(MAIN, 'main'), detachedEntry(WT)) },
          { stdout: wtList(entry(MAIN, 'main')) }
        ],
        'merge-base --is-ancestor HEAD': { code: 1, stderr: '' }
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(RECYCLE_SKIP_REASONS).toContain(out.items[0].reason)
    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'head_not_merged' })
    // 短路在判据 2 之前：status 一次都不起，写命令更是零。
    expect(git.commands()).toEqual([
      'worktree list --porcelain',
      'merge-base --is-ancestor fleet-agent/T-1 main',
      'merge-base --is-ancestor HEAD main'
    ])
    expect(git.calls[2].cwd).toBe(WT)
    expect(git.commands().some((c) => c.startsWith('status'))).toBe(false)
    expect(git.writes()).toEqual([])
    expect(out.items[0].detail).toContain('HEAD 未并入 main')
    expect(out.items[0].detail).toContain('detach')
    expect(out.skippedByReason).toEqual({ head_not_merged: 1 })
  })

  it('判据 1 的 HEAD 复检：detached 而 HEAD 确已并入主线 ⇒ 照旧是候选（detach 本身不是保留理由）', async () => {
    const git = makeGit(
      cleanWorld({
        'worktree list --porcelain': [
          { stdout: wtList(entry(MAIN, 'main'), detachedEntry(WT)) },
          { stdout: wtList(entry(MAIN, 'main')) }
        ]
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({ disposition: 'candidate', outcome: 'recycled' })
    expect(git.writes()).toEqual([`worktree remove ${WT}`, `branch -d ${BRANCH}`])
    expect(out.totals).toMatchObject({ candidates: 1, skipped: 0, recycled: 1 })
  })

  it('判据 1 的 HEAD 复检问不出（非零退出）⇒ probe_unavailable + stderr 摘要，绝不猜成已并入', async () => {
    const git = makeGit(
      cleanWorld({
        'merge-base --is-ancestor HEAD': { code: 128, stderr: 'fatal: ambiguous argument HEAD' }
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'probe_unavailable' })
    expect(out.items[0].detail).toContain('ambiguous argument')
    expect(git.writes()).toEqual([])
    expect(out.skippedByReason).toEqual({ probe_unavailable: 1 })
  })

  it('判据说已并入而 git 的 -d 拒删：独立结局 branch_delete_refused，绝不改用 -D 硬删', async () => {
    const git = makeGit(
      cleanWorld({
        'branch -d': [
          {
            code: 1,
            stderr: `error: the branch '${BRANCH}' is not fully merged.`
          }
        ],
        // 分支还在（复查读数与 -d 的拒绝一致）。
        'branch --list fleet-agent/T-1': { stdout: `* ${BRANCH}\n` }
      })
    )
    const { store, audits } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(git.writes()).toEqual([`worktree remove ${WT}`, 'branch -d fleet-agent/T-1'])
    expect(out.items[0]).toMatchObject({
      outcome: 'branch_delete_refused',
      directory: 'removed',
      detail: `error: the branch '${BRANCH}' is not fully merged.`
    })
    expect(out.totals).toMatchObject({ recycled: 0, branchRefused: 1 })
    expect(audits.find((a) => a.kind === RECYCLE_AUDIT_KINDS.apply).detail.outcome).toBe(
      'branch_delete_refused'
    )
  })

  it('判据 2 的 CRLF 陷阱：status 报脏而 diff --quiet 干净 → 判为干净（不是 uncommitted_changes）', async () => {
    const git = makeGit(
      cleanWorld({
        'status --porcelain --untracked-files=all': { stdout: ' M tracked.mjs\n' }
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    expect(git.commands()).toContain('diff --quiet HEAD --')
    expect(out.items[0]).toMatchObject({
      disposition: 'candidate',
      clean: true,
      eolOnly: true,
      outcome: 'dry_run'
    })
    expect(out.skippedByReason).toEqual({})
    expect(out.totals.candidates).toBe(1)
  })

  it('真脏三态各归其名：未跟踪 / 内容差异 / 计数触到护栏下界，都不许判干净', async () => {
    const rows = [
      row({ id: 'T-1', branch: 'fleet-agent/T-1', worktreePath: '/repo/.wt/T-1' }),
      row({ id: 'T-2', branch: 'fleet-agent/T-2', worktreePath: '/repo/.wt/T-2' }),
      row({ id: 'T-3', branch: 'fleet-agent/T-3', worktreePath: '/repo/.wt/T-3' })
    ]
    // 501 行才触发护栏（数到第 501 条时已数满 500）：此时 truncated:true，未跟踪条目还没看完。
    const many = `${Array.from({ length: 501 }, (_, i) => ` M f${i}.mjs`).join('\n')}\n`
    const dirty = {
      '/repo/.wt/T-1': `?? ${BRANCH}/note.md\n`,
      '/repo/.wt/T-2': ' M tracked.mjs\n',
      '/repo/.wt/T-3': many
    }
    const git = makeGit(
      cleanWorld({
        'worktree list --porcelain': {
          stdout: wtList(entry(MAIN, 'main'), ...rows.map((r) => entry(r.worktreePath, r.branch)))
        },
        'merge-base --is-ancestor': { stdout: '' },
        'status --porcelain --untracked-files=all': (command, index, options) => ({
          stdout: dirty[options.cwd]
        }),
        'diff --quiet HEAD --': { code: 1, stderr: '' }
      })
    )
    const { store } = makeStore(rows)
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    expect(out.items.map((i) => i.reason)).toEqual([
      'untracked_files',
      'uncommitted_changes',
      'uncommitted_changes'
    ])
    expect(out.items.map((i) => i.clean)).toEqual([false, false, false])
    expect(git.writes()).toEqual([])
    expect(out.skippedByReason).toEqual({ untracked_files: 1, uncommitted_changes: 2 })
  })

  it('EOL 假脏的第二道闸：git 自己的脏闸门挡下首删，重证干净后才补一次 --force，并记 forced', async () => {
    const git = makeGit(
      cleanWorld({
        'status --porcelain --untracked-files=all': { stdout: ' M tracked.mjs\n' },
        'worktree remove': [{ code: 128, stderr: DIRTY_GATE }, { stdout: '' }]
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(git.writes()).toEqual([
      `worktree remove ${WT}`,
      `worktree remove --force ${WT}`,
      'branch -d fleet-agent/T-1'
    ])
    expect(out.items[0]).toMatchObject({ eolOnly: true, forced: 'eol-only', outcome: 'recycled' })
  })

  it('--force 补档只认假脏：脏闸门之外的失败不重试；重证时发现有未跟踪文件也不给 force', async () => {
    // 这两档的登记表都**仍然含该路径**（remove 没成功），于是复查把结论钉在 remove_failed。
    const stillRegistered = { stdout: wtList(entry(MAIN, 'main'), entry(WT, BRANCH)) }
    const otherFailure = makeGit(
      cleanWorld({
        'worktree list --porcelain': stillRegistered,
        'worktree remove': { code: 128, stderr: 'fatal: cannot lock a ref' }
      })
    )
    const refused = surfaceOf({
      ...makeStore([row()]),
      execFile: otherFailure.execFile,
      directGit: openGate,
      pathExists: () => true
    })
    const outA = await refused.recycle({ apply: true, allRepos: true })
    expect(otherFailure.writes()).toEqual([`worktree remove ${WT}`])
    expect(outA.items[0]).toMatchObject({ outcome: 'remove_failed', forced: null })

    // 首判假脏，动手前重证却发现多了未跟踪条目 → 闸门关掉，force 到不了它面前。
    const git = makeGit(
      cleanWorld({
        'worktree list --porcelain': stillRegistered,
        'status --porcelain --untracked-files=all': [
          { stdout: ' M tracked.mjs\n' },
          { stdout: ' M tracked.mjs\n?? sneaky.mjs\n' }
        ],
        'worktree remove': { code: 128, stderr: DIRTY_GATE }
      })
    )
    const surface = surfaceOf({
      ...makeStore([row()]),
      execFile: git.execFile,
      directGit: openGate
    })
    const out = await surface.recycle({ apply: true, allRepos: true })
    expect(git.writes()).toEqual([`worktree remove ${WT}`])
    expect(out.items[0]).toMatchObject({ outcome: 'remove_failed', forced: null })
  })

  it('Windows 语义：remove 报 Permission denied 而 worktree list 已不含该路径 → 目录残留是独立结局', async () => {
    const git = makeGit(
      cleanWorld({
        'worktree remove': {
          code: 128,
          stderr: `error: failed to delete '${WT}': Permission denied`
        }
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => true
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    // 结论来自复查（元数据已注销、分支已删），不是来自 remove 的退出码。
    expect(out.items[0]).toMatchObject({
      outcome: 'recycled_dir_pending',
      directory: 'pending',
      detail: `error: failed to delete '${WT}': Permission denied depsShell=absent links=0 dirs=0`
    })
    expect(out.ok).toBe(true)
    expect(out.totals).toMatchObject({ recycled: 0, dirPending: 1 })
    expect(git.writes()).toEqual([`worktree remove ${WT}`, 'branch -d fleet-agent/T-1'])
  })

  it('复查说还在册 = 没删掉：remove 退出 0 也不算成功', async () => {
    const git = makeGit(
      cleanWorld({
        'worktree list --porcelain': [
          { stdout: wtList(entry(MAIN, 'main'), entry(WT, BRANCH)) },
          { stdout: wtList(entry(MAIN, 'main'), entry(WT, BRANCH)) }
        ]
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => true
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(git.writes()).toEqual([`worktree remove ${WT}`])
    expect(out.items[0]).toMatchObject({ outcome: 'remove_failed', directory: 'present' })
    expect(out.totals.removeFailed).toBe(1)
  })

  it('判据 3 的三条边界：命名空间外 / 主线工作树本身 / 未登记路径，一律不动', async () => {
    const git = makeGit(cleanWorld())
    const rows = [
      row({ id: 'T-1', branch: 'main' }),
      row({ id: 'T-2', worktreePath: MAIN }),
      row({ id: 'T-3', worktreePath: '/repo/nowhere' })
    ]
    const { store } = makeStore(rows)
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => true
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items.map((i) => i.reason)).toEqual([
      'outside_namespace',
      'mainline_checkout',
      'worktree_unregistered'
    ])
    expect(git.writes()).toEqual([])
    // 命名空间外的分支连 git 都不起（103 条分支里绝大多数属于别人，白 spawn 100 次是事故）。
    expect(git.commands()).toEqual(['worktree list --porcelain', 'worktree list --porcelain'])
  })

  it('脏探针读不到 = 不知道，不等于干净；库里挂着而目录已不在 = worktree_dir_absent', async () => {
    const git = makeGit(cleanWorld())
    const { store } = makeStore([row({ worktreePath: WT })])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      dirtyProbe: async () => null
    })

    const out = await surface.recycle({})
    expect(out.items[0]).toMatchObject({ reason: 'probe_unavailable', clean: false })
    expect(git.writes()).toEqual([])

    const gone = makeGit({
      'worktree list --porcelain': { stdout: wtList(entry(MAIN, 'main')) }
    })
    const surface2 = surfaceOf({
      ...makeStore([row({ worktreePath: '/repo/old-wt' })]),
      execFile: gone.execFile,
      directGit: openGate,
      pathExists: () => false
    })
    const out2 = await surface2.recycle({})
    expect(out2.items[0].reason).toBe('worktree_dir_absent')
    expect(gone.writes()).toEqual([])
  })

  it('limit 只截执行档：多余候选仍列在 items 里并标 deferred_by_limit', async () => {
    const rows = [
      row({ id: 'T-1', branch: 'fleet-agent/T-1' }),
      row({ id: 'T-2', branch: 'fleet-agent/T-2', worktreePath: '/repo/.wt/T-2' })
    ]
    const full = wtList(entry(MAIN, 'main'), ...rows.map((r) => entry(r.worktreePath, r.branch)))
    const afterT1 = wtList(entry(MAIN, 'main'), entry('/repo/.wt/T-2', 'fleet-agent/T-2'))
    const git = makeGit(
      cleanWorld({
        // 4 次读册：两行各自 assess → execute 里重解拓扑 → 删后复查（队列耗尽后重复末项）。
        'worktree list --porcelain': [
          { stdout: full },
          { stdout: full },
          { stdout: full },
          { stdout: afterT1 }
        ],
        'merge-base --is-ancestor': { stdout: '' }
      })
    )
    const { store } = makeStore(rows)
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true, limit: 1 })

    expect(out.totals).toMatchObject({ candidates: 2, recycled: 1, deferred: 1 })
    expect(out.items.map((i) => i.outcome)).toEqual(['recycled', 'deferred_by_limit'])
    expect(git.writes()).toEqual(['worktree remove /repo/.wt/T-1', 'branch -d fleet-agent/T-1'])
  })

  it('闸门关闭：拒绝在任何 git 调用之前，且落 recycle.refused', async () => {
    const git = makeGit(cleanWorld())
    const { store, audits } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: closedGate })

    // 不带任何范围：闸门关闭要拿**闸门**的拒绝，而不是 scope 的（护栏不许新开无闸门通道）。
    const out = await surface.recycle({ apply: true })

    expect(git.commands()).toEqual([])
    expect(out.ok).toBe(false)
    expect(out.error).toContain('闸门拒绝')
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.refused])
    expect(audits[0].detail).toEqual({ apply: true, reason: 'gate_closed' })
  })

  it('参数校验与非回收态：taskId 点名要给出「为什么不动」，未知 id 抛错', async () => {
    const git = makeGit(cleanWorld())
    const surface = surfaceOf({
      ...makeStore([row({ id: 'T-9', status: 'running' })]),
      execFile: git.execFile,
      directGit: openGate
    })

    const out = await surface.recycle({ taskId: 'T-9', apply: true, allRepos: true })
    expect(out.items[0]).toMatchObject({
      disposition: 'skip',
      reason: 'status_not_recyclable',
      status: 'running'
    })
    expect(git.commands()).toEqual([])

    await expect(surface.recycle({ taskId: '  ' })).rejects.toThrow(/taskId 必须是非空字符串/)
    await expect(surface.recycle({ limit: 0 })).rejects.toThrow(/limit 必须是 ≥1 的整数/)
    await expect(surface.recycle({ repo: 42 })).rejects.toThrow(/repo 必须是字符串/)
    await expect(surface.recycle({ taskId: 'nope' })).rejects.toThrow(/任务 nope 不存在/)
  })

  // F-734：真机事故是评审侧传了 `taskIds`（复数，这个入参名从来不存在），旧代码逐键取它认识的键、
  // 静默忽略不认识的，于是那次 apply 等价于「省略 taskId 的全量扫描」——拼错一个参数名就把
  // 「只清两条已合并分支」变成「扫全仓删分支」，而返回体一路 ok:true。下面三形钉的就是这道闸。
  it('未知入参当场抛：文案同时点名未知键与允许清单，且抛在任何 git 调用之前', async () => {
    const git = makeGit(cleanWorld())
    const { store, audits } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const dry = await surface.recycle({ taskIds: ['T-178', 'T-179'] }).catch((error) => error)
    expect(dry).toBeInstanceOf(Error)
    expect(dry.message.startsWith('fleet.recycle: ')).toBe(true)
    expect(dry.message).toContain('"taskIds"')
    expect(dry.message).toContain('apply|taskId|limit|repo|allRepos')

    // 干跑与执行档同口径：不许「干跑能过、apply 才炸」，也不许反过来只在 apply 上拦。
    const applied = await surface
      .recycle({ apply: true, allRepos: true, taskIds: ['T-178'] })
      .catch((error) => error)
    expect(applied).toBeInstanceOf(Error)
    expect(applied.message).toContain('"taskIds"')

    expect(git.commands()).toEqual([])
    expect(audits).toEqual([])
  })

  it('多个未知键全部点名，且顺序与书写顺序无关（字典序）', async () => {
    const git = makeGit(cleanWorld())
    const surface = surfaceOf({
      ...makeStore([row()]),
      execFile: git.execFile,
      directGit: openGate
    })

    const once = await surface
      .recycle({ zzz: 1, aaa: 2, mmm: 3, taskId: 'T-1' })
      .catch((error) => error)
    expect(once.message).toContain('"aaa"、"mmm"、"zzz"')
    const again = await surface
      .recycle({ mmm: 3, zzz: 1, taskId: 'T-1', aaa: 2 })
      .catch((error) => error)
    expect(again.message).toBe(once.message)
  })

  it('加闸不许改既有口径：已知键传 null 仍放行，五个允许键各自都还收得下', async () => {
    const git = makeGit(cleanWorld())
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    // limit / repo 的 null 是既有契约（`:612`/`:618` 显式允许），不许被未知键校验顺带收紧。
    const nulled = await surface.recycle({ limit: null, repo: null })
    expect(nulled.ok).toBe(true)
    expect(nulled.mode).toBe('dry-run')
    expect(nulled.limit).toBe(null)
    expect(nulled.repo).toBe(null)
    expect(nulled.totals.candidates).toBe(1)

    // 允许清单上的每一个键都能一次给全（清单挪错一位，这里就会红）。
    // 另起一套桩：cleanWorld 的 worktree list 是「删前 / 删后」队列，第二次调用会拿到删后那态。
    const fresh = makeGit(cleanWorld())
    const every = await surfaceOf({
      ...makeStore([row()]),
      execFile: fresh.execFile,
      directGit: openGate
    }).recycle({ apply: false, taskId: 'T-1', limit: null, repo: null, allRepos: false })
    expect(every.taskId).toBe('T-1')
    expect(every.totals.candidates).toBe(1)
  })

  it('多项目库：每行自己解析主线，A 仓库的登记表不能把 B 仓库误判成未登记', async () => {
    const other = '/other-repo'
    const otherWt = '/other-repo/.wt/T-2'
    const git = makeGit({
      'worktree list --porcelain': (command, index, options) =>
        options.cwd === otherWt || options.cwd === other
          ? { stdout: wtList(entry(other, 'trunk'), entry(otherWt, 'fleet-agent/T-2')) }
          : { stdout: wtList(entry(MAIN, 'main'), entry(WT, BRANCH)) },
      'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
      'merge-base --is-ancestor HEAD': { stdout: '' },
      'merge-base --is-ancestor fleet-agent/T-2 trunk': { stdout: '' },
      'status --porcelain --untracked-files=all': { stdout: '' }
    })
    const rows = [row(), row({ id: 'T-2', branch: 'fleet-agent/T-2', worktreePath: otherWt })]
    const { store } = makeStore(rows)
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    expect(out.repos).toEqual([
      { mainPath: MAIN, mainline: 'main' },
      { mainPath: other, mainline: 'trunk' }
    ])
    expect(out.items.map((i) => [i.mainline, i.disposition])).toEqual([
      ['main', 'candidate'],
      ['trunk', 'candidate']
    ])
    expect(out.totals.candidates).toBe(2)
  })

  it('Windows 写法差异：store 记反斜杠、git 吐正斜杠，登记比对仍要认（否则整条通道静默空转）', async () => {
    const winList = [
      {
        stdout: wtList(
          entry('C:/repo', 'main'),
          entry('C:/repo/.wt/T-1', 'fleet-agent/T-1'),
          entry('C:/repo/.wt/T-2', 'fleet-agent/T-2')
        )
      },
      { stdout: wtList(entry('C:/repo', 'main'), entry('C:/repo/.wt/T-2', 'fleet-agent/T-2')) }
    ]
    const git = makeGit({
      'worktree list --porcelain': winList,
      'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
      'merge-base --is-ancestor HEAD': { stdout: '' },
      'status --porcelain --untracked-files=all': { stdout: '' },
      'branch --list fleet-agent/T-1': { stdout: '' },
      'worktree remove': { stdout: '' },
      'branch -d': { stdout: 'Deleted branch fleet-agent/T-1 (was 0000000).' }
    })
    // 库里挂的是宿主按平台拼的写法，大小写也和 git 的输出差一个盘符。
    const rows = [row({ worktreePath: 'c:\\repo\\.wt\\T-1' })]
    const surface = surfaceOf({
      ...makeStore(rows),
      execFile: git.execFile,
      directGit: openGate,
      platform: 'win32',
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({ disposition: 'candidate', outcome: 'recycled' })
    expect(out.repos).toEqual([{ mainPath: 'C:/repo', mainline: 'main' }])
    // 归一只发生在比对里：交给 git 的 cwd 与参数保持原串。
    expect(git.calls[0].cwd).toBe('c:\\repo\\.wt\\T-1')
    expect(git.writes()).toEqual([
      'worktree remove c:\\repo\\.wt\\T-1',
      'branch -d fleet-agent/T-1'
    ])
  })

  it('POSIX 上大小写是真的区别：不把 /Repo 认成 /repo，也不许顺手改原串', async () => {
    const git = makeGit({
      'worktree list --porcelain': { stdout: wtList(entry('/repo', 'main')) }
    })
    const surface = surfaceOf({
      ...makeStore([row({ worktreePath: '/Repo/.wt/T-1' })]),
      execFile: git.execFile,
      directGit: openGate,
      platform: 'linux',
      pathExists: () => true
    })

    const out = await surface.recycle({})

    expect(out.items[0].reason).toBe('worktree_unregistered')
    expect(git.writes()).toEqual([])
    expect(recyclePathKey('/Repo/.wt/T-1/', 'linux')).toBe('/Repo/.wt/T-1')
    expect(recyclePathKey('C:\\repo\\.wt\\T-1\\', 'win32')).toBe('c:/repo/.wt/t-1')
  })

  it('审计里只有 id / 分支 / 路径 / 枚举：git 的 stderr 原文一行都不进', async () => {
    const git = makeGit(
      cleanWorld({
        'merge-base --is-ancestor fleet-agent/T-1 main': [
          {
            code: 128,
            stderr: `fatal: not something ${MAIN}/secrets/token.env ${WT}/private/diary.md ${DIRTY_GATE}`
          }
        ]
      })
    )
    const { store, audits } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({ reason: 'probe_unavailable' })
    const json = JSON.stringify(audits)
    expect(json).not.toContain('fatal:')
    expect(json).not.toContain('token.env')
    expect(json).not.toContain('diary.md')
    // 失败摘要留在返回体里（给审核人看），只截一行。
    expect(out.items[0].detail).toContain('fatal: not something')
  })

  it('枚举闭合：任何一条 reason / outcome / directory 都必须在契约枚举里', async () => {
    const git = makeGit(
      cleanWorld({
        'merge-base --is-ancestor fleet-agent/T-2 main': { code: 1, stderr: '' },
        'status --porcelain --untracked-files=all': { stdout: ' M tracked.mjs\n' },
        'diff --quiet HEAD --': { code: 1, stderr: '' }
      })
    )
    const rows = [
      row({ id: 'T-1' }),
      row({ id: 'T-2', branch: 'fleet-agent/T-2' }),
      row({ id: 'T-3', status: 'wait_review' }),
      row({ id: 'T-4', branch: '' }),
      row({ id: 'T-5', worktreePath: '' })
    ]
    const { store } = makeStore(rows)
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    for (const item of out.items) {
      if (item.reason !== null) expect(RECYCLE_SKIP_REASONS).toContain(item.reason)
      if (item.outcome !== null) expect(RECYCLE_OUTCOMES).toContain(item.outcome)
      if (item.directory !== null) expect(RECYCLE_DIRECTORY_STATES).toContain(item.directory)
      expect(['candidate', 'skip']).toContain(item.disposition)
    }
    expect(out.totals.skipped + out.totals.candidates + out.totals.outOfScope).toBe(
      out.items.length
    )
  })
})

// —— T-143 的两仓世界：旗舰仓 + 用户另一个真实项目，mainline 还不同名（写死 main 正是这单要防的坑）。
const OTHER = '/other-repo'
const OTHER_WT = '/other-repo/.wt/T-2'
const mainFull = wtList(entry(MAIN, 'main'), entry(WT, 'fleet-agent/T-1'))
const mainAfter = wtList(entry(MAIN, 'main'))
const otherFull = wtList(entry(OTHER, 'trunk'), entry(OTHER_WT, 'fleet-agent/T-2'))
const otherAfter = wtList(entry(OTHER, 'trunk'))

/** 每仓第 1 次列 = 删前（assess 用），之后 = 删后（复查用）；按 cwd 归仓，两仓的账不许串台。 */
function twoRepoList() {
  const counts = new Map()
  return (command, index, options) => {
    const cwd = String(options?.cwd ?? '').replace(/\\/g, '/')
    const other = cwd === OTHER || cwd.startsWith(`${OTHER}/`)
    const key = other ? 'other' : 'main'
    const seen = (counts.get(key) ?? 0) + 1
    counts.set(key, seen)
    if (other) return { stdout: seen === 1 ? otherFull : otherAfter }
    return { stdout: seen === 1 ? mainFull : mainAfter }
  }
}

const twoRepoRows = () => [
  row({ id: 'T-1', branch: 'fleet-agent/T-1', worktreePath: WT }),
  row({ id: 'T-2', branch: 'fleet-agent/T-2', worktreePath: OTHER_WT })
]

/** 两仓各一条「已并入 + 干净」候选：不带范围维度时一次 apply 会把两个仓一起删。 */
const twoRepoWorld = () => ({
  'worktree list --porcelain': twoRepoList(),
  'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
  'merge-base --is-ancestor HEAD': { stdout: '' },
  'merge-base --is-ancestor fleet-agent/T-2 trunk': { stdout: '' },
  'status --porcelain --untracked-files=all': { stdout: '' },
  'diff --quiet HEAD --': { stdout: '' },
  'branch --list': { stdout: '' },
  'worktree remove': { stdout: '' },
  'branch -d': { stdout: 'Deleted branch (was 0000000).' }
})

const twoRepoSurface = (over = {}) => {
  const git = makeGit(twoRepoWorld())
  const { store, audits } = makeStore(twoRepoRows())
  return { git, audits, surface: surfaceOf({ store, execFile: git.execFile, ...over }) }
}

describe('T-143 范围维度：repo 过滤器与 outOfScope 分账', () => {
  it('干跑单仓视图：仓外的候选进 outOfScope 而不是 skipped，恒等式仍然数得回来', async () => {
    const { git, surface } = twoRepoSurface({ directGit: openGate })

    const out = await surface.recycle({ repo: 'other-repo' })

    expect(out.repo).toBe('other-repo')
    expect(out.allRepos).toBe(false)
    expect(out.repoFilter).toEqual({ matched: [OTHER], unmatched: null, reason: null })
    // repos[] 仍是全量扫到的两个仓：范围外还有哪些仓必须看得见，不然「0 候选」会被读成「没东西可回收」。
    expect(out.repos).toEqual([
      { mainPath: MAIN, mainline: 'main' },
      { mainPath: OTHER, mainline: 'trunk' }
    ])
    expect(out.items.map((i) => [i.taskId, i.inScope, i.outcome])).toEqual([
      ['T-1', false, 'out_of_scope'],
      ['T-2', true, 'dry_run']
    ])
    expect(RECYCLE_OUTCOMES).toContain('out_of_scope')
    expect(out.totals).toMatchObject({ considered: 2, candidates: 1, skipped: 0, outOfScope: 1 })
    expect(out.skippedByReason).toEqual({})
    expect(out.totals.skipped + out.totals.candidates + out.totals.outOfScope).toBe(
      out.totals.considered
    )
    expect(git.writes()).toEqual([])
  })

  it('未知仓 / 空串 repo = 0 候选，绝不退化成「没匹配上就全来」，apply 也一条写命令都不发', async () => {
    const unknown = twoRepoSurface({ directGit: openGate, pathExists: () => false })
    const out = await unknown.surface.recycle({ repo: 'no-such-repo', apply: true })

    expect(out.ok).toBe(true)
    expect(out.repoFilter).toEqual({
      matched: [],
      unmatched: 'no-such-repo',
      reason: 'repo_filter_no_match'
    })
    expect(out.totals).toMatchObject({ candidates: 0, skipped: 0, outOfScope: 2, recycled: 0 })
    expect(unknown.git.writes()).toEqual([])

    const blank = twoRepoSurface({ directGit: openGate })
    const out2 = await blank.surface.recycle({ repo: '   ' })
    expect(out2.repoFilter).toEqual({ matched: [], unmatched: '', reason: 'repo_filter_no_match' })
    expect(out2.totals.candidates).toBe(0)
    expect(out2.items.every((i) => i.inScope === false && i.outcome === 'out_of_scope')).toBe(true)
    expect(blank.git.writes()).toEqual([])
  })

  it('apply + repo：只对被授权那个仓发 remove/branch -d，另一仓一条都不碰', async () => {
    const { git, audits, surface } = twoRepoSurface({
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, repo: `${MAIN}/` })

    expect(git.writes()).toEqual([`worktree remove ${WT}`, 'branch -d fleet-agent/T-1'])
    expect(out.items.map((i) => [i.taskId, i.outcome])).toEqual([
      ['T-1', 'recycled'],
      ['T-2', 'out_of_scope']
    ])
    expect(out.totals).toMatchObject({ candidates: 1, recycled: 1, outOfScope: 1, skipped: 0 })
    // 范围外那条不许留下执行审计：apply 审计 = 真动过的条目，一条都不许多。
    expect(
      audits.filter((a) => a.kind === RECYCLE_AUDIT_KINDS.apply).map((a) => a.detail.taskId)
    ).toEqual(['T-1'])
  })

  it('一个 repo 值命中两个仓：拒绝执行、把候选 mainPath 列回去，绝不替调用方挑一个', async () => {
    const wtA = '/projects/app/.wt/T-1'
    const wtB = '/forks/app/.wt/T-2'
    const git = makeGit({
      'worktree list --porcelain': (command, index, options) => {
        const forks = String(options.cwd).replace(/\\/g, '/').startsWith('/forks')
        return {
          stdout: forks
            ? wtList(entry('/forks/app', 'trunk'), entry(wtB, 'fleet-agent/T-2'))
            : wtList(entry('/projects/app', 'main'), entry(wtA, 'fleet-agent/T-1'))
        }
      },
      'merge-base --is-ancestor': { stdout: '' },
      'status --porcelain --untracked-files=all': { stdout: '' }
    })
    const { store, audits } = makeStore([
      row({ id: 'T-1', branch: 'fleet-agent/T-1', worktreePath: wtA }),
      row({ id: 'T-2', branch: 'fleet-agent/T-2', worktreePath: wtB })
    ])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ repo: 'app', apply: true })

    expect(out.ok).toBe(false)
    expect(out.apply).toBe(false)
    expect(out.repoFilter).toEqual({
      matched: [],
      unmatched: 'app',
      reason: 'repo_filter_ambiguous'
    })
    expect(out.error).toEqual({
      code: 'recycle.repo_ambiguous',
      reason: expect.stringContaining('同时命中 2 个仓'),
      repos: ['/projects/app', '/forks/app']
    })
    expect(git.writes()).toEqual([])
    // 拒绝路径只落一条 recycle.refused（与闸门关闭同形）：候选仓已经在 detail 里，不再补 plan。
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.refused])
    expect(audits[0].detail).toEqual({
      apply: true,
      reason: 'repo_filter_ambiguous',
      repos: ['/projects/app', '/forks/app']
    })
  })

  it('platform 必须透进过滤器：win32 上大小写/反斜杠写法命中，POSIX 上同样写法不命中', async () => {
    const rows = [row({ worktreePath: 'c:\\repo\\.wt\\T-1' })]
    const world = () => ({
      'worktree list --porcelain': {
        stdout: wtList(entry('C:/repo', 'main'), entry('C:/repo/.wt/T-1', 'fleet-agent/T-1'))
      },
      'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
      'merge-base --is-ancestor HEAD': { stdout: '' },
      'status --porcelain --untracked-files=all': { stdout: '' }
    })
    const onWin = surfaceOf({
      ...makeStore(rows),
      execFile: makeGit(world()).execFile,
      directGit: openGate,
      platform: 'win32'
    })
    const onPosix = surfaceOf({
      ...makeStore(rows),
      execFile: makeGit(world()).execFile,
      directGit: openGate,
      platform: 'linux'
    })

    expect((await onWin.recycle({ repo: 'C:/REPO' })).repoFilter).toEqual({
      matched: ['C:/repo'],
      unmatched: null,
      reason: null
    })
    expect((await onPosix.recycle({ repo: 'C:/REPO' })).repoFilter).toEqual({
      matched: [],
      unmatched: 'C:/REPO',
      reason: 'repo_filter_no_match'
    })
  })

  it('repo / allRepos / repoFilter 进 plan 审计：全仓视图与单仓视图要分得开', async () => {
    const wide = twoRepoSurface({ directGit: openGate })
    await wide.surface.recycle({})
    const narrow = twoRepoSurface({ directGit: openGate })
    await narrow.surface.recycle({ repo: OTHER })
    const cross = twoRepoSurface({ directGit: openGate })
    await cross.surface.recycle({ allRepos: true })

    const planOf = (audits) => audits.find((a) => a.kind === RECYCLE_AUDIT_KINDS.plan).detail
    expect(planOf(wide.audits)).toMatchObject({ repo: null, allRepos: false, repoFilter: null })
    expect(planOf(narrow.audits)).toMatchObject({
      repo: OTHER,
      allRepos: false,
      repoFilter: { matched: [OTHER] }
    })
    expect(planOf(cross.audits)).toMatchObject({ repo: null, allRepos: true, repoFilter: null })
    expect(planOf(wide.audits).repos).toHaveLength(2)
  })

  it('范围回显与「有没有活可干」无关：空 store 或拓扑全解析不出时，给了 repo 就不报 null', async () => {
    const git = makeGit(twoRepoWorld())
    const out = await surfaceOf({
      ...makeStore([]),
      execFile: git.execFile,
      directGit: openGate
    }).recycle({ repo: 'orca-fleet-console' })

    expect(out.totals.considered).toBe(0)
    expect(out.repoFilter).toEqual({
      matched: [],
      unmatched: 'orca-fleet-console',
      reason: 'repo_filter_no_match'
    })
    expect(git.commands()).toEqual([])

    // 有行但一条拓扑都问不出来：不能把「扫不到仓」读成「没在过滤」。
    const dead = makeGit({
      'worktree list --porcelain': { code: 128, stderr: 'fatal: not a repo' }
    })
    const out2 = await surfaceOf({
      ...makeStore(twoRepoRows()),
      execFile: dead.execFile,
      directGit: openGate
    }).recycle({ repo: 'orca-fleet-console' })

    expect(out2.repos).toEqual([])
    expect(out2.repoFilter).toEqual({
      matched: [],
      unmatched: 'orca-fleet-console',
      reason: 'repo_filter_no_match'
    })
    expect(out2.totals).toMatchObject({ candidates: 0, outOfScope: 0, skipped: 2 })
    expect(dead.writes()).toEqual([])
  })
})

describe('T-143 护栏：破坏性 apply 必须显式选仓（recycle.scope_undetermined）', () => {
  it('apply 不带范围：拒绝、回显本轮扫到的两个仓、只问登记表且一条写命令都不发', async () => {
    const { git, audits, surface } = twoRepoSurface({
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true })

    expect(out.ok).toBe(false)
    expect(out.apply).toBe(false)
    expect(out.mode).toBe('dry-run')
    expect(out.error.code).toBe('recycle.scope_undetermined')
    expect(out.error.reason).toContain('默认跨仓不再是可静默发生的事')
    expect(out.error.repos).toEqual([
      { mainPath: MAIN, mainline: 'main' },
      { mainPath: OTHER, mainline: 'trunk' }
    ])
    expect(out.repos).toEqual(out.error.repos)
    // 拒绝在判据扫描之前：merge-base / status / remove / branch -d 一次都不许出现（桩没登记会抛）。
    expect(git.commands()).toEqual(['worktree list --porcelain', 'worktree list --porcelain'])
    expect(git.writes()).toEqual([])
    expect(out.items).toEqual([])
    expect(out.totals).toMatchObject({ considered: 2, candidates: 0, skipped: 0, outOfScope: 0 })
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.refused])
    expect(audits[0].detail).toEqual({
      apply: true,
      reason: 'scope_undetermined',
      repos: [MAIN, OTHER]
    })
  })

  it('发现的成本是仓数量级：同仓三行只问一次 worktree list，其余 git 命令一条不起', async () => {
    const rows = [
      row({ id: 'T-1', branch: 'fleet-agent/T-1', worktreePath: WT }),
      row({ id: 'T-3', branch: 'fleet-agent/T-3', worktreePath: '/repo/.wt/T-3' }),
      row({ id: 'T-4', branch: 'fleet-agent/T-4', worktreePath: '/repo/.wt/T-4' })
    ]
    const git = makeGit({
      'worktree list --porcelain': {
        stdout: wtList(entry(MAIN, 'main'), ...rows.map((r) => entry(r.worktreePath, r.branch)))
      }
    })
    const { store } = makeStore(rows)
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true })

    expect(git.commands()).toEqual(['worktree list --porcelain'])
    expect(out.error.code).toBe('recycle.scope_undetermined')
    expect(out.error.repos).toEqual([{ mainPath: MAIN, mainline: 'main' }])
    expect(out.totals.considered).toBe(3)
    expect(out.totals.candidates).toBe(0)
    expect(out.items).toEqual([])
  })

  it('allRepos:true 才放行跨仓：两个仓都真删（护栏挡的是默认，不是显式授权）', async () => {
    const { git, surface } = twoRepoSurface({
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.ok).toBe(true)
    expect(out.apply).toBe(true)
    expect(out.allRepos).toBe(true)
    expect(out.repoFilter).toBeNull()
    expect(git.writes()).toEqual([
      `worktree remove ${WT}`,
      'branch -d fleet-agent/T-1',
      `worktree remove ${OTHER_WT}`,
      'branch -d fleet-agent/T-2'
    ])
    expect(out.totals).toMatchObject({ candidates: 2, recycled: 2, outOfScope: 0 })
  })

  it('空串 / 纯空白 repo 不算显式选仓：apply 照样按 scope_undetermined 拒绝', async () => {
    for (const value of ['', '   ']) {
      const { git, surface } = twoRepoSurface({
        directGit: openGate,
        pathExists: () => false
      })
      const out = await surface.recycle({ apply: true, repo: value })

      expect(out.ok).toBe(false)
      expect(out.apply).toBe(false)
      expect(out.error.code).toBe('recycle.scope_undetermined')
      expect(out.repo).toBe('')
      expect(out.repoFilter).toBeNull()
      expect(git.writes()).toEqual([])
    }
  })

  it('默认干跑语义不动：不传 apply、apply 非布尔 true 都不触发护栏，也不发写命令', async () => {
    const plain = twoRepoSurface({ directGit: openGate })
    const out = await plain.surface.recycle({})
    expect(out.mode).toBe('dry-run')
    expect(out.apply).toBe(false)
    expect(out.ok).toBe(true)
    expect(out.totals.candidates).toBe(2)
    expect(plain.git.writes()).toEqual([])

    const stringy = twoRepoSurface({ directGit: openGate })
    const out2 = await stringy.surface.recycle({ apply: 'true' })
    expect(out2.apply).toBe(false)
    expect(out2.mode).toBe('dry-run')
    expect(out2.ok).toBe(true)
    expect(stringy.git.writes()).toEqual([])
  })

  it('闸门关闭先于护栏：closedGate + 无范围拿的是闸门字符串，一次 git 调用都不发', async () => {
    const git = makeGit(twoRepoWorld())
    const { store, audits } = makeStore(twoRepoRows())
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: closedGate })

    const out = await surface.recycle({ apply: true })

    expect(git.commands()).toEqual([])
    expect(out.ok).toBe(false)
    expect(typeof out.error).toBe('string')
    expect(out.error).toContain('闸门拒绝')
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.refused])
  })

  it('空 store + apply 不带范围：仍然拒绝，repos 是真扫到的空集', async () => {
    const git = makeGit(twoRepoWorld())
    const { store } = makeStore([])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true })

    expect(out.error.code).toBe('recycle.scope_undetermined')
    expect(out.error.repos).toEqual([])
    expect(out.totals.considered).toBe(0)
    expect(git.commands()).toEqual([])
  })
})

describe('D50 纯函数：worktree list 解析与脏闸门识别', () => {
  it('首条即主线；detached / bare 不给出分支；引号路径与 Windows 反斜杠还原', () => {
    const stdout = [
      'worktree "/repo/带 空格\\\\path"',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /repo/.wt/T-1',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      '',
      'worktree /repo/bare.git',
      'bare',
      ''
    ].join('\n')
    expect(parseWorktreeList(stdout)).toEqual([
      { path: '/repo/带 空格\\path', branch: 'main', detached: false, bare: false },
      { path: '/repo/.wt/T-1', branch: null, detached: true, bare: false },
      { path: '/repo/bare.git', branch: null, detached: false, bare: true }
    ])
    expect(parseWorktreeList(undefined)).toEqual([])
    expect(parseWorktreeList('')).toEqual([])
  })

  it('只认脏闸门文案：别的 remove 失败不值得 force 重试', () => {
    expect(isDirtyGateRefusal({ stderr: DIRTY_GATE })).toBe(true)
    expect(
      isDirtyGateRefusal({ stdout: 'contains modified or untracked files, use --force' })
    ).toBe(true)
    expect(isDirtyGateRefusal({ stderr: "fatal: '/x' is not a working tree" })).toBe(false)
    expect(isDirtyGateRefusal(undefined)).toBe(false)
  })
})

describe('T-143 纯函数：matchRepos 的匹配规则（范围要可寻址，且不许猜）', () => {
  const flagship = 'D:/project/orca-fleet-console'
  const tutor = 'D:/project/DeepTutor'
  const repos = [
    { mainPath: flagship, mainline: 'feat/fleet-console' },
    { mainPath: tutor, mainline: 'main' }
  ]
  const hit = (repo, platform = 'win32') => matchRepos(repos, repo, platform).matched

  it('全等 / 后缀 / basename 三种写法都认，反斜杠、尾斜杠与首尾空白先归一', () => {
    expect(hit(flagship)).toEqual([flagship])
    expect(hit('  D:\\project\\orca-fleet-console\\ ')).toEqual([flagship])
    expect(hit('project/orca-fleet-console')).toEqual([flagship])
    expect(hit('orca-fleet-console')).toEqual([flagship])
    expect(hit('DeepTutor')).toEqual([tutor])
  })

  it('匹配不上就什么都不是：空值、父目录、假后缀一律 0 命中', () => {
    expect(hit('')).toEqual([])
    expect(hit('   ')).toEqual([])
    expect(hit('/')).toEqual([])
    expect(hit('D:/project')).toEqual([])
    // 后缀必须落在真分隔符上：'r-repo' 不是 '/other-repo' 的一层目录名。
    expect(matchRepos([{ mainPath: '/other-repo' }], 'r-repo', 'linux').matched).toEqual([])
    expect(hit(undefined)).toEqual([])
    expect(hit(42)).toEqual([])
    expect(matchRepos(null, 'DeepTutor', 'win32').matched).toEqual([])
    expect(matchRepos([{ mainPath: null }], 'x', 'win32').matched).toEqual([])
  })

  it('大小写只在 Windows 上不敏感（POSIX 上 /Repo 与 /repo 是两个目录）', () => {
    expect(hit('orca-FLEET-console', 'win32')).toEqual([flagship])
    expect(hit('orca-FLEET-console', 'linux')).toEqual([])
    expect(matchRepos([{ mainPath: '/repo' }], '/Repo', 'linux').matched).toEqual([])
    expect(matchRepos([{ mainPath: '/repo' }], '/repo', 'linux').matched).toEqual(['/repo'])
  })

  it('命中多个仓时不猜：matched 清空、候选全数进 ambiguous', () => {
    const twins = [{ mainPath: 'D:/work/app' }, { mainPath: 'E:/fork/app' }]
    const res = matchRepos(twins, 'app', 'win32')
    expect(res).toEqual({ matched: [], ambiguous: ['D:/work/app', 'E:/fork/app'] })
    expect(matchRepos(twins, 'D:/work/app', 'win32')).toEqual({
      matched: ['D:/work/app'],
      ambiguous: []
    })
  })
})

// F-728：回收前先看一眼主仓的依赖图。工作树的 node_modules 是指向主仓的 junction（D72 依赖通道），
// 子智能体在树里跑 pnpm 时，链接会写进 junction 背后的**主仓** node_modules，target 记成经过这棵树的
// 路径；目录一删，主仓依赖图当场悬空（T-174 事故：husky pre-commit 起不来）。闸门只拦不修。
// 现场用真临时目录——扫描器读的是 fs，桩演不出 target 串的形状；但只造普通符号链接，判据读的就是
// target 字符串本身，真 junction 在这里既不必要（要额外权限）也不更能说明问题。
describe('F-728 回收闸门：主仓链接经过工作树时拦住删除', () => {
  /** 加闸前（base tip cca93cfc）的 totals 键，现读 HEAD 的 recycle.mjs 抄下，不是凭印象。 */
  const PRISTINE_TOTAL_KEYS = [
    'rows',
    'considered',
    'candidates',
    'skipped',
    'outOfScope',
    'recycled',
    'dirPending',
    'branchRefused',
    'removeFailed',
    'deferred'
  ]
  const worlds = []
  afterAll(async () => {
    for (const dir of worlds) await rm(dir, { recursive: true, force: true })
  })

  /** base/repo = 主仓，base/repo/.wt/T-1 = 待回收工作树，base/store = pnpm store。 */
  const makeWorld = async ({ via = 0, withModules = true } = {}) => {
    const base = await mkdtemp(join(tmpdir(), 'fleet-f728-recycle-'))
    worlds.push(base)
    const main = join(base, 'repo')
    const worktreePath = join(main, '.wt', 'T-1')
    const modules = join(main, 'node_modules')
    if (withModules) await mkdir(modules, { recursive: true })
    const storePkg = join(base, 'store', 'lint-staged@15.2.10', 'node_modules', 'lint-staged')
    if (withModules) {
      await mkdir(storePkg, { recursive: true })
      await symlink(storePkg, join(modules, 'lint-staged'), 'dir')
    }
    if (via > 0) {
      // 一条活、一条悬空：事故现场两种混在一起，计数必须分开报。
      const live = join(worktreePath, 'node_modules', '.pnpm', 'ws@8.18.0', 'node_modules', 'ws')
      await mkdir(live, { recursive: true })
      await symlink(live, join(modules, 'ws'), 'dir')
      await symlink(
        join(worktreePath, 'node_modules', '.pnpm', 'vitest@3.0.0', 'node_modules', 'vitest'),
        join(modules, 'vitest'),
        'dir'
      )
    }
    return { base, main, worktreePath, modules }
  }

  /** 同 cleanWorld，只是路径换成真临时目录（扫描器只认真路径）。 */
  const realWorld = (main, worktreePath) => ({
    'worktree list --porcelain': [
      { stdout: wtList(entry(main, 'main'), entry(worktreePath, BRANCH)) },
      { stdout: wtList(entry(main, 'main')) }
    ],
    'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
    'merge-base --is-ancestor HEAD': { stdout: '' },
    'status --porcelain --untracked-files=all': { stdout: '' },
    'diff --quiet HEAD --': { stdout: '' },
    'branch --list fleet-agent/T-1': { stdout: '' },
    'worktree remove': { stdout: '' },
    'branch -d': { stdout: `Deleted branch ${BRANCH} (was 0000000).` }
  })

  const applyOf = (world, rows) => {
    const git = makeGit(realWorld(world.main, world.worktreePath))
    const { store, audits } = makeStore(rows)
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })
    return { git, audits, out: surface.recycle({ apply: true, allRepos: true }) }
  }

  it('viaWorktree 为 0：返回体逐字同形，只多一个 totals 键', async () => {
    const { main, worktreePath } = await makeWorld()
    const { git, audits, out } = applyOf({ main, worktreePath }, [row({ worktreePath })])

    const resolved = await out
    // 逐字 = toEqual 而不是 toMatchObject：条目多个字段、少个字段、值换个写法都会红。
    expect(resolved.items[0]).toEqual({
      taskId: 'T-1',
      status: 'done',
      branch: BRANCH,
      worktreePath,
      mainPath: main,
      mainline: 'main',
      disposition: 'candidate',
      reason: null,
      merged: true,
      clean: true,
      eolOnly: false,
      inScope: true,
      forced: null,
      outcome: 'recycled',
      directory: 'removed',
      detail: null
    })
    expect(resolved.totals).toEqual({
      rows: 1,
      considered: 1,
      candidates: 1,
      skipped: 0,
      outOfScope: 0,
      recycled: 1,
      dirPending: 0,
      branchRefused: 0,
      removeFailed: 0,
      deferred: 0,
      depsViaWorktree: 0,
      // PRD §3.2 的闸门列：读全了没链接 → 0，但它必须在场，读侧不必判 undefined。
      depsScanIncomplete: 0,
      shellsPending: 0
    })
    expect(Object.keys(resolved.totals).filter((k) => !PRISTINE_TOTAL_KEYS.includes(k))).toEqual([
      'depsViaWorktree',
      'depsScanIncomplete',
      'shellsPending'
    ])
    expect(git.writes()).toEqual([`worktree remove ${worktreePath}`, `branch -d ${BRANCH}`])
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.apply, RECYCLE_AUDIT_KINDS.plan])
  })

  it('viaWorktree 为 2（含 1 条悬空）：一条写命令都不发，落独立结局与证词', async () => {
    const world = await makeWorld({ via: 2 })
    const { git, audits, out } = applyOf(world, [row({ worktreePath: world.worktreePath })])

    const resolved = await out
    // 闸门不是硬失败：这一趟仍然算成功，只是这一条没删。
    expect(resolved.ok).toBe(true)
    expect(resolved.apply).toBe(true)
    expect(git.writes()).toEqual([])
    expect(resolved.items[0]).toMatchObject({
      disposition: 'candidate',
      outcome: 'deps_via_worktree',
      directory: 'present',
      forced: null
    })
    // 值必须来自现有枚举，不能是随手编的新串。
    expect(RECYCLE_OUTCOMES).toContain(resolved.items[0].outcome)
    expect(RECYCLE_DIRECTORY_STATES).toContain(resolved.items[0].directory)
    expect(resolved.items[0].detail).toContain('viaWorktree=2')
    expect(resolved.items[0].detail).toContain('dangling=1')
    expect(resolved.items[0].detail).toContain(
      'pnpm install --offline --frozen-lockfile --ignore-scripts'
    )
    expect(resolved.totals).toMatchObject({
      candidates: 1,
      recycled: 0,
      dirPending: 0,
      removeFailed: 0,
      deferred: 0,
      depsViaWorktree: 1
    })
    const gate = audits.filter((a) => a.kind === RECYCLE_AUDIT_KINDS.depsViaWorktree)
    expect(gate).toHaveLength(1)
    expect(gate[0].detail.taskId).toBe('T-1')
    expect(gate[0].detail.count).toBe(2)
    expect(gate[0].detail.dangling).toBe(1)
    // 样本点名到链接本身（顺序随 readdir，跨平台不比顺序）。
    expect([...gate[0].detail.samples].sort()).toEqual(
      [join(world.modules, 'vitest'), join(world.modules, 'ws')].sort()
    )
    // 什么都没删就不占 recycle.apply 行，否则账目读起来像「删过了」。
    expect(audits.map((a) => a.kind)).toEqual([
      RECYCLE_AUDIT_KINDS.depsViaWorktree,
      RECYCLE_AUDIT_KINDS.plan
    ])
  })

  // PRD §3.2 的另一半：闸门不能只信「数出来是 0」。这里拿**真 fs 形状**制造读不动——把
  // `<main>/node_modules` 放成一个普通文件，readdir 当场 ENOTDIR。不用 vi.mock 是故意的：
  // 要证的是「目录没被删、链接没被摘」，替身只能证文案。
  it('主仓 node_modules 枚举失败（这里是个文件）⇒ deps_scan_incomplete，一条写命令都不发', async () => {
    const base = await mkdtemp(join(tmpdir(), 'fleet-f728-enotdir-'))
    worlds.push(base)
    const main = join(base, 'repo')
    const worktreePath = join(main, '.wt', 'T-1')
    await mkdir(worktreePath, { recursive: true })
    await writeFile(join(main, 'node_modules'), 'not a directory')
    const git = makeGit(realWorld(main, worktreePath))
    const { store, audits } = makeStore([row({ worktreePath })])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const resolved = await surface.recycle({ apply: true, allRepos: true })

    expect(RECYCLE_OUTCOMES).toContain(resolved.items[0].outcome)
    expect(resolved.items[0]).toMatchObject({
      disposition: 'candidate',
      outcome: 'deps_scan_incomplete',
      directory: 'present'
    })
    // 命门：数不出来就不删。
    expect(git.writes()).toEqual([])
    expect(resolved.items[0].detail).toContain('depsScanIncomplete=')
    expect(resolved.items[0].detail).toContain('main_modules_enotdir')
    expect(resolved.totals).toMatchObject({
      candidates: 1,
      recycled: 0,
      depsViaWorktree: 0,
      depsScanIncomplete: 1
    })
    // 与 deps_via_worktree 同一条账目纪律：什么都没删就不占 recycle.apply 行。
    expect(audits.map((a) => a.kind)).toEqual([
      RECYCLE_AUDIT_KINDS.depsScanIncomplete,
      RECYCLE_AUDIT_KINDS.plan
    ])
    expect(audits[0].detail.taskId).toBe('T-1')
    expect(audits[0].detail.errors.length).toBeGreaterThan(0)
  })

  it('主仓没有 node_modules（非 pnpm 仓）：闸门不误伤，remove + branch -d 照发', async () => {
    const { main, worktreePath } = await makeWorld({ withModules: false })
    const { git, out } = applyOf({ main, worktreePath }, [row({ worktreePath })])

    const resolved = await out
    expect(git.writes()).toEqual([`worktree remove ${worktreePath}`, `branch -d ${BRANCH}`])
    expect(resolved.items[0]).toMatchObject({
      outcome: 'recycled',
      directory: 'removed',
      detail: null
    })
    // ENOENT 是「确证没装依赖」而非「没看清」（§3.2 的豁免格），别把它算进不完整。
    expect(resolved.totals).toMatchObject({
      recycled: 1,
      depsViaWorktree: 0,
      depsScanIncomplete: 0
    })
  })

  it('另一棵工作树的链接不算到这棵头上：同主仓的兄弟树不触发闸门', async () => {
    const { main, worktreePath, modules } = await makeWorld()
    const sibling = join(main, '.wt', 'T-9')
    const live = join(sibling, 'node_modules', '.pnpm', 'react@19.0.0', 'node_modules', 'react')
    await mkdir(live, { recursive: true })
    await symlink(live, join(modules, 'react'), 'dir')
    const { git, out } = applyOf({ main, worktreePath }, [row({ worktreePath })])

    const resolved = await out
    expect(resolved.totals).toMatchObject({ recycled: 1, depsViaWorktree: 0 })
    expect(git.writes()).toHaveLength(2)
  })

  it('干跑不受闸门影响，也不假装查过依赖：结局仍是 dry_run + unchecked', async () => {
    const world = await makeWorld({ via: 2 })
    const git = makeGit(realWorld(world.main, world.worktreePath))
    const { store, audits } = makeStore([row({ worktreePath: world.worktreePath })])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    expect(out.mode).toBe('dry-run')
    expect(out.items[0]).toMatchObject({ outcome: 'dry_run', directory: 'unchecked' })
    expect(out.items[0].detail).toBeNull()
    expect(out.totals.depsViaWorktree).toBe(0)
    expect(git.writes()).toEqual([])
    expect(audits.map((a) => a.kind)).toEqual([RECYCLE_AUDIT_KINDS.plan])
  })
})

// F-752：`repo_unresolved` 在 recycle.mjs 里有四个产出口（`:219` git 问不出 / `:224` 登记表空集 /
// `:323` 跳过分类 / `:399` 执行档兜底），F-748 的 PENDING_SHELL_REASONS（`:103`）+ 后扫通道
// （`:666-668`）此前在任何 *.test.mjs 里点名数为 0。逐臂靠**注入的应答形状**分家（非零退出 /
// 成功零行 / 成功但路径不在册 / 队列第二态），全走假 execFile 与假 pathExists，不起真工作树。
// 例外是后扫那两条：PRD §3.4 把「在册即壳」改成「在册且归属确认且在授权范围」，判的是**有没有动手**，
// 所以那两条改用真壳（见 shellWorld），证物落在链接与 store 上。
describe('F-752 repo_unresolved 四出口 + F-748 壳后扫通道（逐臂）', () => {
  /** 出口①/③共用的应答：git 非零退出（抛错形），stderr 里塞哨兵路径验审计不漏原文。 */
  const GIT_FAIL = `fatal: not a git repository ${MAIN}/secrets/token.env`
  const brokenGit = { 'worktree list --porcelain': { code: 128, stderr: GIT_FAIL } }

  it('F-752 出口①：worktree list 非零退出 → skip/repo_unresolved，判据一条都不往下起', async () => {
    const git = makeGit(brokenGit)
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'repo_unresolved' })
    expect([out.items[0].mainPath, out.items[0].detail]).toEqual([null, null])
    expect(out.totals).toMatchObject({ skipped: 1, candidates: 0, dirPending: 0, removeFailed: 0 })
    expect(out.skippedByReason).toEqual({ repo_unresolved: 1 })
    // 短路在判据 1 之前：merge-base / status 一次都不起，写命令更是零。
    expect(git.commands()).toEqual(['worktree list --porcelain'])
    expect(git.writes()).toEqual([])
  })

  it('F-752 出口②：git 成功返回零行登记 → 仍是 repo_unresolved，不退成 worktree_unregistered', async () => {
    // 与①的区分点全在这只桩上：它**正常返回**（`code` 缺席 = 不抛），于是能给出 repo_unresolved 的
    // 只剩 `entries[0] == null` 那一格。把这条改成非零退出，它测的就又是 :219 了。
    let resolved = 0
    const git = makeGit({
      'worktree list --porcelain': () => {
        resolved += 1
        return { stdout: '' }
      }
    })
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({})

    expect(resolved).toBe(1)
    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'repo_unresolved' })
    expect(out.skippedByReason).toEqual({ repo_unresolved: 1 })
    // 成功零行 = 没有一行可比，所以「在册比对」那格根本没机会跑：除读册外没有别的读命令。
    expect(git.calls).toHaveLength(1)
    expect(git.commands()).toContain('worktree list --porcelain')
    expect(git.writes()).toEqual([])
  })

  it('F-752 出口③的另一臂：拓扑问不出且目录已不在 → worktree_dir_absent（走 :323 不走 :332）', async () => {
    const git = makeGit(brokenGit)
    const { store } = makeStore([row()])
    const surface = surfaceOf({
      store,
      execFile: git.execFile,
      directGit: openGate,
      pathExists: () => false
    })

    const out = await surface.recycle({})

    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'worktree_dir_absent' })
    expect(out.skippedByReason).toEqual({ worktree_dir_absent: 1 })
    // 只读了一次册：拓扑都没解出来，`:330` 的在册比对根本没跑到——落点是 :323 那个三元。
    expect(git.commands()).toEqual(['worktree list --porcelain'])
    expect(git.writes()).toEqual([])
  })

  it('F-752 出口④：评估时解得出拓扑、执行档重解拿不到 → remove_failed 且 worktree remove 一次都不发', async () => {
    const git = makeGit(
      cleanWorld({
        // 读册队列 = [assess 解拓扑, execute 重解]：第 2 次才失败，桩这才落到执行档上。
        'worktree list --porcelain': [
          { stdout: wtList(entry(MAIN, 'main'), entry(WT, BRANCH)) },
          { code: 128, stderr: 'fatal: cannot resolve repository' }
        ]
      })
    )
    const { store } = makeStore([row()])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true })

    // 现数的消费序（本单最容易假绿的一格）：读册①=assess、读册②=execute，中间夹判据 1/2。
    expect(git.commands()).toEqual([
      'worktree list --porcelain',
      'merge-base --is-ancestor fleet-agent/T-1 main',
      'merge-base --is-ancestor HEAD main',
      'status --porcelain --untracked-files=all',
      'worktree list --porcelain'
    ])
    expect(out.items[0]).toMatchObject({ disposition: 'candidate', outcome: 'remove_failed' })
    expect([out.items[0].directory, out.items[0].detail]).toEqual(['present', 'repo_unresolved'])
    expect(out.totals).toMatchObject({ candidates: 1, removeFailed: 1, recycled: 0, dirPending: 0 })
    // 仓库都定位不了就别谈删：连 `worktree remove` 都不该起。
    expect(git.writes()).toEqual([])
  })

  // PRD §3.4 之后 PENDING_SHELL_REASONS 只是「目录为什么还在」的清单，不再是动手许可：许可由
  // recycle.mjs 的 sweepHold 单独问（归属确认 + 落在授权范围）。两条用例都改用**真壳**，
  // 证物是链接还在 / 链接被摘，而不是一段文案。
  /** 真壳：工作树目录里只有 `node_modules`，其中两条是指向 store 的链接。 */
  const shells = []
  afterAll(async () => {
    for (const dir of shells) await rm(dir, { recursive: true, force: true })
  })
  const shellWorld = async () => {
    const base = await mkdtemp(join(tmpdir(), 'fleet-f752-shell-'))
    shells.push(base)
    const worktreePath = join(base, '.wt', 'T-1')
    const modules = join(worktreePath, 'node_modules')
    const store = join(base, 'store')
    await mkdir(join(store, 'pkg-a'), { recursive: true })
    await mkdir(join(store, 'pkg-b'), { recursive: true })
    await mkdir(modules, { recursive: true })
    await symlink(join(store, 'pkg-a'), join(modules, 'pkg-a'), 'dir')
    await symlink(join(store, 'pkg-b'), join(modules, 'pkg-b'), 'dir')
    return { worktreePath, modules, store }
  }
  const linkNames = async (modules) => (await readdir(modules).catch(() => [])).sort()

  it('F-752 后扫通道（PRD §3.4）：repo_unresolved 问不出归属 ⇒ 保留壳并写明原因，收尾器一次都不叫', async () => {
    const { worktreePath, modules, store } = await shellWorld()
    const git = makeGit(brokenGit)
    const { store: ledger, audits } = makeStore([row({ worktreePath })])
    const surface = surfaceOf({ store: ledger, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true, taskId: 'T-1' })

    expect(out.items[0]).toMatchObject({ reason: 'repo_unresolved' })
    expect(out.items[0].detail).toContain('保留依赖壳')
    expect(out.items[0].detail).toContain('归属')
    // 收尾器根本没跑，所以条目上不该出现它的证词。
    expect(out.items[0].detail).not.toContain('depsShell=')
    // 命门：壳里两条链接一根没动。
    expect(await linkNames(modules)).toEqual(['pkg-a', 'pkg-b'])
    expect((await lstat(join(modules, 'pkg-a'))).isSymbolicLink()).toBe(true)
    expect(out.totals).toMatchObject({ skipped: 1, candidates: 0, dirPending: 0, shellsPending: 0 })
    expect(git.writes()).toEqual([])
    const skipped = audits.find((a) => a.kind === RECYCLE_AUDIT_KINDS.skipped)
    expect(skipped.detail).toMatchObject({ taskId: 'T-1', branch: BRANCH, worktreePath })
    expect(skipped.detail.reason).toBe('repo_unresolved')
    // 审计行的键集仍是 4：§3.4 的说明只进返回体，不往台账行里塞新键。
    expect(Object.keys(skipped.detail)).toHaveLength(4)
    // 哨兵（:707 那族的做法）：git 的 stderr 原文与后扫证词都进不了审计行，只进返回体。
    const json = JSON.stringify(audits)
    expect(json).not.toContain('fatal:')
    expect(json).not.toContain('token.env')
    expect(json).not.toContain('depsShell=')
  })

  it('F-752 后扫通道的集合另一员：归属确认且在范围内 ⇒ 后扫照跑，壳收掉而 store 一根汗毛都不动', async () => {
    // 这一条从 :332 进集合（元数据在册表里没这行、目录还在），与上一条的 :323 不同源；
    // 许可的正面证据只能由它给——少了这条，把 sweepHold 写成「一律不动」也全绿。
    const { worktreePath, modules, store } = await shellWorld()
    const git = makeGit({ 'worktree list --porcelain': { stdout: wtList(entry(MAIN, 'main')) } })
    const { store: ledger } = makeStore([row({ worktreePath })])
    const surface = surfaceOf({ store: ledger, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true, taskId: 'T-1' })

    expect(out.items[0]).toMatchObject({ reason: 'worktree_unregistered' })
    expect(out.items[0].detail).toMatch(/^depsShell=/)
    expect(await linkNames(modules)).toEqual([])
    // 只吃壳：链接背后的 store 目录必须还在（顺着链接删就是 F-728 那类事故的镜像）。
    expect(await readdir(join(store, 'pkg-a'))).toEqual([])
    expect(out.totals.dirPending).toBe(0)
    expect(git.writes()).toEqual([])
  })

  it('F-752 反向对照：reason 不在集合里的跳过条目 detail 仍为 null（把集合写成全集这条就红）', async () => {
    const git = makeGit(cleanWorld())
    const { store, audits } = makeStore([row({ branch: 'trunk-side' })])
    const surface = surfaceOf({ store, execFile: git.execFile, directGit: openGate })

    const out = await surface.recycle({ apply: true, allRepos: true, taskId: 'T-1' })

    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'outside_namespace' })
    expect(out.items[0].detail).toBe(null)
    // 命名空间外连 git 都不起（:316 排在 :319 之前），后扫更无从谈起。
    expect(git.commands()).toEqual([])
    expect(audits.filter((a) => a.kind === RECYCLE_AUDIT_KINDS.skipped)).toHaveLength(1)
  })
})
