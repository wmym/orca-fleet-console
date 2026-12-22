# F-727 第 2 轮：「倒扫找最后一条 launched」收成单点（8 处 → 1 个模块）

状态：**待派发**。第 1 轮已合入 `3039795e`（见 `prd-f727-launch-anchor-dedup.md` §6），本单只做第 1 轮
刻意没顺手做的收敛。立项基线 tip `249fcccf`（主线 `feat/fleet-console`）。

## 1. 为什么开这一单

第 1 轮的病根不是「追加写错」，是**同一个锚点形状有 8 家各自倒扫一遍**：第 1 轮只改了写入侧的
`main.mjs` 一家，其余 7 家如果哪天需要改口径（例如 launched 行换成 `payload.terminalId` 兜底、或
给锚点加第四种 verdict），就要 8 处同改，漏一家就重演第 1 轮那种「两家写侧只改了一家」。

实测的 8 处单行倒扫（`for (let i = x.length - 1; i >= 0; i -= 1)` + 命中 `'launched'` 后 break/return）：

| # | 位点 | 现在返回什么 |
| - | ---- | ------------ |
| 1 | `worker/main.mjs:307-313`（`captureAgentSessionId`） | 事件对象（要 `.id`/`.payload`/`.runId`） |
| 2 | `worker/main.mjs:836-842`（`headlessRoundFromTimeline`） | 下标 |
| 3 | `worker/scheduler/fleet-scheduler.mjs:318-323`（`planResumeDispatch`） | 事件对象 |
| 4 | `worker/scheduler/fleet-scheduler.mjs:914-920`（`captureHeadlessSessionId`） | 事件对象 |
| 5 | `worker/host/orca-runner.mjs:1755-1761`（私有 `lastLaunchedIndex`） | 下标 |
| 6 | `worker/host/orca-runner.mjs:1836-1842`（`lastLaunchPayload`） | `payload ?? {}` |
| 7 | `worker/observer/observer.mjs:843-851`（D11 对账候选的 paneKey/terminalId/runId） | 命中即 break 的事件 payload |
| 8 | `worker/observer/observer.mjs:1131-1138`（`paneKeyFor`） | 命中即 return 的 paneKey |

**不算本单范围（口径不同，别顺手合并）**：

- `worker/main.mjs:1146-1151` 收集**全部** launched（无 break，是回收提示的 candidates）。
- `worker/observer/done-latch.mjs` 的「本回合开启者」倒走（D85：只要相对上一条不算新回合就继续退），
  它**不是**「最后一条 launched」，合并即改判据。
- `fleet-scheduler.mjs:169`/`:190`/`:306`、`main.mjs:799`/`:946`、`orca-runner.mjs:1313`/`:1343` 这些倒扫
  找的是 transition / result / JSON 行，不是 launched。

## 2. 要落什么

### 2.1 新模块 `worker/host/launch-anchor.mjs`

只导出两个纯函数，**不做任何 payload 解释**（各调用点自己的取值口径必须逐字保持）：

```js
export function lastLaunchedIndex(events) // 无 launched / 非数组 / null → -1
export function lastLaunchedEvent(events) // 无 → null；命中 → 原事件对象（不复制、不改写）
```

`lastLaunchedEvent` 走 `lastLaunchedIndex`，别写第二遍循环。JSDoc 里点名本单动机（锚点形状改一处即可），
并写清「本回合开启者」在 `observer/done-latch.mjs`、**不在**本模块，防止下一个人与 D85 混用。

### 2.2 8 处改调用

- 位点 1/3/4：`const lastLaunched = lastLaunchedEvent(list)`；位点 2/5：下标语义原样。
- 位点 5：删掉 `orca-runner.mjs` 里的私有 `lastLaunchedIndex`，改 import；它的调用行不动。
- 位点 6/7/8：先取 `lastLaunchedEvent(...)`，再各用自己的取值式；`lastLaunchPayload` 的
  「无 launched → null」「有行无 payload → `{}`」两档必须保持可分辨（现有用例分别打这两档）。
- 位点 7 是「命中即 break，之后三个字段都从这一条取」，不是「找第一个带 paneKey 的」——照搬即可，
  别"顺手修好"它。

### 2.3 守卫用例 `worker/host/launch-anchor.test.mjs`

最少覆盖：空数组 / `null` / `undefined` / 非数组 / 数组里有 `null` 洞 / 全是非 launched /
多条 launched 取最后一条 / payload 缺失的行仍算命中 / `kind` 非严格等于 `'launched'`（如 `'launched '`）
不算命中。再加**一条静态反回流用例**（本单的执法点）：剥掉注释后，`worker/**` 里除
`launch-anchor.mjs` 自己以外，不得再出现「倒扫 + `'launched'` + break/return」的形状；
用例把被点名的位点写进失败文案。这条会同时钉住「8 处真改了」与「以后有人新写一遍倒扫就红」。

### 2.4 台账

改仓库根 `FLEET-CONSOLE-PRD-FIX-TREE.md` §13.4 末段（把「第 2 轮候选」那段标成本单已开工/合入形状），
并在 `plugins/fleet-console/docs/prd-f727-launch-anchor-dedup.md` 末尾加一行指向本单的链接。**不动 §6 的实测读数**。

