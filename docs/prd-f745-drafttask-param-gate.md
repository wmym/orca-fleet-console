# F-745：`fleet.draftTask` 接上 `shared/param-keys` 叶子——第六个裸面收口

## 0. 这单只有一个动作

给 `fleet.draftTask` 的请求边界加未知入参键闭集闸，闸放在**委托文件**
`worker/handlers/draft-task.mjs` 返回的那个 handler 函数体第一件事，**不动 `worker/main.mjs`**。
不做的事都写在 §5，越界即退单。

为什么值得单开一跑：F-744 把叶子做出来并接了五个面，台账 §36.8 明确记了
`fleet.draftTask` 是第 6 个裸面、且「接它是一行的事」。本单就是那一行，加上它本该有的格子。

## 1. 现读尺数（2026-12-14，tip = `07114e4a`，全部评审侧自己跑出来的，不是引用旧文档）

| 位置                                     | 事实                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `worker/main.mjs:2277-2284`              | 注册形态是**工厂**：`panels.handle(REQUESTS.draftTask, createDraftTaskHandler({...}))`                                          |
| `worker/handlers/draft-task.mjs:458`     | `return async function draftTask(input)`                                                                                        |
| `worker/handlers/draft-task.mjs:459-466` | 只读 `params.naturalLanguage`；非字符串或去空白后为空 → 抛「naturalLanguage 必须是非空字符串」                                  |
| `worker/handlers/draft-task.mjs:474-479` | `buildDraftPrompt(naturalLanguage, …)` → `runDraftSession({prompt, naturalLanguage, maxTurns, timeoutSec})`                     |
| `worker/handlers/draft-task.mjs:82-91`   | `DRAFT_KEYS` = title/prompt/projectId/agentKind/briefPath/timeoutSec/maxTurns/budgetUsd（**这是草案产物的键，不是请求键**）     |
| `worker/handlers/draft-task.mjs:98`      | `DRAFT_FORBIDDEN_KEYS = Object.freeze(['model'])`，只在 `:299` 的 `normalizeDraftPlan` 里被 `delete`                            |
| `worker/handlers/draft-task.mjs:346-349` | `:348` 用 `DRAFT_KEYS` 判「这一批里有没有任一已知键」，未知键不拒——**它不是执法点**                                             |
| `editor/board.tsx:1447`                  | 全仓唯一的生产调用点：`plugin.request(REQUESTS.draftTask, { naturalLanguage })`                                                 |
| `worker/handlers/draft-task.test.mjs`    | 16 处 `handler(...)` 调用，载荷**全部**是 `{naturalLanguage: …}` 或 `{}`；`:344-345` 钉着「空白与空对象都报 /naturalLanguage/」 |
| `shared/param-keys.mjs`                  | 50 行，**已顶死评审侧给的 ≤50 参考值**（F-744 合入后我又补了 `allowed` 形状校验）                                               |
| `worker/main.mjs`                        | 2870 / 2900（`editor/size-budget.test.ts:81` 定额）                                                                             |
| `shared/fleet-protocol.mjs`              | 437 / 450（`wc -l` 口径）——**别把新常量塞这里**，只剩 13 行                                                                     |

### 1.1 三条改前危害读数（不是「静默不友好」，是能付账的损失）

1. **误诊**：调用方把键写成 `naturalLanguag`（少一个 e）时，现状抛的是「naturalLanguage 必须是
   非空字符串」——可它明明给了文本。这条文案把人往「文本没传」上引，真因是「键名拼错」。
2. **红线在边界不设防**：`model` 是 `DRAFT_FORBIDDEN_KEYS` 的第一条（`fleet-protocol.mjs` 里写着
   「模型档位只能来自 worker 启动配置」）。现状是请求边界照收 `model`，
   `runDraftSession` 已经跑完，才在 `normalizeDraftPlan` 里把它删掉。
3. **代价是真的**：`worker/main.mjs:2265-2268` 在没有 `overrides.draftSession` 时建
   `createHeadlessDraftSession(...)`。一次带野键的调用 = 一次真无头会话（`maxTurns=5` / 60s 墙钟，
   见 `fleet-protocol.mjs:18` 那条口径变更记账）。「只读面拼错键」在这里不成立。

