/**
 * D83 验收核心：同一批终端输出被连读多轮，落库必须**零重复行**。
 *
 * 真机形状：terminal.read 没有游标，每轮都把尾部 HEADLESS_READ_MAX_LINES 行原样吐回来；
 * 收口前 main 还要针对单个任务补读一次（D24），worker 重启更是把内存去重表整体清零。
 * 修复前生产库 659/8778 = 7.51% 的 events 行是这么造出来的，turns_total 也跟着按事件重复累加
 * （T-95 一条 run 自报 13 turn，库里记成 13+5=18）。
 *
 * 全用真件：真 sqlite store（临时库文件）+ 真 createOrcaRunner + 真 createFleetScheduler，
 * 替身只给宿主终端。喂 900 行（> 读窗 800）让「键被逐出」这条边界必然命中：修复前窗口 512 <
 * 读窗 800，第二轮必然漏 288 条；现在窗口 8192 挡住第二轮，第三轮（换 runner = 内存清零）
 * 只剩库里的 dedup_key 唯一索引挡得住——两轮都要断言。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFleetStore } from '../store/fleet-store.mjs'
import { createFleetScheduler } from '../scheduler/fleet-scheduler.mjs'
import {
  createOrcaRunner,
  HEADLESS_DEDUPE_WINDOW,
  HEADLESS_READ_MAX_LINES,
  judgeHeadlessResultTail
} from './orca-runner.mjs'

const dirs = []
const stores = []

afterEach(async () => {
  await Promise.all(
    stores.splice(0).map(async (s) => {
      try {
        await s.close()
      } catch {
        /* 已关闭 */
      }
    })
  )
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

/** n 条互不相同的 assistant 文本行（内容不同 → 内容键不同，才谈得上「重复」）。 */
function assistantLines(n) {
  return Array.from({ length: n }, (_, i) =>
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: `进展 ${i}` }] }
    })
  )
}

/** result 行：收口信号 + 本轮自报用量（40 turn）+ 会话 id（F-206 补记的源头）。 */
function resultLine(sessionId = 'sess-d83') {
  return JSON.stringify({
    type: 'result',
    is_error: false,
    num_turns: 40,
    session_id: sessionId,
    usage: { input_tokens: 1000, output_tokens: 500 }
  })
}

/**
 * 宿主替身：terminal.read **没有游标**（照抄真宿主），每次回到 buffer 尾部 maxLines 行。
 * buffer 是活引用，测试往里 push 即模拟 CLI 继续输出。
 * @param {string[]} buffer
 */
function fakeTerminalHost(buffer) {
  return {
    has: () => true,
    workspace: { create: vi.fn(), list: vi.fn(async () => ({ workspaces: [] })) },
    agent: {
      resume: vi.fn(),
      list: vi.fn(async () => ({ agents: [] })),
      listSessions: vi.fn(async () => ({ sessions: [], truncated: false }))
    },
    terminal: {
      create: vi.fn(),
      close: vi.fn(async () => ({ closed: true })),
      sendText: vi.fn(async () => ({ accepted: true })),
      read: vi.fn(async ({ maxLines }) => {
        const limit = Number.isFinite(maxLines) && maxLines > 0 ? maxLines : buffer.length
        return { lines: buffer.slice(Math.max(0, buffer.length - limit)), truncated: false }
      })
    },
    notifications: { show: vi.fn() }
  }
}

/** 建一个已派发、正在跑的无头任务（真库：queued → claim → running，并落 launched 锚点）。 */
async function bootRunningHeadlessTask(buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-d83-'))
  dirs.push(dir)
  const store = await createFleetStore(join(dir, 'fleet.db'))
  stores.push(store)
  await store.open()
  const task = await store.createTask({
    title: 'D83 回流幂等',
    prompt: 'p',
    projectId: 'P1',
    agentKind: 'qoder-cli'
  })
  await store.transitionTask(task.id, 'queued', { actor: 'test' })
  const claimed = await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })
  expect(claimed?.id).toBe(task.id)
  const [run] = await store.listRuns(task.id)
  await store.appendEvent(
    task.id,
    'launched',
    { runId: 'ws:d83', paneKey: 'TERM-1', sessionId: null },
    { runId: run.runId, source: 'scheduler' }
  )
  return { store, taskId: task.id, runId: run.runId, host: fakeTerminalHost(buffer) }
}

