// @vitest-environment happy-dom
/**
 * G10 的「跨 await 状态」回归：token 提交守卫（§10.2）、拆单提交循环（§10.5）、注入草稿误清（§10.6）。
 *
 * 三处的共同形状都是「请求在途时闭包状态又被改了」——旧代码在 await 之后回头读**当下**的闭包值，
 * 于是把别处的并发写当成自己这一步的输入。这里一律从 mountBoard 真入口驱动（fake frame 桥 +
 * 手工放行 Promise），断言的是发出去的请求与屏幕上剩下的字，不是内部变量。
 *
 * 与 board.test.tsx 分开成文件：那一格已在体积闸里贴着 4350 的上限（实测 4341），塞不下这三组。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null = null

function task(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'T-1',
    title: 'terminal.read 增量游标',
    status: 'running',
    lane: 'running',
    projectId: 'p-orca',
    agentKind: 'qoder',
    base: 'main',
    branch: 'agent/T-1',
    worktreeName: 'agent-T-1',
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:12:00.000Z',
    elapsedMs: 732000,
    timeoutSec: 1800,
    usage: { turns: 24, tokens: 183000 },
    needsYou: null,
    review: null,
    lastEvent: '跑完 vitest orchestration — 42 passed',
    unseen: false,
    ...overrides
  }
}

const DEFAULT_TASKS = [
  task({ id: 'T-33', status: 'paused', lane: 'needs_you', branch: 'agent/T-33' }),
  task({ id: 'T-34', status: 'paused', lane: 'needs_you', branch: 'agent/T-34' })
]

type Handlers = Partial<Record<string, (input: unknown) => unknown>>

/** 挂一块板：默认给一份两任务快照，其余请求面按 handlers 覆盖。 */
async function setup(
  handlers: Handlers = {},
  tasks: Record<string, unknown>[] = DEFAULT_TASKS
): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => {
      const custom = handlers[name]
      if (custom !== undefined) return custom(input)
      if (name === REQUESTS.snapshot) return { revision: 7, tasks, projects: PROJECTS }
      if (name === REQUESTS.githubTokenStatus) return TOKEN_PRESENT
      return { ok: true }
    })
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(() => queryByTestId('create-task') !== null, '工具栏没画出来')
}

const PROJECTS = [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
const TOKEN_PRESENT = {
  ok: true,
  key: 'github_token',
  configured: true,
  state: 'present',
  length: 40,
  protection: 'os-keyring',
  setAt: '2026-12-09T06:30:00.000Z',
  setAtSource: 'orca.storage'
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
})

const queryByTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const byTestId = (id: string): HTMLElement => {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}
const click = (node: HTMLElement): void => {
  node.click()
}
/** 等价 fireEvent.change：置值后派发 input 事件（面板侧只认 input）。 */
function typeText(id: string, value: string): void {
  const node = byTestId(id) as HTMLInputElement
  node.value = value
  node.dispatchEvent(new Event('input', { bubbles: true }))
}
const inputValue = (id: string): string =>
  (queryByTestId(id) as HTMLInputElement | null)?.value ?? ''
const pressEnter = (id: string): void => {
  byTestId(id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}
async function tick(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}
async function waitUntil(
  condition: () => boolean,
  message = 'condition not met in time'
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let ok = false
    try {
      ok = condition()
    } catch {
      ok = false
    }
    if (ok) return
    await tick(5)
  }
  throw new Error(message)
}
async function firstCard(id: string): Promise<HTMLElement> {
  await waitUntil(() => queryByTestId(`card-${id}`) !== null, `卡片 ${id} 没画出来`)
  return byTestId(`card-${id}`)
}

/** 开 token 弹层（状态请求会在回来后整体重绘一次，等它落定再动输入框）。 */
async function openTokenDialog(): Promise<void> {
  click(byTestId('token-chip'))
  await waitUntil(() => queryByTestId('token-modal') !== null, 'token 弹层没打开')
  await tick()
}

