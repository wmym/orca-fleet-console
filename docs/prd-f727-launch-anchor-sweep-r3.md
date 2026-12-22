# F-727 第 3 轮：launched 锚点收尾（把同形的 2 处也收进单点）

状态：**已交付合入**（T-172，评审侧手工合入 `1e553cde`，取证见 §4）。立项基线 tip `4ce7ab96`
（F-726 第 2 轮合入后），派发基线挪到文档三连提交后的 `6607a754`，本文所有位点都在这个 tip 上
`sed` 现读核过。前置：第 2 轮 [`prd-f727-launch-anchor-single-point.md`](./prd-f727-launch-anchor-single-point.md)
已把 PRD 列的 8 处「倒扫找最后一条 launched」收敛成 `worker/host/launch-anchor.mjs` 单点，并立了
静态反流守卫 `worker/host/launch-anchor.test.mjs`。

## 0. 前置事实（评审侧现读，2026-12-13）

守卫剥注释后扫 `worker/**`，凡「倒扫 + `'launched'` + 命中即 break/return」的形状，除单点模块与
**闭合豁免清单** `EXEMPT` 外一律红。第 2 轮自查出同形状位点其实有 **12 处**（立项只列了 8 处，
见 single-point §5），4 处进了 `EXEMPT`——注意 `EXEMPT` 是**按文件建键**的 3 个键覆盖那 4 处位点：

| 位点 | 形状 | 本轮处理 |
| --- | --- | --- |
| `host/auto-salvage.mjs:98`（`roundAnchor`） | `for(i=rows.length-1…){ if(rows[i]?.kind!=='launched') continue; const runId = rows[i].runId ?? rows[i].payload?.runId; return … }` —— **就是「取最后一条 launched 再读字段」** | **收敛** |
| `host/task-actions.mjs:1316-1320` | `for(i=events.length-1…){ if(events[i].kind==='launched') return events[i] } return null` —— 局部函数名字面上就叫 `lastLaunchedEvent`，与单点**逐字同形** | **收敛** |
| `hooks/fleet-hooks.mjs:602` | 要的是「最后一条**带匹配 runId/终端**的 launched」，命中条件不是 `kind==='launched'` 本身 | **保留豁免**（形状不同，套单点会把过滤条件挤进调用方，反而更绕） |
| `host/task-actions.mjs:516` | 倒扫**累加** `branch` / `worktreePath`，凑齐即 break；命中条件是「payload 非空」 | **保留豁免**（累加语义，单点给不了） |

单点的 `asList`（`launch-anchor.mjs:16-18`）与这两处调用方各自的 `Array.isArray(events) ? events : []`
**逐字同语义**，所以收敛不会改变「非数组入参 → 返回 null」的行为；这条要在报告里写明，不许含糊。

## 1. 要做什么

1. `auto-salvage.mjs:96-104`：`roundAnchor` 里的倒扫换成 `const row = lastLaunchedEvent(events)`，
   取 runId 的 `row.runId ?? row.payload?.runId` 口径与「非空字符串才返回、否则 null」**原样留在本文件**。
   它现在在 `for` 里对**最后一条** launched 直接 `return`（命中 launched 但 runId 为空即返回 null，
   **不会**继续往前翻），换成单点后这个「只看最后一条」的语义必须一字不变。
   局部那份 `const rows = Array.isArray(events) ? events : []` 若因此变成死变量就删掉，别留着。
2. `task-actions.mjs:1316`（`const lastLaunchedEvent = async (taskId) => …`，调用点在 `:1774` / `:1827`）：
   函数名与两个调用点**一字不动**，只把函数体里的倒扫换成单点。因为局部名与导出名撞车，
   import 必须起别名（如 `import { lastLaunchedEvent as findLastLaunchedEvent } from './launch-anchor.mjs'`），
   别把局部函数改名——改名会牵动 `:1774`/`:1827` 两处调用面与它的 JSDoc，属无谓 diff。
3. `launch-anchor.test.mjs` 的 `EXEMPT` 从 3 个键缩到 **2 个键**（删掉 `host/auto-salvage.mjs`，
   把 `host/task-actions.mjs` 的理由改成只指 `:516` 的累加口径；`hooks/fleet-hooks.mjs` 那条原样保留）。
   守卫自带「列了却没倒扫也红」的反纪念碑断言，所以缩错方向会立刻红，不用另写用例。

## 2. 硬边界（越界即驳回）

- **只许动这 3 个文件**：`worker/host/auto-salvage.mjs`、`worker/host/task-actions.mjs`、
  `worker/host/launch-anchor.test.mjs`。`launch-anchor.mjs` 本体一字不改（它已经对了）；
  `worker/main.mjs`、`worker/observer/**`、`worker/scheduler/**`、`shared/**`、`editor/**` 全禁。
- 不改任何测试断言的语义来迁就实现；除 §1.3 的 `EXEMPT` 缩表外不得新增/删除用例。
- 体积：`auto-salvage.mjs` 与 `task-actions.mjs` 只减不增；`size-budget.test.ts` 一字不动。
- 不动 `git` 配置、不 push、不建 PR、不碰 `fleet.db`、不改历史事件。

## 3. 验收（评审侧会自己复跑，别只报结论）

- 套件在 `plugins/fleet-console` 目录跑 `node ../../node_modules/vitest/vitest.mjs run`（约 24s，
  从仓库根跑 panel-mini 会假红）。基线 = 第 2 轮两单合入后的主线读数（现跑现取，本文写作时
  是 **55 文件 / 2100 例**），**用例数不得下降**；`EXEMPT` 缩表后「豁免清单不许烂成纪念碑」与
  「静态反流」两条必须仍绿。
