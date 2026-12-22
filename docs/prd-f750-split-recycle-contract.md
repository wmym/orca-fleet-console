# F-750：两格零余量把回收类单子全卡死了——先拆墙，只搬纯东西，行为一字不变

## 0. 这单只做一次动作

把 `worker/surface/recycle.mjs` 里**已经是 `export` 的常量表与纯函数**逐字节搬进新格
`worker/surface/recycle-contract.mjs`，并把 `worker/host/deps-shell-contract.test.mjs` 里那三条
`RECYCLE_*` 枚举成员用例搬进 `worker/surface/recycle-contract.test.mjs`。**判据、处置、审计、闸门
一行都不许搬**。搬完把额度表里那两条贴墙的数字同笔下调。

立单依据是上一波 §43.5.4 那条自己写下的账：`recycle.mjs` **900/900**、
`deps-shell-contract.test.mjs` **350/350**，两格余量为零。§43.6 里挂着的 `repo_unresolved` 零覆盖补刀
与 F-748b 批量回头清，都必须在 `recycle.mjs` 这一格里加东西——不拆就一步都动不了，而本仓的规矩是
**加用例前先拆墙，不许删别的用例腾地方**。

### 0.1 为什么这一刀不违反表里那条"不给拆模块放行"

`editor/size-budget.test.ts:98-100` 的旧批注原文：

> 仍不给拆模块放行：recycle.mjs 854 行的闸门是「一条写命令都不发」的安全闸，拆薄会把判据与
> 处置拉开，反而看不清谁拦住了删除；真正的拆分留给 F-726 那条主线去做。

那条拒绝针对的是**把判据和处置拉开**。本单的接缝恰好相反：`PENDING_SHELL_REASONS`（F-748 那条
回头清的入选集合）、`assertRecycleParamKeys`（F-734 的入参闭集闸）、`failureShape`、`positiveInt`、
`summarize`/`snippet`/`safeExists`、以及 `createRecycleSurface` 整个闭包体**全部留在原地**，搬走的
只有"文本怎么解析""枚举有哪几个值"这类没有任何副作用的形状件。**拦住删除的那几行一个字都不动**，
所以这条拒绝不被推翻，被绕开。此处把它写进表注释，别留成纪念碑。

## 1. 现读证据（评审侧 2026-12-14 在主线 `26c51a65` 上实测）

`wc -l`：`recycle.mjs` **900**、`deps-shell-contract.test.mjs` **350**、`recycle.test.mjs` 1443（额度
1450，余 7——所以本单不许往这一格加行，只准改 import 段）、`recycle.git.test.mjs` 见表。

`shared/fleet-protocol.mjs` 只在注释里提到 `RECYCLE_*`（:215/:235/:252），**没有任何 import**：
`grep -n "recycle" shared/fleet-protocol.mjs` 命中的全是文档行。跨模块"引用"这两个符号的地方只有两处，
且都是**注释而不是 import**——`worker/host/worktree-deps.mjs:592` 明确写着「与 `surface/recycle.mjs` 的
`recyclePathKey` 同口径，但这里**不 import 它**——那是 surface 层」；`worker/host/task-actions.mjs:403`
同理只是照形状说话。所以本单不会碰 host↔surface 的分层口径。

真正 import `recycle.mjs` 的只有 5 处：`worker/main.mjs`（取 `createRecycleSurface`，不受影响）、
`recycle.test.mjs`、`recycle.git.test.mjs`（只取 `createRecycleSurface`）、`deps-shell.test.mjs`（只取
`createRecycleSurface`）、`deps-shell-contract.test.mjs`（取 4 个符号）。**外部消费者全是测试**，
因此不需要在 `recycle.mjs` 里留再导出的别名层——参照 F-742 的口径「收尾常量只有一个定义点」，
让测试直接 import 叶子。

## 2. 要求（每条都给机读判据）

### 2.1 新格 `worker/surface/recycle-contract.mjs`

