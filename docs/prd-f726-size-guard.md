# F-726 · 面板与 worker 体积没有任何执法（`board.tsx` 4570 行，`mountBoard` 单函数 ≈3000 行）

状态：第 1 轮已落地并合入 `feat/fleet-console`（2026-12-13，merge `c2008e0c`）；第 2 轮未开工。

## 1. 立项

来源是 `FLEET-CONSOLE-PRD-FIX-TREE.md` §8.5 自己记下的一条债（原话）：

> `board.tsx`（3292 有效行）与 `board.test.tsx` 的 max-lines 超限目前**没有任何执法**：根目录
> `.oxlintrc.json` 按 `f179fe12` 已不再覆盖 `plugins/`，插件自己的执法配置只含 `import/*` 规则。
> 要收这条债得单独开单。

「单独开单」就是本单。而且那条债写下的数字已经过期——它说 3292 行，本次实测是 4570 行。

### 1.1 硬证据（`wc -l`，2026-12-13，主线 tip `bd252125`）

| 文件                                        | 行数 |
| ------------------------------------------- | ---- |
| `plugins/fleet-console/editor/board.tsx`    | 4570 |
| `plugins/fleet-console/editor/board.test.tsx` | 4312 |
| `plugins/fleet-console/worker/main.mjs`     | 2862 |
| `plugins/fleet-console/editor/board-projection.test.ts` | 1422 |
| `plugins/fleet-console/editor/board-projection.mjs` | 1073 |
| `plugins/fleet-console/editor/board-insight.test.tsx` | 882 |

`editor/` 一共 17 个文件，其中 4570 行的那一个装了面板的**全部**渲染逻辑。切段看：

- `board.tsx:1311` 起是一个 **242 行的内联 CSS 模板字符串**（`const BOARD_CSS = \`` → `:1552`），
  全文件只有一个消费点（`board.tsx:1704` 的 `styleEl.textContent = BOARD_CSS`）；
- `board.tsx:1589` 起是 `export function mountBoard(...)`，一直到文件尾——**约 2980 行挤在一个函数里**，
  F-715–F-721 的树、抽屉、泳道、指挥面、回收面全在这一个闭包里；
- `board.tsx:507`–`:627` 的宿主环境脱敏（`MACHINE_TOKEN_RE` / `HOST_ENV_NOISE` /
  `HOST_ENV_PATH_TOKENS` / `isHostEnvNoiseLine` / `maskHostEnvPaths` / `stripHostEnvNoise`）
  是**纯函数**，`board.test.tsx:1744-1748` 还专门拿它和 worker 侧同判据对账——搬出去零风险。

对照：测试侧**早就按主题拆了**（`board-insight` / `board-run` / `board-session` / `board-host-sessions`
四个独立用例文件，F-724 §2.4 也明确要求新代码放独立模块），只有源侧没有拆。所以「拆不动」不是技术约束，
是没人把它当回事。

### 1.2 为什么没有执法

- 执法配置 `config/oxlint-code-quality-native-plugins.json` 的 `rules` 只有 7 条 `import/*`，
  `overrides` 三组分别指向 `src/renderer`、`*.{test,spec}`、`mobile/`——**没有一条体积规则**；
- 仓库根 `package.json` 的 `audit:code-quality:native` 路径参数是 `src config tests mobile`，
  `plugins/**` 一条都不在里面（`f179fe12` 把插件目录交回自己的执法配置，同一时间里那套配置里没有体积规则）；
- 实测 oxlint **支持** `max-lines`：临时配置 `{"rules":{"max-lines":["error",{"max":100,…}]}}` 对
  `board-host-sessions.ts`（245 行）报 `Found 0 warnings and 1 error`。所以「工具做不到」不成立，
  是没人配。

### 1.3 危害（不是好看问题）

- **评审面失效**：本波每单都要人读 `git diff` 判「有没有越界改别的口径」。3000 行的单函数里，
  「改了抽屉的哪一段」只能靠搜索，评审侧无法用文件边界判「这一单有没有碰不该碰的面」。
  F-724 §2.4 之所以写「新代码放独立模块，不要继续堆进 `board.tsx`」，就是因为堆进去之后评审成本非线性上升。
