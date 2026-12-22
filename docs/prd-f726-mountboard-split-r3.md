# F-726 第 3 轮：mountBoard 再拆两块（洞察带 + 两个弹层）

状态：**已交付合入**（T-173，子智能体 210 回合耗尽，评审侧补完 §2.3.2/§2.4 与临时件清理后
`--no-ff` 合入 `0da7bf3e`，全量取证见 §5）。立项基线 tip `71e95adf`（F-727 第 3 轮收口后：主线 55 文件 / 2100 例、oxlint 110 files / 0 error / 2 warning）。
本文 13 个锚点都在这个 tip 上 `grep -nE "^  (const|function) build"` 逐条复量过（`buildNewTaskModal:1830` /
`buildDispatchModal:2245` / `insightGroup:2968` / `buildInsights:3261` …）：`editor/board.tsx` **3908 行 / 额度 3950**
（余量只有 42 行——**本轮必须净降，且合入时同笔收紧额度**，没有「先搬了再说」的空间）。

## 1. 实测背景（每条都请自己复核，别照抄）

第 2 轮已把 `buildRunChainBlock` 与 token 弹层搬出去（见
`prd-f726-mountboard-split-r2.md` §5）。本轮按「**闭包引用密度**」而不是按「块大小」挑目标——
第 2 轮的两块是 0 引用与 9 引用，这一轮刻意往上加档，把 `(snapshot, deps)` 这套写法在**高耦合**
位点上验一次。现读量法 = 扫 `mountBoard` 内 2 空格缩进的 `let/const/function` 共 **135 个**绑定，
再看每个候选体引用了其中几个：

| 候选 | 行区间 | 行数 | 闭包引用数 | 引用的绑定 |
| --- | --- | --- | --- | --- |
| 洞察带 7 个 builder | `:3003-3050 / :3053-3086 / :3089-3135 / :3146-3201 / :3204-3222 / :3231-3259 / :3261-3272` | **245** | 6 个不同绑定 | `snapshot`(6) `filter`(1) `insightsOpen`(4) `openDrawer`(1) `openNewTaskModal`(1) `occupancy`(1) |
| 洞察带私有 helper | `insightGroup:2968-2972` / `insightStatRow:2985-3000` / `occupancyTitle:1533-1540` | **29** | — | 只被洞察带用（`el` 31 次 / `withTestId` 13 次是模块级工具，不算闭包） |
| `buildNewTaskModal` | `:1830-2023` | **194** | 13 | `snapshot` `filter` `modalForm` `splitPlan` `splitIndex` `modalError` `creating` `modalNote` `closeNewTaskModal` `splitRelationText` `gotoSplitItem` `submitNewTask` `render` |
| `buildDispatchModal` | `:2245-2303` | **59** | 5 | `dispatchText` `dispatchThinking` `dispatchNote` `closeDispatchModal` `submitDispatch` |
| `buildDrawer`（**本轮不做**） | `:2425-2843` | 419 | 17 | 超默认档 400，一刀切不完，见 §4 |

- 洞察带 245 + helper 29 = **274 行** → 单模块走默认档 400 有余量。
- 两个弹层 194 + 59 = **253 行** → 同上。
- 两条逐字源码 pin 仍在（`board-css.test.tsx:59`、`board-host-env.test.ts:33`），绕法照第 2 轮。
- 用例位量：`board.test.tsx` 与 `board-projection.test.ts` 都不许塞新用例，开新测试文件走默认测试档 600。
- F-718 口径不变：看板状态只存 mount 闭包、绝不持久化；搬出去的模块只能「接参数 → 返回 DOM」。

## 2. 本轮要落什么（两块，各带守卫）

### 2.1 `editor/board-insight-band.ts`

把 §1 表里洞察带 7 个 builder + 3 个私有 helper 整段搬过去，签名
`renderInsightBand(snapshot, deps)`。⚠️ **别把导出也叫 `buildInsightBand`**：`:3231-3259` 那个搬进来的
builder 本身就叫这个名字，同名会让模块里出现两个 `buildInsightBand`（要么互相遮蔽，要么给搬进来的那个
改名——改名就破 §2.3.1 的逐字哈希对拍）。带内 7 个 builder 与 2 个 helper 的名字一个都不许动。：`snapshot` = `{ board, occupancy, insightsOpen, … }` 只读快照
（每渲染现取现传），`deps` = `{ openDrawer, openNewTaskModal, toggleInsights, … }`。
**`toggleInsights` 与 `insightsOpen` 的持有者必须留在 `board.tsx` 闭包**——折叠是呈现不是筛选，
但它是状态，搬出去就违 F-718。helper 的归属已现读定死（别自己再判）：
`insightGroup`（6 处引用全在带内）与 `insightStatRow`（4 处全在带内）**跟着搬**；
`occupancyTitle`（`1533-1540`）**留在 board.tsx**——它还服务于 `buildToolbar:1592`
（`meter.setAttribute('title', occupancyTitle(board))`，那一行一字不动），洞察带需要它就把结果
塞进 `snapshot`。它是 `(board) => string` 的纯函数，两条路都通，但**不许复制出第二份**。

