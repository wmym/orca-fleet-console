# F-752 · 把 `repo_unresolved` 的四个产出口与 F-748 后扫通道分别钉住（只加测试）

## 0. 这一单只做一件事

`worker/surface/recycle.mjs` 里 `repo_unresolved` 这个 reason 有**四个不同的产出口**（`:219` git 问不出拓扑 /
`:224` 登记表空集 / `:323` 跳过分类 / `:399` 执行档兜底），而测试侧对它的点名数是 **0**
（实测 `grep -c "repo_unresolved" worker/surface/recycle.test.mjs` = 0）。唯一沾到它的地方是
`worker/surface/recycle.git.test.mjs:309-311` 的一条 **三选一容忍**
（`expect(['worktree_unregistered','worktree_dir_absent','repo_unresolved']).toContain(...)`）——
那行在三个臂全塌成一个时也照样绿。同一天量到的第二处零覆盖：`PENDING_SHELL_REASONS`（`:103`，
F-748 那条「元数据已注销但目录还在」的壳后扫通道）在**任何** `*.test.mjs` 里出现次数为 **0**。

本单交付 = 只在 `worker/surface/recycle.test.mjs` 里**加**用例，把这四处各自钉住；外加额度表
§2.5 那**一行**（评审侧已点名的额度改口）。**不改任何生产代码**：四个出口本来就存在，缺的只是
「谁在什么时候真的会走到它、走到的时候一条写命令都不发」这份证词。

### 0.1 为什么值得开这一单（不是补覆盖率数字）

回收面是全插件唯一的破坏性面。`:399` 那一句 `item.detail = topology.reason ?? 'repo_unresolved'`
站在「仓库都定位不了就别谈删」这条最后防线上：它一旦被改成「拿 null 当主仓继续」，
`path.join(topology.mainPath, DEP_LINK_REL)` 会拿脏路径去做链接扫描，**扫不到就是没扫到**——
拦截闸门会以「一切正常」的姿态放行删除。这类退化没有任何现有用例挡着。
而 `PENDING_SHELL_REASONS` 决定的是回收之后那 6 个残留壳到底有没有被记进证词：集合少一个成员，
账面上「回收成功」而盘上目录还在，正是台账 §47.7 现在量的那个形态。

### 0.2 立项时先纠评审侧自己一处（别照我错的写）

台账 §47.8 把 `terminal_close_failed` 也列成「零覆盖分支」，**那是错的**：本单立项实测
`worker/host/task-actions.test.mjs:3270/:3272` 与 `worker/scheduler/fleet-scheduler.test.mjs:2574/:2641/:2653`
共五处点名它。所以 `terminal_close_failed` **不在本单范围**，也不要为它写任何东西。

## 1. 立项实测（评审侧 2026-12-14 在合并尖 `59c78b53` 现跑现读）

| 事实                                                                                            | 实测位置（现读）                                                                        |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `PENDING_SHELL_REASONS = new Set(['repo_unresolved','worktree_unregistered'])`                  | `worker/surface/recycle.mjs:103`                                                        |
| 出口①：`runGit` 非 `ok` → `{ok:false, reason:'repo_unresolved'}`                                | `:217-219`（`git worktree list --porcelain` 失败臂）                                    |
| 出口②：`entries[0] == null` → 同 reason                                                         | `:222-224`（git 成功但**一行都没有**）                                                  |
| 出口③：跳过分类 `exists(worktreePath) ? 'repo_unresolved' : 'worktree_dir_absent'`              | `:320-323`（`:332` 是同形状的 `worktree_unregistered` 臂，**别混**）                    |
| 出口④：执行档 `if (!topology.ok \|\| topology.mainPath === null)`                               | `:396-400`（`outcome='remove_failed'` + `directory` 现盘二值）                          |
| 后扫证词只在 `apply` 且 `taskId !== ''` 且 reason ∈ 集合且目录在时发                            | `:666-668`（`item.detail = describeShellSweep(await sweepDepsShell(...))`）             |
| `dirPending` 只认 `outcome === 'recycled_dir_pending'`                                          | `:705`（跳过条目**不进** `dirPending`，进 `skipped`/`skippedByReason`）                 |
| 测试夹具 `makeGit` 的应答是**队列**（按调用序消费，耗尽后重复末项），且自带 `writes()` 数写命令 | `worker/surface/recycle.test.mjs:36-70`（`writes()` = `worktree remove` ∪ `branch -d`） |
| `cleanWorld()` 已把 `worktree list --porcelain` 写成两态队列 `[删前, 删后]`                     | `:100-124`                                                                              |
| `surfaceOf(deps)` 默认 `directGit: openGate` + `pathExists: () => true`，注入项可覆盖           | `:102-104`                                                                              |
| 现有「目录已不在 = `worktree_dir_absent`」已钉住                                                | `:450` 那条用例（本单要钉的是**它的另一臂**）                                           |

