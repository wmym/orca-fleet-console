import { describe, expect, it } from 'vitest'

import {
  NON_DONE_AGENT_STATES,
  agentRoundIdFromEvents,
  createDoneLatch,
  roundEvidenceFromPersisted,
  roundOpeningLaunched,
  startsNewRound
} from './done-latch.mjs'

/** D16 收口 latch 的纯判定回归（无 store/host 耦合）。 */
describe('done-latch：只接受本回合已观察到非 done 的 done', () => {
  it('本回合未见 working 的 done 不收口，并产出 no_working_seen 审计（同键去重）', () => {
    const latch = createDoneLatch()
    const done = {
      taskId: 'T-1',
      roundId: 'evt:1',
      state: 'done',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      sessionId: 'sess-1'
    }
    const first = latch.observe(done)
    expect(first.decision).toBe('ignore_done')
    expect(first.audit).toEqual({
      reason: 'no_working_seen',
      taskId: 'T-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      sessionId: 'sess-1'
    })
    // 同一键组合重放（初始快照 / 对账再推）不再刷审计
    const second = latch.observe(done)
    expect(second.decision).toBe('ignore_done')
    expect(second.audit).toBeNull()
  })

  it('先 working 后 done（同一回合）→ 正常收口', () => {
    const base = { taskId: 'T-1', roundId: 'evt:1', terminalId: 'term-1', sessionId: 'sess-1' }
    for (const state of NON_DONE_AGENT_STATES) {
      const fresh = createDoneLatch()
      expect(fresh.observe({ ...base, state }).decision).toBe('latch')
      expect(fresh.observe({ ...base, state: 'done' }).decision).toBe('accept_done')
    }
  })

  it('续跑追加新 launched（roundId 变化）后旧 latch 失效：新回合的 done 不收口', () => {
    const latch = createDoneLatch()
    const event = { taskId: 'T-1', terminalId: 'term-1', sessionId: 'sess-1' }
    expect(latch.observe({ ...event, roundId: 'evt:1', state: 'working' }).decision).toBe('latch')
    const afterResume = latch.observe({ ...event, roundId: 'evt:2', state: 'done' })
    expect(afterResume.decision).toBe('ignore_done')
    expect(afterResume.audit?.reason).toBe('no_working_seen')
    // 新回合先见过 working，done 才被接受
    expect(latch.observe({ ...event, roundId: 'evt:2', state: 'working' }).decision).toBe('latch')
    expect(latch.observe({ ...event, roundId: 'evt:2', state: 'done' }).decision).toBe(
      'accept_done'
    )
  })

  it('review / error 等其它状态不置位也不拦截；无 taskId 的 done 不动作', () => {
    const latch = createDoneLatch()
    expect(latch.observe({ taskId: 'T-1', roundId: 'evt:1', state: 'review' }).decision).toBe(
      'ignore'
    )
    expect(latch.observe({ taskId: 'T-1', roundId: 'evt:1', state: 'error' }).decision).toBe(
      'ignore'
    )
    expect(latch.observe({ roundId: 'evt:1', state: 'done' })).toEqual({
      decision: 'ignore',
      audit: null
    })
  })

  it('不同任务的 latch 互不影响', () => {
    const latch = createDoneLatch()
    latch.observe({ taskId: 'T-1', roundId: 'evt:1', state: 'working', terminalId: 'term-1' })
    const other = latch.observe({
      taskId: 'T-2',
      roundId: 'evt:2',
      state: 'done',
      terminalId: 'term-2'
    })
    expect(other.decision).toBe('ignore_done')
    expect(latch.observe({ taskId: 'T-1', roundId: 'evt:1', state: 'done' }).decision).toBe(
      'accept_done'
    )
  })
})

/**
 * D85（审计 §48.30）：done 处理器自己追加的那条 sessionId 补记行曾把 roundId 顶掉，
 * 于是「本回合见过 working」必然作废 → done 永远被丢弃（真机 151 条 / 77 任务）。
 * 时间线形状照抄真机 T-135：一次 qodercli 运行挂两个会话 id（内层 agent 级先回、
 * 进程退出那一刻外层进程级才回），两条都落在同一个 paneKey 上。
 */
