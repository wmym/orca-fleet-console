// F-739 的收尾器测试。**第 1 条是本单的命门**：断言的是「链接背后的目标文件还在、内容逐字未变」，
// 而不是「没抛异常」——把 sweepDir 换成任何跟着链接递归删的写法，这一条必须变红。
// 临时目录全在 os.tmpdir() 下、afterAll 自清理；绝不写主仓 node_modules，也绝不写 D:/.pnpm-store。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { DEPS_SHELL_REASONS, describeShellSweep, sweepDepsShell } from './deps-shell.mjs'
import { DEP_LINK_REL } from './worktree-deps.mjs'
import { createRecycleSurface } from '../surface/recycle.mjs'

const SENTINEL = 'F739-SENTINEL::target-must-survive\n'
const roots = []
const mk = async (name) => {
  const dir = await mkdtemp(join(tmpdir(), `fleet-f739-${name}-`))
  roots.push(dir)
  return dir
}

/**
 * win32 上 'dir' 型符号链接要开发者模式，拿不到就退成 junction——两种都是 reparse point，
 * `lstat` 都报 isSymbolicLink、`unlink` 都只摘条目，对收尾器是同一个东西。
 */
const link = async (target, linkPath) => {
  try {
    await symlink(target, linkPath, 'dir')
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err
    await symlink(target, linkPath, 'junction')
  }
}

/** 递归快照：`相对路径 + 类型`（链接/目录/文件分开），用来证「什么都没动」与「停在它面前」。 */
async function snapshot(dir) {
  const out = []
  const walk = async (base) => {
    for (const name of (await readdir(base)).sort()) {
      const full = join(base, name)
      const st = await lstat(full)
      const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file'
      out.push(`${relative(dir, full).replace(/\\/g, '/')}=${kind}`)
      if (kind === 'dir') await walk(full)
    }
  }
  if (existsSync(dir)) await walk(dir)
  return out
}

/** 一棵真壳：顶层只有 node_modules，里面只有链接与目录。返回壳根与哨兵目标文件。 */
async function makeShell(name, entries = ['pkg-a', 'pkg-b']) {
  const shell = await mk(name)
  const outside = await mk(`${name}-store`)
  const target = join(outside, 'target')
  await mkdir(target, { recursive: true })
  const keep = join(target, 'keep.txt')
  await writeFile(keep, SENTINEL)
  await mkdir(join(shell, DEP_LINK_REL), { recursive: true })
  for (const entry of entries) {
    await link(target, join(shell, DEP_LINK_REL, entry))
  }
  return { shell, outside, keep }
}

afterAll(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true })
})

