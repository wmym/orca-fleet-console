/**
 * T-149 的账：回合耗尽自动抢救「只在证据确凿 + 闸门开着 + 树真脏」时做一次，且只做一次。
 *
 * 这些断言值得进仓库，因为每个方向性错误都是静默的：把假脏当真脏 = 凭空多一笔未评审提交；
 * 把 timeout 当回合耗尽 = 在半写的工作树上抢一笔；幂等失效 = 同一回合重复提交。
 * 真 git 那一半（端口 → D46 内核 → 真仓库）在 auto-salvage.git.test.mjs。
 *
 * store 用生产那份内存实现（createInMemoryFleetStore，sqlite 打不开时生产就跑在它上面），
 * D83 的 dedup 索引因此是真的；只有「会 spawn git」的两个端口被打桩。
 */

import { describe, expect, it } from 'vitest'

import { createInMemoryFleetStore } from '../main.mjs'
import {
  AUTO_SALVAGE_AUDIT_KIND,
  AUTO_SALVAGE_REASONS,
  AUTO_SALVAGE_TRIGGER,
  createTurnExhaustionAutoSalvage,
  isTurnExhaustionEvidence
} from './auto-salvage.mjs'
import { SALVAGE_EVENT_KIND } from './worktree-salvage.mjs'

/** D19 真机形状（AU 1211 / EV #9566）。 */
const TURN_EXHAUSTED = Object.freeze({
  signal: 'result_line',
  subtype: 'error_max_turns',
  terminal_reason: 'max_turns',
  num_turns: 210
})
const TRULY_DIRTY = Object.freeze({ clean: false, eolOnly: false, reason: 'uncommitted_changes' })

const salvageResult = (over = {}) => ({
  committed: true,
  commit: 'a1b2c3d',
  subject: 'chore(fleet): 回合耗尽自动抢救 T-x（未评审，含 3 个文件）',
  dirty: { total: 3, truncated: false, staged: 1, unstaged: 1, untracked: 1 },
  files: ['a.mjs', 'b.mjs', 'docs/note.md'],
  ...over
})

/**
 * @param {{ gateOpen?: boolean, verdict?: object|null, salvageThrows?: string|false,
 *   salvageResult?: object, runId?: string|null }} [overrides]
 */
async function makeHarness(overrides = {}) {
  const store = createInMemoryFleetStore()
  const task = await store.createTask({ title: '回合耗尽的活', projectId: 'p1' })
  task.branch = 'fleet-agent/T-149'
  task.worktreePath = '/tmp/fleet/wt/T-149'
  task.status = 'failed'
  if (overrides.runId) {
    await store.appendEvent(
      task.id,
      'launched',
      { runId: overrides.runId },
      { runId: overrides.runId }
    )
  }

  const salvageCalls = []
  const gitSpawns = []
  const salvager = {
    async salvage(input) {
      salvageCalls.push(input)
      if (overrides.salvageThrows) {
        const error = new Error(overrides.salvageThrows)
        error.salvageCode = 'git_failed'
        throw error
      }
      return overrides.salvageResult ?? salvageResult()
    }
  }
  // 默认给一个「真脏」的判据；只有闸门测试留空，好让探针真的跑起来（跑了就是没尊重闸门）。
  const port = createTurnExhaustionAutoSalvage({
    store,
    salvager,
    directGit: {
      isEnabled: async () => overrides.gateOpen ?? true,
      refusal: (action) => `直连 git 闸门未开启：${action}`
    },
    execFile: async (...args) => {
      gitSpawns.push(args)
      return { stdout: '', stderr: '' }
    },
    ...(overrides.verdict === undefined ? {} : { judgeClean: async () => overrides.verdict })
  })

  const eventsOf = async (kind) => (await store.listEvents(task.id)).filter((e) => e.kind === kind)
  return {
    store,
    task,
    port,
    salvageCalls,
    gitSpawns,
    salvages: () => eventsOf(SALVAGE_EVENT_KIND),
    interventions: () => eventsOf('intervention'),
    audits: async () =>
      (await store.listAudits({ taskId: task.id }))
        .filter((row) => row.kind === AUTO_SALVAGE_AUDIT_KIND)
        .map((row) => row.detail)
  }
}

