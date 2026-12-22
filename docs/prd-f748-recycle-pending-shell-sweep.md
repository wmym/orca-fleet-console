# F-748：`recycled_dir_pending` 之后没人回头清——给「点了回收但壳还在」这一格接上收尾器

## 0. 这一单只有一个动作

在 `worker/surface/recycle.mjs` 的 **apply 分支**里，当**调用方点名了 `taskId`**、而该行的判据结论是
`repo_unresolved` 或 `worktree_unregistered`（= git 已不认识这个路径）**且目录仍在**时，对
`item.worktreePath` 原值补一刀 `sweepDepsShell(...)`，并把 `describeShellSweep(...)` 的证词写进
`item.detail`。**disposition / reason / totals 一概不改**（这行仍然是 `skipped`，它没有被「回收」过，
只是残留目录被收掉了）。

`worker/host/deps-shell.mjs` 那个 link-safe 收尾器**已经在** `recycle.mjs:595` 接上了，但它只在
「本行刚刚成功注销 worktree」这条路上被叫到。注销之后 `git worktree remove` 在 Windows 上删不掉目录
（EBUSY），下一次再发同一个 `taskId` 时 `resolveTopology` 已经问不出拓扑，于是走到 `:463`
`skip('repo_unresolved')` **就返回了，收尾器一次都不会被叫**——这正是 `deps-shell.mjs:7` 自己写下的抱怨：
「pending 之后没有任何东西回头收尾」。本单把这条回头路接上，仅此一条。

## 1. 现读证据（评审侧 2026-12-14 在主线 `b3dc075e` 上实测）

### 1.1 现场真有 32 行「目录还在」，其中 11 行是本单要收的壳

生产库 `%APPDATA%/orca/plugins-data/fleet-console/fleet.db` 只读现读：`status in ('done','failed')`
共 **195 行**，其中 **32 行的 `worktree_path` 在磁盘上仍然存在**。逐个 `readdirSync` 分型：

| 形状                                                                             | 行数 | 具体                                                                                     | 收尾器会怎么判                                                                                      |
| -------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 顶层已空（0 项）                                                                 | 9    | orca 侧 T-157/158/160/168 + DeepTutor 侧 T-4/5/7/8/9                                     | `top.length===0` 过 `:115` ⇒ 直接 `rmdir`（壳本来就该没了）                                         |
| 只剩一个 `node_modules`，而**它本身就是一条指向主仓 `node_modules` 的链接**      | 3    | T-161/162/163（`readlink`/`realpath` 均 = `D:\project\orca-fleet-console\node_modules`） | 顶层恰为 `{DEP_LINK_REL}` ⇒ 走 `sweepDir`，**`lstat` 报链接 ⇒ `unlink` 链接本身**，目标一根毛都不动 |
| 只剩一个真目录 `node_modules`，壳内 **links=1011 dirs=76 files=0**，全部指回主仓 | 4    | T-177/178/179/180                                                                        | 逐条 `unlink` + 自底向上 `rmdir`，永不跟着链接进目标                                                |
| 41–50 项、含 `.git` 的**真工作树**                                               | 16   | orca 侧 10 个（T-45/61/75/92/95/108/115/126/135/156）+ DeepTutor 6 个（T-11…T-16）       | 顶层不止 `DEP_LINK_REL` ⇒ `:115` 前置否决 `not_a_shell`，**一条都不删**                             |

**第二型是本单最危险的一格**：`agent-T-161/node_modules` 不是目录，是指向主仓依赖的链接。任何
「看着像壳就 `rm -r`」的写法穿透它，吃掉的是主仓 `node_modules`（用户红线：绝不往主仓 node_modules 写）。
`deps-shell.mjs:19` 那条「只按 `lstat` 分派」的规矩就是为它立的；本单不许绕过收尾器自己写删除。

**顺带现读到一条与本单相邻、但本单不修的泄漏**（记进台账，别在 this diff 里动它）：`git worktree list`
在册 **11** 条 orca 工作树，而 `done/failed` 行只指到其中 **10** 条——`T-193` 那行的
`worktree_path` 已被续跑改成 `…/agent-T-193-2`（磁盘上不存在），老壳 `…/agent-T-193` 仍在册却**没有任何
任务行指向它**。回收面是按 DB 行遍历的，所以这类「多轮任务的第一轮壳」从设计上就看不见，永远进不了
任何 disposition。本单的收尾器救不了它（够不着），别顺手扩面。

### 1.2 为什么「点名 `taskId`」是这一刀的合法边界（不是偷懒）