describe('F-739 sweepDepsShell：lstat 分派的三件事，与它不许做的第四件', () => {
  it('穿链接防御：只摘链接本身，链接背后的目标树一个字节都不动', async () => {
    const { shell, keep } = await makeShell('linksafe')

    const out = await sweepDepsShell(shell)

    // 命门断言排在计数之前：有人把删除改成「跟着链接递归」，红的第一行就是这一条——
    // 断的是目标文件**还在**且内容逐字未变，而不是「没抛异常」。
    expect(existsSync(keep)).toBe(true)
    expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
    expect(out).toMatchObject({ ok: true, removedLinks: 2, removedDirs: 2, reason: null })
    expect(existsSync(shell)).toBe(false)
  })

  it('非壳否决：顶层多一项（.git 或源码）就整棵不碰，什么都没删', async () => {
    const { shell, keep } = await makeShell('notshell')
    await writeFile(join(shell, '.git'), 'gitdir: /elsewhere\n')
    const before = await snapshot(shell)

    const out = await sweepDepsShell(shell)

    expect(out).toMatchObject({ ok: false, reason: 'not_a_shell', removedLinks: 0, removedDirs: 0 })
    expect(DEPS_SHELL_REASONS).toContain(out.reason)
    expect(await snapshot(shell)).toEqual(before)
    expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
  })

  it('普通文件否决：停在它面前——前头的照删，后头的项一概不碰', async () => {
    const fileFirst = await mk('file-first')
    await mkdir(join(fileFirst, DEP_LINK_REL), { recursive: true })
    await writeFile(join(fileFirst, DEP_LINK_REL, 'a-real.txt'), SENTINEL)
    await link(await mk('file-first-target'), join(fileFirst, DEP_LINK_REL, 'z-link'))
    const stopped = await sweepDepsShell(fileFirst)
    expect(stopped).toMatchObject({ ok: false, reason: 'not_a_shell', removedLinks: 0, refused: 1 })
    // z-link 排在文件后面：停手之后它必须还是那条链接，而不是被顺手摘了。
    expect((await lstat(join(fileFirst, DEP_LINK_REL, 'z-link'))).isSymbolicLink()).toBe(true)

    const linkFirst = await mk('link-first')
    await mkdir(join(linkFirst, DEP_LINK_REL), { recursive: true })
    await link(await mk('link-first-target'), join(linkFirst, DEP_LINK_REL, 'a-link'))
    await writeFile(join(linkFirst, DEP_LINK_REL, 'b-real.txt'), SENTINEL)
    const partial = await sweepDepsShell(linkFirst)
    // 已删的不回滚（壳本来就该没了），但 b-real.txt 之后的东西不再碰。
    expect(partial).toMatchObject({ ok: false, reason: 'not_a_shell', removedLinks: 1 })
    expect(existsSync(join(linkFirst, DEP_LINK_REL, 'a-link'))).toBe(false)
    expect(existsSync(join(linkFirst, DEP_LINK_REL, 'b-real.txt'))).toBe(true)
  })

  it('幂等：root 本来就不存在 → ok:true、alreadyGone、不抛', async () => {
    const gone = join(await mk('gone'), 'never-created')

    await expect(sweepDepsShell(gone)).resolves.toMatchObject({
      ok: true,
      alreadyGone: true,
      removedLinks: 0,
      removedDirs: 0,
      reason: null
    })
  })

  it('root 自己是链接：那不是壳，是别人指出去的一条路径 → 不碰，目标原样', async () => {
    const target = await mk('root-is-link-target')
    await writeFile(join(target, 'keep.txt'), SENTINEL)
    const shell = join(await mk('root-is-link'), DEP_LINK_REL)
    await link(target, shell)

    const out = await sweepDepsShell(shell)

    expect(out).toMatchObject({ ok: false, reason: 'not_a_shell', removedLinks: 0, removedDirs: 0 })
    expect((await lstat(shell)).isSymbolicLink()).toBe(true)
    expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe(SENTINEL)
  })

  it('计数正确性：N 条链 + M 个目录，逐条对上，不是「大概删干净了」', async () => {
    const shell = await mk('count')
    const target = await mk('count-target')
    const modules = join(shell, DEP_LINK_REL)
    await mkdir(join(modules, 'scoped'), { recursive: true })
    await mkdir(join(modules, 'empty-dir'), { recursive: true })
    // 4 条链接：顶层 2 条 + scoped 里 2 条（链接嵌链接，收尾只摘条目）。
    const links = ['pkg-a', 'pkg-b', join('scoped', 'pkg-c'), join('scoped', 'pkg-d')]
    for (const name of links) await link(target, join(modules, name))
    expect((await lstat(join(modules, 'scoped', 'pkg-c'))).isSymbolicLink()).toBe(true)

    const out = await sweepDepsShell(shell)

    // 4 条链接；目录 4 个 = scoped + empty-dir + node_modules + root 自己那一刀。
    expect(out).toMatchObject({
      ok: true,
      removedLinks: links.length,
      removedDirs: 4,
      refused: 0,
      reason: null
    })
    expect(existsSync(shell)).toBe(false)
    expect(existsSync(target)).toBe(true)
  })

  it('条目超限 = too_many：动手之前就判掉，一棵壳也不减', async () => {
    const { shell } = await makeShell('toomany', ['p1', 'p2', 'p3'])
    const before = await snapshot(shell)

    const out = await sweepDepsShell(shell, { limit: 3 })

    expect(out).toMatchObject({ ok: false, reason: 'too_many', removedLinks: 0, removedDirs: 0 })
    // 计数侧的另一个停手点：里层 readdir 读不动 → 证词点名 count（F-753 §2.1）。
    const dead = async (p) => (p === shell ? [DEP_LINK_REL] : Promise.reject(new Error('x')))
    const counted = await sweepDepsShell(shell, { readdir: dead })
    expect(describeShellSweep(counted)).toBe('depsShell=io_failed(error) links=0 dirs=0@count')
    expect(await snapshot(shell)).toEqual(before)
  })

  it.runIf(process.platform === 'win32')(
    '目录被进程占着（真机 pending 的成因）→ io_failed + errno，一次为限、绝不抛',
    async () => {
      const { shell, keep } = await makeShell('ebusy')
      const child = spawn(
        process.execPath,
        ['-e', 'console.log("ready"); setInterval(function () {}, 1000)'],
        {
          cwd: shell,
          windowsHide: true
        }
      )
      try {
        await new Promise((resolve, reject) => {
          const bump = (buf) => String(buf).includes('ready') && resolve()
          child.stdout.on('data', bump)
          child.once('error', reject)
          child.once('exit', () => reject(new Error('占位进程没起来')))
        })
        const out = await sweepDepsShell(shell)
        // 摘得动的都摘了（2 条链接 + node_modules），只剩被占着的 root 自己：如实报，不抛、不重试。
        expect(out).toMatchObject({
          ok: false,
          reason: 'io_failed',
          removedLinks: 2,
          removedDirs: 1
        })
        expect(['EBUSY', 'EPERM']).toContain(out.errno)
        expect(existsSync(shell)).toBe(true)
        expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
        expect(describeShellSweep(out)).toBe(
          `depsShell=io_failed(${out.errno}) links=2 dirs=1@root`
        )
      } finally {
        child.kill('SIGKILL')
      }
    }
  )
})

