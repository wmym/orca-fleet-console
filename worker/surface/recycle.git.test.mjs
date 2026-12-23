// D50 的真机 git 往返。recycle.test.mjs 用 execFile 桩钉「发了哪些命令、退出码怎么读」，
// 桩永远钉不住的是另外两半：真 git 的 `merge-base --is-ancestor` / `branch -d` 是不是真的按我们
// 假设的形状回答，以及 LF→CRLF 假脏在真 git 里会不会把 `worktree remove` 的脏闸门撞上。
// 本文件只在系统临时目录里造一次性仓库与一次性工作树，绝不碰任何真实工作树；该仓库自始至终没有
// remote，所以「push 出去了」这种事故在这里物理上不可能发生。

import { execFile as execFileCallback, spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

import { createRecycleSurface } from './recycle.mjs'

const run = promisify(execFileCallback)
/** fixture 侧的 git（带 -C，只用于建库与取证；被测代码走 cwd）。 */
const git = (cwd, args) =>
  run('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 })

let root = ''
let repo = ''
/** F-739：假装的「全局 store」——壳里的链接指向 root 之外，回收绝不该伤到它。 */
const storePkg = () => join(root, 'fake-store', 'pkg')
const storeKeep = () => join(storePkg(), 'keep.txt')
const wt = (id) => join(root, 'wt', id)

const rows = []
const audits = []
const surface = () =>
  createRecycleSurface({
    store: {
      listTasks: async () => rows,
      getTask: async (id) => rows.find((row) => row.id === id) ?? null,
      appendAudit: async (kind, detail) => {
        audits.push({ kind, detail })
      }
    }
  })

const listedPaths = async () => {
  const { stdout } = await git(repo, ['worktree', 'list', '--porcelain'])
  return stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).replace(/^"|"$/g, ''))
}
const branchExists = async (branch) =>
  (await git(repo, ['branch', '--list', branch])).stdout.trim() !== ''
/** git 可能把 tmpdir 的软链解析成 realpath（macOS 的 /var → /private/var），所以按后缀认人。 */
const isRegistered = async (id) =>
  (await listedPaths()).some((p) => p.replace(/\\/g, '/').endsWith(`/wt/${id}`))
const commitIn = async (path, message) => {
  await writeFile(join(path, 'work.mjs'), `export const note = "${message}"\n`)
  await git(path, ['add', '--', 'work.mjs'])
  await git(path, ['commit', '-q', '-m', message])
}
/** 建一棵已并入主线的 fleet 工作树并登记一行（beforeAll 与 F-739 那条用例共用）。 */
const merged = async (id) => {
  await mkdir(join(root, 'wt'), { recursive: true })
  await git(repo, ['worktree', 'add', '-q', wt(id), '-b', `fleet-agent/${id}`, 'main'])
  rows.push({ id, status: 'done', branch: `fleet-agent/${id}`, worktreePath: wt(id) })
  return wt(id)
}
/** 在树里造一层「依赖壳」：顶层只有 node_modules，里面只有指向 root 之外的链接。 */
const shellIn = async (dir) => {
  await mkdir(storePkg(), { recursive: true })
  await writeFile(storeKeep(), 'F739-SENTINEL::store-must-survive\n')
  await mkdir(join(dir, 'node_modules'), { recursive: true })
  for (const name of ['pkg', 'other']) {
    try {
      await symlink(storePkg(), join(dir, 'node_modules', name), 'dir')
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err
      await symlink(storePkg(), join(dir, 'node_modules', name), 'junction')
    }
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'fleet-recycle-'))
  repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '--initial-branch=main'])
  // 隔离机器全局配置：身份写死在本仓库里、不签名，换台机器也不会因为缺 user.email 而红。
  await git(repo, ['config', 'user.email', 'fleet-recycle@example.invalid'])
  await git(repo, ['config', 'user.name', 'fleet-recycle'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  // eol=crlf 是造「假脏」的引信：检出写成 CRLF，之后用 LF 重写同一份内容，
  // status 会报脏而 `git diff HEAD` 一个字节都没有。
  await writeFile(join(repo, '.gitattributes'), '* text=auto eol=crlf\n')
  // node_modules 被忽略，才和真机一致：D72 那条依赖通道在树里造的就是 ignore 掉的壳。
  await writeFile(join(repo, '.gitignore'), 'node_modules\n')
  await writeFile(join(repo, 'tracked.mjs'), 'export const a = 1\n')
  await git(repo, ['add', '-A', '--'])
  await git(repo, ['commit', '-q', '-m', 'chore: seed'])

  const clean = await merged('T-1') // 已并入 + 干净 → 该回收
  const unmerged = await merged('T-2')
  await commitIn(unmerged, '未并入主线') // 有主线没有的提交 → 不许动
  const dirty = await merged('T-3')
  await writeFile(join(dirty, 'tracked.mjs'), 'export const a = 2\r\n') // 真内容差异 → 不许动
  const eol = await merged('T-4')
  await writeFile(join(eol, 'tracked.mjs'), 'export const a = 1\n') // 假脏 → 该回收
  const stray = await merged('T-5')
  await writeFile(join(stray, 'scratch.md'), '# 未跟踪\n') // 未跟踪 → 不许动
  // T-6：已并入 + 干净 + 树里只多一层「依赖壳」（node_modules 里两条链接指向 root 之外）。
  await shellIn(await merged('T-6'))
  expect(clean).not.toBe('')
})

