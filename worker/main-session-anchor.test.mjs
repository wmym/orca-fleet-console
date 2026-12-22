/**
 * F-727 §2.2 守卫：一条 launched = 一次运行。
 *
 * 钉的是 captureAgentSessionId（agent.status.changed 那条补记写侧）改成就地更新之后的形状。
 * 退化代价是账本面的：真机 fleet.db 有 207 条重复 launched（占 launched 的 55%），于是
 * 「一条 launched = 一次运行」在 listEvents 契约里不成立，任何按 launched 数回合的代码
 * （fleet.why 决策链、成本看板）直接读到假回合。这里逐条钉住：
 * - fill → 就地更新那一条（同 id、同 run 列），库里不再长出第二行；
 * - 三级判定的两条兜底（store 没实现 / 改不到行 / id 非整数）→ 退回追加，形状与改动前逐字相同；
 * - lost / displaced → 既不追加也不就地改，displaced 审计仍只此一家；
 * - 补记后立刻走一次真实的续跑认领（planResumeDispatch 读到的就是被更新的那条）；
 * - 补记前后 roundId 稳定（agentRoundIdFromEvents 与 headlessRoundFromTimeline 同指一条 launched）。
 *
 * 文件放在 worker/ 根而不是 worker/observer/：entry-module-graph.test.mjs 的 D12 静态扫描覆盖
 * worker/observer 下所有 .mjs，本文件的 planResumeDispatch 断言要静态 import fleet-scheduler.mjs。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  captureAgentSessionId,
  createInMemoryFleetStore,
  headlessRoundFromTimeline
} from './main.mjs'
import { SESSION_DISPLACED_AUDIT_KIND } from './host/orca-runner.mjs'
import { agentRoundIdFromEvents, roundOpeningLaunched } from './observer/done-latch.mjs'
import { planResumeDispatch } from './scheduler/fleet-scheduler.mjs'

/**
 * 种一个 running 任务 + 首轮派发那条 launched（sessionId 还没有）。
 * @param {ReturnType<typeof createInMemoryFleetStore>} store
 * @param {{ sessionId?: string|null, paneKey?: string|null, runId?: string, resumed?: boolean }} [anchor]
 */
async function seedRunningWithLaunched(store, anchor = {}) {
  const { sessionId = null, paneKey = 'term-1', runId = 'w1', resumed = false } = anchor
  await store.createTask({ title: 'T', prompt: 'p', projectId: 'alpha' })
  await store.transitionTask('T-1', 'queued', { actor: 'test' })
  await store.transitionTask('T-1', 'running', { actor: 'test' })
  return store.appendEvent(
    'T-1',
    'launched',
    {
      runId,
      branch: 'agent/T-1',
      ...(paneKey === null ? {} : { paneKey }),
      ...(sessionId === null ? {} : { sessionId }),
      ...(resumed ? { resumed: true } : {})
    },
    { runId }
  )
}

/** @param {ReturnType<typeof createInMemoryFleetStore>} store */
const launchedRows = async (store) =>
  (await store.listEvents('T-1')).filter((event) => event.kind === 'launched')

/** @param {ReturnType<typeof createInMemoryFleetStore>} store @param {string} kind */
const auditsOf = async (store, kind) =>
  (await store.listAudits()).filter((row) => row.kind === kind)

