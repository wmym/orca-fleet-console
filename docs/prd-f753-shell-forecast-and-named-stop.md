# F-753 · 干跑要能预报壳、收尾要能点名卡在哪一格（含 `recycle.mjs` 腾行）

## 0. 这一单只做两件事

1. **收尾证词点名停止位置**：`describeShellSweep`（`worker/host/deps-shell.mjs:81`）现在只吐
   `depsShell=<tag>(<errno>) links=N dirs=M`，**不说是停在外层 `rmdir(root)` 还是停在某一条子项上**。
2. **干跑预报壳**：`fleet.recycle` 干跑（不带 `apply`）对 skip 条目一律给 `directory: null`
   （`worker/surface/recycle.mjs:307` 的 skip 工厂），于是「这次 apply 究竟会对几处残留目录发后扫」
   在干跑里**完全读不出来**——而 `totals.dirPending`（`:705`）又只认 `outcome === 'recycled_dir_pending'`，
   skip 条目进不了任何一列。

附带第三件（为了让第 2 件装得下）：从 `recycle.mjs` 抽一段形状件出去，**同笔下调**它的额度。

### 0.1 为什么这两件事值得开单（不是补覆盖率数字）

回收面是全插件唯一的破坏性面，而它的**预报**与**事后诊断**目前是断的：评审侧 2026-12-14 在合并尖
`a83b5452` 现跑现证——

- 干跑 `{allRepos:true}` → 199 行里 **12 条 `skip/repo_unresolved`**，逐条 `directory:null`、`detail:null`。
  这 12 条里有 7 条盘上真有残留目录。也就是说：**干跑读不出后扫会动几处**，只能靠我去 `readdir` 对盘。
- 逐单 `fleet.recycle{apply:true, repo:'D:/project/orca-fleet-console', taskId}` 收了这 7 处：**3 处当场清掉**
  （`depsShell=cleared links=0 dirs=1`），**4 处仍报 `depsShell=io_failed(EBUSY) links=0 dirs=0`**——
  而这 4 个目录 `readdir` 是**彻底空**的（`n=0`，连 `node_modules` 都没了）。
  `links=0 dirs=0` 只能反推「什么都没删成 ⇒ 停在最外层 `rmdir`」，**这个结论是读出来的而不是写出来的**。
  下一次如果有人把它误读成「里面还有一条删不掉」，就会往「加重试」的方向改代码，而真相是句柄在进程手里
  （台账 §47.7 记过：`git worktree remove --force` 退 0 而目录仍在是这格的常态形状）。

这两条都是**证词质量**缺陷：改它们不改变任何删除语义，但直接决定下一次回收是「看得见再动手」还是
「盲动手」。

### 0.2 明写一条安全底线（违反即判负）

**干跑绝不发删除，绝不许为了预报去调 `sweepDepsShell`。** 预报只准用已经注入好的 `exists()`
（`pathExists`，一次 stat）。apply 路径的后扫触发条件（`:666-668` 的 `apply && taskId !== '' && reason ∈
PENDING_SHELL_REASONS && exists`）**一个字都不许多动**。

## 1. 立项实测（评审侧 2026-12-14 在 `a83b5452` / 台账 `f9303013` 现跑现读）

| 事实                                                                      | 实测位置（现读）                                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `describeShellSweep(sweep)`：只有 tag + errno + 两个计数                  | `worker/host/deps-shell.mjs:81-85`                                       |
| 根目录 `rmdir` 是唯一能同时验「真空了」与「没被占用」的那一次 syscall      | `:145`（失败分支 `:146-155`，`ENOTEMPTY → 'residual'`，余为 `io_failed`） |
| `verdict()` 的统一返回形状（`ok/removedLinks/removedDirs/refused/reason/errno/alreadyGone`） | `:160-171`                          |
| `stop(why)` 是唯一的「停手」构造器，**条目名在它手里被丢掉**              | `:193-195`                                                               |
| 只读计数侧的两个停手点（`readdir` 失败 / `lstat` 失败）                  | `countEntries` `:203`，停手在 `:208` 与 `:215`                           |
| 删除侧的五个停手点（`readdir`/`lstat`/`unlink`/认不出 reparse/子层回收） | `sweepDir` `:230`，停手在 `:236/:245/:252/:259/:268`                     |
| skip 条目工厂把 `directory` 写死 `null`                                   | `worker/surface/recycle.mjs:307`                                         |
| `totals` 的键在此装配（`skipped:0` `:543`、`dirPending:0` `:546`）        | `:541-550`                                                               |
| `dirPending` 只认 `outcome === 'recycled_dir_pending'`                    | `:705`                                                                   |
| 干跑里 candidates 的 `directory` 写 `'unchecked'`                        | `:692`（枚举见 `recycle-contract.mjs:50-55`：`present/pending/removed/absent/unchecked`） |
| `PENDING_SHELL_REASONS`（本单预报要复用的那个闭集）                       | `:103` = `new Set(['repo_unresolved','worktree_unregistered'])`          |
| 后扫通道（本单**不许动**的那段）                                          | `:666-668`                                                               |