describe('T-149 判据闭集：只认 D19 的回合耗尽', () => {
  it('error_max_turns / max_turns 认，其余同族串一律不认', () => {
    expect(isTurnExhaustionEvidence(TURN_EXHAUSTED)).toBe(true)
    expect(isTurnExhaustionEvidence({ subtype: 'error_max_turns' })).toBe(true)
    expect(isTurnExhaustionEvidence({ terminal_reason: 'max_turns' })).toBe(true)

    // isHeadlessResultError 眼里的错误 ≠ 跑满轮次：这几条真机都有，扩进来就是拿半写的树抢提交。
    for (const near of [
      { subtype: 'error_max_tokens' }, // 同族拼写，只有数字不同
      { terminal_reason: 'turn_limit' },
      { subtype: 'error_during_execution' },
      { terminal_reason: 'timeout' },
      { terminal_reason: 'agent_error' },
      { terminal_reason: 'dispatch_failed' },
      { subtype: 'ERROR_MAX_TURNS' }, // 不做大小写归一
      { subtype: 'error_max_turns_recently' } // 不做前缀/包含匹配
    ]) {
      expect(isTurnExhaustionEvidence(near)).toBe(false)
    }
    // 「没证据」与「有证据且是回合耗尽」不能长得一样。
    for (const nothing of [null, undefined, {}, 'max_turns', 42, []]) {
      expect(isTurnExhaustionEvidence(nothing)).toBe(false)
    }
  })

  it('非回合耗尽的形状根本不进流程，也不落审计（否则台账被每天几行的「没抢」淹掉）', async () => {
    const { port, task, salvageCalls, audits } = await makeHarness({ verdict: TRULY_DIRTY })

    const out = await port.maybeSalvageOnTurnExhaustion(task, {
      subtype: 'error_during_execution',
      terminal_reason: 'agent_error'
    })

    expect(out).toMatchObject({ skipped: true, reason: 'not_turn_exhaustion' })
    expect(salvageCalls).toHaveLength(0)
    expect(await audits()).toEqual([])
  })
})

