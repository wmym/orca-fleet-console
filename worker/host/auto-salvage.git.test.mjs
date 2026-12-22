/**
 * T-149 的真机 git 往返。auto-salvage.test.mjs 用桩钉「决策形状」（叫了谁、几次、留了什么账），
 * 桩永远钉不住的是另一半：判据交给**真 git** 之后，LF→CRLF 假脏是不是真的挡得住、真脏是不是真的
 * 落成一笔提交、落完第二次触发是不是真的不再多一笔。这里跑的是全链条——真 store + 真脏判 +
 * D46 真内核，只有 orca 宿主不在场。
 *
 * 只在系统临时目录里造一次性仓库与一次性工作树，绝不碰任何真实工作树；该仓库自始至终没有 remote，
 * 所以「自动抢救顺手 push 了」这种事故在这里物理上不可能发生。
 */

import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promisify } from 'node:util'

import { createInMemoryFleetStore } from '../main.mjs'
import {
  AUTO_SALVAGE_AUDIT_KIND,
  AUTO_SALVAGE_TRIGGER,
  createTurnExhaustionAutoSalvage
} from './auto-salvage.mjs'
import { SALVAGE_EVENT_KIND, createWorktreeSalvager } from './worktree-salvage.mjs'

const run = promisify(execFileCallback)
/** fixture 侧的 git（带 -C，只用于建库与取证；被测代码走 cwd）。 */
const git = (cwd, args) =>
  run('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 })

const TURN_EXHAUSTED = {
  signal: 'result_line',
  subtype: 'error_max_turns',
  terminal_reason: 'max_turns'
}

let root = ''
let repo = ''
const store = createInMemoryFleetStore()
// 生产接线：salvager 与自动抢救端口共用同一个内核实例（git 写通道仍只有 D46 那一条）。
const salvager = createWorktreeSalvager()
const port = createTurnExhaustionAutoSalvage({ store, salvager })

const commitCount = async (path) =>
  Number((await git(path, ['rev-list', '--count', 'HEAD'])).stdout.trim())
const porcelain = async (path) => (await git(path, ['status', '--porcelain'])).stdout.trim()

/** 给任务开一棵自己的工作树（真 git 登记，分支名沿用 fleet-agent/<id> 口径），并按生产形状补一条 launched。 */
async function addWorktree(label) {
  const task = await store.createTask({ title: `T-149 ${label}`, projectId: 'p1' })
  const path = join(root, 'wt', task.id)
  await mkdir(join(root, 'wt'), { recursive: true })
  await git(repo, ['worktree', 'add', '-q', path, '-b', `fleet-agent/${task.id}`, 'main'])
  task.branch = `fleet-agent/${task.id}`
  task.worktreePath = path
  task.status = 'failed'
  // 回合锚点：launch 过才有 run 归属，幂等的第一层（时间线扫描）才有得比。
  await store.appendEvent(
    task.id,
    'launched',
    { runId: `ws-${task.id}` },
    { runId: `ws-${task.id}` }
  )
  return task
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'fleet-auto-salvage-'))
  repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '--initial-branch=main'])
  await git(repo, ['config', 'user.email', 'fleet-auto-salvage@example.invalid'])
  await git(repo, ['config', 'user.name', 'fleet-auto-salvage'])
  await git(repo, ['config', 'commit.gpgsign', 'false'])
  // eol=crlf 是造「假脏」的引信：检出写成 CRLF，之后用 LF 原样重写，status 报脏而 diff 零字节。
  await writeFile(join(repo, '.gitattributes'), '* text=auto eol=crlf\n')
  await writeFile(join(repo, 'tracked.mjs'), 'export const a = 1\n')
  await git(repo, ['add', '-A', '--'])
  await git(repo, ['commit', '-q', '-m', 'chore: seed'])
})

afterAll(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true })
})

describe('T-149 自动抢救：真 git 往返（桩测不出的那一半）', () => {
  it('真脏 → 真落一笔「未评审」的提交，落完工作树干净；再触发不会多第二笔', async () => {
    const task = await addWorktree('T-201')
    await writeFile(join(task.worktreePath, 'tracked.mjs'), 'export const a = 2\n')
    await writeFile(join(task.worktreePath, 'scratch.md'), '# 草稿\n')
    expect(await porcelain(task.worktreePath)).not.toBe('')
    const before = await commitCount(task.worktreePath)

    const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)

    expect(out).toMatchObject({ skipped: false, outcome: 'committed', dirtyFiles: 2 })
    expect(await commitCount(task.worktreePath)).toBe(before + 1)
    expect(await porcelain(task.worktreePath)).toBe('')
    const log = (await git(task.worktreePath, ['log', '-1', '--pretty=%s%n%b'])).stdout
    expect(log).toContain('回合耗尽自动抢救')
    expect(log).toContain('未评审')
    expect(log).toContain('这一笔**没有经过任何评审、没有跑过任何质量门**')
    expect(log).toContain('这不是 agent 自己的提交。')
    // 提交落在任务自己的分支上，主线一根手指都没碰。
    expect((await git(repo, ['rev-list', '--count', 'main'])).stdout.trim()).toBe('1')
    const events = (await store.listEvents(task.id)).filter((e) => e.kind === SALVAGE_EVENT_KIND)
    expect(events).toHaveLength(1)
    expect(events[0].payload).toMatchObject({ trigger: AUTO_SALVAGE_TRIGGER, actor: 'scheduler' })

    const second = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)
    expect(second).toMatchObject({ skipped: true, reason: 'already_salvaged' })
    expect(await commitCount(task.worktreePath)).toBe(before + 1)
    expect(
      (await store.listEvents(task.id)).filter((e) => e.kind === SALVAGE_EVENT_KIND)
    ).toHaveLength(1)
  })

  it('LF→CRLF 假脏 → 一笔都不抢：提交数不变、工作树保持原样、只留一行 eol_only 审计', async () => {
    const task = await addWorktree('T-202')
    // 内容一个字节没改，只是把检出时的 CRLF 换回 LF：真 git 的 status 说脏、`diff HEAD` 说干净。
    await writeFile(join(task.worktreePath, 'tracked.mjs'), 'export const a = 1\n')
    expect(await porcelain(task.worktreePath)).not.toBe('')
    const before = await commitCount(task.worktreePath)

    const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)

    expect(out).toMatchObject({ skipped: true, reason: 'eol_only' })
    expect(await commitCount(task.worktreePath)).toBe(before)
    expect(await porcelain(task.worktreePath)).not.toBe('')
    expect(
      (await store.listEvents(task.id)).filter((e) => e.kind === SALVAGE_EVENT_KIND)
    ).toHaveLength(0)
    const audits = (await store.listAudits({ taskId: task.id })).filter(
      (row) => row.kind === AUTO_SALVAGE_AUDIT_KIND
    )
    expect(audits.map((row) => row.detail.reason)).toEqual(['eol_only'])
  })

  it('已提交干净（agent 自己交过了）→ worktree_clean，不虚抢一笔空提交', async () => {
    const task = await addWorktree('T-203')
    await writeFile(join(task.worktreePath, 'tracked.mjs'), 'export const a = 3\n')
    await git(task.worktreePath, ['add', '-A', '--'])
    await git(task.worktreePath, ['commit', '-q', '-m', 'feat: agent 自提交'])
    const before = await commitCount(task.worktreePath)

    const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)

    expect(out).toMatchObject({ skipped: true, reason: 'worktree_clean' })
    expect(await commitCount(task.worktreePath)).toBe(before)
  })
})
