# F-726 第 5 轮：搬 C 轮次归并族（并入 board-run-chain.ts）与 D 分色族（新模块 board-status-styles.ts）

状态：**待派发**。立项基线 tip `5568e779`（第 4 轮 T-174 合入 `e0f90337` 之后：主线 **59 文件 / 2160 例**、
oxlint **118 files / 0 error / 2 warning**、`editor/board.tsx` **3033 行 / 额度 3050**）。
本文所有位点都在这个 tip 上现读量过（脚本 `%LOCALAPPDATA%/Temp/fleet-review/f726/cd-scope.mjs` 与
`r5-deps.mjs`），但**你仍要自己复量一遍再动手**——上一轮验证过「子智能体报的函数位点可信，判据与
阻塞必须自己 grep」，反过来也一样。对不上就停下报告，别按本文硬改。

## 1. 本轮的两条设计决定（比位点更值钱）

**(a) C 轮次归并族并进既有 `editor/board-run-chain.ts`，不开新模块。** 四条理由，请逐条复核后再动手：

1. `board-run-chain.ts` 现在 **156 行**，C 族整块 **137 行**（`board.tsx:521-657`），合计 ~292，
   仍在 `size-budget.test.ts` 的默认档 **400** 内，不必进表。
2. C 族里唯一需要外部符号的是 `buildRunAnchorRow`，它只要 `el` / `withTestId`——而
   `board-run-chain.ts:15` **已经** `import { el, withTestId } from './board-tree-dom-layout'`。
3. 语义同族：这个模块管的就是「抽屉里的轮次 / 决策链」，`runGroupsOf` 是轮次归并的口径本体。
4. 它**已经在无状态闸的 `NEW_MODULES` 名单里**（`board-run-chain.test.ts:326`），并入即自动受闸。

**先例照抄**：`board-run-chain.ts` 头注释第 6-9 行写的就是「`SESSION_AUDIT_KINDS` 仍在 board.tsx
re-export（外部消费点 `board-session.test.tsx` 的 `from './board'` 一字不动）」。C 族有两个符号
落在同一个形状上（见 §2.1），照这条处理，**不要改那两个测试文件**。

**(b) D 分色族新建 `editor/board-status-styles.ts`。** 整块 `board.tsx:314-398` 共 **85 行**，
`r5-deps.mjs` 实测它在 314-398 区间内**只引用族内符号**（族外零依赖），搬过去不需要任何 deps 注入或
快照。加文件头约 120 行，走默认档，不进表。

## 2. 范围

### 2.1 C 族 → `editor/board-run-chain.ts`（逐字）

成员与现读区间（`board.tsx`，含紧贴其上的块注释，整段连续）：

| 成员 | 区间 | 备注 |
| --- | --- | --- |
| `RUN_WINDOW_EVENTS` | 521(doc)-526 | **已 export**；对拍用例在 `board-run.test.tsx:214`/`:238` |
| `RunSessionState` | 527-529 | 类型 |
| `RunGroup` | 530-536 | 类型 |
| `RUN_SESSION_TEXT` | 548-559 | 族内 `buildRunAnchorRow:646` 消费 |
| `runGroupsOf` | 561(doc)-632 | **已 export**；561-577 是它的 doc 注释，必须跟着走 |
| `shortSessionId` | 634-637 | board.tsx 抽屉 `:2002` 消费 → 要 export |
| `buildRunAnchorRow` | 639-657 | board.tsx 抽屉 `:1975` 消费 → 要 export |

搬完后 `board.tsx` 侧：

- 加 `export { RUN_WINDOW_EVENTS, runGroupsOf } from './board-run-chain'`——**这两个符号是
  `board-run.test.tsx:17` 与 `board-session.test.tsx:26` 从 `'./board'` 取的**，re-export 不到位
  这两个测试文件就红，而本文禁止改它们。
- 加 `import { buildRunAnchorRow, shortSessionId } from './board-run-chain'`（抽屉的两个调用点）。
- `RunSessionState` / `RunGroup` / `RUN_SESSION_TEXT` 族外无人用，**不要**为了「看起来完整」而 re-export。

### 2.2 D 族 → `editor/board-status-styles.ts`（逐字）

| 成员 | 区间 | 搬后 board.tsx 怎么拿 |
| --- | --- | --- |
| `FailTone` | 314(doc)-323 | `import type { FailTone }`——`:429` 与 `:685` 两处类型标注仍在 board.tsx |
| `failToneOf` | 325-327 | 值 import（`:461 :739 :1011 :1013 :1831 :2307` 消费） |
| `pillClass` | 328-346 | 值 import（`:1053 :1831 :2749`） |
| `dotClass` | 347-365 | 值 import（`:1037`） |
| `tintClass` | 366-384 | 值 import（`:1015`） |
| `kindTierPillClass` | 385-398 | 值 import（`:2750`） |

函数体**一个字节都不必改**（0-indent 纯函数，本来就不依赖闭包态）。只允许两类改写：声明行加
`export`、以及必要的 `import type`。`FAIL_CLASS_META_BY_NAME`（约 `:697`）与 `FailureBucket`
（约 `:700-709`）**留在 board.tsx**——前者是失败分类的元数据表、不是分色函数，后者是 React-less DOM
片段且引用 `FailTone` 类型；别顺手搬。

### 2.3 守卫（写进各自那一块同一笔提交，别攒）

