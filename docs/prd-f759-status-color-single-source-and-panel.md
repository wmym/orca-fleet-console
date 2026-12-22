# F-759 · 状态色三处同源（树 + 面板接共享单点）+ 面板补齐设计契约里的高频动作与 stat 磁贴

## 0. 这一单做两件事

1. **B-2 的跨面那一半**：F-757 把板面侧状态色改成从 `shared/status-colors.mjs` 派生；本单把**项目树**与**右栏迷你面板**也接到同一张表上，
   消掉「同一个任务在三个界面是三种颜色」。
2. **M-9 / m-10**：面板补齐 `FLEET-CONSOLE-DESIGN.md:235` 写明的四个高频动作与基准里的 stat 磁贴，去掉「0% 灰条」这种无解释元素。

**本单必须排在 F-757 之后**（`shared/status-colors.mjs` 由 F-757 建；板面侧已派生）。
`src/mini-projection.mjs` 与 `src/panel-mini.tsx` 上一波（F-758 / T-203）刚动过并已合入主线——**行号按合并后的主线核过**（`9aad3dc2`）。
**动手前先读仓库里的实际文件**：若 F-757 落的形状与本单需要不符，**以实际文件为准并照实报**，不许另建第二张表。

### 0.1 立项实测（评审侧 2026-12-17 复核；树侧读数来自离线 `acceptance/audit-harness` 实拍）

| 事实 | 证据 |
| --- | --- |
| 三处各有一份色表 | 板面 `editor/board-css.ts:18-32/91-96`（F-757 收口后应已全部走单点，**以实际文件为准**）；树 `editor/board-tree-dom-types.ts:21-30` `STATUS_COLORS`；面板 `src/mini-projection.mjs:44-52` `STATUS_TONES` |
| 树与板面已经不一致 | 树 `wait_review:'#60a5fa'`（**与基准一致**）、`paused:'#737373'`（**跑偏**）。**计算样式已坐实**：`tree-dark-1425` 里 `.taskpill.p-paused::before` = `rgb(115,115,115)`，与 `.taskpill.p-queued::before` = `rgb(115,115,115)` **同值** ⇒ 树里「暂停」与「排队」不可区分。`shared/fleet-core.mjs` 的 `LANE_BY_STATUS`：`paused` 与 `pending_approval` **同落 `needs_you` 泳道** ⇒ 树把 `paused` 画成灰（与 `queued` 同档）是跑偏，应取 `--st-ask:#f97316` |
| 面板与两者都不同 | `src/panel-mini.tsx:280-283` 四个 Badge：`需要你`(warning) / `待审`(warning) / `运行中`(accent) / `排队`(neutral)；`src/mini-projection.mjs:44-52` 里 `pending_approval` / `paused` / `wait_review` **三者同为 `warning`**。实拍 `crop-mini-top.png`：`运行中 0` 是**实心黑底白字**（orca `accent`），与板面/树的黄完全不同；**`待审` 与 `需要你` 同为 warning** ⇒ 两个不同紧急度共用一个色 |
| 基准 | `mockups/fleet-map.html:36-41` 完整状态色板（`--st-run:#facc15 / --st-ask:#f97316 / --st-wait:#60a5fa / --st-queue:#737373 / --st-fail:#e40014 / --st-ok:#16a34a`）；台账红线 `FLEET-CONSOLE-PRD-FIX-TREE.md:146`「同一个任务在泳道和树里不能是两个颜色」 |
| **面板有宿主能力天花板** | `plugins/fleet-console/.orca/types/orca/index.d.ts:193` `Tone = 'neutral'｜'accent'｜'success'｜'warning'｜'danger'` —— **只有五个语义 tone，没有蓝也没有黄**；而 `src/panel-mini.tsx:11-12` 记明 components 面板 `IntrinsicElements={}`、**不能自带 CSS** ⇒ 面板**在宿主能力内无法**与板面/树同色 |
| **面板排版也有天花板（评审侧本轮补）** | 同一份 d.ts：`Size = 'xs'｜'sm'｜'md'`（`:194`，**没有任意 px**）；`TextProps`（`:269-275`）只有 `tone`/`muted`/`size`/`weight('regular'｜'medium'｜'semibold')`/`truncate`；`CardProps`（`:300`）只有 `title`/`description`/children；`BadgeProps`（`:299`）只有 `tone` ⇒ 基准里「14px 粗数字 + 10.5px 标签」的磁贴**只能落到宿主的 size/weight 档位上，精确 px 表达不了**——回执里必须照实写「宿主能力内无法精确表达」，**不许**假装做到了 |
| M-9 | `src/panel-mini.tsx:322-330` 只有 `打开作战地图`（`:323`）+ 条件性 `回收提示`（`:327-328`）；聚焦是 ListItem `onPress` 的隐式动作（`:303`）。基准 `FLEET-CONSOLE-DESIGN.md:235`「四个高频动作（新建、确认入队、放行、聚焦）」；`mockups/fleet-board.html` 右栏 `.summary .stat` 是 14px 粗数字 + 10.5px 标签的**填充磁贴**，另有护栏/成本两节与贴底 `.panel-foot`。**`Card`（d.ts `:423`）与 `EmptyState`（`:432`）都已导出 ⇒ 磁贴不是宿主限制，是实现选择** |
| m-10 | `src/panel-mini.tsx:286` `<Progress label="并发名额" labelHidden value={meterValue}/>`，实拍是一条满宽空灰条，下方才是 `运行中 0 / 名额 8（受全局上限约束）`；内容只占 1052px 高的前 ~470px，其下全空，基准是 head/body/foot 三段、footer 贴底。`meterValue` 的算法在 `:259` |

