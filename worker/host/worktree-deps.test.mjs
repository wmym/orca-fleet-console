// D72 依赖通道单测：worker/host/worktree-deps.mjs。
// 重心不是「junction 建没建」，而是那三条规矩：① 已存在的路径一律不删（桩**根本不提供删除 API**，
// 模块一旦想 unlink/rm 就 TypeError 红掉）；② 每一种失败都落成 depsReady:false + 机读 reason，
// 永不抛穿；③ ready 只认探针——建链成功而目标没装包，照样不算 ready（那正是评审侧 MODULE_NOT_FOUND
// 的形状，说 ready 就是撒谎）。
// 路径一律用 POSIX 风格绝对路径（win32 与 posix 的 path 模块都认它为绝对），
// 平台差异只由注入的 `platform` 驱动，这样同一份用例在两种 CI 上判读一致。

import { mkdir, mkdtemp, readdir, rm, stat as fsStat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  DEP_CHANNEL_AUDIT_KIND,
  DEP_CENSUS_SKIP_ENTRIES,
  DEP_LINK_REL,
  DEP_PROBE_PACKAGE,
  DEP_PROBE_PACKAGE_FILE,
  censusPackages,
  ensureWorktreeDependencyChannel,
  resolveDepSourceRoot,
  scanDepsLinksViaWorktree
} from './worktree-deps.mjs'

const REPO = '/repo/orca'
const REPO_NM = `${REPO}/${DEP_LINK_REL}`
const WT = '/wt/agent-T-77'
const WT_NM = `${WT}/${DEP_LINK_REL}`

const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '')
/** win32 的 path.resolve 会给 '/repo/…' 补上当前盘符；比对时去掉，用例才能在两种 CI 上同判。 */
const absolute = (p) => norm(p).replace(/^[A-Za-z]:/, '')
const enoent = (p) =>
  Object.assign(new Error(`ENOENT: no such file or directory, stat '${p}'`), {
    code: 'ENOENT'
  })

/**
 * 内存 fs 桩。**故意只给 stat / lstat / symlink 三个方法**：删除类调用会直接 TypeError，
 * 「已存在同名真实目录时不要硬删」这条就是靠桩的形状抓的。
 * @param {{ dirs?: string[], links?: Record<string, string>, symlinkFail?: unknown }} [script]
 */
function fakeFs(script = {}) {
  /** @type {Set<string>} */ const dirs = new Set((script.dirs ?? []).map(norm))
  /** @type {Map<string, string>} */ const links = new Map(
    Object.entries(script.links ?? {}).map(([k, v]) => [norm(k), norm(v)])
  )
  /** @type {Array<Array<unknown>>} */ const calls = []
  /** 顺链：把带链接的路径折叠成真实路径（模拟 stat 跟着 reparse point 走）。 */
  const follow = (n) => {
    for (const [from, to] of links) {
      if (n === from) return to
      if (n.startsWith(`${from}/`)) return to + n.slice(from.length)
    }
    return n
  }
  return {
    calls,
    /** 建成的链接（测试据此确认真的落到了链接表里）。 */
    links,
    async stat(p) {
      calls.push(['stat', norm(p)])
      if (!dirs.has(follow(norm(p)))) throw enoent(p)
      return { isDirectory: () => true }
    },
    async lstat(p) {
      calls.push(['lstat', norm(p)])
      const n = norm(p)
      if (links.has(n)) return { isSymbolicLink: () => true, isDirectory: () => false }
      if (dirs.has(n)) return { isSymbolicLink: () => false, isDirectory: () => true }
      throw enoent(p)
    },
    async symlink(target, path, type) {
      calls.push(['symlink', norm(target), norm(path), type])
      if (script.symlinkFail) throw script.symlinkFail
      links.set(norm(path), norm(target))
      return undefined
    }
  }
}

/** git 桩：只认 rev-parse --git-common-dir，其它子命令一律抛（多打一次 git 就是要被看见）。 */
function gitStub(commonDir, { fail = false } = {}) {
  /** @type {Array<{ args: string[], cwd: unknown }>} */ const calls = []
  const execFile = async (_file, args, options) => {
    calls.push({ args, cwd: options?.cwd })
    if (fail) throw new Error('git: not a repository')
    if (args.includes('--git-common-dir')) return { stdout: `${commonDir}\n` }
    throw new Error(`未预期的 git 子命令: ${args.join(' ')}`)
  }
  return { execFile, calls }
}

const OPEN_GATE = { isEnabled: async () => true }
const CLOSED_GATE = { isEnabled: async () => false }

/** 一棵「主仓装了 vitest、工作树裸着」的标准树。F-729 §2.1：装了 = 包内那个文件也在，只建模目录的桩会让「半截安装」看起来是 ready。 */
const readyDirs = [
  WT,
  REPO,
  REPO_NM,
  `${REPO_NM}/${DEP_PROBE_PACKAGE}`,
  `${REPO_NM}/${DEP_PROBE_PACKAGE_FILE}`
]