afterAll(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
})

describe('D50 recycle：真 git 往返（桩测不出的那一半）', () => {
  it('干跑（apply 缺省）：真 git 的登记表、分支、脏改动一处都没变', async () => {
    // 先取快照再干跑：反过来的话「没副作用」就被自己抹平了（status 会把 stat 脏刷回 index）。
    const before = await Promise.all(
      rows.map((row) => git(row.worktreePath, ['status', '--porcelain']))
    )
    const listedBefore = await listedPaths()

    const out = await surface().recycle({})

    expect(out.mode).toBe('dry-run')
    expect(out.totals.rows).toBe(6)
    // 主线取自真 git 的首条记录，不是猜的 main（这里 seed 分支就叫 main）；路径按 git 自己的写法比。
    expect(out.repos).toHaveLength(1)
    expect(out.repos[0].mainline).toBe('main')
    expect(await listedPaths()).toContain(out.repos[0].mainPath)
    expect(out.items.map((i) => [i.taskId, i.disposition, i.reason ?? i.outcome])).toEqual([
      ['T-1', 'candidate', 'dry_run'],
      ['T-2', 'skip', 'not_merged'],
      ['T-3', 'skip', 'uncommitted_changes'],
      ['T-4', 'candidate', 'dry_run'],
      ['T-5', 'skip', 'untracked_files'],
      ['T-6', 'candidate', 'dry_run']
    ])
    expect(out.items[3].eolOnly).toBe(true)
    expect(out.totals.candidates).toBe(3)
    // F-739：干跑连「这是壳」的判断都不落到磁盘上——壳还是壳，链接还是链接。
    for (const name of ['pkg', 'other']) {
      expect((await lstat(join(wt('T-6'), 'node_modules', name))).isSymbolicLink()).toBe(true)
    }
    expect(await readFile(storeKeep(), 'utf8')).toBe('F739-SENTINEL::store-must-survive\n')

    const listed = await listedPaths()
    expect(listed).toEqual(listedBefore)
    for (const row of rows) expect(await isRegistered(row.id)).toBe(true)
    expect(await branchExists('fleet-agent/T-2')).toBe(true)
    // 脏的那几棵还是脏的：干跑没有顺手 checkout / stash / 刷新 index。
    const after = await Promise.all(
      rows.map((row) => git(row.worktreePath, ['status', '--porcelain']))
    )
    expect(after.map((r) => r.stdout)).toEqual(before.map((r) => r.stdout))
  })

  it('护栏（T-143）：apply 不带 repo/allRepos → 真 git 侧一处都没动', async () => {
    const before = await listedPaths()
    const branchesBefore = await Promise.all(rows.map((r) => branchExists(r.branch)))

    const out = await surface().recycle({ apply: true })

    expect(out.ok).toBe(false)
    expect(out.apply).toBe(false)
    expect(out.items).toEqual([])
    expect(out.error.code).toBe('recycle.scope_undetermined')
    expect(out.error.reason).toContain('默认跨仓不再是可静默发生的事')
    // 回显的仓来自真 git 的答复（首条即主线），不是从 store 的 worktreePath 拼出来的。
    expect(out.error.repos).toHaveLength(1)
    expect(out.error.repos[0].mainline).toBe('main')
    expect(await listedPaths()).toEqual(before)
    for (const r of rows) expect(await isRegistered(r.id)).toBe(true)
    expect(await Promise.all(rows.map((r) => branchExists(r.branch)))).toEqual(branchesBefore)
  })

  it('未并入 / 真脏 / 未跟踪：显式 apply 也不动，且不发 branch -D', async () => {
    const recycler = surface()
    for (const id of ['T-2', 'T-3', 'T-5']) {
      const out = await recycler.recycle({ apply: true, allRepos: true, taskId: id })
      expect(out.items[0].disposition).toBe('skip')
      expect(out.totals).toMatchObject({ candidates: 0, recycled: 0 })
    }
    for (const id of ['T-2', 'T-3', 'T-5']) {
      expect(await isRegistered(id)).toBe(true)
      expect(await branchExists(`fleet-agent/${id}`)).toBe(true)
    }
    // 真脏的树内容一个字节没动（未被 force 清掉的最硬证据）。
    expect(await readFile(join(wt('T-3'), 'tracked.mjs'), 'utf8')).toBe('export const a = 2\r\n')
    expect(existsSync(join(wt('T-5'), 'scratch.md'))).toBe(true)
    // 「-d 拒删」在这里是真 git 给的答复，不是桩里编的：未并入的那条连 reflog 都还在。
    expect(existsSync(join(repo, '.git', 'logs', 'refs', 'heads', 'fleet-agent', 'T-2'))).toBe(true)
  })

  it('已并入且干净：真删——登记表里没了、分支真没了；目录残留算独立一档', async () => {
    // 用 basename 写法选仓：真 git 可能把 tmpdir 的软链解析成 realpath（macOS /var → /private/var），
    // 全等比不了，而仓库过滤器 (c) 档认 basename——这条同时复核了过滤器吃真 git 的答复。
    const out = await surface().recycle({ apply: true, repo: 'repo', taskId: 'T-1' })
    const item = out.items[0]

    expect(item).toMatchObject({
      disposition: 'candidate',
      forced: null,
      merged: true,
      clean: true
    })
    expect(['recycled', 'recycled_dir_pending']).toContain(item.outcome)
    // 结论来自复查：git 自己说这条工作树不再在册、分支不再存在。
    expect(await listedPaths()).not.toContain(wt('T-1').replace(/\\/g, '/'))
    expect(await branchExists('fleet-agent/T-1')).toBe(false)
    expect(['removed', 'pending']).toContain(item.directory)
    expect(existsSync(wt('T-1'))).toBe(item.directory === 'pending')
    expect(out.totals.recycled + out.totals.dirPending).toBe(1)
    expect(audits.some((a) => a.kind === 'recycle.apply' && a.detail.taskId === 'T-1')).toBe(true)
  })

  it('LF→CRLF 假脏：真 git 的脏闸门会挡下首删，重证干净后才补 --force，分支照样只走 -d', async () => {
    const dirtyLines = (await git(wt('T-4'), ['status', '--porcelain'])).stdout
    const diffEmpty = await git(wt('T-4'), ['diff', '--quiet', 'HEAD']).then(
      () => true,
      () => false
    )
    // 前提自证：status 报脏而 diff 为空，正是判据 2 的假脏口径。
    expect(dirtyLines.trim()).not.toBe('')
    expect(diffEmpty).toBe(true)

    const out = await surface().recycle({ apply: true, allRepos: true, taskId: 'T-4' })

    expect(out.items[0]).toMatchObject({ eolOnly: true, forced: 'eol-only' })
    expect(['recycled', 'recycled_dir_pending']).toContain(out.items[0].outcome)
    expect(await branchExists('fleet-agent/T-4')).toBe(false)
    expect(await listedPaths()).not.toContain(wt('T-4').replace(/\\/g, '/'))
  })

  it('F-739 收尾：只剩依赖壳的目录当场收掉，链接背后的假 store 一根汗毛都不动', async () => {
    const out = await surface().recycle({ apply: true, allRepos: true, taskId: 'T-6' })
    const item = out.items[0]

    expect(out.ok).toBe(true)
    expect(await branchExists('fleet-agent/T-6')).toBe(false)
    expect(await isRegistered('T-6')).toBe(false)
    expect(['recycled', 'recycled_dir_pending']).toContain(item.outcome)
    if (item.outcome === 'recycled') {
      expect([item.directory, existsSync(wt('T-6'))]).toEqual(['removed', false])
    } else {
      // pending 也必须是「收过一刀」的 pending：detail 带上收尾的枚举与计数，不许静默。
      expect(item.detail).toContain('depsShell=')
      expect(item.directory).toBe('pending')
      // 壳里的链接应该全被摘干净了——还留着链接就说明收尾器根本没跑，而不是「目录占着手」。
      const residual = join(wt('T-6'), 'node_modules')
      const left = existsSync(residual) ? await readdir(residual) : []
      for (const name of left) {
        expect((await lstat(join(residual, name))).isSymbolicLink()).toBe(false)
      }
    }
    // 命门在真 git 线上的同一条断言：链接背后的目标树还在，内容逐字未变。
    expect(existsSync(storePkg())).toBe(true)
    expect(await readFile(storeKeep(), 'utf8')).toBe('F739-SENTINEL::store-must-survive\n')
  })

  it.runIf(process.platform === 'win32')(
    'F-739 收尾失败（目录被活进程占着）→ 整次 recycle 仍是 ok:true + pending，detail 带上 errno',
    async () => {
      const held = await merged('T-7')
      await shellIn(held)
      const child = spawn(
        process.execPath,
        ['-e', 'console.log("ready"); setInterval(function () {}, 1000)'],
        {
          cwd: held,
          windowsHide: true
        }
      )
      try {
        await new Promise((resolve, reject) => {
          child.stdout.on('data', (buf) => String(buf).includes('ready') && resolve())
          child.once('error', reject)
        })

        const out = await surface().recycle({ apply: true, allRepos: true, taskId: 'T-7' })
        const item = out.items[0]

        // 收尾没收成**不许**把整次回收变成 error：账目仍是 dirPending 一格，removeFailed 保持 0。
        expect([out.ok, item.outcome, item.directory]).toEqual([
          true,
          'recycled_dir_pending',
          'pending'
        ])
        expect(out.totals).toMatchObject({ dirPending: 1, removeFailed: 0, recycled: 0 })
        expect(item.detail).toMatch(/depsShell=io_failed\((EBUSY|EPERM)\) links=\d+ dirs=\d+/)
        // 实测：连 node_modules 都是 git 自己摘走的（链接没被跟进去），占着的只剩壳根 → 收尾器只可能
        // 报 root 那一刀的 EBUSY。摘的都是条目本身：假 store 与它的 keep.txt 逐字未变。
        expect(existsSync(join(held, 'node_modules'))).toBe(false)
        expect(await readFile(storeKeep(), 'utf8')).toBe('F739-SENTINEL::store-must-survive\n')
      } finally {
        child.kill('SIGKILL')
      }
    }
  )

  it('幂等：同一 taskId 再点一次不再产生候选（库里行还在，工作树已注销）', async () => {
    const out = await surface().recycle({ apply: true, allRepos: true, taskId: 'T-1' })

    expect(out.items[0].disposition).toBe('skip')
    // 三种都是「没什么可删」：目录已消失（POSIX）/ 目录还在但 git 已不认这条路径（Windows 的
    // 残留目录不再是个有效工作树）/ 路径压根没登记过。平台差别不是缺陷，故一并接受。
    expect(['worktree_unregistered', 'worktree_dir_absent', 'repo_unresolved']).toContain(
      out.items[0].reason
    )
    expect(out.totals).toMatchObject({ candidates: 0, recycled: 0, removeFailed: 0 })
    expect(await branchExists('fleet-agent/T-1')).toBe(false)
  })

  // PRD §3.3 的真机那一半：`merge-base --is-ancestor HEAD main` 在**分离头指针**的工作树里到底答什么，
  // 桩只能按我们的假设回答；这两条把「detach 后另起提交必须被拦」与「detach 本身不构成保留理由」
  // 落在真 git 的登记与 ref 上。
  it('PRD §3.3 真 git：登记的分支已并入而树里 HEAD 另起了一笔 ⇒ 跳过，工作树与分支照旧', async () => {
    const path = await merged('T-90')
    await git(path, ['checkout', '-q', '--detach'])
    await commitIn(path, '只活在这份副本里')

    const out = await surface().recycle({ apply: true, allRepos: true, taskId: 'T-90' })

    expect(out.items[0]).toMatchObject({ disposition: 'skip', reason: 'head_not_merged' })
    expect(out.items[0].detail).toContain('HEAD 未并入 main')
    expect(out.totals).toMatchObject({ candidates: 0, recycled: 0, removeFailed: 0 })
    // 拦住了才算数：登记表里那行还在、分支 ref 还在、树里那笔提交的文件也还在。
    expect(await isRegistered('T-90')).toBe(true)
    expect(await branchExists('fleet-agent/T-90')).toBe(true)
    expect(await readFile(join(path, 'work.mjs'), 'utf8')).toContain('只活在这份副本里')
  })

  it('PRD §3.3 真 git：分离头指针而 HEAD 确在主线里 ⇒ 照旧回收（HEAD 复检不是 detach 黑名单）', async () => {
    const path = await merged('T-91')
    await commitIn(path, '已并入主线的提交')
    await git(repo, ['merge', '-q', '--no-edit', 'fleet-agent/T-91'])
    await git(path, ['checkout', '-q', '--detach'])

    const out = await surface().recycle({ apply: true, allRepos: true, taskId: 'T-91' })

    expect(out.items[0]).toMatchObject({ disposition: 'candidate', outcome: 'recycled' })
    expect(await isRegistered('T-91')).toBe(false)
    expect(await branchExists('fleet-agent/T-91')).toBe(false)
  })
})