### 1.2 两个会让普查假阴形的形状（立项时我自己踩过，先给你）

- **工厂注册面**：`panels.handle(X, createYHandler(...))` 这种写法，任何「看注册行有没有入参声明」
  的扫描都会把 `draftTask` / `createTask` / `action` 判成「无入参」——它们其实都带 handler。
  要判形状必须进到委托文件里读返回的那个函数。
- **前缀 grep**：`grep "REQUESTS.draftTask"` 抓不到经 `PR_MAP_DELETE_REQUEST` 这类
  独立常量注册的面；数面数请按 `panels.handle(` 的调用点逐条对上 `REQUESTS` 的值。

## 2. 契约

### 2.1 允许清单单点

`worker/handlers/draft-task.mjs` 里新增并导出：

```js
export const DRAFT_TASK_PARAM_KEYS = Object.freeze(['naturalLanguage'])
```

名字里带 `PARAM` 就是为了和 `DRAFT_KEYS` 视觉上分开。**两者不许合并、不许互相引用**：
一个是请求形状，一个是草案产物形状，今天恰好不重名，明天各自加键时会分叉。

### 2.2 闸的位置与形状

`draftTask(input)` 函数体**第一件事**：

```js
assertParamKeys({ face: REQUESTS.draftTask, params: input, allowed: DRAFT_TASK_PARAM_KEYS })
```

在它之前不许有任何 `await`、任何 `projectsProvider()`、任何 `runDraftSession`、任何审计。
`REQUESTS` 从 `../../shared/fleet-protocol.mjs` 取（该文件已有这个 import 就直接用，别开第二条路径）。

### 2.3 空载荷下限（硬约束，不是放宽）

`undefined` / `null` / `{}` 必须**穿过闸**，继续由 `:462` 那个既有校验报「naturalLanguage 必须是
非空字符串」。理由：`draft-task.test.mjs:345` 的 `handler({})` 与 F-744 §1.5 那 55 处空载荷调用
是同一件事——闸不该改变已有报错路径。若你把 `{}` 判成未知键，那两条存量用例立刻红。

### 2.4 文案一律走叶子

未知键与非法清单的文案由 `shared/param-keys.mjs` 出（`fleet.draftTask: 未知入参 "x"——…只接受 naturalLanguage，未执行任何操作`）。
**不许在 `draft-task.mjs` 里再写第五套 `keyList()`/字符串拼接**。叶子本身一行不许改（见 §5）。

## 3. 必须有的用例（新格落在 `worker/handlers/draft-task.test.mjs`，或另开一文件皆可，但下面每条都要有）

1. **§3.1 拒野键**：`{naturalLanguage: 'x', bogusKeyShouldBeRejected: 1}` → 抛，文案含面名与该键名。
2. **§3.2 只点名键名**：错误消息里**不含**你塞进去的哨兵值（值可能是凭据，D49）。
3. **§3.3 拒绝必须零启动**：用可计数的 `runDraftSession` 假件（`overrides.draftSession` /
   `deps.runDraftSession` 都给了缝）断言野键调用后**启动数为 0**；同批断言 `projectsProvider`
   调用数 0、`onAudit` 落笔数 0。这三条是本单的全部意义，缺一条就等于没接闸。
4. **§3.4 正面对照**：同一个假件下 `{naturalLanguage: '…'}` 仍会启动会话——证明第 3 条不是因为
   面坏了才没调。**没有这条的用例不算数**。
5. **§3.5 `model` 在边界即拒**：`{naturalLanguage: 'x', model: 'Efficient'}` 必须被拒且点名 `model`，
   且启动数 0。`DRAFT_FORBIDDEN_KEYS` 的 `:299` 删除逻辑**保留**（纵深），不要顺手删。
6. **§3.6 空载荷三态**：`undefined` / `null` / `{}` 都不因闸报错，仍走既有 `/naturalLanguage/` 文案。
7. **§3.7 静态锚**：断言 `draft-task.mjs` 源码里 `assertParamKeys(` 出现在 `runDraftSession(` 之前
   （下标比较即可），并且 `worker/main.mjs` 里**没有**多出 `draftTask` 的闸调用——本单不该动 main。

