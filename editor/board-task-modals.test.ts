// @vitest-environment happy-dom
/**
 * F-726 第 3 轮 §2.3 的钉子（两个弹层那一半）。
 *
 * buildNewTaskModal + buildDispatchModal 从 editor/board.tsx 的 mountBoard 闭包搬到
 * editor/board-task-modals.ts 之后，三档建单面（初始 / 校验失败 / 拆分计划）与三档派发面
 * （空文本 / 思考中 / 可提交）画出来的读数必须逐字不变。
 *
 * 派发面还多扛一条：**唯一的接缝**。草稿的权威副本仍在 board.tsx 的闭包里（F-712 只把一句话
 * 交给 fleet.draftTask，从不落盘），新模块每次渲染现取现传、写回走 setDispatchText，所以
 * 「输入中遇到重绘」必须仍保住已打的那句话。建单面没有这条接缝：modalForm 是对象引用，
 * 正文里的属性写直接落回闭包那份。
 *
 * 期望值全部硬编码自搬前实测（git show 11f334fa 的 board.tsx 渲染），不是跑出来的快照。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null = null
let created: Record<string, unknown>[] = []

const queryByTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const byTestId = (id: string): HTMLElement => {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}
const text = (id: string): string | null => queryByTestId(id)?.textContent ?? null
const shown = (id: string) => (): boolean => queryByTestId(id) !== null
const value = (id: string): string => (queryByTestId(id) as HTMLInputElement | null)?.value ?? ''

async function waitUntil(condition: () => boolean, message = '条件迟迟没满足'): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let ok = false
    try {
      ok = condition()
    } catch {
      ok = false
    }
    if (ok) return
    await new Promise((done) => setTimeout(done, 5))
  }
  throw new Error(message)
}

const draft = (title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  title,
  prompt: `正文：${title}`,
  projectId: 'p-orca',
  agentKind: 'qodercli 无头',
  briefPath: '',
  timeoutSec: '',
  maxTurns: '',
  budgetUsd: '',
  ...extra
})

type Drafts = (input: unknown) => unknown

/** 挂一块板：默认派发返回单张草案、建单回执给真 id；要拆单 / 挂起的用例自己覆盖。 */
async function mountBoardWith(
  handlers: { drafts?: Drafts; draftPending?: boolean } = {}
): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  created = []
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => {
      if (name === REQUESTS.snapshot)
        return {
          revision: 7,
          tasks: [],
          projects: [{ id: 'p-orca', name: 'orca', active: 0, limit: 3 }]
        }
      if (name === REQUESTS.draftTask)
        return handlers.drafts
          ? handlers.drafts(input)
          : { drafts: [draft('把 #20832 修一下', { timeoutSec: '1800' })] }
      if (name === REQUESTS.createTask) {
        created.push(input as Record<string, unknown>)
        return { ok: true, taskId: `T-9${created.length}` }
      }
      return { ok: true }
    })
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(shown('create-task'), '工具栏没画出来')
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null as never
  document.body.innerHTML = ''
})

const FIELDS = [
  'new-task-title',
  'new-task-prompt',
  'new-task-brief',
  'new-task-project',
  'new-task-agent',
  'new-task-timeoutSec',
  'new-task-maxTurns',
  'new-task-budgetUsd'
]

