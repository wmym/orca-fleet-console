// worker/host/git-diff.mjs 的「超长单行有界切块」回归（PRD §2.3，从 git-diff.test.mjs 拆出：
// 那一格顶到 size-budget 的测试默认档 600，拆文件是闸给的唯一正路）。
// 旧口径把整行塞进一页，「行数不多但单行超长」（压缩产物、base64 内联图、lock 一行）就能产出
// 远超 pageSize 的页乃至响应，桥与 pre 渲染一起被击穿。现在超长行按字节预算切块，页/响应都有界。
import { describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_GIT_DIFF_LINE_CHUNK_BYTES,
  DEFAULT_GIT_DIFF_PAGE_BYTES,
  chunkLongLine,
  createGitDiff
} from './git-diff.mjs'

const WT = 'D:/wt/agent-T-1'
const task = (over = {}) => ({
  id: 'T-1',
  worktreePath: WT,
  base: 'main',
  branch: 'fleet-agent/agent-T-1',
  ...over
})
/** diff 输出由用例指定；status 一律回空串（干净工作树，与本组断言无关）。 */
const mockExecFile = ({ stdout = '' } = {}) =>
  vi.fn(async (_file, args) => ({ stdout: args.includes('status') ? '' : stdout, stderr: '' }))

describe('超长单行有界切块（PRD §2.3）', () => {
  it('chunkLongLine：按 UTF-8 字节预算切，块不超预算、拼回逐字等于原行', () => {
    const line = 'a中b'.repeat(20)
    const chunks = chunkLongLine(line, 5)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(5)
    expect(chunks.join('')).toBe(line)
    // 没超预算 → 原样一行；空行 → 单元素（分页循环靠它保证「至少一块」，不会凭空吞行）。
    expect(chunkLongLine('abc', 10)).toEqual(['abc'])
    expect(chunkLongLine('', 10)).toEqual([''])
    expect(chunkLongLine('abc', 0)).toEqual(['a', 'b', 'c'])
  })

  it('chunkLongLine：不切断代理对；单码点比预算还大时宁可略超也不产生半个字符', () => {
    const line = '😀'.repeat(9) // 每个码点 4B
    const roomy = chunkLongLine(line, 6)
    expect(roomy.join('')).toBe(line)
    expect(roomy).toHaveLength(9)
    const tight = chunkLongLine(line, 3) // 预算比单个码点还小：切不动，一块就是一个完整码点
    expect(tight.join('')).toBe(line)
    for (const chunk of [...roomy, ...tight]) {
      expect(chunk).toBe('😀')
      expect(chunk.isWellFormed()).toBe(true)
    }
  })

  it('200k 单行（默认 64KiB 页预算）：每页 ≤64KiB、页数与响应有界、内容不丢', async () => {
    const huge = 'x'.repeat(200_000)
    const execFile = mockExecFile({ stdout: `${huge}\n` })
    const diff = createGitDiff({ execFile })
    const first = await diff.getDiff(task())
    expect(first.error).toBeUndefined()
    expect(first.lines).toBe(1) // 仍是 diff 的真实行数
    // 块预算 = 4KiB → 49 块，每页最多装 15 块（15×4097 ≤ 65536 < 16×4097）。
    expect(first.pages).toBe(4)
    const pages = []
    for (let page = 1; page <= first.pages; page += 1) {
      pages.push(await diff.getDiff(task(), { page }))
    }
    for (const entry of pages) {
      const size = Buffer.byteLength(entry.patch, 'utf8')
      expect(size).toBeLessThanOrEqual(DEFAULT_GIT_DIFF_PAGE_BYTES)
    }
    // 单条响应 = 一页 patch + 元数据：整个 JSON 也必须远小于桥的单帧上限。
    const frame = JSON.stringify(first)
    expect(frame.length).toBeLessThan(DEFAULT_GIT_DIFF_PAGE_BYTES)
    const flat = (text) => text.replace(/\n/g, '')
    expect(flat(pages.map((entry) => entry.patch).join('\n'))).toBe(huge)
  })

  it('切块后仍受 maxPages 约束：拒绝文案点名「超长行已切块」，不返回部分页', async () => {
    const execFile = mockExecFile({ stdout: `${'y'.repeat(50_000)}\n` })
    const diff = createGitDiff({ execFile, maxPages: 2 })
    const out = await diff.getDiff(task(), { pageSize: 10 * 1024 })
    // 50000B / 4096B = 13 块（12 块满 + 1 块 848B）→ 每页 2 块（3×4097 > 10240），最后一页
    // 因尾巴那块不足 4096 装进 3 块 → 6 页 > maxPages 2。
    expect(out.error).toMatch(/diff 过大（1 行 → 6 页，超过 2 页上限）/)
    expect(out.error).toContain(`其中 1 行超长已按 ≤${DEFAULT_GIT_DIFF_LINE_CHUNK_BYTES}B 切块`)
    expect(out.patch).toBeUndefined()
  })

  it('多行且含超长行：正常行的分页语义不变，超长行只贡献自己的块', async () => {
    const execFile = mockExecFile({ stdout: 'l1\nabcdefgh\nl2\n' })
    const diff = createGitDiff({ execFile })
    const out = await diff.getDiff(task(), { pageSize: 4 })
    expect(out.lines).toBe(3)
    expect(out.pages).toBe(5) // l1 | abc | def | gh | l2（每页仍是「一行/一块 + 换行 ≤ 4B」）
    const patches = []
    for (let page = 1; page <= out.pages; page += 1) {
      patches.push((await diff.getDiff(task(), { page, pageSize: 4 })).patch)
    }
    expect(patches).toEqual(['l1', 'abc', 'def', 'gh', 'l2'])
  })
})