从 `recycle.mjs`（`26c51a65` 态）**逐字节**搬下这 10 段，行号即搬动清单，连 JSDoc 与 `/** */` 注释
一起走，**一个字都不许改写、不许重排、不许"顺手补注释"**：

| 原行段  | 内容                                                                                                                                                        | 额度  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 88–97   | `FLEET_BRANCH_NAMESPACE` / `RECYCLE_READ_TIMEOUT_MS` / `RECYCLE_WRITE_TIMEOUT_MS` / `DEFAULT_RECYCLE_CONCURRENCY`（`:98` 的 `STDERR_SNIPPET_MAX` **留下**） | 10 行 |
| 100–115 | `RECYCLE_SKIP_REASONS`（`:116` 的 `PENDING_SHELL_REASONS` **留下**）                                                                                        | 16 行 |
| 118–132 | `RECYCLE_OUTCOMES`                                                                                                                                          | 15 行 |
| 134–141 | `RECYCLE_DIRECTORY_STATES`                                                                                                                                  | 8 行  |
| 143–151 | `RECYCLE_AUDIT_KINDS`                                                                                                                                       | 9 行  |
| 153–162 | `RECYCLE_PARAM_KEYS`                                                                                                                                        | 10 行 |
| 166–198 | `parseWorktreeList`                                                                                                                                         | 33 行 |
| 206–217 | `recyclePathKey`                                                                                                                                            | 12 行 |
| 219–242 | `matchRepos`                                                                                                                                                | 24 行 |
| 259–267 | `isDirtyGateRefusal`                                                                                                                                        | 9 行  |

合计 148 行。新格**不 import 任何东西**（这 10 段只依赖 `process.platform` 与自身）。段与段之间的空行
照原样带过去。实测预期：新格落在 **155–190 行**。

### 2.2 不许留 shim

`recycle.mjs` 需要这些符号，就 `import { ... } from './recycle-contract.mjs'`；**不要**写
`export * from` 或再导出清单——留一层别名就把「符号只有一个出口」变成两个，下一波读代码的人得先
解一遍重定向才知道枚举真正住在哪儿。现读这把尺最硬：
`grep -c "^export " worker/surface/recycle.mjs` = **14**（13 个常量/纯函数 +
`createRecycleSurface`），而 2.1 那 10 段正好含全部 13 个，所以**搬完这一列必须等于 1**——不等于 1
就是搬漏了，或者偷偷留了别名层。三个测试文件（`recycle.test.mjs`、`deps-shell-contract.test.mjs`）
只改 import 的来源行，**断言、用例名、`it()` 条数一律不改**。

### 2.3 不可移动清单（本单的安全接缝）

以下 token 在 `recycle.mjs` 里**必须原样存在**（搬前测得的次数，搬后必须一字不少）：
`PENDING_SHELL_REASONS`、`assertRecycleParamKeys`、`RECYCLE_AUDIT_KINDS.skipped` 的那次
`audit(...)` 调用、`describeShellSweep(await sweepDepsShell(`、`createRecycleSurface`、
`failureShape`、`positiveInt`、`STDERR_SNIPPET_MAX`、`summarize`、`snippet`、`safeExists`。
回执里贴一条命令的原文输出自证：
`grep -c "PENDING_SHELL_REASONS\|assertRecycleParamKeys\|sweepDepsShell\|createRecycleSurface" plugins/fleet-console/worker/surface/recycle.mjs`
（现读该命令返回 **12**：`:81`/`:116`/`:275`/`:296`/`:309`/`:312`/`:315`/`:596`/`:640`/`:646`/`:808`/`:809`，
这 12 行全在 2.1 的可搬段之外，所以**搬后必须仍是 12**；少一行就是有人把闸门或 F-748 通道一起搬走了）。

### 2.4 拆第二格

