// F-741 §2.2 / §2.3 的执法点。这一格存在的唯一理由是「把实现删掉它就红」，逐条对着评审侧
// 台账 §33.2 那三刀实测零红的形状来：
//   §2.2.1 顶层前置否决（旧的非壳用例拿 `.git` 命名，`.`(0x2E) 排在 `n`(0x6E) 之前，
//          递归先撞见它就停了 —— 测的是「顺序恰好帮忙」，不是那道闸）；
//   §2.2.2 四个闭集的字面成员（旧面只有 toContain，那是「产出值在表里」不是「表里只有这些」）；
//   §2.2.3 永不外抛的**形状**（用 deps-shell.mjs:35 起的注入缝让每一层各炸一次；
//          其中「lstat 兑现成非 Stats」两例只被 sweepDepsShell 外层兜底接住，删掉那层必红）；
//   §2.2.4 residual 的产出用例（rmdir 恰好 ENOTEMPTY）。
// §2.3 另钉住 junction 的 lstat 前提——那是整条穿链接防御的地基，换 Node 大版本就会静默失效。
// 临时目录全在 os.tmpdir() 下、afterAll 自清理；绝不写主仓 node_modules，也不写 D:/.pnpm-store。

import { existsSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir as realRmdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

import { DEPS_SHELL_REASONS, describeShellSweep, sweepDepsShell } from './deps-shell.mjs'
import { DEP_LINK_REL } from './worktree-deps.mjs'
import { createRecycleSurface } from '../surface/recycle.mjs'

const SENTINEL = 'F741-SENTINEL::target-must-survive\n'
const FS_KEYS = ['lstat', 'readdir', 'unlink', 'rmdir']
const roots = []
const mk = async (name) => {
  const dir = await mkdtemp(join(tmpdir(), `fleet-f741-${name}-`))
  roots.push(dir)
  return dir
}

/** win32 上 'dir' 型链接要开发者模式，拿不到就退成 junction：两者对收尾器是同一个东西。 */
const link = async (target, linkPath) => {
  try {
    await symlink(target, linkPath, 'dir')
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err
    await symlink(target, linkPath, 'junction')
  }
}

/** 一棵真壳：顶层只有 node_modules，里面只有指向壳外的链接。 */
const makeShell = async (name, entries = ['pkg-a', 'pkg-b']) => {
  const shell = await mk(name)
  const modules = join(shell, DEP_LINK_REL)
  const target = join(await mk(`${name}-target`), 'target')
  await mkdir(target, { recursive: true })
  const keep = join(target, 'keep.txt')
  await writeFile(keep, SENTINEL)
  await mkdir(modules, { recursive: true })
  for (const entry of entries) await link(target, join(modules, entry))
  return { shell, modules, target, keep }
}

afterAll(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true })
})

describe('F-741 §2.2.1 顶层前置否决：删掉 deps-shell.mjs:116-118 这段，本条必须红', () => {
  it('顶层 = node_modules 加一个排在它之后的杂项 → 否决，且壳里一条链接都没少', async () => {
    const { shell, modules, keep } = await makeShell('veto')
    const stray = 'zzz-stray.mjs'
    await writeFile(join(shell, stray), 'export const stray = 1\n')
    // 前提自证：`z`(0x7A) > `n`(0x6E) → 递归会**先**撞进 node_modules 删起来，排序这回不帮忙。
    // 旧用例的 `.git` 排在 node_modules 之前，靠递归顺序就挡住了删除，测不到这道闸。
    expect(stray > DEP_LINK_REL).toBe(true)
    expect([DEP_LINK_REL, stray].sort()).toEqual([DEP_LINK_REL, stray])
    const before = await readdir(modules)

    const out = await sweepDepsShell(shell)

    expect(out).toMatchObject({
      ok: false,
      reason: 'not_a_shell',
      removedLinks: 0,
      removedDirs: 0,
      refused: 2
    })
    // 真正的执法点：壳里每条链接**还在**（不是「没抛异常」）——没有那道否决，这里已经空了。
    expect(await readdir(modules)).toEqual(before)
    for (const name of before) {
      expect((await lstat(join(modules, name))).isSymbolicLink()).toBe(true)
    }
    expect(existsSync(join(shell, stray))).toBe(true)
    expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
  })
})