额度（现读 / 表额度 / 余量）：`worker/surface/recycle.test.mjs` **1443/1450（余 7）**、
`worker/surface/recycle.git.test.mjs` 315/350、`recycle-contract.test.mjs` 40/65、
`recycle.mjs` 759/760、`editor/size-budget.test.ts` 207 行（不在自己那张表里）。
**本单预计净增 recycle.test.mjs +110~150 行**，所以 §2.5 那一次额度改口是**评审侧点名的预授权**，
不是给「装不下就放宽」留口子。

## 2. 方案

### 2.1 落点唯一：`worker/surface/recycle.test.mjs`

复用本文件已有的 `makeGit` / `wtList` / `entry` / `cleanWorld` / `surfaceOf`，**不新建格子、
不把夹具抄第二份**（「一个清单写两处」正是 F-742 之后要防的事；新建 `.test` 还会把 vitest
文件数从 66 顶到 67，本单不需要这个代价）。新用例并入本文件已有的 `describe` 族或新开一族，
命名前缀统一带 `F-752`。

### 2.2 五个必须钉住的执法点

1. **出口①（git 问不出）**：`worktree list --porcelain` 给非零退出（`{ code: 128, stderr: ... }`），
   库里一行 `done` + 分支在 namespace 内 + `pathExists` 默认 true → 该条 `disposition:'skip'`、
   `reason:'repo_unresolved'`、`totals.skipped === 1`、`totals.candidates === 0`、
   `totals.dirPending === 0`，且 `git.writes()` 为空数组。
2. **出口②（登记表空集）**：同面给 `{ stdout: '' }`（git **成功**但零行）→ `reason` 仍是
   `repo_unresolved`，而**证据要能跟①分开**：断 `git.commands()` 里 `worktree list --porcelain`
   出现过（①里它也会出现，所以区分点是「没抛错、没有别的读命令」——按 `calls` 的 `code`/异常形
   状自己选一个能区分的断言，别为了好看把两条写成同一条断言）。
   这条要防的退化是「空输出被当成『什么都不在册』→ 退化成 `worktree_unregistered`」。
3. **出口③的另一臂**：①的 git 应答 + `pathExists: () => false` → `reason:'worktree_dir_absent'`。
   与 `:450` 那条（脏探针读不到的族）不同源：这里必须**经过 `resolveTopology` 失败**才落到 absent，
   证明 `:323` 那个三元的两臂各自有主。
4. **出口④（执行档漂移）**：评估阶段拓扑解析得出（候选成立），执行阶段重解拿不到——用队列桩
   `[正常, 失败]`。**队列下标别照我猜**：`cleanWorld` 的注释说该队列是 `[删前, 删后]`，而
   `assess` 与 `execute` 各解一次拓扑，真实消费序必须用 `git.commands()` 现数出来再定桩
   （数错了你的注入根本没落到 execute 上，那条用例会绿得毫无意义——这是本单最容易假绿的一格）。
   断言：`outcome:'remove_failed'`、`removeFailed === 1`、`detail === 'repo_unresolved'`、
   `directory:'present'`，且 `git.writes()` **为空**（`worktree remove` 一次都没发）。
   若你构造不出「评估过而执行时解不出」的形状，**照实报构造失败**，不许改成直接调 `execute` 内部
   或删掉那条用例腾地方。
5. **F-748 后扫通道（集合本身）**：`apply:true` + `taskId` 点名 + reason ∈ `PENDING_SHELL_REASONS`
   - 目录在 → `item.detail` 含 `depsShell=` 形状（`describeShellSweep` 的真返回在测试里指向
     不存在的路径，所以**只断前缀形状，不断 links/dirs 计数**）；且 `recycle.skipped` 审计行的 detail
     不含任何路径原文（沿用本文件 `:707` 那族的哨兵做法）。**反向对照必给**：reason 不在集合里的
     跳过条目（如 `outside_namespace`）`detail` 仍为 `null`——没有这条，把集合写成全集也全绿。

### 2.3 不动的东西

- `worker/surface/recycle.git.test.mjs:309-311` 那条三选一**保留原样**（它是平台容忍，不是漏网；
  本单是在它之外另加逐臂钉死，不是替换它）。
- `worker/surface/recycle.mjs` / `recycle-contract.mjs` / `deps-shell.mjs` 一个字节都不许多动。
- 不新增 reason / outcome / directory 枚举值，不改 `PENDING_SHELL_REASONS` 成员。
- 不给 `sweepDepsShell` 开新的注入缝（`recycle.mjs` 的调用点本来就不传 options，见
  `deps-shell.mjs:56-60` 那段注）。

### 2.4 白名单格子（除此之外一格都不许多动）

`worker/surface/recycle.test.mjs`、`editor/size-budget.test.ts`。**两格。**

### 2.5 额度改口（评审侧点名预授权，逐字照做）

`editor/size-budget.test.ts:114` 那一行由

```ts
  'worker/surface/recycle.test.mjs': 1450 // F-734 §4.2 三形用例 +64 行，评审侧预授权 1400→1450；实测 1443
```

