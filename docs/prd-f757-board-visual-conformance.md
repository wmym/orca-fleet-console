# F-757 · 板面设计符合度：字体族被宿主等宽栈覆盖 + 状态色与信息层级跑偏（设计审查判 Fail 的板面侧）

## 0. 这一单做一件事

2026-12-16 的设计符合度审查（评审侧，只读，报告在仓库外 `%LOCALAPPDATA%/Temp/fleet-review/design-20261216/design-audit.md`，242 行）
判 **Fail（泳道板面 + 右栏迷你面板）｜Inconclusive（项目树 + 抽屉 + 弹层 + trace）**。
本单只落**板面侧**那批发现；跨面状态色同源（树 + 面板）归 F-759，项目树一族归 F-760。

**本单排在 F-755 / F-756 / F-758 三笔合并之后**（三笔已合入 `feat/fleet-console`，本 brief 的行号按合并后的主线
`9aad3dc2` **重新逐条核过**，不是照抄审查报告的旧行号）。

### 0.1 立项实测（行号以本 brief 为准；计算样式读数来自离线 `acceptance/audit-harness`，2026-12-17 实拍）

| 编号 | 事实 | 证据 |
| --- | --- | --- |
| B-1 | **整块板面用等宽字体渲染** | 写入点已不在 `board.tsx`：`editor/board-rerender-guard.ts:69-80` `applyTypography()`（`TYPOGRAPHY_VARS` 在 `:54-61`，`--fleet-font-family` 的写入在 `:73`），调用点 `board.tsx:202`（import）/`:2570`/`:2579`；消费点 `editor/board-css.ts:14` `font-family:var(--fleet-font-family,var(--orca-font-sans,…))` ⇒ 变量一旦置值，`--orca-font-sans` **永不可达**。宿主侧：`src/shared/editor/editor-typography.ts:59-64` `resolveEditorFontStack()` 在未设字体时落 `buildFontFamily('')`（`src/shared/styles/monospace-font-family.ts:26-38`）＝纯等宽兜底栈；`src/main/plugins/appearance/plugin-editor-typography.ts:28-34` 只有**一个**来源、**不区分 surface**（宿主限制 ⇒ 修法必须在插件侧）。`editor/board-css.ts:84-87` 的 F-711 注释**已登记同一根因但写明「本条只登记，不改字体」**。实拍 `board-light-2.png` / `board-dark.png` 全域等宽，同刻 `mini-light.png`（同插件同宿主）正常无衬线 ⇒ 板面自身问题。基准 `mockups/fleet-board.html:33` `--font-sans:'Geist',-apple-system,…`；等宽在基准只给 `.branch`/`.tab .ext`/`.event .ts`/`.diff`。`FLEET-CONSOLE-DESIGN.md:243` 只授权「对齐 orca 编辑器**字号**」，**未授权字族** |
| B-1 未验证的一环 | 真机 `getComputedStyle('.fleet-board').fontFamily` 的**实际取值没读过** | 离线 harness 取到的读数是 `Geist, -apple-system, …`（**harness 自己供了 `--orca-font-sans`**，不代表真机）⇒ **harness 判不了 B-1**。本单要求落地前先取**真机**读数；**取不到就照实写「判不了」，不许因此不改**——摘掉字族消费只会让 `--orca-font-sans` 重新可达，不可能让字族变得更差 |
| B-2 | **板面把「待审」画成 emerald，与「完成」同属绿族** | `board-css.ts:20` `--ink-review:color-mix(in srgb,#10b981 50%,…)`、`:93` `.d-review{background:#10b981}`、`:94` `.d-done{background:#16a34a}`。**计算样式已坐实**（不只是源码推断）：harness `board-dark-1425` 里 `.dot.state.d-review` = `rgb(16,185,129)`、`.dot.state.d-done` = `rgb(22,163,74)`。基准 `mockups/fleet-map.html:36-41` 给了**完整状态色板**：`--st-run:#facc15 / --st-ask:#f97316 / --st-wait:#60a5fa / --st-queue:#737373 / --st-fail:#e40014 / --st-ok:#16a34a`；`mockups/fleet-board.html:31` `--info:#60a5fa` + `:164` `.state-dot.review{background:var(--info)}` ⇒ **待审在两份设计稿都是蓝**。台账红线 `FLEET-CONSOLE-PRD-FIX-TREE.md:146`：「同一个任务在泳道和树里不能是两个颜色」 |
| B-2 附带 ① | **排队在板面与树是两个颜色（评审侧本轮新发现）** | 板面 `board-css.ts:95` `.d-queued{background:var(--orca-muted-foreground,#acacac)}`，harness 计算样式 `rgb(172,172,172)`；树侧 queued 的圆点计算样式是 `rgb(115,115,115)`（`#737373`，`editor/board-tree-dom-types.ts` 的 `STATUS_COLORS.queued`）。基准 `--st-queue:#737373` ⇒ 板面这一格**同时**违反基准与台账红线 |
| B-2 附带 ② | `paused` 取值 | `shared/fleet-core.mjs` 的 `LANE_BY_STATUS`：`paused` 与 `pending_approval` **同落 `needs_you` 泳道** ⇒ `paused` 取 `--st-ask:#f97316`（板面 `p-attention` 已是橙，**保持不变**；树侧把 `paused` 画成 `#737373` 是跑偏，**那一侧归 F-759**） |
| M-1 | 卡片标题层级反转，`unseen` 信号失效 | `board-css.ts:88-89` `.card-title{color:var(--orca-foreground);font-weight:500}` / `.card-title.unseen{font-weight:600}`；基准 `mockups/fleet-board.html:157-158` 是 `.card-title{color:var(--muted-foreground)}` + `.unseen{font-weight:600;color:var(--foreground)}`（默认灰、未读才亮+粗）。今日 200 张卡 `unseen` 全 false ⇒ 整板标题同亮，「哪条没看过」读不出 |
| M-2 | 正文与 chip 塌成同一灰阶 | `board-css.ts:98` `.card-body{color:var(--ink-note)}`（`--ink-note` 是 64%，`:17`）与 `:101` `.mini{color:var(--orca-muted-foreground)}`；基准 `mockups/fleet-board.html:165` `.card-task{color:rgb(240 240 240 / 0.9)}`（≈90%）对 `.mini`（muted）是**两档**。板面已有 `--ink-body`（`:16`，88%）可直接用 |
| M-3 | 洞察带折叠态五格连成一句无分隔 | `editor/board-insight-band.ts:369-381` 把每格 label 与 reading **相邻 append**（`summary.append(name, cell)` 在 `:379`）、中间无分隔节点；`board-css.ts:223` `.insight-summary{flex:1 1 auto;min-width:0}` 是 flex item **不是 flex 容器**，`:224` `.insight-summary-cell` 只管自己内部 `gap:5px` ⇒ 格子之间、label 与 reading 之间**都没有间距**。实拍 `crop-insight.png` 读作一整句。洞察带本身两份设计稿都没有（**存在性不算跑偏**），「五读数挤成一行」是实现排版缺陷 |
| m-1 | 卡片底栏只剩右对齐时长，形成孤儿行 | `board.tsx:768-770` `.card-foot` 只 append `elapsed`，靠**内联** `elapsed.style.marginLeft='auto'`（`:770`）推右；分支名被挪进 chips 行。基准 `.card-foot` = icon-chip + 仓库名 …… 时长 |
| m-4 | 工具栏：主按钮不在末位、缺「全部重检」、meter 条宽度不符 | `board.tsx:946`（`create-task`，primary）→ `:954`（`smart-dispatch`，ghost），靠 `board-css.ts:53` `.toolbar>.btn.primary{margin-left:auto}` 推右 ⇒ 主按钮**不在最右**；`board-css.ts:45` `.meter-bar{width:96px}` vs 基准 64px；工具栏**没有任何手动重拉入口**（`orca-plugin.json` 命令只有 `openBoard/newTask/cleanup/showRunning/showAttention`）⇒ 拉取失败只能重开编辑器 |
| m-5 | 空态：五条 lane 提示垂直居中连成一行、与横幅重复、两颗主按钮 | `board-css.ts:67` `.lane-hint{margin:auto;…}` ⇒ 五条提示在泳道里垂直居中、落在同一水平线，读作一句横跨全板的句子；`board.tsx:1841` `buildEmptyBanner()` 与第一条 lane 提示语义重复，且横幅内已有 `新建任务` 主按钮，与工具栏那颗形成**两颗同权重主 CTA**。空态横幅的显示闸是 F-755 落的 `board.tsx:1974` `frame.isEmptyLibrary()`。空态本身设计稿没覆盖（两份设计稿泳道都满载），但这三条是实现层级问题 |
| m-6 | 洞察带 / 空态横幅 / 泳道三层同 surface | `board-css.ts:208` `.insights`、`:69` `.empty-banner`、`:62` `.lane` 三者同为 `background:var(--lane-surface)`，只靠 1px `--orca-border` 分隔 ⇒ 洞察行与横幅读作一整块灰带里的两行字 |
| M-8 | 树画布双层边框 + 圆角错位（**本单只做板面侧那一半**） | `board.tsx:1903` 建 `.tree-canvas-wrap`，`board-css.ts:191` `.tree-canvas-wrap{…border-radius:10px;border:1px solid var(--orca-border)…}`，而 `editor/board-tree-dom-styles.ts:23-24` `.tree-stage{border-radius:8px;border:1px solid var(--tree-line)}` ⇒ 两层 1px 边框相邻、10/8 圆角错位；基准只有一层 `.stage{border-radius:8px}` |
| D-1 | `#e40014` 未走 `--orca-destructive` | `board-css.ts:22/27/32/96` 硬编码。宿主 light `--destructive:#e40014`、**dark `#ff6568`** ⇒ 暗色下实现的红比宿主自己的更深。`--orca-destructive` 在 `src/shared/plugins/frames/plugin-panel-design-tokens.ts:20` 白名单内，**可用** |
| D-2 | `--focus-ring` 未走 `--orca-ring` | `board-css.ts:36` `--focus-ring:color-mix(in srgb,var(--orca-foreground) 55%,transparent)`；`--orca-ring`（light `#a1a1a1` / dark `#737373`）在白名单内（同文件 `:24`） |
| D-3 | 死 CSS | `board-css.ts:192` `.tree-canvas-wrap canvas{…}` —— 纯 Canvas 渲染器已下线（台账 §8.1），无消费点 |
| D-4 | 内联 style | `board.tsx:770` `elapsed.style.marginLeft='auto'`（应改类，见 m-1）；`:850` 的 `fill.style.width` 是动态百分比，**保留不动** |

