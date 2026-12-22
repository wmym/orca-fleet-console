# F-744 · 第 1 轮：把「未知入参键」执法器做成 shared 叶子，先接上五个「整段丢掉 input」的面

立项人尺数全部为 2026-12-14 现读（脚本 `C:/Users/Admin/AppData/Local/Temp/fleet-review/f744-recon.cjs`，
评审侧会逐条重跑对拍）。**报告里与本单对不上的数，以仓库现状为准，并在报告里点名差异**——
不要为了让报告好看去凑数。

## 0. 冻结范围（越界即退回）

只做两件事：新增 `shared/param-keys.mjs`（零 import 叶子）；给 `worker/main.mjs` 里**五个不声明入参的
面**接上未知键拒绝闸 + 一个新测试格。**不许**改动已带闸的 5 个面、不许搬存量三套实现、不许动
`main-wiring.test.mjs` 与 `entry-module-graph.test.mjs`、不许碰 `.oxfmtrc.json`、不许新增请求面。

## 1. 现状（每一条都要能在仓库里指到行）

### 1.1 请求面清单：16 个，`panels.handle` 注册位点逐个如下

| #   | 面                        | 注册行                 | 入参现状                                | 有未知键闸？                       |
| --- | ------------------------- | ---------------------- | --------------------------------------- | ---------------------------------- |
| 1   | `fleet.snapshot`          | `worker/main.mjs:1360` | `async () => {` **整段丢掉 input**      | ✗                                  |
| 2   | `fleet.createTask`        | `:1390`                | 委托 `taskActions.createTask`           | ✅ `task-actions.mjs:408`          |
| 3   | `fleet.action`            | `:1391`                | 委托 `taskActions.action`               | ✅ 顶层 + 每动作 payload（`:349`） |
| 4   | `fleet.command`           | `:1455`                | 读 `params.command/args`，多余键沉默    | ✗                                  |
| 5   | `fleet.diff`              | `:1468`                | 读 `params.taskId/page`，多余键沉默     | ✗                                  |
| 6   | `fleet.why`               | `:1476`                | 读 `params.taskId/runId`，多余键沉默    | ✗                                  |
| 7   | `fleet.reportMetric`      | `:1491`                | 读 `params.name/…`，多余键沉默          | ✗                                  |
| 8   | `fleet.secretsProbe`      | `:1527`                | `async () => {` **整段丢掉 input**      | ✗                                  |
| 9   | `fleet.setGithubToken`    | `:1555`                | 读 `params.token`，多余键沉默           | ✗                                  |
| 10  | `fleet.githubTokenStatus` | `:1618`                | `async () => {` **整段丢掉 input**      | ✗                                  |
| 11  | `fleet.clearGithubToken`  | `:1663`                | `async () => {` **整段丢掉 input**      | ✗                                  |
| 12  | `fleet.prMap`             | `:1753`                | `async () => {` **整段丢掉 input**      | ✗                                  |
| 13  | `fleet.setPrMap`          | `:1760`                | 读 input                                | ✅ `pr-map.mjs:237`                |
| 14  | `PR_MAP_DELETE_REQUEST`   | `:1791`                | 读 input                                | ✅ 同上（一个函数管两面）          |
| 15  | `fleet.recycle`           | `:1837`                | 读 input                                | ✅ `recycle.mjs:274`               |
| 16  | `fleet.draftTask`         | `:2271`                | 跨行注册，委托 `createDraftTaskHandler` | 待查（见 §6）                      |

**取证口径本身要写进报告**：按 `panels.handle(REQUESTS.` 前缀 grep 只能得 **14** 条，少两条——
`PR_MAP_DELETE_REQUEST`（`:1791`，常量不走 `REQUESTS.` 前缀）与 `draftTask`（`:2271`，调用跨行）。
我第一遍就是这么数错的。**别用前缀 grep 当清单口径**，用 `panels.handle(` 加上下文三行。

### 1.2 存量执法是「三套实现、两种文案」

