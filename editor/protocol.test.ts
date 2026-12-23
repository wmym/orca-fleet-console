/**
 * PRD v0.1.1 §1.1：`editor/protocol.d.ts` 是 editor↔worker 契约的类型面，但它是**声明文件**——
 * 运行时没人 import，所以「协议写全了没」这件事以前只靠人眼。`fleet.reportMetric` 的 name 联合
 * 类型落后于 worker 白名单（少 `snapshot-rpc-ms` / `data-to-frame-ms`）时，板面照常上报、worker
 * 照常收，只有类型面在撒谎，而且没有任何东西会红。
 *
 * 这里用源码文本对拍钉住三处同名清单（worker 白名单 / board.tsx 类型 / 协议声明）：
 * 三侧互不 import，一致性只能这样钉——与本仓 `board-host-env.test.ts`、`observer.test.mjs`
 * 那几处「逐字一致」对拍同一套路。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const pluginDir = resolve(import.meta.dirname, '..')
const source = (rel: string) =>
  readFileSync(resolve(pluginDir, rel), 'utf8').replace(/\r\n/g, '\n')

/** 从锚点**之后**到 `end` 之间抠出所有单引号字面量（按出现顺序去重）。 */
function quotedNames(rel: string, start: RegExp, end: RegExp): string[] {
  const text = source(rel)
  const match = start.exec(text)
  expect(match, `${rel} 里找不到锚点 ${start}`).not.toBeNull()
  const rest = text.slice(match.index + match[0].length)
  const stop = rest.search(end)
  const region = stop < 0 ? rest : rest.slice(0, stop)
  return [...new Set([...region.matchAll(/'([^']+)'/g)].map((m) => m[1]))]
}

/** worker 侧白名单是事实来源（拒绝文案列的就是它），协议与板面都必须等于它。 */
const workerNames = quotedNames(
  'worker/main.mjs',
  /const BOARD_METRIC_NAMES = new Set\(\[/,
  /\n\]\)/
)
const boardNames = quotedNames('editor/board.tsx', /type BoardMetricName =/, /\n\n/)
const protocolNames = quotedNames(
  'editor/protocol.d.ts',
  /'fleet\.reportMetric': \{/,
  /\n *\}/
)

describe('fleet.reportMetric 指标名三侧对拍（PRD v0.1.1 §1.1）', () => {
  it('worker 白名单四个口径都在（少一条 = 那条读数静默落不了库）', () => {
    expect([...workerNames].sort()).toEqual([
      'data-to-frame-ms',
      'first-data-frame-ms',
      'first-frame-ms',
      'snapshot-rpc-ms'
    ])
  })

  it('board.tsx 的 BoardMetricName 与 worker 白名单同集合', () => {
    expect([...boardNames].sort()).toEqual([...workerNames].sort())
  })

  it('protocol.d.ts 的 name 联合类型与 worker 白名单同集合（曾经缺 D75 那两条归因读数）', () => {
    expect([...protocolNames].sort()).toEqual([...workerNames].sort())
  })

  it('protocol.d.ts 的注释不再宣称「只有两个口径」，且逐条点名四个指标', () => {
    const text = source('editor/protocol.d.ts')
    const at = text.indexOf("'fleet.reportMetric'")
    expect(at).toBeGreaterThanOrEqual(0)
    const doc = text.slice(text.lastIndexOf('/**', at), at)
    expect(doc).not.toMatch(/只允许两个|仅两种|两种口径/)
    for (const name of workerNames) {
      expect(doc, `注释没说明 ${name}`).toContain(name)
    }
  })
})