### 2.2 `editor/board-task-modals.ts`

`buildNewTaskModal` 与 `buildDispatchModal` 搬成 `(snapshot, deps)` 两个纯渲染函数。写法照第 2 轮
`board-token-modal.ts`：**快照与 deps 用解构写进形参，函数体保持逐字**，只在真正需要回写的地方留
一条接缝（如 `newTaskDraft = x` → `setNewTaskDraft(x)` 这种，接缝要在报告里逐条点名）。
校验/提交/幂等键相关的一切（`submitNewTask`、`fleet.createTask` 的入参组装、E1 凭据纪律）
**一律留在 board.tsx**——本单只搬 DOM 产出，不搬任何写侧。

### 2.3 守卫

1. **逐字搬运证明**：四组（洞察带 7 个 + helper 3 个 + 两个弹层）各算 sha256/规范化文本对拍，
   断言与搬前基线一致，算法沿用第 2 轮 `board-run-chain.test.ts` 的 `LOGIC` + `COPY` 双哈希。
   ⚠️ **区间口径**：第 2 轮评审侧吃过一次亏——把形参表算进区间会凭空多出几十字符的「假漂移」。
   用例里要写清楚区间从 `=>` 后第一个 `{` 起算。
2. **无状态闸**：把既有 `NEW_MODULES` 常量扩成四个文件（`board-run-chain.ts`、`board-token-modal.ts`、
   `board-insight-band.ts`、`board-task-modals.ts`），断言剥注释后无模块级 `let`/`var`、无
   `setTimeout`/`setInterval`、无 storage 读写、不 import `./board`。**必须真会红**（§4.3 变异验它）。
3. **DOM 平价**：新建 `editor/board-insight-band.test.ts`（覆盖折叠/展开两态 + 五格读数逐字）与
   `editor/board-task-modals.test.ts`（新任务弹层至少覆盖 初始/校验失败/拆分计划三档，
   派发弹层覆盖 空文本/思考中/可提交三档），全部从 `mountBoard` 真入口 + `makeFakeFrameOrca` 驱动。

### 2.4 体积同笔收紧

board.tsx 净降之后，把 `LINE_BUDGETS['editor/board.tsx']` 从 3950 下调到「实测向上取整到 50」。
新模块不许加表项（两个都 ≤400 走默认档）。

## 3. 硬边界（越界即整单退回）

1. **只动 `plugins/fleet-console/editor/**`**。落库时若主线另有单在飞，必须点名它的目录面并写死互斥。
2. `shared/**` 零改动：协议面仍是 16 请求 + 1 事件。本单**不得新增/修改任何派发语义**——
   `buildNewTaskModal` 里的表单字段、幂等键、`pending_approval` 门控提示全部原样，
   尤其不许「顺手」给草案加 `model` 键或绕过入参校验。
3. 两条逐字源码 pin 零改动；`mountBoard` 的单返回闭包契约零改动；board.tsx 不得引入 JSX。
4. 新模块必须复用既有 DOM 工具（`el` / `withTestId`，先例 `board-tree-dom-layout.ts`），
   不得另造一套，也不得把 `el` 复制粘贴过去——照第 2 轮 `board-token-modal.ts:12` 的写法
从 `./board-tree-dom-layout` import `el` 与 `withTestId`（这两个是模块级工具，不计入闭包引用数）。
5. `size-budget.test.ts` 只准改 `editor/board.tsx` 那一行，且**只准变严**；默认档 400/600 一字不动。
6. 不碰 `fleet.db`、不读不写凭据、不 push、不建 PR、禁 `git add -A`、禁 `--no-verify`。

## 4. 验收（子智能体自证）

1. 套件在 `plugins/fleet-console` 目录跑 `node ../../node_modules/vitest/vitest.mjs run`；
   基线以**你开工时主线 tip 的实测**为准，报文件数/用例数与增量，用例数不得下降。
2. oxlint 仓库根跑（config 同前），0 error、warning 不新增，**不加 `--deny-warnings`**。
3. 报数表：board.tsx 搬前/搬后、四个新模块与新测试文件行数、预算表那一行的 diff、
   以及「board.tsx 里还残留几个 `build*`」。
4. 变异自证两条并附红灯数：(a) 改一位 sha 期望 → 逐字搬运用例必须红；
   (b) 往任一新模块加一个模块级 `let` → 无状态闸必须红。跑完 `git checkout --` 还原并核 status 干净。