### 0.2 额度（2026-12-17 现读，合并后）

- `editor/board.tsx`：额度 **2650**，实测 **2649**（余 **1**）。本单结束时按「实测 + 向上取整到 50」**同笔下调** `editor/size-budget.test.ts` 里那一行
  （**只准变严**，不许留在旧额度当纪念碑）。**余 1 意味着本单几乎腾不出行**——要加行必须先抽段，照实报。
- `editor/board-rerender-guard.ts` **400 / 400（余 0，未进额度表 ⇒ 默认档）**。B-1 要动它，**本单在那一格只许删行/改行，一个字都不许加**；要加就照实报。
- `editor/board-css.ts` **246**（默认档 400，余 154）；`editor/board-status-styles.ts` **101**（默认档 400）。
- `editor/board-insight-band.ts` **400 / 400（余 0）** ⇒ M-3 若要加节点，**必须先腾行或照实报差几行**，**不许**自行放宽、**不许**用 `//` 挤行。
- `editor/board-css.test.tsx` 64（默认测试档 600）；`editor/board-insight-band.test.ts` 425（默认测试档 600）。
- **新建** `shared/status-colors.mjs` + `shared/status-colors.test.mjs` 走默认档（源 400 / 测试 600），**不许进额度表抬它**。
- `shared/fleet-protocol.mjs` **449 / 450（余 1）**、`shared/fleet-core.mjs` 是**禁改契约文件** ⇒ 本单**一个字都不许动这两格**。