额度（现读 / 表额度 / 余量）：`deps-shell.mjs` **276/300（余 24）**、`deps-shell.test.mjs` 344/350、
`deps-shell-contract.test.mjs` **318/320（余 2）**、`recycle.mjs` **759/760（余 1）**、
`recycle-contract.mjs` **159/190（余 31）**、`recycle.test.mjs` **1592/1600（余 8）**、
`size-budget.test.ts` 207（不在自己表里）。**所以本单的新用例一律落新格**（见 §2.4），
`recycle.test.mjs` 只准在 §2.5 点名的那一行上有变化。

连带面实测（决定 §2.2 的破坏半径，交付方逐个复核并照实报）：

- 精确 `expect(...totals).toEqual({...})` 全仓**只有 1 处**：`recycle.test.mjs:1334`——加一列键它就红。
- 精确 `items[0]).toEqual(` / `items).toEqual(` 共 6 处，分布在 `main-wiring.test.mjs`、`observer.test.mjs`、
  `recycle.git.test.mjs`、`recycle.test.mjs` 四格——给 skip 条目新填 `directory` 可能撞它们。
- 全仓**没有任何用例钉着「vitest 文件数 = 66」**（实测 `grep -rn "toBe(66)" --include=*.test.*` 只命中
  `usage.test.mjs:42` 的 `toBe(60)`，与文件数无关）→ 本单新建格子安全。

## 2. 方案

### 2.1 收尾证词点名停止位置（只动 `deps-shell.mjs` 一族）

`stop(why)`（`:193`）与 `verdict()`（`:160`）之间加一条**可选**的停止位置，`describeShellSweep` 把它拼进 tag：

- 形状：`depsShell=<tag>(<errno>)@<where> links=N dirs=M`，其中 `<where>` 只有三种取值——
  **`root`**（停在 `:145` 那次根 `rmdir`）、**`count`**（停在 `countEntries` 的 `:208`/`:215`）、
  或**失败子项的 basename**（`sweepDir` 那五个停手点，只给 `name`，即 `readdir` 吐出的那一段）。
- **绝不许出现绝对路径、不许出现 `dir` 前缀、不许拼 `root`**：证词会进回收响应体，路径原文是红线
  （F-752 §48.5-3 刚因这条口径翻过一次车，本单把它写成断言）。
- 没有停止位置时（`ok:true` / `alreadyGone` / `not_a_shell` / `too_many` 这些**没走到停手**的态）
  **不拼 `@`**，保持现有读数一字不差——存量断言全在 `depsShell=` 前缀上，后缀缺席是兼容的。
- 别改 `verdict()` 已有键的语义，别改三个计数的口径，别给 `sweepDepsShell` 加新参数（`:61` 那段注仍然成立）。

### 2.2 干跑预报壳（动 `recycle.mjs` + `recycle-contract.mjs`）

对**判据没过的 skip 条目**：当 `reason ∈ PENDING_SHELL_REASONS` 且 `exists(worktreePath)` 为真时，
把它的 `directory` 从 `null` 改成 `'present'`，并在 `totals` 增一列 **`shellsPending`** 数这些条目。

- 计数与判据一律做成**纯函数放 `recycle-contract.mjs`**（余 31 行），`recycle.mjs` 里只留调用与一次 `exists()`。
  本单不许为了塞代码去改别的格子的额度，也不许用 `//` 挤行——**净增必须靠 §2.3 腾出来**。
