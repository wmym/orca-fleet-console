// F-505 状态栏同步的回归测试：期望值全部硬编码，revert status-bar.mjs 的口径/去重/截断
// 任何一处都会红。并发口径与 src/mini-projection.mjs miniCapacity 对拍（同一份数据两处
// 算出不同数字正是这条测试要拦的）；manifest（orca-plugin.json）与代码常量的一致性也钉死。
// 宿主门禁告警（D5）：danger 级压过任务告警、恢复即收回、update 被拒时不占去重位。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

import {
  STATUS_BAR_ITEMS,
  STATUS_BAR_TEXT_MAX,
  STATUS_BAR_TOOLTIP_MAX,
  createStatusBarSync,
  statusBarPatches,
  statusAlert,
  statusHostIssue,
  statusPulse
} from './status-bar.mjs'
import { FLEET_COMMANDS } from './commands.mjs'
import { miniCapacity } from '../../src/mini-projection.mjs'

const MANIFEST = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../orca-plugin.json', import.meta.url)), 'utf8')
)

const task = (id, status, lane) => ({ id, title: `任务 ${id}`, status, lane })

describe('statusBarPatches（纯函数）', () => {
  it('空快照 → 名额 0/0 + 告警项隐藏', () => {
    expect(statusBarPatches({ revision: 1, tasks: [], projects: [] })).toEqual([
      { id: 'fleet-running', patch: { text: '运行中 0 / 名额 0', tone: 'neutral' } },
      { id: 'fleet-alert', patch: { visible: false } }
    ])
  })

  it('running+wait_review 占槽（queued 不占），cap=min(globalCap, Σlimit) 与 miniCapacity 对拍', () => {
    const snapshot = {
      revision: 2,
      tasks: [
        task('T-1', 'running', 'running'),
        task('T-2', 'wait_review', 'review'),
        task('T-3', 'queued', 'queued'),
        task('T-4', 'done', 'done')
      ],
      projects: [
        { id: 'a', name: 'A', active: 2, limit: 3 },
        { id: 'b', name: 'B', active: 1, limit: 5 }
      ],
      globalCap: 8
    }
    const pulse = statusPulse(snapshot)
    expect(pulse.used).toBe(2)
    expect(pulse.cap).toBe(8)
    expect(pulse.label).toBe('运行中 2 / 名额 8')
    // 口径对拍：面板 miniCapacity 的数字/文案必须逐字一致。
    const mini = miniCapacity(snapshot)
    expect(pulse.label).toBe(mini.label)
    expect(pulse.used).toBe(mini.used)
    expect(pulse.cap).toBe(mini.cap)
    // globalCap 压低名额的分支
    const squeezed = { ...snapshot, globalCap: 5 }
    expect(statusPulse(squeezed).label).toBe('运行中 2 / 名额 5')
    expect(statusPulse(squeezed).label).toBe(miniCapacity(squeezed).label)
  })

  it('告警文本 = ⚠ 待审 n · 需你 m，tone=warning；两者为 0 时 visible:false', () => {
    const snapshot = {
      revision: 3,
      tasks: [
        task('T-1', 'wait_review', 'review'),
        task('T-2', 'wait_review', 'review'),
        task('T-3', 'paused', 'needs_you'),
        task('T-4', 'running', 'running')
      ],
      projects: [{ id: 'a', name: 'A', active: 2, limit: 3 }]
    }
    expect(statusAlert(snapshot)).toMatchObject({ alert: 3, review: 2, needs: 1 })
    const [running, alert] = statusBarPatches(snapshot)
    expect(alert.patch).toEqual({ visible: true, text: '⚠ 待审 2 · 需你 1', tone: 'warning' })
    expect(running.patch.tone).toBe('accent')
  })

  it('文本一律截到 64 字符内（宿主拒超长参）', () => {
    const huge = {
      revision: 4,
      tasks: Array.from({ length: 1000 }, (_, i) => task(`T-${i}`, 'wait_review', 'review')),
      projects: [{ id: 'a', name: 'A', active: 1, limit: 9_999_999 }]
    }
    const [, alert] = statusBarPatches(huge)
    expect(alert.patch.text.length).toBeLessThanOrEqual(STATUS_BAR_TEXT_MAX)
    const [running] = statusBarPatches(huge)
    expect(running.patch.text.length).toBeLessThanOrEqual(STATUS_BAR_TEXT_MAX)
  })
})