describe('T-149 抢与不抢', () => {
  it('回合耗尽 + 树真脏：恰好一笔抢救提交、一条 scheduler 事件、一行审计，状态不动', async () => {
    const { port, task, salvageCalls, salvages, interventions, audits } = await makeHarness({
      verdict: TRULY_DIRTY,
      runId: 'ws-9'
    })

    const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)

    expect(out).toMatchObject({
      skipped: false,
      outcome: 'committed',
      reason: 'committed',
      commit: 'a1b2c3d',
      dirtyFiles: 3
    })
    // 动作 = 调现有内核（D46 那唯一一条 git 写通道），origin 标成自动而非 manual。
    expect(salvageCalls).toEqual([
      { worktreePath: task.worktreePath, taskId: task.id, origin: AUTO_SALVAGE_TRIGGER }
    ])

    const rows = await salvages()
    expect(rows).toHaveLength(1)
    expect(rows[0].runId).toBe('ws-9') // 事件带回合归属，不看 payload 也能归到 run
    expect(rows[0].payload).toMatchObject({
      taskId: task.id,
      actor: 'scheduler',
      trigger: AUTO_SALVAGE_TRIGGER,
      outcome: 'committed',
      round: 'ws-9',
      fromStatus: 'failed',
      commit: 'a1b2c3d',
      branch: 'fleet-agent/T-149',
      dirtyFiles: 3
    })
    // 提交信息署名口径：未评审、未 push、状态保持 failed（评审侧要能一眼看出这不是 agent 自提交）。
    expect(rows[0].payload.text).toContain('未评审')
    expect(rows[0].payload.text).toContain('任务状态保持 failed')
    expect((await interventions())[0].payload).toMatchObject({ auto: true })

    const ledger = await audits()
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({
      taskId: task.id,
      outcome: 'committed',
      reason: 'committed',
      actor: 'scheduler'
    })
  })

  it('LF→CRLF 假脏（status 报脏而 diff 零字节）：一笔都不许抢', async () => {
    const { port, task, salvageCalls, gitSpawns, salvages, audits } = await makeHarness({
      verdict: { clean: true, eolOnly: true, reason: null }
    })

    const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)

    expect(out).toMatchObject({ skipped: true, reason: 'eol_only' })
    expect(salvageCalls).toHaveLength(0)
    expect(gitSpawns).toHaveLength(0)
    expect(await salvages()).toHaveLength(0)
    expect(await audits()).toEqual([
      expect.objectContaining({ reason: 'eol_only', outcome: 'skipped', actor: 'scheduler' })
    ])
  })

  it('树本来就干净 / 读不到脏清单：都不动手（探针三态里只有真脏才抢）', async () => {
    for (const [verdict, reason] of [
      [{ clean: true, eolOnly: false, reason: null }, 'worktree_clean'],
      [{ clean: false, eolOnly: false, reason: 'probe_unavailable' }, 'probe_unavailable'],
      [null, 'probe_unavailable']
    ]) {
      const { port, task, salvageCalls, salvages } = await makeHarness({ verdict })
      const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)
      expect(out).toMatchObject({ skipped: true, reason })
      expect(salvageCalls).toHaveLength(0)
      expect(await salvages()).toHaveLength(0)
    }
  })

  it('闸门关着：连只读探针都不跑，零 git 命令 + 一行 skipped 审计', async () => {
    const { port, task, salvageCalls, gitSpawns, salvages, audits } = await makeHarness({
      gateOpen: false
    })

    const out = await port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)

    expect(out).toMatchObject({ skipped: true, reason: 'gate_closed' })
    expect(gitSpawns).toHaveLength(0)
    expect(salvageCalls).toHaveLength(0)
    expect(await salvages()).toHaveLength(0)
    expect(await audits()).toEqual([expect.objectContaining({ reason: 'gate_closed' })])
  })
})

describe('T-149 幂等：一个回合只抢一次', () => {
  it('同回合第二次触发：时间线扫描就收手，不重复 spawn 内核', async () => {
    const h = await makeHarness({ verdict: TRULY_DIRTY, runId: 'ws-1' })

    const first = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)
    const second = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)

    expect(first.skipped).toBe(false)
    expect(second).toMatchObject({ skipped: true, reason: 'already_salvaged' })
    expect(h.salvageCalls).toHaveLength(1)
    expect(await h.salvages()).toHaveLength(1)
    // listAudits 是最新优先（对齐 sqlite 读通道），所以按出现顺序数会读错——认集合不认顺序。
    expect((await h.audits()).map((d) => d.reason).sort()).toEqual([
      'already_salvaged',
      'committed'
    ])
  })

  it('续跑另起一轮：新 launched 换锚点，旧回合的抢救不许挡住新一轮', async () => {
    const h = await makeHarness({ verdict: TRULY_DIRTY, runId: 'ws-1' })
    await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)

    await h.store.appendEvent(h.task.id, 'launched', { runId: 'ws-2' }, { runId: 'ws-2' })
    const again = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)

    expect(again.skipped).toBe(false)
    expect(h.salvageCalls).toHaveLength(2)
    expect((await h.salvages())[1].payload.round).toBe('ws-2')
  })

  it('读不到时间线（跨进程重启且无 launched 锚点）：靠 D83 dedupKey 拦，事件仍只有一条', async () => {
    const h = await makeHarness({ verdict: TRULY_DIRTY })
    // 无 launched → 锚点为 null → 时间线扫描有意不拦（宁可由写入键兜底），正是 dedupKey 该生效的形状。
    const first = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)
    const second = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)

    expect(first.skipped).toBe(false)
    expect(second).toMatchObject({ skipped: true, reason: 'already_salvaged' })
    const rows = await h.salvages()
    expect(rows).toHaveLength(1)
    expect(rows[0].payload.round).toBeNull()
  })
})