5. 分段提交：§2.1 一笔、§2.2 一笔、§2.3 守卫一笔、§2.4 预算一笔；禁 `git add -A`，逐笔列 sha + 标题。
6. `buildDrawer`（419 行）与 `buildToolbar`（166 行）**本轮不做**，留给第 4 轮——它 17 个闭包引用、
   又超默认档，必须单独切两刀再搬；本轮若顺手动它，就是拿一个单子赌两次拆分。
7. 真机对账与合入归评审侧。报告末尾列「你发现但没做的事」，特别是任何你觉得本文口径可疑的位点。

## 5. 交付与评审侧取证（T-173，2026-12-13 08:5xZ）

**这单没走完**：子智能体跑到 **210 回合耗尽**被转 `failed`（`transition running→failed
reason=agent_error` 08:37:38Z，随后 08:37:40Z `salvage trigger:turn_exhaustion outcome:committed`），
抢救提交 `c2d032b0` 把当时工作树里**所有**未提交内容一次扫进版本库——里面有真交付（两个新测试文件
421 / 610 行），也有它自己的临时脚手架（`editor/f726dump.test.tsx` 279 行 + `plugins/fleet-console/.f726-{band,cut,hash,modals,scan}.mjs` 五个点开头脚本）。
**所以「有抢救提交」不等于「可合」**：抢救面按定义不做判据筛选，评审侧必须逐文件点名。

已落地的部分是真的：`3642c395`（§2.1 洞察带七个 builder + 两个 helper → `board-insight-band.ts`）
与 `177bd92c`（§2.2 两个弹层 → `board-task-modals.ts`），board.tsx **3908 → 3370（−538）**。
差的是 §2.3.2（`NEW_MODULES` 仍只列两文件，本单两个新模块没进无状态闸）、§2.4（额度还写 3950）、
以及三条红灯：`f726dump.test.tsx` 自己就红、`board-task-modals.test.ts` **610 行超默认测试档 600**、
它那条 F-718 pin 断言 `board.tsx` 含 `'let dispatchNote ='` 而真实声明是
`let dispatchNote: string | null = null`（**测试写错，不是实现越界**——九个弹层状态声明
base 与分支逐字相同，只整体位移 22 行，`git show` 对拍过）。

评审侧补完四笔：`c2f1059e` 清临时件（只删这 6 个，显式路径）、`5357b379` 修 pin + 把八个字段对象
收成单行（610 → 554，`strip(空白+逗号)` 后与改前**逐字符相等**，一条断言都没少）、
`adf7595a` 把 `NEW_MODULES` 扩到四文件、`3cb5ceda` 额度 3950 → **3400**（实测 3370 向上取整到 50）。
`--no-ff` 合入 `0da7bf3e`，主线 **57 文件 / 2118 例**、oxlint **114 files / 0 error / 2 warning**。

**变异三条全咬住**（baseline 三文件 26 例先绿，跑完还原且 `git status` 空）：

| 变异 | 结果 |
| --- | --- |
| (a) 洞察带 sha 期望首位 hex 翻一位 | 红 1 例：「九段函数体逐字相等：LOGIC 与 COPY 两条哈希都对得上搬前基线」 |
| (b) `export let __mutDrift = 0` **追加到模块末尾** | 两个新模块**各红 1 例**：「四个新模块剥注释后：无模块级 let/var…」 |
| (c) 搬出去的 builder 里给一句中文文案拖一个 `·变异` | 红 3 例（折叠态五格 / 展开态行读数 / 双哈希）——COPY 哈希连呈现层一起守 |

⚠️ (b) 第一版我把注入点写成「第一个换行之后」，落进了文件头的块注释里，`stripComments` 一剥就没了，
闸**正确地没红**——这是变异脚本自己的假阴性，不是闸失效。注入模块级绑定要落在注释外（追加到文件末尾最稳）。

** occupancyTitle 只有一份**：定义仍在 `board.tsx:1511`，`board-insight-band.ts` 里 `includes('const occupancyTitle =')`
为 false、只经 `occupancyTitle(board)` 走 deps 现取现传；`buildToolbar` 那行 meter title 一字未动。
board.tsx 残留 `build*` **5 个**（`buildCard` / `occupancyTitle` 邻近的 `buildToolbar` / `buildEmptyBanner` /
`buildBoardArea` / `buildDrawer`），其中 `buildDrawer` 419 行 17 个闭包引用是第 4 轮唯一的大件。

**派发口径要改**：本轮 maxTurns 给到 210 仍耗尽——527 行的逐字搬家 + 四件守卫，210 回合不够。
下一轮要么把 §2.1/§2.2 拆成两单，要么一次只做一块并把守卫写进同一笔。**别指望抢救提交替子智能体收尾**。