改成额度 **1600**，行尾注释按 F-734/F-735/F-736 那三条的写法续一句「F-752 §2.2 五臂执法点，
评审侧预授权 1450→1600；实测 N」并把 **N 写成你的实测行数**。上限 1600 是硬的：若你写到 1600
还装不下，**停下来照实报还差几条**，不许砍 §2.2 的臂、不许动别的格子额度、不许把两条合成一条。

## 3. 交付

两笔提交，各自可独立回退：

1. `test(F-752): repo_unresolved 四出口 + F-748 壳通道逐臂执法点` —— 只动 `recycle.test.mjs`。
2. `chore(fleet): size-budget 登记 F-752 的 recycle 测试格预授权` —— 只动 §2.5 那一行。

回执要含：五臂各自的红名映射表（哪一臂对应哪条用例、注入什么应答、断哪几个字段）、§2.2-4 那条
**拓扑队列实际消费序**（把 `git.commands()` 打出来贴进回执）、`grep -c "repo_unresolved"
worker/surface/recycle.test.mjs` 的改前改后（**0 → ≥5**）、recycle.test.mjs 与 size-budget 的
改后实测行数，以及 §2.2-4 若构造失败的原文证词。brief 里所有行号尺数都是我现跑的，**发现不符照实写**，
上一波同行抓出我四处勘误（含一条我把 `storage.set` 的行号写成审计 detail 的行号），那四处我全认了。

## 4. 非目标

- 不补 `terminal_close_failed`（§0.2：它已有五处点名覆盖）。
- 不修「`recycle.apply` 审计行不带 EBUSY 细节」这个观测缺口（台账 §47.7 记为口径，不是缺陷）。
- 不动 §2.2-2 之外的 `resolveTopology` 语义，不做 F-748b 批量后扫，不碰真实残留目录。
- 不合并那「存量三套未知键实现」，不碰参数闸那族（F-751 刚收）。

## 5. 验收

四闸（评审侧在**合并后的干净主线**上重跑，命令与 cwd 写死；分支尖那一遍数字应与此完全相同）：

| 闸         | 口径                                                                                                                            | 期望                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| vitest     | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console`                                | 退出码 0；**文件数仍 66**；用例数 **2372 + 本单新增**；`Tests` 行无 `N skipped`（skipped=0） |
| oxlint     | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | 退出码 0，**0 warnings / 0 errors**，被扫 **133** 文件（本单不新建格子）                     |
| 格式权威   | 提交态 LF blob 逐格 `oxfmt --check`（两格）                                                                                     | 每格 `exit=0 matched=1`                                                                      |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console`                                                                               | 0 字节                                                                                       |

反查刀（评审侧亲跑，**全量 vitest**，每刀只允许点名目标用例红；单跑某一格不算数——上一波就这么被遮过一次
跨文件连带）。还原后 `hash-object == HEAD:<file>` 且该格 `git status` 为空。

| 刀  | 注入（都在 `recycle.mjs`，评审侧临时动，交付方不许动）        | 必须红                                                      |
| --- | ------------------------------------------------------------- | ----------------------------------------------------------- |
| M1  | `:103` 集合里删掉 `'repo_unresolved'`                         | §2.2-5 那条后扫用例红（且**只**它红；反向对照条不许跟着红） |
| M2  | `:323` 三元改成无条件 `'worktree_unregistered'`               | §2.2-1 红；§2.2-3 跟着红要如实计入影响面（同源那一行）      |
| M3  | `:224` 的 `main === null` 分支改成 `return { ok: true, ... }` | §2.2-2 红（空集被当成功解析）                               |
| M4  | 删掉 `:396-400` 整个 `if` 守卫                                | §2.2-4 红；若连带别的用例红，**照实全数列出**               |
| M5  | `:219` 的 reason 改成 `'worktree_unregistered'`               | §2.2-1 红（出口①与③的区分退化）                             |

结构尺（不过即判负）：`grep -c "repo_unresolved" worker/surface/recycle.test.mjs` **0 → ≥5**；
`grep -rn "PENDING_SHELL_REASONS" --include=*.test.mjs .` 命中数 **0 → ≥1**；
`worker/surface/recycle.mjs` 与 `recycle.git.test.mjs` 两格 `git diff` 为空；vitest 文件数不变。

## 6. 红线（用户定过，违反即判负）

绝不往 `D:/project/orca-fleet-console/node_modules` 写任何东西（不建、不改、不删、不动链接；
计数口径是 `ls -A` = 770）；不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` /
`pnpm run` / `check:changed` / `tc:web`；分段提交、不用 `git add -A`、不用 `--no-verify`、
不 push、不开 PR、不 force；判红绿只认命令自身退出码（禁止 `命令 | tail` 再看 `$?`）；
**本单不发任何 `fleet.recycle{apply}` 到真库**（用例全在假 orca / 假 execFile 里，`recycle.git.test.mjs`
那种真 git 夹具也不要新起）；不许在仓库里留临时脚本。
