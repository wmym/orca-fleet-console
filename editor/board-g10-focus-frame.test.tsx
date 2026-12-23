// @vitest-environment happy-dom
/**
 * G10 的「焦点与帧状态」回归：覆盖层焦点迁移/归还（§10.1）、回收区随快照终态出现（§10.3）、
 * 刷新失败的即刻上屏与同内容成功帧的清除（§10.4）。
 *
 * 与 board-g10-concurrency.test.tsx 同一口径：一律从 mountBoard 真入口驱动，断言的是屏上剩下的
 * 焦点与文字，不是内部变量。夹具重复一份是这个仓库每个 editor 测试文件的既有写法（各文件自带
 * setup / queryByTestId / waitUntil）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { EVENTS, REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import { createOverlayFocusGuard } from './board-overlay-focus'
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

const PROJECTS = [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
const RUNNING = task({ id: 'T-33', status: 'running', lane: 'running' })
const DONE = task({ id: 'T-33', status: 'done', lane: 'done', updatedAt: '2026-12-07T10:30:00.000Z' })
const PAUSED_OTHER = task({ id: 'T-34', status: 'paused', lane: 'needs_you', branch: 'agent/T-34' })

type Handlers = Partial<Record<string, (input: unknown) => unknown>>

async function setup(
  handlers: Handlers = {},
  tasks: Record<string, unknown>[] = [RUNNING, PAUSED_OTHER]
): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => {
      const custom = handlers[name]
      if (custom !== undefined) return custom(input)
      if (name === REQUESTS.snapshot) return { revision: 7, tasks, projects: PROJECTS }
      return { ok: true }
    })
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(() => queryByTestId('create-task') !== null, '工具栏没画出来')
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
const activeTestId = (): string | null =>
  document.activeElement instanceof HTMLElement ? document.activeElement.getAttribute('data-testid') : null
function typeText(id: string, value: string): void {
  const node = byTestId(id) as HTMLInputElement
  node.value = value
  node.dispatchEvent(new Event('input', { bubbles: true }))
}
async function tick(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}
async function waitUntil(
  condition: () => boolean,
  message = 'condition not met in time'
): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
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
/** 键盘 Escape：板面挂在 document 上，所以从 document 派发（与真机同一入口）。 */
function pressEscape(): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
}
/** 焦点模拟：happy-dom 的 click 不会自动聚焦，键盘用户的路径要先 focus 再点。 */
function press(node: HTMLElement): void {
  node.focus()
  node.click()
}