- `worker/host/task-actions.mjs:408 assertCreateTaskParamKeys` 与 `:349 assertKnownActionKeys`：
  收集式 `[...new Set(Object.keys(params).filter(k => !KEYS.includes(k)))].sort()`，
  抛 `new Error`，文案 `fleet.createTask: 未知入参 "a"、"b"——fleet.createTask 只接受 x|y，未创建任务`；
  键名由 `:312 keyList()` 拼成 `"a"、"b"`（顿号分隔）。另有 `:310 MISUSED_KEYS = {reason:'note'}`
  配 `:322 misuseHint()`：**认出常见误写并指路**，这是刻意设计（源于一次 `note` 写成 `reason` 后
  评审人理由整段消失的真实缺陷），新闸**不要**把它简化掉。
- `worker/surface/recycle.mjs:274 assertRecycleParamKeys`：同一套收集式，文案尾句换成 `未执行任何回收`。
- `worker/host/pr-map.mjs:237 assertPrMapKeys`：**故意不同**——抛结构化 `PrMapValidationError`，
  note 形如 `未知键 "a"——只接受 x | y`。它有既有消费方，**本单不并入、不比较优劣**。
- 三份都遵守同一条硬纪律：**只点名键名，绝不回显值**（值可能是凭据，D49）。

### 1.3 真机探针（评审侧 2026-12-14 实测，你要复现而不是照抄）

给四个只读面塞 `{"bogusKeyShouldBeRejected":1,"taskId":"T-191"}`：`fleet.snapshot` /
`fleet.githubTokenStatus` / `fleet.prMap` / `fleet.secretsProbe` **全部 `ok:true` 返回正常读数**——
拼错键的人拿不到任何信号，只会得到一个看着像真相的空板。
对照 `fleet.createTask` 同形探针：`EXIT=1`、`error.code:"plugin_request_failed"`、message 里
**完整带着那句拒绝文案**，落库侧 0 条野行。**结论：抛错这条通道调用方看得见，不需要新加信封字段，
也不需要把拒绝改成 `ok:false` 返回体**（那是另一种设计，本单不选）。

### 1.4 额度与余量（`editor/size-budget.test.ts` 的格子，硬墙）

- `worker/main.mjs`：**2864 / 2900**（`:81`）→ 只剩 **36 行**。五个面每个加一行调用 + 一行 import，
  注释必须省着写。**不许抬这个格子。**
- `worker/observer/main-wiring.test.mjs`：**3082 / 3100**（`:85`）→ 只剩 **18 行**，
  所以本单**新用例一律落新格**，这个文件**一行都不许改**（含不许加断言）。
- 新测试文件默认档 `DEFAULT_TEST_BUDGET = 600`（`:24`），新 `shared/*.mjs` 参考
  `'shared/fleet-wrap-up.mjs': 50`（`:42`）——叶子就该是叶子的大小。

### 1.5 存量用例对空载荷的依赖（决定你的闸能不能收紧）

全插件测试里有 **55 处**恰好以 `{}` 调这五个面的调用点（`snapshot` 12、`prMap` 15、`clear` 12、
`status` 11、`probe` 5）。**一个都不许改。**所以：`undefined` / `null` / `{}` **必须原样放行**，
这不是宽松，是不把存量调用方打死的下限。

## 2. 要做什么

### 2.1 新叶子 `shared/param-keys.mjs`

- **零相对 import**（`shared/` 现在是全插件唯一的零出度层，别把边引回来）。
- 导出恰好两到三个东西，命名自定，但语义必须是：
  1. 纯收集器 `unknownParamKeys(params, allowed) -> string[]`：非对象（含 `undefined`/`null`）
     一律返回 `[]`；对对象做「去重 + 字典序」（与 §1.2 存量口径一致）。
  2. 断言器 `assertParamKeys({ face, params, allowed })`：未知键非空即 `throw new Error(...)`，
     空则静默返回。
  3. 可选：`NO_PARAM_KEYS = Object.freeze([])` 常量，给零入参面用。