- **没有闸就会一直长**：§8.5 写下 3292 那天起没有任何东西阻止增长，四天内 +1278 行（含 F-722/F-723/F-724 三单）。
- **`import/no-cycle` 的 2 条既有 warning 会被体积放大**：越大的文件越是 cycle 的汇聚点，
  拆薄之后循环边数只会减少，不会增加。

非目标：不重写任何面板行为、不改任何断言语义、不新增请求面（仍 **16 请求 + 1 事件**）、
不动 worker 的调度/收口逻辑、不改既有 2 条 import-cycle warning 的口径、不在本单里动 `mountBoard` 内部
（那是第 2 轮以后，且必须另立口径——闭包状态语义 F-718「状态只存闭包、不持久化」一旦被搬动就是行为变更）。

## 2. 口径

### 2.1 体积闸：守卫用例 + 预算表（不用 oxlint 规则）

**选守卫用例，不选 oxlint `max-lines`**，理由写死在这里，评审时不再重开：

- 闸要能表达「**存量给定额、新文件默认档、只准变严**」。oxlint 的 `max-lines` 是全局阈值 +
  overrides 静态值，把存量超标文件写成 overrides 里的定制阈值，等于把豁免表藏进 lint 配置，
  谁调大都看不出来；守卫用例的预算表是一张**明文表**，改一行就在 diff 里点名。
- 插件已有同形态的先例：F-722 的裸 hex 配色守卫就是用例扫源码，不是 lint 规则。同一套模式，
  同一个跑法（`cd plugins/fleet-console && node ../../node_modules/vitest/vitest.mjs run`）就能一起红。
- 断言必须在**跑测试时读文件**，不许把行数写死在断言字符串里当常量（那会变成「改文件顺手改断言」）。

落地形状（模块名自选，别堆进 `board.tsx`）：

```ts
// 预算表：文件 → 允许的最大有效行数（实测值向上取整到 50）
const LINE_BUDGETS: Record<string, number> = {
  'editor/board.tsx': 4600,        // 存量第 1 轮目标值，见 §2.2/§2.3 后必须下调
  'worker/main.mjs': 2900,
  // …每个超标文件一条
}
const DEFAULT_BUDGET = 400          // 不在表里的新文件
const DEFAULT_TEST_BUDGET = 600     // 不在表里的新测试文件
```

用例要求：

1. 递归扫 `plugins/fleet-console/{editor,worker,shared}/**` 的 `*.{ts,tsx,mjs}` 源文件（含测试文件，
   按 `*.test.*` 分档），逐文件断言 `行数 ≤ 额度`；失败信息必须带上**实测行数、额度、超出多少**。
2. **表里不许有幽灵条目**：预算表的键若在磁盘上找不到对应文件 → 红（防止改名绕过闸）。
3. **默认档不许被超标文件白嫖**：任何走 `DEFAULT_*` 档的文件一旦超标，必须显式进表，不许把默认档调大。
4. **守卫文件自己计入默认档**（源 400 / 测试 600），不许给它开后门——它一长就跟着一起红，这才叫执法。
   （本条原文写的是「用例自己不计入扫描」，与 §5「别给它开后门」自相矛盾；交付方按更严的 §5 执行，
   实测守卫文件 153 行 < 600 天然在档内。口径以本条为准，评审侧订正记在 §6。）

### 2.2 第 1 轮搬第一箱：`BOARD_CSS` → 独立模块

- 把 `board.tsx:1311-1552` 的 242 行模板字符串**逐字节**搬到新模块（如 `editor/board-css.ts`）导出，
  `board.tsx` 改为 import。**一个字符都不许多、不许少、不许顺手格式化**（`:1739` 那条
  「F-508：BOARD_CSS 的 `.fleet-board` 规则消费的一组根节点 CSS 变量」注释跟着走）。
- 用例钉「搬动不是改样式」：断言新模块导出的字符串与 `board.tsx` 里消费的值同一引用，且
  F-722 的配色守卫用例（既有）**仍绿不改**——它扫的就是这一坨 CSS。