## 1. 方案

### 1.1 B-1 字体族（最高优先）

- `board-css.ts:14` 改成 `font-family:var(--orca-font-sans,…)`，**摘掉 `--fleet-font-family` 的字族消费**；
  写入侧 `board-rerender-guard.ts:54-61`（`TYPOGRAPHY_VARS` 里的 `--fleet-font-family`）与 `:73`（`setProperty`）**二选一**：
  要么两边都摘（变量不再写、CSS 也不再读），要么都不动——**不许留一条写进去却没人读的通道**。
- **字号 / 行高 / 字重 / ligatures 继续跟随宿主**（`--fleet-font-size` / `--fleet-line-height` / `--fleet-font-weight` / `--fleet-ligatures` 一律保留）——
  `FLEET-CONSOLE-DESIGN.md:243` 授权的正是字号这条，**不许顺手删**。
- `.mono` / `.mini.mono` / `.diff` / `.event-time` 保留 `var(--orca-font-mono)`（`board-css.ts:41/102/136/137` 已就位）。
- **不许**在卡片或某个子容器上再盖一层字体：`board-css.ts:84-87` 的 F-711 注释已点名「要修的是那条通道，不在卡片上再盖一层字体」——本单落地后**必须把那条注释从「只登记不改」改成已落地**（不许留一条说谎的注释）。
  同理 `board-css.ts` 文件头第 5-7 行写着「`--fleet-*` 根节点变量由 **board.tsx 的 applyTypography** 写入」——写入点早已搬到 `board-rerender-guard.ts`，**这条指路必须一并订正**。