describe('D85 回合边界：sessionId 补记不翻回合', () => {
  const OPEN = { id: 10, kind: 'launched', payload: { runId: 'r1', paneKey: 'term-1' } }

  it('同一 paneKey 先后两条 done 携带不同 sessionId：roundId 不变、latch 仍能收口', () => {
    const events = [OPEN]
    const roundId = agentRoundIdFromEvents(events)
    expect(roundId).toBe('evt:10')

    const latch = createDoneLatch()
    const shared = { taskId: 'T-1', paneKey: 'term-1', terminalId: 'term-1' }
    // D17 轮询路径先置位「本回合见过 working」——它用的就是这一刻的 roundId。
    expect(latch.observe({ ...shared, roundId, state: 'working' }).decision).toBe('latch')

    // done #1（内层 agent 级会话）：captureAgentSessionId 先追加一条同 paneKey 的 launched，
    // 再算 roundId 喂 latch —— 补记行没把回合翻掉，所以这条 done 照旧收口。
    events.push({
      id: 11,
      kind: 'launched',
      payload: { runId: 'r1', paneKey: 'term-1', sessionId: '702a39e1' }
    })
    expect(agentRoundIdFromEvents(events)).toBe(roundId)
    const first = latch.observe({
      ...shared,
      roundId: agentRoundIdFromEvents(events),
      state: 'done'
    })
    expect(first.decision).toBe('accept_done')
    expect(first.audit).toBeNull()

    // done #2（外层进程级会话）：再来一条补记，回合边界仍然不动。
    events.push({
      id: 12,
      kind: 'launched',
      payload: { runId: 'r1', paneKey: 'term-1', sessionId: '9a697ada' }
    })
    expect(agentRoundIdFromEvents(events)).toBe(roundId)
    expect(
      latch.observe({ ...shared, roundId: agentRoundIdFromEvents(events), state: 'done' }).decision
    ).toBe('accept_done')
  })

  it('换终端或 resumed:true 才翻开新回合，旧回合的 working 随之失效', () => {
    const events = [
      { id: 10, kind: 'launched', payload: { paneKey: 'term-1', sessionId: 'sess-1' } },
      { id: 11, kind: 'launched', payload: { paneKey: 'term-2', sessionId: 'sess-1' } }
    ]
    expect(agentRoundIdFromEvents(events)).toBe('evt:11')
    const latch = createDoneLatch()
    latch.observe({ taskId: 'T-1', roundId: 'evt:10', state: 'working', paneKey: 'term-1' })
    const stale = latch.observe({
      taskId: 'T-1',
      roundId: 'evt:11',
      state: 'done',
      paneKey: 'term-2'
    })
    expect(stale.decision).toBe('ignore_done')
    expect(stale.audit?.reason).toBe('no_working_seen')
    // 调度器续跑轮（resumed:true，终端可以不变）同样翻开新回合。
    expect(
      agentRoundIdFromEvents([
        events[0],
        {
          id: 12,
          kind: 'launched',
          payload: { paneKey: 'term-1', sessionId: 'sess-1', resumed: true }
        }
      ])
    ).toBe('evt:12')
  })

  it('startsNewRound / roundOpeningLaunched 的边界口径', () => {
    const first = { id: 1, kind: 'launched', payload: { runId: 'r1', paneKey: 'term-1' } }
    expect(startsNewRound(first)).toBe(true) // 时间线里第一条永远是本回合开启者
    // 补记（同终端、只多一个 sessionId）→ 不翻回合
    expect(startsNewRound({ payload: { paneKey: 'term-1', sessionId: 's' } }, first)).toBe(false)
    // 兜底补 paneKey：上一条压根没终端键，这一条才补上 → 同样证明不了「换了终端」
    expect(
      startsNewRound({ payload: { paneKey: 'term-2', sessionId: 's' } }, { payload: {} })
    ).toBe(false)
    expect(startsNewRound({ payload: { sessionId: 's' } }, first)).toBe(false)
    // 换终端 / resumed:true → 翻回合
    expect(startsNewRound({ payload: { paneKey: 'term-2' } }, first)).toBe(true)
    expect(startsNewRound({ payload: { paneKey: 'term-1', resumed: true } }, first)).toBe(true)

    const filled = [
      first,
      { id: 2, kind: 'launched', payload: { runId: 'r1', paneKey: 'term-1', sessionId: 'a' } },
      { id: 3, kind: 'launched', payload: { runId: 'r1', paneKey: 'term-1', sessionId: 'b' } }
    ]
    expect(roundOpeningLaunched(filled).id).toBe(1)
    expect(roundOpeningLaunched([])).toBeNull()
    expect(roundOpeningLaunched(null)).toBeNull()
    // 没有事件 id 的替身 store：退回 payload 组合，同一回合同键稳定。
    expect(
      agentRoundIdFromEvents([
        { kind: 'launched', payload: { runId: 'r9', paneKey: 't9' }, at: 500 }
      ])
    ).toBe('launched:r9|t9||500')
  })
})

/**
 * D85 第二半：worker 重启（dev 模式写插件目录就会冷启，真机 audit worker.started 161）后
 * latch 的 `seen` 位是空的，合法 done 必然被 no_working_seen 丢弃。hydrateRound 只重建
 * 「本轮确实观测到过非 done」这一件事——done 自身与上一轮的证据都不算（D16 一字不松）。
 */