describe('G10 §10.2 token 写侧共享守卫（Enter 与按钮同闸）', () => {
  it('清除在途时按 Enter：不发起注入写，草稿留在输入框里', async () => {
    const setCalls: unknown[] = []
    let releaseClear: ((value: unknown) => void) | null = null
    await setup({
      [REQUESTS.setGithubToken]: (input) => {
        setCalls.push(input)
        return { ok: true, key: 'github_token', protection: 'os-keyring', verified: true }
      },
      [REQUESTS.clearGithubToken]: () =>
        new Promise((resolve) => {
          releaseClear = resolve
        })
    })
    await openTokenDialog()
    click(byTestId('token-clear'))
    await waitUntil(() => byTestId('token-clear').textContent === '清除中…', '清除态没落屏')

    typeText('token-input', 'ghp_还在途时敲进来的值')
    pressEnter('token-input')
    await tick()
    // 按钮 disabled 挡不住键盘这条路：闸必须在提交函数里，否则清除与写入并发打到宿主。
    expect(setCalls).toHaveLength(0)
    expect(inputValue('token-input')).toBe('ghp_还在途时敲进来的值')

    releaseClear?.({
      ok: true,
      key: 'github_token',
      cleared: true,
      presentBefore: true,
      confirmedAbsent: true,
      hadSetAt: true,
      setAtCleared: true,
      protection: 'os-keyring'
    })
    await waitUntil(() => byTestId('token-clear').textContent === '清除本机 token', '清除没收口')
    // 只拦在途，不永久锁死：清完之后 Enter 照旧能提交。
    pressEnter('token-input')
    await tick()
    expect(setCalls).toHaveLength(1)
    expect(inputValue('token-input')).toBe('')
  })

  it('注入在途时连按 Enter 只发一次写（提交函数自身即闸）', async () => {
    const setCalls: unknown[] = []
    let releaseSet: ((value: unknown) => void) | null = null
    await setup({
      [REQUESTS.setGithubToken]: (input) => {
        setCalls.push(input)
        return new Promise((resolve) => {
          releaseSet = resolve
        })
      }
    })
    await openTokenDialog()
    typeText('token-input', 'ghp_第一次的值')
    pressEnter('token-input')
    await waitUntil(() => setCalls.length === 1, '第一次注入没发出去')
    typeText('token-input', 'ghp_第二次敲的')
    pressEnter('token-input')
    pressEnter('token-input')
    await tick()
    expect(setCalls).toHaveLength(1)
    // 在途时 Enter 既不重发也不吞草稿（吞了就得重新粘贴一整条 token）。
    expect(inputValue('token-input')).toBe('ghp_第二次敲的')
    releaseSet?.({ ok: true, key: 'github_token', protection: 'os-keyring', verified: true })
    await tick()
  })
})