/** 同一 store 上挂一套新的 runner + scheduler；内存去重态从零开始 = worker 重启。 */
function attach(store, host) {
  const runner = createOrcaRunner(host, { store })
  return { runner, scheduler: createFleetScheduler({ store, runner }) }
}

/** @param {any} store @param {string} taskId @param {string} kind */
async function rowsOfKind(store, taskId, kind) {
  const events = await store.listEvents(taskId)
  return events.filter((e) => e.kind === kind)
}

describe('D83 去重窗口与读窗的不变式', () => {
  it('HEADLESS_DEDUPE_WINDOW >= HEADLESS_READ_MAX_LINES（否则一轮读取自身就逐出老键）', () => {
    expect(HEADLESS_DEDUPE_WINDOW).toBeGreaterThanOrEqual(HEADLESS_READ_MAX_LINES)
  })
})

describe('D83 同一批终端输出连读多轮：落库零重复', () => {
  it('同轮三次读取（含内存清零那次）：重复行 0、真事件一条不少、用量只记一次', async () => {
    const buffer = assistantLines(900)
    const { store, taskId, runId, host } = await bootRunningHeadlessTask(buffer)
    const session = attach(store, host)

    // 读 #1：tick 走 pollEvents。读窗只回最后 800 行（最旧 100 行本来就看不到，不算漏）。
    expect((await session.scheduler.tick()).ingested).toBe(800)
    expect(await rowsOfKind(store, taskId, 'headless_output')).toHaveLength(800)

    // 读 #2：同一个 runner 再 tick 一次。窗口 8192 >= 读窗 800 → 内存这层就该挡住
    //（修复前窗口 512 < 800，这一轮必然再落 288 条重复行）。
    expect((await session.scheduler.tick()).ingested).toBe(0)

    // 读 #3：换一个全新 runner（seen 归零 = worker 重启），只剩库里的 dedup_key 挡。
    expect(await attach(store, host).scheduler.ingestTaskEvents(taskId)).toBe(false)
    expect(await rowsOfKind(store, taskId, 'headless_output')).toHaveLength(800)
    expect(await store.countEventDuplicates()).toMatchObject({ groups: 0, rows: 0, maxCopies: 0 })

    // 收口前补读（D24）：result 行进来，用量按本轮高水位只入账一次。
    buffer.push(resultLine())
    expect(await attach(store, host).scheduler.ingestTaskEvents(taskId)).toBe(true)
    expect(await store.getUsage(taskId)).toEqual({ turns: 40, tokens: 1500 })
    expect(await attach(store, host).scheduler.ingestTaskEvents(taskId)).toBe(false)
    expect(await store.getUsage(taskId)).toEqual({ turns: 40, tokens: 1500 })
    expect(await rowsOfKind(store, taskId, 'headless_result')).toHaveLength(1)

    // 一条运行一条 launched：null → 真 id 是**就地补记**，不是再插一条（判据③）。
    const launched = await rowsOfKind(store, taskId, 'launched')
    expect(launched).toHaveLength(1)
    expect(launched[0].payload.sessionId).toBe('sess-d83')
    expect(launched[0].runId).toBe(runId)

    // 收口照旧：判重只吞「行」与「账」，不吞状态机——result 虽已判重，tick 仍把它收口。
    expect((await store.getTask(taskId)).status).toBe('running')
    await attach(store, host).scheduler.tick()
    expect((await store.getTask(taskId)).status).toBe('wait_review')
    const dup = await store.countEventDuplicates()
    expect(dup).toMatchObject({ groups: 0, rows: 0, maxCopies: 0 })
    expect(dup.total).toBe((await store.listEvents(taskId)).length)
    expect(await rowsOfKind(store, taskId, 'headless_output')).toHaveLength(800)
  })

  it('跨轮续跑的同内容事件是两条真事件（run 前缀不被幂等键误吞），轮内重复仍为 0', async () => {
    const buffer = assistantLines(4)
    const { store, taskId, host } = await bootRunningHeadlessTask(buffer)
    await attach(store, host).scheduler.tick()
    const firstRound = await rowsOfKind(store, taskId, 'headless_output')
    expect(firstRound).toHaveLength(4)

    // 第二轮派发（续跑）：新 run、新终端，输出逐字相同 → run 前缀不同 → 是两条真事件。
    await store.transitionTask(taskId, 'wait_review', { actor: 'test' })
    await store.transitionTask(taskId, 'queued', { actor: 'test' })
    await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })
    const runs = await store.listRuns(taskId)
    const run2 = runs[runs.length - 1]
    await store.appendEvent(
      taskId,
      'launched',
      { runId: 'ws:d83', paneKey: 'TERM-2', sessionId: 'sess-d83' },
      { runId: run2.runId, source: 'scheduler' }
    )
    await attach(store, host).scheduler.tick()

    const outputs = await rowsOfKind(store, taskId, 'headless_output')
    expect(outputs).toHaveLength(8)
    expect(new Set(outputs.map((e) => e.runId))).toEqual(new Set([runs[0].runId, run2.runId]))

    // 第二轮自己再被读一次：只挡轮内，不挡跨轮——行数不再涨。
    const before = (await store.listEvents(taskId)).length
    expect(await attach(store, host).scheduler.ingestTaskEvents(taskId)).toBe(false)
    expect((await store.listEvents(taskId)).length).toBe(before)
    // 读数是按内容分组的事实陈述：跨轮那 4 条同内容事件照样如实计成重复候选（口径见
    // fleet-store.mjs#countEventDuplicates），本单不为此改口径，也不删任何存量行。
    expect((await store.countEventDuplicates()).rows).toBe(4)
  })
})

