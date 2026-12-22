/**
 * 拆单依赖（F-106）纯函数回归：依赖门控口径 + DFS 环检测。
 * 硬编码期望：把 DEPENDENCY_SATISFIED_STATUS 改成 'failed'、或把环检测的自引用分支删掉，本文件必红。
 */

import { describe, expect, it } from 'vitest'

import {
  dependencyGate,
  findDependencyCycle,
  formatDependencyCycle,
  normalizeDependsOn
} from './fleet-core.mjs'

describe('normalizeDependsOn', () => {
  it('去重保序、剔除非字符串与空白项、非数组按空依赖', () => {
    expect(normalizeDependsOn(['T-2', 'T-1', 'T-2', '', '   ', 7, null, undefined, 'T-3'])).toEqual(
      ['T-2', 'T-1', 'T-3']
    )
    expect(normalizeDependsOn(undefined)).toEqual([])
    expect(normalizeDependsOn(null)).toEqual([])
    expect(normalizeDependsOn('T-1')).toEqual([])
    expect(normalizeDependsOn([])).toEqual([])
  })
})

describe('dependencyGate（依赖满足才启动）', () => {
  const graph = (/** @type {Record<string, string>} */ map) => (id) => map[id] ?? null

  it('空依赖恒放行（含 null/undefined/非数组）', () => {
    for (const value of [undefined, null, [], 'T-1', {}]) {
      expect(dependencyGate(value, () => 'running')).toEqual({ ok: true, blocked: [] })
    }
  })

  it('只有 done 算满足：queued/running/wait_review/paused/failed/pending_approval 全阻塞', () => {
    for (const status of [
      'pending_approval',
      'queued',
      'running',
      'wait_review',
      'paused',
      'failed'
    ]) {
      const gate = dependencyGate(['T-1'], () => status)
      expect(gate.ok).toBe(false)
      expect(gate.blocked).toEqual([{ id: 'T-1', status }])
    }
    expect(dependencyGate(['T-1'], () => 'done')).toEqual({ ok: true, blocked: [] })
  })

  it('查不到的上游按未满足计（fail-closed，status=missing）', () => {
    const gate = dependencyGate(['T-9'], graph({ 'T-1': 'done' }))
    expect(gate).toEqual({ ok: false, blocked: [{ id: 'T-9', status: 'missing' }] })
  })

  it('混合依赖：blocked 保持 dependsOn 原顺序，只列未满足的', () => {
    const gate = dependencyGate(
      ['T-1', 'T-2', 'T-3', 'T-4'],
      graph({ 'T-1': 'done', 'T-2': 'running', 'T-3': 'done' })
    )
    expect(gate.ok).toBe(false)
    expect(gate.blocked).toEqual([
      { id: 'T-2', status: 'running' },
      { id: 'T-4', status: 'missing' }
    ])
  })

  it('上游失败时下游仍阻塞（不自动放行、不自动失败）', () => {
    expect(dependencyGate(['T-1'], () => 'failed').blocked).toEqual([
      { id: 'T-1', status: 'failed' }
    ])
  })
})

describe('findDependencyCycle（环检测，A→B→A 必被拒）', () => {
  it('自引用成环：路径首尾同为自身', () => {
    expect(findDependencyCycle('T-1', ['T-1'], () => [])).toEqual(['T-1', 'T-1'])
  })

  it('A→B→A 成环（两方向都检出）', () => {
    const deps = { 'T-1': ['T-2'], 'T-2': ['T-1'] }
    const depsOf = (id) => deps[id] ?? []
    expect(findDependencyCycle('T-1', ['T-2'], depsOf)).toEqual(['T-1', 'T-2', 'T-1'])
    expect(findDependencyCycle('T-2', ['T-1'], depsOf)).toEqual(['T-2', 'T-1', 'T-2'])
  })

  it('长环 A→B→C→A 报完整路径', () => {
    const deps = { 'T-1': ['T-2'], 'T-2': ['T-3'], 'T-3': ['T-1'] }
    expect(findDependencyCycle('T-1', ['T-2'], (id) => deps[id] ?? [])).toEqual([
      'T-1',
      'T-2',
      'T-3',
      'T-1'
    ])
  })

  it('无环：链式与菱形都放行', () => {
    const chain = { 'T-1': ['T-2'], 'T-2': ['T-3'], 'T-3': [] }
    expect(findDependencyCycle('T-1', ['T-2'], (id) => chain[id] ?? [])).toBeNull()
    // diamond：T-1 依赖 T-2、T-3；两者都依赖 T-4（重复展开不得误判成环，也不得死循环）
    const diamond = { 'T-2': ['T-4'], 'T-3': ['T-4'], 'T-4': [] }
    expect(findDependencyCycle('T-1', ['T-2', 'T-3'], (id) => diamond[id] ?? [])).toBeNull()
  })

  it('存量图里与自己无关的环不误报（且不死循环）', () => {
    const deps = { 'T-2': ['T-3'], 'T-3': ['T-2'] }
    expect(findDependencyCycle('T-1', ['T-2'], (id) => deps[id] ?? [])).toBeNull()
  })

  it('脏边表容忍：depsOf 返回 null/undefined/非数组、taskId 非法都不抛', () => {
    expect(findDependencyCycle('T-1', ['T-2'], () => null)).toBeNull()
    expect(findDependencyCycle('T-1', ['T-2'], () => undefined)).toBeNull()
    expect(findDependencyCycle('T-1', ['T-2'], () => 'T-1')).toBeNull()
    expect(findDependencyCycle('', ['T-2'], () => [])).toBeNull()
    expect(findDependencyCycle('T-1', null, () => [])).toBeNull()
  })

  it('formatDependencyCycle 用人读方向串（X → Y 读作 X 依赖 Y）', () => {
    expect(formatDependencyCycle(['T-1', 'T-2', 'T-1'])).toBe('T-1 → T-2 → T-1')
    expect(formatDependencyCycle([])).toBe('')
  })
})