- **拒绝文案照 `fleet.createTask` / `fleet.recycle` 那一族**，但 `allowed` 为空时必须念得通：
  - 有清单：`fleet.<face>: 未知入参 "a"、"b"——fleet.<face> 只接受 x|y，未执行任何操作`
  - 空清单：`fleet.<face>: 未知入参 "a"、"b"——fleet.<face> 不接受任何入参键，未执行任何操作`
    （写成「只接受（空）」是把工具的省事留给用户读不懂，不要。）
  - 键名一律 `"…"` 包裹、顿号分隔，与 `keyList()` 一致。
- **只回显键名，绝不回显值**。也别 `JSON.stringify(params)`——那等于把值写进日志。

### 2.2 给五个面接闸

`snapshot`(:1360) / `secretsProbe`(:1527) / `githubTokenStatus`(:1618) /
`clearGithubToken`(:1663) / `prMap`(:1753)：注册改成 `async (input) => {`，函数体**第一件事**
`assertParamKeys({ face: <该面的字符串名>, params: input, allowed: NO_PARAM_KEYS })`。

- **`clearGithubToken` 的顺序是硬要求**：闸必须在任何 `secrets.delete` 触达之前。这是五个面里唯一的
  写副作用面，键拼错了却把 token 删了，比沉默更糟。
- 面名用 `REQUESTS.x` 的值（如 `'fleet.snapshot'`），**不许硬编码字符串常量表**去绕过协议文件；
  若为省行想用 `REQUESTS.snapshot` 本身，可以，但要保证错误文案里出现的是 `fleet.snapshot`。
- 报告里逐个面写明「改前 `:行` / 改后 `:行`」，我要对行号。

### 2.3 明令不做（这些是「顺手」的诱惑，不是遗漏）

- 不给 `command`/`diff`/`why`/`reportMetric`/`setGithubToken` 加闸：它们有真实入参清单，
  定 `allowed` 要逐个核协议，那是第 2 轮。
- 不把 §1.2 三套实现搬进新叶子、不改 `keyList`/`misuseHint`：收敛方向未定（**pr-map 那个结构化
  错误类要不要保留还没结论**），主会话定完再动。
- 不查 `draftTask` 的 `DRAFT_KEYS`：§6 里作为待查项，不在本轮验收内。
- 不改 `fleet.action` / `createTask` / `recycle` / `setPrMap` / `prMapDelete` 任何一行。

## 3. 测试：新格 `worker/observer/main-param-closure.test.mjs`

照 `main-wiring.test.mjs` 的 fake 装配路子起 worker（**只读它、复制它的做法，不改它**）。
必须覆盖，且每条都要说清「哪一刀能让它红」：

1. **五个面各一例**：带任意未知键 → 断言被拒，且错误文案含面名与键名。
2. **脱敏断言**（同一条用例里带上，别单开）：把值设成一个可搜的哨兵串（如
   `'SENTINEL-VALUE-MUST-NOT-LEAK'`），断言 `error.message` **不含**该串。
   这条是唯一能杀「顺手把值打出来方便排查」的闸。
3. **三态放行**：`undefined` / `null` / `{}` 分别调用 → 全部照常成功返回读数（对应 §1.5 的 55 处存量）。
4. **写面次序闸**：`clearGithubToken` 传未知键时，fake `host.call` 里 `secrets.delete`
   **一次都没被调用**（用调用计数断言，不是断言返回体）。这条红了就说明顺序摆对了。
5. **收集器本体**：`unknownParamKeys` 对重复键去重、乱序键字典序、非对象返回 `[]`；
   并**如实断言 symbol 键当前不在结果里**（`Object.keys` 的既有盲区，见 §5，本单不修）。
6. **反「假绿」锚**：断言这五个面**确实已注册**（`fake.handlers.get(REQUESTS.x)` 是函数）。
   少了这条，用例 1 会因为 handler 是 `undefined` 而抛「不是函数」——看着红，实际闸根本没跑。
7. **叶子纯度**：`shared/param-keys.mjs` 的相对 import 数为 0，且 `worker/main.mjs` 确实引用它。
   自己在新格里扫（`readFileSync` + 正则），**不要改 `entry-module-graph.test.mjs`**。

## 4. 门禁（评审侧全部自己重跑，你报的数对不上就是失分）

