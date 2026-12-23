import { describe, expect, it, vi } from 'vitest'

import {
  CHANGE_SUMMARY_COMMIT_MAX,
  CHANGE_SUMMARY_EVENT_KIND,
  CHANGE_SUMMARY_FAILURE_TTL_MS,
  CHANGE_SUMMARY_MAX_REVISIONS,
  CHANGE_SUMMARY_POLL_LIMIT,
  CHANGE_SUMMARY_REFRESH_TTL_MS,
  CHANGE_SUMMARY_STATUSES,
  CHANGE_SUMMARY_SUBJECT_MAX_CHARS,
  CHANGE_SUMMARY_TERMINAL_RETRY_TTL_MS,
  buildChangeSummary,
  changeSummaryLooksSettled,
  createChangeSummaryArchiver,
  createCommitSubjects
} from './change-summary.mjs'
import { parsePorcelainStatus } from './git-diff.mjs'

const allow = { isEnabled: async () => true }
const deny = { isEnabled: async () => false }
/** 真机 D36 那一段的基准时刻（2026-12-09T03:38:34Z 写概要）。 */
const T0 = Date.parse('2026-12-09T03:38:34.000Z')
const iso = (ms) => new Date(ms).toISOString()
/** launched.payload.runId 是 orca 工作区（identity 空间），与 run_id 列（派发轮次）不同源。 */
const IDENTITY_WS = 'identity:wt2:local:7f2b921f-0000-4000-8000-000000000000'
/**
 * 既有用例只关心提交侧，脏改动一律按「读不到」注入：真实探针默认会 spawn git（单测里 cwd 是
 * 假路径，结果是 null，但没必要为每条用例真起一次进程）。D39 的用例自己显式传 collectDirty。
 */
const noDirty = { collectDirty: async () => null }

/** 归档器工厂（默认注入 collectDirty，见 noDirty 注释）；用例传自己的 collectDirty 即覆盖。 */
function summaryArchiver(input) {
  return createChangeSummaryArchiver({ ...noDirty, ...input })
}

function fakeGit(stdout = 'feat: 甲\nfix: 乙\n', error = null) {
  const calls = []
  const execFile = vi.fn(async (file, args, options) => {
    calls.push({ file, args, options })
    if (error) throw error
    return { stdout }
  })
  return { execFile, calls }
}

function makeStore(rows, events = []) {
  return {
    listTasks: vi.fn(async () => rows),
    listEvents: vi.fn(async () => events),
    appendEvent: vi.fn(async () => true)
  }
}

describe('createCommitSubjects（F-401 提交标题读取）', () => {
  it('正常路径：git log 两点区间 + --no-merges，cwd 用 worktree 绝对路径，输出按行拆并去空行', async () => {
    const { execFile, calls } = fakeGit('feat: 甲\n\nfix: 乙  \n')
    const got = await createCommitSubjects({ execFile, directGit: allow })({
      worktreePath: 'C:/repo/wt-1',
      base: 'abc1234'
    })
    expect(got).toEqual(['feat: 甲', 'fix: 乙'])
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('git')
    expect(calls[0].args).toEqual(['log', '--pretty=%s', '--no-merges', 'abc1234..HEAD'])
    expect(calls[0].options.cwd).toBe('C:/repo/wt-1')
    expect(calls[0].options.windowsHide).toBe(true)
  })

  it('闸门关闭 → null 且一次 git 都不 spawn（关的是通道，不是这一行的数据）', async () => {
    const { execFile, calls } = fakeGit('feat: 甲\n')
    const got = await createCommitSubjects({ execFile, directGit: deny })({
      worktreePath: 'C:/repo/wt-1',
      base: 'abc1234'
    })
    expect(got).toBeNull()
    expect(calls).toEqual([])
  })

  it('参数不干净一律 null：缺 worktreePath、缺 base、base 带空白或以 - 开头', async () => {
    const { execFile, calls } = fakeGit('feat: 甲\n')
    const read = createCommitSubjects({ execFile, directGit: allow })
    expect(await read({ worktreePath: '  ', base: 'abc1234' })).toBeNull()
    expect(await read({ worktreePath: 'C:/repo/wt-1', base: '' })).toBeNull()
    expect(await read({ worktreePath: 'C:/repo/wt-1', base: 'HEAD main' })).toBeNull()
    expect(await read({ worktreePath: 'C:/repo/wt-1', base: '--output=/tmp/pwn' })).toBeNull()
    expect(await read({})).toBeNull()
    expect(calls).toEqual([])
  })

  it('git 失败（非零退出/超时）吞成 null，不向上抛', async () => {
    const { execFile } = fakeGit('', new Error('fatal: not a valid object name'))
    expect(
      await createCommitSubjects({ execFile, directGit: allow })({
        worktreePath: 'C:/repo/wt-1',
        base: 'nope-nope'
      })
    ).toBeNull()
  })

  it('构造期校验：execFile 非函数、directGit 缺 isEnabled 直接 TypeError', () => {
    expect(() => createCommitSubjects({ execFile: 'nope' })).toThrow(TypeError)
    expect(() => createCommitSubjects({ execFile: fakeGit().execFile, directGit: {} })).toThrow(
      TypeError
    )
  })
})

