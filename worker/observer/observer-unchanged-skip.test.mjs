// F-756：observer 内容没变就不发帧 —— 静止库上每 10 秒一次的桥推送 + 740KB 全量重拉 + DOM 全量
// 重建由此收口。判据落在 emit() 里、fitPost 之前：整帧去掉 revision 的 JSON 摘要与上一帧**送达**
// 的相同即跳过（revision 仍每轮 +1，needsResend 不置位，被丢弃 / 抛错的帧不登记摘要）。
// store / host / post 替身一律复用 observer.test.mjs 导出的夹具（brief §1.3：不抄第二份）。那 121 条
// 用例只在 observer.test.mjs 自己被收集时登记（见其 describe 闸门），import 本模块不会让它们跑两遍。

import { describe, expect, it } from 'vitest'

import { build, fakeHost, fakeStore } from './observer.test.mjs'

const T0 = 1_700_000_000_000
const iso = (ms) => new Date(ms).toISOString()

/** 静止的库：两条终态任务，没有任何随 now 增长的字段（startedAt 缺省 ⇒ elapsedMs 恒为 0）。 */
const idleStore = () =>
  fakeStore([
    { id: 'T-1', status: 'done' },
    { id: 'T-2', status: 'failed' }
  ])

/** 跳过路径的返回键全集（与既有 posted/dropped 形状对齐，只多一个 skipped，没有 error）。 */
const SKIPPED_KEYS = ['bytes', 'posted', 'revision', 'skipped', 'truncated']

/** 宿主门禁事故（D5 同口径）：出现 / 消失都必须算「内容变了」。 */
const consentError = () =>
  Object.assign(
    new Error(
      'host call "workspace.list" 失败 [consent_required]: plugin is not enabled with current consent'
    ),
    { code: 'consent_required' }
  )

/** 饥饿读数（D8 同口径）：3 个占槽顶满 limit=3 且还有 2 条在排队。 */
const starvedOccupancy = () => [
  {
    projectId: 'alpha',
    holders: [
      { taskId: 'H-1', status: 'wait_review', updatedAt: iso(T0 - 7_200_000), title: '卡住的 H-1' },
      { taskId: 'H-2', status: 'wait_review', updatedAt: iso(T0 - 3_600_000), title: '卡住的 H-2' },
      { taskId: 'H-3', status: 'running', updatedAt: iso(T0 - 60_000), title: '卡住的 H-3' }
    ],
    blockedCount: 2,
    oldestQueuedAt: iso(T0 - 9_000_000)
  }
]