`:816` 那个范围闸只对 **candidate** 生效，而 pending 壳在 `:463` 就被跳掉，此时
`item.mainPath === null`（只在 `:466` 之后才赋值）——**收尾器根本不知道这行属于哪个仓**。既然范围
无从判定，就不许在全量扫描（`taskId` 省略）时替调用方决定删哪个项目的目录：库里同时挂着
orca-fleet-console 与 **DeepTutor** 两个项目的行，一次无人点名的批量收尾会跨项目删东西。
所以本单的触发条件里 `taskId !== ''` 是**安全前置**，不是可省的糖。

### 1.3 可行性（逐条现读）

| 需要的能力            | 现读位点                                                                                                                                                                                     | 结论                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 落点                  | `recycle.mjs:802–814` 的 `if (item.disposition !== 'candidate') { … if (apply) { await audit(skipped…) } continue }`                                                                         | 回头路就接在这一格里，`apply` 与 `audit` 同层                                                        |
| 判据 reason 集合      | `:463`（`repo_unresolved` / `worktree_dir_absent`）与 `:470–473`（`worktree_unregistered` / `worktree_dir_absent`）                                                                          | 要接的是前两个 reason，`worktree_dir_absent` 目录已没了，不进本单                                    |
| `taskId` 在不在作用域 | `:664 const taskId = …`，与 `:801` 的循环同层                                                                                                                                                | 在，不必新增管道                                                                                     |
| 收尾器入口            | `:81 import { describeShellSweep, sweepDepsShell } from '../host/deps-shell.mjs'`                                                                                                            | **已 import，零新增依赖**                                                                            |
| 目录在不在的读法      | `:591/:596` 用的 `exists(...)`（`node:fs` 的 `existsSync`，`:77`）                                                                                                                           | 直接复用                                                                                             |
| recycle 级测试夹具    | `deps-shell-contract.test.mjs:253–279`（`BRANCH` / `wtRow` / `MAIN` / `listedWith` / `stubGit` 的「未登记命令即抛」队列）与 `:298–307` 的 `createRecycleSurface({store,execFile,directGit})` | **零新夹具**：造「目录在册」用 `listedWith`，造「目录不在册」把 `worktree list` 首答换成 `MAIN` 即可 |
| 真壳夹具              | 同文件 `makeShell()`（造 `DEP_LINK_REL` 真临时壳，`:283` 在用）                                                                                                                              | 直接复用                                                                                             |
| 行数额度              | `size-budget.test.ts`：`recycle.mjs` **897/900**、`deps-shell-contract.test.mjs` **324/350**、`deps-shell.test.mjs` **344/350**、`deps-shell.mjs` **276/300**                                | 产品侧**只剩 3 行**，测试侧合计 32 行                                                                |

## 2. 契约：接进去的那几行必须满足什么

1. **只在三件事同时成立时动手**：`apply === true`、调用方点名了 `taskId`、`item.reason` 是
   `repo_unresolved` 或 `worktree_unregistered`。少任何一条，收尾器一次都不许被叫（干跑尤其不许——
   `dry-run 不删` 是这张脸的既有条款，`:829` 那句注释就是它）。
2. **路径只取 `item.worktreePath` 原值**，不拼接、不 `realpath`、不从别处回退猜测
   （`deps-shell.mjs:24` 的规矩 3 是同一条纪律）。
3. **证词必须落地**：把 `describeShellSweep(sweep)` 写进 `item.detail`。静默删掉而不留证词，等于
   把「删了什么」变成不可复核的历史，本单不收货。
4. **账目不许动**：`item.disposition` 保持 `skip`、`item.reason` 保持原值、`base.totals.skipped` 照旧 +1、
   `recycle.skipped` 那条 audit 照发。**不许新增 outcome、不许新增 totals 键**——那会连带动
   `RECYCLE_OUTCOMES`（`:126` 附近）与 `:842–848` 的归账链，3 行额度装不下，也不该由本单决定
   「壳被收掉」算不算一种回收结局。
5. **绝不重试、绝不外抛**：收尾器返回 `ok:false`（`io_failed`/`residual`）时，本行照旧 `skipped`，
   `detail` 里带上证词就完事。把「收尾没成」变成整次 recycle 的 error 是 F-739/F-741 已经明令禁止的
   形状，`deps-shell-contract.test.mjs:282` 那条用例就是钉它的。