## 4. 门禁（改完自己跑，报告里贴原命令与原读数）

- `cd plugins/fleet-console && node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`
  → 现基线 **64 文件 / 2327 例全绿**。用例数只准增；新增测试文件则 65 文件，**不许出现红**。
- 仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  → 现基线 **129 文件 / 0 error / 0 warning**（历史那 2 条 import cycle 告警已在 F-740/F-742 断掉，别照抄旧报告）。
- 格式以 **blob** 为准（主仓 `core.autocrlf=true`，工作树是 CRLF）：逐文件 `git show <rev>:<path>`
  落到带 `.oxfmtrc.json` 的临时目录跑 `oxfmt --check`，并**自己数匹配到的目标数**——
  `oxfmt --check` 在「一个目标都没匹配上」时也退 0。要求 `SCANNED == MATCHED` 且红数 0。
- 额度（`editor/size-budget.test.ts` 现读）：`worker/main.mjs` ≤2900 且本单应**零改动**；
  `draft-task.mjs` 与格子默认档 400 / 600；`shared/fleet-protocol.mjs` 438 / 450，别去碰它。
- 判红绿只认命令自身退出码，别写 `命令 | tail`（管道那个 `$?` 是 tail 的）。

## 5. 明确不做

- **不改 `shared/param-keys.mjs`**（50/50 已顶格；真要长就先拆格子，那是另一单）。
- 不动 `worker/main.mjs`（2870/2900，且闸按 §2.2 放在委托文件）。
- 不合并 F-744 提到的四套未知键实现（`task-actions` / `pr-map` / `recycle` / `param-keys`），
  收敛方向未定，本单不赌。
- 不给其余五个裸面（`command` / `diff` / `why` / `reportMetric` / `setGithubToken`）接闸——
  它们的允许清单要各自现读，混进来就是两件事一轮。
- 不新增请求面。`editor/board-insight.test.tsx` 与 `worker/observer/main-wiring.test.mjs`
  是面数计数钉点（`fleet-protocol.mjs:19-20` 记着），动了它们就是越界。
- 不删 `:299` 的 forbidden 删除、不改 `:348` 的 `hasDraftKey` 判据（那是草案归一的既有语义）。

## 6. 禁改格

`.oxfmtrc.json`、`editor/size-budget.test.ts`、`worker/observer/entry-module-graph.test.mjs`、
`worker/observer/main-wiring.test.mjs`、`shared/fleet-protocol.mjs`、`shared/param-keys.mjs`、
`editor/board.tsx`。允许改动只有两处：`worker/handlers/draft-task.mjs` 与它的测试文件
（新开测试文件也允许，但要在报告里点名为什么不合进既有 487 行的那一格）。

> 自查提醒：`git diff <base>..<你的 rev> -- <上面某个路径>` 报「空」**不等于**「没动」——
> 先确认那条路径真的存在（`git ls-tree -r --name-only <rev> | grep …`）。我自己就吃过一次
> 拿臆造路径证明「禁改格零改动」的亏，台账 §36.7 第 2 条。

## 7. 报告要交什么

1. `git log --oneline` 与 `git diff --numstat <base>..HEAD` 原文。
2. §3 七类用例各自的文件名 + 用例名，以及它们在你机器上的绿/红。
3. §4 四条门禁的**原命令 + 原读数**（含被扫描文件数那种锚，光贴「0 errors」不算）。
4. 你自己在 §1 之外新查到的事实——尤其是「§1 的尺数哪条不对」。评审侧欢迎打脸，
   但只接受带命令与读数的打脸。
5. 已知我会下的刀（你不必替我跑，跑出来一样红就行；想提前自查随你）：
   - K1 删掉 §2.2 那行 → §3.1 与 §3.7 必红；
   - K2 把 `allowed` 写成 `DRAFT_KEYS` → §3.1/§3.6 必红（`naturalLanguage` 会算未知键）；
   - K3 把闸挪到 `runDraftSession` 之后 → §3.3 那条「启动数 0」必红；
   - K4 把 `{}` 判成未知键 → §3.6 与 `draft-task.test.mjs:345` 必红；
   - K5 在 `draft-task.mjs` 里自己拼一套文案 → §2.4 的口径断言（若有）与评审侧源码核对必红。