describe('F-756 内容未变不发帧', () => {
  it('首帧必发：没有上一帧摘要时空库也照发（"摘要为空"不等于"没有上一帧"）', async () => {
    const { observer, posted } = build({ store: fakeStore() })
    const first = await observer.emit()
    expect(first.posted).toBe(true)
    expect(first).not.toHaveProperty('skipped')
    expect(posted).toHaveLength(1)
    expect(posted[0].tasks).toEqual([])
    // 同内容第二轮才轮到跳过：证明上面那一帧是真的因为「没有上一帧」发的，不是因为内容非空。
    const second = await observer.emit()
    expect(second.posted).toBe(false)
    expect(second.skipped).toBe('unchanged')
    expect(posted).toHaveLength(1)
  })

  it('连续两轮内容相同：第二轮 posted=false / skipped=unchanged，桥上零新增 post', async () => {
    const { observer, posted } = build({ store: idleStore() })
    const first = await observer.emit()
    const second = await observer.emit()
    expect(second).toEqual({
      posted: false,
      skipped: 'unchanged',
      revision: 2,
      bytes: first.bytes,
      truncated: first.truncated
    })
    expect(Object.keys(second).sort()).toEqual(SKIPPED_KEYS)
    expect(posted).toHaveLength(1)
    expect(posted.map((frame) => frame.revision)).toEqual([1])
  })

  it('跳过不欠帧也不动账：needsResend=false、revision 每轮 +1、posted/dropped 不涨、truncatedLast 不动', async () => {
    const { observer } = build({ store: idleStore() })
    await observer.emit()
    await observer.emit()
    const before = observer.stats()
    await observer.emit()
    const after = observer.stats()
    expect(after.needsResend).toBe(false)
    expect(after.revision).toBe(before.revision + 1)
    expect(after.posted).toBe(before.posted)
    expect(after.dropped).toBe(before.dropped)
    expect(after.truncatedLast).toBe(before.truncatedLast)
  })

  it('内容变一点点（一条 task 的 title）⇒ 照发；此后同内容又回到跳过（比的是上一帧，不是首帧）', async () => {
    const store = idleStore()
    const { observer, posted } = build({ store })
    await observer.emit()
    expect((await observer.emit()).skipped).toBe('unchanged')
    store.__tasks[0].title = '改了两个字'
    const changed = await observer.emit()
    expect(changed.posted).toBe(true)
    expect(changed).not.toHaveProperty('skipped')
    expect(posted).toHaveLength(2)
    expect(posted[1].tasks[0].title).toBe('改了两个字')
    expect((await observer.emit()).skipped).toBe('unchanged')
    expect(posted).toHaveLength(2)
  })

  it('任务状态变化（终态→running，时长开始随 now 涨）⇒ 照发', async () => {
    const store = idleStore()
    const { observer, posted, advance } = build({ store })
    await observer.emit()
    store.__tasks[0].status = 'running'
    store.__tasks[0].startedAt = iso(T0 - 60_000)
    expect((await observer.emit()).posted).toBe(true)
    expect(posted).toHaveLength(2)
    advance(1_000)
    expect((await observer.emit()).posted).toBe(true)
    expect(posted[2].tasks[0].elapsedMs).toBe(61_000)
  })

  it('projects 变了（宿主 workspace 改名）⇒ 照发；全绿且内容一致的一轮不发', async () => {
    const rows = [{ id: 'w1', kind: 'worktree', name: 'a', project: 'Alpha', projectId: 'alpha' }]
    const host = fakeHost({ workspaces: rows })
    const { observer, posted } = build({ store: idleStore(), host })
    const first = await observer.pollNow()
    expect(first.ok).toBe(true)
    expect(first.emit.posted).toBe(true)
    const idle = await observer.pollNow()
    expect(idle.emit.posted).toBe(false)
    expect(posted).toHaveLength(1)
    rows[0].project = 'Alpha 改名'
    const renamed = await observer.pollNow()
    expect(renamed.emit.posted).toBe(true)
    expect(posted).toHaveLength(2)
    expect(posted[1].projects.find((project) => project.id === 'alpha').name).toBe('Alpha 改名')
  })

  it('hostIssue 出现 / 消失都算内容变了（它在摘要里，不是被排除的字段）', async () => {
    let deny = true
    const host = fakeHost()
    host.workspace.list = async () => {
      if (deny) throw consentError()
      return { workspaces: [], truncated: false }
    }
    const { observer, posted } = build({ store: idleStore(), host })
    await observer.pollNow()
    expect(posted[0].hostIssue).toMatchObject({ code: 'consent_required' })
    // 同样被拒的第二轮：hostIssue 同值、其余也没变 ⇒ 不发（事故轮数只在 stats/审计里累加）。
    expect((await observer.pollNow()).emit.posted).toBe(false)
    expect(posted).toHaveLength(1)
    deny = false
    const recovered = await observer.pollNow()
    expect(recovered.emit.posted).toBe(true)
    expect(posted).toHaveLength(2)
    expect('hostIssue' in posted[1]).toBe(false)
  })

  it('starvation 出现 / 消失都算内容变了', async () => {
    let starved = false
    const store = idleStore()
    store.listSlotOccupancy = async () => (starved ? starvedOccupancy() : [])
    const { observer, posted } = build({ store })
    await observer.pollNow()
    expect(posted[0]).not.toHaveProperty('starvation')
    starved = true
    const appeared = await observer.pollNow()
    expect(appeared.emit.posted).toBe(true)
    expect(posted[1].starvation[0]).toMatchObject({ projectId: 'alpha', blockedCount: 2 })
    starved = false
    const cleared = await observer.pollNow()
    expect(cleared.emit.posted).toBe(true)
    expect(posted[2]).not.toHaveProperty('starvation')
  })

  it('eventDup 出现 / 读数变化 / 消失都算内容变了', async () => {
    const store = idleStore()
    const { observer, posted } = build({ store })
    await observer.emit()
    expect(posted[0]).not.toHaveProperty('eventDup')
    store.countEventDuplicates = async () => ({ groups: 1, rows: 2, maxCopies: 2, total: 3 })
    expect((await observer.emit()).posted).toBe(true)
    expect(posted[1].eventDup).toEqual({ groups: 1, rows: 2, maxCopies: 2, total: 3 })
    store.countEventDuplicates = async () => ({ groups: 1, rows: 3, maxCopies: 3, total: 4 })
    expect((await observer.emit()).posted).toBe(true)
    delete store.countEventDuplicates
    const gone = await observer.emit()
    expect(gone.posted).toBe(true)
    expect(posted[3]).not.toHaveProperty('eventDup')
  })

  it('hostSessions 出现 / 消失都算内容变了', async () => {
    let reading = null
    const host = fakeHost()
    host.agent.listSessions = async () => {
      if (reading === null) throw new Error('宿主无 agent.listSessions 能力')
      return { sessions: reading }
    }
    const { observer, posted } = build({ store: idleStore(), host })
    await observer.pollNow()
    expect(posted[0]).not.toHaveProperty('hostSessions')
    reading = []
    const appeared = await observer.pollNow()
    expect(appeared.emit.posted).toBe(true)
    expect(posted[1].hostSessions).toEqual({ items: [], truncated: false })
    reading = null
    const gone = await observer.pollNow()
    expect(gone.emit.posted).toBe(true)
    expect(posted[2]).not.toHaveProperty('hostSessions')
  })

  it('post 抛错的那帧不登记摘要：下一轮同内容仍走 post（跳过态不会冒充它）', async () => {
    const boom = new Error('桥断了')
    const { observer, posted } = build({ store: idleStore(), postError: boom })
    const failed = await observer.emit()
    expect(failed).toMatchObject({ posted: false, revision: 1 })
    expect(failed.error).toBe(boom)
    expect(failed).not.toHaveProperty('skipped')
    expect(posted).toHaveLength(0)
    const retried = await observer.emit()
    expect(retried.error).toBe(boom)
    expect(retried).not.toHaveProperty('skipped')
    expect(observer.stats().posted).toBe(0)
  })

  it('被限速丢弃的那帧不登记摘要：过窗后同内容仍能补发（否则欠的帧永远发不出去）', async () => {
    const store = idleStore()
    const { observer, posted, advance } = build({ store, rateMaxPosts: 1, rateWindowMs: 1_000 })
    expect((await observer.emit()).posted).toBe(true)
    store.__tasks[0].title = '第二轮的内容（有变才走到限速）'
    const dropped = await observer.emit()
    expect(dropped.dropped).toBe(true)
    expect(dropped).not.toHaveProperty('skipped')
    expect(observer.stats().needsResend).toBe(true)
    advance(1_001)
    const resent = await observer.emit()
    expect(resent.posted).toBe(true)
    expect(resent).not.toHaveProperty('skipped')
    expect(posted).toHaveLength(2)
    expect(observer.stats().needsResend).toBe(false)
  })

  it('force 仍是 M0 未用的占位：本单不给它加「绕过判据」的语义', async () => {
    const { observer, posted } = build({ store: idleStore() })
    await observer.emit()
    const forced = await observer.emit({ force: true })
    expect(forced.skipped).toBe('unchanged')
    expect(posted).toHaveLength(1)
  })

  it('读路径不受影响：跳过的只是桥推送，snapshot() 照旧给出当前内容', async () => {
    const { observer, posted } = build({ store: idleStore() })
    await observer.emit()
    await observer.emit()
    expect(posted).toHaveLength(1)
    const read = await observer.snapshot()
    expect(read.revision).toBe(2)
    expect(read.tasks.map((view) => view.id)).toEqual(['T-1', 'T-2'])
  })
})