- 落地前先取一次**真机** `getComputedStyle('.fleet-board').fontFamily`（**取不到就照实写「判不了」**），改完再取一次，两次读数都进回执。
  离线 harness 的 `Geist, …` 读数**不许拿来当证据**（harness 自带 `--orca-font-sans`）。

### 1.2 B-2 板面侧：状态色改为从共享单点派生

- **新建** `shared/status-colors.mjs`，导出 `STATUS_HEX`，取值与 `mockups/fleet-map.html:36-41` **逐字一致**：
  `running '#facc15'` / `pending_approval '#f97316'` / `paused '#f97316'` / `wait_review '#60a5fa'` /
  `queued '#737373'` / `failed '#e40014'` / `done '#16a34a'`。
  同时导出 `STATUS_TONES`（面板侧用的 orca `Tone` 映射，**本单只导出、不消费**——消费在 F-759；
  口径：`.orca/types/orca/index.d.ts:193` 的 `Tone = 'neutral'|'accent'|'success'|'warning'|'danger'` **只有五个、没有蓝也没有黄**，
  所以面板侧无法与基准同色；本单只需把表建好并在注释里写明这条宿主限制）。
- `board-css.ts` 用**模板插值**从 `STATUS_HEX` 取色（`BOARD_CSS` 本来就是模板字符串），**板面 CSS 里不许再出现第二份状态色字面量**。
  `board-status-styles.ts` 的 `pillClass` / `dotClass` **类名映射一个字不改**（只改 CSS 里的色值）。
- 判据：板面渲染出的 `wait_review` 必须是 `#60a5fa` 族（`--ink-review` 用它做 color-mix 基色、`.d-review` 直接用它），**不许再是 emerald**；
  `queued` 必须是 `#737373` 族（**不许再是 `--orca-muted-foreground` 的 `#acacac`**）；`done` 保持 `#16a34a`；`paused` 保持 `#f97316`。
- **新增守卫**：把 `board.test.tsx:4216` 那条 F-722「树配色走宿主 token，裸色只剩语义状态色」的口径**扩到板面 CSS**——
  断言 `BOARD_CSS` 里除 `--orca-*` 回退值与白名单语义色外，**不出现任何裸状态色字面量**。新用例落 `editor/board-css.test.tsx`（余量充足），
  **不许**加进 `board.test.tsx`（那格余量由 F-755 占用）。
- `board-css.ts` 文件头「从 board.tsx 逐字节搬来、一条规则都没动」那条注释**必须更新**（本单会打破它），**不许留说谎的注释**。

### 1.3 层级 / 灰阶 / 洞察带

- **M-1**：`.card-title` 回 `--orca-muted-foreground`（默认灰），`.card-title.unseen` 同时 `font-weight:600` + `color:var(--orca-foreground)`。
- **M-2**：`.card-body` 改用已有 `--ink-body`（88%），与 `.mini`（muted）拉开两档；**不许**新造第三个灰阶变量。
- **M-3**：`.insight-summary` 改 `display:flex;flex-wrap:wrap;gap:4px 14px`；label 与 reading 之间补可见分隔（`·` 或 gap）。
  **不改任何读数口径**，只改排版。`board-insight-band.ts` 余 0 行 ⇒ 先腾行或照实报。

### 1.4 结构类

- **m-1**：分支名移回 `.card-foot` 左侧（chips 行只留状态/底座/徽标），`elapsed` 的右推改成类（顺手消掉 D-4 的内联 style）。
- **m-4**：`智能派发` 移到 primary 之前，主按钮落在末位；`.meter-bar` 宽度回 64px；**工具栏补一颗「全部重检」**，
  **调用既有 `refresh()`**，**不许另起取数通道**，**不许**与 F-755 的退避重试（`createSnapshotRetry`）打架
  （若手动重拉没有复位入口，**照实报**，不要自己加第二套状态）。
- **m-5**：`.lane-hint` 不再 `margin:auto` 垂直居中；空态横幅与 lane 提示**去重**（二选一）；横幅里的按钮降为 `.btn`（不再与工具栏那颗同权重）。
  **只动 `ready` 且 `tasks.length === 0` 的真·空库渲染**（闸在 `board.tsx:1974`），**一个字都不许碰 F-755 新加的 loading / error 态**。