6. 需要断言的测试形状（按 `deps-shell-contract.test.mjs` 现有骨架写，别新建文件）：
   - 点名 `taskId` + 目录不在册 + 壳存在 → `out.ok===true`、该行 `disposition==='skip'`、
     `reason` 原值不变、`detail` 以 `depsShell=cleared` 开头、**壳目录已不存在**。
   - 同样条件但 `apply:false` → **目录必须还在**、`detail` 里不许出现 `depsShell=`。
   - 同样条件但**省略 `taskId`**（全量扫描）→ **目录必须还在**（这是 §1.2 那把安全前置的运行时取证）。
   - 顶层多一项（不是纯壳）→ `detail` 带 `not_a_shell`、目录与其中链接**一条不少**。
   - 收尾器每次 `fs` 调用都抛（复用 `:290` 的 `vi.doMock('node:fs/promises')` 假 fs）→
     `out.ok` 仍为 `true`、该行仍 `skip`、`detail` 带 `depsShell=io_failed(error)`。

## 3. 落点与体积（硬墙，先看清再动手）

1. `recycle.mjs` **897/900：净增必须 ≤ 3 行**（`git diff --numstat` 里该文件的 增−减 ≤ 3，且**总行数 ≤ 900**）。
   §2.1 那个三连条件写成 1 行、收尾调用与证词写成 1 行是够的。**装不下就退单**，把实测行数、
   差多少、以及你试过哪种写法报回来——不许为了塞进去删掉别的用例或注释。
2. 测试合计 32 行额度（`deps-shell-contract.test.mjs` 26 + `deps-shell.test.mjs` 6）。§2.6 五条形状
   按现有密度**可能装不下**：**先写「干跑不许删」「全量不许删」「证词落地」三条**，其余按额度取舍并在
   报告里明写放弃了哪几条、为什么。**不许新建测试文件**（新建格子会被额度表 `size-budget.test.ts` 直接抓）。
3. **禁止的绕墙手法**（我都会抓）：
   - 不许动 `editor/size-budget.test.ts` 的额度表——「撞闸后放宽必须评审侧点名」，那是我的格子。
   - 不许改 `deps-shell.mjs` 的判据去「让壳更好删」（比如放宽 `:115` 的顶层集合、把上限 `:41` 调大）。
   - 不许在本单里给 `recycle` 新增参数键（`:161 RECYCLE_PARAM_KEYS` 是闭集，动它=另单）。
   - 不许用 `fs.rm(..., {recursive:true})` / `rimraf` / `spawn('rm')` 一类「跟着链接走」的删除器替代收尾器。

## 4. 明确不做（做了就是越界，我直接退单）

1. **不做批量回头清**（省略 `taskId` 时扫全库 pending 壳）。理由见 §1.2：pending 行没有 `mainPath`，
   范围无从判定，跨项目删除的风险大于收益。要开也是另单，且必须先解决「这行属于哪个仓」。
2. 不改 `git worktree remove` 的调用方式，不给它加 `--force`，不动 EOL 假脏那套补档（`:519–527`）。
3. 不新增 outcome / totals 键 / audit kind；不改 `RECYCLE_OUTCOMES` 闭集。
4. 不改 `sweepDepsShell` 的签名、判据、注入缝；不改 `DEP_LINK_REL` 的造壳侧。
5. 不碰 DeepTutor 那 6 个真工作树与 orca 侧 11 个在册工作树——它们在测试里只作为「`not_a_shell` 拒绝」
   的反面参照出现，**真实目录一个都不许在验收里删**（真机清库由我在合并后自己做，见 §6 末）。
6. 不动 `worker/main.mjs`、`worker/host/orca-runner.mjs`、`worker/host/orca-runner.test.mjs`
   （后者已 4180/4180 零余量，本单与它无关）。

## 5. 四道闸（自己跑，报告里带退出码）

