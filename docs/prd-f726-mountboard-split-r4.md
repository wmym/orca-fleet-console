# F-726 第 4 轮：先拆 board.tsx 的 0-indent 纯函数层（事件文案族 + 卡片动作族）

状态：**已交付合入 `e0f90337`**（T-174 一单到底，123/260 回合收口 `wait_review`，未触发抢救）。
立项基线 tip `8b392b44`（F-726 第 3 轮合入 `0da7bf3e` 之后：主线 **57 文件 / 2118 例**、
oxlint **114 files / 0 error / 2 warning**、`editor/board.tsx` **3370 行 / 额度 3400**）。
本文所有锚点都在这个 tip 上现读量过（量法与脚本见 §1 末尾），但**你仍要自己复量一遍再动手**——
第 3 轮的经验是「子智能体报的函数位点可信，判据与阻塞必须自己 grep」，反过来也一样。

## 1. 实测背景：本轮为什么改顺序（这条最重要，请读到最后）

第 3 轮 §4.6 写的是「第 4 轮搬 `buildDrawer`（419 行）与 `buildToolbar`（166 行），必须单独切两刀再搬」。
现读之后**否决那个顺序**：抽屉现在搬不动，不是因为 419 行太大，而是因为它的依赖里有一整层
`board.tsx` 的模块级纯函数，而那层**不许 import**（无状态闸 `board-run-chain.test.ts:326` 断言新模块
不得 `from './board'`）。现读证据：

- `mountBoard` 占 `1156-3362` = **2207 行**，内部 2 空格缩进绑定 **124 个**。
- 剩余 `build*` 五个（本轮一个都不搬）：`buildCard:1347-1505`（159 行 / 8 个闭包引用）、
  `buildToolbar:1520-1685`（166 / 13）、`buildDrawer:2143-2561`（**419 / 17**）、
  `buildEmptyBanner:2564-2576`（13 / 1）、`buildBoardArea:2685-2737`（53 / 8）。
- `buildDrawer` 除 17 个闭包引用外，还引用 **10 个 board.tsx 的 0-indent 模块级函数**，按段分布
  （我把 419 行按段拆开量的，`head 2143-2262 / evidence 2264-2471 / footer 2473-2561`）：
  head 段 `failToneOf:345` `pillClass:350`；evidence 段 `BOARD_RECYCLABLE_STATUSES:295`
  `copyToClipboard:301` `eventLineText:542` `buildEventRow:586` `RUN_WINDOW_EVENTS:863`
  `runGroupsOf:915` `shortSessionId:972` `buildRunAnchorRow:980`；footer 段 `cardActionsFor:658`
  `cardTerminal:733`。
- 抽屉的四个呈现段（事件流 / 轮次 / 为什么 / diff / 回收区）彼此只共享 `fragment`、`drawer`、`body`
  三个 DOM 节点和 `task` 形参，段与段之间**没有变量耦合**（`stat` 与 `head` 在 2388/2389 的「复用」
  是 `diffHead` / `diffStat` 的同名误匹配，已逐行看过）。所以「切两刀」的切口是干净的——但切口
  不是本轮的活，本轮要清的是**依赖面**。

结论：把 10 个纯函数逐个塞进抽屉的 `deps` 是错的——它们与闭包状态毫无关系，塞进去等于把
「无状态」做成「注入」，还会让第 5 轮的 deps 表膨胀到 27 项、每个新调用点都要接线。**先按族把这层
搬出去（零 deps、零快照、只加 import），第 5 轮再搬抽屉与工具栏**，那时它们的依赖已经是可 import
的模块，`renderDrawer` 的签名只剩真正的闭包状态。

board.tsx 的 0-indent 层实测共 **65 个声明**、`192-1155` 约 **963 行**（占文件 29%）。分族行数
（每个符号按「前置 doc 注释 + 声明 + 体」计，量法见本节末）：

| 族 | 成员（区间 = 文档注释起 → 体末；声明行比区间起点晚几行，别照抄） | 合计 | 本轮 |
| --- | --- | --- | --- |
| **A 事件文案** | `EVENT_KIND_LABELS:420-465` `LANE_EMPTY_HINTS:465-474` `humanPhrase:474-486` `splitEventLine:486-510` `cardBodyText:510-533` `eventLineText:533-555` `detailBody:555-562` `eventRowText:562-585` `buildEventRow:585-619` | **208** | ✅ §2.1 |
| **B 卡片动作** | `CardActionSpec:256-269` `BOARD_RECYCLABLE_STATUSES:290-297` `CANCELLABLE_STATUSES:619-641` `CANCEL_ACTION:641-650` `SALVAGE_ACTION:650-657` `cardActionsFor:658-724` `awaitsOperator:724-732` `cardTerminal:732-745` | **152** | ✅ §2.2 |
| C 轮次归并 | `RUN_WINDOW_EVENTS:858` `RunSessionState:866` `RunGroup:869` `RUN_SESSION_TEXT:890` `runGroupsOf:915-969` `shortSessionId:972` `buildRunAnchorRow:980-994` | 145 | ❌ 留第 5 轮 |
| D 分色 | `FailTone:343` `failToneOf:345` `pillClass:350` `dotClass:369` `tintClass:388` `kindTierPillClass:411` | 90 | ❌ 留第 5 轮 |

