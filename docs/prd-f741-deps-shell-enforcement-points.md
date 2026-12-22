# F-741 派单 brief：给依赖壳收尾器补上「执法点」——三道我今天实测**红不了**的闸

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-13
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip）
- 目标仓：`D:/project/orca-fleet-console`
- 体量：**这是一单测试为主的活**。代码只允许为「可测性」加注入缝与一条局部兜底，
  **不许改任何判定语义**（壳的判据、否决理由、计数口径、结局映射，一个都不许动）。

## 1. 问题（三刀都是我自己扎过、实测**零红**的，台账 §33.2）

F-739 交了 `worker/host/deps-shell.mjs`（实测 261 行）并接进 `worker/surface/recycle.mjs:595`。
实现质量是够的（我合并时逐字节比过、真机跑过 junction），但我按 brief §3 做完变异取证后，
发现**三条关键约束在测试面上根本没有执法点**：

1. **顶层前置否决删掉，12 条全绿。** `deps-shell.mjs:110-111`：
   ```
   if (top.length > 1 || (top.length === 1 && top[0] !== DEP_LINK_REL)) {
     return verdict({ ok: false, refused: top.length, reason: 'not_a_shell' })
   ```
   整段注释掉，`deps-shell.test.mjs` **12 passed / `EXIT=0`**（评审侧 `w31-knives.txt` 188-K2）。
   而这条否决**真有后果**：我的 A/B 实验（`probeB.cjs` / `probeB2.cjs`，仓库外）显示——
   一棵**非壳**树（既有 `node_modules` 壳、又有别的东西）在**没有**这道否决时，
   它的整个 `node_modules` 壳会被照删不误，而那些「别的东西」只会被 `stop('not_a_shell')` 挡住，
   **挡不住已经先删掉的那部分**。现有那条非壳用例用的是 `.git`：
   `.` = 0x2E < `n` = 0x6E，字典序在 `node_modules` **之前**（`readdir` 后 `.sort()`，见 `:105`），
   于是递归走到 `node_modules` 之前就先停了——**它测的是「顺序恰好帮忙」，不是那道否决**。
2. **三个闭集的「字面成员」没有任何一条测试钉住**（今天实测，全部零红）：
   - 给 `RECYCLE_PARAM_KEYS`（`recycle.mjs:161` 五键）加一个键 → **48 passed / `EXIT=0`**（188-K5）。
   - 给 `RECYCLE_OUTCOMES`（`recycle.mjs:122-131` 八个值）加一个值 → **48 passed / `EXIT=0`**（K-b）。
   - 给 `DEPS_SHELL_REASONS`（`deps-shell.mjs:47-51` 四个值）加一个值 → **12 passed / `EXIT=0`**（K-a）。
   现有断言只有 `toContain` 这一型（`deps-shell.test.mjs:94`、`recycle.test.mjs:754` / `:1370`，
   `:827` 只点名了 `'out_of_scope'` 一个）——**那是「产出值在表里」，不是「表里只有这些」**。
   所以 F-734 / F-739 两份 brief 里那句「不许靠扩枚举偷懒」今天是**写不出红的**。
3. **「收尾失败绝不外抛、绝不把整次 recycle 变成 error」只有结构兜底、没有测试。**
   我两刀（188-K4 / 188-K4b：让 `rmdir` 失败时往上抛）**都是 0 红**——原因我查清了，
   **不是测试弱，是我扎错了层**：`sweepDepsShell` 自己有一层兜底 `try/catch`（`:62-68`）
   把 `sweepShellRoot` 里的任何异常又转成 `io_failed`。但要看清代价：
   - `recycle.mjs:595` 这个调用点**没有局部 try/catch**，`mapBounded`（`:607` 起）也是直接
     `out[index] = await fn(...)` 往外冒——**一旦外层兜底被人删掉或绕过，整次回收会崩**。
   - 而且这条不变量现在**完全依赖 `:62-68` 那一行**，`deps-shell.test.mjs` 里**没有一条用例**
     打它。（对照：真机 EBUSY 那条是 spawn 一个占着目录的进程做的，它验的是 `io_failed` 的**值**，
     不是「不外抛」这个**形状**。）
4. 附带两条小的：`describeShellSweep`（`:78`）里 `(sweep.reason ?? 'residual')` 这个兜底**我今天
   没能构造出可达路径**（`verdict()` 在 `ok:false` 时总会带 reason），而 `residual` 的唯一产出点是
   `rmdir` 报 `ENOTEMPTY`（`:147`），也**没有用例打到过**。二者要么补上，要么删掉——
   留着就是「枚举里有、detail 里能编出来、但没人证明它存在过」。

## 2. 要做的事

### 2.1 给可测性开缝（唯一允许的**功能性**改动）

`deps-shell.mjs:35` 现在是 `import { lstat, readdir, rmdir, unlink } from 'node:fs/promises'`——
**没有任何注入缝**，所以第 3、4 条在假 fs 下写不出来。允许：

