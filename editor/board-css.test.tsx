// @vitest-environment happy-dom
/**
 * F-726 §2.2 的钉子：BOARD_CSS 搬到 editor/board-css.ts 之后，「搬箱子」没变成「改样式」。
 *
 * 钉两件事：
 * 1. 板子注入的 `<style>` 文本与 board-css 导出的那份**逐字相等**——board.tsx 没有留下一份副本，
 *    也没有在 import 之后再拼一层；
 * 2. board.tsx 里不再有内联的 BOARD_CSS 模板字符串（否则两份 CSS 各自演化，评审面看不出来）。
 * 样式内容本身由既有的 F-722 配色守卫（board.test.tsx）兜，这里不重抄任何色值常量。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import { BOARD_CSS } from './board-css'
import { makeFakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

let container: HTMLElement | null = null
let disposeBoard: (() => void) | null = null

async function waitUntil(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return
    await new Promise((done) => setTimeout(done, 5))
  }
  throw new Error(message)
}

/** 挂一次板，返回它注入进 DOM 的那张样式表文本。 */
async function mountedStyleSheet(): Promise<string> {
  container = document.createElement('div')
  document.body.appendChild(container)
  const fake = makeFakeFrameOrca()
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, () =>
      name === REQUESTS.snapshot ? { revision: 1, tasks: [], projects: [] } : { ok: true }
    )
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(() => container?.querySelector('style') != null, '板子没注入 <style>')
  return container!.querySelector('style')!.textContent ?? ''
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  container?.remove()
  container = null
})

describe('F-726 BOARD_CSS 抽出后的同一性', () => {
  it('注入的样式表就是 board-css 导出的那一份（board.tsx 没留副本）', async () => {
    expect(await mountedStyleSheet()).toBe(BOARD_CSS)
  })

  it('board.tsx 里不再有内联的 BOARD_CSS 模板字符串，只剩 import 与消费点', () => {
    const source = readFileSync(resolve(import.meta.dirname, 'board.tsx'), 'utf8')
    expect(source.includes('const BOARD_CSS = `')).toBe(false)
    expect(source).toContain("import { BOARD_CSS } from './board-css'")
    expect(source).toContain('styleEl.textContent = BOARD_CSS')
  })
})