## 3. 硬边界（越界即整单退回）

1. `shared/**` 零改动——协议面仍是 16 请求 + 1 事件。
2. 判据零改动：`judgeObservedSession`（`worker/host/orca-runner.mjs:1522` 起）、`done-latch.mjs` 全文、
   `fleet-scheduler.mjs:324-332` 的 D84 字面量段（`observer.test.mjs:931-951` 逐字对拍这两行，挪了就红）。
3. 写入侧零改动：`main.mjs:317`（`judgeObservedSession` 调用）、`:321`（fill 闸门）、`:337-355`
   （`next` 组装 + setEventPayload 优先 / appendEvent 兜底）与 `fleet-scheduler.mjs:930-932` 之后的
   同形段一字不动（第 1 轮刚合的，本单不重做）。
4. 不改预算表来"腾地方"：`editor/size-budget.test.ts` 的 `LINE_BUDGETS` 与两个 DEFAULT 一律不动，
   只允许在**净降**时同笔下调（F-726 §5「不许留旧额度当纪念碑」）。新模块走默认档 400，别为它加表项。
5. 不动历史事件数据，不碰 `fleet.db`。
6. D12：`worker/observer/**` 与 `worker/main.mjs` 都不得静态依赖 `fleet-scheduler.mjs`；本单加的
   `host/launch-anchor.mjs` 边是合法的（observer 今天就静态依赖 `../host/change-summary.mjs`）。

## 4. 验收（子智能体自证）

1. 在 `plugins/fleet-console` 目录跑 `node ../../node_modules/vitest/vitest.mjs run`：全绿，基线
   52 文件 / 2076 用例 → 报实测新值（预期 +1 文件、用例数只增不减）。
2. 仓库根跑 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`：
   0 errors，warning 不超过既有 2 条（`fleet-hooks.mjs` ↔ `orca-runner.mjs` 的 cycle）。**别加 `--deny-warnings`**。
3. 逐文件报行数变化表：8 个位点所在 4 个文件必须**只降不升**，新模块单独报行数。
4. 变异自证两条并附红数：(a) 把 `lastLaunchedEvent` 改成返回**第一条** launched → 至少位点 1/3/4/6/7/8
   相关的既有用例红；(b) 只改 `main.mjs` 两处、把其余 6 处的调用留着不动 → 静态反流用例必须红。
5. 分段提交（读改动/落地/守卫/台账各一笔以上），禁 `git add -A`，报告里列出每笔 sha 与标题。
6. 真机对账归评审侧，不进本单验收。

## 5. 第 2 轮落地回填（评审侧，2026-12-13）

T-170 交付、评审侧手工合入 `46efdff1`（`base d12a4bc3`；`fleet.action approve` 落
`wait_review → done / review_approved`，`prError` 照旧跳过 fork+PR）。

**评审侧独立读数**（HEAD `c794f991`，四条门全部现跑，不复用它的报告）：

- 套件在其工作树 **53 文件 / 2085 例全绿**（基线 52/2076 → +1 文件 / +9 例）。
- oxlint **106 文件 / 0 error / 2 warning**（既有 `fleet-hooks.mjs` ↔ `orca-runner.mjs` import cycle，
  未加 `--deny-warnings`）。
- 逐文件行数核对无误：2871→2860 / 2703→2693 / 1628→1624 / 2084→2074，四个文件**只降不升**成立，
  所以 §3.4 的「不许动预算表腾地方」无需执法。
- 变异 A（往 `worker/host/` 塞一条手写倒扫）→ 静态反流用例即红并点名改调单点，删掉复绿，**守卫会咬**。
- 变异 B（把单点从「取最后」改成「取最前」）→ 全套 **9 例 / 3 文件红**，说明这 8 个调用点的行为本来
  就被既有测试压着，重构不是裸奔。

**开工实测订正（本文 §1 的位点数错了）**：立项说 **8 处**，子智能体现读发现 `worker/**` 的
「倒扫 + `'launched'`」形状其实是 **12 处**。它按 §3 的硬边界**没有擅自扩范围**，而是把多出的四处
写进守卫的闭合 `EXEMPT` 清单并在报告里逐条点名，评审侧 grep 复核为真：

| 位点 | 判定 |
| --- | --- |
| `hooks/fleet-hooks.mjs:602` | 该豁免——要的是「最后一条**带匹配 runId/终端**的 launched」，命中条件不是 `kind` 本身 |
| `host/task-actions.mjs:516` | 该豁免——倒扫**累加** branch/worktreePath 凑齐即 break，累加语义单点给不了 |
| `host/auto-salvage.mjs:98` | **同形，可收敛**——取最后一条 launched 再读 `runId ?? payload?.runId` |
| `host/task-actions.mjs:1318` | **同形，可收敛**——局部函数名字面上就叫 `lastLaunchedEvent`，与单点逐字同形 |

守卫另有「列了却没倒扫也红」的反纪念碑断言，所以 `EXEMPT` 缩错方向会立刻红。
→ 第 3 轮收尾单（收敛同形那 2 处、`EXEMPT` 从 4 条缩到 2 条）见
[`prd-f727-launch-anchor-sweep-r3.md`](./prd-f727-launch-anchor-sweep-r3.md)。
