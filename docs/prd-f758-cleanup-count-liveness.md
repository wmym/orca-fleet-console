# F-758 · 「待回收」必须以盘上实存为准（侧栏现在报 185 个，实存 19 个目录；且 19 个里只有 6 个在册）

## 0. 这一单只做一件事

「待回收 worktree」这个数，**全仓两处都是按库里的历史行数的，从不核对盘上还在不在**：

- 面板：`src/mini-projection.mjs` 的 `cleanupHints()`（`:225-238`）数的是「终态 + 带 `worktreeName` 或 `branch`」的行数，
  `src/panel-mini.tsx:314-317` 把它渲染成「**{count} 个已结束任务的 worktree 待回收**」；
- worker：`worker/surface/cleanup.mjs` 的 `list()`（`:313-360`）同样取全量 `RECYCLABLE_STATUSES` 行，
  交给 `probeMany` 探脏——路径早已消失的行，探针必然失败，行落进 `unchecked`（「未逐一核查」），
  `worker/surface/commands.mjs:993-1000` 照样打出「待回收 N 个」。

本单给它加一条存在性判据：**只有盘上仍在的目录才算「待回收」**，消失的与核实不了的分开报。

### 0.1 立项实测（评审侧 2026-12-16 真机现跑现读，只读探针，不是推演）

探针脚本在 `%LOCALAPPDATA%/Temp/fleet-review/design-20261216/`（`cleanup-count.cjs` / `all-paths.cjs` /
`registry-vs-disk.cjs`），生产库 `readOnly: true` 打开。

| 事实 | 实测 |
| --- | --- |
| 库口径（= 侧栏与 `list()` 的计数口径） | 终态任务 **200** 条；其中带 `worktreeName`/`branch` 的 **185** 条，**且 185 条全部有 `worktree_path`** |
| 盘上实存 | 按 `worktree_path` 逐个 `fs.stat`，**只有 19 个目录还在**：`DeepTutor/agent-T-4/5/7/8/9`（各 `entries=0`）、`DeepTutor/agent-T-11..T-16`（`entries=49/50`）、`orca-fleet-console/agent-T-108/126/135/156/157/158/160/168`（各 `entries=0`） |
| 也就是说 | **185 − 19 = 166 条记录指向的目录早已不在盘上**，现在全被算成「待回收」 |
| 在册对照 | `orca worktree list --json` → `result.worktrees` **13** 条（2 条主工作区 + 11 条 agent）。19 个实存目录里**只有 6 个在册**（`agent-T-11..T-16`），**13 个不在册**——不在册的正是「元数据已删、目录删不掉」的那类壳 |
| 反向漏项 | 5 个**在册且在盘**的 agent 工作区（`agent-T-1` / `agent-T-1-2` / `agent-T-10` / `agent-T-2` / `agent-T-2-2`）在库里**没有对应行**：`T-1`/`T-2`/`T-10` 三行的 `worktree_name`/`branch`/`worktree_path` **全为 null** ⇒ 任何以库为全集的回收面都看不见它们（**本单不修，只许照实报**，见 §2） |
| 15 条终态行三列全空 | `T-1/T-2/T-10/T-17/T-27/T-29/T-30/T-32/T-33/T-38/T-39/T-54/T-77/T-112/T-144`——从未建过工作树，现口径把它们排除是**对的**，别顺手改坏 |
| 文案与事实冲突 | `src/mini-projection.mjs:216` 写「上游 workspace.remove 未开放给插件，暂不自动回收」；而 `shared/fleet-protocol.mjs:212` 已有 `fleet.recycle`（**本插件唯一的破坏性请求面**，干跑/apply，实现 `worker/surface/recycle.mjs`）。`cleanup.mjs:9-13` 的头注释已经把上游现状写清楚了，面板那句是旧口径 |

### 0.2 额度与连带面（现读）

- `worker/surface/cleanup.mjs` **363**（不在表里，走源文件默认档 **400**，余 37）⇒ **新逻辑一律放这一格**。
- `worker/surface/commands.mjs` **1091 / 1100（余 9）**、`worker/surface/commands.test.mjs` **1435 / 1450（余 15）**
  ⇒ 这两格只许改「把 worker 给的字段拼进消息」那几行；**不够就停下来照实报差几行**，不许自行放宽 1100/1450。
- `worker/surface/cleanup.test.mjs` 495（默认测试档 600，余 105）。
- `src/**` **不在 `size-budget.test.ts` 的 `SCAN_DIRS`（`editor`/`worker`/`shared`）里**，无额度约束，但**不许**因此把逻辑堆进 `src/`——判据必须在 worker 侧（面板拿不到路径）。
- 板面 `editor/board.tsx` 的抽屉「回收」区（`:1915-1954`、`:2400-2424`）**只透传** `fleet.cleanup` 单任务返回的 `{ message, path }`，
  `editor/board.test.tsx` 里那 51 处 cleanup 断言用的是**假响应**，本单**不动 `editor/**`**；若实测有连带红，照实全数列出来。