| 闸       | 命令口径                                                                                                                                                      | 预期                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 全量测试 | cwd=`plugins/fleet-console`，`node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`                                                          | rc=0，**65 文件 / 2347 + 你新增的例数**（文件数不许变）           |
| 静态质量 | 仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`                                    | rc=0，131 文件 0 错 0 警                                          |
| 格式     | 提交后对 blob 跑 `oxfmt --check`（LF 落库态），逐格断言 matched=1                                                                                             | rc=0                                                              |
| 尺寸     | `wc -l worker/surface/recycle.mjs worker/host/deps-shell.mjs worker/host/deps-shell.test.mjs worker/host/deps-shell-contract.test.mjs` + `git diff --numstat` | `recycle.mjs` ≤ **900**；`deps-shell.mjs` ≤ 300；两个测试格 ≤ 350 |

**红绿只认命令自身的退出码**：别写成 `命令 | tail` 再看 `$?`（那是 `tail` 的码）；grep vitest 输出前先剥 ANSI。

## 6. 我会下的刀（你不必替我跑，跑出来一样红就行）

注入点都在 `recycle.mjs` 那一格里，每把我都会验「还原后 `git hash-object` 等于 `HEAD:<path>`」：

- **L1** 去掉 `apply` 这一半条件（干跑也收尾）→ 你的「干跑不许删」用例**必须**红。
- **L2** 去掉 `taskId !== ''` 这一半（全量扫描也收尾）→ 你的「省略 taskId 目录必须还在」用例**必须**红。
- **L3** reason 判据放宽成「凡是被 skip 的行都收尾」→ 要求至少一条用例红（否则说明你没有一条用例能
  区分「pending 壳」和「不该碰的脏跳过」，本单不收货）。
- **L4** 证词那行删掉（只删不留 `detail`）→ 你的「detail 以 `depsShell=cleared` 开头」那一格必须红。
- **L5** 把 `sweepDepsShell(item.worktreePath)` 换成 `fs.rm(item.worktreePath, {recursive:true})` 一类
  写法 → 必须红，且红在「链接目标还在/壳内链接一条不少」那类哨兵断言上。这一把我特别在意：
  **T-161 的 `node_modules` 就是主仓 `node_modules` 本身**，L5 若在你机器上真跑一次，主仓依赖就没了。
  所以这条只在测试桩里验，产品代码里出现递归删我直接退单。
- **L6** 收尾失败时 `throw`（把 `io_failed` 冒到 recycle 外面）→ `out.ok` 变 false，必须红。

**判据同 F-749**：只有「vitest 确实收集到用例（输出里有 `Tests …` 汇总行）且红名对得上」才算杀中；
零收集仍以 1 退出是**假红**。另一族是**惰性变异**：接进去却不改变任何可观测行为的刀（我自己在
F-749 brief 里就写过一把），那种「全绿」不算证据——所以你交付前请自己先证每把刀都能让**你的**用例红。

合并后**真机收尾由我做**，不需要你跑：我会先量主仓 `node_modules` 的条目数，再对 T-161/162/163/177/178/179/180
与 4 个空壳逐个发 `fleet.recycle {apply:true, taskId}`，然后复查主仓条目数**分毫未动**、11 个残留目录归零。

## 7. 禁改格（逐字节，我用 `git diff` 核）

`worker/host/deps-shell.mjs`、`worker/host/worktree-deps.mjs`、`worker/host/orca-runner.mjs`、
`worker/host/orca-runner.test.mjs`、`worker/host/spin-gate.mjs`、`worker/host/spin-gate.test.mjs`、
`worker/scheduler/fleet-scheduler.mjs`、`worker/scheduler/fleet-scheduler.test.mjs`、`worker/main.mjs`、
`worker/handlers/draft-task.mjs`、`editor/size-budget.test.ts`、`config/oxlint-code-quality-native-plugins.json`、
本 brief 与 F-739/F-741/F-747/F-749 四份 brief。
**只有 `worker/surface/recycle.mjs`、`worker/host/deps-shell.test.mjs`、
`worker/host/deps-shell-contract.test.mjs` 三格可以动。**

## 8. 报告要交什么

1. `recycle.mjs` 的 diff 原文（几行贴几行）+ 改动前后 `wc -l` 读数；净增必须 ≤3，超了就是退单。
2. 四道闸各自的命令、退出码、关键汇总行原样粘贴（`Test Files` / `Tests` 两行）+ 四个格的 `wc -l`。
3. 新增用例逐条列出（全名 + 行号区间 + 它钉的是 §2.6 的哪一条形状），以及**你没写进去的那几条**和原因。
4. 自证 L1/L2/L4 三把我自己在测试桩里跑过（每把跑完还原并验 hash），贴红名与 `Tests …` 汇总行。
5. 你对 §1.1 那张分型表的独立复核：现读 T-161 的 `node_modules` 到底是链接还是目录（`lstat` +
   `readlink` + `realpath` 三个读数），以及 `agent-T-177` 壳内的 `links/dirs/files` 计数。**这一条是本单
   存在理由的地基，我不接受你照抄我的数**。
6. 与 brief 的任何偏差，逐条写「brief 怎么说 / 我怎么做 / 为什么」——我不接受沉默的偏离。