describe('F-741 §2.2.2 闭集的字面成员：往表里加一个值、或改一个值，对应那条必须红', () => {
  it('DEPS_SHELL_REASONS 就这四个否决理由，一个不多', () => {
    expect([...DEPS_SHELL_REASONS]).toEqual(['not_a_shell', 'too_many', 'io_failed', 'residual'])
  })
})

describe('F-741 §2.2.3 永不外抛的形状：每一层各炸一次，收尾器一律 fulfil', () => {
  /** 六种「怪形状」：带 code 的、没 code 的、非 Error 的、连值都不是的，全都在内。 */
  const shapes = [
    ['Error+code', Object.assign(new Error('busy'), { code: 'EBUSY' })],
    ['裸 Error', new Error('no code here')],
    ['字符串', 'boom-not-an-error'],
    ['{code:undefined}', { code: undefined }],
    ['null', null],
    ['42', 42]
  ]
  shapes.forEach(([label, thrown], index) => {
    it(`四个 fs 位各抛一次「${label}」→ 每次都 resolves 成 ok:false 且 reason 在闭集里`, async () => {
      const { shell, target, keep } = await makeShell(`throw-${index}`)
      for (const key of FS_KEYS) {
        const run = sweepDepsShell(shell, {
          [key]: async () => {
            throw thrown
          }
        })
        // `.resolves` 就是执法点本身：收尾器一旦 reject，这一行当场红——整次 recycle 就不会
        // 只是「少收一个目录」，而是变成 error 了（recycle.mjs:595 没有局部 try/catch）。
        await expect(run).resolves.toMatchObject({ ok: false })
        const out = await run
        expect(DEPS_SHELL_REASONS).toContain(out.reason)
        expect(typeof out.errno).toBe('string')
        expect(describeShellSweep(out)).not.toMatch(/[\\/]/) // F-753 §2.1 证词里不许出现路径
        if (key === 'unlink') expect(describeShellSweep(out)).toContain('@pkg-a') // 子项单段名
      }
      // 失败的是收尾器，不是防御：无论炸在哪一层，链接背后的目标树都不许被穿到。
      expect(existsSync(target)).toBe(true)
      expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
    })
  })

  /** 这两例**只**被 sweepDepsShell:65-71 那层兜底接住：抛点在任何 try 之外，删掉那层必红。 */
  it('lstat 兑现成「根本不是 Stats」→ 断言层的 TypeError 也不许穿出收尾器', async () => {
    const { shell } = await makeShell('notstats')
    // root 那一层：sweepShellRoot:106 的 `!rootStat.isDirectory()` 在 try 之外抛。
    await expect(sweepDepsShell(shell, { lstat: async () => ({}) })).resolves.toMatchObject({
      ok: false,
      reason: 'io_failed',
      errno: 'error'
    })
    // 往里一层：root 给真形状、子项给 `{}` → countEntries:220 的 `st.isSymbolicLink()` 在 try 之外抛。
    const dirShape = { isDirectory: () => true, isSymbolicLink: () => false }
    const nested = {
      lstat: async (p) => (p === shell ? dirShape : {}),
      readdir: async (p) => (p === shell ? [DEP_LINK_REL] : ['pkg-a'])
    }
    await expect(sweepDepsShell(shell, nested)).resolves.toMatchObject({
      ok: false,
      reason: 'io_failed',
      errno: 'error'
    })
    expect(existsSync(shell)).toBe(true)
  })
})

describe('F-741 §2.2.4 residual：枚举里这个值今天真的被产出过一次', () => {
  it('子项清完而 root 的 rmdir 恰好 ENOTEMPTY → reason:residual，计数照报，证词带上它', async () => {
    const { shell, modules } = await makeShell('residual')
    const out = await sweepDepsShell(shell, {
      rmdir: async (p) => {
        if (p === shell)
          throw Object.assign(new Error('Directory not empty'), { code: 'ENOTEMPTY' })
        await realRmdir(p)
      }
    })

    expect(out).toMatchObject({
      ok: false,
      reason: 'residual',
      errno: 'ENOTEMPTY',
      removedLinks: 2,
      removedDirs: 1
    })
    expect(describeShellSweep(out)).toBe('depsShell=residual(ENOTEMPTY) links=2 dirs=1@root')
    // 「子项明明清完」这一半也在场：链接全摘了、node_modules 没了，只剩 rmdir 不动的 root 自己。
    expect(existsSync(join(modules, 'pkg-a'))).toBe(false)
    expect(existsSync(shell)).toBe(true)
  })
})

