// D46 的真机 git 往返。worktree-salvage.test.mjs 用 execFile 桩钉「命令形状」（哪些参数、几次调用），
// 桩永远钉不住的是另一半：这些参数交给**真 git** 之后到底能不能把改动落成一笔提交、落完工作树是不是
// 真的干净了。本文件就是那一半——只在系统临时目录里造一次性仓库，绝不碰任何真实工作树。
// 该仓库自始至终没有 remote，所以「push 出去了」这种事故在这里物理上不可能发生（形状层面另有桩测试兜）。

import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

import { createWorktreeSalvager } from './worktree-salvage.mjs'

const run = promisify(execFileCallback)
/** fixture 侧的 git（带 -C，只用于建库与取证；被测代码走 cwd）。 */
const git = (cwd, args) =>
  run('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 })

const salvager = createWorktreeSalvager()
let repo = ''

/** 造一处「活干完了但没提交」的树：改动 + 新目录里的新文件 + 已暂存未提交的新文件。 */
async function makeDirty(stamp) {
  await writeFile(join(repo, 'tracked.mjs'), `export const a = ${stamp}\n`)
  await mkdir(join(repo, 'docs', 'scratch'), { recursive: true })
  await writeFile(join(repo, 'docs', 'scratch', 'note.md'), `# 草稿 ${stamp}\n`)
  await writeFile(join(repo, 'staged.mjs'), `export const s = ${stamp}\n`)
  await git(repo, ['add', '--', 'staged.mjs'])
}

const dirtyLines = async (args = []) =>
  (await git(repo, ['status', '--porcelain', ...args])).stdout.trim()
const commitCount = async () => (await git(repo, ['rev-list', '--count', 'HEAD'])).stdout.trim()

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'fleet-salvage-'))
  await git(repo, ['init', '-q', '--initial-branch=main'])
  // 隔离机器全局配置：身份写死在本仓库里、不签名，换台机器也不会因为缺 user.email 而红。
  await git(repo, ['config', 'user.email', 'fleet-salvage@example.invalid'])
  await git(repo, ['config', 'user.name', 'fleet-salvage'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  await writeFile(join(repo, 'tracked.mjs'), 'export const a = 1\n')
  await git(repo, ['add', '-A', '--'])
  await git(repo, ['commit', '-q', '-m', 'chore: seed'])
})

afterAll(async () => {
  if (repo !== '') await rm(repo, { recursive: true, force: true })
})

