/**
 * F-727 第 2 轮：launched 锚点单点的守卫。
 *
 * 两半：
 * 1. `lastLaunchedIndex` / `lastLaunchedEvent` 的边界（含 null 洞、kind 非严格相等）；
 * 2. **静态反流**——「倒扫 + `'launched'` + 命中即 break/return」这个形状从此只准住在
 *    `launch-anchor.mjs` 里。它同时钉住「8 处真改了」与「以后有人再手写一遍倒扫就红」，
 *    是本单唯一的执法点（PRD §2.3）。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { lastLaunchedEvent, lastLaunchedIndex } from './launch-anchor.mjs'

const workerDir = resolve(import.meta.dirname, '..')
const SELF = 'host/launch-anchor.mjs'

/**
 * PRD §1/§2 没把这几处列入本单的 8 个位点，故它们仍是各自倒扫。豁免是**闭合清单**：
 * 新增一处手写倒扫即红；清单里的条目一旦被收敛掉也红（不许留成纪念碑）。
 * 逐条理由与实测位点见测试报告「自查出来但没做的遗留」。
 */
const EXEMPT = {
  'hooks/fleet-hooks.mjs': 'resolveRunningTask 拿最后一条 launched 当终端匹配锚点（PRD 未列）',
  'host/task-actions.mjs':
    'recordMergePendingEvent 倒扫累加 branch / worktreePath，凑齐即 break（累加语义，单点给不了）'
}

/** 与 observer/entry-module-graph.test.mjs 同口径：剥注释、留字符串，避免注释里的字面量干扰扫描。 */
function stripComments(source) {
  let out = ''
  let i = 0
  let state = 'code'
  while (i < source.length) {
    const c = source[i]
    const n = source[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') {
        state = 'line'
        i += 2
        continue
      }
      if (c === '/' && n === '*') {
        state = 'block'
        i += 2
        continue
      }
      if (c === "'" || c === '"' || c === '`') {
        state = c
        out += c
        i += 1
        continue
      }
      out += c
      i += 1
      continue
    }
    if (state === 'line') {
      if (c === '\n') {
        state = 'code'
        out += c
      }
      i += 1
      continue
    }
    if (state === 'block') {
      if (c === '*' && n === '/') {
        state = 'code'
        i += 2
      } else {
        // 块注释里的换行必须留着：抹掉会让失败文案的行号整体前移、指错位点。
        out += c === '\n' ? '\n' : ''
        i += 1
      }
      continue
    }
    out += c
    if (c === '\\') {
      out += source[i + 1] ?? ''
      i += 2
      continue
    }
    if (c === state) {
      state = 'code'
    }
    i += 1
  }
  return out
}

const REVERSE_SCAN = /^\s*for\s*\(\s*let\s+\w+\s*=\s*[\w.]*\.length\s*-\s*1\s*;/

/** 取从 start 起的整个块（花括号配平），把判定限制在**循环体**里——否则紧邻的无关 break 会误报。 */
function blockOf(lines, start) {
  let depth = 0
  let opened = false
  const out = []
  for (let i = start; i < Math.min(start + 200, lines.length); i += 1) {
    out.push(lines[i])
    for (const c of lines[i]) {
      if (c === '{') {
        depth += 1
        opened = true
      } else if (c === '}') {
        depth -= 1
      }
    }
    if (opened && depth <= 0) break
  }
  return out.join('\n')
}

function listMjs(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) return listMjs(full)
    return entry.name.endsWith('.mjs') ? [full] : []
  })
}

/** worker/** 里所有「倒扫 + 'launched' + 命中即 break/return」的位点（`file:line`）。 */
function launchAnchorScans() {
  const found = []
  for (const file of listMjs(workerDir)) {
    const lines = stripComments(readFileSync(file, 'utf8')).split('\n')
    lines.forEach((line, index) => {
      if (!REVERSE_SCAN.test(line)) return
      const body = blockOf(lines, index)
      if (!/'launched'/.test(body)) return
      if (!/\b(break|return)\b/.test(body)) return
      found.push(`${file.slice(workerDir.length + 1).replace(/\\/g, '/')}:${index + 1}`)
    })
  }
  return found.sort()
}

