// F-507 通知的回归测试：三类事件、每任务每类一次的去重、失败静默。notify 是注入的假函数，
// 不发真通知；期望文案硬编码，revert notifications.mjs 任一分支都会红。
// 另有宿主门禁事故（真机缺陷 D5）：host_issue / host_recovered 的去重与恢复，以及和 observer
// 的链路对拍（三轮 consent_required 只报一次、恢复即收回状态栏）。
import { describe, expect, it, vi } from 'vitest'

import { createObserver } from '../observer/observer.mjs'
import { createStatusBarSync } from './status-bar.mjs'

import {
  HOST_ISSUE_KEY_PREFIX,
  HOST_ISSUE_KINDS,
  HOST_ISSUE_MAX_ATTEMPTS,
  HOST_NOTIFY_COOLDOWN_MS,
  NOTIFY_KINDS,
  NOTIFY_SEEN_MAX,
  createNotificationSync,
  hostIssueNotification,
  hostRecoveredNotification,
  notificationFor,
  snapshotHostIssue
} from './notifications.mjs'

const task = (overrides) => ({ id: 'T-1', title: '修 #100', ...overrides })

describe('notificationFor（三类事件）', () => {
  it('类别全集钉死：wait_review / needs_you / failed', () => {
    expect([...NOTIFY_KINDS]).toEqual(['wait_review', 'needs_you', 'failed'])
  })

  it('wait_review → 待评审通知', () => {
    expect(notificationFor(task({ status: 'wait_review' }))).toEqual({
      key: 'T-1:wait_review',
      kind: 'wait_review',
      title: 'Fleet：T-1 待评审',
      body: '「修 #100」已完成待评审，去作战地图通过或驳回。'
    })
  })

  it('failed → 终态通知（failed 优先于其余判定）', () => {
    const item = notificationFor(
      task({ status: 'failed', needsYou: { kind: 'timeout', question: null } })
    )
    expect(item.key).toBe('T-1:failed')
    expect(item.title).toBe('Fleet：T-1 失败')
    expect(item.body).toBe('「修 #100」进入 failed 终态，可在作战地图带答复重跑。')
  })

  it('needsYou 非空 → 需要你处理；kind 短语映射 + question 附注；未知 kind 兜底', () => {
    expect(
      notificationFor(
        task({
          status: 'pending_approval',
          needsYou: { kind: 'approve', question: 'base 用 main？' }
        })
      ).body
    ).toBe('「修 #100」等待批准派发（base 用 main？）。')
    expect(
      notificationFor(task({ status: 'paused', needsYou: { kind: 'paused', question: null } }))
        .title
    ).toBe('Fleet：T-1 需要你')
    expect(
      notificationFor(
        task({ status: 'running', needsYou: { kind: 'circuit_breaker', question: null } })
      ).body
    ).toBe('「修 #100」需要人工处理。')
  })

  it('无告警（running/queued/done、缺 id）返回 null', () => {
    expect(notificationFor(task({ status: 'running', needsYou: null }))).toBeNull()
    expect(notificationFor(task({ status: 'queued', needsYou: null }))).toBeNull()
    expect(notificationFor(task({ status: 'done', needsYou: null }))).toBeNull()
    expect(notificationFor({ title: '缺 id', status: 'failed' })).toBeNull()
    expect(notificationFor(null)).toBeNull()
  })
})