describe('D46 salvage：真 git 往返（桩测不出的那一半）', () => {
  it('脏树点一次：add -A 与 commit 真落笔，落完 status --porcelain 为空', async () => {
    await makeDirty(2)
    expect(await dirtyLines()).not.toBe('')
    const before = await commitCount()

    const out = await salvager.salvage({ worktreePath: repo, taskId: 'T-106' })

    expect(out.committed).toBe(true)
    expect(out.dirty.total).toBe(3)
    // D48：带 `-uall` 后真 git 把 `docs/scratch/` 摊成「一行一个文件」（旧默认折成 `?? docs/`），
    // 于是清单列的是**实际文件**。行序（已跟踪改动在前、未跟踪在后）仍由 git 定，这里照实钉。
    expect(out.files).toEqual(['staged.mjs', 'tracked.mjs', 'docs/scratch/note.md'])
    expect(await dirtyLines()).toBe('')
    expect(await commitCount()).toBe(String(Number(before) + 1))
    // 取到的短 SHA 就是 HEAD，且真的写进了提交信息里（自证来源，不留「agent 自提交」的假证据链）。
    const head = (await git(repo, ['rev-parse', '--short', 'HEAD'])).stdout.trim()
    expect(out.commit).toBe(head)
    const log = (await git(repo, ['log', '-1', '--pretty=%s%n%b'])).stdout
    expect(log).toContain('非 agent 自提交')
    expect(log).toContain('共 3 项')
    expect(log).toContain('未 push、未 merge、未删工作树')
  })

  it('再点一次：真 git 里也不会多出第二笔提交（幂等是靠「干净即返回」实现的，不带 --allow-empty）', async () => {
    const settled = await commitCount()
    const out = await salvager.salvage({ worktreePath: repo, taskId: 'T-106' })
    expect(out.committed).toBe(false)
    expect(out.dirty.total).toBe(0)
    expect(await commitCount()).toBe(settled)
  })

  it('目标不是 git 仓库 → not_a_worktree，目录里的文件一个都没动', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'fleet-salvage-plain-'))
    try {
      await writeFile(join(plain, 'keep.mjs'), 'export const k = 1\n')
      const error = await salvager
        .salvage({ worktreePath: plain, taskId: 'T-106' })
        .catch((cause) => cause)
      expect(error.name).toBe('SalvageError')
      expect(error.salvageCode).toBe('not_a_worktree')
      expect(await readdir(plain)).toEqual(['keep.mjs'])
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })

  it('index.lock 被别的 git 占着 → add_failed，且绝不留下半笔提交（真机竞态的取证口径）', async () => {
    await makeDirty(7)
    const lock = join(repo, '.git', 'index.lock')
    const settled = await commitCount()
    await writeFile(lock, '')
    try {
      const error = await salvager
        .salvage({ worktreePath: repo, taskId: 'T-106' })
        .catch((cause) => cause)
      expect(error.name).toBe('SalvageError')
      expect(error.salvageCode).toBe('add_failed')
      expect(error.message).toContain('index.lock')
      expect(await commitCount()).toBe(settled)
    } finally {
      await rm(lock, { force: true })
    }
    // 锁撤掉后原地重试即接得上（工作树没被前一次失败弄坏）。
    const out = await salvager.salvage({ worktreePath: repo, taskId: 'T-106' })
    expect(out.committed).toBe(true)
    expect(await dirtyLines()).toBe('')
    expect(await commitCount()).toBe(String(Number(settled) + 1))
  })

  // D48：折叠少报一个数量级这件事，只有真 git 才算证据——桩里的 porcelain 文本是人手写的形状，
  // 钉不住「git 在 -u=normal 与 -uall 下到底吐几行」。本组全程在临时目录的一次性仓库里跑。
  it('D48 真 git：未跟踪目录里 6 个文件数成 6，而不是折叠后的 1', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'fleet-salvage-uall-'))
    try {
      await git(fresh, ['init', '-q', '--initial-branch=main'])
      await git(fresh, ['config', 'user.email', 'fleet-salvage@example.invalid'])
      await git(fresh, ['config', 'user.name', 'fleet-salvage'])
      await writeFile(join(fresh, 'seed.mjs'), 'export const s = 1\n')
      await git(fresh, ['add', '-A', '--'])
      await git(fresh, ['commit', '-q', '-m', 'chore: seed'])
      // 真机 T-108 的形状：一个目录 + 一个子目录，共 6 个未跟踪文件。
      await mkdir(join(fresh, 'acceptance', 'sub'), { recursive: true })
      for (let i = 1; i <= 5; i += 1) {
        await writeFile(join(fresh, 'acceptance', `case-${i}.md`), `# case ${i}\n`)
      }
      await writeFile(join(fresh, 'acceptance', 'sub', 'deep.md'), '# deep\n')

      // 同一棵树、两种读法：折叠 1 行 vs 摊开 6 行——这条对比就是「少报一个数量级」的直接取证。
      expect((await git(fresh, ['status', '--porcelain'])).stdout).toBe('?? acceptance/\n')
      const spread = (await git(fresh, ['status', '--porcelain', '--untracked-files=all'])).stdout
      expect(spread.trim().split('\n')).toHaveLength(6)

      const inspect = await createWorktreeSalvager().inspect({ worktreePath: fresh })
      expect(inspect.dirty.total).toBe(6)
      expect(inspect.dirty.untracked).toBe(6)
      expect(inspect.files).toEqual([
        'acceptance/case-1.md',
        'acceptance/case-2.md',
        'acceptance/case-3.md',
        'acceptance/case-4.md',
        'acceptance/case-5.md',
        'acceptance/sub/deep.md'
      ])
      expect(inspect.dirty.truncated).toBeUndefined()
    } finally {
      await rm(fresh, { recursive: true, force: true })
    }
  })

  it('D48 真 git + 小上限：截断只改读数，不改行为面（照样把全部 6 个文件提交进去）', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'fleet-salvage-cut-'))
    try {
      await git(fresh, ['init', '-q', '--initial-branch=main'])
      await git(fresh, ['config', 'user.email', 'fleet-salvage@example.invalid'])
      await git(fresh, ['config', 'user.name', 'fleet-salvage'])
      await writeFile(join(fresh, 'seed.mjs'), 'export const s = 1\n')
      await git(fresh, ['add', '-A', '--'])
      await git(fresh, ['commit', '-q', '-m', 'chore: seed'])
      await mkdir(join(fresh, 'acceptance'), { recursive: true })
      for (let i = 1; i <= 6; i += 1) {
        await writeFile(join(fresh, 'acceptance', `c${i}.md`), '# c\n')
      }

      const capped = createWorktreeSalvager({ maxDirtyCount: 2 })
      const out = await capped.salvage({ worktreePath: fresh, taskId: 'T-108' })
      // 读数被截断，但树里到底提交了几个文件由 git 定，与本模块的计数器无关。
      expect(out.committed).toBe(true)
      expect(out.dirty.total).toBe(2)
      expect(out.dirty.truncated).toBe(true)
      expect(out.dirty.truncatedAt).toBe(2)
      // 两把尺各管各的：计数上限挡「数了几个」，清单上限（SALVAGE_FILE_LIST_MAX=20）挡「列了几条」。
      // 这里 6 ≤ 20，所以清单仍是全量——截断计数不该把清单也一起削掉（那会让审核人看不到文件名）。
      expect(out.files).toHaveLength(6)
      const log = (await git(fresh, ['log', '-1', '--pretty=%b'])).stdout
      expect(log).toContain('至少 2 项')
      expect(log).not.toContain('共 2 项')
      // 6 个文件真的全进了那一笔提交（护栏只挡计数，绝不挡 add -A）。
      const stat = (await git(fresh, ['show', '--name-only', '--pretty=', 'HEAD'])).stdout
        .trim()
        .split('\n')
        .filter((line) => line !== '')
      expect(stat).toHaveLength(6)
      expect(await git(fresh, ['status', '--porcelain', '--untracked-files=all'])).toHaveProperty(
        'stdout',
        ''
      )
    } finally {
      await rm(fresh, { recursive: true, force: true })
    }
  })
})
