# F-726 第 2 轮：mountBoard 闭合段拆两块（run-chain + token 弹层）

状态：**已交付合入**（T-171，评审侧手工合入 `4ce7ab96`，落地读数与一处必要越界见 §5）。
派发时的原文还要求「报告里写 §x 而不是写文件路径」。立项基线 tip（本文位点全部在主线
`feat/fleet-console` tip `d12a4bc3` 现读核过）：`editor/board.tsx` **4224 行 / 额度 4250**。

## 1. 实测背景（每条都请自己 `git show` 复核，别照抄）

- `mountBoard` = `editor/board.tsx:1243–4216`，**2974 行一个闭合**；唯一出口是 `:4194–4215` 的
  `return function disposeBoard()`，`:4221–4224` 是模块自挂载入口（测试环境没有 `#root`，测试直接调
  `mountBoard(container, fake)`）。
- 已经拆出去的兄弟模块（本轮的先例与去处）：`board-projection.mjs` 1073、`board-host-sessions.ts` 245
  （它的 `buildHostSessionBand:195` / `mountHostSessionBand:236` 就是「兄弟模块产 DOM」的现成写法）、
  `board-tree-dom.ts` 367 + 六个 `board-tree-dom-*.ts`、`board-css.ts` 244、`board-host-env.ts` 122。
- 体积闸 `editor/size-budget.test.ts`：`SCAN_DIRS` 含 `editor`，**没进表的新文件默认 400 行**（测试档 600），
  表内额度只准变严（`:93–99` 的 `violationOf`），幽灵键另有独立用例（`:117–122`）。
- 用例位点余量：`board.test.tsx` **4312 / 4350 只剩 38 行**，`board-projection.test.ts` 1422 / 1450。
  → 新用例必须开新测试文件，别再往这两个文件里塞。
- 耦合方式：所有 board 测试都从真入口进（`testing/orca-stub.tsx:112` 造假宿主），**只走 DOM 与
  data-testid，没有任何用例钉行号**。
- 两条**逐字源码 pin**（真存在，动了就红）：`board-css.test.tsx:59` 读 `board.tsx` 源文本要求出现
  `import { BOARD_CSS } from './board-css'` 与 `styleEl.textContent = BOARD_CSS`；`board-host-env.test.ts:33`
  要求 `export * from './board-host-env'` 并禁止脱敏函数/BOARD_CSS 模板回流。
- **F-718 口径**：看板状态只存 mount 闭包、绝不持久化。实测 `board.tsx` 里 `localStorage` /
  `sessionStorage` / `indexedDB` / `JSON.stringify` **0 命中**，且 `dispose` 在 `:4197–4198` 主动擦
  `tokenDraft` / `tokenModalOpen`。所以拆出去的模块只能是「接参数 → 返回 DOM」，**自带状态就是违宪**。

## 2. 本轮要落什么（只切两块，抽屉/新任务弹层/洞察带留给第 3 轮）

### 2.1 `editor/board-run-chain.ts`

把 `board.tsx:2693–2764` 的 `buildRunChainBlock(state: { runId: string; view: WhyViewState })` 整段搬过去。
它对闭包变量 **0 处引用**（只吃入参 `state` 与 `el` / `withTestId` 一类模块级工具），board.tsx 改成 import。
`runChain`(`:1332`)、`runChainSeq`(`:1333`)、`fetchRunChain`(`:3803`)、`toggleRunChain`、以及
`:2925`/`:2931`/`:2945` 那三处调用与渲染点**全部留在闭包不动**。

### 2.2 `editor/board-token-modal.ts`

把 `:2490–2504` 的 `buildTokenRow(testId, label, value)` 与 `:2505–2692` 的 `buildTokenModal()` 搬成
`buildTokenModal(snapshot, deps)`：

- `snapshot` = 那 9 个 token 变量（`:1342–1354`）的**只读快照**，由 board.tsx 每次渲染现取现传；
  新模块内不得保存它、不得保存 `tokenDraft`。