- **A 族的外部依赖清单（现读，全部本来就可 import，搬过去不新增任何耦合）**：
  `./board-host-env` 的 `stripHostEnvNoise` / `MACHINE_TOKEN_RE` / `HOST_ENV_REDACTION`（见
  `detailBody:556-560` 与 `eventLineText:547`）、`./board-projection.mjs` 的 `eventReasonInfo`
  （`eventRowText:578` `buildEventRow:604`）、`./board-run-chain` 的 `eventTimeText`（`buildEventRow:594`）、
  `./board-tree-dom-layout` 的 `el` / `withTestId`。**B 族除全局环境类型外什么都不需要**——
  `cardActionsFor:658-722` 的函数体里只有 `CardActionSpec` / `CANCELLABLE_STATUSES` / `CANCEL_ACTION` /
  `SALVAGE_ACTION` 四个同族符号。
- ⚠️ **`copyToClipboard:301-314` 含 `setTimeout`**（正文里那句 1600ms 复位）。无状态闸
  （`board-run-chain.test.ts:334-337`）见到定时器就红，所以它**本轮不许进任何一个新模块**，留在
  `board.tsx`；第 5 轮抽屉要用它就走 deps 注入。**别为了「让它进表」去改闸的判据**——那条断言
  是 F-718 的执法点。
- 名字冲突已扫过：`editor/` 下除 board.tsx 外没有任何模块声明这 17 个名字，搬过去不会长出第二份。
- 测试面：`board-run.test.tsx:17` 与 `board-session.test.tsx:26` 从 `'./board'` 导入
  `runGroupsOf` / `RUN_WINDOW_EVENTS`——本轮不动 C 族，不受影响；A/B 全是私有符号、无测试直接导入。
  `board.test.tsx:2187` 对 `BOARD_RECYCLABLE_STATUSES` 是**行为对拍**（点卡片看 `cleanup` 区出没出），
  不是源码文本断言，搬动不破。
- 两条既有逐字源码 pin（`board-css.test.tsx:59`、`board-host-env.test.ts:33`）与本轮无交集，一字不动；
  `export * from './board-host-env'`（`board.tsx:181`）也不动——`board-host-env.test.ts:34` 钉着它。
- 现读量法（要复核就照这个来）：0-indent 声明行 → 向后找下一个 0-indent 声明，回退掉空行与属于
  下一条声明的 doc 块，得到「文档 + 体」区间；符号引用计数用 `grep -c "\bNAME\b"`（**含定义行**）。

## 2. 本轮要落什么（两块，守卫写进同一笔，别再留到最后）

第 3 轮就是栽在「§2 搬完、§2.3 守卫和 §2.4 预算没跑完就回合耗尽」。所以本轮把顺序改成
**每块自带守卫**：§2.1 那一笔里就要含 A 族的逐字哈希用例 + 无状态闸名单 + 预算不动；§2.2 同理。
预算那笔（§2.3.4）单独留最后一笔可以，但它只有改一行的量。

### 2.1 `editor/board-event-text.ts`（A 族，逐字）

A 族 9 个成员整族搬，**函数名一个都不许改**（改名就破 §2.3.1 的哈希对拍），函数体连 doc 注释一起
逐字位移，缩进层级不变（它们在 board.tsx 里本来就是 0-indent，搬过去还是 0-indent，所以
**函数体一个字节都不必改**——这点比第 3 轮的闭包段更硬，哈希应当完全对得上）。
只导出 `board.tsx` 真正消费的符号；族内互调（`cardBodyText→humanPhrase/splitEventLine`、
`eventLineText→splitEventLine/detailBody`、`eventRowText→detailBody`、`buildEventRow→eventRowText`）
留在模块内部，**不要为了少写 import 就把内部件也 export 出去**。
`board.tsx` 原位置删干净、只留 import；不许留一行「已搬走」的占位注释。

### 2.2 `editor/board-card-actions.ts`（B 族，逐字）

B 族 8 个成员整族搬，`CardActionSpec` 跟着搬并 export（`board.tsx` 的动作渲染处有类型标注要用）。
两条明确不动：
- `copyToClipboard` 留 board.tsx（理由见 §1 的 ⚠️）。
- `CancelScope:270` 留 board.tsx——它只服务 `armedCancel` 这个 mount 闭包状态（F-718：那是状态，
  不是判定）。`DiffViewState:276` / `CleanupViewState:285` 同理留在原处。