- **vitest**：基线 `63 文件 / 2306 例` → 合入后应为 **64 文件 / ≥2313 例**。
  入口：在 `plugins/fleet-console` 跑 `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`。
- **oxlint**：仓库根跑 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  → **必须 0 error / 0 warning**（F-742 之后这条基线已经没有存量，别再写「不新增」）。
  文件数 **127 → 129**（新叶子 + 新测试格），报告要点名这两个新文件。
- **格式（CI 是全树闸，`.github/workflows/pr.yml:284`）**：`.ts/.tsx/.mjs` 按**落库 blob** 逐个
  `oxfmt --check` 必须 **0 红**，且普查要自证 `MATCHED == SCANNED`
  （`oxfmt --check` 在**一个目标都没匹配到**时也退 0，这是它最阴的假绿）。
  注意主仓 `core.autocrlf=true`，**工作树是 CRLF**，拿工作树文件判格式必然全红——
  要么 `git show <rev>:<path>` 取 blob 写进带 `.oxfmtrc.json` 的临时目录再查。
- **`docs/*.md` 存量 21 个格式红与本单无关**：不许归一、不许加豁免。你新写的报告若是 `.md`，
  也别指望它进仓（见 §7）。
- 判红绿**只认命令自身退出码**：`cmd | tail` 之后读 `$?` 拿到的是 `tail` 的。
- **不许**在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `pnpm run` / `check:changed` / `tc:web`。
- **绝不**往主仓 `node_modules` 写任何东西。

## 5. 已知盲区（写进报告，别修也别遮）

- `Object.keys` 看不见 symbol 键：RPC 走 JSON 到不了 symbol，所以现实危害低，但闸的口径确实有这个缝。
  §3.5 要求**如实断言现状**，不修。
- 未知键名长度不截断：一个 10 KB 的键名会整条进错误消息与审计。列为第 3 轮候选。
- §1.2 的「两种文案」在本单之后仍然并存（三套 + 新叶子 = 四套）。这是**故意的分步**，
  不是没收敛干净；理由见 §2.3。

## 6. 待查（下一轮开工前先答，别在本轮顺手做）

- `fleet.draftTask` 的 `DRAFT_KEYS` 清单：它有清单但据 §1.1 现读未见拒绝闸，
  要确认它是「用清单挑认识的键」还是「另有拒绝路径」——**查不动就照实写查不动**。
- 五个「只读值」面各自的真实允许清单要从协议与 UI 调用点对账，不能凭 main.mjs 的读取行猜。

## 7. 报告要求

分段提交（实现一笔、测试一笔，conventional commit），**不 push、不开 PR、不 force、不 `--no-verify`、
不 `git add -A`**。临时脚本写到仓库外（`%LOCALAPPDATA%/Temp/fleet-review/…`），别落进 `plugins/`。

正文逐条回答，我要拿它对我的实测：

1. 16 面分类表（照 §1.1 的列，你重数一遍，指出与本单任何不符处）。
2. 新叶子导出了什么、每个导出的行为口径；拒绝文案两种形态的**实际字符串**。
3. 五个面逐个：改前/改后行号 + 那两行原文。
4. `worker/main.mjs`、`shared/param-keys.mjs`、新测试格的 `wc -l` 实测值（对照 2900/50/600）。
5. vitest 与 oxlint 的**原样输出行**（`Tests …` / 汇总行），不要转述成结论。
6. 四刀反向取证（每刀：注入什么 → 哪条用例红 → 还原后套件回绿）：
   - K1 把 `snapshot` 的 `assertParamKeys` 调用删掉 → §3.1 那条必须红。
   - K2 把 `{}` 也判成未知键（即空载荷不放行）→ §3.3 或存量 55 处必须红。
   - K3 把 `clearGithubToken` 的闸挪到 `secrets.delete` 之后 → §3.4 次序闸必须红。
   - K4 把值拼进错误消息（如 `...未知入参 ${keyList(unknown)}=${params[key]}`）→ §3.2 脱敏断言必须红。
     四刀都**必须真跑**，且最后给出工作树 `git status --porcelain` 为空的证据。
7. 你这侧做不到/判不了的事，单独列一节，**不要写在结论里当已通过**。