- `deps` = 需要的回调（`closeTokenModal` / `submitGithubToken` / `clearGithubToken` 一类），由闭包注入。
- token 变量本身、`fetchTokenStatus`(`:2374`)、`:2402`/`:2456`/`:2485` 的调用，以及 E1 凭据纪律注释
  （`:1338` 附近）原样留在 board.tsx；`:4197–4198` 的 dispose 擦草稿语义必须照旧生效。

### 2.3 守卫用例（三件都要有）

1. **逐字搬运证明**：两块函数体各自算 sha256，断言与搬前基线一致（算法与写法沿用 F-726 第 1 轮，
   见 `board-css.test.tsx` 的模板体断言）。
2. **无状态闸（本单的 F-718 执法点）**：一条静态扫描用例，剥注释后断言两个新模块里
   **没有模块级 `let` / `var`**、没有 `setTimeout` / `setInterval` / 任何 `storage` 读写、
   并且不 import `./board`。这条必须真会红（§4.4 的变异 (b) 就是来验它的）。
3. **DOM 平价**：新建 `editor/board-run-chain.test.ts` 与 `editor/board-token-modal.test.ts`
   （各自走默认档 600），从 `mountBoard` 真入口 + 假宿主驱动，断言搬前搬后同一组 `data-testid` /
   `textContent` 读数；run-chain 至少覆盖 loading / 有链 / run-anchor-lost 三档，token 至少覆盖
   未读取 / 已有 token / 错误回执三档。

### 2.4 体积同笔收紧

board.tsx 净降之后，把 `LINE_BUDGETS['editor/board.tsx']` 从 4250 下调到「实测向上取整到 50」。
新模块**不许加表项**（≤400 走默认档；超了就继续拆，不许调大默认档，也不许留着旧额度当纪念碑）。

## 3. 硬边界（越界即整单退回）

1. **只动 `plugins/fleet-console/editor/**`**。此刻主线另有 T-170 正在收敛 `worker/**` 的 launched 倒扫，
   `worker/`、`shared/`、`docs/` 一律不碰；预算表里**只准改 `editor/board.tsx` 那一行**。
2. §1 那两条逐字源码 pin 零改动；`mountBoard` 的单返回闭包契约零改动；board.tsx 不得引入 JSX
   （文件头 `:19–30` 的 zero-bare-import / zero-JSX 约定）。
3. 新模块必须复用既有 DOM 工具（`el` / `withTestId`，import 先例见 `board-tree-dom-layout.ts:16`），
   不得另造一套，也不得把 `el` 复制粘贴过去。
4. `shared/**` 零改动：协议面仍是 16 请求 + 1 事件，本单不加不减。
5. 凭据面：token 模块只做渲染与回调转发，绝不读 `secrets.*`、绝不落盘、绝不把 token 写进 DOM 之外的地方。
6. 不碰 `fleet.db`、不动历史事件、不 push、不改 git config、禁 `--no-verify`。

## 4. 验收（子智能体自证）

1. 套件**必须**在 `plugins/fleet-console` 目录跑：`node ../../node_modules/vitest/vitest.mjs run`（约 24s）。
   从仓库根跑会让 panel-mini 的 18 例因找不到 orca 包假红；`pnpm exec vitest` 卡在依赖校验，别用。
   基线以**你开工时主线 tip 的实测**为准（T-170 合入后是 52 文件 / 2076+ 用例，会再变），报文件数/用例数与增量。
2. lint 在仓库根跑：`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`，
   **不加 `--deny-warnings`**：基线就是 0 errors / 2 warnings（`fleet-hooks.mjs` ↔ `orca-runner.mjs` 既有 cycle），
   口径是「不新增」。从插件目录跑会报「Failed to parse oxlint configuration file」。
3. 报数表：board.tsx 搬前/搬后行数、两个新模块行数、两个新测试文件行数、预算表那一行的 diff。
4. 变异自证两条并附红灯数：(a) 把 §2.3.1 的 sha256 期望值改掉一位 → 逐字搬运用例必须红；
   (b) 在任一新模块里加一个模块级 `let` → §2.3.2 的无状态闸必须红。跑完 `git checkout --` 还原并核
   `git status` 干净。
