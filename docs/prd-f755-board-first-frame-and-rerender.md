# F-755 · 板面首帧不许伪装成空库、失败不许静默、内容没变不许重绘、滚动位置不许丢（含 `board.tsx` 腾行）

## 0. 这一单做三件事（同一族文件，必须同一只手）

1. **首帧三态**：板面在「第一份快照到位之前」与「拉取失败」两种情况下，现在都画成
   **「还没有任务」+ 五条泳道全 0 + 名额 0**，与「库里真的一条任务都没有」**完全同形**。
   要拆成 `loading` / `error` / `ready` 三态：只有「快照成功且 `tasks.length === 0`」才画空态横幅。
2. **失败面 + 退避重试**：`refresh()` 的 `catch`（`editor/board.tsx:772-775`）现在**只保留当前快照，一个字都不说**；
   而板面**没有任何轮询兜底**（`editor/board.tsx` 内 `setInterval` 命中 0，只有 `:307`、`:784`、`:2701` 三处 `setTimeout`），
   重拉只由 `agent.status.changed` 与裁过的推送帧触发 ⇒ **worker 起不来 / 请求被拒时，板面永久停在「还没有任务」，
   既不报错也不重试**。要给出错误条（与侧栏同口径文案）并带退避重试。
3. **重绘节奏**：内容摘要未变就不 `render()`；`render()` 前后保存/恢复滚动位置。
   现在 `applySnapshot`（`:729-736`）**无条件 `render()`**，而 `render()` 是全量 DOM 重建
   （`:634` 注释：「真机 frame 没有 React/HMR，render() 全量重绘是唯一更新路径」），
   焦点与光标**有**恢复（`:2641-2653`），**滚动位置全仓 0 处保留**（`grep -n "scrollTop\|scrollLeft\|scrollIntoView" editor/board.tsx` 命中 0）。

### 0.1 立项实测（评审侧 2026-12-16 真机现跑现读，不是推演）

| 事实 | 实测 |
| --- | --- |
| 真机抓到整板空态 | `orca plugin shot local.fleet-console --editor acceptance/board.fleet --theme light --width 1680 --height 1050`，`22:35:12` 落盘：五条泳道计数全 0、顶部「还没有任务 / 新建任务并批准后，调度器会自动派发 agent。」、工具栏「运行中 0 / 名额 0」「全部项目 0」 |
| 同一时刻 worker 有数据 | `orca plugin dev request local.fleet-console fleet.snapshot`（`22:35:33`）：`revision 41`、**tasks 200**、**projects 3**、响应体 1,111,656 字节 |
| 76 秒后同一命令拿到完整板面 | 第二帧 `22:36:31` 落盘：完成泳道 200 条、筛选条「DeepTutor 16 / orca-fleet-console 183 / 未命名项目 1」 |
| 首帧与数据帧的时间差 | 审计表 `audit`：`2026-12-14T10:15:30` 一组 `first-frame-ms=7` / `snapshot-rpc-ms=125` / `first-data-frame-ms=139` / `data-to-frame-ms=0` ⇒ **常态就有 ~132ms 的假空态窗口** |
| 第一帧空态的成因 | **判不了，也不许在回执里编**：那 79 秒里 worker 一直健康（`worker.started` 审计在 `22:28:46`，`22:35:33` 的 `fleet.snapshot` 正常返回 200 行），所以**不能**推给「worker 没起」；剩下的可能是「请求还没返回就被截走」或「那一次请求特别慢」，本次取证分不出。**但两种情况下板面画的都是「还没有任务」+ 全 0，缺陷成立**——本单要的是「别再把未就绪画成空库」，不是给那一帧找病因 |
| 侧栏有这三样、板面一样都没有 | `src/panel-mini.tsx`：`ready` atom（`:69`）+ `notice`（`:67`）+ `digestOf`/`applySnapshot` 内容摘要跳过（`:137-183`）+ 「正在连接 fleet worker…」（`:273-277`）+ 失败写 `快照拉取失败：${errorText(error)}`（`:196`） |
| 重绘频率 | 见 F-756 立项实测：**每 10.06 秒一次**（revision 41→57 / 161s），库完全静止（200 条全为 `done`/`failed`）⇒ 板面每 10 秒拉一次 740,565 字节并全量重建一次 DOM，**滚动位置每 10 秒被打回顶部** |
| 隐藏窗口下板面不报指标 | 今天两次 shot 之后 `audit` 里**没有**新的 `board.metric` 行——这是 `emitMetric` 的既有闸（「被后台污染的窗口里，一个数都不外发」，`:2661-2662`），**不是缺陷**，别去改它；但它意味着**用 shot 取证时拿不到首屏读数**，验收要用别的办法（见 §5） |