describe('宿主门禁事故通知（hostIssue → 事故条/恢复条，真机缺陷 D5）', () => {
  const SINCE = '2026-12-08T13:25:08.000Z'
  const SINCE_MS = Date.parse(SINCE)
  const issue = {
    code: 'consent_required',
    since: SINCE,
    message:
      'host call "workspace.list" 失败 [consent_required]: plugin is not enabled with current consent'
  }
  const frame = (revision, extra = {}) => ({
    revision,
    tasks: [task({ id: 'T-1', status: 'wait_review' })],
    projects: [],
    hostIssue: issue,
    ...extra
  })
  const clock = (start = SINCE_MS) => {
    const state = { value: start }
    return {
      now: () => state.value,
      advance: (ms) => {
        state.value += ms
      }
    }
  }

  it('类别常量钉死：宿主类是 host_issue / host_recovered，去重键前缀 host:（复用 notify.seen 表）', () => {
    expect([...HOST_ISSUE_KINDS]).toEqual(['host_issue', 'host_recovered'])
    expect(HOST_ISSUE_KEY_PREFIX).toBe('host:')
    expect(HOST_ISSUE_MAX_ATTEMPTS).toBe(3)
  })

  it('hostRecoveredNotification（纯函数）：分钟向上取整、since 不可解析退回原样、suppressed 分支', () => {
    const out = hostRecoveredNotification(
      { code: 'consent_required', since: SINCE, suppressed: 0 },
      SINCE_MS + 150_000
    )
    expect(out.kind).toBe('host_recovered')
    expect(out.title).toBe('Fleet：宿主授权已恢复（中断 约 3 分钟）')
    expect(out.body).toContain('任务状态在那段时间不会被刷新')
    const junk = hostRecoveredNotification(
      { code: 'x', since: 'not-a-date', suppressed: 4 },
      SINCE_MS
    )
    expect(junk.title).toBe('Fleet：宿主授权已恢复（中断 not-a-date）')
    expect(junk.body).toContain('期间有 4 条任务告警没能送达')
    expect(junk.key).toBe('host:x:not-a-date:recovered')
  })

  it('snapshotHostIssue：形状不全（缺 code / 缺 since / 非对象）一律 null', () => {
    expect(snapshotHostIssue(null)).toBeNull()
    expect(snapshotHostIssue({})).toBeNull()
    expect(snapshotHostIssue({ hostIssue: null })).toBeNull()
    expect(snapshotHostIssue({ hostIssue: { code: 'consent_required' } })).toBeNull()
    expect(snapshotHostIssue({ hostIssue: { since: SINCE } })).toBeNull()
    expect(snapshotHostIssue({ hostIssue: 'nope' })).toBeNull()
    expect(snapshotHostIssue(frame(1))).toEqual({
      code: 'consent_required',
      since: SINCE,
      message: issue.message
    })
  })

  it('事故条文案（原文钉死）：说清是宿主侧授权动作、给出放行命令、附宿主原文', () => {
    const item = hostIssueNotification(frame(1))
    expect(item.kind).toBe('host_issue')
    expect(item.key).toBe(`host:consent_required:${SINCE}`)
    expect(item.title).toBe('Fleet：插件宿主授权失效')
    expect(item.body).toBe(
      'Orca 拒了本插件的宿主调用（consent_required）：宿主认为本插件未启用或授权指纹已过期' +
        '（改过 orca-plugin.json 后最常见）。期间看板数据、观察者投影与任务派发都会静默失效。' +
        '这是宿主侧的授权动作，不是任务失败：请执行 orca plugin enable <插件key> --approve 重新放行，' +
        '或在看板「插件」设置里重新批准。 宿主原文：' +
        'host call "workspace.list" 失败 [consent_required]: plugin is not enabled with current consent'
    )
    expect([...item.title].length).toBeLessThanOrEqual(120)
    expect([...item.body].length).toBeLessThanOrEqual(1000)
  })

  it('另两个码各有自己的标题与短语；未知码兜底不崩', () => {
    expect(
      hostIssueNotification(
        frame(1, { hostIssue: { code: 'capability_denied', since: SINCE, message: '' } })
      ).title
    ).toBe('Fleet：插件能力未授权')
    expect(
      hostIssueNotification(
        frame(1, { hostIssue: { code: 'not_permitted', since: SINCE, message: '' } })
      ).body
    ).toContain('该宿主方法对本 surface 不开放')
    const unknown = hostIssueNotification(
      frame(1, { hostIssue: { code: 'weird_code', since: SINCE, message: '' } })
    )
    expect(unknown.title).toBe('Fleet：宿主调用被拒')
    expect(unknown.body).toContain('宿主以 weird_code 拒绝了插件的调用')
  })

  it('连续 3 帧同一事故：通知恰好 1 条，不刷屏；任务通知照常', async () => {
    const notify = vi.fn(async () => ({ delivered: true }))
    const notifier = createNotificationSync({ notify })
    for (const revision of [1, 2, 3]) {
      await notifier.check(frame(revision))
    }
    const hostCalls = notify.mock.calls.filter(([title]) =>
      title.startsWith('Fleet：插件宿主授权失效')
    )
    expect(hostCalls).toHaveLength(1)
    expect([...notifier.__seen()]).toContain(`host:consent_required:${SINCE}`)
    expect(notifier.__hostPending()).toMatchObject({ delivered: true, attempts: 1 })
  })

  it('恢复一帧：告警收回（不再补宿主通知，事故条已送达），后续帧彻底静默', async () => {
    const notify = vi.fn(async () => ({ delivered: true }))
    const notifier = createNotificationSync({ notify })
    await notifier.check(frame(1))
    await notifier.check(frame(2, { hostIssue: undefined }))
    await notifier.check(frame(3, { hostIssue: undefined }))
    expect(notify).toHaveBeenCalledTimes(2) // 1 宿主 + 1 任务（T-1 待评审）
    expect(notify.mock.calls[0][0]).toBe('Fleet：插件宿主授权失效')
    expect(notifier.__hostPending()).toBeNull()
  })

  it('事故窗口里 notifications.show 也被宿主拒（consent 全挡）：重试到上限，恢复时补一条中断时长', async () => {
    const notify = vi.fn(async (title) => {
      if (title.startsWith('Fleet：插件宿主授权失效')) {
        throw Object.assign(new Error('plugin is not enabled with current consent'), {
          code: 'consent_required'
        })
      }
      return { delivered: true }
    })
    const { now, advance } = clock()
    const notifier = createNotificationSync({ notify, now })
    await notifier.check(frame(1))
    advance(10_000)
    await notifier.check(frame(2))
    advance(10_000)
    await notifier.check(frame(3))
    expect(notifier.__hostPending()).toMatchObject({ attempts: 3, delivered: false })
    advance(10_000)
    await notifier.check(frame(4)) // 第 4 次不再试（上限 3）
    const alertCalls = notify.mock.calls.filter(([title]) =>
      title.startsWith('Fleet：插件宿主授权失效')
    )
    expect(alertCalls).toHaveLength(3)
    // 恢复帧：这条才是用户真正看得到的信号
    advance(10_000)
    await notifier.check(frame(5, { hostIssue: undefined }))
    const recovered = notify.mock.calls.at(-1)
    expect(recovered[0]).toBe('Fleet：宿主授权已恢复（中断 约 1 分钟）')
    expect(recovered[1]).toContain('自 2026-12-08T13:25:08.000Z 起被拒（consent_required）')
    expect(recovered[1]).toContain('反复出现请核对 orca-plugin.json 的 capabilities 声明')
    expect(
      notify.mock.calls.filter(([title]) => title.startsWith('Fleet：宿主授权已恢复'))
    ).toHaveLength(1)
    expect([...notifier.__seen()]).toContain(`host:consent_required:${SINCE}:recovered`)
  })

  it('恢复条只补一次；再来一起新事故（since 变了）重新提醒', async () => {
    let blockAlerts = true
    const notify = vi.fn(async (title) => {
      if (blockAlerts && title === 'Fleet：插件宿主授权失效')
        throw new Error('plugin is not enabled with current consent')
      return { delivered: true }
    })
    const { now, advance } = clock()
    const notifier = createNotificationSync({ notify, now })
    const alerts = () => notify.mock.calls.filter(([title]) => title === 'Fleet：插件宿主授权失效')
    const notes = () =>
      notify.mock.calls.filter(([title]) => title.startsWith('Fleet：宿主授权已恢复'))
    await notifier.check(frame(1, { tasks: [] })) // 事故条被宿主拒（第 1 次尝试）
    advance(60_000)
    await notifier.check(frame(2, { tasks: [], hostIssue: undefined })) // 恢复条补发
    expect(alerts()).toHaveLength(1)
    expect(notes()).toHaveLength(1)
    // 第二起事故：新 since → 新 key → 重新提醒（已过冷却；事故条已送达，故不再补恢复条）。
    blockAlerts = false
    advance(HOST_NOTIFY_COOLDOWN_MS)
    const second = { code: 'consent_required', since: '2026-12-08T13:30:00.000Z', message: '' }
    await notifier.check(frame(3, { tasks: [], hostIssue: second }))
    expect(alerts()).toHaveLength(2)
    expect([...notifier.__seen()]).toContain(`host:consent_required:${second.since}`)
    advance(60_000)
    await notifier.check(frame(4, { tasks: [], hostIssue: undefined }))
    expect(notes()).toHaveLength(1)
  })

  it('flap 防刷屏：两起宿主事故之间受进程内冷却 HOST_NOTIFY_COOLDOWN_MS 挡一道', async () => {
    const notify = vi.fn(async () => ({ delivered: true }))
    const { now, advance } = clock()
    const notifier = createNotificationSync({ notify, now })
    await notifier.check(frame(1, { tasks: [] })) // 事故 A：送达一条，冷却起算
    expect(notify).toHaveBeenCalledTimes(1)
    advance(5_000)
    const second = { code: 'consent_required', since: '2026-12-08T13:25:13.000Z', message: '' }
    await notifier.check(frame(2, { tasks: [], hostIssue: second })) // 冷却内不重推
    expect(notify).toHaveBeenCalledTimes(1)
    advance(HOST_NOTIFY_COOLDOWN_MS)
    await notifier.check(frame(3, { tasks: [], hostIssue: second })) // 冷却过了才补
    expect(notify).toHaveBeenCalledTimes(2)
    await notifier.check(frame(4, { tasks: [], hostIssue: undefined })) // 已送达 → 不补恢复条
    expect(notify).toHaveBeenCalledTimes(2)
  })

  // D26：宿主门禁通知的「检查后再置位」竞态。reflect 每次快照外发都用 void Promise.all 拉起
  // statusBar.sync 与 notifier.check(snapshot)，同一秒内多个并发 check 会在 deliver 的 await
  // 让出期间同时通过 seen 判定 → 一次事故连发多条。下面四例钉在飞登记（同一 key 投递未结束时
  // 后续 check 必须视为已处理）。
  it('并发两个 check 同一起事故：在飞登记拦下第二次，只投递一次（D26 竞态）', async () => {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    // 只挂起第一次投递（模拟「投递尚未完成」的窗口）；后续调用立即回，便于把竞态断言化而非超时。
    let firstCall = true
    const notify = vi.fn(async (title) => {
      if (title === 'Fleet：插件宿主授权失效' && firstCall) {
        firstCall = false
        await gate
      }
      return { delivered: true }
    })
    const notifier = createNotificationSync({ notify })
    const alertCalls = () =>
      notify.mock.calls.filter(([title]) => title === 'Fleet：插件宿主授权失效')

    const first = notifier.check(frame(1, { tasks: [] }))
    const second = notifier.check(frame(1, { tasks: [] }))
    // 第一次 check 仍挂在 gate 上（投递未完成）；第二次走完 seen→在飞判定必须直接返回、不重复投递。
    await second
    expect(alertCalls()).toHaveLength(1)
    release()
    await first
    expect(alertCalls()).toHaveLength(1)
    expect([...notifier.__seen()]).toContain(`host:consent_required:${SINCE}`)
  })

  it('事故条投递失败后在飞标记被清：下一次 check 能且只重试一次（不被永久锁死）', async () => {
    const notify = vi.fn(async (title) => {
      if (title === 'Fleet：插件宿主授权失效')
        throw new Error('plugin is not enabled with current consent')
      return { delivered: true }
    })
    const { now, advance } = clock()
    const notifier = createNotificationSync({ notify, now })
    const alertCalls = () =>
      notify.mock.calls.filter(([title]) => title === 'Fleet：插件宿主授权失效')

    expect(await notifier.check(frame(1, { tasks: [] }))).toEqual([])
    expect(alertCalls()).toHaveLength(1)
    expect(notifier.__hostPending()).toMatchObject({ attempts: 1, delivered: false })
    advance(10_000)
    expect(await notifier.check(frame(2, { tasks: [] }))).toEqual([])
    // 失败不占 seen，但在飞必须已清 → 恰好再试一次（attempts 累加到 2，不是被锁死在第 1 次）。
    expect(alertCalls()).toHaveLength(2)
    expect(notifier.__hostPending()).toMatchObject({ attempts: 2, delivered: false })
    expect([...notifier.__seen()]).not.toContain(`host:consent_required:${SINCE}`)
  })

  it('事故恢复后再次发作（since 变）拿到新 key、重新通知、attempts 从零起算', async () => {
    const notify = vi.fn(async () => ({ delivered: true }))
    const { now, advance } = clock()
    const notifier = createNotificationSync({ notify, now })
    const alertCalls = () =>
      notify.mock.calls.filter(([title]) => title === 'Fleet：插件宿主授权失效')

    await notifier.check(frame(1, { tasks: [] }))
    expect(alertCalls()).toHaveLength(1)
    advance(60_000)
    await notifier.check(frame(2, { tasks: [], hostIssue: undefined })) // 已送达 → 不补恢复条
    const second = { code: 'consent_required', since: '2026-12-08T13:30:00.000Z', message: '' }
    advance(HOST_NOTIFY_COOLDOWN_MS)
    await notifier.check(frame(3, { tasks: [], hostIssue: second }))
    expect(alertCalls()).toHaveLength(2)
    expect([...notifier.__seen()]).toContain(`host:consent_required:${second.since}`)
    expect(notifier.__hostPending()).toMatchObject({
      since: second.since,
      attempts: 1,
      delivered: true
    })
  })

  it('seen 里已有该事故 key：完全静默（不投递、不算一次尝试）', async () => {
    const persist = {
      load: async () => [`host:consent_required:${SINCE}`],
      save: async () => {}
    }
    const notify = vi.fn(async () => ({ delivered: true }))
    const notifier = createNotificationSync({ notify, persist })
    expect(await notifier.check(frame(1, { tasks: [] }))).toEqual([])
    expect(notify).not.toHaveBeenCalled()
    expect(notifier.__hostPending()).toMatchObject({ delivered: true, attempts: 0 })
  })

  it('事故窗口里被拒的任务告警计入恢复条（漏了几条要让人知道）', async () => {
    const notify = vi.fn(async () => {
      throw new Error('consent_required')
    })
    const { now, advance } = clock()
    const notifier = createNotificationSync({ notify, now })
    await notifier.check({
      revision: 1,
      tasks: [task({ id: 'T-1', status: 'failed' }), task({ id: 'T-2', status: 'failed' })],
      projects: [],
      hostIssue: issue
    })
    expect(notifier.__hostPending()).toMatchObject({ suppressed: 2 })
    advance(60_000)
    await notifier.check({ revision: 2, tasks: [], projects: [] })
    expect(notify.mock.calls.at(-1)[1]).toContain('期间有 2 条任务告警没能送达')
  })

  it('去重键落 KV：复用同一张 notify.seen（无新键、无迁移），跨实例不重推', async () => {
    const kv = new Map()
    const persist = {
      load: async () => kv.get('notify.seen') ?? [],
      save: async (keys) => {
        kv.set('notify.seen', keys)
      }
    }
    const notify = vi.fn(async () => ({ delivered: true }))
    const first = createNotificationSync({ notify, persist })
    await first.check(frame(1))
    expect(kv.get('notify.seen')).toContain(`host:consent_required:${SINCE}`)
    const second = createNotificationSync({ notify, persist })
    await second.check(frame(2))
    expect(notify).toHaveBeenCalledTimes(2) // 1 宿主 + 1 任务，且新实例不重推宿主事故
    expect(second.__hostPending()).toMatchObject({ delivered: true })
  })

  it('垃圾入参与无 notify：宿主链路恒 no-op，不炸', async () => {
    expect(await createNotificationSync({ notify: null }).check(frame(1))).toEqual([])
    const notify = vi.fn()
    const notifier = createNotificationSync({ notify })
    for (const junk of [
      null,
      undefined,
      {},
      { hostIssue: 1 },
      { hostIssue: { code: 'x', since: '' } }
    ]) {
      expect(await notifier.check(junk)).toEqual([])
    }
    expect(notify).not.toHaveBeenCalled()
  })
})

