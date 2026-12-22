/**
 * F-726 第 5 轮 §2.3 的钉子（D 分色族那一半）。
 *
 * board.tsx 的 0-indent 分色族搬进 editor/board-status-styles.ts 之后，卡片底色 / 状态点 /
 * 状态 pill / 抽屉 pill / 洞察带的底座证据档位五处摆出来的 class 名必须一个都不变——这些串直接
 * 对应 editor/board-css.ts 里的规则，改一个字就是「failed 的琥珀退回了红」这类静默呈现事故。
 * 本文件钉三件事：
 * 1. **逐字搬运证明**：六个成员的声明体，LOGIC（掐掉全部空白）+ COPY（字符串与模板字面量原样
 *    逐行拼接）双哈希等于搬前基线，连正文字符数一起写死；
 * 2. **board.tsx 只剩 import 与调用点**：原位置不留副本，import 走绑定清单精确等值（不是裸名正则，
 *    board.tsx 的注释里本来就会提 failToneOf），并且**不 re-export**——外部没有消费点；
 *    FAIL_CLASS_META_BY_NAME / FailureBucket 属于 E 族口径，必须确实留在 board.tsx；
 * 3. **呈现平价**：六个状态 × 三轴 + failed 的人工/系统分叉 + kindTierPillClass 的三档，全部逐字。
 *
 * 基线哈希是在开工时的 base（70551ca9）的 board.tsx:314-398 上实测算出来的，不是跑出来的快照——
 * 搬家时顺手改排版不红、改了逻辑或文案必红。
 */
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  dotClass,
  failToneOf,
  kindTierPillClass,
  pillClass,
  tintClass
} from './board-status-styles'

const MODULE = 'board-status-styles.ts'

