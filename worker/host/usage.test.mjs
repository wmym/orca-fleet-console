/**
 * worker/host/usage.mjs 回归测试（F-303 TUI token 采集的差分口径）。
 * 这里守住最贵的一条不变量：**updateUsage 是增量语义，累计值必须差分后才入账**——
 * 把 computeUsageCredit 改成「直接返回观测值」，第二轮入账就会翻倍，本文件必红。
 */

import { describe, expect, it } from 'vitest'

import {
  AGENT_SESSION_LIST_LIMIT,
  RUNNER_USAGE_UNSUPPORTED,
  TUI_USAGE_STATUSES,
  computeUsageCredit,
  sumWorkspaceSessionTokens,
  sumWorkspacesSessionTokens
} from './usage.mjs'

const session = (workspaceId, totalTokens, extra = {}) => ({
  sessionId: `s-${workspaceId}-${totalTokens}`,
  agent: 'qoder',
  title: '会话',
  workspaceId,
  hostId: 'local',
  branch: null,
  createdAt: 1,
  updatedAt: 2,
  messageCount: 4,
  totalTokens,
  running: true,
  ...extra
})

describe('sumWorkspaceSessionTokens', () => {
  it('只累加 workspaceId 精确匹配的行（同页里混着别的 workspace 的会话）', () => {
    expect(
      sumWorkspaceSessionTokens([session('w1', 100), session('w2', 900), session('w1', 50)], 'w1')
    ).toBe(150)
  })

  it('同一 workspace 的多个会话全计（答复续跑会留下多条会话）', () => {
    expect(
      sumWorkspaceSessionTokens([session('w1', 10), session('w1', 20), session('w1', 30)], 'w1')
    ).toBe(60)
  })

  it('workspaceId 为 null 的行不计（本机历史里归不到任务的会话，见 host 注释）', () => {
    expect(sumWorkspaceSessionTokens([session(null, 5000)], 'w1')).toBe(0)
  })

  it('脏值不参与：非有限数/负数/字符串按 0 计，缺字段的行不抛', () => {
    expect(
      sumWorkspaceSessionTokens(
        [
          session('w1', Number.NaN),
          session('w1', -700),
          { workspaceId: 'w1', totalTokens: '1200' },
          { workspaceId: 'w1' },
          null,
          'nope',
          session('w1', 42)
        ],
        'w1'
      )
    ).toBe(42)
  })

  it('期望 workspaceId 缺失/为空 → 0（没有可反查的 workspace 就不入账）', () => {
    expect(sumWorkspaceSessionTokens([session('w1', 100)], null)).toBe(0)
    expect(sumWorkspaceSessionTokens([session('w1', 100)], '')).toBe(0)
  })

  it('sessions 不是数组（宿主返回残缺）→ 0', () => {
    expect(sumWorkspaceSessionTokens(undefined, 'w1')).toBe(0)
    expect(sumWorkspaceSessionTokens({ sessions: [] }, 'w1')).toBe(0)
  })
})

/**
 * 5.4（CodeRabbit 5020688318）：任务的 token 分散在**历次** launched 的多个 workspace 里
 * （换 worktree 的续跑轮会留下新会话），求和必须按 workspace 集合算，且同一条会话不能被两个
 * workspace 各计一次——这条通道的已知偏差只能是漏记，不能是虚高。
 */