describe('链路对拍：observer 轮询 consent_required → 状态栏 danger + 通知各恰好一条 → 恢复收回', () => {
  /**
   * 只给 observer 用到的 store 子集。带一条 queued 任务：F-756 之后「内容与上一帧相同就不发帧」，
   * 三轮轮询要各送达一帧就得每轮造出内容差（用例自己改 `__tasks[0].title`）。
   */
  function chainStore() {
    const audits = []
    const tasks = [
      {
        id: 'T-1',
        title: '第 0 轮',
        prompt: 'p',
        projectId: 'default',
        status: 'queued',
        agentKind: 'qoder',
        updatedAt: '2026-12-08T13:25:08.000Z'
      }
    ]
    return {
      async listTasks() {
        return tasks
      },
      async listEvents() {
        return []
      },
      async countActive() {
        return { active: 0 }
      },
      async appendAudit(kind, detail) {
        audits.push({ kind, detail })
      },
      __audits: audits,
      __tasks: tasks
    }
  }

  /** 假宿主：denied=true 时 workspace.list / agents.list 都按 au 612 的原文被拒。 */
  function chainHost() {
    const state = { denied: true }
    const denyError = () =>
      Object.assign(
        new Error(
          'host call "workspace.list" 失败 [consent_required]: plugin is not enabled with current consent'
        ),
        { code: 'consent_required' }
      )
    return {
      state,
      host: {
        has: () => true,
        workspace: {
          list: async () => {
            if (state.denied) throw denyError()
            return { workspaces: [], truncated: false }
          }
        },
        agent: {
          list: async () => {
            if (state.denied) throw denyError()
            return { agents: [] }
          }
        }
      }
    }
  }

  it('三轮失败：通知 1 条、statusBar.update 的 danger 告警 1 条；恢复一帧：告警收回、不再追加', async () => {
    const store = chainStore()
    const { state, host } = chainHost()
    const posted = []
    const observer = createObserver({
      store,
      host,
      post: (payload) => posted.push(payload),
      now: () => Date.parse('2026-12-08T13:25:08.000Z')
    })
    const calls = []
    const bar = createStatusBarSync({
      call: async (method, params) => {
        calls.push(params)
        return { ok: true }
      }
    })
    const notify = vi.fn(async (title) => {
      calls.push({ notification: title })
      return { delivered: true }
    })
    const notifier = createNotificationSync({ notify })

    for (let i = 0; i < 3; i += 1) {
      store.__tasks[0].title = `第 ${i} 轮（F-756：内容有变才发得出帧）`
      await observer.pollNow()
    }
    expect(posted).toHaveLength(3)
    for (const snap of posted) await Promise.all([bar.sync(snap), notifier.check(snap)])

    const danger = calls.filter((entry) => entry.id === 'fleet-alert' && entry.tone === 'danger')
    expect(danger).toHaveLength(1)
    expect(danger[0].text).toBe('⚠ 需你处理：宿主授权失效')
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toBe('Fleet：插件宿主授权失效')

    // 恢复：observer 清字段 → 状态栏回到正常态（告警收回），通知不再补。
    state.denied = false
    await observer.pollNow()
    const recovered = posted[posted.length - 1]
    expect('hostIssue' in recovered).toBe(false)
    await Promise.all([bar.sync(recovered), notifier.check(recovered)])
    // PRD §2.2：收回告警的帧也带常态 tooltip，宿主持久的事故文案必须被覆盖掉。
    const lastAlert = calls.filter((entry) => entry.id === 'fleet-alert').at(-1)
    expect(lastAlert).toEqual({
      id: 'fleet-alert',
      visible: false,
      tooltip: expect.any(String)
    })
    expect(lastAlert.tooltip).not.toContain('重新批准')
    expect(notify).toHaveBeenCalledTimes(1)
    expect(store.__audits.filter((entry) => entry.kind === 'observer.host_denied')).toHaveLength(1)
    expect(store.__audits.filter((entry) => entry.kind === 'observer.host_recovered')).toHaveLength(
      1
    )
  })
})