- 收益必须是可见的：`board.tsx` 行数下降 ≈242，预算表同笔下调，**不许**留着旧额度。

### 2.3 第 1 轮搬第二箱：宿主环境脱敏纯函数 → 独立模块

- `board.tsx:507-627` 区段（`MACHINE_TOKEN_RE`、`HOST_ENV_NOISE`、`HOST_ENV_PATH_TOKENS`、
  `HOST_ENV_REDACTION`、`HOST_ENV_PATH_REDACTION`、`isHostEnvNoiseLine`、`maskHostEnvPaths`、
  `stripHostEnvNoise`）搬到新模块（如 `editor/board-host-env.ts`）。
- **`board.tsx` 继续原样 re-export 这些符号**，`board.test.tsx:1744-1748` 与 worker 侧对账的用例
  **一条断言都不许改**（只允许改 import 指向新模块，且要说明为什么改）。判据：搬完前后
  `board.test.tsx` 的用例数与通过数不变。
- 与 `worker/observer/observer.mjs` 的「两处必须一起改」注释（`board.tsx:608`）原样保留并跟着搬——
  它是这条重复逻辑的唯一防漂移说明，丢了就是倒退。

### 2.4 台账

- `FLEET-CONSOLE-PRD-FIX-TREE.md` §8.5 那条遗留改为「已由 F-726 立项收口」，并更新实测数字
  （3292 → 4570 这条增长本身就是立项依据，要点名）。
- 评审侧回填在本 PRD §5。

## 3. 验收

- 单测从插件目录跑：`cd plugins/fleet-console && node ../../node_modules/vitest/vitest.mjs run`
  全绿（基线 48 文件 / 2056 用例）。必须新增覆盖：超标红、默认档红、幽灵条目红、失败信息带实测值
  （**变异验证**：临时把某额度改到低于实际 → 必须红；把预算表里一个键改名 → 必须红。
  在提交说明里点名跑了哪两条变异、结果如何，F-723 同口径）。
- 体积必须**净下降**：`editor/board.tsx` 相对基线减少 **≥340 行**（CSS 段 `:1311-1552` = 242 行
  + 脱敏段 `:507-627` = 121 行，扣掉新增 import/export 折算，预期 ≈355），
  总行数不许有任何文件因本单**新增**超标。