- 变异自证（写进交付报告，评审侧会重做）：
  (a) 把 `auto-salvage.mjs` 的收敛改回手写倒扫 → 静态反流用例必须红；
  (b) 把 `EXEMPT` 里 `hooks/fleet-hooks.mjs` 那条也删掉 → 反纪念碑/静态反流其中一条必须红
      （证明那处豁免是真需要，不是随手留的）。跑完 `git checkout --` 还原并核 `git status` 干净。
- oxlint 在仓库根跑 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`：
  0 error，warning 不新增（既有 2 条 import cycle），**不加 `--deny-warnings`**。
- 交付报告要写：两处收敛前后的**行为差异**（若有。例如非数组入参、`events` 里既有 `runId` 列又有
  `payload.runId` 时的取值优先级），并点名这是单点自带的口径还是本单引入的。
- 分段提交：§1.1 一笔、§1.2 一笔、§1.3 守卫缩表一笔；**禁 `git add -A` / `git add .`**，一律显式路径；
  报告逐笔列 sha + 标题，末尾列「你发现但没做的事」。

## 4. 交付与评审侧取证（T-172，2026-12-13 08:0xZ）

三笔分段提交 `fd88b2a4`（§1.1 auto-salvage）/ `010d657f`（§1.2 task-actions 别名 import）/
`df19763a`（§1.3 EXEMPT 3 键→2 键），`--no-ff` 合入主线 `1e553cde`。

**边界**：`diff --name-status 6607a754..branch` 恰好那 3 个文件，无越界；单点
`launch-anchor.mjs` 字节级零改动；`size-budget.test.ts` 未被碰；行数
`auto-salvage 346→344` / `task-actions 2074→2072` / `launch-anchor.test.mjs 224→224` 全非增。
**行为差异为零**，与 §0 的预判一致：`roundAnchor` 先 `if (row === null) return null` 再取
`row.runId ?? row.payload?.runId`、非空字符串才返回，原实现命中最后一条 launched 即 return
不继续往前翻，单点同语义；顺手删了个死变量 `rows`。`task-actions` 的局部包装名、JSDoc 与两个
调用点一字未动（现 :1317 定义、:1772/:1825 调用），只换函数体——正是 §1.2 要的口径。
剩下那条 `host/task-actions.mjs` 豁免的理由，子智能体去读了 `recordMergePendingEvent`（:507）
的累加形状而不是抄我给行号，写成「倒扫累加 branch / worktreePath，凑齐即 break（累加语义，
单点给不了）」，比 PRD 原文更耐久。

**质量门（评审侧现跑）**：vitest 55 文件 / 2100 例全绿（纯收敛，无新增用例）；oxlint
110 files / 0 error / 2 warning（既有 import cycle，未加 `--deny-warnings`）。

**变异三跑全红**（同一次连续输出，baseline 先绿 9/9）——比 §3 承诺的 (a)(b) 多一条 (c)：

| 变异 | 结果 |
| --- | --- |
| (a) `auto-salvage` 退回手写倒扫 | 红 1 例：「worker/** 除单点与闭合豁免清单外不得再出现倒扫+launched+break/return」 |
| (b) 删掉 `EXEMPT` 里 `hooks/fleet-hooks.mjs` 键 | 红 1 例：同一条静态反流 |
| (c) 豁免清单**多留**一个已收敛文件（`host/auto-salvage.mjs`） | 红 2 例：「豁免清单不许烂成纪念碑」+「单点命中集合非空且含 4 个文件」 |

(c) 是本轮真正的增量：它证明缩表不是装饰，清单里多留一个已收敛文件也会被咬——闭合清单两个
方向都咬得住。每条跑完还原；残留 `M task-actions.mjs` 是 LF→CRLF 假脏（`git diff` 空体），
回收面自己也把它判成 `eolOnly:true`，不是真实改动。

**合入后的收口账**（`grep -nE "length - 1\|lastLaunchedEvent" …` 现读）：launched 锚点形状的倒扫
只剩 1 处真身 + 2 处点名豁免——`launch-anchor.mjs:27`（单点）、`task-actions.mjs:517`（累加）、
`fleet-hooks.mjs:602`（带条件的最后一条）。`auto-salvage.mjs` 已无扫描，只有 :44 import 与 :98 调用。
F-727 这条线到此收口：第 1 轮修 dup 锚点、第 2 轮立单点与静态反流、第 3 轮把可收敛的都并进去并缩表。

**真机锚点**：T-172 是第 1 轮修复后**第三个连续**真机样本（T-170/171/172），也是第一次落在
「同仓刚合完两单」的树上——`launched` 恰 1 条（行 13301，`payload.sessionId` 派发瞬间已填），
`at >= 06:54Z` 的 dup 组 = 0。

**回收**：`fleet.recycle {apply:true, repo}` 对 T-172 返回 `recycled_dir_pending`（branch 与
worktree 元数据已删净，`git worktree list` 无残留、`fleet-agent/agent-T-172` 分支已没），目录
残留只剩那个 `node_modules` junction；按 Windows 顺序 `cmd //c rmdir <wt>\node_modules` →
PowerShell `Remove-Item -LiteralPath -Force` 后目录清空。主线 `node_modules` 761 项未受影响，
worktrees=12 / fleet-agent 分支=10。另记两条闸：`plugin dev request --timeout-ms` 上限 **120000**
（300000 直接 `invalid_argument: Too big`），以及 grep vitest 输出要先剥 ANSI，否则
`^\s*(Tests|Test Files)` 一条都匹配不上。