describe('createNotificationSync（去重 + 静默失败）', () => {
  const snapshot = {
    revision: 1,
    tasks: [
      task({ id: 'T-1', status: 'wait_review' }),
      task({
        id: 'T-2',
        status: 'pending_approval',
        needsYou: { kind: 'approve', question: null }
      }),
      task({ id: 'T-3', status: 'failed' }),
      task({ id: 'T-4', status: 'running', needsYou: null })
    ],
    projects: []
  }

  it('onSent 记账：宿主回 {delivered:true} 记 true、回非布尔记 null；抛错记 error 且不影响链路', async () => {
    const infos = []
    const notify = vi.fn(async (title) =>
      title.includes('T-1') ? { delivered: true } : { delivered: 'yes' }
    )
    const notifier = createNotificationSync({ notify, onSent: (info) => infos.push(info) })
    await notifier.check(snapshot)
    expect(infos).toHaveLength(3)
    expect(infos[0]).toEqual({ kind: 'wait_review', title: 'Fleet：T-1 待评审', delivered: true })
    expect(infos[1].delivered).toBeNull()

    const boom = vi.fn(async () => {
      throw new Error('capability not granted')
    })
    const errs = []
    const n2 = createNotificationSync({ notify: boom, onSent: (info) => errs.push(info) })
    expect(await n2.check(snapshot)).toEqual([])
    expect(errs).toHaveLength(3)
    expect(errs[0].delivered).toBeNull()
    expect(errs[0].error).toContain('capability not granted')
    expect(n2.__errors()).toBe(3)
  })

  it('onSent 自身抛错被吞：通知照发、去重照常', async () => {
    const notify = vi.fn(async () => ({ delivered: false }))
    const notifier = createNotificationSync({
      notify,
      onSent: () => {
        throw new Error('audit down')
      }
    })
    const sent = await notifier.check(snapshot)
    expect(sent).toHaveLength(3)
    expect(notify).toHaveBeenCalledTimes(3)
    expect([...notifier.__seen()]).toContain('T-1:wait_review')
  })

  it('每任务每类恰好一次：再来一帧相同快照不发；新任务才发', async () => {
    const notify = vi.fn(async () => ({ delivered: true }))
    const notifier = createNotificationSync({ notify })
    const sent = await notifier.check(snapshot)
    expect(sent.map((entry) => entry.kind)).toEqual(['wait_review', 'needs_you', 'failed'])
    expect(notify).toHaveBeenCalledTimes(3)
    expect(notify.mock.calls[0]).toEqual([
      'Fleet：T-1 待评审',
      '「修 #100」已完成待评审，去作战地图通过或驳回。'
    ])

    expect(await notifier.check(snapshot)).toEqual([])
    expect(notify).toHaveBeenCalledTimes(3)
    expect([...notifier.__seen()].sort()).toEqual([
      'T-1:wait_review',
      'T-2:needs_you',
      'T-3:failed'
    ])

    await notifier.check({
      ...snapshot,
      revision: 2,
      tasks: [...snapshot.tasks, task({ id: 'T-5', status: 'failed' })]
    })
    expect(notify).toHaveBeenCalledTimes(4)
  })

  it('notify 抛错静默吞掉并计数；先记账后发送——失败也不在下一帧重发（防刷屏）', async () => {
    const notify = vi.fn(async () => {
      throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
    })
    const notifier = createNotificationSync({ notify })
    await expect(notifier.check(snapshot)).resolves.toEqual([])
    expect(notifier.__errors()).toBe(3)
    expect(await notifier.check(snapshot)).toEqual([])
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it('notify=null（宿主不可用）恒 no-op；垃圾快照不炸', async () => {
    expect(await createNotificationSync({ notify: null }).check(snapshot)).toEqual([])
    const notify = vi.fn()
    const notifier = createNotificationSync({ notify })
    for (const junk of [null, undefined, {}, { tasks: 'nope' }]) {
      expect(await notifier.check(junk)).toEqual([])
    }
    expect(notify).not.toHaveBeenCalled()
  })

  // 真机证伪内存去重：worker 的 activate 会随宿主唤醒重复执行（每 20 秒一整轮重放的实录），
  // 所以去重表必须能跨实例存活。下面三例钉住 KV 通道。
  it('persist：跨实例去重——新 notifier 从 KV 载入历史 key 后不再重推', async () => {
    const kv = new Map()
    const persist = {
      load: async () => kv.get('notify.seen') ?? null,
      save: async (keys) => {
        kv.set('notify.seen', keys)
      }
    }
    const notify = vi.fn(async () => ({ delivered: true }))
    const first = createNotificationSync({ notify, persist })
    expect((await first.check(snapshot)).map((s) => s.kind)).toEqual([
      'wait_review',
      'needs_you',
      'failed'
    ])
    expect(kv.get('notify.seen')).toContain('T-1:wait_review')

    const second = createNotificationSync({ notify, persist })
    expect(await second.check(snapshot)).toEqual([])
    expect(notify).toHaveBeenCalledTimes(3)

    await second.check({
      ...snapshot,
      tasks: [...snapshot.tasks, task({ id: 'T-6', status: 'wait_review' })]
    })
    expect(notify).toHaveBeenCalledTimes(4)
  })

  it('persist：只在真发出通知时写 KV；未发出的帧不写', async () => {
    const saves = []
    const kv = { load: async () => [], save: (keys) => saves.push(keys) }
    const notify = vi.fn(async () => ({ delivered: true }))
    const notifier = createNotificationSync({ notify, persist: kv })
    await notifier.check(snapshot)
    expect(saves).toHaveLength(1)
    await notifier.check(snapshot)
    expect(saves).toHaveLength(1)
  })

  it('persist 坏掉（load 抛 / save 抛 / 形状不对）→ 退回内存语义，通知照发', async () => {
    const notify = vi.fn(async () => ({ delivered: true }))
    const boom = createNotificationSync({
      notify,
      persist: {
        load: async () => {
          throw new Error('kv locked')
        },
        save: async () => {
          throw new Error('kv readonly')
        }
      }
    })
    expect((await boom.check(snapshot)).map((s) => s.kind)).toEqual([
      'wait_review',
      'needs_you',
      'failed'
    ])
    expect(await boom.check(snapshot)).toEqual([])
    expect(notify).toHaveBeenCalledTimes(3)
    expect(createNotificationSync({ notify, persist: { load: 1 } })).toBeTruthy()
  })

  it('persist：表长封顶 NOTIFY_SEEN_MAX，保留最新', async () => {
    let saved = null
    const notify = vi.fn(async () => ({ delivered: true }))
    const notifier = createNotificationSync({
      notify,
      persist: {
        load: async () => [],
        save: (keys) => {
          saved = keys
        }
      }
    })
    const many = {
      tasks: Array.from({ length: NOTIFY_SEEN_MAX + 40 }, (_, i) =>
        task({ id: `T-${i}`, status: 'failed' })
      )
    }
    await notifier.check(many)
    expect(saved).toHaveLength(NOTIFY_SEEN_MAX)
    expect(saved[saved.length - 1]).toBe(`T-${NOTIFY_SEEN_MAX + 39}:failed`)
  })
})