### 0.2 额度（现读 / 表额度 / 余量）——这一条决定本单的形状

`editor/board.tsx` **2848 / 2850（余 2）**；`editor/board.test.tsx` 4339 / 4350（余 11）；
`editor/board-css.ts` 244（不在表里，走源文件默认档 400，余 156）；
`editor/board-status-styles.ts` 101（默认档 400）。
⇒ **本单必须先腾行**：新逻辑一律进**新叶子模块**，`board.tsx` 只做接线。

## 1. 方案

### 1.1 三态（`loading` / `error` / `ready`）

- 闭包里加一个帧相位（建议放新叶子 `editor/board-frame-phase.ts`，纯函数 + 极小状态机，**不许在 `board.tsx` 里堆**）。
- 判据（写死，不许含糊）：
  - `loading` = 挂载后**还没有任何一次成功的快照**（`snapshot` 仍是 `EMPTY_SNAPSHOT` 且没成功过）；
  - `error` = 最近一次 `fleet.snapshot` **失败**，且当前没有可用快照；若手里有上一份快照，则**保留旧快照照常渲染**，错误条叠在顶部（不许因为一次失败把板面清空）；
  - `ready` = 至少成功过一次；此时 `tasks.length === 0` 才是**真·空库**，才画 `buildEmptyBanner()`。
- `loading` 态画什么：**不许再画「还没有任务」**。给一条与侧栏同口径的连接提示（「正在连接 fleet worker…」），
  泳道骨架保留（用户要看到流程全貌，这条既有口径别动），计数区**不许显示 0**（用占位符 `–` 或留空，
  由你定，但必须与「真的是 0」可区分）。
- 错误条文案与侧栏对齐：`快照拉取失败：<code>: <message>`（`errorText` 的口径见 `src/panel-mini.tsx:101-106`，
  **不许在板面另造一套**；editor frame 不能 import `src/`，所以允许复制这一个函数，但**判据与文案必须逐字一致**，
  并在新叶子里写一条对拍用例）。
- 成功一帧即清错误条、清 `loading`。

### 1.2 退避重试

- 失败后按 **2s → 5s → 10s（封顶）** 退避重拉，成功即复位；`dispose` 时清定时器（`disposeBoard` 里已有
  `debounceTimer` 的清理形状，照抄它的收口方式）。
- **不许**把重试做成 `setInterval` 常驻轮询：本单只补「失败后别永久卡死」，不引入常驻拉取
  （推送帧与 `agent.status.changed` 仍是主刷新通道）。
- 重试与既有 `scheduleRefresh()`（`:782-788`，500ms 防抖）**共用同一条 `refresh()`**，不许另起一条取数通道。

### 1.3 内容摘要跳过 + 滚动保留

- **摘要**：`applySnapshot` 在 `render()` 之前算一次内容摘要，**与上一帧相同则整帧跳过**（连 `armedCancel`
  复位都不做——没变化就没有状态可复位）。摘要口径必须**覆盖板面真渲染到的全部字段**：
  最省事且不会漏的做法是「去掉 `revision` 后的整帧稳定序列化」；若你要按字段拼，
  **必须列出你排除的每一个字段并说明板面为什么不读它**（侧栏 `digestOf` 的注释就是反面教材的正解：
  它排除了 events，因为 miniView 一个都不读——板面**读** events，别照抄那份排除表）。
  代价要写进注释：整帧序列化在 200 行 / 740KB 规模下的开销，与「每 10 秒白重建一次 DOM」相比的取舍。
