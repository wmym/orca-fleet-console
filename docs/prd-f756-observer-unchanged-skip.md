# F-756 · observer 内容没变就不发帧（现在每 10 秒一次 740KB 往返 + 客户端全量重建，库却是静止的）

## 0. 这一单只做一件事

`worker/observer/observer.mjs` 的 `emit()`（`:1363-1403`）**每轮无条件组装并推送一帧**：
`build()` → `revision += 1` → `fitPost()` → `post()`。**没有任何「内容没变就闭嘴」的判据**。
本单给它加一条：内容摘要与上一帧相同 ⇒ **不发帧**，返回 `{ posted: false, skipped: 'unchanged' }`。

### 0.1 立项实测（评审侧 2026-12-16 真机现跑现读）

| 事实 | 实测 |
| --- | --- |
| 发帧节奏 | `fleet.snapshot` 两次拉取：`22:35:33` → `revision 41`；`22:38:14` → `revision 57`。**161 秒 +16 帧 = 每 10.06 秒一帧**，与 `DEFAULT_POLL_INTERVAL_MS = 10_000`（`:92`）+ `setInterval`（`:1539-1542`）吻合 |
| 库完全静止 | 同一时刻 `tasks` 表状态分布：`done: 137` / `failed: 63`，**合计 200 条全终态**，无 running / queued / wait_review |
| 每帧都被裁空 | `fitPost`（`:1317-1337`）：`POST_BYTE_LIMIT = 256 * 1024`（`:87`）；200 条全非活动 ⇒ `activeTasks` 为空 ⇒ 裁到 `tasks: []` + `truncated: true`（§51 已实测推送帧 553 字节 / 0 行） |
| 客户端代价 | 板面 `applyPushFrame` 命中 `truncated` → `scheduleRefresh()` → 拉一次**全量**（实测响应体 1,111,656 字节 / 200 行）→ `applySnapshot` → **无条件 `render()` 全量重建 DOM**（`editor/board.tsx:729-736`、`:634`） |
| 净效果 | **每 10 秒：一次 740KB 级序列化 + 一次桥推送 + 一次 740KB 拉取 + 一次 200 卡的 DOM 全量重建，而数据一个字节都没变** |

### 0.2 为什么这不是「优化」，是缺陷

板面/侧栏的刷新主通道就是这一帧。帧里没有「变没变」的信息，于是**客户端只能用「每帧都重拉」来保证不漏更新**——
把「数据变了」与「轮询到了」这两件事压成了一件。F-754 修的是「裁过的帧别当全量替换」，
本单修的是「没变的帧别发」。两条合起来，推送通道才回到它该有的语义。

### 0.3 额度与连带面（现读）

- `worker/observer/observer.mjs` **1625 / 1650（余 25）**；`worker/observer/observer.test.mjs` **3083 / 3100（余 17）**。
  ⇒ 新用例**落新格**，本文件只准加判据与一行调用。
- `worker/host/task-actions.mjs:905` 在动作后主动 `await observer.emit()`（`:893-894` 校验 observer 形状）——
  **本单不许改它**；它调的还是 `emit()`，内容变了照发，没变不发，语义正确。
  它的测试断言的是「`observer.emit` 被调用 / 未被调用」（`task-actions.test.mjs:148/222/295/398/507/777/901/959/1013/1129/1170`），
  **与本单在 `emit` 内部加判据不冲突**——但你必须实测确认，别猜。
- `stats()`（`:1603`）暴露 `revision / posted / dropped / truncatedLast`；**全仓非测试代码对 `stats()` 的消费为 0**
  （评审侧 `grep -rn "stats()" worker editor src --include=*.mjs --include=*.ts --include=*.tsx | grep -v test` 命中 0）。
  ⇒ `revision` 继续每轮自增是安全的（保持既有语义，别动它）；但**测试里若有断言「每轮 `posted === true`」的用例，
  你必须逐条实测并照实报**，不许预测。

## 1. 方案

### 1.1 判据

- 在 `emit()` 里、`fitPost()` **之前**算一次内容摘要，与上一帧摘要比较；相同 ⇒ 不 `post()`，
  返回 `{ posted: false, skipped: 'unchanged', revision, bytes, truncated }`（**字段尽量与既有返回形状对齐**，
  少一个 `error` 是对的——没走 post 就没有 post 错误）。
- 摘要口径：**必须覆盖客户端会读到的全部字段**。最省事且不会漏的做法是「整帧去掉 `revision` 后的稳定序列化」
  （`tasks` / `projects` / `globalCap` / `eventDup` / `hostSessions` / `hostIssue` / `starvation` 一个都不能漏）。
  若你要按字段拼摘要，**必须逐个列出你排除的字段并说明客户端为什么不读它**；排除 `revision` 是必须的
  （它每轮无条件 +1，`worker/observer/observer.mjs:1365`），排除别的字段要给出理由。
- **代价要写进注释**：整帧序列化在 200 行规模下的开销，与「省掉一次桥推送 + 一次 740KB 拉取 + 一次 DOM 全量重建」相比的取舍。
- `revision` **仍然每轮 +1**（既有语义一个字不动）；`postedCount` / `droppedCount` 口径不动；`needsResend`
  在「跳过」时**保持 false**（上一帧就是当前内容，没有待补发的东西）——这一条要在用例里钉住。
- `force` 选项（`:1359` 注释：「保留给将来绕过限速的显式补发；M0 未用」）**保持原样**，本单不许给它加语义。

### 1.2 边界（写死，别自由发挥）