describe('buildChangeSummary（概要正文）', () => {
  it('无提交时只有一行头，且明说「无改动统计」', () => {
    expect(buildChangeSummary({ commits: [] })).toBe('变更概要：0 个提交 · 无改动统计')
    expect(buildChangeSummary({ commits: [], diffStat: '2 files changed', base: 'abc1234' })).toBe(
      '变更概要：0 个提交 · 2 files changed（相对 abc1234）'
    )
  })

  it('提交逐条列出；单条超 200 字符截断加省略号', () => {
    const long = 'x'.repeat(CHANGE_SUMMARY_SUBJECT_MAX_CHARS + 40)
    const text = buildChangeSummary({ commits: ['feat: 甲', long] })
    const lines = text.split('\n')
    expect(lines[0]).toBe('变更概要：2 个提交 · 无改动统计')
    expect(lines[1]).toBe('- feat: 甲')
    expect(lines[2].length).toBe(CHANGE_SUMMARY_SUBJECT_MAX_CHARS + 3)
    expect(lines[2].endsWith('…')).toBe(true)
  })

  it('超过 50 条折叠：列满 50 行后补一行未列出计数', () => {
    const commits = Array.from({ length: CHANGE_SUMMARY_COMMIT_MAX + 7 }, (_, i) => `c${i}`)
    const lines = buildChangeSummary({ commits }).split('\n')
    expect(lines).toHaveLength(CHANGE_SUMMARY_COMMIT_MAX + 2)
    expect(lines[lines.length - 1]).toBe('…（另有 7 个提交未列出）')
  })

  it('commits 传非数组也按空处理（归档器不靠上游保证类型）', () => {
    expect(buildChangeSummary({ commits: null })).toBe('变更概要：0 个提交 · 无改动统计')
  })

  // D39：脏改动必须在**头行**就可见——投影层只保留前 512 字符（observer 的 EVENT_VIEW_TEXT_MAX），
  // 而 board.tsx 的 .event .msg 没有 white-space:pre-line，换行后的内容会被压成一行。
  it('D39：有未提交改动时头行写明数量，明细行排在提交清单之前', () => {
    const text = buildChangeSummary({
      commits: ['feat: 甲'],
      diffStat: '2 files changed',
      base: 'abc1234',
      dirty: { total: 3, staged: 1, unstaged: 1, untracked: 1 }
    })
    const lines = text.split('\n')
    expect(lines[0]).toBe(
      '变更概要：1 个提交 · 2 files changed（相对 abc1234） · 另有 3 个未提交改动'
    )
    expect(lines[1]).toBe(
      '- 工作树 3 项未提交（已暂存 1 · 未 add 1 · 未跟踪 1）：不在上面的提交数与 diff 里'
    )
    expect(lines[2]).toBe('- feat: 甲')
  })

  it('D39：dirty 为 0 或读不到（null）时文本与改动前逐字节一致', () => {
    const commits = ['feat: 甲']
    for (const dirty of [null, undefined, { total: 0, staged: 0, unstaged: 0, untracked: 0 }]) {
      expect(buildChangeSummary({ commits, base: 'abc1234', dirty })).toBe(
        '变更概要：1 个提交 · 无改动统计（相对 abc1234）\n- feat: 甲'
      )
    }
    // total 不是数字（探针给的形状不对）也不能崩，按没脏处理。
    expect(buildChangeSummary({ commits, dirty: { total: 'lots' } })).toBe(
      '变更概要：1 个提交 · 无改动统计\n- feat: 甲'
    )
  })

  it('D39：提交超 50 条时折叠行仍在，脏改动明细不被挤掉', () => {
    const commits = Array.from({ length: CHANGE_SUMMARY_COMMIT_MAX + 7 }, (_, i) => `c${i}`)
    const lines = buildChangeSummary({ commits, dirty: { total: 2 } }).split('\n')
    expect(lines[1]).toContain('工作树 2 项未提交')
    expect(lines[lines.length - 1]).toBe('…（另有 7 个提交未列出）')
    expect(lines).toHaveLength(CHANGE_SUMMARY_COMMIT_MAX + 3)
  })
})