- **滚动保留**：`render()` 之前按**稳定键**采集滚动位置，`render()` 之后按同一键恢复。至少覆盖：
  `.lane-body`（每条泳道一个，键用 `data-lane`）、`.board`（横向）、`.tree-canvas-wrap`、
  抽屉的 `.detail-body` / `.events` / `.diff-patch`。键必须是**选择器能重新定位的稳定标识**，
  不许用「第 N 个元素」这种会随筛选错位的下标。
- 焦点/光标恢复（`:2641-2653`）**一个字都不许动**；滚动恢复与它并列，别互相覆盖。

### 1.4 给 `board.tsx` 腾行（同笔，硬约束）

现读 **2848/2850**。按 F-750 / F-753 的先例办：从 `board.tsx` 抽**一段**（建议抽与本单无关、边界清楚的一族，
例如抽屉某一区或工具栏某一族；**不许**抽本单新加的代码来假装腾行）到新叶子，`board.tsx` 只留 import 与调用。

- 本单结束时 `board.tsx` 行数 **≤ 2720**（给后续设计单留 ≥30 行余量）；
- 同笔把 `editor/size-budget.test.ts` 里 `'editor/board.tsx': 2850` 那一行**下调**到「实测 + 向上取整到 50」
  （只准变严；**不许**留在 2850 当纪念碑，也**不许**上调）；
- 拆格三把尺（台账 §47.6 立的）：`grep -c '^export '` 的出口数、判据 token 的行数、抽段前后行为零差异。

### 1.5 白名单格子（除此之外一格都不许多动）

`editor/board.tsx`、`editor/board.test.tsx`、`editor/board-css.ts`、`editor/board-css.test.ts`、
`editor/size-budget.test.ts`、
**新建** `editor/board-frame-phase.ts`、`editor/board-frame-phase.test.ts`、
**新建** `editor/board-rerender-guard.ts`（摘要 + 滚动采集/恢复的纯函数）、
**新建** `editor/board-rerender-guard.test.ts`。
新格走默认档（源 400 / 测试 600），**不许进额度表抬它**。

**夹具不许抄第二份**：`board.test.tsx` 里的 `setup()` / `cards()` / `waitUntil()` 等若新格要用，
从原文件 `export` 出来复用（导出即新增行，计入 `board.test.tsx` 那 11 行余量；
**超出就停下来照实报差几行**，宁可把夹具留在原地，也不许自行放宽 4350）。

## 2. 非目标

- 不动 `applyPushFrame` 的 F-754 判据（`truncated === true` 只触发重拉）——那是刚合入的修复，本单不许回退它。
- 不动 `emitMetric` / `reportFirstFrameOnce` / `reportFirstDataFrameOnce` 的口径与后台闸。
- 不动 `EMPTY_SNAPSHOT` 这个常量本身（它仍是「请求失败兜底」用的空快照，只是**不再被当成「真·空库」渲染**）。
- 不做推送帧瘦身（那是后续单），不新增请求面（权威尺仍是 `Object.keys(REQUESTS).length = 16`）。
- 不碰 `worker/**`（F-756 在同一波里并行改 observer，两边文件不相交）。
- 不动项目树渲染器（`board-tree-dom*.ts`）的内部实现。

## 3. 交付

分段提交，各自可独立回退（建议三笔）：

1. `refactor(F-755): board.tsx 抽段腾行 + 额度同笔下调`
2. `feat(F-755): 板面首帧三态与失败退避重试`
3. `feat(F-755): 内容摘要跳过重绘 + 滚动位置保留`