const EIGHT = [
  'worker/main.mjs:307 captureAgentSessionId（事件对象）',
  'worker/main.mjs:836 headlessRoundFromTimeline（下标）',
  'worker/scheduler/fleet-scheduler.mjs:318 planResumeDispatch（事件对象）',
  'worker/scheduler/fleet-scheduler.mjs:914 captureHeadlessSessionId（事件对象）',
  'worker/host/orca-runner.mjs:1755 私有 lastLaunchedIndex（下标）',
  'worker/host/orca-runner.mjs:1836 lastLaunchPayload（payload ?? {}）',
  'worker/observer/observer.mjs:843 D11 对账候选（命中即 break 取三键）',
  'worker/observer/observer.mjs:1131 paneKeyFor（命中即 return paneKey）'
]

describe('F-727 launched 锚点单点：取值口径', () => {
  it('空数组 / null / undefined / 非数组 → -1 与 null，不抛', () => {
    for (const input of [[], null, undefined, {}, 'launched', 42, NaN]) {
      expect(lastLaunchedIndex(input)).toBe(-1)
      expect(lastLaunchedEvent(input)).toBeNull()
    }
  })

  it('数组里有 null 洞：跳过不抛，仍取到命中行', () => {
    const hit = { kind: 'launched', payload: { paneKey: 'p2' } }
    const events = [hit, null, undefined]
    expect(lastLaunchedIndex(events)).toBe(0)
    expect(lastLaunchedEvent([{ kind: 'done' }, null, hit])).toBe(hit)
    expect(lastLaunchedEvent([null, null])).toBeNull()
  })

  it('全是非 launched → -1 / null', () => {
    const events = [{ kind: 'transition' }, { kind: 'result' }, { kind: '' }, {}]
    expect(lastLaunchedIndex(events)).toBe(-1)
    expect(lastLaunchedEvent(events)).toBeNull()
  })

  it('多条 launched 取**最后**一条（返回原对象，不复制）', () => {
    const first = { id: 1, kind: 'launched' }
    const last = { id: 2, kind: 'launched' }
    const events = [first, { kind: 'result' }, last, { kind: 'done' }]
    expect(lastLaunchedIndex(events)).toBe(2)
    expect(lastLaunchedEvent(events)).toBe(last)
    expect(lastLaunchedEvent(events)).not.toBe(first)
    expect(lastLaunchedEvent(events)).toBe(events[2])
  })

  it('payload 缺失的行仍算命中', () => {
    const bare = { id: 7, kind: 'launched' }
    expect(lastLaunchedIndex([bare])).toBe(0)
    expect(lastLaunchedEvent([bare])).toBe(bare)
    expect(lastLaunchedEvent([bare])).not.toHaveProperty('payload')
  })

  it("kind 非严格等于 'launched' 不算命中（'launched ' / 'Launched' / 真值化字符串都不算）", () => {
    for (const kind of ['launched ', ' launched', 'Launched', 'launched\t', 'launched-2']) {
      expect(lastLaunchedIndex([{ kind }]), kind).toBe(-1)
      expect(lastLaunchedEvent([{ kind }]), kind).toBeNull()
    }
  })
})

describe('F-727 launched 锚点单点：静态反流', () => {
  it('worker/** 除单点模块与闭合豁免清单外，不得再出现「倒扫 + launched + break/return」', () => {
    const offenders = launchAnchorScans().filter((at) => {
      const rel = at.slice(0, at.lastIndexOf(':'))
      return rel !== SELF && !Object.hasOwn(EXEMPT, rel)
    })
    expect(
      offenders,
      `又有人手写了「倒扫找最后一条 launched」，请改调 worker/${SELF}。\n` +
        `本单收敛掉的 8 处：\n${EIGHT.map((site) => `  ${site}`).join('\n')}\n` +
        `实际残留：${offenders.join(', ')}`
    ).toEqual([])
  })

  it('豁免清单不许烂成纪念碑：列了的路径必须真的还有倒扫', () => {
    const scanned = launchAnchorScans().map((at) => at.slice(0, at.lastIndexOf(':')))
    const stale = Object.keys(EXEMPT).filter((rel) => !scanned.includes(rel))
    expect(
      stale,
      `这些豁免位点已经收敛掉了，请从 launch-anchor.test.mjs 的 EXEMPT 里删名：${stale.join(', ')}`
    ).toEqual([])
  })

  it('单点模块自己确实在扫（守卫没扫错目录时，命中集合非空且含 4 个文件）', () => {
    const scanned = launchAnchorScans()
    expect(scanned.some((at) => at.startsWith(`${SELF}:`))).toBe(true)
    expect(scanned.length).toBeGreaterThanOrEqual(1 + Object.keys(EXEMPT).length)
  })
})