/**
 * F-725 §2.1 的「入账通道被走两遍」风险（PRD §5 明确要求真跑一次，不许只审代码）：
 * 收口探针经 `ingestHeadlessResult` 补记的那一条 result，随后又被 tick 那套解析器读到——
 * 必须撞 dedup_key 被吞，行数、用量、launched 锚点都停在 1/40/一条，且补记本身不迁移状态。
 */
describe('F-725 探针补记与 tick 回流共用同一条幂等键', () => {
  it('补记后再被 ingest 同一行：result 仍一条、用量只记一次、收口照旧只走 tick', async () => {
    const buffer = assistantLines(3)
    const { store, taskId, runId, host } = await bootRunningHeadlessTask(buffer)
    await attach(store, host).scheduler.tick()
    expect(await rowsOfKind(store, taskId, 'headless_output')).toHaveLength(3)

    buffer.push(resultLine())
    // 探针口径（只看尾部）先读到 result；tick 那套解析器这一轮还没扫到它。
    const verdict = judgeHeadlessResultTail(buffer)
    expect(verdict.state).toBe('complete')
    const session = attach(store, host)
    expect(await session.scheduler.ingestHeadlessResult(taskId, verdict.result)).toBe(true)

    const results = await rowsOfKind(store, taskId, 'headless_result')
    expect(results).toHaveLength(1)
    expect(results[0].runId).toBe(runId)
    expect(results[0].payload).toMatchObject({ turns: 40, tokens: 1500, isError: false })
    expect(await store.getUsage(taskId)).toEqual({ turns: 40, tokens: 1500 })
    // settle:false：补记只补数据，收口仍由状态机定（这里是 running，不是 wait_review）。
    expect((await store.getTask(taskId)).status).toBe('running')

    // 同一行再走一遍 tick 的解析器（换 runner = 内存去重归零，只剩库里的唯一索引挡）。
    expect(await attach(store, host).scheduler.ingestTaskEvents(taskId)).toBe(false)
    expect(await rowsOfKind(store, taskId, 'headless_result')).toHaveLength(1)
    expect(await store.getUsage(taskId)).toEqual({ turns: 40, tokens: 1500 })
    // 形状不合（不是 kind:'result'）一律不动账，也不许抛到收口外面。
    expect(await attach(store, host).scheduler.ingestHeadlessResult(taskId, null)).toBe(false)
    expect(await attach(store, host).scheduler.ingestHeadlessResult(taskId, { kind: 'text' })).toBe(
      false
    )
    expect(await rowsOfKind(store, taskId, 'headless_result')).toHaveLength(1)
    expect(await store.countEventDuplicates()).toMatchObject({ groups: 0, rows: 0 })
    const launched = await rowsOfKind(store, taskId, 'launched')
    expect(launched).toHaveLength(1)
    expect(launched[0].payload.sessionId).toBe('sess-d83')

    // 收口路径不变：tick 把这条已入账的 result 照常迁到 wait_review，只多一条 transition。
    const transitionsBefore = (await rowsOfKind(store, taskId, 'transition')).length
    await attach(store, host).scheduler.tick()
    expect((await store.getTask(taskId)).status).toBe('wait_review')
    expect((await rowsOfKind(store, taskId, 'transition')).length).toBe(transitionsBefore + 1)
  })
})