### 0.2 额度

`src/**` **不在** `editor/size-budget.test.ts` 的 `SCAN_DIRS`（`editor`/`worker`/`shared`）里 ⇒ 无额度约束，但**不许**因此把逻辑堆进 `src/`（判据仍归 worker/共享层）。
`editor/board-tree-dom-types.ts` 走默认档 400；`shared/status-colors.mjs` 由 F-757 建（默认档 400）——**本单只消费，不许改它的键名**；
若发现 F-757 落的形状与本单需要不符（例如漏了 `STATUS_TONES`），**以仓库里的实际文件为准并照实报**，不许另建第二张表。

## 1. 方案

### 1.1 树侧接共享单点

- `editor/board-tree-dom-types.ts:21-30` 的 `STATUS_COLORS` 改为**从 `shared/status-colors.mjs` 派生**（`STATUS_HEX`），
  **不许再留第二份色值字面量**；`paused` 因此变成 `#f97316`。
- `needsYou` 这个键：树里存在（`STATUS_COLORS.needsYou`）但 `board-tree-dom-nodes.ts:73` 用 `p-${task.status}`、`task.status` **永不取 `needsYou`**，
  由它生成的 `.taskpill.p-needsYou::before` 永不命中（死键 + 死 CSS）。**本单只把 `needsYou` 的值改成与 `pending_approval` 同源派生，
  删不删这个键归 F-760**（那一格还要处理 `board-tree-dom-styles-task.ts` 的死规则）。
- `editor/board.test.tsx:4216` 的 F-722 守卫（树配色走宿主 token、裸色只剩语义状态色）**必须继续绿**；若因派生方式变化而红，
  **照实报**并说明是改断言还是改实现——**不许**为了绿把守卫放宽成「任意裸色都放行」。

### 1.2 面板侧接共享单点（受宿主 Tone 天花板约束）

- `src/mini-projection.mjs:44-52` 的 `STATUS_TONES` 改为**从 `shared/status-colors.mjs` 派生**（同一张表同时给 hex 与 tone）。
- **必须消掉的语义缺陷**：`待审` 与 `需要你` **不许再共用同一个 tone**（两个不同紧急度同色）；`paused` 也不许与 `wait_review` 挤同一个 tone。
- **不许**为了「看起来同色」去自带 CSS（components 面板不可能）或改宿主；
  逐状态在回执里写明「基准 hex → 面板 tone → 是否精确」，**判不出来的就写「宿主 Tone 枚举内无法表达」，不许假装解决了**。
- `running` 的 `accent`（实拍黑底白字）：若判定保留，**必须在注释与回执里写明「这是宿主 accent，与基准黄不同色，属宿主能力限制」**；
  若换 tone，**不许**换成与 `需要你`/`待审` 相同的那个。

### 1.3 面板补齐契约里的动作与磁贴

- 用 `Card` 搭 stat 磁贴（基准是 14px 粗数字 + 10.5px 标签；**宿主只有 `Size='xs'|'sm'|'md'` 与 `weight` 三档，精确 px 表达不了 ⇒ 照实报「宿主能力内无法精确表达」，不许自带 CSS 硬凑**），
  替换现在那四颗小 Badge 的信息表达；`EmptyState` 用于「队列是空的」。
- 四个高频动作按 `FLEET-CONSOLE-DESIGN.md:235` 补齐：**新建 / 确认入队 / 放行 / 聚焦**。
  - **动作语义不许猜**：先读 `shared/fleet-protocol.mjs` 的 `fleet.action` 契约与 `worker/host/task-actions.mjs` 的 `approve` 分支
    （该文件 `:19-20` 已写明：`approve` 在 `pending_approval` 上是 `→ queued`「批准派发」，在 `wait_review` 上是 `→ done`「评审通过」——**同一个 action 在两个状态下语义不同**），
    在回执里逐个写明「这个按钮发的是哪个请求、哪个 `action`、对哪个状态的任务可点」。
  - **硬约束**：每个动作必须显式带 `taskId`；只对**对应状态**的任务可点（其余禁用或隐藏）；
    **不做任何自动 / 批量行为**；失败写 `notice`，不许静默。