// ---------------------------------------------------------------------------
// 回收侧集成：execFile 走桩（git 那半在 recycle.git.test.mjs 用真 git 测），fs 走**真临时目录**，
// 所以「壳被收掉 / 不是壳所以没收」都是磁盘上量得到的事实。
// ---------------------------------------------------------------------------

const wtList = (entries) => `${entries.join('\n')}\n`
const entry = (p, branch) =>
  `worktree ${p}\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/${branch}\n`
const BRANCH = 'fleet-agent/T-1'

/** git 应答桩：登记过的命令按队列回答，没登记的抛错（逼测试承认每一次调用）。 */
function makeGit(spec) {
  const seen = new Map()
  const calls = []
  const execFile = async (file, args, options) => {
    const command = args.filter((a) => a !== '--no-optional-locks').join(' ')
    calls.push(command)
    const key = Object.keys(spec).find((k) => command === k || command.startsWith(k))
    if (key === undefined) throw new Error(`未预期的 git 调用：${command}`)
    const queue = Array.isArray(spec[key]) ? spec[key] : [spec[key]]
    const index = seen.get(key) ?? 0
    seen.set(key, index + 1)
    return { stdout: (queue[Math.min(index, queue.length - 1)] ?? {}).stdout ?? '', stderr: '' }
  }
  return {
    execFile,
    writes: () => calls.filter((c) => c.startsWith('worktree remove') || c.startsWith('branch -d'))
  }
}

const recycleSurface = (worktreePath, rows) => {
  const git = makeGit({
    'worktree list --porcelain': [
      { stdout: wtList([entry('/repo', 'main'), entry(worktreePath, BRANCH)]) },
      { stdout: wtList([entry('/repo', 'main')]) }
    ],
    'merge-base --is-ancestor fleet-agent/T-1 main': { stdout: '' },
    // PRD §3.3：判据 1 之后还要证树里的 HEAD 也已并入主线（登记的分支名可能是旧的）。
    'merge-base --is-ancestor HEAD': { stdout: '' },
    'status --porcelain --untracked-files=all': { stdout: '' },
    'diff --quiet HEAD --': { stdout: '' },
    'branch --list fleet-agent/T-1': { stdout: '' },
    'worktree remove': { stdout: '' },
    'branch -d': { stdout: 'ok' }
  })
  const store = {
    listTasks: async () => rows,
    getTask: async (id) => rows.find((r) => r.id === id) ?? null,
    appendAudit: async () => {}
  }
  const surface = createRecycleSurface({
    store,
    execFile: git.execFile,
    directGit: { isEnabled: async () => true, refusal: (action) => `闸门拒绝：${action}` }
  })
  return { surface, git }
}

