/**
 * F-726 第 4 轮 §2.3 的钉子（B 卡片动作族那一半）。
 *
 * board.tsx 的 0-indent 卡片动作族搬进 editor/board-card-actions.ts 之后，卡片与抽屉摆出来的
 * 那一排按钮必须一个读数都不变。本文件钉三件事：
 * 1. **逐字搬运证明**：八个成员各自的函数体 / 常量体，LOGIC（掐掉全部空白）+ COPY（字符串与模板
 *    字面量原样逐行拼接）双哈希等于搬前基线，连正文字符数一起写死；
 * 2. **board.tsx 只剩 import**：原位置不留副本；同时钉死「该留下的确实留下了」——copyToClipboard
 *    （含 setTimeout，进了新模块就会让无状态闸失去意义）与 CancelScope / DiffViewState /
 *    CleanupViewState（服务 mount 闭包态，F-718）都还在 board.tsx；
 * 3. **呈现平价**：六个状态的动作序列**逐字**（标签 / className / testid 后缀 / opensDrawer /
 *    twoStep 全进期望）、awaitsOperator 与 cardTerminal 的真假分支、回收名单仍是 done + failed。
 *
 * 基线哈希是在开工时的 base（99a14759）上实测算出来的，不是跑出来的快照——搬家时顺手改排版不红、
 * 改了逻辑或文案必红。
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  awaitsOperator,
  BOARD_RECYCLABLE_STATUSES,
  cardActionsFor,
  cardTerminal
} from './board-card-actions'

const MODULE = 'board-card-actions.ts'

/**
 * 八个符号的搬前基线。`closer: null` 的两个是 `new Set([...])`——声明里没有花括号，
 * functionBody 配不上对，于是走 setLiteralBody 取第一对方括号之间的正文（同一套 LOGIC/COPY 口径）。
 */
const VERBATIM: ReadonlyArray<{
  name: string
  anchor: string
  closer: string | null
  logicChars: number
  logicSha: string
  copySha: string
}> = [
  {
    name: 'CardActionSpec',
    anchor: 'interface CardActionSpec',
    closer: ' {',
    logicChars: 236,
    logicSha: '2dd7dd65b7b932b2acdd1dd785beb2e26a8538c40bd215b974540dad548057ee',
    copySha: 'e98abb541bab35048a4caf3bb51e2007afefc67763b088d3ce4a062755964cf0'
  },
  {
    name: 'BOARD_RECYCLABLE_STATUSES',
    anchor: 'const BOARD_RECYCLABLE_STATUSES',
    closer: null,
    logicChars: 15,
    logicSha: 'bc6c77a22b01e379cf8dc4068061218d819687689f8e7b5e025712495564b161',
    copySha: '97bb5a098e9dbc9792eaa776b566983982eeff1f1b30fd08f1f77a6f70dcf684'
  },
  {
    name: 'CANCELLABLE_STATUSES',
    anchor: 'const CANCELLABLE_STATUSES',
    closer: null,
    logicChars: 60,
    logicSha: '98954c5f756ea8a2f7a91af4996aeed6b4b9eb0a7c7afaf6a6d6a663aa982f25',
    copySha: '7d406d2e28b81c544e675c31f1f43c283796490aa42378f7b676595210340e6d'
  },
  {
    name: 'CANCEL_ACTION',
    anchor: 'const CANCEL_ACTION',
    closer: ' = {',
    logicChars: 74,
    logicSha: '25040eaa128106a5384d95240007d92dd6f135a169f52b6b84855c78ba4fcba0',
    copySha: '1e86fb24821a4e21df8d9c4afa1c90581e96300d877aa040146075372522624d'
  },
  {
    name: 'SALVAGE_ACTION',
    anchor: 'const SALVAGE_ACTION',
    closer: ' = {',
    logicChars: 65,
    logicSha: 'cf7689a890d99a0991c060324cbc9637143bcc89f0233e2ff109d2a2fd85d7b6',
    copySha: '6c58503b41d209ba89dafa9821732d8dbd403c60ee7fa9006aab7e5352f6f2a4'
  },
  {
    name: 'cardActionsFor',
    anchor: 'function cardActionsFor',
    closer: ': CardActionSpec[] {',
    logicChars: 1249,
    logicSha: '2d71b8988287be62aba0d1d9cfed2d3b071cd49ee043ec6074e34cb513650e76',
    copySha: 'a186fd862cc535718ada1c0993cd5ba4989b5c89b42f11cb6dae1e7d246f900b'
  },
  {
    name: 'awaitsOperator',
    anchor: 'function awaitsOperator',
    closer: ': boolean {',
    logicChars: 84,
    logicSha: '1bf04d58869a93093c7ada683d026b0a0a3a5b42fa0d98c3b13b6741ac2ec773',
    copySha: '55a007fbea0d472c47bc4a5ff1ac79fd5aa695c3e4f7faeb5d90cd8bcc115d70'
  },
  {
    name: 'cardTerminal',
    anchor: 'function cardTerminal',
    closer: ': boolean {',
    logicChars: 54,
    logicSha: '3085e1ab93c8eff5031a329d080636cc6c88d81ef1d6e7a3251d30428b3e6f5b',
    copySha: '16b9c77b7dc302555db762abd095f02db0b5d664680dbbd25aa0d2ab9583beb9'
  }
]

