// worker/observer/agent-reconcile.mjs 回归测试：D11 对账纯函数。
// 口径：只认 state=done + 任务仍 running + 能按 terminalId/paneKey 匹配上；无头/匹配不到/
// working|blocked|waiting 一律不产出（绝不能据「匹配不到」判失败或丢失）。

import { describe, expect, it } from 'vitest'

import { reconcileAgentDone, resolveAgentTaskWorkspaceId } from './agent-reconcile.mjs'

const runningTask = (over = {}) => ({
  taskId: 'T-1',
  status: 'running',
  paneKey: 'term-1',
  ...over
})
const doneAgent = (over = {}) => ({
  terminalId: 'term-1',
  state: 'done',
  stateStartedAt: 1_700_000_001_000,
  ...over
})

describe('reconcileAgentDone：命中口径', () => {
  it('done + 任务 running + paneKey 匹配 → 产出一项（taskId/terminalId/state/stateStartedAt/sessionId）', () => {
    const hits = reconcileAgentDone({
      tasks: [runningTask()],
      agents: [doneAgent({ sessionId: 'sess-1' })]
    })
    expect(hits).toEqual([
      {
        taskId: 'T-1',
        terminalId: 'term-1',
        state: 'done',
        stateStartedAt: 1_700_000_001_000,
        sessionId: 'sess-1'
      }
    ])
  })

  it('用 terminalId 匹配（任务键为 terminalId 而非 paneKey）同样命中', () => {
    const hits = reconcileAgentDone({
      tasks: [{ taskId: 'T-2', status: 'running', terminalId: 'term-2' }],
      agents: [doneAgent({ terminalId: 'term-2', stateStartedAt: 42 })]
    })
    expect(hits).toEqual([
      { taskId: 'T-2', terminalId: 'term-2', state: 'done', stateStartedAt: 42 }
    ])
  })

  it('宿主没给 stateStartedAt → 命中但 stateStartedAt 归一为 null；无 sessionId 时字段缺省', () => {
    const hits = reconcileAgentDone({
      tasks: [runningTask()],
      agents: [{ terminalId: 'term-1', state: 'done' }]
    })
    expect(hits).toEqual([
      { taskId: 'T-1', terminalId: 'term-1', state: 'done', stateStartedAt: null }
    ])
    expect(hits[0]).not.toHaveProperty('sessionId')
  })

  it('一个任务最多一条：同终端多行也只产出一次', () => {
    const hits = reconcileAgentDone({
      tasks: [runningTask()],
      agents: [doneAgent(), doneAgent({ sessionId: 'again' })]
    })
    expect(hits).toHaveLength(1)
  })
})

describe('reconcileAgentDone：一律不产出的情形', () => {
  it('agent state 为 working/blocked/waiting 不产出', () => {
    for (const state of ['working', 'blocked', 'waiting']) {
      expect(
        reconcileAgentDone({ tasks: [runningTask()], agents: [doneAgent({ state })] })
      ).toEqual([])
    }
  })

  it('任务已非 running（如 wait_review/done/paused）不产出', () => {
    for (const status of ['wait_review', 'done', 'paused', 'queued', 'failed']) {
      expect(
        reconcileAgentDone({ tasks: [runningTask({ status })], agents: [doneAgent()] })
      ).toEqual([])
    }
  })

  it('terminalId/paneKey 匹配不上 → 不产出（不能据此判失败/丢失）', () => {
    expect(
      reconcileAgentDone({
        tasks: [runningTask()],
        agents: [doneAgent({ terminalId: 'other-term' })]
      })
    ).toEqual([])
  })

  it('无头任务（时间线没有 launched 的 paneKey/terminalId）不参与对账', () => {
    expect(
      reconcileAgentDone({
        tasks: [{ taskId: 'T-3', status: 'running' }],
        agents: [doneAgent({ terminalId: 'term-3' })]
      })
    ).toEqual([])
  })

  it('脏输入/空输入返回空数组不抛错', () => {
    expect(reconcileAgentDone()).toEqual([])
    expect(reconcileAgentDone({})).toEqual([])
    expect(reconcileAgentDone({ tasks: null, agents: null })).toEqual([])
    expect(reconcileAgentDone({ tasks: [null, 7, {}], agents: [null, {}] })).toEqual([])
  })
})

// D14：running 任务 → workspace.list 行 id 的解析（agents.list 的 workspaceId 参数口径）。
describe('resolveAgentTaskWorkspaceId：任务所在 workspace', () => {
  const WT = 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-56'
  const rows = [
    { id: 'identity:w56', path: WT },
    { id: 'identity:wX', path: 'C:/Users/Admin/orca/workspaces/other/agent-T-99' }
  ]

  it('launched.runId 与行 id 逐字相等 → 用该 id（路径不同也不影响）', () => {
    expect(
      resolveAgentTaskWorkspaceId({ runId: 'identity:w56', worktreePath: 'D:/wrong' }, rows)
    ).toBe('identity:w56')
  })

  it('没有可用 runId 时按 worktreePath 归一化唯一匹配（反斜杠、大小写、末尾斜杠）', () => {
    const backslashPath =
      String.raw`c:\users\admin\ORCA\workspaces\orca-fleet-console\agent-T-56` + '\\'
    expect(resolveAgentTaskWorkspaceId({ worktreePath: backslashPath }, rows)).toBe('identity:w56')
  })

  it('runId 不在列表但路径命中 → 仍能解析', () => {
    expect(resolveAgentTaskWorkspaceId({ runId: 'identity:gone', worktreePath: WT }, rows)).toBe(
      'identity:w56'
    )
  })

  it('路径同值多行（双主机双胞胎）无法确定 → null（保留无参兜底）', () => {
    expect(
      resolveAgentTaskWorkspaceId({ worktreePath: WT }, [
        { id: 'identity:a', path: WT },
        { id: 'identity:b', path: WT }
      ])
    ).toBeNull()
  })

  it('没有任何线索 / 脏输入 → null 且不抛错', () => {
    expect(resolveAgentTaskWorkspaceId({}, rows)).toBeNull()
    expect(resolveAgentTaskWorkspaceId({ worktreePath: '   ' }, rows)).toBeNull()
    expect(resolveAgentTaskWorkspaceId({ worktreePath: WT }, [])).toBeNull()
    expect(resolveAgentTaskWorkspaceId(null, rows)).toBeNull()
    expect(resolveAgentTaskWorkspaceId({ runId: 'identity:w56' }, null)).toBeNull()
  })
})