describe('G10 §10.5 拆单提交循环只读本次确认的那份计划', () => {
  const draft = (title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    title,
    prompt: `正文：${title}`,
    projectId: 'p-orca',
    agentKind: 'qoder',
    briefPath: '',
    timeoutSec: '',
    maxTurns: '',
    budgetUsd: '',
    ...extra
  })

  /** 一句话 → 拆单确认面（两张）。 */
  async function openSplitFace(titles: [string, string]): Promise<void> {
    click(byTestId('smart-dispatch'))
    await waitUntil(() => queryByTestId('smart-dispatch-modal') !== null, '派发弹层没打开')
    typeText('smart-dispatch-input', `把 ${titles[0]} 和 ${titles[1]} 一起做了`)
    click(byTestId('smart-dispatch-submit'))
    await waitUntil(() => byTestId('split-count').textContent === '第 1/2 张', '拆单面没打开')
  }

  it('A 计划第一张在途时换成 B 计划：A0 完成后只补发 A1，一张 B 都不发', async () => {
    const created: Record<string, unknown>[] = []
    let releaseFirstCreate: ((value: unknown) => void) | null = null
    let plans: Record<string, unknown>[] = [
      draft('甲1'),
      draft('甲2', { parentIndex: 0, dependsOn: [0] })
    ]
    await setup({
      [REQUESTS.draftTask]: () => ({ drafts: plans }),
      [REQUESTS.createTask]: (input) => {
        created.push(input as Record<string, unknown>)
        if (created.length === 1) {
          return new Promise((resolve) => {
            releaseFirstCreate = resolve
          })
        }
        return { ok: true, taskId: `T-new-${created.length}` }
      }
    })
    await openSplitFace(['甲1', '甲2'])
    click(byTestId('new-task-submit'))
    await waitUntil(() => created.length === 1, 'A0 没发出去')

    // 在途期间把计划整份换掉：先关 A，再从派发面拿 B。
    click(byTestId('new-task-cancel'))
    await waitUntil(() => queryByTestId('new-task-modal') === null, 'A 的确认面没关')
    plans = [draft('乙1'), draft('乙2', { parentIndex: 0 })]
    await openSplitFace(['乙1', '乙2'])

    releaseFirstCreate?.({ ok: true, taskId: 'T-A0' })
    await tick(40)
    expect(created.map((item) => item.title)).toEqual(['甲1', '甲2'])
    // 循环读的是快照，不是换掉之后的 splitPlan：B 的标题一张都不许出现在请求里。
    expect(JSON.stringify(created)).not.toContain('乙')
    // A 收口不许动 B：换上去的确认面还在，且没有 A 的错误残留。
    expect(byTestId('split-count').textContent).toBe('第 1/2 张')
    expect(queryByTestId('new-task-error')).toBe(null)

    // B 自己提交仍然正常（父子按 B 的下标换成 A0 之后 B 自己建出的真 id）。
    click(byTestId('new-task-submit'))
    await waitUntil(() => created.length === 4, 'B 计划没提交完')
    expect(created.slice(2).map((item) => item.title)).toEqual(['乙1', '乙2'])
    expect(created[3]?.parentTaskId).toBe(created[2]?.taskId ?? 'T-new-3')
  })
})

describe('G10 §10.6 注入/答复完成后只在草稿未变时清空', () => {
  /** 拦住 fleet.action：记录调用，把放行权交给用例。 */
  function holdActions(): { calls: unknown[]; release: () => void } {
    const calls: unknown[] = []
    let resolve: ((value: unknown) => void) | null = null
    const handler = (input: unknown): unknown => {
      calls.push(input)
      return new Promise((done) => {
        resolve = done
      })
    }
    return { calls, handler, release: () => resolve?.({ ok: true }) }
  }

  it('请求途中在同一个任务里改口：新输入的文本保住', async () => {
    const held = holdActions()
    await setup({ [REQUESTS.action]: held.handler })
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    typeText('inject-input', '先给一句话')
    click(byTestId('action-answer'))
    await waitUntil(() => held.calls.length === 1, '答复没发出去')
    typeText('inject-input', '改口后的新内容')
    held.release()
    await tick()
    expect(inputValue('inject-input')).toBe('改口后的新内容')
  })

  it('请求途中切到别的任务输入：新任务的草稿保住', async () => {
    const held = holdActions()
    await setup({ [REQUESTS.action]: held.handler })
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    typeText('inject-input', '给 T-33 的答复')
    click(byTestId('action-answer'))
    await waitUntil(() => held.calls.length === 1, 'T-33 的答复没发出去')

    click(byTestId('drawer-close'))
    click(await firstCard('T-34'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    typeText('inject-input', '给 T-34 的新答复')
    held.release()
    await tick()
    expect(inputValue('inject-input')).toBe('给 T-34 的新答复')
  })

  it('没改口就照旧清空：提交掉的那句话不残留在输入框', async () => {
    const held = holdActions()
    await setup({ [REQUESTS.action]: held.handler })
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    typeText('inject-input', '就这一句，发完即清')
    click(byTestId('action-answer'))
    await waitUntil(() => held.calls.length === 1)
    held.release()
    await tick()
    expect(inputValue('inject-input')).toBe('')
  })
})
