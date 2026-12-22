// @vitest-environment happy-dom
/**
 * F-726 第 4 轮 §2.3 的钉子（A 事件文案族那一半）。
 *
 * board.tsx 的 0-indent 事件文案族搬进 editor/board-event-text.ts 之后，板面与抽屉念出来的
 * 每一句都必须一个字节都不变。本文件钉三件事：
 * 1. **逐字搬运证明**：九个成员各自的函数体，LOGIC（掐掉全部空白）+ COPY（字符串与模板字面量
 *    原样逐行拼接）双哈希等于搬前基线，连正文字符数一起写死；
 * 2. **board.tsx 只剩 import**：原位置不留副本、不留占位注释；
 * 3. **呈现平价**：D64 两张面的分工（卡片隐行 / 明细留标签）、未登记 kind 原样显示、机器令牌走
 *    标签表、宿主环境泄露在明细面只剩占位、buildEventRow 的时间 + msg + reason-tag 两种 title 拼法。
 *
 * 基线哈希是在开工时的 base（99a14759）上实测算出来的，不是跑出来的快照——搬家时顺手改排版不红、
 * 改了逻辑或文案必红。
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildEventRow, cardBodyText, eventLineText, LANE_EMPTY_HINTS } from './board-event-text'

const MODULE = 'board-event-text.ts'

/** 明细面的泄露占位（与 board-host-env 同一个串，抄在这里是为了让期望值一眼可读）。 */
const REDACTED = '（宿主环境行已隐藏）'

/**
 * 九个符号的搬前基线。`anchor` 是声明（含被加上 export 的那四个，取子串即可命中），
 * `closer` 是签名后紧接体首花括号的那一段——形参表不进哈希。
 */
const VERBATIM: ReadonlyArray<{
  name: string
  anchor: string
  closer: string
  logicChars: number
  logicSha: string
  copySha: string
}> = [
  {
    name: 'EVENT_KIND_LABELS',
    anchor: 'const EVENT_KIND_LABELS',
    closer: ' = {',
    logicChars: 506,
    logicSha: '3b8c1df4364ec254beec2585de6812eeabc8667c4318d1ac1d00b08363d4a466',
    copySha: '197dd390870ea65819f77bd9799399eb23e5423bbdedabe66f96fee6618d6b4b'
  },
  {
    name: 'LANE_EMPTY_HINTS',
    anchor: 'const LANE_EMPTY_HINTS',
    closer: ' = {',
    logicChars: 119,
    logicSha: '5a9cf0f6772c2bbc51bdd6643a87e84f374c832d12074b73b03274128e2e45d1',
    copySha: '64f5cdb575f856bac852b4d27163dcef1287229965e40985d8794f5ff3873ef9'
  },
  {
    name: 'humanPhrase',
    anchor: 'function humanPhrase',
    closer: ': string {',
    logicChars: 112,
    logicSha: '1e02985463fd0917c5be48daa136a27b9051acd6a61764e8d08ae10c4f5fb0bd',
    copySha: '179474413d6495c871076839786be3ee0717058e0498743e21cf1e199c799eea'
  },
  {
    name: 'splitEventLine',
    anchor: 'function splitEventLine',
    closer: '| null {',
    logicChars: 316,
    logicSha: '9a289690f94c041714e1f332d3bc170766c5bc89905bc807d4db843c296dbe38',
    copySha: '5097cc8374a6c46bd8030bed2ba134101a3c169dc1c4dc0dd97d9eeeba95f206'
  },
  {
    name: 'cardBodyText',
    anchor: 'function cardBodyText',
    closer: ': string {',
    logicChars: 313,
    logicSha: '249e0d20961c48433c808fd8500ca15cb276bc071f594bf5787a47fb1c1c75d5',
    copySha: 'c9ef821a7df9b3f970949b62fe9a988df812f694455573a197252186d9736219'
  },
  {
    name: 'eventLineText',
    anchor: 'function eventLineText',
    closer: ': string {',
    logicChars: 330,
    logicSha: '34dca4972882e670c908f9ae258d2b37eb5b28c0efe5021cfe9e55583fdd43c2',
    copySha: 'a7be0598c39b5c9a0295fe311a3f255af20d5d5f0b57c55703228b468b0fe7bf'
  },
  {
    name: 'detailBody',
    anchor: 'function detailBody',
    closer: ': string {',
    logicChars: 93,
    logicSha: '84ca7f221c6a96790c029f6a66714e67b07d4d52f2141b1e9a80034603bba61c',
    copySha: '428eedffdb411defa0281f4fb789eef40359332ddef95b16692c41b6f94ec2a6'
  },
  {
    name: 'eventRowText',
    anchor: 'function eventRowText',
    closer: ': string {',
    logicChars: 400,
    logicSha: '422737b9ab2aefb2f21aa39cc828f6c3a47d8ba8df1e1d6214292d64947246ac',
    copySha: 'db125f0b26fcd20f685927dd0d2f1295dbdfeed5943f0b2a2dd4fedfd2f4ad72'
  },
  {
    name: 'buildEventRow',
    anchor: 'function buildEventRow',
    closer: ': HTMLElement {',
    logicChars: 605,
    logicSha: '2730b28f0ff8b298953aedc30058bf3e5aac0d74e78d4b7dadfe8f659a0819dc',
    copySha: 'faa5da7d87db3c71efa0d77f4009766e7923b18c9d3a18a2bed8c16f421e84e4'
  }
]