## 1. 方案

### 1.1 判据（写死，不许自由发挥）

- **权威 = 路径解析之后 `fs.stat` 是不是目录**。**不是** `workspace.list` 在册与否——
  实测 19 个实存目录里 13 个不在册，只认在册会把真正需要手工删的壳全漏掉。
- 路径解析链**一个字不许改**：store 行 `worktree_path` → 缺 path 时 `ensureWorkspaceIndex()` 按 name/branch 兜底。
- 三分账（`list()` 与 `hintFor()` 同口径）：
  - `live` = 解析到路径且 `stat` 是目录 ⇒ **只有这一档进 `count` / `items`**；
  - `gone` = 解析到路径但 `stat` 抛 `ENOENT`/`ENOTDIR`，或存在但不是目录 ⇒ **不进 `count`**；
  - `unknown` = 解析不到路径，或 `stat` 抛**其它**错误（`EACCES`/`EPERM`/…）⇒ **不进 `count`**。
    「判不了」与「确认不在」是两种态，不许合并成一种（`cleanup.mjs` 头注释里 D60 的「未逐一核查」就是这个道理）。
- 消息必须把 `gone` / `unknown` 写出来（例如「另有 N 条记录的工作区已不在盘上、M 条无法核实」），
  **不许静默吞掉**——否则读者会以为 185 变成了 19 是丢数据。
- `count === 0` 时 `commands.mjs` 现有的「没有待回收的 worktree。」要按分账改口：
  全部 `gone` 时说「记录里的工作区都已不在盘上」，不许说「没有待回收」让人以为记录也被清了。

### 1.2 单任务路径 `hintFor(taskId)`（板面抽屉同源）

- 同一判据：目录 `gone` ⇒ **不许再给「手动删除工作区 X」**（那是让人去删一个不存在的东西），
  改成明说「工作区已不在盘上，无需回收」；`unknown` ⇒ 明说无法核实。
- 返回形状尽量与既有对齐（`{ hint, path }`，`path` 仍给记录里的路径——抽屉的复制按钮与它无关，别把板面改成读新字段）；
  若你要加 `state` 之类的键，**必须先实测 `commands.mjs` 与 `editor/board.tsx:2414-2424` 的消费点**，别猜。

### 1.3 面板：不给数字

面板**没有路径**，它没有判据，所以：

- `src/panel-mini.tsx:314-317` **不许再渲染「N 个…待回收」**。改成不含计数的表述（例如「有已结束任务留下了 worktree 记录」）。
- 提示行与「回收提示」按钮的**门控保持不变**（`view.cleanup.count > 0` = 「有终态任务带 worktree 线索」这个**必要条件**仍然成立），
  权威清单由点击后的 `fleet.cleanup` 消息给（`runCommand` 走 `REQUESTS.command`，宿主自己弹通知）。
- `cleanupHints()` 的 `count` 若因此失去消费点：**照实报**，并决定是删掉还是留着——
  **不许留一个没人读的数字字段假装什么都没变**，也**不许**为了保字段去别处再渲染一个数。
- 顺带把 `src/mini-projection.mjs:216` 那句「上游 workspace.remove 未开放给插件，暂不自动回收」改成与 §0.1 实测一致的口径。
  **只改文案**：把 `fleet.recycle` 接进侧栏是另一个决定（破坏性面），本单**不做**。

### 1.4 白名单格子（除此之外一格都不许多动）

`worker/surface/cleanup.mjs`、`worker/surface/cleanup.test.mjs`、`worker/surface/commands.mjs`、
`worker/surface/commands.test.mjs`、`src/mini-projection.mjs`、`src/mini-projection.test.mjs`、
`src/panel-mini.tsx`、`src/panel-mini.test.tsx`。

**夹具不许抄第二份**：要用 `cleanup.test.mjs` 里的 store / dirtyProbe 替身，就从原文件 `export` 出来复用
（导出即新增行，计入那 105 行余量；超出就停下来照实报差几行）。

## 2. 非目标

- **不碰任何工作区**：本单只改「数得对不对」，**一条删除命令都不许发**；`fleet.recycle` / `worker/surface/recycle.mjs` 一行都不动。
- **不修那 5 个库外孤儿工作区**（`agent-T-1/T-1-2/T-10/T-2/T-2-2`）：它们属于 DeepTutor 项目，且要以 registry 全量扫描为代价——
  本单只要求在回执里**照实复述这个漏项**，不许顺手扩权。