describe('宿主门禁告警（statusHostIssue / hostIssue 优先级，真机缺陷 D5）', () => {
  const issue = {
    code: 'consent_required',
    message: 'plugin is not enabled with current consent',
    since: '2026-12-08T13:25:08.000Z'
  }
  const snapshot = {
    revision: 9,
    tasks: [task('T-1', 'wait_review', 'review'), task('T-2', 'paused', 'needs_you')],
    projects: [{ id: 'a', name: 'A', active: 1, limit: 3 }],
    hostIssue: issue
  }

  it('code → 文案映射（danger 级、text ≤64、tooltip ≤256 且点名宿主侧动作与放行命令）', () => {
    expect(statusHostIssue(null)).toBeNull()
    expect(statusHostIssue({ tasks: [] })).toBeNull()
    expect(statusHostIssue({ hostIssue: null })).toBeNull()
    expect(statusHostIssue({ hostIssue: { message: 'x' } })).toBeNull()
    expect(statusHostIssue({ hostIssue: { code: '' } })).toBeNull()
    for (const code of ['consent_required', 'capability_denied', 'not_permitted', 'whatever']) {
      const out = statusHostIssue({ hostIssue: { ...issue, code } })
      expect(out.code).toBe(code)
      expect(out.tone).toBe('danger')
      expect([...out.text].length).toBeLessThanOrEqual(STATUS_BAR_TEXT_MAX)
      expect(out.text.startsWith('⚠ 需你处理：')).toBe(true)
      expect(out.tooltip).toContain('不是任务失败')
      expect(out.tooltip).toContain('orca plugin enable')
      expect([...out.tooltip].length).toBeLessThanOrEqual(STATUS_BAR_TOOLTIP_MAX)
    }
    expect(statusHostIssue({ hostIssue: issue }).text).toBe('⚠ 需你处理：宿主授权失效')
    expect(statusHostIssue({ hostIssue: { ...issue, code: 'capability_denied' } }).text).toBe(
      '⚠ 需你处理：能力未授权'
    )
  })

  it('patch 优先级：hostIssue 压过任务告警；running 项转 accent', () => {
    const [running, alert] = statusBarPatches(snapshot)
    expect(running.patch.tone).toBe('accent')
    expect(alert.patch).toEqual({
      visible: true,
      text: '⚠ 需你处理：宿主授权失效',
      tone: 'danger',
      tooltip: statusHostIssue(snapshot).tooltip
    })
  })

  it('恢复（字段缺省）后回到任务口径：不是留一条永久红色', () => {
    const [, during] = statusBarPatches(snapshot)
    const [, after] = statusBarPatches({ ...snapshot, hostIssue: undefined })
    expect(after.patch).toEqual({ visible: true, text: '⚠ 待审 1 · 需你 1', tone: 'warning' })
    expect(after.patch).not.toEqual(during.patch)
    const [, clean] = statusBarPatches({ revision: 10, tasks: [], projects: [] })
    expect(clean.patch).toEqual({ visible: false })
  })

  it('sync 层：事故帧发 danger patch，恢复帧发回收 patch，各恰好一次（同帧重复被去重）', async () => {
    const call = vi.fn(async () => ({ ok: true }))
    const bar = createStatusBarSync({ call })
    await bar.sync({ revision: 1, tasks: [], projects: [] })
    expect(call).toHaveBeenCalledTimes(2)
    await bar.sync(snapshot)
    const alerts = () => call.mock.calls.filter((entry) => entry[1].id === 'fleet-alert')
    expect(alerts()).toHaveLength(2)
    expect(alerts()[1][1].tone).toBe('danger')
    await bar.sync({ ...snapshot, revision: 2 })
    expect(alerts()).toHaveLength(2) // 同一事故不重发
    await bar.sync({ ...snapshot, hostIssue: undefined, revision: 3 })
    expect(alerts()).toHaveLength(3)
    expect(alerts()[2][1]).toEqual({
      id: 'fleet-alert',
      visible: true,
      text: '⚠ 待审 1 · 需你 1',
      tone: 'warning'
    })
  })

  it('consent 窗口里 statusBar.update 自身也被宿主拒：失败不占去重位，恢复后可送达', async () => {
    let reject = true
    const call = vi.fn(async () => {
      if (reject)
        throw Object.assign(new Error('plugin is not enabled with current consent'), {
          code: 'consent_required'
        })
      return { ok: true }
    })
    const bar = createStatusBarSync({ call })
    expect(await bar.sync(snapshot)).toEqual([])
    expect(bar.__errors()).toBeGreaterThan(0)
    reject = false
    const sent = await bar.sync({ ...snapshot, revision: 2 })
    expect(sent.map((entry) => entry.id)).toEqual(['fleet-running', 'fleet-alert'])
  })
})