describe('F-726 §2.1 事件文案族逐字搬运证明', () => {
  for (const entry of VERBATIM) {
    it(`${entry.name} 的函数体与搬前逐字相等（LOGIC + COPY 双哈希）`, () => {
      const body = functionBody(moduleSource(MODULE), entry.anchor, entry.closer)
      const logic = stripSpace(body)
      expect(logic, `${entry.name} 去空白后的正文字符数`).toHaveLength(entry.logicChars)
      expect(sha256(logic), `${entry.name} LOGIC_SHA`).toBe(entry.logicSha)
      expect(sha256(stringLiterals(body)), `${entry.name} COPY_SHA`).toBe(entry.copySha)
    })
  }

  it('board.tsx 只剩 import 与调用点，九个成员一个副本都不带', () => {
    const source = moduleSource('board.tsx')
    for (const anchor of [
      'const EVENT_KIND_LABELS',
      'const LANE_EMPTY_HINTS',
      'function humanPhrase',
      'function splitEventLine',
      'function cardBodyText',
      'function eventLineText',
      'function detailBody',
      'function eventRowText',
      'function buildEventRow'
    ]) {
      expect(source.includes(anchor), `board.tsx 仍自带 ${anchor}`).toBe(false)
    }
    const imported = /import \{([^}]*)\} from '\.\/board-event-text'/.exec(source)
    expect(imported, 'board.tsx 没有 import ./board-event-text').not.toBeNull()
    // 只开这四个：族内互调的其余五个必须仍是本模块私有（既没抄回去，也没被 import 出来）。
    expect(
      (imported?.[1] ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name !== '')
        .sort()
    ).toEqual(['LANE_EMPTY_HINTS', 'buildEventRow', 'cardBodyText', 'eventLineText'])
  })
})