- m-10：`meterValue` 为 0 时**不渲染**那条无解释的 `Progress`（或改成 `Card` 磁贴显示 `0 / 8`）；footer 贴底。

### 1.4 白名单格子（除此之外一格都不许多动）

`editor/board-tree-dom-types.ts`、`editor/board.test.tsx`（**仅当** F-722 守卫必须跟着改；改动要在回执里说明）、
`src/mini-projection.mjs`、`src/mini-projection.test.mjs`、`src/panel-mini.tsx`、`src/panel-mini.test.tsx`。
**`shared/status-colors.mjs` 只读消费**（除非 F-757 漏了 `STATUS_TONES`，那种情况下**照实报**再决定是补还是改）。

**夹具不许抄第二份**：要用 `panel-mini.test.tsx` / `mini-projection.test.mjs` 的夹具就从原文件 `export` 出来复用。

## 2. 非目标

- 不动板面（`editor/board.tsx` / `board-css.ts` / `board-insight-band.ts`）——那是 F-757 的格子。
- 不动项目树渲染器的结构与样式（`board-tree-dom-nodes.ts` / `board-tree-dom-styles*.ts` / `board-tree-dom-layout.ts`）——归 F-760；
  本单只改 `board-tree-dom-types.ts` 里的**色表**。
- **不做**面板侧的「同色」伪装：宿主 Tone 只有五个，**不许**自带 CSS、**不许**改宿主。
- 不改任何计数 / 筛选 / 协议面；不新增请求面（权威尺仍是 `Object.keys(REQUESTS).length = 16`）。
- 不动 `shared/fleet-protocol.mjs`、`shared/fleet-core.mjs`。
- 不碰任何工作区目录、不发任何删除命令。

## 3. 交付

建议两笔：`feat(F-759): 树与面板的状态色接到共享单点` / `feat(F-759): 面板补齐四个高频动作与 stat 磁贴`。

回执要含：三处色表的**改前 / 改后原文**（带行号）、「基准 hex → 面板 tone → 是否精确」的逐状态表、
四个按钮各自发的**请求名 / action / 可点状态**原文（不许写「大概」）、F-722 守卫的处置、
四闸退出码与汇总行原文（**vitest 基线 = 70 文件 / 2455 用例**（2026-12-17 实测 `RC=0`），本单若不新建格则文件数仍为 70；
用例数 = `2455 + F-757 新增 + 本单新增` 且 `skipped=0`）。

**别在回执里预测任何刀的影响面**——预测由评审侧来写、来打脸；你只报实测。

## 4. 验收

四闸同 F-757（vitest 绝对路径入口 + `cwd=plugins/fleet-console`；oxlint 在**仓库根**带 `--config config/oxlint-code-quality-native-plugins.json`；
格式权威只认提交态 LF blob；`git diff <分支尖> HEAD -- plugins/fleet-console` = 0 字节）。

行为验收（必须有自动化证据）：

- 树：`STATUS_COLORS` 不再含任何色值字面量（全部来自共享表）；`paused` 渲染为 `#f97316` 族。
- 面板：`待审` 与 `需要你` **不是同一个 tone**；每个状态都能在回执表里找到对应行。
- 面板四个动作：各自只对对应状态可点；点击后**确实发出一次**对应请求（用请求计数钉）；失败写 notice。
- m-10：0% 时不再出现无解释的满宽灰条；footer 贴底。
- F-722 守卫仍绿。

反查刀（评审侧亲跑）：

| 刀 | 注入 | 必须红 |
| --- | --- | --- |
| K1 | 树侧 `STATUS_COLORS` 改回独立字面量 | 「不再含字面量」那条红 |
| K2 | 面板 `待审` 改回 `warning`（与需要你同色） | 「不是同一个 tone」那条红 |
| K3 | 把某个按钮的 handler 改成空函数 | 该按钮的「确实发出请求」那条红 |
| K4 | 把 F-722 守卫放宽成「任意裸色都放行」 | 守卫自己那条必须红（或守卫失去意义——照实报） |

## 5. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；计数口径 `ls -A` = **770**）；
不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` / `check:changed` / `tc:web`；
分段提交、不用 `git add -A`、不用 `--no-verify`、不 push、不开 PR、不 force；
判红绿只认命令自身退出码（**禁止 `命令 | tail` 再看 `$?`**，命令替换同样会洗掉 `$?`）；
仓库里不留临时脚本（探针一律写到 `%LOCALAPPDATA%/Temp/fleet-review/`）；
**不许编读数**——判不了就写「判不了」；**不许**为了「看起来同色」去改宿主或自带 CSS；
仪器口径——vitest 绝对路径入口 + `cwd=plugins/fleet-console`、oxlint 的 cwd 是**仓库根**、
oxfmt 入口 `node_modules/oxfmt/bin/oxfmt`（无 `.js` 后缀）、格式权威只认提交态 LF blob。
**不许**为了塞代码去改别的格子的额度，也**不许**用 `//` 挤行。