/**
 * 六个成员的搬前基线。`flat` 的是单行联合类型（`type FailTone = 'human' | 'system'`），
 * 声明里没有 `{` 可配对，于是取声明行里 `=` 之后的部分；其余五个沿用「签名后第一个 `{` 起算」。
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
    name: 'FailTone',
    anchor: 'type FailTone',
    closer: null,
    logicChars: 16,
    logicSha: 'c1775c76e994f6211e6d5d4b011aefa5bb2fbfc9fd7ccf684412d77a60099ad6',
    copySha: 'b345ab8070bd34a3ebea34c89eb69438a337c861268a85575e5461edef1d0e73'
  },
  {
    name: 'failToneOf',
    anchor: 'function failToneOf',
    closer: ': FailTone {',
    logicChars: 46,
    logicSha: '3693dc14f222d732e97da827f1b1739be5d3fd0e796274713377fa6833a65fc1',
    copySha: '60c615e9f85da27782fc36afc060a45b20a9fbbb46c7db335a08a259ed69b62d'
  },
  {
    name: 'pillClass',
    anchor: 'function pillClass',
    closer: ': string {',
    logicChars: 248,
    logicSha: '2e353c095f924e8f1504e8a49e201faeaedf83651042a80861e11f5274a2c1bd',
    copySha: 'a47c40192f54fbb3f27518a9403cbe21601e92e78965336fd6a940b09bb32a9b'
  },
  {
    name: 'dotClass',
    anchor: 'function dotClass',
    closer: ': string {',
    logicChars: 248,
    logicSha: '5d0add74baf03086488af6d9cff6592880f4b3b45aaf1fbb7e3921bc617dc168',
    copySha: '5cd2d71835be78af98d33c3a1379f7d7bdae320fbd078bb0053a6b504c486ee9'
  },
  {
    name: 'tintClass',
    anchor: 'function tintClass',
    closer: ': string {',
    logicChars: 240,
    logicSha: 'f911da7bdad776db8d8c01dd54b3e754c4b3647e6c9a4fa034a2a7a159360506',
    copySha: 'c46b47a01c9779631d4411a94e05cfd407e719cf3f16ae6f128ad6a20f90683c'
  },
  {
    name: 'kindTierPillClass',
    anchor: 'function kindTierPillClass',
    closer: "| 'p-fail-human' {",
    logicChars: 145,
    logicSha: '406108cedc2a355a2a5de8f9dfd1158009fdde70529b0bf6ac0d1049fcc562b5',
    copySha: 'e4884d99430750cbf579e78e1225b20825ef82e4066f61ed606ceec21b6066ed'
  }
]

describe('F-726 第 5 轮 §2.2 分色族逐字搬运证明', () => {
  for (const entry of VERBATIM) {
    it(`${entry.name} 的声明体与搬前逐字相等（LOGIC + COPY 双哈希）`, () => {
      const source = moduleSource(MODULE)
      const body =
        entry.closer === null
          ? statementBody(source, entry.anchor)
          : functionBody(source, entry.anchor, entry.closer)
      const logic = stripSpace(body)
      expect(logic, `${entry.name} 去空白后的正文字符数`).toHaveLength(entry.logicChars)
      expect(sha256(logic), `${entry.name} LOGIC_SHA`).toBe(entry.logicSha)
      expect(sha256(stringLiterals(body)), `${entry.name} COPY_SHA`).toBe(entry.copySha)
    })
  }

  it('board.tsx 只剩 import 与调用点，六个成员一个副本都不带', () => {
    const source = moduleSource('board.tsx')
    for (const anchor of [
      'type FailTone =',
      'function failToneOf',
      'function pillClass',
      'function dotClass',
      'function tintClass',
      'function kindTierPillClass'
    ]) {
      expect(source.includes(anchor), `board.tsx 仍自带 ${anchor}`).toBe(false)
    }
    // 口径注释也没留下：doc 注释跟着函数走，剩半句就是「搬了一半」。
    for (const phrase of [
      '显示层第一处「按原因分色」',
      '别各判各的',
      '状态 → 状态 pill 配色类',
      '状态 → 卡片右上状态点配色类',
      '状态 → 卡片底色 tint 类',
      '底座证据三档 → pill 配色'
    ]) {
      expect(source.includes(phrase), `board.tsx 仍留着分色族的口径注释「${phrase}」`).toBe(false)
    }
    expect(importBindings(source, './board-status-styles')).toEqual(
      'FailTone dotClass failToneOf kindTierPillClass pillClass tintClass'.split(' ')
    )
  })

  it('分色轴不许在别处再长出一份：board.tsx 不 re-export，洞察带改吃同一份 FailTone', () => {
    // 外部没有消费点（真读全仓：pillClass / kindTierPillClass 只经 board.tsx 的 deps 注入进洞察带），
    // 所以本模块的导出面只服务 board.tsx。开一条 re-export 就等于把内部配色口径变成公共契约。
    expect(exportBindings(moduleSource('board.tsx'), './board-status-styles')).toBeNull()
    const band = moduleSource('board-insight-band.ts')
    expect(band.includes("import type { FailTone } from './board-status-styles'")).toBe(true)
    expect(band.includes("type FailTone = 'human' | 'system'"), '洞察带仍自带第二份 FailTone').toBe(
      false
    )
  })

  it('该留在 board.tsx 的确实留下了（E 族的失败原因口径不随分色轴走）', () => {
    const board = moduleSource('board.tsx')
    expect(board).toContain('const FAIL_CLASS_META_BY_NAME')
    expect(board).toContain('type FailureBucket =')
    const moved = moduleSource(MODULE)
    // 声明形状而不是名字：本模块文件头写着这俩留在 board.tsx，按名字查会把自己那条注释判成副本。
    expect(moved.includes('const FAIL_CLASS_META_BY_NAME')).toBe(false)
    expect(moved.includes('type FailureBucket =')).toBe(false)
    // 本模块零 import：它只把字符串映射成 class 名，不该顺带拖进 DOM 或桥。
    expect(moved.includes('\nimport ')).toBe(false)
  })
})

describe('F-726 第 5 轮 §2.3.2 分色呈现平价', () => {
  it('六个状态的 pill / dot / tint 三轴逐字（未登记状态走中性档，failed 走分色轴）', () => {
    expect({
      pending_approval: [
        pillClass('pending_approval'),
        dotClass('pending_approval'),
        tintClass('pending_approval')
      ],
      paused: [pillClass('paused'), dotClass('paused'), tintClass('paused')],
      running: [pillClass('running'), dotClass('running'), tintClass('running')],
      wait_review: [pillClass('wait_review'), dotClass('wait_review'), tintClass('wait_review')],
      done: [pillClass('done'), dotClass('done'), tintClass('done')],
      failed: [pillClass('failed'), dotClass('failed'), tintClass('failed')],
      cancelled: [pillClass('cancelled'), dotClass('cancelled'), tintClass('cancelled')]
    }).toEqual({
      pending_approval: ['p-attention', 'd-attention', 't-attention'],
      paused: ['p-attention', 'd-attention', 't-attention'],
      running: ['p-working', 'd-working', 't-working'],
      wait_review: ['p-review', 'd-review', 't-review'],
      done: ['p-done', 'd-done', 't-done'],
      failed: ['p-failed', 'd-failed', 't-failed'],
      cancelled: ['p-queued', 'd-queued', '']
    })
  })

  it('人工判定退出红色转琥珀，系统故障留在红：三轴同时换档，只换一个是呈现 bug', () => {
    expect([
      pillClass('failed', 'human'),
      dotClass('failed', 'human'),
      tintClass('failed', 'human')
    ]).toEqual(['p-fail-human', 'd-fail-human', 't-fail-human'])
    // tone 传了别的状态才跟着走：非 failed 状态没有分色轴，human 也不许改配色。
    expect(pillClass('done', 'human')).toBe('p-done')
    expect(dotClass('running', 'human')).toBe('d-working')
    expect(tintClass('wait_review', 'human')).toBe('t-review')
  })

  it('failToneOf：只有明确 tone=human 才算人工，读不出原因一律按系统给红', () => {
    expect(failToneOf({ tone: 'human' })).toBe('human')
    expect(failToneOf({ tone: 'system' })).toBe('system')
    expect(failToneOf({})).toBe('system')
    expect(failToneOf({ tone: 'pending_approval' })).toBe('system')
    expect(failToneOf(null)).toBe('system')
    expect(failToneOf(undefined)).toBe('system')
  })

  it('kindTierPillClass：不可用档刻意不留色，失败档复用同一条分色轴', () => {
    expect(kindTierPillClass({ tier: 'recent_success' })).toBe('p-done')
    expect(kindTierPillClass({ tier: 'recent_failure', tone: 'human' })).toBe('p-fail-human')
    expect(kindTierPillClass({ tier: 'recent_failure', tone: 'system' })).toBe('p-failed')
    expect(kindTierPillClass({ tier: 'recent_failure' })).toBe('p-failed')
    expect(kindTierPillClass({ tier: 'unavailable' })).toBe('p-queued')
    expect(kindTierPillClass({ tier: 'recent_success', tone: 'human' })).toBe('p-done')
  })
})

/** 与 board-run-chain.test.ts / board-card-actions.test.ts 同一套口径：现读文件，不写死行数。 */
function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 单行声明体：取声明行里 `=` 之后的全部文本（类型别名 / 常量共用，形参与类型标注不进哈希）。 */
function statementBody(source: string, anchor: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const line = source.slice(at, source.indexOf('\n', at))
  const eq = line.indexOf('=')
  if (eq === -1) throw new Error(`${anchor} 这一行里没有 =`)
  return line.slice(eq + 1)
}

/** 函数体：签名 `{` 之后到与之配对的 `}` 之前的全部文本。 */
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

function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}

/** 真读 `import { … } from '<from>'` 的绑定清单（排序后），注释里提到符号名不会假绿。 */
function importBindings(source: string, from: string): string[] {
  const hit = new RegExp(
    `^import \\{([^}]*)\\} from '${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`,
    'm'
  ).exec(source)
  if (hit === null) throw new Error(`board.tsx 没有 import { ... } from '${from}'`)
  return (hit[1] ?? '')
    .split(',')
    .map((name) => name.trim().replace(/^type\s+/, ''))
    .filter((name) => name !== '')
    .sort()
}

/** `export { … } from '<from>'`：分色族不许有这条，所以找不到才是对的。 */
function exportBindings(source: string, from: string): string[] | null {
  const hit = new RegExp(
    `^export \\{([^}]*)\\} from '${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`,
    'm'
  ).exec(source)
  return hit === null ? null : (hit[1] ?? '').split(',').map((name) => name.trim())
}