describe('D48：概要正文里的脏改动数字与实际文件数一致', () => {
  /** 真机 T-108 的形状：acceptance/ 里 14 个文件，`-uall` 摊开后一行一个。 */
  const fourteen = Array.from({ length: 14 }, (_, i) => `?? acceptance/case-${i}.md`).join('\n')

  it('把探针的真实输出喂进正文：报出的数就是文件数（EV 5226 当年写「未跟踪 1」）', () => {
    const dirty = parsePorcelainStatus(fourteen)
    const text = buildChangeSummary({ commits: [], base: 'feat/x', dirty })
    expect(dirty.total).toBe(14)
    expect(text).toContain('另有 14 个未提交改动')
    expect(text).toContain('工作树 14 项未提交（已暂存 0 · 未 add 0 · 未跟踪 14）')
    expect(text).not.toMatch(/未提交改动（|至少/)
  })

  it('同一个目录折叠成一行时只有 1（这就是折叠少报一个数量级的那一端）', () => {
    const folded = parsePorcelainStatus('?? acceptance/')
    expect(folded.total).toBe(1)
    expect(buildChangeSummary({ commits: [], dirty: folded })).toContain('另有 1 个未提交改动')
  })

  it('截断时两处数字都改成「至少 N（计数截断于 M）」，不冒充实数', () => {
    const dirty = parsePorcelainStatus(
      Array.from({ length: 4000 }, (_, i) => `?? d/f${i}`).join('\n')
    )
    const lines = buildChangeSummary({ commits: ['feat: 甲'], dirty }).split('\n')
    expect(lines[0]).toContain('另有 至少 500（计数截断于 500） 个未提交改动')
    expect(lines[1]).toContain('- 工作树 至少 500（计数截断于 500） 项未提交')
    expect(lines[0]).not.toMatch(/另有 500 个未提交改动/)
  })

  it('截断标记也进 payload（看板/why 链要能分辨 500 是下界还是实数）', async () => {
    const store = makeStore(
      [{ id: 'T-9', status: 'failed', worktreePath: 'C:/repo/wt-1', base: 'abc1234' }],
      [{ kind: 'launched', runId: 'R-9', payload: { runId: IDENTITY_WS } }]
    )
    await createChangeSummaryArchiver({
      store,
      collectCommits: async () => [],
      collectDirty: async () => ({
        total: 500,
        staged: 0,
        unstaged: 0,
        untracked: 500,
        truncated: true,
        truncatedAt: 500
      })
    })()
    const payload = store.appendEvent.mock.calls.at(-1)[2]
    expect(payload).toMatchObject({ dirtyFiles: 500, uncommitted: true, dirtyTruncated: true })
    expect(payload.text).toContain('至少 500')
  })

  it('未截断时 payload 不带 dirtyTruncated（既有概要形状逐字节不变）', async () => {
    const store = makeStore(
      [{ id: 'T-9', status: 'failed', worktreePath: 'C:/repo/wt-1', base: 'abc1234' }],
      [{ kind: 'launched', runId: 'R-9', payload: { runId: IDENTITY_WS } }]
    )
    await createChangeSummaryArchiver({
      store,
      collectCommits: async () => [],
      collectDirty: async () => ({ total: 14, staged: 0, unstaged: 0, untracked: 14 })
    })()
    const payload = store.appendEvent.mock.calls.at(-1)[2]
    expect(payload).toMatchObject({ dirtyFiles: 14, uncommitted: true })
    expect('dirtyTruncated' in payload).toBe(false)
    expect(payload.text).toContain('另有 14 个未提交改动')
  })
})