describe.skipIf(process.platform !== 'win32')(
  'F-741 §2.3 平台前提：junction 的 lstat 必须报 isSymbolicLink（穿链接防御的地基）',
  () => {
    it('先钉前提本身，再跑收尾器断言目标树逐字节未变', async () => {
      const outside = await mk('junction-target')
      const keep = join(outside, 'keep.txt')
      await writeFile(keep, SENTINEL)
      const shell = await mk('junction-shell')
      const modules = join(shell, DEP_LINK_REL)
      await mkdir(modules, { recursive: true })
      const junction = join(modules, 'pkg-j')
      await symlink(outside, junction, 'junction')

      // ① 前提断言排在最前：将来换 Node 大版本、或宿主改用别的 reparse 建法，红的是这一条「地基」，
      //    而不是「收尾器把 junction 当目录递归进去、防御静默失效」。这条红不是本模块的 bug。
      const st = await lstat(junction)
      expect(st.isSymbolicLink()).toBe(true)
      expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
      const targetBefore = await readdir(outside)

      // ② 前提成立之后才轮到防御：收尾器把这条 junction 当链接摘掉，目标树一个字节没动。
      const out = await sweepDepsShell(shell)

      expect(out).toMatchObject({ ok: true, removedLinks: 1, removedDirs: 2, reason: null })
      expect(await readdir(outside)).toEqual(targetBefore)
      expect(await readFile(keep, 'utf8')).toBe(SENTINEL)
      expect(existsSync(shell)).toBe(false)
    })
  }
)

// ---------------------------------------------------------------------------
// 回收侧集成（§2.2.3 后半）：收尾器一路失败时，`fleet.recycle` 的返回体形状不许变。
// 走的是 git 桩 + 真临时目录——`git worktree remove` 在桩里是 no-op，目录必然还在，于是
// 「pending」这一档不再取决于真 git 删得动删不动，唯一的变量就是那个炸掉的 fs。
// ---------------------------------------------------------------------------

const BRANCH = 'fleet-agent/T-1'
const wtRow = (worktreePath) => [{ id: 'T-1', status: 'done', branch: BRANCH, worktreePath }]
const MAIN = `worktree /repo\nHEAD ${'0'.repeat(40)}\nbranch refs/heads/main\n`
const listedWith = (worktreePath) =>
  `${MAIN}worktree ${worktreePath}\nHEAD ${'0'.repeat(40)}\nbranch refs/heads/${BRANCH}\n`
/** git 桩：登记的命令按队列回答，没登记的抛错——本用例只允许 fs 是变量，不许 git 侧偷偷配合。 */
const stubGit = (worktreePath, listed = listedWith(worktreePath)) => {
  const queue = {
    'worktree list': [listed, MAIN],
    'merge-base --is-ancestor': [''],
    'status --porcelain': [''],
    'diff --quiet HEAD --': [''],
    'branch --list': [''],
    'worktree remove': [''],
    'branch -d': ['ok']
  }
  const seen = new Map()
  return async (file, args) => {
    const command = args.filter((a) => a !== '--no-optional-locks').join(' ')
    const key = Object.keys(queue).find((k) => command === k || command.startsWith(k))
    if (key === undefined) throw new Error(`未预期的 git 调用：${command}`)
    const index = seen.get(key) ?? 0
    seen.set(key, index + 1)
    const line = queue[key][Math.min(index, queue[key].length - 1)]
    return { stdout: line.endsWith('\n') ? line : `${line}\n`, stderr: '' }
  }
}
/** 回收侧门面（F-741/F-748 共用）。listed 默认 MAIN ⇒ git 认不出这路径 ⇒ worktree_unregistered。 */
const surf = (row, listed = MAIN, create = createRecycleSurface) =>
  create({
    store: { listTasks: () => [row], getTask: () => row },
    execFile: stubGit(row.worktreePath, listed),
    directGit: { isEnabled: () => true, refusal: (action) => `闸门拒绝：${action}` }
  })