- **只统计、不动手**：预报路径上除 `exists()` 之外不许起任何 fs 写、任何 git、任何 `sweepDepsShell`。
- apply 态的后扫（`:666-668`）之后该条目的 `detail` 照旧写 `depsShell=...`；**预报不改 `detail`**，
  也不改 `skipped` / `skippedByReason` / `dirPending` 三列的任何口径（`dirPending` 仍只认
  `recycled_dir_pending`，预报是**新的一列**，别去并它）。
- `RECYCLE_DIRECTORY_STATES`（`recycle-contract.mjs:50-55`）**不新增枚举值**——预报复用 `present`。
- 反向对照必须有：**不在集合里**的 skip 条目（如 `outside_namespace`、`not_merged`、`worktree_dir_absent`）
  `directory` 仍为 `null`。少了这条，把判据写成「所有 skip 都报 present」也全绿。

### 2.3 给 `recycle.mjs` 腾行（同笔，净增 ≤ 0）

`recycle.mjs` 现读 **759/760**。按 F-750 的先例办：从本文件抽**一段**（建议抽 skip/detail 证词成形那一族，
或 `totals` 装配那一段）到 `recycle-contract.mjs`，`recycle.mjs` 只留一行 import 来源；抽完同笔把额度表
那一行由 `760` 下调到「实测 + 向上取整到十位」。**硬约束**：

- 本单结束时 `recycle.mjs` 行数 **≤ 759**（即§2.2 的接线必须被抽段吃掉，净增为 0 或负）；
- `grep -c '^export '` 的出口数、判据 token 的行数不变（拆格三把尺，台账 §47.6 立的）；
- 不许动 `recycle.git.test.mjs:309-311` 那条三选一容忍（它是平台容忍，不是漏网）。

### 2.4 白名单格子（除此之外一格都不许多动）

`worker/host/deps-shell.mjs`、`worker/host/deps-shell.test.mjs`、`worker/host/deps-shell-contract.test.mjs`、
`worker/surface/recycle.mjs`、`worker/surface/recycle-contract.mjs`、`worker/surface/recycle.test.mjs`、
`worker/surface/recycle-forecast.test.mjs`（**新建**，走测试默认档 600，不许进额度表抬它）、
`editor/size-budget.test.ts`。**八格。**

新格 `recycle-forecast.test.mjs` 承接 §2.2 全部新用例；**夹具不许抄第二份**——`makeGit` / `cleanWorld` /
`surfaceOf` / `row` / `makeStore` 若需要，从 `recycle.test.mjs` 里 `export` 出来复用（导出即新增行，
计入 §2.5 那笔），别在新格里重写一遍——「一个清单写两处」正是 F-742 之后要防的事。

### 2.5 额度改口（评审侧点名，逐字照做）

`editor/size-budget.test.ts` 只准动两行：§2.3 那一行的 `760 → 实测+十位`；以及若 `recycle.test.mjs`
因导出夹具而超过 1600，**不许自行放宽**——停下来照实报差几行，宁可把夹具留在原地。其余格子额度一律不动。

## 3. 交付

三笔提交，各自可独立回退：

1. `test+feat(F-753): 收尾证词点名停止位置` —— 只动 deps-shell 一族（§2.1）。
2. `feat(F-753): 干跑预报待后扫的残留壳 + recycle.mjs 抽段腾行` —— §2.2 + §2.3 + 新格 + §2.5 的额度行。
3. （若你判断必须再拆一笔）按你的切分，但每笔都得是能独立回退的完整意图。

回执要含：停手点 → `<where>` 取值的**映射表**（七个停手点各自点名成什么）、预报正向与反向对照两条用例的
断言原文、§2.2 连带面的**实测清单**（§1 那 1 处精确 totals 断言与 6 处精确 item 断言你实际撞了哪几条、
怎么处置）、抽段的段落名与 `recycle.mjs` 抽前/抽后/加完接线后的**三个行数**、`grep -c '^export '` 抽前抽后、
以及四闸退出码与汇总行原文（**vitest 文件数 66 → 67**，用例数 2379 + 你的新增且 `skipped=0`）。

**别在回执里预测任何刀的影响面**——上一波我自己在刀表里预测错两条（M5 红错了用例、M4 说会语法崩结果不会）。
你只报实测，预测由我来写、由我来打脸。

## 4. 非目标