describe('ensureWorktreeDependencyChannel（D72 建链 + 验链）', () => {
  it('win32：挂载点空着 → 建 junction，探针可见 ⇒ depsReady true / linked', async () => {
    const fs = fakeFs({ dirs: readyDirs })
    const git = gitStub(`${REPO}/.git`)
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: git.execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.state).toBe('linked')
    expect(got.depChannel.via).toBe('junction')
    expect(norm(got.depChannel.linkPath)).toBe(WT_NM)
    expect(norm(got.depChannel.target)).toBe(REPO_NM)
    expect(got.depChannel.reason).toBe('channel_created_probe_visible')
    // junction 不需要开发者模式/管理员权限，type 必须是 'junction' 而不是 'dir'
    expect(fs.calls.filter((c) => c[0] === 'symlink')).toEqual([
      ['symlink', REPO_NM, WT_NM, 'junction']
    ])
    expect(git.calls).toHaveLength(1)
    expect(git.calls[0].args).toContain('--no-optional-locks')
  })

  it('POSIX：同一棵树走 symlink type dir ⇒ via symlink', async () => {
    const fs = fakeFs({ dirs: readyDirs })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'linux'
    })
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.state).toBe('linked')
    expect(got.depChannel.via).toBe('symlink')
    expect(fs.calls.filter((c) => c[0] === 'symlink')).toEqual([['symlink', REPO_NM, WT_NM, 'dir']])
  })

  it('建链成功但目标没装探针包 ⇒ depsReady 必须 false（ready 只认探针，不被建链成功骗）', async () => {
    const fs = fakeFs({ dirs: [WT, REPO, REPO_NM] }) // 有 node_modules，里面没有 vitest
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depChannel.state).toBe('linked')
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.reason).toBe('channel_created_probe_missing')
  })

  it('挂载点已是真实目录且自带依赖 ⇒ preexisting + depsReady true，不建链也不删（桩无删除 API）', async () => {
    const fs = fakeFs({
      dirs: [
        ...readyDirs,
        WT_NM,
        `${WT_NM}/${DEP_PROBE_PACKAGE}`,
        `${WT_NM}/${DEP_PROBE_PACKAGE_FILE}`
      ]
    })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depChannel.state).toBe('preexisting')
    expect(got.depChannel.via).toBe('real-dir')
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.reason).toBe('left_untouched_probe_visible')
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('挂载点已是空真实目录 ⇒ 如实报「没依赖」，仍然不删不覆盖', async () => {
    // 真机 T-116 的形状：node_modules 是个空目录，照报告复跑直接 MODULE_NOT_FOUND。
    const fs = fakeFs({ dirs: [...readyDirs, WT_NM] })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depChannel.state).toBe('preexisting')
    expect(got.depChannel.via).toBe('real-dir')
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.reason).toBe('left_untouched_probe_missing')
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('已存在的链接指向别处 ⇒ preexisting 判读照探针给，不碰它', async () => {
    const fs = fakeFs({
      dirs: [...readyDirs, `${REPO_NM}/${DEP_PROBE_PACKAGE}`],
      links: { [WT_NM]: '/somewhere/else/node_modules' }
    })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depChannel.state).toBe('preexisting')
    expect(got.depsReady).toBe(false) // /somewhere/else 里没装东西
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('symlink 抛 EPERM ⇒ failed/symlink_failed + error 原文，绝不抛穿派发链', async () => {
    const fs = fakeFs({
      dirs: readyDirs,
      symlinkFail: Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('failed')
    expect(got.depChannel.reason).toBe('symlink_failed')
    expect(got.depChannel.error).toContain('EPERM')
  })

  it('主仓压根没装依赖 ⇒ failed/source_missing，不去建一条指向空的链', async () => {
    const fs = fakeFs({ dirs: [WT, REPO] })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('failed')
    expect(got.depChannel.reason).toBe('source_missing')
    expect(norm(got.depChannel.target)).toBe(REPO_NM)
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
    // PRD §3.1 的另一半（目标不存在且源缺失 → 照旧报错）：入口探过之后源仍然说话，
    // 调用序 stat(工作树) → lstat(挂载点) → stat(源) 就是「先确认没入口、再确认没源」。
    expect(fs.calls.map((c) => c[0])).toEqual(['stat', 'lstat', 'stat'])
  })

  it('PRD §3.1：入口已就绪而主仓源已不在（挪盘/改名）⇒ 仍是 preexisting + ready，不是 failed', async () => {
    // 旧顺序先 stat 主仓 `node_modules`，源不在就一口咬定 failed/source_missing——可这棵树的探针
    // 明明跑得起来。就绪结论一旦说谎，评审侧就分辨不出「有依赖」和「探针没跑对」，所以判序必须反过来。
    const fs = fakeFs({
      dirs: [
        WT,
        REPO,
        WT_NM,
        `${WT_NM}/${DEP_PROBE_PACKAGE}`,
        `${WT_NM}/${DEP_PROBE_PACKAGE_FILE}`
      ]
    })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.state).toBe('preexisting')
    expect(got.depChannel.via).toBe('real-dir')
    expect(got.depChannel.reason).toBe('left_untouched_probe_visible')
    // 源照样回显（它是 git 给的地址，不是 stat 出来的结论），只是没人去 stat 它。
    expect(norm(got.depChannel.target)).toBe(REPO_NM)
    const calls = fs.calls.map((c) => `${c[0]}:${norm(c[1])}`)
    expect(calls).toContain(`lstat:${WT_NM}`)
    expect(calls.some((c) => c === `stat:${REPO_NM}`)).toBe(false)
    expect(calls).toContain(`stat:${WT_NM}/${DEP_PROBE_PACKAGE_FILE}`)
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('工作树本地打不开（远端宿主 / 已回收）⇒ skipped/worktree_unreachable，一次 git 都不打', async () => {
    const fs = fakeFs({ dirs: [REPO, REPO_NM, `${REPO_NM}/${DEP_PROBE_PACKAGE}`] }) // 没有 WT
    const git = gitStub(`${REPO}/.git`)
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: git.execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('skipped')
    expect(got.depChannel.reason).toBe('worktree_unreachable')
    expect(git.calls).toHaveLength(0)
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('没有 worktreePath（workspace.list 回查失败）⇒ skipped/worktree_path_missing，仍然给得出结论', async () => {
    const fs = fakeFs({ dirs: readyDirs })
    const got = await ensureWorktreeDependencyChannel('', { fs, platform: 'win32' })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel).toEqual({
      state: 'skipped',
      via: null,
      linkPath: null,
      target: null,
      reason: 'worktree_path_missing'
    })
  })

  it('直连 git 闸门关（PRD §4）⇒ skipped/direct_git_gate_closed，连 spawn 都不发生', async () => {
    const fs = fakeFs({ dirs: readyDirs })
    const git = gitStub(`${REPO}/.git`)
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: git.execFile,
      directGit: CLOSED_GATE,
      platform: 'win32'
    })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.reason).toBe('direct_git_gate_closed')
    expect(git.calls).toHaveLength(0)
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('git 解析不出主仓 ⇒ skipped/repo_root_unresolved（不猜路径、不建链）', async () => {
    const fs = fakeFs({ dirs: readyDirs })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(null, { fail: true }).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depChannel.state).toBe('skipped')
    expect(got.depChannel.reason).toBe('repo_root_unresolved')
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('宿主在项目主检出里直接开 run（主仓 == 工作树）⇒ 不建自环链，只探现状', async () => {
    const fs = fakeFs({
      dirs: [
        REPO,
        REPO_NM,
        `${REPO_NM}/${DEP_PROBE_PACKAGE}`,
        `${REPO_NM}/${DEP_PROBE_PACKAGE_FILE}`
      ]
    })
    const got = await ensureWorktreeDependencyChannel(REPO, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'win32'
    })
    expect(got.depChannel.state).toBe('skipped')
    expect(got.depChannel.reason).toBe('link_is_source_probe_visible')
    expect(got.depsReady).toBe(true) // 树本身就是主检出，依赖当然在
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('探针包名可换（别的套件用别的 runner），判读口径不变', async () => {
    const fs = fakeFs({
      dirs: [...readyDirs, `${REPO_NM}/playwright`, `${REPO_NM}/playwright/package.json`]
    })
    const got = await ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform: 'linux',
      probePackage: 'playwright'
    })
    expect(got.depsReady).toBe(true)
  })

  it('审计事件名是稳定常量（评审侧按它查，改了就断链）', () => {
    expect(DEP_CHANNEL_AUDIT_KIND).toBe('worktree.deps')
    expect(DEP_LINK_REL).toBe('node_modules')
  })
})

describe('resolveDepSourceRoot（主仓根 = git common dir 的父目录）', () => {
  it('绝对 common dir → 父目录；相对 common dir → 按工作树根 resolve', async () => {
    expect(
      norm(await resolveDepSourceRoot(WT, { execFile: gitStub('/repo/orca/.git').execFile }))
    ).toBe(REPO)
    expect(
      absolute(await resolveDepSourceRoot('/repo/orca', { execFile: gitStub('.git').execFile }))
    ).toBe(REPO)
  })

  it('空输出 / git 抛错 / 脏路径 / common dir 不像 .git ⇒ 一律 null（不猜）', async () => {
    expect(
      await resolveDepSourceRoot(WT, { execFile: async () => ({ stdout: '  \n' }) })
    ).toBeNull()
    expect(
      await resolveDepSourceRoot(WT, { execFile: gitStub(null, { fail: true }).execFile })
    ).toBeNull()
    expect(
      await resolveDepSourceRoot('   ', { execFile: gitStub('/repo/orca/.git').execFile })
    ).toBeNull()
    // 以 - 开头的路径会被当成 git 旗标吞掉，直接拒
    expect(
      await resolveDepSourceRoot('-rf', { execFile: gitStub('/repo/orca/.git').execFile })
    ).toBeNull()
    // 指向 .git/worktrees/<name>（链接工作树自己的 dir）不是主仓 common dir，认不出来就 null
    expect(
      await resolveDepSourceRoot(WT, { execFile: gitStub('/repo/orca/.git/worktrees/x').execFile })
    ).toBeNull()
  })

  it('execFile 收到的是 cwd 而不是拼进命令行的路径（防注入）', async () => {
    const git = gitStub('/repo/orca/.git')
    await resolveDepSourceRoot(WT, { execFile: git.execFile })
    expect(git.calls[0].cwd).toBe(WT)
    expect(git.calls[0].args.some((a) => String(a).includes(WT))).toBe(false)
  })
})

describe('真实文件系统冒烟（桩会骗人，真链不会）', () => {
  it('在 tmp 里造主仓 + 工作树，真建一条链后探针包真能 stat 到', async () => {
    const base = await mkdtemp(join(tmpdir(), 'fleet-d72-'))
    const repo = join(base, 'repo')
    const wt = join(base, 'wt')
    try {
      await mkdir(join(repo, DEP_LINK_REL, DEP_PROBE_PACKAGE), { recursive: true })
      await writeFile(join(repo, DEP_LINK_REL, DEP_PROBE_PACKAGE, 'index.js'), 'export {}')
      // F-729 §2.1：探针现在看的是包内那个文件，真 fs 冒烟也得把它装上（否则 ready 是假绿）。
      await writeFile(join(repo, DEP_LINK_REL, DEP_PROBE_PACKAGE_FILE), '{"name":"vitest"}')
      await mkdir(wt, { recursive: true })
      // 不注入 fs（走真实 node:fs/promises），execFile 桩只替掉那一次 git 问路。
      const got = await ensureWorktreeDependencyChannel(wt, {
        execFile: async () => ({ stdout: join(repo, '.git') }),
        directGit: OPEN_GATE
      })
      expect(got.depsReady).toBe(true)
      expect(got.depChannel.state).toBe('linked')
      const st = await fsStat(join(wt, DEP_LINK_REL, DEP_PROBE_PACKAGE, 'index.js'))
      expect(st.isFile()).toBe(true)
    } finally {
      // 先摘链接再删树：反序会让 recursive 删除顺着链接走进主仓（真机事故形状）。
      await rm(join(wt, DEP_LINK_REL), { force: true, recursive: false }).catch(() => {})
      await rm(wt, { recursive: true, force: true })
      await rm(repo, { recursive: true, force: true })
      await rm(base, { recursive: true, force: true })
    }
  })
})

/**
 * F-728 扫描器。(a)(b)(c) 一律走**真实临时目录**：判据读的是 readlink 的 target 字符串，拿内存桩
 * 演一遍等于把判据再写一遍。链接用 `symlink(..., 'dir')` 造普通符号链接——**绝不建 junction**，
 * junction 的删除语义正是本单要防的那条危险，测试里不需要它。桩只留给「真 fs 造不出来的读失败」
 * 与「另一平台的判据口径」两条，且**只给三个只读方法**：扫描器一旦想写，直接 TypeError。
 */
describe('scanDepsLinksViaWorktree（F-728 数主仓里经过工作树的包链接）', () => {
  const WT9 = '/wt/agent-T-9'
  const WT9_NM = `${WT9}/${DEP_LINK_REL}`
  const MAIN_NM = REPO_NM

  /**
   * 造「主仓 node_modules + 一棵工作树 + 按 specs 落好的包链接」，跑完先摘链接再删树
   * （反序会让 recursive 删除顺着链接走进目标，与上面的冒烟用例同一条纪律）。
   * @param {(ctx: { base: string, mainNm: string, wt: string }) => Array<{
   *   name: string, target: string, real?: boolean }>} build specs 的 target 要能引用真临时路径
   */
  async function withRealTree(build, run) {
    const base = await mkdtemp(join(tmpdir(), 'fleet-f728-scan-'))
    const main = join(base, 'repo')
    const wt = join(base, 'wt', 'agent-T-9')
    const mainNm = join(main, DEP_LINK_REL)
    const links = []
    try {
      await mkdir(mainNm, { recursive: true })
      await mkdir(wt, { recursive: true })
      for (const spec of build({ base, mainNm, wt })) {
        const full = join(mainNm, spec.name)
        if (spec.name.includes('/')) {
          await mkdir(join(mainNm, spec.name.split('/')[0]), { recursive: true })
        }
        if (spec.real) await mkdir(spec.target, { recursive: true })
        await symlink(spec.target, full, 'dir')
        links.push(full)
      }
      return await run({ base, mainNm, wt })
    } finally {
      for (const one of links) await rm(one, { force: true, recursive: false }).catch(() => {})
      await rm(base, { recursive: true, force: true })
    }
  }

  /**
   * @param {{ entries: Array<{ name: string, dir?: boolean }>, targets: Record<string, string>,
   *   unreadable?: string[], readdirThrows?: Array<{ match: string, code: string }>,
   *   reachable?: boolean }} script
   */
  function scanFs(script) {
    /** @type {Array<string>} */ const used = []
    return {
      used,
      readdirSync(dir) {
        used.push('readdirSync')
        const key = norm(dir)
        for (const fail of script.readdirThrows ?? []) {
          if (key.endsWith(norm(fail.match))) {
            throw Object.assign(new Error(`${fail.code}: permission denied, scandir '${dir}'`), {
              code: fail.code
            })
          }
        }
        return script.entries.map((entry) => ({
          name: entry.name,
          isSymbolicLink: () => entry.dir !== true,
          isDirectory: () => entry.dir === true
        }))
      },
      readlinkSync(p) {
        used.push('readlinkSync')
        const key = norm(p)
        if ((script.unreadable ?? []).some((needle) => key.endsWith(needle))) {
          throw Object.assign(new Error(`EPERM: operation not permitted, readlink '${p}'`), {
            code: 'EPERM'
          })
        }
        return script.targets[key.slice(key.lastIndexOf('/') + 1)] ?? ''
      },
      existsSync() {
        used.push('existsSync')
        return script.reachable !== false
      }
    }
  }

  it('(a) 干净树：链接都指向主仓自己的 store ⇒ viaWorktree 0 / dangling 0，样本为空', async () => {
    await withRealTree(
      ({ base, mainNm, wt }) => [
        { name: 'pkg-a', target: join(base, 'store', 'pkg-a'), real: true },
        { name: '@scope/pkg-b', target: join(base, 'store', 'pkg-b'), real: true },
        // 经过**别的**工作树的链接不归本单管（闸门按被删那棵算），这条防的是「前缀判据写松了」。
        {
          name: 'other-wt-pkg',
          target: join(base, 'wt', 'agent-T-8', DEP_LINK_REL, 'x'),
          real: true
        }
      ],
      ({ mainNm, wt }) => {
        const got = scanDepsLinksViaWorktree(mainNm, wt)
        expect(got.total).toBe(3) // scoped 目录里那条也数到了（不是漏读）
        expect(got.viaWorktree).toBe(0)
        expect(got.dangling).toBe(0)
        expect(got.samples).toEqual([])
      }
    )
  })

  it('(b) 2 条经过工作树（其中 1 条目标已没）⇒ 计数 2 / 悬空 1，样本点名这两条', async () => {
    await withRealTree(
      ({ base, wt }) => [
        {
          name: 'live-pkg',
          target: join(wt, DEP_LINK_REL, '.pnpm', 'live-pkg@1.0.0', 'node_modules', 'live-pkg'),
          real: true
        },
        {
          name: 'dead-pkg',
          target: join(wt, DEP_LINK_REL, '.pnpm', 'dead-pkg@1.0.0', 'node_modules', 'dead-pkg')
        },
        { name: 'untouched', target: join(base, 'store', 'untouched'), real: true }
      ],
      ({ mainNm, wt }) => {
        const got = scanDepsLinksViaWorktree(mainNm, wt)
        expect(got.total).toBe(3)
        expect(got.viaWorktree).toBe(2)
        expect(got.dangling).toBe(1)
        expect(got.samples.map(norm).sort()).toEqual(
          [join(mainNm, 'dead-pkg'), join(mainNm, 'live-pkg')].map(norm).sort()
        )
      }
    )
  })

  it('(c) node_modules 根本不存在 ⇒ 不抛错、计数全 0，samples 点名原因', async () => {
    const base = await mkdtemp(join(tmpdir(), 'fleet-f728-absent-'))
    try {
      const got = scanDepsLinksViaWorktree(join(base, 'nope', DEP_LINK_REL), join(base, 'wt'))
      expect(got.total).toBe(0)
      expect(got.viaWorktree).toBe(0)
      expect(got.dangling).toBe(0)
      expect(got.samples).toHaveLength(1)
      expect(norm(got.samples[0])).toContain('main_modules_enoent')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('单条 readlink 抛 EPERM ⇒ 吞进样本、不抛穿，别的链接照计数；只用那三个只读 API', () => {
    const fs = scanFs({
      entries: [{ name: 'broken' }, { name: 'via-wt' }],
      targets: { 'via-wt': `${WT9_NM}/.pnpm/x@1/node_modules/x` },
      unreadable: ['/broken'],
      reachable: false
    })
    const got = scanDepsLinksViaWorktree(MAIN_NM, WT9, { fs, platform: 'win32' })
    expect(got.total).toBe(2)
    expect(got.viaWorktree).toBe(1)
    expect(got.dangling).toBe(1)
    expect(norm(got.samples.join(' '))).toContain(
      `readlink_failed:${norm(join(MAIN_NM, 'broken'))}`
    )
    expect([...new Set(fs.used)].sort()).toEqual(['existsSync', 'readdirSync', 'readlinkSync'])
  })

  /**
   * PRD §3.2 的扫描侧。防的是同一种误读：闸门只看 `viaWorktree > 0`，而「目录读不动」返回的
   * 恰好也是 0 条——**数不出来**和**数出来是 0**必须能在返回值里分辨出来，否则一次 EACCES
   * 就能把「主仓里还有一百条链接经过这棵树」读成「干净，删」。
   */
  it('PRD §3.2：主仓 node_modules 枚举抛 EACCES ⇒ incomplete + errors 点名，绝不是干净的 0', () => {
    const fs = scanFs({
      entries: [{ name: 'pkg' }],
      targets: {},
      readdirThrows: [{ match: DEP_LINK_REL, code: 'EACCES' }]
    })
    const got = scanDepsLinksViaWorktree(MAIN_NM, WT9, { fs, platform: 'win32' })
    expect(got.total).toBe(0)
    expect(got.incomplete).toBe(true)
    expect(norm(got.errors.join(' '))).toContain(`main_modules_eacces:${norm(MAIN_NM)}`)
    // 同一行也进 samples：机读的一侧看 errors，人读的一侧看 samples，不该只有一边知道。
    expect(got.samples).toEqual(got.errors)
  })

  it('PRD §3.2：`@scope` 那一层读不动 ⇒ 同样 incomplete（递归层的失败没人吞得起）', () => {
    const fs = scanFs({
      entries: [{ name: '@scope', dir: true }],
      targets: {},
      readdirThrows: [{ match: '@scope', code: 'EPERM' }]
    })
    const got = scanDepsLinksViaWorktree(MAIN_NM, WT9, { fs, platform: 'win32' })
    expect(got.incomplete).toBe(true)
    expect(got.errors).toHaveLength(1)
    expect(got.errors[0].slice(0, got.errors[0].indexOf(':'))).toBe('scoped_eperm')
    expect(got.viaWorktree).toBe(0)
  })

  it('PRD §3.2：depth 0 的 ENOENT 是「确证没装依赖」而非没看清 ⇒ 仍算完整，口径保留给 (c)', () => {
    const fs = scanFs({
      entries: [{ name: 'pkg' }],
      targets: {},
      readdirThrows: [{ match: DEP_LINK_REL, code: 'ENOENT' }]
    })
    const got = scanDepsLinksViaWorktree(MAIN_NM, WT9, { fs, platform: 'win32' })
    expect(got.incomplete).toBe(false)
    expect(got.errors).toEqual([])
    expect(got.samples).toHaveLength(1)
    expect(norm(got.samples[0])).toContain('main_modules_enoent')
  })

  it('PRD §3.2：参数缺一个 ⇒ scan_skipped:missing_argument，一个 fs 调用都不发', () => {
    const fs = scanFs({ entries: [{ name: 'pkg' }], targets: { pkg: `${WT9_NM}/x` } })
    for (const [mainNm, wt] of [
      [MAIN_NM, ''],
      ['', WT9]
    ]) {
      const got = scanDepsLinksViaWorktree(mainNm, wt, { fs, platform: 'win32' })
      expect(got.total).toBe(0)
      expect(got.incomplete).toBe(true)
      expect(got.errors).toEqual(['scan_skipped:missing_argument'])
    }
    expect(fs.used).toEqual([])
  })

  it('大小写与反斜杠只在 win32 上不敏感：同一份 target 串，POSIX 判 0 条', () => {
    const targets = { X: 'C:\\wt\\AGENT-T-9\\NODE_MODULES\\.pnpm\\x\\node_modules\\x' }
    const count = (platform) =>
      scanDepsLinksViaWorktree('C:/Repo/Node/node_modules', 'C:/wt/agent-T-9', {
        fs: scanFs({ entries: [{ name: 'X' }], targets }),
        platform
      }).viaWorktree
    expect(count('win32')).toBe(1)
    expect(count('linux')).toBe(0)
  })

  it('(d) 相对 target 按展开后的路径判：主仓自己的 store 链接不算，穿进工作树的要算', async () => {
    await withRealTree(
      ({ base, wt }) => [
        { name: 'rel-store', target: join('..', '..', 'store', 'pkg-c'), real: false },
        {
          name: 'rel-via-wt',
          target: join(
            '..',
            '..',
            'wt',
            'agent-T-9',
            DEP_LINK_REL,
            '.pnpm',
            'pkg-d',
            'node_modules',
            'pkg-d'
          ),
          real: false
        },
        // 前缀邻居：`agent-T-90` 的链接不归 `agent-T-9`——判据是路径段前缀，不是字符串前缀。
        {
          name: 'neighbour-wt',
          target: join(base, 'wt', 'agent-T-90', DEP_LINK_REL, 'pkg-e'),
          real: true
        }
      ],
      ({ mainNm, wt }) => {
        const got = scanDepsLinksViaWorktree(mainNm, wt)
        expect(got.total).toBe(3)
        expect(got.viaWorktree).toBe(1)
        expect(got.dangling).toBe(1)
        expect(got.samples.map(norm)).toEqual([norm(join(mainNm, 'rel-via-wt'))])
      }
    )
  })
})

/**
 * F-729 §2.1 探针加深。它防的是「包目录可达、里面缺 `package.json`」那类**半截安装**：旧尺子量的是目录，
 * 那种形状会被读成假 ready。真机 #5770/#5775 **不是**这一类——那两笔在旧浅探针下就已经判了
 * `channel_created_probe_missing`（挂载点整条走不通），治它们的是 §2.2 的逐包补救。
 * 下面几条钉住「探的是包内文件、三个调用点都换了」：既要求那个文件被 stat 过，也要求包目录**不再**当判据。
 */
describe('F-729 §2.1 深探针：包目录在而包内文件缺 ⇒ 不算 ready', () => {
  const options = (platform) => ({
    execFile: gitStub(`${REPO}/.git`).execFile,
    directGit: OPEN_GATE,
    platform
  })
  const statsOf = (fs) => fs.calls.filter((c) => c[0] === 'stat').map((c) => c[1])

  it('常量口径：包名口径保留，探针落点指到包内那个文件', () => {
    expect(DEP_PROBE_PACKAGE).toBe('vitest')
    expect(DEP_PROBE_PACKAGE_FILE).toBe('vitest/package.json')
  })

  it('本次建链：目录在、package.json 缺 ⇒ depsReady false，且探的是文件不是目录', async () => {
    const fs = fakeFs({ dirs: [WT, REPO, REPO_NM, `${REPO_NM}/${DEP_PROBE_PACKAGE}`] })
    const got = await ensureWorktreeDependencyChannel(WT, { fs, ...options('win32') })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('linked')
    expect(got.depChannel.reason).toBe('channel_created_probe_missing')
    expect(statsOf(fs)).toContain(`${WT_NM}/${DEP_PROBE_PACKAGE_FILE}`)
    expect(statsOf(fs)).not.toContain(`${WT_NM}/${DEP_PROBE_PACKAGE}`)
  })

  it('挂载点已有东西：包目录在而包内文件缺 ⇒ preexisting + depsReady false，仍然不建链不删', async () => {
    const fs = fakeFs({ dirs: [...readyDirs, WT_NM, `${WT_NM}/${DEP_PROBE_PACKAGE}`] })
    const got = await ensureWorktreeDependencyChannel(WT, { fs, ...options('win32') })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('preexisting')
    expect(got.depChannel.reason).toBe('left_untouched_probe_missing')
    expect(statsOf(fs)).toContain(`${WT_NM}/${DEP_PROBE_PACKAGE_FILE}`)
    expect(statsOf(fs)).not.toContain(`${WT_NM}/${DEP_PROBE_PACKAGE}`)
    expect(fs.calls.some((c) => c[0] === 'symlink')).toBe(false)
  })

  it('主仓 == 工作树（只读探测那条）：同样按深探针判，目录在也不算 ready', async () => {
    const fs = fakeFs({ dirs: [REPO, REPO_NM, `${REPO_NM}/${DEP_PROBE_PACKAGE}`] })
    const got = await ensureWorktreeDependencyChannel(REPO, { fs, ...options('win32') })
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.reason).toBe('link_is_source_probe_missing')
    expect(statsOf(fs)).toContain(`${REPO_NM}/${DEP_PROBE_PACKAGE_FILE}`)
    expect(statsOf(fs)).not.toContain(`${REPO_NM}/${DEP_PROBE_PACKAGE}`)
  })

  it('换了探针包名也探包内文件（别的 runner 不退回收浅判据）', async () => {
    const withDirOnly = fakeFs({ dirs: [...readyDirs, `${REPO_NM}/playwright`] })
    const a = await ensureWorktreeDependencyChannel(WT, {
      fs: withDirOnly,
      ...options('linux'),
      probePackage: 'playwright'
    })
    expect(a.depsReady).toBe(false)
    expect(statsOf(withDirOnly)).toContain(`${WT_NM}/playwright/package.json`)

    const withFile = fakeFs({
      dirs: [...readyDirs, `${REPO_NM}/playwright`, `${REPO_NM}/playwright/package.json`]
    })
    const b = await ensureWorktreeDependencyChannel(WT, {
      fs: withFile,
      ...options('linux'),
      probePackage: 'playwright'
    })
    expect(b.depsReady).toBe(true)
  })

  it('POSIX：包内文件在 ⇒ 依旧 symlink type dir 建链、via symlink、ready true（深探针不改平台口径）', async () => {
    const fs = fakeFs({ dirs: readyDirs })
    const got = await ensureWorktreeDependencyChannel(WT, { fs, ...options('linux') })
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.via).toBe('symlink')
    expect(fs.calls.filter((c) => c[0] === 'symlink')).toEqual([['symlink', REPO_NM, WT_NM, 'dir']])
  })
})

/**
 * F-729 §2.2 逐包补救。这里的桩比 `fakeFs` 多一套写 API，而且**把每一次写调用都记下来**——
 * 本轮的命门是「补救只准往工作树写」，所以判据不是「结论对不对」，而是「写路径集合长什么样」。
 *
 * stat 只走得起**一跳** reparse，第二跳按不可达算——这是对本机现证的**结果**建模，不是机制断言：真树上
 * 整目录 junction 背后那条包链接第二跳就是 ENOENT，而同样两跳搬进同一卷的临时目录里是通的，差在哪一层没
 * 查清。桩因此同时握着两种形状：整目录链接时探不到，换成实目录 + 逐包链接后探得到。
 * R1-b 那条绊线靠 `readlink` + `relativeReal` 取证：只查本次建出的链接，相对 target ⇒ reason 换档。
 */
describe('F-729 §2.2 逐包补救：只往工作树写，写完复检照实报', () => {
  const STORE = '/store'
  const REPO_VITEST = `${REPO_NM}/vitest`
  const REPO_SCOPED = `${REPO_NM}/@scope`
  const REPO_PKG = `${REPO_SCOPED}/pkg`
  /** 主仓那套「装了东西」的真相：node_modules 是实目录，包是条通往 store 的符号链接。 */
  const mainDirs = [WT, REPO, REPO_NM, `${STORE}/vitest`, `${STORE}/pkg`]
  const mainFiles = [`${STORE}/vitest/package.json`, `${STORE}/pkg/package.json`]
  const mainLinks = { [REPO_VITEST]: `${STORE}/vitest`, [REPO_PKG]: `${STORE}/pkg` }

  function repairFs(script = {}) {
    /** @type {Set<string>} */ const dirs = new Set((script.dirs ?? []).map(norm))
    /** @type {Set<string>} */ const files = new Set((script.files ?? []).map(norm))
    /** @type {Map<string, string>} */ const links = new Map(
      Object.entries(script.links ?? {}).map(([k, v]) => [norm(k), norm(v)])
    )
    /** @type {Array<[string, string, ...unknown[]]>} 每一次写：[方法, 被写的路径, ...] */
    const writes = []
    /** @type {Array<Array<unknown>>} 每一次 fs 调用 */
    const calls = []
    const fail = script.fail ?? {}
    /** 这些源的 realpath 故意回相对写法（喂给 R1-b 那条后置不变量）。 */
    const relReal = new Set((script.relativeReal ?? []).map(norm))

    const linkFor = (n) => {
      for (const [at, to] of links) if (n === at || n.startsWith(`${at}/`)) return { at, to }
      return null
    }
    /** 只允许一跳；两跳以上返回 null，对应本机「junction 背后那条链接走不通」的现证。 */
    const resolveOneHop = (n) => {
      let cur = n
      for (let hop = 0; hop < 2; hop += 1) {
        const hit = linkFor(cur)
        if (hit === null) return cur
        cur = hit.to + cur.slice(hit.at.length)
      }
      return null
    }
    const isKnown = (n) => dirs.has(n) || files.has(n)
    /** 某目录的直接子项（链接 / 目录 / 文件三类都算）。 */
    const childrenOf = (n) => {
      /** @type {Map<string, string>} */ const found = new Map()
      const add = (rest, kind) => {
        if (rest === '' || rest.includes('/')) return
        if (!found.has(rest)) found.set(rest, kind)
      }
      for (const d of dirs) add(d.startsWith(`${n}/`) ? d.slice(n.length + 1) : '', 'dir')
      for (const f of files) add(f.startsWith(`${n}/`) ? f.slice(n.length + 1) : '', 'file')
      for (const l of links.keys()) add(l.startsWith(`${n}/`) ? l.slice(n.length + 1) : '', 'link')
      found.delete('')
      return [...found].map(([name, kind]) => ({
        name,
        isDirectory: () => kind === 'dir',
        isSymbolicLink: () => kind === 'link'
      }))
    }
    const coded = (code, p) => Object.assign(new Error(`${code}: ${p}`), { code })

    return {
      writes,
      calls,
      dirs,
      files,
      links,
      async stat(p) {
        calls.push(['stat', norm(p)])
        const r = resolveOneHop(norm(p))
        if (r === null || !isKnown(r)) throw coded('ENOENT', p)
        return { isDirectory: () => dirs.has(r), isFile: () => files.has(r) }
      },
      async lstat(p) {
        calls.push(['lstat', norm(p)])
        const n = norm(p)
        if (links.has(n)) return { isSymbolicLink: () => true, isDirectory: () => false }
        if (dirs.has(n)) return { isSymbolicLink: () => false, isDirectory: () => true }
        if (files.has(n)) return { isSymbolicLink: () => false, isDirectory: () => false }
        throw coded('ENOENT', p)
      },
      async readdir(dir) {
        calls.push(['readdir', norm(dir)])
        if (fail.readdir) throw coded(fail.readdir, dir)
        const n = norm(dir)
        if (!dirs.has(n)) throw coded('ENOENT', dir)
        return childrenOf(n)
      },
      async realpath(p) {
        calls.push(['realpath', norm(p)])
        let cur = norm(p)
        for (let hop = 0; hop < 8; hop += 1) {
          const hit = linkFor(cur)
          if (hit === null) break
          cur = hit.to + cur.slice(hit.at.length)
        }
        if (!isKnown(cur)) throw coded('ENOENT', p)
        // R1-b 绊线的取证面：把某一条的解析结果写成相对路径，对应「链接建出来了但多一跳 reparse」
        if (relReal.has(norm(p))) return `./${cur.split('/').pop()}`
        return cur
      },
      async readlink(p) {
        calls.push(['readlink', norm(p)])
        const n = norm(p)
        if (!links.has(n)) throw coded('EINVAL', p)
        return links.get(n)
      },
      async mkdir(p) {
        writes.push(['mkdir', norm(p)])
        if (fail.mkdir) throw coded(fail.mkdir, p)
        dirs.add(norm(p))
        return undefined
      },
      async rmdir(p) {
        writes.push(['rmdir', norm(p)])
        const n = norm(p)
        if (fail.rmdir) throw coded(fail.rmdir, p)
        if (links.has(n)) {
          links.delete(n)
          return undefined
        }
        if (!dirs.has(n)) throw coded('ENOENT', p)
        if ([...dirs].some((d) => d.startsWith(`${n}/`))) throw coded('ENOTEMPTY', p)
        dirs.delete(n)
        return undefined
      },
      async unlink(p) {
        writes.push(['unlink', norm(p)])
        const n = norm(p)
        if (links.has(n)) {
          links.delete(n)
          return undefined
        }
        if (files.has(n)) {
          files.delete(n)
          return undefined
        }
        throw coded('EISDIR', p)
      },
      async symlink(target, p, type) {
        writes.push(['symlink', norm(p), norm(target), type])
        if (fail.symlink) throw coded(fail.symlink, p)
        links.set(norm(p), norm(target))
        return undefined
      }
    }
  }

  /** 「整目录 junction 建好但第二跳走不通」的那棵树：主仓装着 vitest，工作树裸着。 */
  const brokenScript = (extra = {}) => ({
    dirs: [...mainDirs, REPO_SCOPED, `${REPO_NM}/scoped-holder`],
    files: [...mainFiles, `${REPO_NM}/.modules.yaml`],
    links: { ...mainLinks },
    ...extra
  })
  /** 写调用比对：顺序由 readdir 给，生产里本来就是任意序，所以比集合而不比先后。 */
  const writeSet = (fs) => fs.writes.map((w) => w.join(' ')).sort()
  const run = (fs, platform = 'win32') =>
    ensureWorktreeDependencyChannel(WT, {
      fs,
      execFile: gitStub(`${REPO}/.git`).execFile,
      directGit: OPEN_GATE,
      platform
    })

  it('整目录链接探不到 ⇒ 逐包补救，复检 depsReady true / via per-package / reason 换成 repaired', async () => {
    const fs = repairFs(brokenScript())
    const got = await run(fs, 'win32')
    expect(got.depChannel.state).toBe('linked')
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.via).toBe('per-package')
    expect(got.depChannel.reason).toBe('channel_repaired_probe_visible')
    // 摘掉自己刚建的整目录链接 → 建实目录 → 逐包链到 store 的 realpath（不是主仓那条链接）
    expect(writeSet(fs)).toEqual(
      [
        ['symlink', WT_NM, REPO_NM, 'junction'],
        ['rmdir', WT_NM],
        ['mkdir', WT_NM],
        ['mkdir', `${WT_NM}/@scope`],
        ['symlink', `${WT_NM}/@scope/pkg`, `${STORE}/pkg`, 'junction'],
        ['symlink', `${WT_NM}/vitest`, `${STORE}/vitest`, 'junction'],
        ['symlink', `${WT_NM}/scoped-holder`, `${REPO_NM}/scoped-holder`, 'junction']
      ]
        .map((w) => w.join(' '))
        .sort()
    )
    expect(got.depChannel.linked).toBe(3)
  })

  // F-732 出口④：这棵树补救后 `scoped-holder` 正是「realpath 通了但包内缺 package.json」那个形状，而
  // 结论仍是 depsReady:true —— 本单只出数不翻闸（§3.3），计数是审计事实而不是闸门。
  it('F-732 出口④ 补救后复检带逐包计数：pkgMissing > 0 也不翻 depsReady', async () => {
    const fs = repairFs(brokenScript())
    const { depChannel: d, depsReady } = await run(fs, 'win32')
    expect(d.reason).toBe('channel_repaired_probe_visible')
    expect([depsReady, ...countsOf(d)]).toEqual([true, 3, 1, 0, undefined])
  })

  it('R1-b 后置不变量：补救建出一条相对 target 的链接 ⇒ 当场判未成功，不顶着 visible 出门', async () => {
    const fs = repairFs(brokenScript({ relativeReal: [`${REPO_NM}/scoped-holder`] }))
    const got = await run(fs, 'win32')
    // 复检确实查到了本次建出的每一条（不是空集假绿）
    expect(fs.calls.filter((c) => c[0] === 'readlink').map((c) => c[1])).toEqual(
      expect.arrayContaining([`${WT_NM}/vitest`, `${WT_NM}/@scope/pkg`, `${WT_NM}/scoped-holder`])
    )
    expect(got.depChannel.reason).toBe('channel_repaired_relative_target')
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.error).toContain('1 条链接的 target 是相对写法')
    // 生产里的 dest 是 path.join 的产物（win32 带反斜杠），比对按同一口径归一
    expect(norm(got.depChannel.error)).toContain(`${WT_NM}/scoped-holder`)
  })

  it('命门：补救的写路径集合全在工作树挂载点之下，主仓与 store 一条写都没有', async () => {
    const fs = repairFs(brokenScript())
    await run(fs, 'win32')
    expect(fs.writes.length).toBeGreaterThan(3)
    const outside = fs.writes.filter(([, dest]) => dest !== WT_NM && !dest.startsWith(`${WT_NM}/`))
    expect(outside).toEqual([])
    // 反向写就是 §22 那 170 条悬空链接的成因：主仓 / store 出现在任何一次写里都算越界。
    const touchedSource = fs.writes.filter(
      ([, dest]) => dest.startsWith(`${REPO_NM}/`) || dest.startsWith(`${STORE}/`)
    )
    expect(touchedSource).toEqual([])
    // 读确实发生过（否则上一条断言是空集骗人）：主仓顶层被 readdir 过。
    expect(fs.calls.filter((c) => c[0] === 'readdir').map((c) => c[1])).toContain(REPO_NM)
  })

  it('非目录条目按原样跳过，不复制也不链（.modules.yaml 那条）', async () => {
    const fs = repairFs(brokenScript())
    const got = await run(fs, 'win32')
    expect(
      fs.writes.some(([method, dest]) => method === 'symlink' && dest.endsWith('.modules.yaml'))
    ).toBe(false)
    expect(got.depChannel.skipped).toBeGreaterThanOrEqual(1)
  })

  it('主仓压根没有 node_modules ⇒ 一条链接都不建、一次写都不发，结论照旧 source_missing', async () => {
    const fs = repairFs({ dirs: [WT, REPO], files: [], links: {} })
    const got = await run(fs, 'win32')
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('failed')
    expect(got.depChannel.reason).toBe('source_missing')
    expect(fs.writes).toEqual([])
    expect(fs.calls.some((c) => c[0] === 'readdir')).toBe(false)
  })

  it('补救后仍探不到（主仓顶层没有那个包）⇒ 照实写 repaired_probe_missing，不伪装成 ready', async () => {
    const fs = repairFs({
      dirs: [WT, REPO, REPO_NM, `${STORE}/left-pad`],
      files: [`${STORE}/left-pad/index.js`],
      links: { [`${REPO_NM}/left-pad`]: `${STORE}/left-pad` }
    })
    const got = await run(fs, 'win32')
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('linked')
    expect(got.depChannel.via).toBe('per-package')
    expect(got.depChannel.reason).toBe('channel_repaired_probe_missing')
    expect(got.depChannel.linked).toBe(1)
  })

  it('挂载点摘不掉 ⇒ 不硬来：形状没变过，结论退回 channel_created_probe_missing + error', async () => {
    const fs = repairFs({
      ...brokenScript(),
      fail: { rmdir: 'ENOTEMPTY' }
    })
    const got = await run(fs, 'win32')
    expect(got.depsReady).toBe(false)
    expect(got.depChannel.state).toBe('linked')
    expect(got.depChannel.via).toBe('junction')
    expect(got.depChannel.reason).toBe('channel_created_probe_missing')
    expect(got.depChannel.error).toContain('ENOTEMPTY')
    // rmdir 回 ENOTEMPTY = 挂载点是条**有内容的真实目录**，不是我们刚建的那条链接：到此为止，
    // 不 unlink、不 recursive，形状没变过所以结论也不变（规矩 1 压过自愈）。
    expect(fs.writes.map(([method]) => method)).toEqual(['symlink', 'rmdir'])
  })

  it('POSIX 补救：整目录与逐包都用 symlink type dir，路径口径不分大小写也不折反斜杠', async () => {
    const fs = repairFs(brokenScript())
    const got = await run(fs, 'linux')
    expect(got.depsReady).toBe(true)
    expect(got.depChannel.via).toBe('per-package')
    const types = fs.writes.filter(([method]) => method === 'symlink').map(([, , , type]) => type)
    expect(types.length).toBeGreaterThan(1)
    expect([...new Set(types)]).toEqual(['dir'])
    const backslash = fs.writes.filter(([, dest]) => String(dest).includes('\\'))
    expect(backslash).toEqual([])
    // 大小写敏感的同一口径：`Vitest` 与 `vitest` 是两个条目，各链各的，不被折成一个
    const mixed = repairFs({
      dirs: [...mainDirs, REPO_SCOPED, `${STORE}/Vitest`],
      files: [...mainFiles, `${STORE}/Vitest/package.json`],
      links: {
        [REPO_VITEST]: `${STORE}/vitest`,
        [REPO_PKG]: `${STORE}/pkg`,
        [`${REPO_NM}/Vitest`]: `${STORE}/Vitest`
      }
    })
    const got2 = await run(mixed, 'linux')
    expect(got2.depChannel.linked).toBe(3)
    expect(
      mixed.writes.filter(([method]) => method === 'symlink').map(([, dest]) => dest)
    ).toContain(`${WT_NM}/Vitest`)
  })
})

/**
 * F-729 §2.2 的**真 fs** 一条（本仓纪律：桩会骗人，真链不会）。要防的不是「结论对不对」，而是补救那一步
 * 的删除动作：`rmdir` 摘整目录 junction 时到底走没走进主仓——只有真链接真目录能证明「摘掉挂载点之后，
 * 主仓那些包一条不少」。本机同一卷的临时树里两跳解析是通的（跨卷才复现不出来），POSIX CI 同理，所以这里
 * 走的是「不用补救也 ready」那半；补救那半的触发由上面那组桩钉，端到端的真树触发见本轮报告。
 */
describe('F-729 §2.2 真实文件系统：补救摘整目录链接时绝不写穿主仓', () => {
  it('临时主仓 + 临时工作树：ready 之后包内文件真摸得到，主仓 node_modules 一条不少', async () => {
    const base = await mkdtemp(join(tmpdir(), 'fleet-f729-repair-'))
    const repo = join(base, 'repo')
    const repoNm = join(repo, DEP_LINK_REL)
    const store = join(base, 'store', 'vitest')
    const wt = join(base, 'wt')
    try {
      await mkdir(store, { recursive: true })
      await writeFile(join(store, 'package.json'), '{"name":"vitest"}')
      await mkdir(repoNm, { recursive: true })
      // 真机形状：主仓里的包本身是一条通往 store 的符号链接
      await symlink(store, join(repoNm, DEP_PROBE_PACKAGE), 'dir')
      await mkdir(wt, { recursive: true })
      const before = (await readdir(repoNm)).sort()

      const got = await ensureWorktreeDependencyChannel(wt, {
        execFile: async () => ({ stdout: join(repo, '.git') }),
        directGit: OPEN_GATE
      })
      expect(got.depsReady).toBe(true)
      expect(got.depChannel.state).toBe('linked')
      // 深探针说的就是这件事：包内那个文件从工作树这一侧真摸得到
      const st = await fsStat(join(wt, DEP_LINK_REL, DEP_PROBE_PACKAGE, 'package.json'))
      expect(st.isFile()).toBe(true)
      // 命门反向取证：主仓的顶层条目一条没少、没被换掉，那条通往 store 的链接也还在
      expect((await readdir(repoNm)).sort()).toEqual(before)
      await fsStat(join(repoNm, DEP_PROBE_PACKAGE, 'package.json'))
    } finally {
      await rm(join(wt, DEP_LINK_REL), { force: true, recursive: false }).catch(() => {})
      await rm(wt, { recursive: true, force: true })
      await rm(join(base, 'store'), { recursive: true, force: true })
      await rm(repo, { recursive: true, force: true })
      await rm(base, { recursive: true, force: true })
    }
  })
})
/**
 * F-732 §3.1 普查夹具：**绝不拿主仓 node_modules 当夹具**（§3.3 硬红线），桩因此只暴露普查要用的三个读
 * 方法加一次 symlink——普查想写就 TypeError 红掉，「纯读」靠桩的形状执法而不是靠注释。
 */
function censusFs(script = {}) {
  const pkgs = (script.pkgs ?? []).map(norm)
  const dirs = new Set([...(script.dirs ?? []), ...pkgs].map(norm))
  const json = new Set(pkgs.map((p) => `${p}/package.json`))
  const links = new Map(Object.entries(script.links ?? {}))
  /** 一跳折叠；target 为 null 那条不参与，于是折回自己 ⇒ stat 谁都认不出 ⇒ 悬空。 */
  const real = (n) => {
    const h = [...links].find(([from, to]) => to !== null && n.startsWith(from))
    return h === undefined ? n : h[1] + n.slice(h[0].length)
  }
  return {
    async readdir(dir) {
      const n = `${real(norm(dir))}/`
      const kids = new Set()
      for (const key of [...dirs, ...json, ...links.keys()])
        if (key.startsWith(n)) kids.add(key.slice(n.length).split('/')[0])
      return [...kids]
    },
    async lstat(p) {
      const n = norm(p)
      if (links.has(n)) return { isSymbolicLink: () => true, isDirectory: () => false }
      if (dirs.has(real(n))) return { isSymbolicLink: () => false, isDirectory: () => true }
      throw enoent(p)
    },
    async stat(p) {
      const r = real(norm(p))
      if (dirs.has(r) || json.has(r)) return { isDirectory: () => dirs.has(r) }
      throw enoent(p)
    },
    async symlink(target, p) {
      links.set(norm(p), norm(target))
    }
  }
}

const NM = REPO_NM
const countsOf = (d) => [d.pkgTotal, d.pkgMissing, d.pkgDangling, d.pkgCensusUnsupported]

describe('F-732 §3.1 censusPackages：计数逐条对上夹具，悬空不并进 missing', () => {
  /** 4 个真包（含 @scope 下钻）+ 1 个缺 package.json 的裸目录 + 1 条悬空链接 + 2 个状态目录。 */
  const fixture = () =>
    censusFs({
      dirs: [REPO, NM, `${NM}/@scope`, `${NM}/.pnpm`, `${NM}/.bin`, `${NM}/@a`, `${NM}/beta`],
      pkgs: [`${NM}/vitest`, `${NM}/alpha`, `${NM}/@scope/pkg-a`, `${NM}/@a/@b`],
      links: { [`${NM}/zeta`]: `${NM}/alpha`, [`${NM}/dead`]: null }
    })

  it('total / missing / dangling / sample 各自独立；`.pnpm` `.bin` 是状态目录，不进取数', async () => {
    expect(DEP_CENSUS_SKIP_ENTRIES.size).toBe(9)
    const got = await censusPackages(fixture(), NM)
    expect(got).toMatchObject({ total: 6, missing: 1, dangling: 1, sample: ['beta'] })
    expect(Number.isInteger(got.ms)).toBe(true)
  })

  it('顶层 @scope 下钻一层算包，但绝不往 @a/@b 里再钻', async () => {
    const deep = censusFs({ dirs: [NM, `${NM}/@a`, `${NM}/@a/@b`, `${NM}/@a/@b/x`] })
    const got = await censusPackages(deep, NM)
    expect([got.total, got.missing]).toEqual([1, 1]) // @a/@b 算包，@a/@b/x 压根没被 readdir 到
  })

  it('注入的 fs 缺 readdir / stat ⇒ unsupported，计数全 0 且不抛', async () => {
    const bare = { lstat: async () => ({ isDirectory: () => true }), stat: async () => ({}) }
    expect(await censusPackages(bare, NM)).toMatchObject({ unsupported: true, total: 0 })
  })
})

describe('F-732 §3.2 「看着没问题」的出口都带计数，且一个都不翻闸', () => {
  const git = gitStub(`${REPO}/.git`)
  const OPTS = { execFile: git.execFile, directGit: OPEN_GATE, platform: 'linux' }
  const run = (fs, at = WT) => ensureWorktreeDependencyChannel(at, { ...OPTS, fs })
  const TWO = [`${NM}/vitest`, `${NM}/alpha`]
  const DEAD = { [`${NM}/dead`]: null }

  it('出口① 主仓 == 工作树：skipped 照旧，计数进 detail，缺 package.json 不改结论', async () => {
    const fs = censusFs({ dirs: [REPO, NM, `${NM}/.pnpm`, `${NM}/beta`], pkgs: TWO, links: DEAD })
    const { depChannel: d, depsReady } = await run(fs, REPO)
    expect([d.state, depsReady, ...countsOf(d)]).toEqual(['skipped', true, 3, 1, 1, undefined])
    expect(Number.isInteger(d.pkgCensusMs)).toBe(true) // §3.2 四格都在 detail 里，ms 是整数毫秒
  })

  it('出口② 挂载点已有东西：preexisting 照旧，数的是挂载点里那批', async () => {
    const fs = censusFs({ dirs: [WT, REPO, NM, WT_NM], pkgs: [`${WT_NM}/vitest`, `${WT_NM}/x`] })
    const { depChannel: d, depsReady } = await run(fs)
    expect([d.state, depsReady, ...countsOf(d)]).toEqual(['preexisting', true, 2, 0, 0, undefined])
  })

  it('出口③ 整目录 junction 建好：普查穿过 junction 数到主仓那批包', async () => {
    const fs = censusFs({ dirs: [WT, REPO, NM], pkgs: TWO })
    const { depChannel: d, depsReady } = await run(fs)
    expect([d.via, depsReady, ...countsOf(d)]).toEqual(['symlink', true, 2, 0, 0, undefined])
  })

  it('failed 出口不跑普查；桩缺 readdir 则记 unsupported，两条结论都不动', async () => {
    const { depChannel: a } = await run(censusFs({ dirs: [WT, REPO] }))
    expect([a.reason, a.pkgTotal]).toEqual(['source_missing', undefined])
    const dirs = [...readyDirs, WT_NM, `${WT_NM}/vitest`, `${WT_NM}/vitest/package.json`]
    const { depChannel: b, depsReady } = await run(fakeFs({ dirs }))
    expect([b.reason, depsReady]).toEqual(['left_untouched_probe_visible', true])
    expect(b.pkgCensusUnsupported).toBe(true)
  })
})