describe('createStatusBarSync（host.call 注入）', () => {
  const snapshot = {
    revision: 1,
    tasks: [task('T-1', 'running', 'running')],
    projects: [{ id: 'a', name: 'A', active: 1, limit: 3 }]
  }

  it('首次 sync 发两条 update；同快照再来一次不发（节流去重）；变化后重发', async () => {
    const call = vi.fn(async () => ({ ok: true }))
    const bar = createStatusBarSync({ call })
    const first = await bar.sync(snapshot)
    expect(call).toHaveBeenCalledTimes(2)
    expect(first.map((entry) => entry.id)).toEqual(['fleet-running', 'fleet-alert'])
    expect(call.mock.calls[0][0]).toBe('statusBar.update')
    expect(call.mock.calls[0][1]).toEqual({
      id: 'fleet-running',
      text: '运行中 1 / 名额 3',
      tone: 'neutral'
    })

    const second = await bar.sync({ ...snapshot, revision: 2 })
    expect(second).toEqual([])
    expect(call).toHaveBeenCalledTimes(2)

    await bar.sync({
      ...snapshot,
      revision: 3,
      tasks: [...snapshot.tasks, task('T-2', 'wait_review', 'review')]
    })
    expect(call).toHaveBeenCalledTimes(4)
    expect(call.mock.calls[3][1]).toEqual({
      id: 'fleet-alert',
      visible: true,
      text: '⚠ 待审 1 · 需你 0',
      tone: 'warning'
    })
  })

  it('host.call 失败吞掉并计数，坏 patch 不占去重位（下一帧重试）', async () => {
    let fail = true
    const call = vi.fn(async () => {
      if (fail) throw Object.assign(new Error('capability_denied'), { code: 'capability_denied' })
      return { ok: true }
    })
    const bar = createStatusBarSync({ call })
    await expect(bar.sync(snapshot)).resolves.toEqual([])
    expect(bar.__errors()).toBe(2)
    fail = false
    const retried = await bar.sync(snapshot)
    expect(retried.length).toBe(2)
    expect(bar.__errors()).toBe(2)
  })

  it('call=null（宿主没有 host.call）时恒 no-op', async () => {
    const bar = createStatusBarSync({ call: null })
    expect(await bar.sync(snapshot)).toEqual([])
  })
})

describe('manifest ↔ 代码一致性（orca-plugin.json）', () => {
  it('statusBarItems 就是 fleet-running / fleet-alert，命令均已在 contributes.commands 声明', () => {
    const items = MANIFEST.contributes.statusBarItems
    expect(items.map((item) => item.id)).toEqual([STATUS_BAR_ITEMS.running, STATUS_BAR_ITEMS.alert])
    const commandIds = MANIFEST.contributes.commands.map((command) => command.id)
    for (const item of items) {
      expect(commandIds, `状态栏项 ${item.id} 引用的命令要已声明`).toContain(item.command)
      expect([...item.text].length).toBeLessThanOrEqual(STATUS_BAR_TEXT_MAX)
      expect(['neutral', 'accent', 'success', 'warning', 'danger']).toContain(item.tone)
      // manifest 声明层没有 visible 字段（patch-only）；初始文本不得写死告警语义。
      expect('visible' in item).toBe(false)
    }
  })

  it('contributes.commands 与 FLEET_COMMANDS 一一对应，notifications:show / workspace:write capability 已声明', () => {
    expect(MANIFEST.contributes.commands.map((command) => command.id).sort()).toEqual(
      Object.values(FLEET_COMMANDS).sort()
    )
    const kinds = MANIFEST.capabilities.map((capability) => capability.kind)
    expect(kinds).toContain('notifications:show')
    // editor.open（fleet.openBoard 走它）的 capability（plugin-host-api-workspace-methods.ts:367-376）。
    expect(kinds).toContain('workspace:write')
  })
})