describe('createChangeSummaryArchiver（轮询归档）', () => {
  const row = {
    id: 'T-1',
    status: 'wait_review',
    worktreePath: 'C:/repo/wt-1',
    base: 'abc1234'
  }
  const launched = [{ kind: 'launched', runId: 'R-9', payload: { runId: IDENTITY_WS } }]
  /**
   * D36 的形状：一条「0 提交 · 无改动统计」的概要事件（真机 T-95 的 EV 3616）。
   * 归档器写概要时总是带上当时的 run 归属（appendEvent 第 4 参），所以测试里的概要同样要有——
   * G6.6 之后这份归属就是「本轮 vs 历史」的分界线。
   */
  const zeroSummary = (atMs, revision = 1) => ({
    kind: CHANGE_SUMMARY_EVENT_KIND,
    runId: 'R-9',
    payload: {
      text: '变更概要：0 个提交 · 无改动统计（相对 abc1234）',
      commits: [],
      commitCount: 0,
      diffStat: null,
      base: 'abc1234',
      revision
    },
    at: iso(atMs)
  })
  /** 比刷新冷却还旧的「0 提交」概要：能挡住它的只剩别的护栏。 */
  const staleZero = (revision = 1) => zeroSummary(T0 - 3_600_000, revision)

  it('wait_review + 已 launched → 写一条带 runId 归属的 change_summary 事件', async () => {
    const store = makeStore([row], launched)
    const collectCommits = vi.fn(async () => ['feat: 甲'])
    const out = await summaryArchiver({
      store,
      collectCommits,
      getDiffStat: async () => '3 files changed, 9 insertions(+)'
    })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(collectCommits).toHaveBeenCalledWith({ worktreePath: 'C:/repo/wt-1', base: 'abc1234' })
    expect(store.appendEvent).toHaveBeenCalledTimes(1)
    const [taskId, kind, payload, opts] = store.appendEvent.mock.calls[0]
    expect([taskId, kind, opts]).toEqual(['T-1', CHANGE_SUMMARY_EVENT_KIND, { runId: 'R-9' }])
    expect(payload.commitCount).toBe(1)
    expect(payload.commits).toEqual(['feat: 甲'])
    expect(payload.diffStat).toBe('3 files changed, 9 insertions(+)')
    expect(payload.text).toContain('1 个提交 · 3 files changed, 9 insertions(+)（相对 abc1234）')
    expect(payload.revision).toBe(1)
    expect('refreshed' in payload).toBe(false)
  })

  it('轮次归属读 launched 的 run_id 列：列与 payload 同时存在时列赢，工作区 id 不得进列', async () => {
    const store = makeStore(
      [row],
      [{ kind: 'launched', runId: 'R-round', payload: { runId: IDENTITY_WS, paneKey: 'pane-1' } }]
    )
    expect(await summaryArchiver({ store, collectCommits: async () => ['feat: 甲'] })()).toEqual({
      candidates: 1,
      attempted: 1,
      archived: 1
    })
    expect(store.appendEvent.mock.calls[0][3]).toEqual({ runId: 'R-round' })
    expect(JSON.stringify(store.appendEvent.mock.calls[0][3])).not.toContain('identity:')
  })

  it('launched 没有列值（缺键或列为 null）→ 归属写 null，绝不拿 payload 的工作区 id 兜底', async () => {
    for (const events of [
      [{ kind: 'launched', payload: { runId: IDENTITY_WS } }],
      [{ kind: 'launched', runId: null, payload: { runId: IDENTITY_WS } }]
    ]) {
      const store = makeStore([row], events)
      const out = await summaryArchiver({ store, collectCommits: async () => [] })()
      expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
      expect(store.appendEvent.mock.calls[0][3]).toEqual({ runId: null })
    }
  })

  it('多轮 launched：最后一条非空列赢，列为 null 的那轮不清掉已认到的轮次', async () => {
    const store = makeStore(
      [row],
      [
        { kind: 'launched', runId: 'R-1', payload: { runId: IDENTITY_WS } },
        { kind: 'launched', runId: 'R-2', payload: { runId: IDENTITY_WS } },
        { kind: 'launched', runId: null, payload: { runId: IDENTITY_WS } }
      ]
    )
    await summaryArchiver({ store, collectCommits: async () => [] })()
    expect(store.appendEvent.mock.calls[0][3]).toEqual({ runId: 'R-2' })
  })

  it('写一次即止：时间线已有 change_summary 就不再 spawn git', async () => {
    const store = makeStore([row], [
      ...launched,
      { kind: CHANGE_SUMMARY_EVENT_KIND, runId: 'R-9', payload: {} }
    ])
    const collectCommits = vi.fn(async () => ['feat: 甲'])
    const out = await summaryArchiver({ store, collectCommits })()
    expect(out).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).not.toHaveBeenCalled()
    expect(store.appendEvent).not.toHaveBeenCalled()
  })

  // D36：概要写一次就冻结，收口后 agent 才提交的变更对评审不可见（真机 T-95 / EV 3616）。
  it('D36 刷新：旧概要 commitCount 为 0 且分支现在有提交 → 再写一条 revision 2 且带 refreshed', async () => {
    const previous = zeroSummary(T0).payload
    const store = makeStore([row], [...launched, zeroSummary(T0)])
    const collectCommits = vi.fn(async () => ['docs: 报告已提交'])
    const out = await summaryArchiver({
      store,
      collectCommits,
      getDiffStat: async () => '1 file changed, 186 insertions(+), 147 deletions(-)',
      now: () => T0 + CHANGE_SUMMARY_REFRESH_TTL_MS + 1
    })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(store.appendEvent).toHaveBeenCalledTimes(1)
    const [taskId, kind, payload, opts] = store.appendEvent.mock.calls[0]
    expect([taskId, kind, opts]).toEqual(['T-1', CHANGE_SUMMARY_EVENT_KIND, { runId: 'R-9' }])
    expect(payload.revision).toBe(2)
    expect(payload.refreshed).toBe(true)
    expect(payload.commitCount).toBe(1)
    expect(payload.commits).toEqual(['docs: 报告已提交'])
    expect(payload.text).toContain(
      '1 个提交 · 1 file changed, 186 insertions(+), 147 deletions(-)（相对 abc1234）'
    )
    // 向后兼容：kind 与既有字段一个都不能少，只多 revision / refreshed 两个可选键。
    for (const key of Object.keys(previous)) expect(payload).toHaveProperty(key)
    expect(Object.keys(payload).sort()).toEqual([
      'base',
      'commitCount',
      'commits',
      'diffStat',
      'refreshed',
      'revision',
      'text'
    ])
  })

  it('D36 护栏一：概要已拿到提交（或已有改动统计）就再不 spawn git（老纪律）', async () => {
    const collectCommits = vi.fn(async () => ['feat: 甲'])
    const stores = []
    for (const payload of [
      { commitCount: 1, diffStat: null },
      { commitCount: 0, diffStat: '2 files changed, 9 insertions(+)' }
    ]) {
      const store = makeStore(
        [row],
        [
          ...launched,
          { kind: CHANGE_SUMMARY_EVENT_KIND, runId: 'R-9', payload, at: iso(T0 - 86_400_000) }
        ]
      )
      stores.push(store)
      // 冷却早已过期（事件是一天前的），挡住的只能是「这是终稿」这条判据。
      expect(await summaryArchiver({ store, collectCommits, now: () => T0 })()).toEqual({
        candidates: 1,
        attempted: 0,
        archived: 0
      })
    }
    expect(collectCommits).not.toHaveBeenCalled()
    for (const store of stores) expect(store.appendEvent).not.toHaveBeenCalled()
  })

  it('D36 护栏二：刷到 CHANGE_SUMMARY_MAX_REVISIONS 条即封顶，差一条才补最后一版', async () => {
    const collectCommits = vi.fn(async () => ['feat: 甲'])
    const archiveOf = (store) => summaryArchiver({ store, collectCommits, now: () => T0 })
    const capped = makeStore(
      [row],
      [
        ...launched,
        ...Array.from({ length: CHANGE_SUMMARY_MAX_REVISIONS }, (_, i) =>
          zeroSummary(T0 - 3_600_000 - i * 1000, i + 1)
        )
      ]
    )
    expect(await archiveOf(capped)()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).not.toHaveBeenCalled()
    expect(capped.appendEvent).not.toHaveBeenCalled()
    const room = makeStore([row], [...launched, staleZero(1), staleZero(2)])
    expect(await archiveOf(room)()).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
    expect(room.appendEvent.mock.calls[0][2].revision).toBe(CHANGE_SUMMARY_MAX_REVISIONS)
    expect(room.appendEvent.mock.calls[0][2].refreshed).toBe(true)
  })

  it('D36 护栏三：refreshTtlMs 未到即便 0 提交也不重复 spawn，过后才采一次', async () => {
    let t = T0
    const store = makeStore([row], [...launched, zeroSummary(T0)])
    const collectCommits = vi.fn(async () => [])
    const archive = summaryArchiver({ store, collectCommits, now: () => t })
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).not.toHaveBeenCalled()
    t += CHANGE_SUMMARY_REFRESH_TTL_MS
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
    expect(store.appendEvent.mock.calls[0][2]).toMatchObject({
      revision: 2,
      refreshed: true,
      commitCount: 0
    })
    // 刚写过的那一条（内存锚点，库里那份事件列表还没推进）同样把下一轮挡在冷却外。
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
  })

  it('D36 与失败冷却各走各的状态位：刷新采集读不到提交 → 按 failureTtlMs 冷却、轮询不炸', async () => {
    let t = T0
    const store = makeStore([row], [...launched, staleZero()])
    const collectCommits = vi.fn(async () => null)
    const archive = summaryArchiver({ store, collectCommits, now: () => t })
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
    t += CHANGE_SUMMARY_FAILURE_TTL_MS + 1
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(2)
  })

  it('D36 刷新写事件抛错 → 只记账失败，不向上炸轮询', async () => {
    const store = makeStore([row], [...launched, staleZero()])
    store.appendEvent = vi.fn(async () => {
      throw new Error('db busy')
    })
    const archive = summaryArchiver({
      store,
      collectCommits: async () => ['feat: 甲'],
      now: () => T0
    })
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
  })

  it('D36 预算口径不变：刷新场景下候选点满 6 个，limit 用尽就不再碰 git', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ ...row, id: `T-${i}` }))
    const store = makeStore(rows, [...launched, staleZero()])
    const collectCommits = vi.fn(async () => ['feat: 甲'])
    const out = await summaryArchiver({ store, collectCommits, now: () => T0 })()
    expect(out).toEqual({ candidates: 6, attempted: 4, archived: 4 })
    expect(collectCommits).toHaveBeenCalledTimes(CHANGE_SUMMARY_POLL_LIMIT)
    expect(store.appendEvent).toHaveBeenCalledTimes(CHANGE_SUMMARY_POLL_LIMIT)
    for (const call of store.appendEvent.mock.calls) {
      expect(call[2]).toMatchObject({ revision: 2, refreshed: true })
    }
  })

  /**
   * G6.6：上一轮（R-9）写的概要是历史证据，不能当新一轮（R-10）的闸门。
   * launched 排成「旧→新」两轮，本轮归属按 run_id 列的最后一条算。
   */
  const launchedRound2 = [
    { kind: 'launched', runId: 'R-9', payload: { runId: IDENTITY_WS } },
    { kind: 'launched', runId: 'R-10', payload: { runId: IDENTITY_WS } }
  ]

  it('G6.6 跨 run 不误挡：上一轮已写满 maxRevisions，新一轮照样出第一条（带当前 runId、revision 从 1 起）', async () => {
    const oldRun = Array.from({ length: CHANGE_SUMMARY_MAX_REVISIONS }, (_, i) =>
      zeroSummary(T0 - 3_600_000 - i * 1000, i + 1)
    )
    const store = makeStore([row], [...oldRun, ...launchedRound2])
    const collectCommits = vi.fn(async () => ['feat: 新一轮'])
    const out = await summaryArchiver({ store, collectCommits, now: () => T0 })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
    expect(store.appendEvent).toHaveBeenCalledTimes(1)
    const [taskId, kind, payload, opts] = store.appendEvent.mock.calls[0]
    expect([taskId, kind, opts]).toEqual(['T-1', CHANGE_SUMMARY_EVENT_KIND, { runId: 'R-10' }])
    expect(payload.revision).toBe(1)
    expect('refreshed' in payload).toBe(false)
  })

  it('G6.6 上一轮的终稿概要不挡新一轮：本轮还没写过就该采一次', async () => {
    // 旧轮那条拿到过提交（settled=true）——旧实现会直接 continue，新一轮永远没有读数。
    const settledOld = {
      kind: CHANGE_SUMMARY_EVENT_KIND,
      runId: 'R-9',
      payload: { commitCount: 2, diffStat: '4 files changed', revision: 1 },
      at: iso(T0 - 86_400_000)
    }
    const store = makeStore([row], [settledOld, ...launchedRound2])
    const out = await summaryArchiver({
      store,
      collectCommits: async () => ['fix: 补漏'],
      now: () => T0
    })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(store.appendEvent.mock.calls[0][3]).toEqual({ runId: 'R-10' })
  })

  it('G6.6 冷却与上限只算当前 run：本轮刚写过仍被挡，旧轮再新鲜也挡不住新一轮首条', async () => {
    const fresh = (runId, revision = 1) => ({ ...zeroSummary(T0, revision), runId })
    const collectCommits = vi.fn(async () => [])
    // 旧轮那条就是「此刻」写的：新一轮不受它约束（跨 run 不误挡的冷却版）。
    const crossRun = makeStore([row], [fresh('R-9'), ...launchedRound2])
    expect(await summaryArchiver({ store: crossRun, collectCommits, now: () => T0 })()).toEqual({
      candidates: 1,
      attempted: 1,
      archived: 1
    })
    expect(crossRun.appendEvent.mock.calls[0][3]).toEqual({ runId: 'R-10' })
    // 本轮自己刚写过一条 0 提交：刷新冷却生效，attempted 归 0。
    const sameRun = makeStore([row], [...launchedRound2, fresh('R-10')])
    expect(await summaryArchiver({ store: sameRun, collectCommits, now: () => T0 })()).toEqual({
      candidates: 1,
      attempted: 0,
      archived: 0
    })
    // 本轮攒满 maxRevisions：封顶按本轮计数，与旧轮有几条无关。
    const sameRunCapped = makeStore([row], [
      ...launchedRound2,
      ...Array.from({ length: CHANGE_SUMMARY_MAX_REVISIONS }, (_, i) => fresh('R-10', i + 1))
    ])
    expect(
      await summaryArchiver({ store: sameRunCapped, collectCommits, now: () => T0 + 86_400_000 })()
    ).toEqual({ candidates: 1, attempted: 0, archived: 0 })
  })

  it('G6.6 历史摘要原样保留：归档器只 append，不改写也不删除旧 run 的那几条', async () => {
    const oldRun = [zeroSummary(T0 - 86_400_000, 1), zeroSummary(T0 - 72_000_000, 2)]
    const events = [...oldRun, ...launchedRound2]
    const store = makeStore([row], events)
    await summaryArchiver({ store, collectCommits: async () => ['feat: 甲'], now: () => T0 })()
    expect(store.appendEvent).toHaveBeenCalledTimes(1)
    // 旧事件对象一个都没被动过（同引用、同 payload、同 run 归属）。
    for (const [index, event] of oldRun.entries()) {
      expect(events[index]).toBe(event)
      expect(event.runId).toBe('R-9')
      expect(event.payload.revision).toBe(index + 1)
    }
    expect(store.appendEvent.mock.calls[0][2].revision).toBe(1)
  })

  it('G6.6 老库口径不退化：launched 也没有 run 列时，未盖章的概要仍算本轮（继续封顶与冷却）', async () => {
    const legacyLaunched = [{ kind: 'launched', payload: { runId: IDENTITY_WS } }]
    const legacySummary = (revision) => ({
      ...zeroSummary(T0 - 3_600_000, revision),
      runId: undefined
    })
    const collectCommits = vi.fn(async () => [])
    const store = makeStore([row], [...legacyLaunched, legacySummary(1), legacySummary(2)])
    expect(await summaryArchiver({ store, collectCommits, now: () => T0 })()).toEqual({
      candidates: 1,
      attempted: 1,
      archived: 1
    })
    expect(store.appendEvent.mock.calls[0][3]).toEqual({ runId: null })
    expect(store.appendEvent.mock.calls[0][2].revision).toBe(3)
    // 三条已满 → 同一 run 组封顶。
    const capped = makeStore([row], [
      ...legacyLaunched,
      legacySummary(1),
      legacySummary(2),
      legacySummary(3)
    ])
    expect(await summaryArchiver({ store: capped, collectCommits, now: () => T0 })()).toEqual({
      candidates: 1,
      attempted: 0,
      archived: 0
    })
  })

  it('G6.6 混合存量（概要没盖章、launched 已盖章）：按「本轮还没写过」补一次，读数归到当前 run', async () => {
    const store = makeStore([row], [...launchedRound2, { ...zeroSummary(T0), runId: undefined }])
    const out = await summaryArchiver({
      store,
      collectCommits: async () => ['feat: 甲'],
      now: () => T0
    })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(store.appendEvent.mock.calls[0][3]).toEqual({ runId: 'R-10' })
    expect(store.appendEvent.mock.calls[0][2].revision).toBe(1)
  })

  it('changeSummaryLooksSettled 判据：只有「commitCount 恰为 0 且无 diffStat」才允许刷新', () => {
    expect(changeSummaryLooksSettled({ commitCount: 0, diffStat: null })).toBe(false)
    expect(changeSummaryLooksSettled({ commitCount: 0, diffStat: '   ' })).toBe(false)
    expect(changeSummaryLooksSettled({ commitCount: 1, diffStat: null })).toBe(true)
    expect(changeSummaryLooksSettled({ commitCount: 0, diffStat: '1 file changed' })).toBe(true)
    // 读不懂的形状（老库 / 被裁剪的 payload）一律当终稿：宁可少一条概要也不每轮 spawn。
    expect(changeSummaryLooksSettled({})).toBe(true)
    expect(changeSummaryLooksSettled(null)).toBe(true)
    expect(changeSummaryLooksSettled({ commitCount: '3' })).toBe(true)
    expect(changeSummaryLooksSettled({ commitCount: Number.NaN })).toBe(true)
  })

  it('假 store 忽略状态过滤也休想：非 wait_review 一律不碰', async () => {
    const store = makeStore(
      [
        { ...row, status: 'running' },
        { ...row, status: 'done' }
      ],
      launched
    )
    const collectCommits = vi.fn(async () => ['feat: 甲'])
    const out = await summaryArchiver({ store, collectCommits })()
    expect(out).toEqual({ candidates: 0, attempted: 0, archived: 0 })
    expect(store.appendEvent).not.toHaveBeenCalled()
  })

  it('缺 worktreePath/base 或未派发（无 launched）→ 记账为候选但不 spawn', async () => {
    const collectCommits = vi.fn(async () => [])
    const noBase = makeStore([{ ...row, base: '' }], launched)
    expect(await summaryArchiver({ store: noBase, collectCommits })()).toEqual({
      candidates: 1,
      attempted: 0,
      archived: 0
    })
    const notLaunched = makeStore([row], [{ kind: 'transition', payload: {} }])
    expect(await summaryArchiver({ store: notLaunched, collectCommits })()).toEqual({
      candidates: 1,
      attempted: 0,
      archived: 0
    })
    expect(collectCommits).not.toHaveBeenCalled()
  })

  it('取不到提交进冷却：默认 60s 内不再 spawn，TTL 过后重试', async () => {
    let t = 1_700_000_000_000
    const store = makeStore([row], launched)
    const collectCommits = vi.fn(async () => null)
    const archive = summaryArchiver({ store, collectCommits, now: () => t })
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
    t += CHANGE_SUMMARY_FAILURE_TTL_MS + 1
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(2)
  })

  it('一轮 spawn 数封顶 limit（默认 4），空提交列表照样归档', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ ...row, id: `T-${i}` }))
    const store = makeStore(rows, launched)
    const collectCommits = vi.fn(async () => [])
    const out = await summaryArchiver({ store, collectCommits })()
    expect(CHANGE_SUMMARY_POLL_LIMIT).toBe(4)
    expect(out).toEqual({ candidates: 6, attempted: 4, archived: 4 })
    expect(store.appendEvent).toHaveBeenCalledTimes(4)
    expect(store.appendEvent.mock.calls[0][2].text).toContain('0 个提交')
  })

  it('事件通道抛错不炸轮询，且按失败冷却处理', async () => {
    const store = makeStore([row], launched)
    store.appendEvent = vi.fn(async () => {
      throw new Error('db busy')
    })
    const archive = summaryArchiver({ store, collectCommits: async () => ['feat: 甲'] })
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
  })

  it('store 读列表抛错 → 静默返回零计数（快照轮询照常）', async () => {
    const store = {
      listTasks: vi.fn(async () => {
        throw new Error('locked')
      })
    }
    const out = await summaryArchiver({ store, collectCommits: async () => [] })()
    expect(out).toEqual({ candidates: 0, attempted: 0, archived: 0 })
  })

  it('构造期校验：缺 store 或缺 collectCommits 直接 TypeError', () => {
    expect(() => summaryArchiver({ collectCommits: async () => [] })).toThrow(TypeError)
    expect(() => summaryArchiver({ store: makeStore([]) })).toThrow(TypeError)
  })

  it('collectDirty 传非函数（如字符串）→ 同步 TypeError；不传则用默认探针', () => {
    expect(() =>
      createChangeSummaryArchiver({
        store: makeStore([]),
        collectCommits: async () => [],
        collectDirty: 'nope'
      })
    ).toThrow(TypeError)
  })

  // ── D39：failed 任务的脏改动必须出现在概要里（否则看板上「0 提交」= 没干活，是假阴性）──
  const failedRow = { ...row, id: 'T-9', status: 'failed' }
  const dirty3 = { total: 3, staged: 1, unstaged: 1, untracked: 1 }

  it('D39：候选状态只加 failed，done/paused/running 依旧不进概要', async () => {
    expect(CHANGE_SUMMARY_STATUSES).toEqual(['wait_review', 'failed'])
    const store = makeStore(
      [
        { ...row, id: 'D-1', status: 'done' },
        { ...row, id: 'P-1', status: 'paused' },
        { ...row, id: 'R-1', status: 'running' }
      ],
      launched
    )
    const collectCommits = vi.fn(async () => [])
    expect(await summaryArchiver({ store, collectCommits })()).toEqual({
      candidates: 0,
      attempted: 0,
      archived: 0
    })
    expect(collectCommits).not.toHaveBeenCalled()
    expect(store.appendEvent).not.toHaveBeenCalled()
  })

  it('候选含 failed：写出一条带 dirtyFiles/uncommitted 的概要，头行写明未提交数量', async () => {
    const store = makeStore([failedRow], launched)
    const collectCommits = vi.fn(async () => [])
    const collectDirty = vi.fn(async () => dirty3)
    const out = await summaryArchiver({
      store,
      collectCommits,
      collectDirty,
      getDiffStat: async () => null,
      now: () => T0
    })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(collectDirty).toHaveBeenCalledWith({ worktreePath: 'C:/repo/wt-1' })
    const payload = store.appendEvent.mock.calls[0][2]
    expect(payload.dirtyFiles).toBe(3)
    expect(payload.uncommitted).toBe(true)
    expect(payload.commitCount).toBe(0)
    expect(payload.text).toContain('0 个提交 · 无改动统计（相对 abc1234） · 另有 3 个未提交改动')
    expect(payload.text.split('\n')[1]).toContain('工作树 3 项未提交')
  })

  it('干净工作树的 failed：dirtyFiles 0 / uncommitted false（与读不到的字段缺席是两件事）', async () => {
    const store = makeStore([failedRow], launched)
    await summaryArchiver({
      store,
      collectCommits: async () => [],
      collectDirty: async () => ({ total: 0, staged: 0, unstaged: 0, untracked: 0 })
    })()
    const payload = store.appendEvent.mock.calls[0][2]
    expect(payload).toMatchObject({ dirtyFiles: 0, uncommitted: false })
    expect(payload.text).toBe('变更概要：0 个提交 · 无改动统计（相对 abc1234）')
  })

  it('脏改动读不到（目录已不在）→ 概要照写，两个字段整对缺席，不写占位', async () => {
    const store = makeStore([failedRow], launched)
    const out = await summaryArchiver({
      store,
      collectCommits: async () => [],
      collectDirty: async () => null
    })()
    expect(out.archived).toBe(1)
    const payload = store.appendEvent.mock.calls[0][2]
    expect('dirtyFiles' in payload).toBe(false)
    expect('uncommitted' in payload).toBe(false)
    expect(payload.text).not.toContain('未提交改动')
  })

  it('failed 的脏概要算终稿：读过一次就不再 spawn（工作树是静态的，重采只会重复）', async () => {
    const store = makeStore(
      [failedRow],
      [
        ...launched,
        {
          kind: CHANGE_SUMMARY_EVENT_KIND,
          runId: 'R-9',
          payload: {
            commitCount: 0,
            diffStat: null,
            dirtyFiles: 3,
            uncommitted: true,
            revision: 1
          },
          at: iso(T0 - 86_400_000)
        }
      ]
    )
    const collectCommits = vi.fn(async () => [])
    const out = await summaryArchiver({ store, collectCommits, now: () => T0 })()
    expect(out).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).not.toHaveBeenCalled()
    expect(store.appendEvent).not.toHaveBeenCalled()
  })

  it('历史遗留的 failed 概要（老 payload 没有 dirtyFiles）允许补一次，把脏读数带上', async () => {
    const store = makeStore(
      [failedRow],
      [
        ...launched,
        {
          kind: CHANGE_SUMMARY_EVENT_KIND,
          runId: 'R-9',
          payload: { commitCount: 0, diffStat: null },
          at: iso(T0 - 86_400_000)
        }
      ]
    )
    const out = await summaryArchiver({
      store,
      collectCommits: async () => [],
      collectDirty: async () => dirty3,
      now: () => T0
    })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    const payload = store.appendEvent.mock.calls[0][2]
    expect(payload).toMatchObject({ revision: 2, refreshed: true, dirtyFiles: 3 })
  })

  it('D36 不被 D39 顶掉：wait_review 的「0 提交 + 脏」仍按可刷新处理', async () => {
    expect(
      changeSummaryLooksSettled({ commitCount: 0, diffStat: null, dirtyFiles: 3 }, 'wait_review')
    ).toBe(false)
    expect(
      changeSummaryLooksSettled({ commitCount: 0, diffStat: null, dirtyFiles: 3 }, 'failed')
    ).toBe(true)
    expect(
      changeSummaryLooksSettled({ commitCount: 0, diffStat: null, dirtyFiles: 0 }, 'failed')
    ).toBe(true)
    // 单参调用（老读法）语义一字不变。
    expect(changeSummaryLooksSettled({ commitCount: 0, diffStat: null, dirtyFiles: 3 })).toBe(false)
  })

  it('spawn 预算先给 wait_review，failed 只吃剩下的（D36 刷新不能被终态任务挤掉）', async () => {
    const waitRows = Array.from({ length: 2 }, (_, i) => ({ ...row, id: `W-${i}` }))
    const failRows = Array.from({ length: 5 }, (_, i) => ({ ...failedRow, id: `F-${i}` }))
    const store = {
      listTasks: vi.fn(async ({ status } = {}) => (status === 'failed' ? failRows : waitRows)),
      listEvents: vi.fn(async () => launched),
      appendEvent: vi.fn(async () => true)
    }
    const out = await summaryArchiver({ store, collectCommits: async () => [] })()
    expect(store.listTasks.mock.calls.map(([f]) => f.status)).toEqual(['wait_review', 'failed'])
    expect(out).toEqual({ candidates: 7, attempted: 4, archived: 4 })
    // 前两条必是 wait_review 的（预算优先），后两条才是 failed 的。
    expect(store.appendEvent.mock.calls.map(([id]) => id)).toEqual(['W-0', 'W-1', 'F-0', 'F-1'])
  })

  it('两次 listTasks 返回同一行也只算一个候选（假 store 忽略过滤 + store 同时命中）', async () => {
    const store = makeStore([{ ...row, status: 'failed' }], launched)
    const out = await summaryArchiver({ store, collectCommits: async () => [] })()
    expect(out).toEqual({ candidates: 1, attempted: 1, archived: 1 })
    expect(store.appendEvent).toHaveBeenCalledTimes(1)
  })

  it('failed 读不到 git 走 30 分钟冷却（默认那条 60s 是给还会变的任务用的）', async () => {
    let t = T0
    const store = makeStore([failedRow], launched)
    const collectCommits = vi.fn(async () => null)
    const archive = summaryArchiver({ store, collectCommits, now: () => t })
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    t += CHANGE_SUMMARY_FAILURE_TTL_MS + 1
    expect(await archive()).toEqual({ candidates: 1, attempted: 0, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(1)
    t += CHANGE_SUMMARY_TERMINAL_RETRY_TTL_MS
    expect(await archive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(collectCommits).toHaveBeenCalledTimes(2)
    // wait_review 同一条 60s 冷却照旧（终态延长不影响在飞任务）。
    const waitStore = makeStore([row], launched)
    const waitCollect = vi.fn(async () => null)
    const waitArchive = summaryArchiver({
      store: waitStore,
      collectCommits: waitCollect,
      now: () => t
    })
    expect(await waitArchive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    t += CHANGE_SUMMARY_FAILURE_TTL_MS + 1
    expect(await waitArchive()).toEqual({ candidates: 1, attempted: 1, archived: 0 })
    expect(waitCollect).toHaveBeenCalledTimes(2)
  })
})
