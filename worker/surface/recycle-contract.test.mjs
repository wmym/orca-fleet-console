// F-741 §2.2.2 里那三条 RECYCLE_* 闭集成员用例，F-750 从 host/deps-shell-contract.test.mjs:104-130
// 逐字节搬来（用例文案与期望数组一字未改）。DEPS_SHELL_REASONS 那条留在原格——它是 deps-shell 自己的枚举。
// 钉住的是「往表里加一个值、或改一个值，对应那条必须红」；枚举住在哪一格不影响这条执法。

import { describe, expect, it } from 'vitest'

import {
  RECYCLE_DIRECTORY_STATES,
  RECYCLE_OUTCOMES,
  RECYCLE_PARAM_KEYS
} from './recycle-contract.mjs'

describe('F-741 §2.2.2 闭集的字面成员：往表里加一个值、或改一个值，对应那条必须红', () => {
  it('RECYCLE_PARAM_KEYS 就这五个键，一个不多', () => {
    expect([...RECYCLE_PARAM_KEYS]).toEqual(['apply', 'taskId', 'limit', 'repo', 'allRepos'])
  })

  it('RECYCLE_OUTCOMES 就这九个结局，一个不多', () => {
    expect([...RECYCLE_OUTCOMES]).toEqual([
      'dry_run',
      'out_of_scope',
      'recycled',
      'recycled_dir_pending',
      'branch_delete_refused',
      'remove_failed',
      'deferred_by_limit',
      'deps_via_worktree',
      // PRD §3.2：扫描没读完 = 一条写命令都没发，与「读全了确实有链接」各记各的账。
      'deps_scan_incomplete'
    ])
  })

  it('RECYCLE_DIRECTORY_STATES 就这五个目录状态，一个不多', () => {
    expect([...RECYCLE_DIRECTORY_STATES]).toEqual([
      'present',
      'removed',
      'pending',
      'absent',
      'unchecked'
    ])
  })
})