- 给 `sweepDepsShell(root, options)` 加**可选**注入位（`options.lstat` / `readdir` / `unlink` / `rmdir`，
  缺省仍走真模块），或
- 用 `vi.mock('node:fs/promises', ...)`（**若走这条，必须说明它为什么不污染同目录其它用例**）。

判据：**默认路径的行为逐字节不变**——既有 12 条用例一条都不许改断言就得全绿；
`recycle.mjs` 那个调用点也不许因为加了参数而动。`deps-shell.mjs` 实测 **261 / 额度 300，39 行余量**，
够开缝；**不许**为此动 `worktree-deps.mjs`（**700/700 零余量**）。

### 2.2 三道执法点（本单的主件）

1. **排序不帮忙的非壳用例**（钉 §1.1）：造一棵顶层是 `node_modules` **加一个字典序排在它之后的项**
   的树——名字必须真的排在 `node_modules` 之后，例如 `zzz-stray.mjs`（`z` = 0x7A > `n` = 0x6E）。
   `.git`、`_zzz`、`README` 都**不合格**：`.`(0x2E) / `_`(0x5F) / `R`(0x52) 全排在 `n` 之前，
   那种用例在「否决被删掉」时靠递归顺序也会红，**测不到这道闸**。
   断言两件事：`ok:false` + `reason:'not_a_shell'`，**且 `node_modules` 里面一条链接都没少**
   （不是「没抛异常」）。
2. **三个闭集的字面成员钉**（钉 §1.2）：`toEqual([...])` **写死完整清单**，一个数组一条：
   `RECYCLE_PARAM_KEYS` 五键、`RECYCLE_OUTCOMES` 八值、`RECYCLE_DIRECTORY_STATES`
   （`recycle.mjs:134-140`）五值、`DEPS_SHELL_REASONS` 四值。
   **不许**写成 `expect(X.length).toBe(5)` 或 `expect(X).toContain(...)` 交差——那正是今天漏掉的形状。
   同时把「加一个值必红」这件事写进报告的取证里（自己扎一刀给退出码看）。
3. **永不外抛的形状钉**（钉 §1.3）：用 §2.1 的缝，让 `lstat` / `readdir` / `unlink` / `rmdir`
   **各自**抛一次任意异常（含非 `Error` 的怪形状，如抛字符串、抛 `{code:undefined}`），
   断言 `sweepDepsShell` 每次都 **fulfil**（`await expect(...).resolves.toMatchObject({ ok:false })`）
   且 `reason` 落在 `DEPS_SHELL_REASONS` 里——**这才是「绝不把整次 recycle 变成 error」的执法点**。
   再加一条回收侧集成：假 fs 让收尾器一路失败，断言 `fleet.recycle` 的 apply 返回体
   仍是 `ok:true`、该项仍是 `recycled_dir_pending`、`detail` 里带 `depsShell=`。
   **不许**顺手给 `recycle.mjs:595` 加兜底 try/catch 来「解决」它——那里只有 3 行余量，
   而且真正该被钉住的是「收尾器不会 reject」这件事本身。若你判断确实需要调用点也兜一层，
   **先在报告里给出理由**，并说明 897/900 那 3 行怎么腾。
4. **`residual` 要有产出用例或删掉**：用 §2.1 的缝让 `rmdir(root)` 恰好报 `ENOTEMPTY`
   （子项已清完），断言 `reason:'residual'`、`removedLinks` / `removedDirs` 计数照报。
   同时查 `(sweep.reason ?? 'residual')` 那个 `??` 兜底是否可达：**可达**就给用例，
   **不可达**就删掉它并说明。别留一个没人证明存在过的枚举值。

### 2.3 Node 版本前提钉（防静默失效）

`deps-shell.mjs:31` 的文件头写着「Windows 上壳里既有 junction 也有逐包链接，两者 `lstat` 都报
`isSymbolicLink()`」。**这条是整个穿链接防御的地基，而今天没有任何一条测试验它**——
换 Node 大版本、或宿主改了 reparse 类型的建法，`lstat(junction).isSymbolicLink()` 一旦变 false，
收尾器就会把 junction 当目录去递归，**防御当场失效，而 12 条用例全绿**。

所以要加一条（win32 下跑，非 win32 `describe.skipIf`）：用 `cmd /c mkjunction` 或
`fs.symlink(target, link, 'junction')` 真造一条 junction，**先断言前提本身**：

```
const st = await lstat(link)
expect(st.isSymbolicLink()).toBe(true)   // 这条红 = 平台语义变了，不是本模块的 bug，但必须让人看见
expect(fs.existsSync(path.join(target, 'keep.txt'))).toBe(true)  // 目标树没被穿进去
```