describe('sumWorkspacesSessionTokens（多 workspace 求和 + 按 sessionId 去重）', () => {
  it('集合命中的 workspace 全计，集合外与 null 的行都不计', () => {
    expect(
      sumWorkspacesSessionTokens(
        [
          session('w1', 100),
          session('w2', 50),
          session('w3', 9000),
          session(null, 7000),
          { workspaceId: '   ', totalTokens: 10 }
        ],
        ['w1', 'w2']
      )
    ).toBe(150)
  })

  it('同一 sessionId 跨 workspace 只计第一次（同会话双计会虚高水位线）', () => {
    expect(
      sumWorkspacesSessionTokens(
        [
          session('w1', 100, { sessionId: 'shared' }),
          session('w2', 100, { sessionId: 'shared' }),
          session('w2', 30)
        ],
        ['w1', 'w2']
      )
    ).toBe(130)
  })

  it('没有可用 sessionId 的行不去重（宿主残缺行逐行计），脏值仍按 0 计', () => {
    expect(
      sumWorkspacesSessionTokens(
        [
          { workspaceId: 'w1', totalTokens: 10 },
          { workspaceId: 'w1', totalTokens: 20 },
          { workspaceId: 'w2', sessionId: '', totalTokens: 5 },
          { workspaceId: 'w2', sessionId: Number.NaN, totalTokens: '1200' },
          { workspaceId: 'w2', totalTokens: Number.NaN },
          null,
          'nope'
        ],
        new Set(['w1', 'w2'])
      )
    ).toBe(35)
  })

  it('期望集合为空/脏（null、非数组、全空白 id）→ 0，一个 workspace 都不匹配', () => {
    const rows = [session('w1', 100)]
    expect(sumWorkspacesSessionTokens(rows, [])).toBe(0)
    expect(sumWorkspacesSessionTokens(rows, null)).toBe(0)
    expect(sumWorkspacesSessionTokens(rows, undefined)).toBe(0)
    expect(sumWorkspacesSessionTokens(rows, ['', null, 42])).toBe(0)
    expect(sumWorkspacesSessionTokens(rows, 'w1')).toBe(0)
  })

  it('sessions 非数组 → 0', () => {
    expect(sumWorkspacesSessionTokens(undefined, ['w1'])).toBe(0)
    expect(sumWorkspacesSessionTokens({ sessions: [] }, ['w1'])).toBe(0)
  })

  it('与单 workspace 版同口径（单 workspace 就是集合大小 1 的特例，两处不会分叉）', () => {
    const rows = [session('w1', 100), session('w2', 900), session('w1', 50), session(null, 9)]
    expect(sumWorkspacesSessionTokens(rows, ['w1'])).toBe(sumWorkspaceSessionTokens(rows, 'w1'))
    expect(sumWorkspacesSessionTokens(rows, ['w1'])).toBe(150)
  })
})

describe('computeUsageCredit（差分入账：观测累计 − 已入账水位线）', () => {
  it('首次入账：credited 为 null/0 时把观测累计全额计入', () => {
    expect(computeUsageCredit(1200, null)).toBe(1200)
    expect(computeUsageCredit(1200, 0)).toBe(1200)
  })

  it('第二轮只补差额：重复入账会翻倍（这条是本模块存在的理由）', () => {
    expect(computeUsageCredit(1200, 700)).toBe(500)
    // 连续两轮模拟：观测值从 1200 涨到 1300，入账只会 +100
    const first = computeUsageCredit(1200, 0)
    const second = computeUsageCredit(1300, first)
    expect(second).toBe(100)
  })

  it('观测值不变 → 0（不动账，不会每 tick 重复累加）', () => {
    expect(computeUsageCredit(1200, 1200)).toBe(0)
  })

  it('观测值变小（历史被裁剪 / 宿主暂时查不到该 workspace）→ 0，绝不倒扣', () => {
    expect(computeUsageCredit(0, 1200)).toBe(0)
    expect(computeUsageCredit(1000, 1200)).toBe(0)
  })

  it('非有限数/负数/字符串观测值 → 0', () => {
    expect(computeUsageCredit(Number.NaN, 0)).toBe(0)
    expect(computeUsageCredit(Infinity, 0)).toBe(0)
    expect(computeUsageCredit(undefined, 0)).toBe(0)
    expect(computeUsageCredit(null, 0)).toBe(0)
    expect(computeUsageCredit('1200', 0)).toBe(0)
    expect(computeUsageCredit(-500, 0)).toBe(0)
  })

  it('返回值是整数（store.asCount 接受有限数，但账本要的是 token 个数）', () => {
    expect(computeUsageCredit(1200.9, 0)).toBe(1200)
    expect(Number.isInteger(computeUsageCredit(1001, 10))).toBe(true)
  })
})

describe('采集口径常量', () => {
  it('只采 running / wait_review（done/failed 已收口，queued 还没跑）', () => {
    expect([...TUI_USAGE_STATUSES].sort()).toEqual(['running', 'wait_review'])
  })

  it('listSessions 单页上限对齐 host 的 200', () => {
    expect(AGENT_SESSION_LIST_LIMIT).toBe(200)
  })

  it('usage_unsupported code 非空（runner 抛、scheduler 认，两边共用一个字面量）', () => {
    expect(typeof RUNNER_USAGE_UNSUPPORTED).toBe('string')
    expect(RUNNER_USAGE_UNSUPPORTED).not.toBe('')
  })
})