describe('T-149 失败可见但不炸', () => {
  it('内核抛错：结论是 failed，异常不冒出来，任务状态仍是 failed', async () => {
    const h = await makeHarness({ verdict: TRULY_DIRTY, salvageThrows: 'git commit 退出码 128' })

    const out = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)

    expect(out).toMatchObject({
      skipped: true,
      outcome: 'failed',
      reason: 'salvage_failed',
      code: 'git_failed'
    })
    expect(await h.salvages()).toHaveLength(0)
    expect((await h.audits())[0]).toMatchObject({ reason: 'salvage_failed', code: 'git_failed' })
    expect((await h.store.getTask(h.task.id)).status).toBe('failed')
  })

  it('判据本身抛错（工作树消失、store 写不进去）：一律收成 internal_error，绝不抛回收口路径', async () => {
    const store = createInMemoryFleetStore()
    const task = await store.createTask({ title: '炸掉的树', projectId: 'p1' })
    task.worktreePath = '/tmp/gone'
    const port = createTurnExhaustionAutoSalvage({
      store,
      salvager: { salvage: async () => ({ committed: true }) },
      judgeClean: async () => {
        throw new Error('ENOENT: 工作树不存在')
      },
      directGit: { isEnabled: async () => true, refusal: () => '' }
    })

    await expect(port.maybeSalvageOnTurnExhaustion(task, TURN_EXHAUSTED)).resolves.toMatchObject({
      skipped: true,
      reason: 'internal_error'
    })
  })

  it('没有工作树路径 / 任务形状不对 / 内核没接线：都有明确 reason，且从不抛错', async () => {
    const h = await makeHarness({ verdict: TRULY_DIRTY })
    expect(await h.port.maybeSalvageOnTurnExhaustion({ id: '' }, TURN_EXHAUSTED)).toMatchObject({
      reason: 'bad_task'
    })
    const noPath = { ...h.task, worktreePath: null }
    expect(await h.port.maybeSalvageOnTurnExhaustion(noPath, TURN_EXHAUSTED)).toMatchObject({
      reason: 'no_worktree_path'
    })

    const unwired = createTurnExhaustionAutoSalvage({
      store: h.store,
      judgeClean: async () => TRULY_DIRTY,
      directGit: { isEnabled: async () => true, refusal: () => '' }
    })
    expect(
      await unwired.maybeSalvageOnTurnExhaustion(
        { ...h.task, worktreePath: '/tmp/other' },
        TURN_EXHAUSTED
      )
    ).toMatchObject({ outcome: 'failed', reason: 'salvage_failed', code: 'not_wired' })
  })

  it('内核说「没东西可提交」（两次 status 之间被别的进程清掉）：如实记 nothing_committed，不落事件', async () => {
    const h = await makeHarness({
      verdict: TRULY_DIRTY,
      salvageResult: salvageResult({ committed: false })
    })
    const out = await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)
    expect(out).toMatchObject({ skipped: true, reason: 'nothing_committed' })
    expect(await h.salvages()).toHaveLength(0)
  })

  it('每个落账的 reason 都在闭集里（台账按 reason 数「为什么没抢」，发明新值就数不到）', async () => {
    const h = await makeHarness({ verdict: TRULY_DIRTY })
    await h.port.maybeSalvageOnTurnExhaustion(h.task, TURN_EXHAUSTED)
    for (const detail of await h.audits()) {
      expect(AUTO_SALVAGE_REASONS).toContain(detail.reason)
    }
  })
})