describe('F-726 §2.2 卡片动作族逐字搬运证明', () => {
  for (const entry of VERBATIM) {
    it(`${entry.name} 的声明体与搬前逐字相等（LOGIC + COPY 双哈希）`, () => {
      const source = moduleSource(MODULE)
      const body =
        entry.closer === null
          ? setLiteralBody(source, entry.anchor)
          : functionBody(source, entry.anchor, entry.closer)
      const logic = stripSpace(body)
      expect(logic, `${entry.name} 去空白后的正文字符数`).toHaveLength(entry.logicChars)
      expect(sha256(logic), `${entry.name} LOGIC_SHA`).toBe(entry.logicSha)
      expect(sha256(stringLiterals(body)), `${entry.name} COPY_SHA`).toBe(entry.copySha)
    })
  }

  it('board.tsx 只剩 import 与调用点，八个成员一个副本都不带', () => {
    const source = moduleSource('board.tsx')
    for (const anchor of [
      'interface CardActionSpec',
      'const BOARD_RECYCLABLE_STATUSES',
      'const CANCELLABLE_STATUSES',
      'const CANCEL_ACTION',
      'const SALVAGE_ACTION',
      'function cardActionsFor',
      'function awaitsOperator',
      'function cardTerminal'
    ]) {
      expect(source.includes(anchor), `board.tsx 仍自带 ${anchor}`).toBe(false)
    }
    const imported = /import \{([^}]*)\} from '\.\/board-card-actions'/.exec(source)
    expect(imported, 'board.tsx 没有 import ./board-card-actions').not.toBeNull()
    // 只开这四个：CANCELLABLE_STATUSES / CANCEL_ACTION / SALVAGE_ACTION 只服务 cardActionsFor。
    expect(
      (imported?.[1] ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== '')
        .sort()
    ).toEqual(['BOARD_RECYCLABLE_STATUSES', 'awaitsOperator', 'cardActionsFor', 'cardTerminal'])
    // 名单只有一份：新模块与 board.tsx 不许各留一套。
    expect(moduleSource(MODULE).match(/new Set\(\['done', 'failed'\]\)/g) ?? []).toHaveLength(1)
  })

  it('该留在 board.tsx 的确实留下了（定时器与 mount 闭包态都不许进新模块）', () => {
    const board = moduleSource('board.tsx')
    expect(board).toContain('async function copyToClipboard(')
    expect(board).toContain("type CancelScope = 'card' | 'drawer'")
    expect(board).toContain('type DiffViewState =')
    expect(board).toContain('type CleanupViewState =')
    const moved = moduleSource(MODULE)
    // 声明形状而不是名字：本模块的文件头就把这四个留在 board.tsx 的理由写在了注释里。
    expect(moved.includes('async function copyToClipboard')).toBe(false)
    expect(moved.includes('type CancelScope =')).toBe(false)
    expect(moved.includes('type DiffViewState =')).toBe(false)
    expect(moved.includes('type CleanupViewState =')).toBe(false)
  })
})

