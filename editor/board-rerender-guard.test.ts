// @vitest-environment happy-dom
/**
 * F-755 §1.4 抽段腾行的逐字证明 + §1.3 摘要判据（纯函数两组在这里；需要真 DOM 的滚动用例、
 * 以及板面级的整帧跳过证据都在 board-frame-phase.test.ts —— 挂载与 DOM 夹具全单只有一份）。
 *
 * board-rerender-guard.ts 的开头一族成员是从 board.tsx **逐字搬来**的，不是重写：本单三件事的
 * 新逻辑一行都不许混进抽段那一笔，所以「搬的过程有没有顺手改判据 / 改文案」必须由哈希执法，
 * 而不是由人眼复核。口径沿用 F-726 / F-750 / F-753：
 * 1. **逐字搬运证明**：15 个成员的声明体，LOGIC（掐掉全部空白）+ COPY（字符串与模板字面量原样
 *    逐行拼接）双哈希等于搬前基线，正文字符数一起写死。基线哈希是在开工时的 base（e56e0765）
 *    的 board.tsx 上实测算出来的，搬家时改排版不红、改判据或文案必红；
 * 2. **board.tsx 只剩 import 与调用点**：原位置一个副本都不带（连口径注释也不留），import / re-export
 *    两张绑定清单精确等值（不是裸名正则，board.tsx 的注释里本来就会提这些名字）；
 * 3. **呈现平价**：搬出来的聚合读数与 applyTypography 的写变量口径，逐字给硬编码期望值——
 *    applyTypography 是这一族里唯一改了签名的成员（闭包 `root` 改成入参），所以它必须被测一次
 *    真调用，而不是只测哈希。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGENT_KIND_OPTIONS,
  AGENT_KIND_TIER_LABELS,
  AGENT_KIND_TIERS,
  DEFAULT_AGENT_KIND,
  NO_EVIDENCE_CLASS,
  agentKindEvidence,
  applyTypography,
  createRerenderGuard,
  digestOf,
  projectChipText,
  stableSerialize,
  unknownAgentKinds,
  usageInsight
} from './board-rerender-guard'
import { createFramePhase } from './board-frame-phase'

const LEAF = 'board-rerender-guard.ts'

/**
 * 15 个成员的搬前基线。`closer` 是声明体开跑的那个定界符（箭头函数取 `void => {`、
 * 返回类型写成对象字面量的 `usageInsight` 取签名里最后一处 `} {`）；`null` = 单行声明，
 * 取同一行里 `=` 之后的全部文本。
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
    name: 'EditorTypographyLike',
    anchor: 'type EditorTypographyLike = {',
    closer: ' = {',
    logicChars: 99,
    logicSha: 'e776980f8b12b2f10c6455eb7b8f99f860ae4b4c90a6f3187a78ce9c1a06ac19',
    copySha: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  },
  {
    name: 'AGENT_KIND_OPTIONS',
    anchor: 'const AGENT_KIND_OPTIONS',
    closer: ' = [',
    logicChars: 150,
    logicSha: 'f58079f27957d1072141ba590880440e4e595f5223e77d3091b6525124d2e58b',
    copySha: '50a998eb4a5b680f371981bf6e97dc9572d945e28434f5e3fc8f360fe5c3e66a'
  },
  {
    name: 'DEFAULT_AGENT_KIND',
    anchor: 'const DEFAULT_AGENT_KIND',
    closer: null,
    logicChars: 7,
    logicSha: 'b9ab7baf11f1bdaf6b174043e131fce9fc723b0abceb6824a3244923dd66e213',
    copySha: 'b9ab7baf11f1bdaf6b174043e131fce9fc723b0abceb6824a3244923dd66e213'
  },
  {
    name: 'TYPOGRAPHY_VARS',
    anchor: 'const TYPOGRAPHY_VARS',
    closer: ' = [',
    logicChars: 133,
    logicSha: '70f116aaf345dd48d5540e27a9dc89fbebd42dc1bc4db3d5c197cb4457fce4f9',
    copySha: '8f412b6a8a8c3a3b37329f02cbefb7b38979c8cff631ea7892e345a1d8701382'
  },
  {
    name: 'applyTypography',
    anchor: 'const applyTypography',
    closer: 'void => {',
    logicChars: 920,
    logicSha: '9b030ed1e807eaaa138842f3d616267b288167975754c94a025f101d8e6d716f',
    copySha: '2e847bb5b727dcadc564361a06790befe80b2b052b134580adcc7ea9492e15d1'
  },
  {
    name: 'projectChipText',
    anchor: 'function projectChipText',
    closer: ': string {',
    logicChars: 131,
    logicSha: '5e61804e9c22a3505b93d0a75da37fe6e16c3d7ab7220173c42fe2349c764b6b',
    copySha: '84b19288b3accd87cdc1e770f28efe0e3f8548143887220f035b8d509bcbc7b7'
  },
  {
    name: 'NO_EVIDENCE_CLASS',
    anchor: 'const NO_EVIDENCE_CLASS',
    closer: null,
    logicChars: 13,
    logicSha: '9997138e05331dd02e4437a4ed401ac71bd1637419f6bdbad1449b2b06c5ca60',
    copySha: '9997138e05331dd02e4437a4ed401ac71bd1637419f6bdbad1449b2b06c5ca60'
  },
  {
    name: 'usageInsight',
    anchor: 'function usageInsight',
    closer: '} {',
    logicChars: 487,
    logicSha: '514fe7efb9238bb4ae1149ed256bf48190c6e7b090cbfff3219411e1ad3d198c',
    copySha: 'a7b0d0e9073c587fe9ea9eb64843b3dec29b0380e3510b61ed6e23579c38b00e'
  },
  {
    name: 'AGENT_KIND_TIERS',
    anchor: 'const AGENT_KIND_TIERS',
    closer: '([',
    logicChars: 46,
    logicSha: 'a67a936eb2f85435a1afe4b4687dced740b459df4c8eb1ebf06476652f816cea',
    copySha: '0d38f5d5b2deb94770237956ef86a3c8f7422bc78d280f46a4c84ce73d54d3da'
  },
  {
    name: 'AGENT_KIND_TIER_LABELS',
    anchor: 'const AGENT_KIND_TIER_LABELS',
    closer: '({',
    logicChars: 64,
    logicSha: '718debc3abe11c5aa5b23dfb3d8b2e7e9be25ab60b4b51c28a4dc0903a61a3af',
    copySha: 'c7a1a677ba24afb9f8555ccc4ee2f1c5fd728791e5a80d3c38ac6e61c0c39249'
  },
  {
    name: 'AgentKindEvidence',
    anchor: 'type AgentKindEvidence',
    closer: ' = {',
    logicChars: 390,
    logicSha: '4a343a866d712370c389ffea2585238e062e815c67d23207bdc4618e8b21f40c',
    copySha: '0d38f5d5b2deb94770237956ef86a3c8f7422bc78d280f46a4c84ce73d54d3da'
  },
  {
    name: 'byRecency',
    anchor: 'function byRecency',
    closer: ': number {',
    logicChars: 112,
    logicSha: 'd8c8246f36e8a42dd75b31ae521550389c49dff9ff9d46f7977d4bfe3410c94e',
    copySha: '179474413d6495c871076839786be3ee0717058e0498743e21cf1e199c799eea'
  },
  {
    name: 'isTerminalOutcome',
    anchor: 'function isTerminalOutcome',
    closer: ': boolean {',
    logicChars: 50,
    logicSha: '4fdc7cfb1585e2ac002eca180dab88441bbf01f92cc37c9a7c8a03db2817a708',
    copySha: '97bb5a098e9dbc9792eaa776b566983982eeff1f1b30fd08f1f77a6f70dcf684'
  },
  {
    name: 'agentKindEvidence',
    anchor: 'function agentKindEvidence',
    closer: '[] {',
    logicChars: 844,
    logicSha: '6de8e1db9d435747b89e82af5c8cf0d10078d295fa85b032a3f7486c962cb4df',
    copySha: 'bd953456d2f0707a650e93c1ef904004d65eea26882c9ebc62c33f247943c283'
  },
  {
    name: 'unknownAgentKinds',
    anchor: 'function unknownAgentKinds',
    closer: '> {',
    logicChars: 369,
    logicSha: 'e6933394c819ca21a840c5790a2409d701595ecb92dec969ad78a16a2c784aed',
    copySha: 'c095844909d65493b147613e3ec20247635039ea8f0cf2913aee8ed8448b7746'
  }
]

describe('F-755 §1.4 抽段逐字搬运证明', () => {
  for (const entry of VERBATIM) {
    it(`${entry.name} 的声明体与搬前逐字相等（LOGIC + COPY 双哈希）`, () => {
      const body = declarationBody(moduleSource(LEAF), entry.anchor, entry.closer)
      const logic = stripSpace(body)
      expect(logic, `${entry.name} 去空白后的正文字符数`).toHaveLength(entry.logicChars)
      expect(sha256(logic), `${entry.name} LOGIC_SHA`).toBe(entry.logicSha)
      expect(sha256(stringLiterals(body)), `${entry.name} COPY_SHA`).toBe(entry.copySha)
    })
  }

  it('board.tsx 只剩 import 与调用点：15 个成员一个副本都不带，口径注释也不留', () => {
    const source = moduleSource('board.tsx')
    for (const anchor of VERBATIM.map((entry) => entry.anchor)) {
      expect(source.includes(anchor), `board.tsx 仍自带 ${anchor}`).toBe(false)
    }
    for (const phrase of [
      'BOARD_CSS 的 .fleet-board 规则消费的一组根节点 CSS 变量',
      '宿主编辑器字体写进根节点变量',
      '顶栏项目 chip 的文本',
      '失败聚合的「读不出原因」桶键',
      '任务集合 → 吞吐读数',
      '底座可用性的**全部**三档',
      '快照里出现、但**不在闭集里**的 agentKind'
    ]) {
      expect(source.includes(phrase), `board.tsx 仍留着搬出族的口径注释「${phrase}」`).toBe(false)
    }
    expect(importBindings(source, './board-rerender-guard')).toEqual(
      'AGENT_KIND_OPTIONS DEFAULT_AGENT_KIND EditorTypographyLike NO_EVIDENCE_CLASS agentKindEvidence applyTypography createRerenderGuard projectChipText unknownAgentKinds usageInsight'.split(
        ' '
      )
    )
    expect(exportBindings(moduleSource('board.tsx'), './board-rerender-guard')).toEqual(
      'AGENT_KIND_OPTIONS AGENT_KIND_TIERS AGENT_KIND_TIER_LABELS DEFAULT_AGENT_KIND NO_EVIDENCE_CLASS agentKindEvidence unknownAgentKinds usageInsight'.split(
        ' '
      )
    )
  })

  it('该留在 board.tsx 的确实留下了（失败聚合那族被既有钉子钉在原处）', () => {
    const board = moduleSource('board.tsx')
    for (const anchor of [
      'const EMPTY_SNAPSHOT: FleetSnapshot',
      'const FAIL_CLASS_META_BY_NAME',
      'type FailureBucket =',
      'const INSIGHT_EXAMPLE_LIMIT',
      'function failureInsight('
    ]) {
      expect(board.includes(anchor), `board.tsx 不再自带 ${anchor}`).toBe(true)
    }
    const moved = moduleSource(LEAF)
    for (const anchor of [
      'const FAIL_CLASS_META_BY_NAME',
      'type FailureBucket =',
      'function failureInsight('
    ]) {
      expect(moved.includes(anchor), `${anchor} 不该跟着本单无关的族搬走`).toBe(false)
    }
  })

  it('无状态闸（F-718 §2.3.2 口径）：新叶子只有 const / 冻结表，不拖进宿主与定时器', () => {
    const moved = moduleSource(LEAF)
    expect(moved.includes("from './board'"), '新叶子不许 import 宿主板面').toBe(false)
    expect(moved.includes("from './board.tsx'"), '新叶子不许 import 宿主板面').toBe(false)
    for (const forbidden of [
      'setTimeout(',
      'setInterval(',
      'localStorage',
      'sessionStorage',
      'document.cookie',
      'window.orca'
    ]) {
      expect(moved.includes(forbidden), `新叶子不该碰 ${forbidden}`).toBe(false)
    }
    for (const shape of [/^let /m, /^var /m]) {
      expect(shape.test(moved), `新叶子模块级出现 ${shape}：守卫的上一帧状态只能由闭包持有`).toBe(
        false
      )
    }
  })
})

describe('F-755 §1.3 整帧摘要与重绘判定', () => {
  it('stableSerialize：键序与 undefined 都不进摘要，数组顺序进，标量走 JSON 口径', () => {
    expect(stableSerialize({ b: 1, a: 2 })).toBe(stableSerialize({ a: 2, b: 1 }))
    expect(stableSerialize({ a: 1, b: undefined })).toBe(stableSerialize({ a: 1 }))
    expect(stableSerialize({ a: [1, 2] })).not.toBe(stableSerialize({ a: [2, 1] }))
    expect([stableSerialize(null), stableSerialize(0), stableSerialize('0')]).toEqual([
      'null',
      '0',
      '"0"'
    ])
  })

  it('摘要只排 revision：动任何一个画上屏的字段都得换摘要', () => {
    const base = snapshot()
    expect(digestOf({ ...base, revision: 99 })).toBe(digestOf(base))
    for (const next of [
      row({ title: '改了标题' }),
      row({ status: 'review' }),
      row({ elapsedMs: 61000 }),
      row({ events: [{ kind: 'tool', text: 'edit a.ts', at: '2026-12-16T10:00:00.000Z' }] }),
      row({ usage: { turns: 3, tokens: 900 } }),
      row({ dependsOn: ['T-0'] }),
      { ...base, projects: [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }] }
    ]) {
      expect(digestOf(next as FleetSnapshot), JSON.stringify(next)).not.toBe(digestOf(base))
    }
    // 键序不同（拉取响应 vs 推送帧的构造顺序）仍旧是同一帧
    expect(
      digestOf({ tasks: base.tasks, projects: base.projects, revision: 4 } as FleetSnapshot)
    ).toBe(digestOf(base))
  })

  it('守卫：同一帧第二次不重绘；内容或提示条变了立刻重绘（K4 的反向对照）', () => {
    const guard = createRerenderGuard()
    const frame = createFramePhase()
    const first = snapshot()
    expect(guard.shouldRender(null, frame)).toBe(true)
    expect(guard.shouldRender(null, frame)).toBe(false)
    expect(guard.shouldRender(first, frame)).toBe(true)
    expect(guard.shouldRender({ ...first, revision: 42 }, frame)).toBe(false)
    // 失败一帧要画上错误条，重拉回同一份内容又要抹掉它：相位变了就得重绘
    frame.failed(new Error('worker 掉了'))
    expect(guard.shouldRender(first, frame)).toBe(true)
    frame.succeeded()
    expect(guard.shouldRender(first, frame)).toBe(true)
    expect(guard.shouldRender(first, frame)).toBe(false)
    expect(guard.shouldRender(row({ status: 'review' }) as FleetSnapshot, frame)).toBe(true)
    expect(guard.shouldRender(row({ status: 'review' }) as FleetSnapshot, frame)).toBe(false)
    expect(guard.digest()).not.toBeNull()
  })
})

describe('F-755 §1.4 抽段呈现平价', () => {
  it('吞吐读数：null 既不分子也不分母，两个字段各算各的分母', () => {
    expect(
      usageInsight([
        { usage: { turns: 10, tokens: 100 } },
        { usage: { turns: 20, tokens: null } },
        { usage: { turns: null, tokens: 300 } },
        { usage: null },
        {}
      ] as FleetTaskView[])
    ).toEqual({
      scanned: 5,
      turnSamples: 2,
      tokenSamples: 2,
      avgTurns: 15,
      avgTokens: 200
    })
    expect(usageInsight([])).toEqual({
      scanned: 0,
      turnSamples: 0,
      tokenSamples: 0,
      avgTurns: null,
      avgTokens: null
    })
  })

  it('底座三档：只有终态任务构成结局，进行中不升格；表外 kind 单列不并格', () => {
    expect(AGENT_KIND_TIERS).toEqual(['unverified', 'recent_success', 'recent_failure'])
    expect(Object.keys(AGENT_KIND_TIER_LABELS)).toEqual(AGENT_KIND_TIERS.slice())
    expect(DEFAULT_AGENT_KIND).toBe('qoder')
    expect(NO_EVIDENCE_CLASS).toBe('no_evidence')
    expect(AGENT_KIND_OPTIONS.map((option) => option.value)).toEqual([
      'qoder',
      'qoder-cli',
      'claude-code',
      'qoder-cn'
    ])

    const evidence = agentKindEvidence([
      task('T-1', 'qoder', 'running', '2026-12-01T00:00:00.000Z'),
      task('T-2', 'qoder', 'failed', '2026-12-02T00:00:00.000Z'),
      task('T-3', 'qoder', 'done', '2026-12-03T00:00:00.000Z'),
      task('T-4', 'claude-code', 'running', '2026-12-04T00:00:00.000Z'),
      task('T-5', 'qoder-cli', 'done', '2026-12-05T00:00:00.000Z')
    ])
    const byKind = new Map(evidence.map((item) => [item.kind, item]))
    expect(byKind.get('qoder')).toMatchObject({
      tier: 'recent_success',
      tierLabel: '最近一次成功',
      observed: 3,
      outcomes: 2
    })
    expect(byKind.get('claude-code')).toMatchObject({
      tier: 'unverified',
      tierLabel: '未验证',
      observed: 1,
      outcomes: 0,
      recent: null
    })
    expect(byKind.get('qoder-cn')).toMatchObject({ tier: 'unverified', observed: 0, outcomes: 0 })
    expect(byKind.get('qoder-cli')?.recent).toEqual({
      id: 'T-5',
      status: 'done',
      label: '完成',
      at: '2026-12-05T00:00:00.000Z'
    })

    expect(
      unknownAgentKinds([
        task('T-6', 'codex', 'done', '2026-12-06T00:00:00.000Z'),
        task('T-7', 'codex', 'done', '2026-12-06T00:00:00.000Z'),
        task('T-8', '  ', 'done', '2026-12-06T00:00:00.000Z'),
        task('T-9', 'qoder', 'done', '2026-12-06T00:00:00.000Z'),
        task('T-10', 'aider', 'failed', '2026-12-06T00:00:00.000Z')
      ])
    ).toEqual([
      { kind: 'codex', count: 2 },
      { kind: 'aider', count: 1 }
    ])
  })

  it('顶栏 chip：裸 UUID 改画「未命名项目 + 前 8 位」，未知项目的 `? ` 前缀照旧', () => {
    expect(projectChipText({ id: 'p-1', name: 'orca-fleet-console', known: true })).toBe(
      'orca-fleet-console'
    )
    expect(projectChipText({ id: 'p-1', name: '', known: true })).toBe('未命名项目 p-1')
    expect(
      projectChipText({
        id: '3f2a1b9c-7d4e-4a5b-8c6d-1e2f3a4b5c6d',
        name: '3f2a1b9c-7d4e-4a5b-8c6d-1e2f3a4b5c6d',
        known: false
      })
    ).toBe('? 未命名项目 3f2a1b9c')
    expect(projectChipText({ id: 'p-2', name: '匿名', known: false })).toBe('? 匿名')
  })

  it('applyTypography：先清空再逐字段校验写入，lineHeight=0 与不可信字段一律回样式表兜底', () => {
    const root = document.createElement('div')
    applyTypography(root, {
      cssFontFamily: '  JetBrains Mono  ',
      fontSize: 13,
      fontWeight: '500',
      lineHeight: 1.6,
      fontLigatures: false
    })
    expect(root.style.getPropertyValue('--fleet-font-family')).toBe('JetBrains Mono')
    expect(root.style.getPropertyValue('--fleet-font-size')).toBe('13px')
    expect(root.style.getPropertyValue('--fleet-font-weight')).toBe('500')
    expect(root.style.getPropertyValue('--fleet-line-height')).toBe('1.6px')
    expect(root.style.getPropertyValue('--fleet-ligatures')).toBe('none')
    expect(root.style.getPropertyValue('--fleet-ligature-features')).toBe('"liga" 0, "calt" 0')

    root.style.setProperty('--fleet-font-size', '13px')
    applyTypography(root, { fontSize: 0, lineHeight: 0, fontWeight: '9000;', cssFontFamily: ' ' })
    expect(root.style.getPropertyValue('--fleet-font-size')).toBe('')
    expect(root.style.getPropertyValue('--fleet-line-height')).toBe('')
    expect(root.style.getPropertyValue('--fleet-font-weight')).toBe('')
    expect(root.style.getPropertyValue('--fleet-font-family')).toBe('')
    expect(root.style.getPropertyValue('--fleet-ligatures')).toBe('')

    applyTypography(root, { fontLigatures: true })
    expect(root.style.getPropertyValue('--fleet-ligatures')).toBe('')
    applyTypography(root, null as unknown as EditorTypographyLikeValue)
    expect(root.getAttribute('style') ?? '').toBe('')
  })
})

type EditorTypographyLikeValue = Parameters<typeof applyTypography>[1]

/** 造一条最小任务视图：本文件只吃搬出来的纯函数，不碰 board.tsx 的挂载面。 */
function task(id: string, agentKind: string, status: string, updatedAt: string): FleetTaskView {
  return { id, title: id, status, lane: status, agentKind, updatedAt } as FleetTaskView
}