- **首帧必须发**：还没有上一帧摘要时，无条件发（否则新开的板面要等到第一次内容变化才有帧——不过板面挂载本来就会自己拉一次快照，但这条边界仍然要钉住，别让「没有上一帧」被写成「摘要为空 ⇒ 跳过」）。
- `hostIssue` / `starvation` / `eventDup` / `hostSessions` 任一出现或消失都算「内容变了」（它们都在摘要里，天然满足；写出来是为了防止有人按字段拼摘要时漏掉）。
- `emit()` 抛错路径不变（`build()` 失败照旧往外抛，由 `pollNow` 的既有 catch 记 `observer.emit_error`——F-754 刚把 `build()` 的吞错去掉，**不许回退**）。
- **不许**改 `fitPost` 的裁剪策略，**不许**改 `POST_BYTE_LIMIT`，**不许**动 `admitPost` 限速。

### 1.3 白名单格子（除此之外一格都不许多动）

`worker/observer/observer.mjs`、`worker/observer/observer.test.mjs`、`editor/size-budget.test.ts`（仅当新格需要登记时——
按 §1.4，新格**不许**进表，所以这一格大概率零 diff）、
**新建** `worker/observer/observer-unchanged-skip.test.mjs`（走测试默认档 600，不许进额度表抬它）。

**夹具不许抄第二份**：`observer.test.mjs` 里的 store / post 替身若新格要用，从原文件 `export` 出来复用
（导出即新增行，计入那 17 行余量；**超出就停下来照实报差几行**，不许自行放宽 3100）。

## 2. 非目标

- 不做推送帧瘦身（把每任务 `events` 移出快照）——那是后续单，本单只解决「没变别发」。
- 不改 `DEFAULT_POLL_INTERVAL_MS`、不改轮询节奏、不加常驻轮询。
- 不动 `editor/**`（F-755 在同一波里并行改板面，两边文件不相交）。
- 不新增请求面（权威尺仍是 `Object.keys(REQUESTS).length = 16`），不动 `REQUESTS` / `EVENTS`。
- 不动 `task-actions.mjs` 的 `observer.emit()` 调用点。

## 3. 交付

建议一笔：`feat(F-756): observer 内容未变不发帧`。

回执要含：摘要口径（排除了哪些字段、为什么）、返回形状的完整键表、首帧/边界各一条用例的断言原文、
`observer.test.mjs` 连带面的**实测清单**（哪些既有断言因为「现在这一轮没发帧」而红、你怎么处置——是改断言还是改判据，
逐条写清理由）、四闸退出码与汇总行原文（**vitest 文件数 67 → 68**，用例数 2394 + 本单新增且 `skipped=0`）。

**别在回执里预测任何刀的影响面**——预测由评审侧来写、来打脸；你只报实测。

## 4. 验收

四闸（评审侧在**合并后的干净主线**上重跑）：

| 闸 | 口径 | 期望 |
| --- | --- | --- |
| vitest | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console` | `RC=0`；文件数 **67 → 68**；用例数 `2394 + 本单新增`；`Tests` 行无 skipped |
| oxlint | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | `RC=0`，0 warnings / 0 errors，被扫 **135** 文件、**15 rules** |
| 格式权威 | 提交态 LF blob 逐格 `oxfmt --check` | 每格 `exit=0 matched=1` |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console` | 0 字节 |

行为验收（必须有自动化证据）：

- 连续两轮内容相同 → 第二轮 `posted === false` 且 `skipped === 'unchanged'`，**桥上零 post**；
- 内容变了一点点（改一条 task 的 `title`）→ 照发；
- 首帧（无上一帧摘要）→ 照发；
- `hostIssue` 出现 / 消失 → 照发；
- 跳过时 `needsResend === false`、`revision` 仍 +1、`dropped` 不增长。

真机验收（评审侧做）：`fleet.snapshot` 两次拉取间隔 ≥60s，库静止时 `revision` 仍增长而**桥上不再有 post**
（可用 `stats()` 或 `audit` 侧读数佐证，读不到就照实写「判不了」）。

反查刀（评审侧亲跑，全量 vitest）：

| 刀 | 注入 | 必须红 |
| --- | --- | --- |
| K1 | 摘要恒等于常量（永远跳过） | 「内容变了要发」那条红 |
| K2 | 摘要里去掉 `hostIssue` | 「hostIssue 出现/消失要发」那条红 |
| K3 | 跳过时把 `needsResend` 置 true | 「跳过不欠帧」那条红 |
| K4 | 把「首帧必发」写成「摘要为空 ⇒ 跳过」 | 首帧用例红 |
| K5 | 跳过路径上仍然 `post()`（判据形同虚设） | 「桥上零 post」那条红 |

## 5. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；计数口径 `ls -A` = **770**）；
不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` / `check:changed` / `tc:web`；
分段提交、不用 `git add -A`、不用 `--no-verify`、不 push、不开 PR、不 force；
判红绿只认命令自身退出码（**禁止 `命令 | tail` 再看 `$?`**）；
仓库里不留临时脚本（探针一律写到 `%LOCALAPPDATA%/Temp/fleet-review/`）；
**生产库只读**（`%APPDATA%/orca/plugins-data/fleet-console/fleet.db` 一律 `readOnly: true` 打开，查任何表先 `pragma table_info`）；
仪器口径——vitest 用**绝对路径**入口 + `cwd=plugins/fleet-console`、oxlint 的 cwd 是**仓库根**、
oxfmt 入口 `node_modules/oxfmt/bin/oxfmt`（无 `.js` 后缀）、格式权威只认提交态 LF blob。