- 不做批量后扫面（不新增第 17 个请求面，不动 `REQUESTS`，权威尺仍是 16）。
- 不加 `sweepDepsShell` 重试（F-739 §2 明写「一次为限、绝不重试」，本单不推翻它）。
- 不动 `PENDING_SHELL_REASONS` 成员、不新增 reason / outcome / directory 枚举值。
- 不碰盘上任何真实残留目录（那 4 处 EBUSY 空壳由评审侧走定点回收处置，不需要代码）。
- 不补 `terminal_close_failed` / `resetTicks` / 23 份旧 docs 格式归一。

## 5. 验收

四闸（评审侧在**合并后的干净主线**上重跑；命令与 cwd 写死，分支尖那一遍数字应与这一遍完全相同，但**只有这一遍算数**）：

| 闸         | 口径                                                                                                                            | 期望                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| vitest     | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console`                                | `RC=0`；**文件数 66 → 67**；用例数 `2379 + 本单新增`；`Tests` 行无 skipped |
| oxlint     | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | `RC=0`，**0 warnings / 0 errors**，被扫 **134** 文件（本单新建一格）       |
| 格式权威   | 提交态 LF blob 逐格 `oxfmt --check`（动过的生产格 + 全部测试格）                                                                 | 每格 `exit=0 matched=1`                                                    |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console`                                                                               | 0 字节                                                                     |

结构尺（不过即判负）：

- `grep -c "shellsPending" worker/surface/recycle-contract.mjs`（或 `recycle.mjs`）**≥1**，测试侧 **≥2**（正向 + 反向对照）。
- `grep -n "@" worker/host/deps-shell.mjs` 里 `describeShellSweep` 拼 `<where>` 那条**在场**，且
  `grep -rn "path.relative\|root + \|\`\${dir}\|path.join" describeShellSweep 段` 命中 **0**（证词里不许出现路径拼接）。
- `recycle.mjs` 行数 **≤ 759**、`grep -c '^export '` 抽前后不变、`recycle.git.test.mjs` 对 base **零 diff**。
- 干跑用例里断言 `git.writes()` 为空**且** `sweepDepsShell` 没被调过（用现成的注入缝或 `vi.mock`，
  别为此开新缝）。

反查刀（**评审侧亲跑，全量 vitest**；每刀只允许点名目标用例红，连带红照实全数列进台账——上一波 M2 连带 4 条我如实记了）：

| 刀  | 注入                                            | 必须红                                                            |
| --- | ----------------------------------------------- | ----------------------------------------------------------------- |
| K1  | 删掉 `describeShellSweep` 里拼 `@<where>` 那段 | 点名用例红；`ok:true` 那条存量用例**不许**跟着红（后缀缺席即兼容） |
| K2  | 把根 `rmdir` 停手点的 `<where>` 写成子项名      | 根态点名用例红                                                    |
| K3  | §2.2 判据里删掉 `PENDING_SHELL_REASONS.has(...)` | 反向对照条红（所有 skip 都报 present）                            |
| K4  | 预报里去掉 `exists()`（一律 present）            | 「目录已不在 ⇒ `directory` 仍 null」那条红                         |
| K5  | `totals.shellsPending` 恒 0                      | 预报正向用例红；`skipped` / `dirPending` 存量断言不许跟着红        |
| K6  | 把后扫挪到干跑（去掉 `apply &&`）                | **必须红，且红得离谱也算数**：这条是安全底线，红线级               |

## 6. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；计数口径
`ls -A` = **770**）；不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` /
`check:changed` / `tc:web`；分段提交、不用 `git add -A`、不用 `--no-verify`、不 push、不开 PR、不 force；
判红绿只认命令自身退出码（禁止 `命令 | tail` 再看 `$?`）；**本单不许发任何 `fleet.recycle{apply}` 到真库、
不许 `rm` 任何真实工作树目录**（预报逻辑全在假 `execFile` / 假 `pathExists` 里）；仓库里不留临时脚本
（探针一律写到 `%LOCALAPPDATA%/Temp/fleet-review/`）；仪器口径——vitest 绝对路径 + `cwd=plugins/fleet-console`、
oxlint 的 cwd 是仓库根、oxfmt 入口无 `.js` 后缀、格式权威只认提交态 LF blob（工作树是 CRLF，`--check` 会假红）。