5. 分段提交：§2.1 一笔、§2.2 一笔、§2.3 守卫一笔、§2.4 预算一笔（可合并相邻同类，但不许一坨）。
   **禁 `git add -A` / `git add .`**，一律显式路径；提交钩子（husky + lint-staged）会对暂存文件跑默认
   oxlint 规则集，被拒收就修代码，不要绕。报告逐笔列 sha + 标题。
6. 真机对账与合入归评审侧，不进本单验收。报告末尾列出「你发现但没做的事」，特别是任何你觉得本文
   口径可疑的位点。

## 5. 第 2 轮落地回填（评审侧，2026-12-13）

T-171 四笔分段提交全部按 §2 编号落：§2.1 `b58e4bdd`、§2.2 `86673c99`、§2.3 `66037983`、
§2.4 `0d112aa9`，评审侧手工合入 `4ce7ab96`（本机无 GitHub 写通道，`fleet.action approve` 的
`prError` 照旧跳过 fork+PR）。

**评审侧独立复核**（不抄它的报告，脚本 `fleet-review/f726/parity-check.mjs` +
`parity-token.mjs`）：

- 套件在其工作树 **54 文件 / 2091 例全绿**（基线 52/2076 → +2 文件 / +15 例）；oxlint
  **108 文件 / 0 error / 2 warning**（既有 import cycle，未加 `--deny-warnings`）。
- §2.3.1 的逐字搬运我自己重算了一遍：`buildRunChainBlock` 基线段 71 行与
  `board-run-chain.ts` 同段的 sha 前缀 `15b45452233a725d` 一致，且 `board.tsx` 里已无该符号；
  `buildTokenRow` 逻辑与字符串字面量双匹配；`buildTokenModal` 的差异**全在参数表**——快照与
  deps 用解构写进形参，函数体保持逐字，字符串字面量集合与基线完全相同，所以 §2.2 要的
  「文案零漂移」成立。
- 变异 (a)：往 `board-run-chain.ts` 顶层塞 `export let __mutDrift = 0` → §2.3.2 的无状态闸
  立刻红并点名该绑定。
- 变异 (b)：把 class 名 `run-chain-head` 改一个字符 → **同时红 4 条**（loading / 有链 /
  run-anchor-lost 三档 DOM 平价 + sha256 逐字证明），证明平价用例不是空跑。
- §3 边界逐条核过：改动面只有 `editor/**` 共 7 个文件；`size-budget.test.ts` 只改了
  `editor/board.tsx` 那一行且是**收紧** 4250 → 3950（现测 3908，余量 42）；两个 `build*`
  在 `board.tsx` 已无定义、调用点恰好 1 处；`SESSION_AUDIT_KINDS` 经 `board.tsx` re-export，
  `board-session.test.tsx` 的 `from './board'` 一字未动；工作树根那 3 个 `scratch-*.mjs`
  经逐笔 `--name-only` 核对**没有进任何提交**。

**一处必要越界（评审侧认可，写下来免得下轮当反例抄）**：`editor/board-tree-dom-layout.ts`
+18 行——给 `el()` 补重载签名并新增 `withTestId`。§3.3 禁止新模块 `import './board'`，那两块
就只能复用这份全板面唯一的 DOM 底座，否则要再造一套（那才是 §3.3 真正想防的）。函数体一字未动、
纯类型层、文件仍在 `editor/**`、与在飞的 T-170 互斥，147 行离默认档 400 很远。

**订正一条我自己算错的读数**：我的搬运脚本把形参表也算进 `buildTokenModal` 的区间，得 5406，
与它 pin 的 `MODAL_LOGIC=5367` 不符，一度像是「改动函数体」。实际差的就是那 39 个字符的参数表——
**做逐字对拍时区间口径必须先对齐，别拿自己的切法去判别人的实现**。

→ 第 3 轮（抽屉 421 行 / 新任务弹层 / 洞察带）按 §2 开头口径继续，起点是
`board.tsx` **3908 行 / 额度 3950**。