/** 建单弹层整面读数：外壳 + 八个字段（含标签与下拉项）+ 提示位 + 翻页 + 两颗钮。 */
function newTaskReadings(): Record<string, unknown> {
  const modal = queryByTestId('new-task-modal')
  return {
    layerRole: queryByTestId('modal-layer')?.getAttribute('role') ?? null,
    modalRole: modal?.getAttribute('role') ?? null,
    modalAria: modal?.getAttribute('aria-label') ?? null,
    head: modal?.querySelector('.modal-head')?.textContent ?? null,
    labels: Array.from(modal?.querySelectorAll('.field > span') ?? []).map(
      (node) => node.textContent ?? ''
    ),
    note: text('new-task-note'),
    noteRole: queryByTestId('new-task-note')?.getAttribute('role') ?? null,
    error: text('new-task-error'),
    errorRole: queryByTestId('new-task-error')?.getAttribute('role') ?? null,
    fields: FIELDS.map((id) => {
      const node = queryByTestId(id) as HTMLInputElement | null
      return {
        id,
        tag: node?.tagName ?? null,
        aria: node?.getAttribute('aria-label') ?? null,
        placeholder: node?.getAttribute('placeholder') ?? null,
        type: node?.getAttribute('type') ?? null,
        value: node?.value ?? '',
        options:
          node?.tagName === 'SELECT'
            ? Array.from(node.querySelectorAll('option')).map((o) => `${o.value}:${o.textContent}`)
            : null
      }
    }),
    split: queryByTestId('split-nav')
      ? {
          count: text('split-count'),
          prevDisabled: (byTestId('split-prev') as HTMLButtonElement).disabled,
          nextDisabled: (byTestId('split-next') as HTMLButtonElement).disabled,
          rel: text('split-rel'),
          skip: text('split-skip'),
          skipPressed: byTestId('split-skip').getAttribute('aria-pressed'),
          dots: Array.from(container.querySelectorAll('.split-dot')).map((dot) => ({
            label: dot.getAttribute('aria-label'),
            cls: dot.className
          }))
        }
      : null,
    foot: ['new-task-cancel', 'new-task-submit'].map((id) => ({
      id,
      text: text(id)
    }))
  }
}

/** 派发弹层整面读数。 */
function dispatchReadings(): Record<string, unknown> {
  const modal = queryByTestId('smart-dispatch-modal')
  return {
    layerRole: queryByTestId('smart-dispatch-layer')?.getAttribute('role') ?? null,
    modalRole: modal?.getAttribute('role') ?? null,
    modalAria: modal?.getAttribute('aria-label') ?? null,
    busy: modal?.getAttribute('aria-busy') ?? null,
    head: modal?.querySelector('.modal-head')?.textContent ?? null,
    label: modal?.querySelector('.field > span')?.textContent ?? null,
    placeholder: queryByTestId('smart-dispatch-input')?.getAttribute('placeholder') ?? null,
    inputAria: queryByTestId('smart-dispatch-input')?.getAttribute('aria-label') ?? null,
    typed: value('smart-dispatch-input'),
    hint: modal?.querySelector('.dispatch-hint')?.textContent ?? null,
    note: text('smart-dispatch-note'),
    noteRole: queryByTestId('smart-dispatch-note')?.getAttribute('role') ?? null,
    cancel: text('smart-dispatch-cancel'),
    submit: text('smart-dispatch-submit')
  }
}