/** 与 board-run-chain.test.ts / board-status-styles.test.ts 同一套口径：现读文件，不写死行数。 */
function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 声明体：`closer` 处那个定界符的内层全部文本；`null` = 单行声明取 `=` 之后。 */
function declarationBody(source: string, anchor: string, closer: string | null): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  if (closer === null) {
    const line = source.slice(at, source.indexOf('\n', at))
    const eq = line.indexOf('=')
    if (eq === -1) throw new Error(`${anchor} 这一行里没有 =`)
    return line.slice(eq + 1)
  }
  const open = source.indexOf(closer, at) + closer.length - 1
  const opener = source[open]
  const closerChar = opener === '[' ? ']' : opener === '(' ? ')' : '}'
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === opener) depth += 1
    else if (ch === closerChar) {
      depth -= 1
      if (depth === 0) break
    }
  }
  if (i >= source.length) throw new Error(`${anchor} 没配对到收尾的 ${closerChar}`)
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

/** 真读 `import { … } from '<from>'` 的绑定清单（排序后、`type` 前缀剥掉）。 */
function importBindings(source: string, from: string): string[] {
  const hit = declarationList(source, 'import', from)
  if (hit === null) throw new Error(`board.tsx 没有 import { ... } from '${from}'`)
  return hit.map((name) => name.replace(/^type\s+/, '')).sort()
}

/** `export { … } from '<from>'` 的绑定清单（re-export 面：外部消费点靠它，少了就红）。 */
function exportBindings(source: string, from: string): string[] | null {
  const hit = declarationList(source, 'export', from)
  return hit === null ? null : hit.sort()
}

/** 滚动用例的快照：一条 running 任务 + 一个项目，字段够板面画满三处读数。 */
function snapshot(): FleetSnapshot {
  return {
    revision: 1,
    tasks: [{ id: 'T-1', title: '首帧三态', status: 'running', elapsedMs: 60000 }],
    projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
  } as FleetSnapshot
}

/** 摘要用例的变体行：基线那条任务上改 / 加一个字段（revision 与 projects 不动）。 */
function row(extra: Record<string, unknown>): FleetSnapshot {
  return { ...snapshot(), tasks: [{ id: 'T-1', title: '首帧三态', status: 'running', ...extra }] }
}

function declarationList(source: string, keyword: string, from: string): string[] | null {
  const hit = new RegExp(
    `^${keyword} \\{([^}]*)\\} from '${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`,
    'm'
  ).exec(source)
  if (hit === null) return null
  return (hit[1] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
}