describe('F-727 §2.2：fill 补记就地更新那一条 launched', () => {
  it('补记后同 (task, run, paneKey) 的 launched 恰好一条，且它就是被更新的那一行', async () => {
    const store = createInMemoryFleetStore()
    const anchor = await seedRunningWithLaunched(store)
    expect(anchor.payload.sessionId).toBeUndefined()

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-A'
    })

    const rows = await launchedRows(store)
    expect(rows).toHaveLength(1)
    // 一条运行一条 launched：id 与 run 列都是原来那条（就地改写 payload，不插新行）。
    expect(rows[0].id).toBe(anchor.id)
    expect(rows[0].runId).toBe('w1')
    expect(rows[0].payload).toEqual({
      runId: 'w1',
      paneKey: 'term-1',
      branch: 'agent/T-1',
      sessionId: 'sess-A'
    })
    // 「null 行 + 填充行」两种形状并存的旧账不再长出来。
    expect(rows.filter((row) => row.payload.sessionId == null)).toHaveLength(0)
    expect((await store.countEventDuplicates()).rows).toBe(0)
  })

  it('锚点缺 paneKey 时事件里的 paneKey 兜底一起进就地更新的 payload（续跑反查读它）', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningWithLaunched(store, { paneKey: null })

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-9',
      state: 'working',
      sessionId: 'sess-A'
    })

    const rows = await launchedRows(store)
    expect(rows).toHaveLength(1)
    expect(rows[0].payload).toMatchObject({ paneKey: 'term-9', sessionId: 'sess-A' })
  })

  it('已带同一 sessionId → 直接跳过：既不追加也不重写', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningWithLaunched(store, { sessionId: 'sess-A' })
    const setEventPayload = vi.fn(store.setEventPayload.bind(store))
    const appendEvent = vi.fn(store.appendEvent.bind(store))
    store.setEventPayload = setEventPayload
    store.appendEvent = appendEvent

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'blocked',
      sessionId: 'sess-A'
    })

    expect(setEventPayload).not.toHaveBeenCalled()
    expect(appendEvent).not.toHaveBeenCalled()
    expect(await launchedRows(store)).toHaveLength(1)
  })

  it('事件不带 sessionId → 时间线一字不动', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningWithLaunched(store)
    const before = JSON.stringify(await store.listEvents('T-1'))

    await captureAgentSessionId(store, 'T-1', { paneKey: 'term-1', state: 'working' })

    expect(JSON.stringify(await store.listEvents('T-1'))).toBe(before)
  })
})

describe('F-727 §2.2：三级判定的兜底档仍退回追加', () => {
  /** store 替身：只给 captureAgentSessionId 用到的三个通道，并记下每次写入。 */
  function stubStore({ id, payload = { paneKey: 'term-1', runId: 'w1' }, runId = 'w1' }) {
    const updated = /** @type {Array<{ eventId: unknown, payload: object }>} */ ([])
    const appended = /** @type {Array<{ payload: object, opts: object }>} */ ([])
    return {
      updated,
      appended,
      setEventPayload: vi.fn(async (taskId, eventId, next) => {
        updated.push({ eventId, payload: next })
        return { id: eventId, taskId }
      }),
      appendEvent: vi.fn(async (taskId, kind, payload, opts) => {
        appended.push({ payload, opts })
        return { id: 99, taskId, kind }
      }),
      listEvents: vi.fn(async () => [
        { id, kind: 'launched', taskId: 'T-1', runId, payload, at: '2026-12-13T05:46:46.971Z' }
      ])
    }
  }

  it('store 没实现 setEventPayload（内存替身 / 老库）→ 追加第二条，行为与改动前逐字相同', async () => {
    const store = createInMemoryFleetStore()
    delete store.setEventPayload
    await seedRunningWithLaunched(store)

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-A'
    })

    const rows = await launchedRows(store)
    expect(rows).toHaveLength(2)
    expect(rows[0].payload.sessionId).toBeUndefined()
    expect(rows[1].payload).toMatchObject({ paneKey: 'term-1', runId: 'w1', sessionId: 'sess-A' })
    expect(rows.map((row) => row.runId)).toEqual(['w1', 'w1']) // F-601：追加沿用原 run
  })

  it('setEventPayload 返回假值（改不到行）→ 退回追加', async () => {
    const store = stubStore({ id: 7 })
    store.setEventPayload = vi.fn(async () => null)

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-A'
    })

    expect(store.appended).toHaveLength(1)
    expect(store.appended[0].payload.sessionId).toBe('sess-A')
    expect(store.appended[0].opts).toEqual({ runId: 'w1' })
  })

  it('事件 id 不是整数（老库形状）→ 不试就地更新，直接追加', async () => {
    const store = stubStore({ id: 'legacy-row-id' })

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-A'
    })

    expect(store.setEventPayload).not.toHaveBeenCalled()
    expect(store.appended).toHaveLength(1)
  })
})