- **m-6**：横幅改 `--orca-card` 或加左侧 `--ink-attention` 色条，与 `.insights` / `.lane` 拉开层次。
- **M-8（板面侧）**：去掉 `.tree-canvas-wrap` 的 `border` / `border-radius`（保留 `flex:1;min-height:0;overflow:hidden` 作布局壳）；
  `.tree-stage` 那一侧**不动**（归 F-760）。

### 1.5 token 收敛

- **D-1**：`#e40014` → `var(--orca-destructive,#e40014)`（`board-css.ts:22/27/32/96`）。
- **D-2**：`--focus-ring` → `var(--orca-ring, …)`（`:36`）。
- **D-3**：删 `board-css.ts:192` 的死规则 `.tree-canvas-wrap canvas{…}`。
- **D-4**：`board.tsx:770` 的内联 style 改类；`:850` 保留。

### 1.6 白名单格子（除此之外一格都不许多动）

`editor/board.tsx`、`editor/board.test.tsx`（**仅当**必须改既有断言时，且余量由 F-755 占用——优先不改）、
`editor/board-css.ts`、`editor/board-css.test.tsx`、`editor/board-insight-band.ts`、`editor/board-insight-band.test.ts`、
`editor/board-status-styles.ts`（**仅当**必须改类名映射时；若改了必须在回执里说明理由）、
`editor/board-rerender-guard.ts`（**仅限 §1.1 那一处字族通道，且只许删行/改行**）、
`editor/size-budget.test.ts`（只许下调额度行）、`editor/protocol.d.ts`（**仅当**类型必须跟着变）、
**新建** `shared/status-colors.mjs`、`shared/status-colors.test.mjs`。

**夹具不许抄第二份**：要用 `board-css.test.tsx` / `board-insight-band.test.ts` 里的挂载夹具，就从原文件 `export` 出来复用。

## 2. 非目标

- 不动**项目树渲染器**（`editor/board-tree-dom*.ts`）——M-4/M-5/M-6/M-7/m-7/m-8/m-9/m-11 与 M-8 的 `.tree-stage` 那一半全归 F-760。
- 不动 `src/**`（面板）——B-2 的面板侧、M-9、m-10 归 F-759。
- 不动 F-755 新建的 `editor/board-frame-phase.ts` 及其测试；`editor/board-rerender-guard.ts` **只许 §1.1 那一处**（其余判据、摘要、滚动保留一字不动）。
- **不回退 F-754** 的 `applyPushFrame` 判据（`truncated === true` 只触发重拉）；不动 `emitMetric` / `reportFirstFrameOnce` 的口径与后台闸。
- 不改任何计数 / 筛选 / 协议面；不新增请求面（权威尺仍是 `Object.keys(REQUESTS).length = 16`）。
- 不动 `shared/fleet-protocol.mjs`、`shared/fleet-core.mjs`。
- **不做**设计稿没覆盖的那 11 项（洞察带存在性、空态存在性、视图切换、`paused` 的独立基准、浅色主题基准……）——本单只修「实现自身跑偏」。
- **不做**抽屉（drawer）那条「标题压住关闭按钮」——归 F-760 一族，本单不碰。

## 3. 交付

分段提交，各自可独立回退（建议四笔）：

1. `fix(F-757): 板面字体族不再被宿主等宽栈覆盖`
2. `feat(F-757): 状态色提为共享单点 shared/status-colors.mjs，板面待审回基准蓝、排队回基准灰`
3. `fix(F-757): 卡片标题层级与正文灰阶回基准 + 洞察带折叠态分隔`
4. `fix(F-757): 工具栏次序与全部重检入口 + 空态去重 + token 收敛`

回执要含：每条发现的**改前 / 改后原文**（带文件与行号）、`getComputedStyle('.fleet-board').fontFamily` 的**两次真机读数**
（取不到就写「判不了」，**不许编**，也不许拿 harness 的 `Geist, …` 充数）、`shared/status-colors.mjs` 的完整键表、
`board.tsx` 行数与 `size-budget.test.ts` 那一行的改前改后原文、`board-insight-band.ts` 若超 400 行的**照实报差几行**、
四闸退出码与汇总行原文（**vitest 基线 = 70 文件 / 2455 用例**（2026-12-17 实测 `RC=0`），本单新建 `shared/status-colors.test.mjs` ⇒ 文件数 71；
用例数 = `2455 + 本单新增` 且 `skipped=0`）。