describe('D85 重启 hydration：从持久面重建本轮的「见过非 done」', () => {
  /** 本回合的 done 事件（会话启动瞬间那一条的形状，键组合固定）。 */
  const DONE = {
    taskId: 'T-1',
    state: 'done',
    paneKey: 'term-1',
    terminalId: 'term-1',
    sessionId: 'sess-1'
  }
  const opening = {
    id: 1,
    kind: 'launched',
    payload: { runId: 'run-1', paneKey: 'term-1' },
    at: '2026-12-09T04:00:00.000Z'
  }
  /** 时间线拼装：开启者 launched + 本轮行（id 从 2 起递增）。 */
  const timelineOf = (rows) => [
    opening,
    ...rows.map((row, i) => ({ id: 2 + i, at: `2026-12-09T04:0${i}:00.000Z`, ...row }))
  ]

  it('正向：running + launched + 本轮非 done 证据 → 新实例 hydrate 后直接喂 done 即 accept_done', () => {
    const events = timelineOf([
      { kind: 'headless_output', payload: { text: '先看一眼派发链路' } },
      { kind: 'tool_call', payload: { tool: 'Read' } }
    ])
    const roundId = agentRoundIdFromEvents(events)
    expect(roundId).toBe('evt:1')

    // 不 hydration 的新实例（= 重启后的现状）必然把这单丢掉，先钉住这条前提。
    const cold = createDoneLatch()
    expect(cold.observe({ ...DONE, roundId }).decision).toBe('ignore_done')

    const restarted = createDoneLatch()
    expect(
      restarted.hydrateRound({ taskId: 'T-1', roundId, task: { status: 'running' }, events })
    ).toEqual({ seeded: true, roundId: 'evt:1', reason: null })
    const verdict = restarted.observe({ ...DONE, roundId })
    expect(verdict.decision).toBe('accept_done')
    expect(verdict.audit?.reason).not.toBe('no_working_seen')
    expect(roundEvidenceFromPersisted({ task: { status: 'running' }, events })).toMatchObject({
      sawNonDone: true,
      evidenceKind: 'headless_output'
    })
  })

  it('反向（守 D16）：本轮只有 done / 证据全在上一轮 → 仍 ignore_done + no_working_seen', () => {
    const roundIdOf = (events) => agentRoundIdFromEvents(events)
    // (a) 本轮时间线里除了 done 自身的 result 与派发期的 transition，没有任何 agent 产出。
    const onlyDone = timelineOf([
      { kind: 'transition', payload: { from: 'queued', to: 'running', actor: 'scheduler' } },
      { kind: 'headless_result', payload: { isError: false, turns: 0 } }
    ])
    const latch = createDoneLatch()
    expect(
      latch.hydrateRound({
        taskId: 'T-1',
        roundId: roundIdOf(onlyDone),
        task: { status: 'running' },
        events: onlyDone
      })
    ).toEqual({ seeded: false, roundId: 'evt:1', reason: 'no_evidence' })
    const verdict = latch.observe({ ...DONE, roundId: roundIdOf(onlyDone) })
    expect(verdict.decision).toBe('ignore_done')
    expect(verdict.audit).toMatchObject({ reason: 'no_working_seen', taskId: 'T-1' })

    // (b) 上一轮干过活（headless_output 开在旧 launched 之前），本轮刚换新终端就收到初始 done：
    //     旧证据绝不外溢——扫描起点卡在本回合开启者之后。
    const resumed = [
      opening,
      { id: 2, kind: 'headless_output', payload: { text: '上一轮的产出' } },
      { id: 3, kind: 'launched', payload: { paneKey: 'term-1', resumed: true } }
    ]
    expect(
      roundEvidenceFromPersisted({ task: { status: 'running' }, events: resumed })
    ).toMatchObject({ roundId: 'evt:3', sawNonDone: false, reason: 'no_evidence' })
    // 回合已翻（终端换了 / resumed）→ 旧回合的 latch 也随之失效。
    const afterResume = createDoneLatch()
    afterResume.hydrateRound({
      taskId: 'T-1',
      roundId: 'evt:1',
      task: { status: 'running' },
      events: [opening, { id: 2, kind: 'tool_call', payload: { tool: 'Read' } }]
    })
    expect(afterResume.observe({ ...DONE, roundId: 'evt:3' }).decision).toBe('ignore_done')

    // (c) 任务已不在 running（上一轮早已收口）：即便本轮有产出也不重建。
    expect(
      roundEvidenceFromPersisted({
        task: { status: 'wait_review' },
        events: timelineOf([{ kind: 'tool_call', payload: { tool: 'Bash' } }])
      })
    ).toMatchObject({ sawNonDone: false, reason: 'task_not_running' })
    // (d) 没有 launched（回合身份无从谈起）→ 无从重建。
    expect(
      roundEvidenceFromPersisted({
        task: { status: 'running' },
        events: [{ id: 9, kind: 'tool_call', payload: { tool: 'Bash' } }]
      })
    ).toMatchObject({ roundId: null, sawNonDone: false, reason: 'no_round' })
    // (e) 传入的 roundId 与时间线推出的不是同一回合（两次读取之间翻了回合）→ 宁可不动。
    expect(
      roundEvidenceFromPersisted({
        task: { status: 'running' },
        events: timelineOf([{ kind: 'headless_output', payload: { text: 'x' } }]),
        roundId: 'evt:99'
      })
    ).toMatchObject({ sawNonDone: false, reason: 'round_mismatch' })
  })
})