describe('F-727 §2.2：lost / displaced 仍不动锚点', () => {
  it('lost（续跑轮没接上原会话）→ 既不追加也不就地改，也不写 session.displaced', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningWithLaunched(store, { sessionId: 'sess-A', resumed: true })
    const setEventPayload = vi.fn(store.setEventPayload.bind(store))
    store.setEventPayload = setEventPayload

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-B'
    })

    const rows = await launchedRows(store)
    expect(rows).toHaveLength(1)
    expect(rows[0].payload.sessionId).toBe('sess-A')
    expect(setEventPayload).not.toHaveBeenCalled()
    expect(await auditsOf(store, SESSION_DISPLACED_AUDIT_KIND)).toHaveLength(0)
  })

  it('displaced（首轮锚点被同一次运行的进程级 id 顶掉）→ 锚点不动，只落恰好一条 session.displaced', async () => {
    const store = createInMemoryFleetStore()
    await seedRunningWithLaunched(store, { sessionId: 'sess-A' })
    const setEventPayload = vi.fn(store.setEventPayload.bind(store))
    store.setEventPayload = setEventPayload

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      terminalId: 'term-1',
      state: 'done',
      sessionId: 'sess-B'
    })

    const rows = await launchedRows(store)
    expect(rows).toHaveLength(1)
    expect(rows[0].payload).toMatchObject({ sessionId: 'sess-A', paneKey: 'term-1' })
    expect(setEventPayload).not.toHaveBeenCalled()
    // 审计只此一家：这一路只发一条，判据仍走 runner 的同一个 judgeObservedSession。
    const displaced = await auditsOf(store, SESSION_DISPLACED_AUDIT_KIND)
    expect(displaced).toHaveLength(1)
    expect(displaced[0].detail).toMatchObject({
      taskId: 'T-1',
      anchorSessionId: 'sess-A',
      observedSessionId: 'sess-B',
      paneKey: 'term-1',
      via: 'agent.status.changed'
    })
  })
})

describe('F-727 §2.2：补记之后立刻走一次真实的续跑认领', () => {
  it('planResumeDispatch 读到的会话锚点就是被就地更新的那一条 launched', async () => {
    const store = createInMemoryFleetStore()
    const anchor = await seedRunningWithLaunched(store)

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-A'
    })
    // 人工续跑入队（answered）——planResumeDispatch 的会话锚点是这条路的硬条件。
    await store.appendEvent(
      'T-1',
      'transition',
      { to: 'queued', reason: 'answered', detail: { text: '接着把 §13 收了' } },
      { runId: 'w1' }
    )

    const events = await store.listEvents('T-1')
    const plan = planResumeDispatch(events)
    expect(plan).toMatchObject({ sessionId: 'sess-A', workspaceId: 'w1', paneKey: 'term-1' })
    expect(plan.text).toBe('接着把 §13 收了')

    // 认领读的那条 launched 与被就地更新的是同一行，且库里没有第二条锚点。
    const rows = events.filter((event) => event.kind === 'launched')
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(anchor.id)
    expect(rows[0].payload.sessionId).toBe(plan.sessionId)
  })
})

describe('F-727 §2.2：补记前后回合口径稳定', () => {
  it('agentRoundIdFromEvents 与 headlessRoundFromTimeline 的 roundId 跨补记不变，且同指一条 launched', async () => {
    const store = createInMemoryFleetStore()
    const anchor = await seedRunningWithLaunched(store, { runId: 'run-a' })
    const before = await store.listEvents('T-1')
    const beforeLatch = agentRoundIdFromEvents(before)
    const beforeProbe = headlessRoundFromTimeline(before)

    await captureAgentSessionId(store, 'T-1', {
      paneKey: 'term-1',
      state: 'working',
      sessionId: 'sess-A'
    })

    const after = await store.listEvents('T-1')
    expect(after.filter((event) => event.kind === 'launched')).toHaveLength(1)
    expect(agentRoundIdFromEvents(after)).toBe(beforeLatch)
    expect(headlessRoundFromTimeline(after)).toEqual(beforeProbe)
    // 两家都落在本回合开启者那条 launched 上（追加旧形状时探针靠 runId 沿用才没塌）。
    expect(roundOpeningLaunched(after)?.id).toBe(anchor.id)
    expect(beforeProbe.roundId).toBe('run-a')
    expect(beforeProbe.paneKey).toBe('term-1')
  })
})