describe('G10 §10.1 覆盖层焦点：开层迁入、关层归还', () => {
  it('新建任务弹层：焦点落到标题输入，取消后还给开它的那颗工具栏钮', async () => {
    await setup()
    press(byTestId('create-task'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null, '新建弹层没打开')
    expect(activeTestId()).toBe('new-task-title')
    click(byTestId('new-task-cancel'))
    await waitUntil(() => queryByTestId('new-task-modal') === null, '新建弹层没关掉')
    expect(activeTestId()).toBe('create-task')
  })

  it('派发弹层与 token 弹层同样迁入自己的主输入，Escape 关闭后各自归还', async () => {
    await setup()
    press(byTestId('smart-dispatch'))
    await waitUntil(() => queryByTestId('smart-dispatch-modal') !== null, '派发弹层没打开')
    expect(activeTestId()).toBe('smart-dispatch-input')
    pressEscape()
    await waitUntil(() => queryByTestId('smart-dispatch-modal') === null)
    expect(activeTestId()).toBe('smart-dispatch')

    press(byTestId('token-chip'))
    await waitUntil(() => queryByTestId('token-modal') !== null, 'token 弹层没打开')
    // 状态请求回来会整体重绘一次，焦点必须跟着新 node 走（不是停在旧对象上）。
    await tick()
    expect(activeTestId()).toBe('token-input')
    pressEscape()
    await waitUntil(() => queryByTestId('token-modal') === null)
    expect(activeTestId()).toBe('token-chip')
  })

  it('连续开关不丢焦点：三轮开→Escape 关，每轮都还回工具栏', async () => {
    await setup()
    for (let round = 0; round < 3; round += 1) {
      press(byTestId('create-task'))
      await waitUntil(() => queryByTestId('new-task-modal') !== null, `第 ${round + 1} 轮没打开`)
      expect(activeTestId()).toBe('new-task-title')
      pressEscape()
      await waitUntil(() => queryByTestId('new-task-modal') === null, `第 ${round + 1} 轮没关掉`)
      expect(activeTestId()).toBe('create-task')
    }
  })

  it('抽屉：卡片点开即把焦点送进抽屉，关闭后还给那张卡', async () => {
    await setup()
    const card = await firstCard('T-34')
    card.focus()
    click(card)
    await waitUntil(() => queryByTestId('drawer') !== null, '抽屉没打开')
    expect(activeTestId()).toBe('inject-input')
    click(byTestId('drawer-close'))
    await waitUntil(() => queryByTestId('drawer') === null)
    expect(activeTestId()).toBe('card-T-34')
  })

  it('Tab 圈在模态层里绕，抽屉这种非模态侧栏不圈', async () => {
    await setup()
    press(byTestId('create-task'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    // happy-dom 不实现 Tab 的默认走位，所以「没被圈住」就等于焦点原地不动。
    const submit = byTestId('new-task-submit')
    submit.focus()
    submit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    expect(activeTestId()).toBe('new-task-title')
    const title = byTestId('new-task-title')
    title.focus()
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    expect(activeTestId()).toBe('new-task-submit')

    click(byTestId('new-task-cancel'))
    await waitUntil(() => queryByTestId('new-task-modal') === null)
    const card = await firstCard('T-34')
    click(card)
    await waitUntil(() => queryByTestId('drawer') !== null)
    const close = byTestId('drawer-close')
    close.focus()
    close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    expect(activeTestId()).toBe('drawer-close')
  })

  it('弹层开着时快照推来重绘：焦点与光标都留在正在填的字段里', async () => {
    await setup()
    press(byTestId('create-task'))
    await waitUntil(() => queryByTestId('new-task-modal') !== null)
    const title = byTestId('new-task-title') as HTMLInputElement
    title.focus()
    title.value = '一句话'
    title.setSelectionRange(2, 2)
    title.dispatchEvent(new Event('input', { bubbles: true }))
    fake.plugin.__emit(EVENTS.state, {
      revision: 8,
      tasks: [task({ id: 'T-99', status: 'paused', lane: 'needs_you' }), PAUSED_OTHER],
      projects: PROJECTS
    })
    await tick()
    expect(activeTestId()).toBe('new-task-title')
    expect((document.activeElement as HTMLInputElement).selectionStart).toBe(2)
    expect((byTestId('new-task-title') as HTMLInputElement).value).toBe('一句话')
  })
})

describe('G10 §10.1 归还点失效时的行为（模块级负例）', () => {
  /** 手搭一块最小板面：一个带 testid 的背景钮 + 一层可开可关的弹层。 */
  function stage(): { root: HTMLElement; opener: HTMLElement; modal: HTMLElement } {
    const root = document.createElement('div')
    document.body.appendChild(root)
    const opener = document.createElement('button')
    opener.setAttribute('data-testid', 'opener')
    const modal = document.createElement('div')
    modal.setAttribute('data-testid', 'new-task-modal')
    const input = document.createElement('input')
    input.setAttribute('data-testid', 'new-task-title')
    modal.appendChild(input)
    root.appendChild(opener)
    return { root, opener, modal }
  }

  it('归还节点已被摘掉：不动焦点，也不抛错', () => {
    const guard = createOverlayFocusGuard()
    const { root, opener, modal } = stage()
    opener.focus()
    guard.settle(root)
    guard.restore(root, guard.noteActive(root))
    root.appendChild(modal)
    guard.settle(root)
    expect(document.activeElement).toBe(modal.querySelector('[data-testid="new-task-title"]'))
    root.removeChild(modal)
    root.removeChild(opener)
    expect(() => guard.settle(root)).not.toThrow()
    expect(root.contains(document.activeElement)).toBe(false)
  })

  it('覆盖层身份没变：settle 一个字都不改（同层重绘不抢焦点）', () => {
    const guard = createOverlayFocusGuard()
    const { root, opener, modal } = stage()
    root.appendChild(modal)
    guard.settle(root)
    const input = modal.querySelector('[data-testid="new-task-title"]') as HTMLElement
    expect(document.activeElement).toBe(input)
    input.focus()
    opener.focus()
    guard.settle(root)
    // 层还开着 → 焦点归 restore 管，settle 不该把用户刚放的焦点抢走或塞回背景。
    expect(document.activeElement).toBe(opener)
  })
})

describe('G10 §10.3 回收区随快照里的终态出现', () => {
  let cleanupCalls: unknown[] = []

  afterEach(() => {
    cleanupCalls = []
  })

  /** fleet.command 的回收路径：记下入参（问的是哪条任务、问了几次），回一份固定读数。 */
  const cleanupHandler =
    (message: string): ((input: unknown) => unknown) =>
    (input) => {
      cleanupCalls.push(input)
      return { message, path: '/home/op/.fleet/worktrees/T-33' }
    }
  /** 每次 fleet.command 问的是哪条任务（按发起顺序）。 */
  const asked = (): string[] =>
    cleanupCalls.map((input) => String((input as { args?: { taskId?: string } }).args?.taskId ?? ''))

  it('抽屉开着时 running→done：不用关闭重开，回收区自己出现且只问一次', async () => {
    cleanupCalls = []
    await setup({ [REQUESTS.command]: cleanupHandler('盘上还剩 1 个 worktree') })
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('drawer') !== null, '抽屉没打开')
    expect(queryByTestId('cleanup')).toBe(null)
    expect(cleanupCalls).toHaveLength(0)

    const tasks = [DONE, PAUSED_OTHER]
    fake.plugin.__emit(EVENTS.state, { revision: 8, tasks, projects: PROJECTS })
    await waitUntil(() => queryByTestId('cleanup-hint') !== null, '回收区没随快照出现')
    expect(byTestId('cleanup-hint').textContent).toBe('盘上还剩 1 个 worktree')
    expect(asked()).toEqual(['T-33'])

    // 同一帧内容再推一次：一字未变，整帧跳过，一条请求都不发。
    fake.plugin.__emit(EVENTS.state, { revision: 9, tasks, projects: PROJECTS })
    // 内容变了但仍终态：对账看见 cleanupView 已有值，也不重发。
    fake.plugin.__emit(EVENTS.state, {
      revision: 10,
      tasks: [{ ...DONE, elapsedMs: 999000 }, PAUSED_OTHER],
      projects: PROJECTS
    })
    await tick(40)
    expect(cleanupCalls).toHaveLength(1)
  })

  it('离开终态即作废，回到终态重新问过（不拿旧读数糊弄新的一轮）', async () => {
    cleanupCalls = []
    await setup({ [REQUESTS.command]: cleanupHandler('盘上还剩 1 个 worktree') })
    click(await firstCard('T-33'))
    await waitUntil(() => queryByTestId('drawer') !== null)
    fake.plugin.__emit(EVENTS.state, { revision: 8, tasks: [DONE, PAUSED_OTHER], projects: PROJECTS })
    await waitUntil(() => queryByTestId('cleanup-hint') !== null)
    fake.plugin.__emit(EVENTS.state, {
      revision: 9,
      tasks: [{ ...RUNNING, elapsedMs: 1 }, PAUSED_OTHER],
      projects: PROJECTS
    })
    await waitUntil(() => queryByTestId('cleanup') === null, '离开终态后回收区没收')
    fake.plugin.__emit(EVENTS.state, {
      revision: 10,
      tasks: [{ ...DONE, elapsedMs: 2 }, PAUSED_OTHER],
      projects: PROJECTS
    })
    await waitUntil(() => asked().length === 2, '回到终态没重新问过')
    expect(asked()).toEqual(['T-33', 'T-33'])
  })

  it('切换选中不串数据：新任务的回收区念的是新任务自己的读数', async () => {
    cleanupCalls = []
    const byTask = (input: unknown): unknown => {
      cleanupCalls.push(input)
      const args = (input as { args?: { taskId?: string } }).args ?? {}
      return { message: `${args.taskId} 的回收提示`, path: null }
    }
    await setup({ [REQUESTS.command]: byTask }, [
      { ...DONE, id: 'T-33' },
      { ...DONE, id: 'T-34', title: '另一条已完成' }
    ])
    click(await firstCard('T-33'))
    await waitUntil(() => byTestId('cleanup-hint').textContent === 'T-33 的回收提示')
    click(byTestId('drawer-close'))
    click(await firstCard('T-34'))
    await waitUntil(() => byTestId('cleanup-hint').textContent === 'T-34 的回收提示')
    expect(asked()).toEqual(['T-33', 'T-34'])
  })

  it('切换选中不串数据：新任务的回收区念的是新任务自己的读数', async () => {
    cleanupCalls = []
    const byTask = (input: unknown): unknown => {
      const args = (input as { args?: { taskId?: string } }).args ?? {}
      cleanupCalls.push(String(args.taskId ?? ''))
      return { message: `${args.taskId} 的回收提示`, path: null }
    }
    let tasks = [{ ...DONE, id: 'T-33' }, { ...DONE, id: 'T-34', title: '另一条已完成' }]
    await setup({ [REQUESTS.command]: byTask }, tasks)
    click(await firstCard('T-33'))
    await waitUntil(() => byTestId('cleanup-hint').textContent === 'T-33 的回收提示')
    click(byTestId('drawer-close'))
    click(await firstCard('T-34'))
    await waitUntil(() => byTestId('cleanup-hint').textContent === 'T-34 的回收提示')
    expect(cleanupCalls).toEqual(['T-33', 'T-34'])
    tasks = [{ ...DONE, id: 'T-33' }, { ...DONE, id: 'T-34', title: '另一条已完成' }]
  })
})

describe('G10 §10.4 刷新失败的即刻上屏与清除', () => {
  it('失败那一帧立刻画错误条；随后拉回一字未变的快照，错误条消失、板面还在', async () => {
    let failing = false
    const snapshotPayload = { revision: 7, tasks: [RUNNING, PAUSED_OTHER], projects: PROJECTS }
    await setup({
      [REQUESTS.snapshot]: () => {
        if (failing) throw new Error('桥断了')
        return snapshotPayload
      }
    })
    await waitUntil(() => queryByTestId('card-T-33') !== null)
    expect(queryByTestId('frame-error')).toBe(null)

    failing = true
    // 截断帧只当「该重拉」的信号（500ms 防抖后走 refresh），本身不上屏。
    fake.plugin.__emit(EVENTS.state, { ...snapshotPayload, truncated: true })
    await waitUntil(() => queryByTestId('frame-error') !== null, '失败没立刻上屏')
    expect(byTestId('frame-error').textContent).toContain('桥断了')
    expect(queryByTestId('card-T-33')).toBeTruthy()

    failing = false
    fake.plugin.__emit(EVENTS.state, { ...snapshotPayload, truncated: true })
    await waitUntil(() => queryByTestId('frame-error') === null, '同内容成功帧没冲掉错误条')
    expect(queryByTestId('card-T-33')).toBeTruthy()
  })

  it('同样内容的失败连推两次：错误条只有一条，板面不再被无谓重绘', async () => {
    let failures = 0
    let mutations = 0
    await setup({
      [REQUESTS.snapshot]: () => {
        failures += 1
        if (failures > 1) throw new Error('一直失败')
        return { revision: 7, tasks: [RUNNING, PAUSED_OTHER], projects: PROJECTS }
      }
    })
    await waitUntil(() => queryByTestId('card-T-33') !== null)
    const observer = new MutationObserver(() => {
      mutations += 1
    })
    observer.observe(container, { childList: true, subtree: true })
    fake.plugin.__emit(EVENTS.state, { truncated: true })
    await waitUntil(() => queryByTestId('frame-error') !== null)
    expect(byTestId('frame-error').textContent).toContain('一直失败')
    await waitUntil(() => queryByTestId('card-T-34') !== null)
    observer.takeRecords()
    mutations = 0
    fake.plugin.__emit(EVENTS.state, { truncated: true })
    await tick(700)
    observer.takeRecords()
    expect(mutations).toBe(0)
    expect(byTestId('frame-error').textContent).toContain('一直失败')
    observer.disconnect()
  })
})