const OPEN_DISPATCH = async (): Promise<void> => {
  byTestId('smart-dispatch').click()
  await waitUntil(shown('smart-dispatch-modal'), '派发弹层没打开')
}
const OPEN_TASK = async (): Promise<void> => {
  byTestId('create-task').click()
  await waitUntil(shown('new-task-modal'), '建单弹层没打开')
}
function typeText(id: string, next: string): void {
  const node = byTestId(id) as HTMLTextAreaElement
  node.value = next
  node.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('F-726 建单弹层 DOM 平价（从 mountBoard 真入口）', () => {
  it('初始档：八段字段、标签与下拉项逐字，无提示无错误、翻页整块缺席', async () => {
    await mountBoardWith()
    await OPEN_TASK()
    expect(newTaskReadings()).toEqual({
      layerRole: 'presentation',
      modalRole: 'dialog',
      modalAria: '新建任务',
      head: '新建任务',
      labels: [
        '标题（1..200 字符）',
        '任务说明 prompt（发给 agent 的首条消息）',
        'brief 文件（可选，项目内相对路径或绝对路径）',
        '项目（agent 会在这个项目里建 worktree）',
        '智能体',
        '超时秒数（留空默认 1800）',
        '回合上限（无头留空默认 200，TUI 留空不限制）',
        '预算 USD（仅记录，暂不拦截）'
      ],
      note: null,
      noteRole: null,
      error: null,
      errorRole: null,
      fields: [
        {
          id: 'new-task-title',
          tag: 'INPUT',
          aria: '任务标题',
          placeholder: '一句话说清要修什么',
          type: null,
          value: '',
          options: null
        },
        {
          id: 'new-task-prompt',
          tag: 'TEXTAREA',
          aria: '任务说明 prompt',
          placeholder: '目标、约束、验收标准…',
          type: null,
          value: '',
          options: null
        },
        {
          id: 'new-task-brief',
          tag: 'INPUT',
          aria: 'brief 文件路径',
          placeholder: 'docs/briefs/issue-42.md',
          type: null,
          value: '',
          options: null
        },
        {
          id: 'new-task-project',
          tag: 'SELECT',
          aria: '项目',
          placeholder: null,
          type: null,
          value: 'p-orca',
          options: ['p-orca:orca']
        },
        {
          id: 'new-task-agent',
          tag: 'SELECT',
          aria: '智能体',
          placeholder: null,
          type: null,
          value: 'qoder',
          options: [
            'qoder:QoderCli',
            'qoder-cli:QoderCli 无头',
            'claude-code:Claude Code',
            'qoder-cn:QoderCli CN'
          ]
        },
        {
          id: 'new-task-timeoutSec',
          tag: 'INPUT',
          aria: null,
          placeholder: '1800',
          type: 'number',
          value: '',
          options: null
        },
        {
          id: 'new-task-maxTurns',
          tag: 'INPUT',
          aria: null,
          placeholder: '200',
          type: 'number',
          value: '',
          options: null
        },
        {
          id: 'new-task-budgetUsd',
          tag: 'INPUT',
          aria: null,
          placeholder: '2.5',
          type: 'number',
          value: '',
          options: null
        }
      ],
      split: null,
      foot: [
        { id: 'new-task-cancel', text: '取消' },
        { id: 'new-task-submit', text: '创建' }
      ]
    })
  })

  it('校验失败档：空标题落「标题不能为空」，补上标题再落 prompt 那条，弹层都不关', async () => {
    await mountBoardWith()
    await OPEN_TASK()
    byTestId('new-task-submit').click()
    await waitUntil(shown('new-task-error'), '第一条校验没落屏')
    expect(text('new-task-error')).toBe('标题不能为空')
    expect(text('new-task-modal')).not.toBe(null)
    expect(shown('new-task-note')()).toBe(false)
    typeText('new-task-title', '补一条回归用例')
    expect(value('new-task-title')).toBe('补一条回归用例')
    byTestId('new-task-submit').click()
    await waitUntil(
      () => text('new-task-error') === '任务说明（prompt）不能为空',
      '第二条校验没落屏'
    )
    // 校验拦在面板侧：一次 fleet.createTask 都没发出去。
    expect(created).toHaveLength(0)
    expect(newTaskReadings().errorRole).toBe('alert')
    expect((newTaskReadings().fields as unknown[]).length).toBe(8)
  })

  it('拆分计划档：智能理解拆 2 张 → 翻页 + 关系行 + 「创建 2 张」，翻到第 2 张换的是表单读数', async () => {
    await mountBoardWith({
      drafts: () => ({
        drafts: [
          draft('甲：补回归用例'),
          draft('乙：接上派发链', { parentIndex: 0, dependsOn: [0] })
        ]
      })
    })
    await OPEN_DISPATCH()
    typeText('smart-dispatch-input', '两件事一起做')
    byTestId('smart-dispatch-submit').click()
    await waitUntil(() => text('split-count') === '第 1/2 张', '拆单确认面没打开')
    const first = newTaskReadings() as {
      modalAria: string
      head: string
      note: string
      split: Record<string, unknown>
      foot: Array<{ text: string }>
    }
    expect(first.modalAria).toBe('智能拆单')
    expect(first.head).toBe('智能拆单')
    expect(first.note).toBe(
      '智能理解把这句话拆成 2 张（已按先后排好）。逐张核完再点创建，仍逐张走校验与审批门控。'
    )
    expect(first.split).toEqual({
      count: '第 1/2 张',
      prevDisabled: true,
      nextDisabled: false,
      rel: '',
      skip: '跳过这张',
      skipPressed: 'false',
      dots: [
        { label: '第 1 张：甲：补回归用例', cls: 'split-dot cur' },
        { label: '第 2 张：乙：接上派发链', cls: 'split-dot' }
      ]
    })
    expect(first.foot[1].text).toBe('创建 2 张')
    byTestId('split-next').click()
    await waitUntil(() => text('split-count') === '第 2/2 张', '翻页没落定')
    const second = newTaskReadings() as {
      split: {
        prevDisabled: boolean
        nextDisabled: boolean
        rel: string
        dots: Array<{ label: string }>
      }
      fields: Array<{ id: string; value: string }>
    }
    expect(second.split.rel).toBe('父任务 #1 · 依赖 #1')
    expect(second.split.prevDisabled).toBe(false)
    expect(second.split.nextDisabled).toBe(true)
    expect(second.fields[0].value).toBe('乙：接上派发链')
    // 计划项之间互不串写：翻页只换 modalForm 指向，两张的标题仍各自挂在圆点上。
    expect(second.split.dots.map((dot) => dot.label)).toEqual([
      '第 1 张：甲：补回归用例',
      '第 2 张：乙：接上派发链'
    ])
    byTestId('split-skip').click()
    await waitUntil(() => text('split-skip') === '已跳过', '跳过态没落屏')
    expect((newTaskReadings() as { foot: Array<{ text: string }> }).foot[1].text).toBe('创建 1 张')
  })
})

describe('F-726 智能派发弹层 DOM 平价 + 接缝回归', () => {
  it('空文本档：整面逐字，点「生成草案」只落一句提示，不发 fleet.draftTask', async () => {
    await mountBoardWith()
    await OPEN_DISPATCH()
    expect(dispatchReadings()).toEqual({
      layerRole: 'presentation',
      modalRole: 'dialog',
      modalAria: '智能派发',
      busy: null,
      head: '智能派发',
      label: '一句话说清要做什么',
      placeholder: '例：导航栏一收窄就闪，帮我修掉，别动布局 token',
      inputAria: '要派发的话',
      typed: '',
      hint: '产物只是草案：一句话能拆成多张（父子与先后由智能体判断）。确认后仍逐张走「新建任务」的校验与审批门控，不会直接派发。',
      note: null,
      noteRole: null,
      cancel: '取消',
      submit: '生成草案'
    })
    let requested = 0
    fake.plugin.__setHandler(REQUESTS.draftTask, () => {
      requested += 1
      return { drafts: [] }
    })
    byTestId('smart-dispatch-submit').click()
    await waitUntil(() => text('smart-dispatch-note') !== null, '空文本提示没落屏')
    expect(text('smart-dispatch-note')).toBe('先说一句要做什么')
    expect(queryByTestId('smart-dispatch-note')?.getAttribute('role')).toBe('alert')
    expect(requested).toBe(0)
  })

  it('可提交档：写回的草稿进了请求，回执落回建单弹层的 title/prompt', async () => {
    await mountBoardWith()
    await OPEN_DISPATCH()
    typeText('smart-dispatch-input', '  把 #20832 修一下  ')
    byTestId('smart-dispatch-submit').click()
    await waitUntil(shown('new-task-modal'), '预填的建单弹层没打开')
    expect(queryByTestId('smart-dispatch-modal')).toBe(null)
    const readings = newTaskReadings() as {
      note: string
      fields: Array<{ id: string; value: string }>
    }
    expect(readings.note).toBe('已按你的话预填（智能理解），确认无误再点「创建」。')
    expect(readings.fields[0].value).toBe('把 #20832 修一下')
    expect(readings.fields[1].value).toBe('正文：把 #20832 修一下')
    expect(readings.fields[5].value).toBe('1800')
  })

  it('思考中档：aria-busy 与「理解中…」同时出现，已打的那句话不许被重绘吞掉', async () => {
    await mountBoardWith({ drafts: () => new Promise(() => {}) })
    await OPEN_DISPATCH()
    typeText('smart-dispatch-input', '慢慢想')
    byTestId('smart-dispatch-submit').click()
    await waitUntil(() => text('smart-dispatch-submit') === '理解中…', '思考态没落屏')
    const readings = dispatchReadings() as {
      busy: string | null
      typed: string
      note: string | null
    }
    expect(readings.busy).toBe('true')
    expect(readings.typed).toBe('慢慢想')
    expect(readings.note).toBe(null)
    // 在途时再点不重发：理解请求只发一次。
    let calls = 0
    fake.plugin.__setHandler(REQUESTS.draftTask, () => {
      calls += 1
      return new Promise(() => {})
    })
    byTestId('smart-dispatch-submit').click()
    await new Promise((done) => setTimeout(done, 20))
    expect(calls).toBe(0)
  })

  it('接缝回归：闭包重绘保住已打的话，关弹层重开还在，重挂一块板才归零', async () => {
    await mountBoardWith()
    await OPEN_DISPATCH()
    typeText('smart-dispatch-input', '导航栏一收窄就闪')
    expect(value('smart-dispatch-input')).toBe('导航栏一收窄就闪')
    // 点洞察开关 → mountBoard 闭包整体重绘 → 输入框是新节点，值只能来自快照那一份。
    byTestId('insights-toggle').click()
    await waitUntil(
      () => value('smart-dispatch-input') === '导航栏一收窄就闪',
      '重绘把派发草稿弄丢了（接缝断了）'
    )
    byTestId('smart-dispatch-cancel').click()
    await waitUntil(() => queryByTestId('smart-dispatch-modal') === null, '弹层没关掉')
    // 关闭只让在途结果作废，不动已打的话（F-712：重来不必再敲一遍）。
    await OPEN_DISPATCH()
    expect(value('smart-dispatch-input')).toBe('导航栏一收窄就闪')
    // 权威副本挂的是 mount 闭包：重挂一块板就归零，模块里没有第二份拷贝。
    disposeBoard?.()
    await mountBoardWith()
    await OPEN_DISPATCH()
    expect(value('smart-dispatch-input')).toBe('')
  })
})

describe('F-726 §2.3.1 两个弹层逐字搬运证明', () => {
  /**
   * 搬前基线 = 立项 tip 11f334fa 的 board.tsx。区间从 `=>` 之后的第一个 `{` 起算，签名那段
   * （改成 snapshot/deps 解构）不进哈希——上一轮评审把它算进区间过一次假漂移。
   * LOGIC 掐掉全部空白（搬家只许改排版），COPY 保留字符串与模板字面量的每个空格。
   */
  const TASK_MODAL = {
    chars: 6392,
    logic: '9ed8270a4ae2ec6db4e5e015c4bd535b766add8ddb047d24c93455ce4ea73ef7',
    copy: '35644e5cfc2e4b3ae940bf254bfefc5b9d669b3818ede9949581b6f7cf50e3b0'
  }
  const DISPATCH_MODAL = {
    chars: 1815,
    logic: '40283270752a58a43a746dfc1aaf4451f26c92dba6a2d97efbe894f6ed057357',
    copy: '0938672adf41884a229e8dc266d1bd592fe19f9a747ce6f1b7e723d677cd8d82'
  }
  const SEAM = 'setDispatchText(input.value)'
  const ORIGINAL = 'dispatchText = input.value'

  it('buildNewTaskModal 逐字相等：没有接缝，正文一个字节都不许多也不许少', () => {
    const body = functionBody(moduleSource('board-task-modals.ts'), 'const buildNewTaskModal =')
    expect(body.includes('dispatchText')).toBe(false)
    const logic = stripSpace(body)
    expect(logic).toHaveLength(TASK_MODAL.chars)
    expect(sha256(logic)).toBe(TASK_MODAL.logic)
    expect(sha256(stringLiterals(body))).toBe(TASK_MODAL.copy)
  })

  it('buildDispatchModal 除那一条写回接缝外逐字相等，且接缝恰好出现一次', () => {
    const raw = functionBody(moduleSource('board-task-modals.ts'), 'const buildDispatchModal =')
    expect(occurrences(raw, SEAM)).toBe(1)
    // 新模块从不自己持有草稿：除了走 deps 的那一次写回，正文里不许出现任何 dispatchText 赋值。
    expect(occurrences(raw, 'dispatchText =')).toBe(0)
    const body = raw.replace(SEAM, ORIGINAL)
    const logic = stripSpace(body)
    expect(logic).toHaveLength(DISPATCH_MODAL.chars)
    expect(sha256(logic)).toBe(DISPATCH_MODAL.logic)
    expect(sha256(stringLiterals(body))).toBe(DISPATCH_MODAL.copy)
  })

  it('board.tsx 只剩调用点，写侧与状态都留在闭包里（F-718 口径）', () => {
    const source = moduleSource('board.tsx')
    expect(source.includes('const buildNewTaskModal =')).toBe(false)
    expect(source.includes('const buildDispatchModal =')).toBe(false)
    expect(source).toMatch(
      /import \{[^}]*buildDispatchModal[^}]*buildNewTaskModal[^}]*\} from '\.\/board-task-modals'/
    )
    expect(source.match(/buildNewTaskModal\(/g) ?? []).toHaveLength(1)
    expect(source.match(/buildDispatchModal\(/g) ?? []).toHaveLength(1)
    // 留在原处的：两个弹层的全部状态、入参组装、校验与门控提示。
    for (const kept of [
      'let modalForm: TaskForm = {',
      'let dispatchText =',
      'let dispatchThinking =',
      'let dispatchNote: string | null = null',
      'const taskFormError =',
      'const createTaskParams =',
      'const submitNewTask =',
      'const submitSplitPlan =',
      'const submitDispatch =',
      'const dispatchDegradeNote ='
    ]) {
      expect(source, kept).toContain(kept)
    }
    expect(source).toContain('pending_approval')
  })

  it('新模块只产 DOM：不发消息、不读凭据、不给草案加 model 键；TaskForm 只有一份', () => {
    const modals = moduleSource('board-task-modals.ts')
    expect(modals.includes('plugin.request')).toBe(false)
    expect(modals.includes('fleet-protocol')).toBe(false)
    expect(modals.includes('secrets')).toBe(false)
    expect(modals.includes('model:')).toBe(false)
    expect(modals.includes('idempot')).toBe(false)
    // 类型跟着搬（第 2 轮 WhyViewState 的同款处理）：board.tsx 反向 import，不留第二份副本。
    expect(modals).toMatch(/^export type TaskForm = \{$/m)
    const source = moduleSource('board.tsx')
    expect(source.includes('type TaskForm = {')).toBe(false)
    expect(source).toMatch(/import \{[^}]*type TaskForm[^}]*\} from '\.\/board-task-modals'/)
  })
})

function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

/** 箭头函数体：形参表配平后第一个 `=>` 之后的第一个 `{`，到与之配对的 `}` 之前。 */
function functionBody(source: string, anchor: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const open = source.indexOf('(', at + anchor.length)
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) break
    }
  }
  const brace = source.indexOf('{', source.indexOf('=>', i))
  let nested = 0
  let j = brace
  for (; j < source.length; j += 1) {
    const ch = source[j]
    if (ch === '{') nested += 1
    else if (ch === '}') {
      nested -= 1
      if (nested === 0) break
    }
  }
  if (j >= source.length) throw new Error(`${anchor} 没配对到收尾的 }`)
  return source.slice(brace + 1, j)
}

/** 掐掉全部空白：搬家只许改排版，于是排版不进哈希。 */
function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

/** 正文里的字符串与模板字面量，原样逐行拼接——文案的空白与内容一起进哈希。 */
function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}