回执要含：抽段段落名与 `board.tsx` **抽前 / 抽后 / 加完本单接线后**三个行数、`grep -c '^export '` 抽前后、
`size-budget.test.ts` 那一行的改前改后原文、三态各自的判据原文、摘要口径（你排除了哪些字段、为什么）、
滚动键的完整清单、四闸退出码与汇总行原文（**vitest 文件数 67 → 67+N**，用例数 2394 + 新增且 `skipped=0`）。

**别在回执里预测任何刀的影响面**——预测由评审侧来写、来打脸；你只报实测。

## 4. 验收

四闸（评审侧在**合并后的干净主线**上重跑；命令与 cwd 写死）：

| 闸 | 口径 | 期望 |
| --- | --- | --- |
| vitest | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console` | `RC=0`；文件数 `67 + 新建格数`；用例数 `2394 + 本单新增`；`Tests` 行无 skipped |
| oxlint | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | `RC=0`，0 warnings / 0 errors，被扫 **134 + 新建格数** 文件、**15 rules**（漏了 `--config` 会吃根 `.oxlintrc.json` 的 172 规则报 1602 错） |
| 格式权威 | 提交态 LF blob 逐格 `oxfmt --check`（动过的生产格 + 全部测试格） | 每格 `exit=0 matched=1`（工作树是 CRLF，直接 `--check` 会假红） |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console` | 0 字节 |

行为验收（**必须有自动化证据，不接受「我看过」**）：

- 三态各一条用例：`loading` 不出现「还没有任务」且计数不是 `0`；`error` 出现错误条且**保留上一份快照**；
  `ready` 且 `tasks: []` 才出现空态横幅。
- 重试：注入一次失败 → 断言 2s 后重拉；连续失败 → 5s、10s 封顶；成功后定时器清空。
- 摘要：同一份快照推两次 → 第二次**不重绘**（用 DOM 节点身份或重绘计数钉，别用「看起来一样」）。
- 滚动：把某条泳道滚到 `scrollTop = 120` → 触发一次重绘 → 断言仍是 120；筛选变化导致该泳道消失时**不许**把旧值套到别的泳道上。
- 真机（评审侧做，你不用做）：`orca plugin shot … --editor acceptance/board.fleet` 在 worker 冷启动窗口内**不得**再出现「还没有任务」+ 全 0。

反查刀（**评审侧亲跑，全量 vitest**；每刀只允许点名目标用例红，连带红照实全数列进台账）：

| 刀 | 注入 | 必须红 |
| --- | --- | --- |
| K1 | 把 `ready` 判据写成「`snapshot !== null`」（即回到旧行为） | `loading` 那条红 |
| K2 | 删掉错误条渲染 | `error` 那条红；「保留上一份快照」那条不许跟着红 |
| K3 | 把退避序列改成常数 0（立即重试） | 重试节奏用例红 |
| K4 | 摘要恒等于常量（永远跳过重绘） | 「内容变了要重绘」的反向对照条红 |
| K5 | 滚动恢复写成 `el.scrollTop = 0` | 滚动保留用例红 |
| K6 | 把 `applyPushFrame` 的 `truncated` 判据改回整体替换 | F-754 的跳闪回归用例红（**红线级**，本单不许回退它） |

## 5. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；计数口径 `ls -A` = **770**）；
不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` / `check:changed` / `tc:web`；
分段提交、不用 `git add -A`、不用 `--no-verify`、不 push、不开 PR、不 force；
判红绿只认命令自身退出码（**禁止 `命令 | tail` 再看 `$?`**，命令替换同样会洗掉 `$?`）；
仓库里不留临时脚本（探针一律写到 `%LOCALAPPDATA%/Temp/fleet-review/`）；
仪器口径——vitest 用**绝对路径**入口 + `cwd=plugins/fleet-console`（相对路径会 MODULE_NOT_FOUND）、
oxlint 的 cwd 是**仓库根**、oxfmt 入口 `node_modules/oxfmt/bin/oxfmt`（**无 `.js` 后缀**）、格式权威只认提交态 LF blob。
**不许**为了塞代码去改别的格子的额度，也**不许**用 `//` 挤行。