搬完后 `BOARD_RECYCLABLE_STATUSES` 的三方同源关系（`board.test.tsx:2187`）必须仍然绿——它是行为断言，
只要抽屉还从同一处读名单就成立，**不许改判据、也不许在两个模块里各留一份**。

### 2.3 守卫

1. **逐字搬运证明**：A 族 9 个 + B 族 8 个 = **17 条**函数体断言，每个符号一条，算法沿用
   `board-run-chain.test.ts` 的 `LOGIC`（掐掉全部空白）+ `COPY`（字符串与模板字面量原样逐行拼接）
   双哈希，工具函数直接照抄 `functionBody` / `stripSpace` / `stringLiterals`（`:373-399`）。
   ⚠️ 第 3 轮评审侧吃过亏的区间口径：**区间从签名后第一个 `{` 起算**，形参表不进哈希。
   基线哈希在**你开工时的 base** 上自己算，本文不给你任何数字；断言里连 `LOGIC_CHARS` 一起写死，
   这样「搬家时顺手改了排版」不会红、改了逻辑必红。
2. **无状态闸**：把 `board-run-chain.test.ts:326` 的 `NEW_MODULES` 从四个扩到**六个**
   （`board-run-chain.ts`、`board-token-modal.ts`、`board-insight-band.ts`、`board-task-modals.ts`、
   `board-event-text.ts`、`board-card-actions.ts`），用例标题里的计数同步改。断言本体一个字不改
   （剥注释后无模块级 `let`/`var`、无定时器、无 storage 读写、不碰 secrets、不 import `./board`）。
3. **呈现平价**：新建 `editor/board-event-text.test.ts` 与 `editor/board-card-actions.test.ts`。
   前者至少覆盖：D64 的两条边界（卡片面空 text 隐行 vs 明细面只留标签）、未登记 kind 原样显示、
   `MACHINE_TOKEN_RE` 命中走标签表、宿主环境泄露全被剔掉时的占位文案、`buildEventRow` 的时间 + msg +
   reason-tag（含 `title` 的 `actor` 有无两种拼法）；后者至少覆盖：六个状态各自的动作序列**逐字**
   （approve/reject、pause/inject、resume/answer、salvage/retry/retry-answer、pass/reject/salvage、
   queued 只有 cancel）、`opensDrawer`/`twoStep` 标记位、`awaitsOperator` 与 `cardTerminal` 的假值分支。
   两个新测试文件都走默认测试档 **600**，不许超（第 3 轮那个 610 行的文件就是被评审侧压回来的）。
4. **体积同笔收紧**：board.tsx 净降后把 `size-budget.test.ts:35` 的 `'editor/board.tsx'` 从 **3400**
   下调到「实测向上取整到 50」（预期 3370 → 约 **3010**，落到 **3050**）。
   两个新模块走默认档 400，**不许给它们加表项**。

## 3. 硬边界（越界即整单退回）

1. **只动这 7 个文件**，逐一点名：`editor/board.tsx`、新建 `editor/board-event-text.ts`、
   新建 `editor/board-card-actions.ts`、新建 `editor/board-event-text.test.ts`、
   新建 `editor/board-card-actions.test.ts`、`editor/board-run-chain.test.ts`（只准改 `NEW_MODULES`
   那一行与它的用例标题）、`editor/size-budget.test.ts`（只准改 `editor/board.tsx` 那一行，且只准变严）。
   临时脚手架一律写到仓库外，别留在 `plugins/fleet-console/` 里（第 3 轮的抢救提交扫进过 5 个
   `.f726-*.mjs` 与 1 个自己就红的 `f726dump.test.tsx`，评审侧专门清了一笔）。
2. `shared/**` 零改动：协议面仍是 **16 请求 + 1 事件**。本轮是纯搬家，
   **用户可见文案一个字节都不许多也不许少**——改文案即退回（动作标签、占位、泄露提示全部原样）。
3. 两条既有逐字源码 pin 零改动；`mountBoard` 的单返回闭包契约零改动；board.tsx 不得引入 JSX
   （editor frame 零 bare import 的约束见文件头，只有 `orca/frame` 的 type import 例外）。
4. 默认档 400 / 600 一字不动；`git cherry` 之外别看 `--merged`；不碰 `fleet.db`、不读不写凭据、
   不 push、不建 PR、禁 `git add -A`、禁 `--no-verify`。
5. 本轮不碰任何 `build*`（残留数应仍是 **5**），也不碰 C/D 两族——顺手多搬一族就是拿一单赌两轮。

## 4. 验收（子智能体自证）