describe('F-739 接进回收：壳当场收掉，非壳照旧 pending，干跑一条都不删', () => {
  /** 一条「已并入 + 干净」的候选行，worktreePath 指向真临时目录。 */
  const rowFor = (worktreePath) => [{ id: 'T-1', status: 'done', branch: BRANCH, worktreePath }]

  it('apply 且工作树是壳 → outcome:recycled / directory:removed，目标树照旧', async () => {
    const { shell, keep } = await makeShell('recycle-shell')
    const { surface, git } = recycleSurface(shell, rowFor(shell))

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({
      outcome: 'recycled',
      directory: 'removed',
      detail: 'depsShell=cleared links=2 dirs=2'
    })
    expect(out.totals).toMatchObject({ recycled: 1, dirPending: 0 })
    expect(out.ok).toBe(true)
    expect(existsSync(shell)).toBe(false)
    // 收尾只发生在 git 注销之后：remove / branch -d 各一次，没有第二次。
    expect(git.writes()).toEqual([`worktree remove ${shell}`, 'branch -d fleet-agent/T-1'])
    expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
  })

  it('apply 而收尾器否决（顶层不是壳）→ 照旧 recycled_dir_pending + detail 带 reason', async () => {
    const { shell } = await makeShell('recycle-veto')
    await writeFile(join(shell, 'index.mjs'), 'export const kept = 1\n')
    const { surface } = recycleSurface(shell, rowFor(shell))

    const out = await surface.recycle({ apply: true, allRepos: true })
    const item = out.items[0]

    // 收尾失败**不许**把整次 recycle 变成 error：ok 仍是 true，只是少收一个目录 + 留下证词。
    expect(out.ok).toBe(true)
    expect(item).toMatchObject({ outcome: 'recycled_dir_pending', directory: 'pending' })
    expect(item.detail).toContain('depsShell=not_a_shell')
    expect(item.detail).toMatch(/links=\d+ dirs=\d+/)
    expect(existsSync(join(shell, 'index.mjs'))).toBe(true)
  })

  it('干跑两种树都不发生任何删除（连一个链接都不摘）', async () => {
    const shell = await makeShell('dry-shell')
    const real = await makeShell('dry-real')
    await writeFile(join(real.shell, 'src.mjs'), 'export const live = 1\n')
    const beforeShell = await snapshot(shell.shell)
    const beforeReal = await snapshot(real.shell)
    const { surface, git } = recycleSurface(shell.shell, rowFor(shell.shell))

    const out = await surface.recycle({})

    // 正面钉住「dry-run 不删」：条目上连目录状态都没去核（unchecked），两棵树的快照逐字未变。
    expect(out.items.map((i) => [i.disposition, i.outcome, i.directory])).toEqual([
      ['candidate', 'dry_run', 'unchecked']
    ])
    expect(out.items[0].detail).toBeNull()
    expect(git.writes()).toEqual([])
    expect(await snapshot(shell.shell)).toEqual(beforeShell)
    expect(await snapshot(real.shell)).toEqual(beforeReal)
    expect(await readFile(shell.keep, 'utf8')).toBe(SENTINEL)
    expect(await readFile(real.keep, 'utf8')).toBe(SENTINEL)
  })

  it('apply 而工作树本来就没有目录（POSIX 删干净了）→ 不发收尾，removed 照旧', async () => {
    const gone = join(await mk('recycle-gone'), 'wt')
    const { surface } = recycleSurface(gone, rowFor(gone))

    const out = await surface.recycle({ apply: true, allRepos: true })

    expect(out.items[0]).toMatchObject({ outcome: 'recycled', directory: 'removed', detail: null })
    expect(out.totals.recycled).toBe(1)
  })
})
