# F-742 派单 brief：断掉最后那条模块环，并把「无环」从一条 warning 升级成套件里的硬闸

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-14
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip）
- 目标仓：`D:/project/orca-fleet-console`
- 体量：两个纯字符串常量的搬迁 + 一次 import 方向改写 + 套件里新增一组模块图断言。
  **不改任何派发行为、不改收尾指令文案、不动 `isHeadlessAgentKind` 的归属。**

## 1. 问题（评审侧现读，每条数都用命令量过）

### 1.1 lint 只剩这一条环，而且两条边的性质不同

`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
现报 `Found 2 warnings and 0 errors.` / `Finished in 46ms on 126 files`，两条都是同一个环的两端：

- `worker/hooks/fleet-hooks.mjs:22` → `import { isHeadlessAgentKind } from '../host/orca-runner.mjs'`
  ——引的是一个**函数**（`orca-runner.mjs:320` 的纯谓词，判 `HEADLESS_AGENT_KINDS`，定义在 `:109`）。
- `worker/host/orca-runner.mjs:74` → `import { FLEET_WRAP_UP_DIRECTIVE, FLEET_WRAP_UP_MARKER } from '../hooks/fleet-hooks.mjs'`
  ——引的是两个**纯字符串常量**（定义在 `fleet-hooks.mjs:32` 与 `:39`）。

**要断的是第二条边**，不是第一条。第二条干净：常量无副作用、不依赖任何 hooks 侧的东西，
而且 `FLEET_WRAP_UP_DIRECTIVE` 是个模板字面量、**内部插值了 `FLEET_WRAP_UP_MARKER`**，
所以这两个常量是绑死的，**必须同批搬，拆开会造出第二份事实**。

第一条边留着：`isHeadlessAgentKind` 有 **15 个引用站点**（评审侧 `grep -n` 实测：
`worker/main.mjs` 4 处 `:981`/`:1993`/`:2019`/`:2060`、`worker/scheduler/fleet-scheduler.mjs` 3 处
`:1510`/`:1769`/`:1932`、`worker/host/fleet-hooks.mjs` 自己 `:664`、`orca-runner.mjs` 内部 7 处），
搬它是净亏，**本单明确不做**。

### 1.2 环的覆盖范围是现读的，不是推测

评审侧用一份和 `worker/observer/entry-module-graph.test.mjs:24` 同口径的注释剥离 + 静态说明符抽取
脚本现扫了产品模块图（`worker/**` + `shared/**`，排除 `*.test.mjs`）：

```
PRODUCT_MODULES=39  EDGES=82  UNRESOLVED_RELATIVE_SPECS=0  CYCLES=1
CYCLE: worker/hooks/fleet-hooks.mjs -> worker/host/orca-runner.mjs -> worker/hooks/fleet-hooks.mjs
```

**`UNRESOLVED_RELATIVE_SPECS=0` 是这条闸能立起来的前提**：图上没有任何一条相对 import 解析不到，
所以「全图无环」不会因为扫描器瞎而假绿。断掉 §1.1 那条边之后，全图应当**恰好 0 环**——
这就是 §3 那条硬闸的今天可验的落点。

### 1.3 叶子模块该放哪一层，也是现读出来的

`shared/` 现有三个模块 `fleet-core.mjs` / `fleet-protocol.mjs` / `fleet-store-contract.mjs`，
在图上**出度都是 0**（39 个模块里 16 个零出度叶子，shared 全包在其中），同时被各层引用 8 处：
`worker/host/pr-map-keys.mjs`、`worker/host/task-actions.mjs`、`worker/main.mjs`（×2）、
`worker/observer/observer.mjs`、`worker/scheduler/fleet-scheduler.mjs`、`worker/store/fleet-store.mjs`、
`worker/surface/status-bar.mjs`。所以 `shared/` 是**已被测量证明的叶子层**，本单的叶子就放它那儿。

反面教材，别照着立：hooks 层现有 **3 个**产品侧引用方（`host/orca-runner.mjs`、
`host/task-actions.mjs`、`main.mjs`），所以「host 不许 import hooks」这类断言**今天就是红的**，
本单任何断言都不许写成那个形状。

### 1.4 `orca-runner.mjs:71-73` 那段注释会变成纪念碑

现读原文：「WP3.2 收尾指令的两个常量单点定义在 hooks 侧……反向 import 会形成
`orca-runner ↔ fleet-hooks` 的 ESM 循环——两侧都只在函数体内读绑定（不在模块顶层求值），
加载顺序不会踩 TDZ。」这段是在为环辩护。环断掉之后它逐句失效，**必须同笔改写**，
不许留着（留着一段描述不存在的路径的注释，比没注释更坏）。

## 2. 要做的事

### 2.1 新建叶子 `shared/fleet-wrap-up.mjs`

- 零 import（这条由 §3.3 断言钉住）。
- 定义 `FLEET_WRAP_UP_MARKER` 与 `FLEET_WRAP_UP_DIRECTIVE`，**逐字节照搬**现有值。
  评审侧量到的 oracle：`FLEET_WRAP_UP_MARKER` = `'【fleet 收尾】'`；
  `FLEET_WRAP_UP_DIRECTIVE` 的**运行时长度 161**（与 `docs/prd-f728-deps-links-via-worktree.md:179`
  记的 161 相互独立地对上了），且 `startsWith('\n\n' + FLEET_WRAP_UP_MARKER)`。
  这两个数就是「搬的过程中没改文案」的可验判据。
- 文件头注释说清**为什么在这儿**：两个层（hooks 兜底与 runner 无头派发）必须拼同一份文本，
  否则 §3.4 的幂等判据失效；`shared/` 是本插件图上出度为 0 的叶子层。

### 2.2 `worker/hooks/fleet-hooks.mjs`：删定义、加再导出

- 删掉 `:32` 与 `:39` 两个 `export const`（连同其上方 `:31` / `:34-38` 的注释——注释跟着常量走，
  搬进叶子，别在两边各留一份）。
- 从叶子 `import` 这两个名字（`:747` / `:748` / `:753` 三处用法原样不动），并**再导出**它们，
  因为现读有三个既有引用方是从 hooks 拿的：`worker/hooks/fleet-hooks.test.mjs:10`、
  `worker/host/orca-runner.test.mjs:72`、`worker/scheduler/fleet-scheduler.test.mjs:29`。
  **这三个文件一行都不许改**（改了就说明再导出没做成，或者你在拿引用方迁就实现）。

### 2.3 `worker/host/orca-runner.mjs`：换来源、改注释

- `:74` 的来源改成 `../../shared/fleet-wrap-up.mjs`；七个用法站点
  （`:403` / `:405` / `:408` / `:582` / `:583` / `:769` / `:774`）**一个都不许改**。
- 按 §1.4 重写 `:71-73` 的注释。

### 2.4 判据（命令写死，别自己发明）

```
node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console
```

必须 **126 文件 / 0 error / 0 warning**（文件数若变，报告里解释新增了哪个文件）。
**不许用下列任何一种「消警告」**：加 oxlint 抑制注释、改 `config/oxlint-*.json`、
把 `import` 换成 `await import()` / `require` 绕过静态分析、把再导出改成运行时拼装。
**环要断掉，不是藏起来**——§3.2 那条套件断言就是专门来抓「藏」的。

## 3. 测试（新用例加进 `worker/observer/entry-module-graph.test.mjs`，别另起格子）

落点选择是有理由的：该文件**已经有** `stripComments()`（`:24`，带字符串/模板字面量状态机，
所以注释里写 `import` 骗不过它）、`staticSpecifiers()`（`:88`，`import` 与 `export … from`
两类都抓）、`listMjsFiles()`（`:101`，递归）。**复用它们**，不许在别的格子里再造一份同样的解析器
（那就是第二份事实）。该文件实测 **190 行、未登记、吃测试默认档 600**，余量够；
交付后按落库实测向上取整到 50 **登记进 `editor/size-budget.test.ts`**（登记即变严，这是要的效果）。

必测（每条都点名它对应用哪一刀能红）：

1. **全图无环**：对 §1.2 那个模块集（`worker/**` + `shared/**`，排除 `*.test.mjs`）建图，
   断言环集为空。**必须同时给防空扫描的锚**：断言节点数 > 0 且边数 > 0，
   并在失败信息里带上模块数与环路径——否则「扫描 glob 写错了」会伪装成「图是干净的」。
2. **变异自证（这条最要紧）**：把同一套检测函数喂一条**人造反向边**（例如在图的副本上
   加 `shared/fleet-core.mjs -> worker/host/orca-runner.mjs` 这种显然成环的边），
   断言它**确实报出一条环**。这条防的是「检测器根本检不出环，所以第 1 条永远绿」。
   做法要求：判定逻辑与自证逻辑共用同一个函数，不许写一份影子实现（抄
   `editor/size-budget.test.ts:126` `violationOf()` 那个现成形状）。
3. **叶子是真的叶子**：`shared/fleet-wrap-up.mjs` 的 `staticSpecifiers()` 结果为空数组。
4. **文案没搬坏**（值断言，不许写成「读得到就算过」）：
   `FLEET_WRAP_UP_MARKER` **全等于** `'【fleet 收尾】'`；`FLEET_WRAP_UP_DIRECTIVE`
   **全等于整段字面文本**（把 161 字符那串原样写进断言）；`DIRECTIVE.length === 161`；
   `DIRECTIVE.startsWith('\n\n' + MARKER)`。再补一条语义钉子：从 `orca-runner.mjs` 导出的
   `applyFleetWrapUp(applyFleetWrapUp(raw).text)` 里 `FLEET_WRAP_UP_MARKER` **只出现一次**——
   这才是「两侧拼同一份文本」的产品意图，光比常量相等钉不到它。
5. **只有一个定义点**：扫 §1.2 那个模块集的源码，断言含 `const FLEET_WRAP_UP_MARKER =` 的文件
   **恰好一个**且就是叶子。这条抓的是「在 orca-runner 里再抄一份」这种最像省事的复发。

## 4. 门禁与基线（评审侧会逐条自己重跑，报告里的数对不上就是失分）

- 全量套件：cwd `plugins/fleet-console`，绝对入口
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`。
  **基线 63 文件 / 2298 测试**（2026-12-14 主线 `3b98a153` 实测）。只认这条命令自己的退出码，
  不许 `... | tail`（管道拿到的是 tail 的 0）。
  **不许传 `--reporter=basic`**——vitest 5 删了它，会给你一条 `EXIT=1` 的 Startup Error，长得像测试挂了。
- lint：见 §2.4，回到 0 warning 才算做成。
- 格式：`plugins/fleet-console/**` 在工作树里直接 `oxfmt --check` 会**假红**
  （`core.autocrlf=true`，而 `.gitattributes` 只把 `*.ts/*.tsx/*.html/*.svg` 钉成 `eol=lf`，`.mjs` 跟着 autocrlf）。
  正确判据：把 blob 以 **LF** 写到**放着 `.oxfmtrc.json` 的仓库外临时目录**，用**绝对路径**
  `node D:/project/orca-fleet-console/node_modules/oxfmt/bin/oxfmt --check <file>` 判。
  主线源码普查在 `3b98a153` 之后是 **126 文件 / 0 红**，你新增的文件必须保住这个 0。
- 额度（评审侧 `git show HEAD:./<f> | grep -c ''` 实测）：`fleet-hooks.mjs` **775/800**、
  `orca-runner.mjs` **2849/2850（只剩 1 行余量，本单应当是净减）**、
  `entry-module-graph.test.mjs` **190/默认 600**、`size-budget.test.ts` 自己也在扫描范围内。
  `shared/fleet-wrap-up.mjs` 与 §3 的落点都要登记，额度按**落库实测**向上取整到 50，
  并写明取整依据。**既有格只准变严或持平**：行数真降下来就同笔下调，别留旧额度当纪念碑；
  要抬任何一格都算失分。

## 5. 纪律（越界即返工）

- **零改动清单**：收尾指令的任何字符（含 `\n\n` 前缀与三个圈号）、幂等判据
  （`fleet-hooks.mjs:747` / `orca-runner.mjs:403` 的 `includes(FLEET_WRAP_UP_MARKER)`）、
  尺寸护栏的两个上限 `fleet-hooks.mjs:42` `FLEET_PROMPT_MAX_BYTES = 32 * 1024` 与
  `orca-runner.mjs:371` `WRAP_UP_PROMPT_MAX_LENGTH = 32 * 1024`（这对「同值双名」是真的耦合、
  也确实没有执法点，但那是**另一单**，本单不许顺手合并它，也不许在交付报告里把它说成已解决）、
  `isHeadlessAgentKind` 与 `HEADLESS_AGENT_KINDS` 的位置与实现、`shared/fleet-protocol.mjs` 的取值、
  `worker/surface/**` 与 `worker/host/deps-shell*.mjs`（隔壁单写域）。
- **不许改这三个测试文件的任何一行**：`fleet-hooks.test.mjs`、`orca-runner.test.mjs`、
  `fleet-scheduler.test.mjs`。它们从 hooks 拿那两个常量，靠 §2.2 的再导出继续成立。
  交付报告的 diff 里出现这三个文件名 = 返工。
- 不许改 git config、不许建/删/动 `node_modules` 里任何东西（含链接）、不许跑
  `pnpm install|exec|run`、不许在 `plugins/fleet-console` 跑 `check:changed` / `tc:web`。
- 分段提交，至少三笔：①`shared/fleet-wrap-up.mjs` + hooks/runner 换来源（**纯搬迁，必须无行为变化**，
  评审侧会把搬迁前后的常量逐字节比对）；②§3 的模块图断言；③额度登记（若与 ①② 不同笔）。
- 临时脚本一律写到仓库外（`%LOCALAPPDATA%/Temp/…`），别塞进 `plugins/fleet-console`。

## 6. 交付报告必须回答

1. 改动后 `fleet-hooks.mjs`、`orca-runner.mjs`、`shared/fleet-wrap-up.mjs` **各自完整的 import
   语句清单**（含再导出那几行原文）——我要看方向，不要看结论。
2. lint 命令的实测原文两行（`Found N warnings and M errors.` + `Finished … on K files`）。
   没回到 0 warning 就是没做成，别用「已消除环」这种话代替读数。
3. §3.1 那条全图断言在你机器上扫到多少节点、多少边、几条环；§3.2 变异自证喂进去的人造边是什么、
   报出的环路径原文贴出来。
4. 四个文件的搬前/搬后实测行数，以及 `shared/fleet-wrap-up.mjs` 与 `entry-module-graph.test.mjs`
   各登记成多少、写在 `size-budget.test.ts` 哪一行。
5. 你自己跑过哪几刀反向取证。至少必须含：①把叶子里 `FLEET_WRAP_UP_MARKER` 改一个字
   （§3.4 应红）；②把 `orca-runner.mjs` 的 import 改回 `../hooks/fleet-hooks.mjs`
   （§3.1 与 §3.5 都应红——**这一刀就是那条环复发**）；③把 §3.1 的 glob 写错成扫不到文件
   （防空扫描的锚应红）；④在 `orca-runner.mjs` 里再定义一份 `const FLEET_WRAP_UP_MARKER = 'X'`
   （§3.5 应红）。每刀贴退出码与红用例名；刀完必须把工作树还原并证明还原到位。