describe('F-726 §2.3.3 卡片动作呈现平价', () => {
  it('pending_approval：批准 / 驳回 / 取消，取消是两步确认', () => {
    expect(cardActionsFor('pending_approval')).toEqual([
      { action: 'approve', label: '批准', className: 'btn success', test: 'approve' },
      { action: 'reject', label: '驳回', className: 'btn danger', test: 'reject' },
      { action: 'cancel', label: '取消', className: 'btn ghost', test: 'cancel', twoStep: true }
    ])
  })

  it('running：暂停 / 注入（只开抽屉）/ 取消', () => {
    expect(cardActionsFor('running')).toEqual([
      { action: 'pause', label: '暂停', className: 'btn ghost', test: 'pause' },
      {
        action: 'inject',
        label: '注入',
        className: 'btn ghost',
        test: 'inject',
        opensDrawer: true
      },
      { action: 'cancel', label: '取消', className: 'btn ghost', test: 'cancel', twoStep: true }
    ])
  })

  it('paused：续跑 / 答复（只开抽屉）/ 取消', () => {
    expect(cardActionsFor('paused')).toEqual([
      { action: 'resume', label: '续跑', className: 'btn ghost', test: 'resume' },
      {
        action: 'answer',
        label: '答复',
        className: 'btn ghost',
        test: 'answer',
        opensDrawer: true
      },
      { action: 'cancel', label: '取消', className: 'btn ghost', test: 'cancel', twoStep: true }
    ])
  })

  it('failed：抢救改动排在重试前面，且终态不给取消', () => {
    expect(cardActionsFor('failed')).toEqual([
      { action: 'salvage', label: '抢救改动', className: 'btn ghost', test: 'salvage' },
      { action: 'resume', label: '重试', className: 'btn ghost', test: 'retry' },
      {
        action: 'answer',
        label: '带答复重试',
        className: 'btn ghost',
        test: 'retry-answer',
        opensDrawer: true
      }
    ])
  })

  it('wait_review：通过 / 驳回 / 抢救改动 / 取消', () => {
    expect(cardActionsFor('wait_review')).toEqual([
      { action: 'approve', label: '通过', className: 'btn success', test: 'pass' },
      { action: 'reject', label: '驳回', className: 'btn danger', test: 'reject' },
      { action: 'salvage', label: '抢救改动', className: 'btn ghost', test: 'salvage' },
      { action: 'cancel', label: '取消', className: 'btn ghost', test: 'cancel', twoStep: true }
    ])
  })

  it('queued：取消是唯一的按钮；done 与表外状态一个动作都不摆', () => {
    expect(cardActionsFor('queued')).toEqual([
      { action: 'cancel', label: '取消', className: 'btn ghost', test: 'cancel', twoStep: true }
    ])
    expect(cardActionsFor('done')).toEqual([])
    expect(cardActionsFor('')).toEqual([])
    expect(cardActionsFor('brand_new_status')).toEqual([])
  })

  it('只有注入 / 答复 / 带答复重试带 opensDrawer，只有取消带 twoStep', () => {
    const flags = ['pending_approval', 'running', 'paused', 'failed', 'wait_review', 'queued']
      .flatMap((status) => cardActionsFor(status))
      .filter((spec) => spec.opensDrawer === true || spec.twoStep === true)
      .map((spec) => `${spec.action}:${spec.opensDrawer === true}:${spec.twoStep === true}`)
    expect(flags).toEqual([
      'cancel:false:true',
      'inject:true:false',
      'cancel:false:true',
      'answer:true:false',
      'cancel:false:true',
      'answer:true:false',
      'cancel:false:true',
      'cancel:false:true'
    ])
    // 表外状态连标记位都不该有。
    expect(cardActionsFor('done')).toEqual([])
  })

  it('回收名单仍是 done + failed 两个状态，且只有一份', () => {
    expect([...BOARD_RECYCLABLE_STATUSES]).toEqual(['done', 'failed'])
    for (const status of ['pending_approval', 'queued', 'running', 'paused', 'wait_review']) {
      expect(BOARD_RECYCLABLE_STATUSES.has(status), status).toBe(false)
    }
  })

  it('awaitsOperator：熔断暂停或挂了 needsYou 才算等人，其余为假', () => {
    expect(awaitsOperator({ status: 'paused' })).toBe(true)
    expect(awaitsOperator({ status: 'queued', needsYou: { question: '要选哪个' } })).toBe(true)
    expect(awaitsOperator({ status: 'queued' })).toBe(false)
    expect(awaitsOperator({ status: 'running', needsYou: null })).toBe(false)
    expect(awaitsOperator({ status: 'done', needsYou: 'x' })).toBe(false)
  })

  it('cardTerminal：只认非空字符串 paneKey，缺省 / 空串 / 错型都是假', () => {
    expect(cardTerminal({ paneKey: 'pane-7' })).toBe(true)
    expect(cardTerminal({})).toBe(false)
    expect(cardTerminal({ paneKey: '' })).toBe(false)
    expect(cardTerminal({ paneKey: 7 })).toBe(false)
  })
})

function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 函数体：签名 `{` 之后到与之配对的 `}` 之前的全部文本（锚点是声明，closer 是返回类型那段）。 */
function functionBody(source: string, anchor: string, closer: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const open = source.indexOf(closer, at) + closer.length - 1
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  if (i >= source.length) throw new Error(`${anchor} 没配对到收尾的 }`)
  return source.slice(open + 1, i)
}

/**
 * 常量体：`new Set([...])` 这类声明里没有花括号，functionBody 配不上对，于是取声明后
 * 第一对方括号之间的全部文本——同一套「签名之后才算正文」的口径，形参 / 类型标注都不进哈希。
 */
function setLiteralBody(source: string, anchor: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const open = source.indexOf('[', at)
  if (open === -1) throw new Error(`${anchor} 之后找不到 [`)
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) break
    }
  }
  if (i >= source.length) throw new Error(`${anchor} 没配对到收尾的 ]`)
  return source.slice(open + 1, i)
}

/** 掐掉全部空白：搬家只许改排版，于是排版不进哈希。 */
function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

/** 正文里的字符串与模板字面量，原样逐行拼接——文案的空白与内容一起进哈希。 */
function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}