`deps-shell-contract.test.mjs` 的 `describe('F-741 §2.2.2 闭集的字面成员…')` 里那三条
`RECYCLE_PARAM_KEYS` / `RECYCLE_OUTCOMES` / `RECYCLE_DIRECTORY_STATES` 成员用例（**现读 :104–130**）
整段搬进新格 `worker/surface/recycle-contract.test.mjs`，`DEPS_SHELL_REASONS` 那条（:131–133）**留下**
——它是 deps-shell 自己的枚举。搬完把 `RECYCLE_*` 的三个 import 从该文件删掉（`createRecycleSurface`
留在 :282/:306 的用途不许动）。三条用例的文案与期望数组**逐字节照搬**，枚举成员测试住哪儿不重要，
钉住"一个不多"这件事必须继续成立。实测预期：`deps-shell-contract.test.mjs` 落到 **315–330**，
新测试格 **45–65 行**。

### 2.5 额度表同笔下调（`editor/size-budget.test.ts`）

- `'worker/surface/recycle.mjs'`: 900 → **实测值向上取整到十位**（不得高于实测 +10，也不得留 900 当纪念碑）；
- 新增 `'worker/surface/recycle-contract.mjs'`: ≤190；
- `'worker/host/deps-shell-contract.test.mjs'`: 350 → 实测值向上取整到十位；
- 新增 `'worker/surface/recycle-contract.test.mjs'`: ≤65。
  四条都要带一行说明"实测 N 行"的注释，口径照表里 `deps-shell.test.mjs` 那格的写法。
  表里不许出现文件已不存在的幽灵条目，也不许把任何旧额度往上松。

### 2.6 行为零变化的机读定义

- `vitest run`：**66 个文件、2351 个用例，全绿**。文件数 65→66（新增那格测试），**用例数必须仍是 2351**，
  少一条就是搬丢了，多一条就是越界加东西。
- oxlint：0 error 0 warning（搬完最容易留"import 了没用"，这一条会红）。
- 两格 `.mjs` 与新格都过 `oxfmt --check`。
- 生产库不许被这单碰：本单不发任何 `fleet.recycle{apply}`。

## 3. 交付

分件提交（建议 3 件：新格 + `recycle.mjs` 改 import、第二对格子、额度表），每件的 numstat 写进回执，
并给一张**逐段对照表**：原 `recycle.mjs` 行段 → 新格行段。评审侧会拿 `git show` 双侧行段做等值比对，
对不上按"改写"判负，不按"等价"放过。回执另贴 §2.3 那条 grep 的原文输出与 §2.6 的四个数字。

## 4. 非目标

不改任何判据顺序与 reason 枚举成员；不新增用例（含 `repo_unresolved` 覆盖，那是下一单）；不动
`recycle.test.mjs` 的断言与行数（只准改 import 来源，改完仍 ≤1450）；不动 `PENDING_SHELL_REASONS`
与 `:808-809` 那段 F-748 通道；不碰 `node_modules`、不跑 `pnpm install/exec/run`、不 push、不开 PR、
不用 `git add -A`、不用 `--no-verify`。

## 5. 验收（评审侧亲跑，不信回执）

1. 双侧行段等值：对 §2.1 那 10 段逐段取 `git show <base>:recycle.mjs` 与原行段 vs
   `git show <tip>:recycle-contract.mjs` 与新行段，做去尾空白后的逐行比对，**要求 10/10 全等**。
2. 四闸自跑：绝对路径 `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`
   （cwd `plugins/fleet-console`）、oxlint、两格 `oxfmt --check`、`blob-fmt-check.cjs`。
3. 变异刀至少三把，各自只该红对应那一条：
   K1 把新格里 `RECYCLE_PARAM_KEYS` 多加一个键 → 只有那条"就这五个键"红；
   K2 把搬过去的 `recyclePathKey` 改成不折叠反斜杠 → `recycle.test.mjs` 里点名它的那条红；
   K3 把 §2.4 搬家的三条用例之一删掉而不同步表 → 用例数从 2351 掉下来（这一刀验的是"搬家没搬丢"）。
4. `entry-module-graph.test.mjs` 那条"全图 0 环"必须仍绿——新格只被 `recycle.mjs` 单向 import，
   一旦谁把方向反过来（新格 import 回收面）就是造假红的第一现场。