describe('F-741 §2.2.3 回收侧：收尾器一路失败，绝不把整次 recycle 变成 error', () => {
  it('假 fs 让收尾器每次调用都抛 → apply 仍 ok:true + recycled_dir_pending + detail 带 depsShell=', async () => {
    const { shell, modules } = await makeShell('recycle-fsdead')
    const before = await readdir(modules)
    // 只在这条用例里、且只在 resetModules 之后被动态 import 的模块图里换掉 fs/promises：
    // 文件级 vi.mock 会把上面每一个 describe 建壳用的真 fs 一起卷走，doMock 不会。
    // 全仓产品侧 import 'node:fs/promises' 的只有 deps-shell.mjs（recycle.mjs:77 用 node:fs 的
    // existsSync，worktree-deps.mjs 用同步 fs），所以被换掉的出口只有收尾器这一处。
    vi.resetModules()
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const real = await importOriginal()
      const dead = async () => {
        throw new Error('F-741 假 fs：收尾器每一层都失败')
      }
      return { ...real, lstat: dead, readdir: dead, unlink: dead, rmdir: dead }
    })
    try {
      const { createRecycleSurface: create } = await import('../surface/recycle.mjs')
      const surface = surf(wtRow(shell)[0], listedWith(shell), create)

      const out = await surface.recycle({ apply: true, allRepos: true })
      const item = out.items[0]

      // recycle.mjs:595 没有局部 try/catch，mapBounded 也是直接往外冒——这一条红 = 收尾器的
      // 一次失败变成了整次回收的 error，那正是 F-739/F-741 都不许出现的形状。
      expect(out.ok).toBe(true)
      expect(item).toMatchObject({ outcome: 'recycled_dir_pending', directory: 'pending' })
      expect(out.totals).toMatchObject({ dirPending: 1, removeFailed: 0, recycled: 0 })
      expect(item.detail).toBe('depsShell=io_failed(error) links=0 dirs=0')
      // 收尾器是被「读第一眼」就挡住的：壳里一条链接都没少，更没往链接背后穿。
      expect(await readdir(modules)).toEqual(before)
    } finally {
      vi.doUnmock('node:fs/promises')
    }
  })
})

describe('F-748 回头清：只有点名 taskId 的 apply 档才收尾 pending 壳', () => {
  it('点名 + 目录不在册 + 壳在 → 壳被收掉、证词进 detail、账目仍是 skipped', async () => {
    const { shell, keep } = await makeShell('f748-hit')
    const out = await surf(wtRow(shell)[0]).recycle({ apply: true, allRepos: true, taskId: 'T-1' })
    expect([out.ok, existsSync(shell), existsSync(keep)]).toEqual([true, false, true])
    expect(out.items[0].detail).toBe('depsShell=cleared links=2 dirs=2')
    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'worktree_unregistered' })
  })
  it('同样条件但干跑（apply 缺省）→ 目录必须还在、detail 里不许出现 depsShell=', async () => {
    const { shell } = await makeShell('f748-dry')
    const out = await surf(wtRow(shell)[0]).recycle({ allRepos: true, taskId: 'T-1' })
    expect([out.ok, existsSync(shell), out.items[0].detail]).toEqual([true, true, null])
  })
  it('同样条件但省略 taskId（全量扫描）→ 目录必须还在，不许替调用方跨项目删', async () => {
    const { shell } = await makeShell('f748-scan')
    const out = await surf(wtRow(shell)[0]).recycle({ apply: true, allRepos: true })
    expect([out.ok, existsSync(shell), out.items[0].detail]).toEqual([true, true, null])
  })
  it('同样条件但脏跳过（status_not_recyclable）→ 同一种壳一条都不删', async () => {
    const { shell } = await makeShell('f748-dirty')
    const dirty = { ...wtRow(shell)[0], status: 'wait_review' }
    const out = await surf(dirty).recycle({ apply: true, allRepos: true, taskId: 'T-1' })
    expect([out.ok, existsSync(shell), out.items[0].detail]).toEqual([true, true, null])
  })
})