1. **逐字证明**：在 `board-run-chain.test.ts` 里为 C 族七个成员补 LOGIC + COPY 双哈希锚点（沿用
   该文件既有的 `functionBody` / `stripSpace` / `stringLiterals` 工具与「从签名后第一个 `{` 起算」的
   区间口径）；D 族六个成员写进新建的 `editor/board-status-styles.test.ts`。哈希基线**由你在自己
   的 base 上现算**，本文不给数字。
2. **无状态闸**：`board-run-chain.test.ts:326` 的 `NEW_MODULES` 由**六**文件扩到**七**文件——只加
   `board-status-styles.ts`（`board-run-chain.ts` 本就在表内），用例标题里的计数同步改。断言本体
   一个字不改。
3. **呈现平价**：`board-status-styles.test.ts` 里钉住「同一 failure 输入下 `pillClass` / `dotClass` /
   `tintClass` 的 class 串与搬前一致」，并把 `board.tsx` 只剩 import 的断言写成**钉 import 绑定清单**
   （第 4 轮 `1e66c5e5` 的正解，别用裸名正则——将来注释里提一句就假红）。
4. **单一真源（本文唯一一处非搬运改动）**：`board-insight-band.ts:19` 现在**自己另写了一份**
   `type FailTone = 'human' | 'system'`。D 族落地后删掉那份本地别名，改成
   `import type { FailTone } from './board-status-styles'`。它仍从 deps 收 `pillClass` /
   `kindTierPillClass`（`board-insight-band.ts:68-69`），**本轮不许动它的 deps 表**——收窄留给第 6 轮
   抽屉那笔一起做。
5. **额度**：`size-budget.test.ts` 的 `'editor/board.tsx'` 由 3050 下调，取你实测值向上取整到 50
   （按 §1 的量，预期落点 **2820~2830 → 2850**）。若 `board-run-chain.ts` 或新模块超默认档 400，
   必须显式进表并说明为什么——**别为了让闸变绿去放宽默认档**。

## 3. 硬边界

1. **只动这 8 个文件**，逐一点名：`editor/board.tsx`、`editor/board-run-chain.ts`、
   新建 `editor/board-status-styles.ts`、新建 `editor/board-status-styles.test.ts`、
   `editor/board-run-chain.test.ts`、`editor/board-insight-band.ts`、`editor/size-budget.test.ts`。
   （第 8 个是 `editor/board-run.test.tsx` / `board-session.test.tsx` 的**零改动**——它们一旦变红
   就是 re-export 接错了，改你的 board.tsx，别改测试。）
2. **禁改**：`worker/**`、`shared/**`、`panel-mini/**`、协议面、其它任何 editor 文件。
3. **临时脚手架一律写到仓库外**（`%LOCALAPPDATA%/Temp/` 之类）。第 3 轮就是因为工作树里留了
   `.f726-*.mjs`，回合耗尽时被抢救提交一把扫进版本库，评审侧只能当边界问题清掉。
4. **不要在插件目录跑 `pnpm install` / `pnpm exec` / `pnpm check:changed` / `pnpm tc:web`**。
   工作树的 `node_modules` 是指向主仓的 junction，pnpm 一旦把工作树当项目根，就会把**主仓**
   `node_modules` 里的包链接写成经过工作树的绝对路径；这单回收之后主仓依赖图整片悬空（本轮立项前
   刚踩过：170 条链接悬空、`lint-staged` 起不来、pre-commit 直接红）。跑套件用
   `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`（在 `plugins/fleet-console`
   目录里），类型检查也走 `node .../node_modules/typescript/bin/tsc`，不要经过 pnpm 生命周期。
5. 真发仍走既有幂等键，不绕过 `fleet.createTask` 的入参校验与 `pending_approval` 门控；不碰凭据。

## 4. 交付报告必须包含

1. 逐笔列 sha + 标题（分段提交，禁 `git add -A`），并说明守卫落在哪一笔。
2. 现读复量表：本文 §2 每个区间在你 base 上的实测值；**对不上的逐条点名**，不要静默调整口径。
3. 报数表：board.tsx 搬前/搬后、两个目标模块行数、新测试行数、预算 diff、0-indent 模块级声明数
   （现 48，搬完 C+D 的 13 个顶层声明应降到 **35**）、`build*` 残留（应仍为 5）、`mountBoard`
   行数（应基本不变，本轮不动闭包）。
4. 变异自证三条并附红灯数：(a) 改 `board-status-styles.ts` 里任一 class 串的一个汉字 → COPY 哈希红；
   (b) 往 `board-status-styles.ts` **文件末尾**追加一行 `export let __drift = 0` → 七文件无状态闸红；
   (c) 把 `board.tsx` 里那条 `export { RUN_WINDOW_EVENTS, runGroupsOf } from './board-run-chain'`
   删掉 → `board-run.test.tsx` 或 `board-session.test.tsx` 必须红。注入点别落进文件头块注释
   （`stripComments` 会剥掉，那是变异脚本的假阴性）。跑完 `git checkout --` 还原并核 `git status` 干净。
5. 报告末尾列「你发现但没做的事」。

## 5. 后续（别塞进本单）

- 第 6 轮 = `buildDrawer`（现读约 1806-2224，闭包内 17 个模块级依赖经本轮后只剩
  `copyToClipboard` 一个：它含 `setTimeout`，**必须留 board.tsx 走 deps 注入**）与 `buildToolbar`
  （166 行）。同轮再收 `board-insight-band.ts` 的 deps 表。
- 本轮之后 `board.tsx` 的 0-indent 层只剩两类东西：带定时器/闭包态的、和真正属于「看板装配」的。