- lint 从仓库根跑：`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  保持 **0 error**（基线 2 warning 是既有 `fleet-hooks.mjs` ↔ `orca-runner.mjs` import cycle，不许动，
  也不许因为搬模块新增第三条）。
- **行为零变更的可证性**：`git diff` 里搬动段必须是纯移动（评审侧用 `git diff --color-moved=zebra` 核）；
  除 import/export 之外不许出现逻辑改动；CSS 字符串逐字相等。
- 协议面不变（仍 16 请求 + 1 事件）；`worker/**` 只许动 `board.tsx` 引到的那几个 export 的位置，
  **不许碰调度/收口路径**。
- 提交纪律：分段提交（闸 / 搬 CSS / 搬脱敏 / 台账各一笔）、禁 `git add -A`、不改 git config、不 push、
  不 `--no-verify`。

## 4. 派发拆单

| 轮次 | 范围                                                            | 前提                     |
| ---- | --------------------------------------------------------------- | ------------------------ |
| 1    | §2.1 体积闸 + §2.2 CSS 抽出 + §2.3 脱敏段抽出 + §2.4 台账        | 本 PRD 已提交进主线      |
| 2+   | `mountBoard` 内部按呈现面拆（抽屉 / 泳道 / 指挥输入 / 回收面）   | 第 1 轮合入后**另立口径** |

第 2 轮**本单严禁顺手做**：`mountBoard` 是闭包状态载体，F-718 的「同一时刻只展开一个项目 + 一个成员/任务组；
状态只存闭包、不持久化」一旦被跨模块搬动就从「搬箱子」变成行为变更，必须单独取证后再动。

派发口径：`qoder-cli`、`model=Efficient`、`timeoutSec=1800`、`maxTurns` 走 D17 默认档、
`base` 显式钉当前主线 tip。

## 5. 风险

- **「搬箱子」最容易顺手改**：搬 CSS 时改缩进、搬脱敏正则时「顺手优化」一条 `re.source`。防线是
  §3 的逐字相等 + `--color-moved` 核 + 对账用例一条不改。
- **守卫用例自我循环**：守卫文件本身会长。要求计入默认档（400），别给它开后门。
- **预算表变成纪念碑**：只增不减等于没闸。要求每轮合入后由评审侧核对「本轮有没有下调」，
  并在 §3 里把「`board.tsx` 净降 ≥340 行」写成硬验收。
- 第 2 轮的真实成本在闭包状态，不在行数——本单第 1 轮**不解决**它，只把「没有闸」这件事解决掉。

## 6. 第 1 轮落地回填（评审侧）

| 提交       | 内容                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `521a852f` | 闸：`editor/size-budget.test.ts`（153 行，30 条存量定额 + 默认档 源 400 / 测试 600 + 5 条自证用例）                 |
| `8d191e0b` | 搬第一箱：`editor/board-css.ts`（+244）+ 同一性用例 `board-css.test.tsx`（+64），`board.tsx` 4570→4335            |
| `5aad8c26` | 搬第二箱：`editor/board-host-env.ts`（+122）+ re-export 同一性用例（+39），`board.tsx` 4335→4224，预算 4350→4250   |
| `f63141d0` | 台账：本仓根 `FLEET-CONSOLE-PRD-FIX-TREE.md` §8.5 那条遗留收口 + 实测数字订正                                       |
| `c2008e0c` | 评审侧合入主线（`--no-ff`）                                                                                          |

- 验收实测（评审侧自己在合入前的工作树与合入后的主线 tip 各跑一遍，两处读数相同）：插件目录 vitest
  **51 文件 / 2065 用例全绿**（基线 48 / 2056 → +3 文件 / +9 用例：体积闸 5 + CSS 同一性 2 +
  脱敏 re-export 同一性 2）；仓库根执法 oxlint **0 error / 2 warning**（既有 `fleet-hooks.mjs` ↔
  `orca-runner.mjs` import cycle，未新增第三条）；`git diff --name-status` 只碰 7 个文件、
  **worker 与 shared 零改动**，协议面仍 **16 请求 + 1 事件**。
- 「搬箱子」的可证性核法（评审侧实跑，不采信交付说明）：
  1. `editor/board.tsx` 4570 → **4224**，净降 **346** ≥ 340；新增行**只有 3 行**
     （`import { BOARD_CSS }` / `import { HOST_ENV_REDACTION, MACHINE_TOKEN_RE, stripHostEnvNoise }` /
     `export * from './board-host-env'`），全在模块作用域，`mountBoard` 一字未动；
  2. CSS 逐字节：基线 `board.tsx:1312-1544` 模板体与新模块模板体 **sha256 同为 `dc06ea91…`**；
  3. 脱敏段：基线区段与新模块正文 `diff` 只差 **2 行**——给基线里私有的 `MACHINE_TOKEN_RE`、
     `HOST_ENV_REDACTION` 加 `export ` 前缀（不导出 board.tsx 就引不到），正则与注释一字未动；
     `LANE_EMPTY_HINTS` 虽落在 §2.3 写的 507–627 行区间内，但不是那 8 个符号之一，交付方**正确地没搬**；
  4. `board.test.tsx` **diff 为空**（4312 行、241/241 与基线逐字相同）——比 §2.3 允许的「只改 import
     指向」更严：re-export 保住了 `from './board'` 这个入口，对账用例连指向上都不必动；
  5. 两条变异**评审侧自己复跑**：`'editor/board-projection.mjs'` 额度 1100→1000 ⇒ 红
     `实测 1073 行 > 额度 1000 行（超出 73 行）`；`'worker/main.mjs'` 键改名 ⇒ **同时两条红**
     （幽灵条目点名 + `worker/main.mjs 实测 2862 行 > 额度 400 行`＝默认档不许白嫖），跑完还原、工作树干净。
- 两处交付方对本 PRD 的口径冲突处置，评审侧认账并在此定稿：
  1. **§2.1.4 vs §5**（守卫文件是否计入扫描）：本 PRD 自相矛盾，交付方取更严的 §5。§2.1.4 已按 §5 改写。
  2. **§2.2 的「`:1739` 那条 F-508 注释跟着搬」写错了**：那条注释在 `TYPOGRAPHY_VARS` 头上、
     位于 `mountBoard` 闭包内，而 §3 与派发稿硬边界 4 都禁止改 `mountBoard` 内部——两个要求不可能同时满足。
     交付方取硬边界（注释原样留在 `board.tsx:1504`，改为在 `board-css.ts` 头注释里点名判据位置、两边互指）。
     本条不改 §2.2 正文（它记的是当时的推理），以这里为准。
- 派发记录：T-167，`qoder-cli`，`model=Efficient`，`timeoutSec=1800`，`maxTurns=200`（D17 默认档），
  base 显式钉 `44958468`（本 PRD 的提交）；05:46:34 评审侧 approve 放行 → 05:59:05 收口 `wait_review`
  （起跑 05:46:46 → 收口 12.3 分钟，评审侧 06:27 由轮询发现），
  **85 回合正常入账**——该回合同时是 F-725 的一次真机对账：`runs.turns/charged_turns` 都是 85、
  时间线有 **恰好一条** `headless_result`（`12854` 05:59:05.206，`isError:false` / turns 85 /
  `sessionId 78766951…`），迁移 `12855` 的 detail 带 `payload.source:'headless_result'`（走的是 tick
  的 result 通道，不是 §2.1 的尾部补记分支），合入后生产库 `agent_event.headless_result_gap` 仍
  **0 条**、`result_probe_failed` 仍是那 15 条历史行无新增 → 只证明新审计不在正常路径刷屏，
  **仍没有真机缺口样本**（F-725 §6 的这条判读不变）。评审侧复核后 06:29:54 approve → `done`，
  `prError` 照旧「项目 `741081f7` 不在 fork+PR 映射里」（M3 环境前置，非本单缺陷）。
- 本单顺手拿到的一条 F-727 真机证据：T-167 自己就有同 `run_id` 同 `paneKey` 的两条 `launched`
  （`12758`/`12759`），见本仓根 `FLEET-CONSOLE-PRD-FIX-TREE.md` §13.3。
- 遗留（第 2 轮前提，不在本单范围）：`mountBoard` 那 ≈2980 行闭包仍在一个函数里，拆它必须**另立口径**
  （F-718「状态只存闭包、不持久化」一旦被跨模块搬动就不是搬箱子）；预算表从此只准变严，
  每轮合入后由评审侧核对「本轮有没有下调」。

## 7. 第 2 轮回填：`mountBoard` 那个闭包真开始拆了（评审侧，2026-12-13）

§6 遗留的那条「另立口径」由 [`prd-f726-mountboard-split-r2.md`](./prd-f726-mountboard-split-r2.md)
立成第 2 轮 PRD，T-171 交付、评审侧手工合入 `4ce7ab96`。本轮只切两块（`buildRunChainBlock` →
`editor/board-run-chain.ts`、token 弹层 → `editor/board-token-modal.ts`），逐字哈希 + **无状态静态闸**
+ DOM 平价三件守卫都在，落地读数与一处必要越界（`board-tree-dom-layout.ts` +18 行复用 DOM 底座）
见该文 §5。

- `board.tsx` **4224 → 3908**，额度按 §6 那句「每轮合入后核对有没有下调」**同笔收紧 4250 → 3950**
  （余量 42），新模块一律走默认档 400、没加表项：`board-run-chain.ts` 156 / `board-token-modal.ts` 275
  / 两个新测试文件 414 与 379（默认测试档 600）。
- 合入后主线终态：**55 文件 / 2100 例全绿**、oxlint **110 文件 / 0 error / 2 warning**。
- 无状态闸是 F-718「看板状态只存 mount 闭包、绝不持久化」第一次拿到**跨模块**执法点：以前只能靠
  「`board.tsx` 里 storage 0 命中」这一条全文件读数，现在搬出去的模块自带一条会红的静态断言。