**别在回执里预测任何刀的影响面**——预测由评审侧来写、来打脸；你只报实测。

## 4. 验收

四闸（评审侧在**合并后的干净主线**上重跑；命令与 cwd 写死）：

| 闸 | 口径 | 期望 |
| --- | --- | --- |
| vitest | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console` | `RC=0`；`Tests` 行无 skipped |
| oxlint | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | `RC=0`，0 warnings / 0 errors，**15 rules**（漏了 `--config` 会吃根 `.oxlintrc.json` 的 172 规则报 1602 错） |
| 格式权威 | 提交态 LF blob 逐格 `oxfmt --check`（动过的生产格 + 全部测试格） | 每格 `exit=0`（工作树可能被 git 转成 CRLF，判格式只认提交态 blob） |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console` | 0 字节 |

行为验收（**必须有自动化证据，不接受「我看过」**）：

- B-1：`BOARD_CSS` 里**不再出现** `--fleet-font-family` 的字族消费，且根节点**不再写**这个变量（两边自洽）；`.mono`/`.diff`/`.event-time` 仍是 `var(--orca-font-mono)`。
- B-2：`BOARD_CSS` 里 `wait_review` 的色值来自 `STATUS_HEX.wait_review`（`#60a5fa`）、`queued` 来自 `STATUS_HEX.queued`（`#737373`），
  `done` 仍是 `#16a34a`，`paused` 仍是 `#f97316`；板面 CSS 的裸状态色守卫用例绿。
- M-1/M-2：`.card-title` 是 muted、`.unseen` 同时 600 + foreground；`.card-body` 用 `--ink-body`。
- M-3：`.insight-summary` 是 flex 容器且有非零 gap；读数口径一字未变（用既有断言对拍）。
- m-4：主按钮在末位；「全部重检」点击后**确实触发一次 `refresh()`**（用请求计数钉，别用「看起来刷新了」）。
- m-5：空库时横幅与 lane 提示不再重复、只剩一颗主 CTA；**F-755 的 loading / error 态用例不许跟着红**。
- M-8：`.tree-canvas-wrap` 不再有 border / border-radius。

反查刀（**评审侧亲跑，全量 vitest**；每刀只允许点名目标用例红，连带红照实全数列进台账）：

| 刀 | 注入 | 必须红 |
| --- | --- | --- |
| K1 | 把 `board-css.ts:14` 改回 `var(--fleet-font-family,var(--orca-font-sans,…))` | B-1 那条红 |
| K2 | 把 `STATUS_HEX.wait_review` 改回 `#10b981` | B-2 那条红 |
| K3 | 在 `board-css.ts` 里再写一份裸 `#60a5fa` 字面量（不走单点） | 裸色守卫那条红 |
| K4 | `.card-title` 改回 foreground | M-1 那条红 |
| K5 | `.card-body` 改回 `--ink-note` | M-2 那条红 |
| K6 | `.insight-summary` 去掉 `display:flex` | M-3 那条红 |
| K7 | 「全部重检」按钮的 handler 改成空函数 | m-4 那条红 |
| K8 | 把 `applyPushFrame` 的 `truncated` 判据改回整体替换 | F-754 的跳闪回归用例红（**红线级**，本单不许回退它） |
| K9 | 把 `.d-queued` 改回 `var(--orca-muted-foreground,#acacac)` | B-2 排队那条红 |

## 5. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；计数口径 `ls -A` = **770**）；
不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` / `check:changed` / `tc:web`；
分段提交、不用 `git add -A`、不用 `--no-verify`、不 push、不开 PR、不 force；
判红绿只认命令自身退出码（**禁止 `命令 | tail` 再看 `$?`**，命令替换同样会洗掉 `$?`）；
仓库里不留临时脚本（探针一律写到 `%LOCALAPPDATA%/Temp/fleet-review/`）；
**不许编读数**——`getComputedStyle` 取不到就写「判不了」；
仪器口径——vitest 用**绝对路径**入口 + `cwd=plugins/fleet-console`（相对路径会 MODULE_NOT_FOUND）、
oxlint 的 cwd 是**仓库根**、oxfmt 入口 `node_modules/oxfmt/bin/oxfmt`（**无 `.js` 后缀**）、格式权威只认提交态 LF blob。
**不许**为了塞代码去改别的格子的额度，也**不许**用 `//` 挤行。