describe('F-726 §2.3.3 事件文案呈现平价', () => {
  it('五条 lane 空态提示逐字原样（一个字节都不许多也不许少）', () => {
    expect(LANE_EMPTY_HINTS).toEqual({
      needs_you: '新建任务后在这里批准派发',
      queued: '批准后进这里排队，调度器认领后开跑',
      running: '被认领的 agent 在这里运行',
      review: '跑完的任务在这里等你过目',
      done: '通过或失败的任务归档在这里'
    })
    expect(Object.keys(LANE_EMPTY_HINTS)).toHaveLength(5)
  })

  it('D64 边界①：空 text 的摘要，卡片面隐去整行，明细面只留标签', () => {
    expect(cardBodyText(view({ lastEvent: 'tool_call:   ' }))).toBe('')
    expect(eventLineText('tool_call:   ')).toBe('工具调用')
  })

  it('D64 边界②：卡片面从不露 kind 本身，明细面才露', () => {
    expect(cardBodyText(view({ lastEvent: 'launched: 终端起来了' }))).toBe('终端起来了')
    expect(eventLineText('launched: 终端起来了')).toBe('已启动：终端起来了')
  })

  it('未登记 kind 在明细面原样显示，在卡片面仍被当机器令牌拦掉', () => {
    expect(eventLineText('brand_new_kind')).toBe('brand_new_kind')
    expect(eventLineText('brand_new_kind: 正文留着')).toBe('brand_new_kind：正文留着')
    expect(cardBodyText(view({ lastEvent: 'brand_new_kind' }))).toBe('')
    expect(cardBodyText(view({ lastEvent: 'brand_new_kind: 正文留着' }))).toBe('正文留着')
  })

  it('MACHINE_TOKEN_RE 命中走标签表，命中不了的散文原样上明细面', () => {
    expect(eventLineText('launched')).toBe('已启动')
    expect(eventLineText('agent_state')).toBe('宿主终端')
    expect(eventLineText('见日志: 第 3 行')).toBe('见日志: 第 3 行')
  })

  it('空 / 缺省 lastEvent 念「暂无事件」', () => {
    expect(eventLineText('')).toBe('暂无事件')
    expect(eventLineText('   ')).toBe('暂无事件')
    expect(eventLineText(null)).toBe('暂无事件')
    expect(eventLineText(undefined)).toBe('暂无事件')
  })

  it('宿主环境泄露：卡片面整行不要，明细面只剩「已被隐藏」占位', () => {
    expect(cardBodyText(view({ lastEvent: 'C:\\Users\\Admin\\x' }))).toBe('')
    expect(eventLineText('C:\\Users\\Admin\\x')).toBe(REDACTED)
    // 同一行里泄露与非泄露混着：按行剔，非泄露那行一个字都不少。
    expect(eventLineText('tool_call: 改完了\nC:\\Users\\Admin\\x')).toBe('工具调用：改完了')
  })

  it('卡片正文与问答块同一句时不重复摆', () => {
    const card = view({
      lastEvent: 'needs_you: 要选哪个方案',
      needsYou: { kind: 'paused', question: '要选哪个方案' }
    })
    expect(cardBodyText(card)).toBe('')
    expect(eventLineText('needs_you: 要选哪个方案')).toBe('待你处理：要选哪个方案')
  })

  it('buildEventRow：时间 + 行文本 + reason-tag，title 有 actor 时带 actor', () => {
    const row = buildEventRow({
      kind: 'transition',
      text: '派发前被人拒了',
      reason: 'rejected',
      actor: 'admin',
      at: '2026-12-07T10:09:00.000Z'
    })
    expect(row.className).toBe('event')
    const [time, msg, tag] = Array.from(row.childNodes) as HTMLElement[]
    expect(row.childNodes).toHaveLength(3)
    expect(time.className).toBe('event-time mono tabular')
    expect(time.textContent).toMatch(/^\d{2}:\d{2}$/)
    // transition 带可识别原因时只留标签，机器 reason 不再重复进正文。
    expect(msg.textContent).toBe('状态变更')
    expect(tag.className).toBe('mini reason-tag')
    expect(tag.getAttribute('data-testid')).toBe('reason-tag')
    expect(tag.textContent).toBe('派发前驳回')
    expect(tag.getAttribute('title')).toBe('reason=rejected · actor=admin')
  })

  it('buildEventRow：actor 缺省时 title 只念 reason，解析不出时间就不摆时间格', () => {
    const row = buildEventRow({ kind: 'transition', text: '跑挂了', reason: 'agent_error' })
    const [msg, tag] = Array.from(row.childNodes) as HTMLElement[]
    expect(row.childNodes).toHaveLength(2)
    expect(msg.textContent).toBe('状态变更')
    expect(tag.getAttribute('title')).toBe('reason=agent_error')
    expect(tag.textContent).toBe('agent 异常')
  })

  it('buildEventRow：无原因无时间时只剩一行正文，且不认识的 kind 原样进明细', () => {
    const row = buildEventRow({ kind: 'brand_new_kind', text: '一手线索' })
    expect(row.childNodes).toHaveLength(1)
    expect(row.querySelector('.msg')?.textContent).toBe('brand_new_kind：一手线索')
  })

  it('buildEventRow：正文里的宿主环境泄露在明细面同样按行剔掉，只留占位', () => {
    const row = buildEventRow({ kind: 'note', text: 'C:\\Users\\Admin\\x' })
    expect(row.querySelector('.msg')?.textContent).toBe(`备注：${REDACTED}`)
  })
})

/** 只填本次判定读到的字段：cardBodyText 只看 lastEvent 与 needsYou.question。 */
function view(over: Partial<FleetTaskView>): FleetTaskView {
  return over as FleetTaskView
}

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

/** 掐掉全部空白：搬家只许改排版，于是排版不进哈希。 */
function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

/** 正文里的字符串与模板字面量，原样逐行拼接——文案的空白与内容一起进哈希。 */
function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}