再跑收尾器断言目标树逐字节未变。**顺序很重要**：前提断言要在前，这样将来是「地基红」，
而不是「防御静默绿」。临时目录一律 `os.tmpdir()` 下、自清理，**绝不许**写主仓 `node_modules`
或 `D:\.pnpm-store`。

## 3. 测试落点与额度（先读，别挤）

- `recycle.test.mjs` 实测 **1443 / 额度 1450 → 只剩 7 行**；`deps-shell.test.mjs` 实测 **344 / 350 → 6 行**。
  这两格**装不下**本单，**也不许为了装下而去抬既有额度**。
- `recycle.git.test.mjs` 实测 **315 / 登记 350 → 35 行余量**：回收侧集成用例（§2.2 第 3 条后半）优先放这。
- 其余（三道执法点 + §2.3）进**新格** `worker/host/deps-shell-contract.test.mjs`，
  登记进 `editor/size-budget.test.ts` 的 `LINE_BUDGETS`，额度按落库实测向上取整到 50、**严于默认档**，
  并写明取整依据。新格会改动 lint 的文件数口径（基线 **123 文件**），报告里点名说明。

## 4. 门禁与体积（命令写死）

- 全量套件：cwd `plugins/fleet-console`，
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`（基线 **61 文件 / 2275 测试**）。
  **只认这条命令自己的退出码**，禁止 `... | tail`。
- lint：仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  （基线 **123 文件 / 0 error / 4 warning**；隔壁 F-740 会把 warning 打到 2，**两单合表时以合并后实测为准**，
  本单**不许新增 warning**）。
- 格式：工作树里 `oxfmt --check` 对 `plugins/**` 天然假红——**这些 `.mjs` 在工作树是 CRLF**
  （`.gitattributes` 只管 `*.ts` 等，没管 `plugins/**/*.mjs`）。判据一律是「blob 以 **LF** 落到
  放着 `.oxfmtrc.json` 的**仓库外**临时目录 + 绝对路径调 oxfmt」。
- 额度硬约束：`worktree-deps.mjs` **700/700 不许动**；`recycle.mjs` **897/900（3 行）**；
  `recycle.test.mjs` **1443/1450（7 行）**；`deps-shell.test.mjs` **344/350（6 行）**；
  `deps-shell.mjs` **261/300（39 行，本单开缝的额度就在这）**。**一格都不许多。**

## 5. 纪律

- **不许改判据**：`DEP_LINK_REL` 的用法（`:38` 从 `worktree-deps.mjs` import，不许硬编码字符串）、
  `DEPS_SHELL_ENTRY_LIMIT`（`:41`，4000）、`top` 的 `.sort()`、`limit` 语义、
  `recycle.mjs:596` 那个「收尾后重新 `exists()` 再判」的结局推导（这条是交付自己写得比 brief 好的地方，
  保留）。`RECYCLE_OUTCOMES` / `RECYCLE_DIRECTORY_STATES` / `RECYCLE_PARAM_KEYS` 的**取值一个都不许多**
  ——§2.2 第 2 条会当场红给你看。
- **不许顺手清存量**：`C:/Users/Admin/orca/workspaces/orca-fleet-console/` 下 157…180 那批壳一个都不碰。
- 零改动清单：`worker/host/pr-map*.mjs`、`worker/main.mjs`、`shared/fleet-protocol.mjs`（隔壁单写域）、
  `worker/host/worktree-deps.mjs`。
- 不许改 git config、不许建/删 `node_modules` 里的任何东西、不许跑 `pnpm install|exec|run`。
- 提交分段：§2.1 开缝一笔、§2.2 三道执法点（可拆成否决/闭集/形状三笔）、§2.3 前提钉一笔。

## 6. 交付报告必须回答

1. §2.2 第 1 条那条新用例：把 `deps-shell.mjs:110-111` 整段删掉之后，**它红不红**？贴退出码与红用例名。
   （如果你造的名字排在 `node_modules` 之前，这条会在否决存在时也红、否决删掉时也红——那它没测到东西。）
2. 三个闭集的字面成员钉各在哪一行？自己扎一刀「往 `RECYCLE_OUTCOMES` 加一个值」，
   贴**红的那一条用例名**（我今天量到的是 48 passed / `EXIT=0`，你要让它红）。
3. §2.2 第 3 条：`rmdir` 抛非 Error 的怪形状时，收尾器返回的 `reason` 与 `errno` 实测是什么？贴 JSON。
   `sweepDepsShell:62-68` 那层兜底删掉之后，你的用例红不红？（必须红，否则它还是在测值不是测形状。）
4. §2.3 的 junction 前提断言，贴你**真机跑出来**的 `lstat(junction).isSymbolicLink()` 返回值与
   那次运行的 Node 版本（`process.version`）——我要知道这条在什么地基上成立。
5. `residual` 最后是有用例产出它，还是被删了？给出你判定它可达/不可达的**依据原文**（代码行或断言），
   别写「为了完整性保留」。