1. 套件在 `plugins/fleet-console` 目录跑 `node ../../node_modules/vitest/vitest.mjs run`；
   基线以**你开工时主线 tip 的实测**为准（立项时 57 文件 / 2118 例），报文件数/用例数与增量，
   用例数不得下降。⚠️ 抓输出前先剥 ANSI 码，否则 `^(Tests|Test Files)` 一行都匹配不上。
2. oxlint 在**仓库根**跑（config 同前），0 error、warning 不新增、**不加 `--deny-warnings`**；
   现读 114 files，本轮净 +2 源文件 +2 测试文件 → 预期 118，报实测。
3. 报数表：board.tsx 搬前/搬后、两个新模块与两个新测试文件的行数、预算表那一行的 diff、
   board.tsx 的 0-indent 声明数（65 → 应为 48）、`build*` 残留数（应仍为 5）。
4. 变异自证两条并附红灯数：(a) 任一族里挑一个符号的 sha 期望翻一位 hex → 逐字用例必须红；
   (b) 往任一的新模块**文件末尾**追加一行 `export let __drift = 0` → 无状态闸必须红
   （第 3 轮的教训：注入点落进文件头块注释里会被 `stripComments` 剥掉，闸正确地不红，那是变异脚本的
   假阴性）。跑完 `git checkout --` 还原并核 `git status` 干净。
5. 分段提交：§2.1 一笔（含 A 族守卫）、§2.2 一笔（含 B 族守卫）、§2.3.2 无状态闸一笔（若没并进前两笔）、
   §2.3.4 预算一笔；逐笔列 sha + 标题，禁 `git add -A`。
6. C 族（145 行）与 D 族（90 行）**本轮不做**，留第 5 轮；第 5 轮 = C + D 搬完，然后才轮到
   `buildDrawer`（419 / 17）与 `buildToolbar`（166 / 13）。
7. 真机对账与合入归评审侧。报告末尾列「你发现但没做的事」，特别是任何你觉得本文口径可疑的位点——
   第 3 轮 §1 的表就漏了 `f726dump` 那类临时件的归属，你若发现本文哪条锚点对不上，**照实说**。

## 5. 落地回填（评审侧现读，合入 `e0f90337`）

子智能体六笔提交全部自洽，评审侧**一笔没补**——本文 §1 的重排与 §4 的尺寸（260 回合 / 守卫同笔）是对的。

- `31da7cc2` §2.1 A 族九成员 → `editor/board-event-text.ts`（215 行）；`586d4d11` §2.2 B 族八成员 →
  `editor/board-card-actions.ts`（152 行）；`3e8c20c5` §2.3.4 额度 3400→3050；`d48191ee` §2.3.3 只补
  新测试里 `needsYou` 的 `kind` 判别位（它自己起 tsc 探针查出的 fixture 形状错，不是搬家带出来的）；
  `e4017f9a` 订正文件头对 export 面的描述；`1e66c5e5` §2.3 把两条「board.tsx 只剩 import」的裸名正则
  改成钉 **import 绑定清单**——正是本文第 3 轮那条假红教训的正解。
- 实测：board.tsx 3370→**3033**，0-indent 声明 65→**48**（与 §4 报数表的期望值一致），`build*` 残留 **5**，
  `mountBoard` 822-3025 共 **2204 行**（本轮不动闭包，符合设计）。
- 评审侧独立核对（不信自报）：17 段整块文本从 `99a14759` 切出后在 HEAD 的 `editor/` 里精确子串查找，
  **17/17 逐字命中**，8 段唯一差异是声明行加 `export`；套件 **59 文件 / 2160 例**全绿；oxlint
  **118 文件 / 0 error / 2 warning**；变异 5 笔分别点亮 LOGIC 哈希、COPY 哈希、无状态闸（模块级 `let`）、
  无状态闸（`setTimeout`）、绑定清单 pin + `board.test.tsx`。
- **第 5 轮的目标位**（本文 §1 的族表只写「留第 5 轮」、没定文件名，在这里定下来）：C 族 145 行**并入既有
  `editor/board-run-chain.ts`**，不开新模块——同语义族（轮次 / 决策链）、该文件已 import
  `el` / `withTestId`（正好是 `buildRunAnchorRow` 唯一需要的外部符号）、且已在 `NEW_MODULES` 名单里，
  无状态闸零改动。只有 D 分色族另开 `board-status-styles.ts`。
  代价是 `board.tsx` 要加 `export { RUN_WINDOW_EVENTS, runGroupsOf } from './board-run-chain'`
  顶住 `board-run.test.tsx:17` / `board-session.test.tsx:26` 的 `from './board'`——先例就是
  `board-run-chain.ts` 头注释里写的 `SESSION_AUDIT_KINDS` 那一条。