- 不给快照 / `shared/fleet-protocol.mjs` 加字段（TaskView 仍不带路径）；不碰 `worker/observer/**`（F-756 在同一波里改它）。
- 不动 `RECYCLABLE_STATUSES`（两侧同口径，`shared/fleet-core.mjs` 是禁改契约文件）。
- 不动 `probeMany` 的并发上限 / 时间预算 / `BUDGET_RACED` 语义；存在性判据加在**探脏之前**。
- 不动 `editor/**`、不动 `worker/host/**`。

## 3. 交付

建议两笔：`feat(F-758): 待回收以盘上实存为准（worker 三分账）` / `feat(F-758): 面板不再把历史计数说成待回收 + 文案对齐`。

回执要含：三分账的判据原文、`list()` 与 `hintFor()` 返回形状的完整键表（改前/改后）、
`list()` 的**实测耗时前后对比**（D60 基线是「真机 106 行串行 7.7 秒」与「单任务 503ms 出警示 / 430ms 无提示」——
本单加存在性判据后探脏行数会从 185 降到 19，**报实测，不许预测**）、
连带面**实测清单**（`cleanup.test.mjs` / `commands.test.mjs` / `mini-projection.test.mjs` / `panel-mini.test.tsx` 里哪些既有断言因为口径变化而红、逐条怎么处置与理由）、
面板文案的改前改后原文、四闸退出码与汇总行原文（**vitest 文件数不变**，用例数 `2394 + 本单新增` 且 `skipped=0`）。

**别在回执里预测任何刀的影响面**——预测由评审侧来写、来打脸；你只报实测。

## 4. 验收

四闸（评审侧在**合并后的干净主线**上重跑；命令与 cwd 写死）：

| 闸 | 口径 | 期望 |
| --- | --- | --- |
| vitest | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console` | `RC=0`；文件数**不变**；用例数 `2394 + 本单新增`；`Tests` 行无 skipped |
| oxlint | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | `RC=0`，0 warnings / 0 errors，被扫 **134** 文件、**15 rules**（漏了 `--config` 会吃根 `.oxlintrc.json` 的 172 规则报 1602 错） |
| 格式权威 | 提交态 LF blob 逐格 `oxfmt --check`（动过的生产格 + 全部测试格） | 每格 `exit=0 matched=1`（工作树是 CRLF，直接 `--check` 会假红） |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console` | 0 字节 |

行为验收（**必须有自动化证据，不接受「我看过」**）：

- `list()`：路径存在 → 进 `count`；路径 `ENOENT` → **不进** `count` 且进 `gone`；`stat` 抛 `EACCES` → 进 `unknown` 且**不进** `count`；
  解析不到路径 → 进 `unknown`。
- `count === 0` 且全 `gone` 时，消息**不许**是「没有待回收的 worktree。」
- `hintFor()`：gone → 文案不含「手动删除」；live → 与改前逐字一致（**既有文案不许顺手改**）。
- 面板：渲染结果里**不出现任何「N 个…待回收」**；有线索时按钮仍在。
- 耗时：`list()` 改前/改后各跑一次，报实测毫秒数。

反查刀（**评审侧亲跑，全量 vitest**；每刀只允许点名目标用例红，连带红照实全数列进台账）：

| 刀 | 注入 | 必须红 |
| --- | --- | --- |
| K1 | 把存在性判据删掉（回到「全量终态行」） | `gone` 那条红 |
| K2 | 把 `unknown` 合并进 `gone` | `unknown` 那条红 |
| K3 | 面板文案改回渲染 `{view.cleanup.count} 个…待回收` | 面板那条红 |
| K4 | `hintFor` 对 gone 仍返回「手动删除工作区 X」 | 单任务 gone 那条红 |
| K5 | 把 `count === 0` 的消息改回「没有待回收的 worktree。」 | 全 gone 那条红 |

## 5. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；计数口径 `ls -A` = **770**）；
不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` / `check:changed` / `tc:web`；
分段提交、不用 `git add -A`、不用 `--no-verify`、不 push、不开 PR、不 force；
判红绿只认命令自身退出码（**禁止 `命令 | tail` 再看 `$?`**，命令替换同样会洗掉 `$?`）；
仓库里不留临时脚本（探针一律写到 `%LOCALAPPDATA%/Temp/fleet-review/`）；
**生产库只读**（`%APPDATA%/orca/plugins-data/fleet-console/fleet.db` 一律 `readOnly: true` 打开，查任何表先 `pragma table_info`）；
**一条删除命令都不许发**——本单只改计数与文案，不碰任何工作区目录；
仪器口径——vitest 用**绝对路径**入口 + `cwd=plugins/fleet-console`（相对路径会 MODULE_NOT_FOUND）、
oxlint 的 cwd 是**仓库根**、oxfmt 入口 `node_modules/oxfmt/bin/oxfmt`（**无 `.js` 后缀**）、格式权威只认提交态 LF blob。
**不许**为了塞代码去改别的格子的额度，也**不许**用 `//` 挤行。
