# F-751 · 五个裸面接参数闭集闸（并清两处 F-750 余账指针）

## 0. 这一单只做一件事

把 `fleet.command` / `fleet.diff` / `fleet.why` / `fleet.reportMetric` / `fleet.setGithubToken`
**五个请求面**接上既有的未知入参键闸 `shared/param-keys.mjs`，并在回归格里把这五个面的执法点钉住。
除此之外只允许一处附带改动：§2.4 那两条**注释行**的陈旧指向改口（F-750 搬家留下的余账，落点格
`shared/fleet-protocol.mjs` 本单已经要动）。

不改任何行为语义：合法载荷的返回值、错误文案、审计落库、状态机一律不变。**闸只拦本该拦的东西。**

### 0.1 为什么是这五个，为什么是现在

`Object.keys(REQUESTS).length = 16`（实测 `shared/fleet-protocol.mjs:28-306`）。逐面读过 handler 体之后，
现状是 **11 面已接闸 / 5 面裸**：

| 已接闸                                                                 | 闸的调用点（实测行号）                                                                 |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| snapshot / secretsProbe / githubTokenStatus / clearGithubToken / prMap | `worker/main.mjs:1362/:1530/:1622/:1668/:1759`（F-744 那一波）                         |
| action / createTask                                                    | `worker/host/task-actions.mjs`（`assertKnownActionKeys`、`assertCreateTaskParamKeys`） |
| draftTask                                                              | `worker/handlers/draft-task.mjs:461`                                                   |
| setPrMap / prMapDelete                                                 | `worker/host/pr-map.mjs:433/:498`                                                      |
| recycle                                                                | `assertRecycleParamKeys`（清单在 F-750 后住 `recycle-contract.mjs:77`）                |

裸着的那五个不是漏网，是 F-744 当时只收了「整段丢掉 input」的四向只读面；这五面**真的读 input**，
接闸要同时给出「合法载荷确实放行」的对照，成本高一档，所以留到现在。危险性排序：`setGithubToken`
是唯一有**宿主写副作用**的那个（`orca.secrets.set` + `orca.storage.set`），今天塞进
`{ token, overwrite: true }` 这种键，多余键静默蒸发、写入照做、返回 `{ ok: true }`——调用方以为自己
说了句话而它什么都没发生。这与 D49 记过的「ok:true 而 detail:{note:null}，评审人写的理由凭空消失」
同族，只是这一次落在凭据面上。

## 1. 立项实测（全部是评审侧现跑现读，不是引用旧账）

| 面                     | handler 体行段 | `params.<k>` 实际读取键 | 首条 `params` 归一行 |
| ---------------------- | -------------- | ----------------------- | -------------------- |
| `fleet.command`        | `1457–1460`    | `command`, `args`       | `:1458`              |
| `fleet.diff`           | `1470–1477`    | `taskId`, `page`        | `:1471`              |
| `fleet.why`            | `1478–1487`    | `taskId`, `runId`       | `:1479`              |
| `fleet.reportMetric`   | `1493–1519`    | `name`, `ms`            | `:1494`              |
| `fleet.setGithubToken` | `1558–1612`    | `token`                 | `:1559`              |

**调用点普查（本单唯一的零回归前置证据）**：生产侧 6 处、测试侧 27 处命中这五面，逐类抽形结果为
`set({ token })` 8 种写法全只带 token、`handler({ name, ms })` 全只带两键、`why` 只带
`taskId`/`runId`、`diff` 只带 `taskId`/`page`、`command` 只带 `command`/`args`
（生产侧唯一多行字面量是 `editor/board.tsx:2380` 的 `{ command: 'fleet.cleanup', args: { taskId } }`）。
⇒ 按 §2.1 的清单接闸不会撞任何存量调用。**若全量跑出红，即为这份普查有漏，照实报，不许回头放宽清单。**

额度余量（实测行数 / 表额度）：`worker/main.mjs` 2870/2900（余 30）、`shared/param-keys.mjs` 50/400
（余 350）、`shared/fleet-protocol.mjs` 437/450（余 13）、`worker/observer/main-param-closure.test.mjs`
244/600（余 356）。本单预计净增：main.mjs +5~7 行、param-keys.mjs +12 行、测试格 +110 行上下。

## 2. 方案

### 2.1 允许清单的唯一落点：`shared/param-keys.mjs`

新增五个冻结数组，**只放清单、不放别的东西**（该文件现在是零相对 import 的叶子，回归格
`main-param-closure.test.mjs:233` 有一条「相对 import 数为 0」的锚，必须继续为真）：

```js
export const COMMAND_PARAM_KEYS = Object.freeze(['command', 'args'])
export const DIFF_PARAM_KEYS = Object.freeze(['taskId', 'page'])
export const WHY_PARAM_KEYS = Object.freeze(['taskId', 'runId'])
export const METRIC_PARAM_KEYS = Object.freeze(['name', 'ms'])
export const TOKEN_PARAM_KEYS = Object.freeze(['token'])
```

清单内容与 §1 那列「实际读取键」**逐项相等**，顺序按读取出现顺序写。为什么不给每面就地写数组：
一个清单写两处正是 F-742 之后那条「收尾常量只有一个定义点」要防的事；而 `param-keys.mjs` 已经是
「未知键执法」这一族事实的 shared 落点。为什么不写进 `shared/fleet-protocol.mjs`：那一格只剩 13 行
余量，五份数组塞不下。

### 2.2 闸的落点与次序

每面在 `params` 归一那一行**之后、任何 `await` 与任何业务调用之前**插一行：

```js
assertParamKeys({ face: REQUESTS.command, params: input, allowed: COMMAND_PARAM_KEYS })
```

`main.mjs:59` 现有 import 行加上这五个名字（多行形式，按 oxfmt 收敛后的形状为准）。

`setGithubToken` 的次序是硬要求：闸必须早于 `:1560` 的 `classifyGithubToken`，因此也必须早于
`:1563` 的第一条 `safeAudit`、`:1575` 的 `orca.secrets.set`、`:1607` 的 `orca.storage.set`。
理由与 F-744 §3.4 同：**被拒的调用不许在宿主侧或库里留下任何痕迹**——形状不合格才记
`github.token.rejected`，键名拼错属于坏调用，两者不能混在一本账里。

传 `input` 原值而不是 `params`：`unknownParamKeys` 对非对象载荷返回 `[]`（`param-keys.mjs:30`），
而 `params` 已经把 `undefined` 洗成 `{}`；沿用 F-744 五处的调用形状可省掉一档语义差异。

### 2.3 回归格扩写：`worker/observer/main-param-closure.test.mjs`

**禁止把这五面塞进现有 `FIVE` 数组（`:28`）**。那张表被 §3.3（`:131`）的「空载荷三态放行」逐面复用，
而新五面里 `diff`/`why`/`reportMetric`/`setGithubToken` 对**必填键有值域校验**：`{}` 该抛
「taskId 必须是非空字符串」/「name 只能是 …」/「token 形状不合格」，不是放行。混表会让「该红的没红」。

新开一张表，每面带自己的合法载荷：

```js
const KEYED = [
  [REQUESTS.command, COMMAND_PARAM_KEYS, { command: 'fleet.openBoard' }],
  [REQUESTS.diff, DIFF_PARAM_KEYS, { taskId: 'T-1' }],
  [REQUESTS.why, WHY_PARAM_KEYS, { taskId: 'T-1' }],
  [REQUESTS.reportMetric, METRIC_PARAM_KEYS, { name: 'first-frame-ms', ms: 42 }],
  [REQUESTS.setGithubToken, TOKEN_PARAM_KEYS, { token: FAKE_PAT }]
]
```

至少五条用例，逐面对应一把反查刀：

1. **拒未知键**：`{ ...合法载荷, [BOGUS]: SENTINEL }` → 抛，文案含面名与 `"bogusKeyShouldBeRejected"`，
   **不含哨兵值**。
2. **合法载荷确实放行**（这条是清单身份的钉子，缺了它换错 `allowed` 也不会红）：`KEYED` 第三元
   原样进 handler，正常出读数；`command` 用 `fleet.openBoard`、`setGithubToken` 用内存 vault 里
   真落了一条为判据。
3. **`setGithubToken` 次序**：未知键时 `secrets.set` 与 `storage.set` 调用数都为 0、audit 表里
   没有新增 `github.token.rejected`/`github.token.set` 行。
4. **必填键的既有值域校验不被闸取代**：`{}` 仍抛原来那句值域文案（证明闸是加在前面而不是替掉它）。
5. **清单与读取一致**（静态锚）：对每面断 `allowed` 数组与该 handler 体里出现的 `params.<k>` 集合
   相等——照 §1 的行段用 `readFileSync` + 正则现读，别把清单抄进断言里（这条与体积额度测试同一手法，
   额度不写死在断言里）。

装配路子照本文件已有的 fake orca（`main-wiring.test.mjs` 同源），内存 vault 照
`secrets-clear.test.mjs`；本单不动那两个格子。

### 2.4 两处陈旧指针（F-750 余账，注释行，逐字照改）

F-750 把 `RECYCLE_PARAM_KEYS` 与 `recyclePathKey` 从 `recycle.mjs` 搬进了
`worker/surface/recycle-contract.mjs`，留下两处指向旧家的口径：

- `shared/fleet-protocol.mjs:215`：`单一事实 = \`recycle.mjs\` 的 \`RECYCLE_PARAM_KEYS\``→ 把`recycle.mjs`改成`recycle-contract.mjs`。
- `worker/host/worktree-deps.mjs:592`：`与 \`surface/recycle.mjs\` 的 \`recyclePathKey\` 同口径`→ 改成`surface/recycle-contract.mjs`，**后半句「但这里不 import 它——那是 surface 层」原样保留**，那句分层
  理由与新家无关、仍然成立。

历史 brief 文档里另有四处同样提到旧家（`docs/prd-f736:16`、`prd-f737:19`、`prd-f739:63`、`prd-f741:28`），
**不许改**——那是发出当时的快照。

### 2.5 额度表不动

`editor/size-budget.test.ts` 本单一行都不改：main.mjs 的 2900 与 param-keys 的默认档 400 都还装得下
净增。若实际增行把 main.mjs 顶过 2900，**停下来报，不许顺手放宽**（额度只准变严，放宽必须评审侧点名）。

## 3. 交付

分三笔提交，各自可独立回退：

1. `refactor(F-751): 五个裸面接未知入参键闭集闸` —— `shared/param-keys.mjs` 五个数组 +
   `worker/main.mjs` 五处 `assertParamKeys` 与 import 行。
2. `test(F-751): main-param-closure 扩写五面执法点` —— 只动 `worker/observer/main-param-closure.test.mjs`。
3. `docs(F-751): 清两处 F-750 余账指针口径` —— 只动 §2.4 那两行注释。

交付报告要含**逐面映射表**：面名 → 闸插入的实际行号 → 该面 handler 体里读到的 `params.<k>` 清单 →
`allowed` 数组内容，三者必须逐项相等；外加 §2.4 两条指针改前/改后的原文。

白名单格子（除此之外一格都不许多动）：`worker/main.mjs`、`shared/param-keys.mjs`、
`worker/observer/main-param-closure.test.mjs`、`shared/fleet-protocol.mjs`、
`worker/host/worktree-deps.mjs`。

## 4. 非目标

- **不给 `panels.handle` 加中央闸**（那会让每面的清单失去身份，也与 F-744 的每面显式调用形状冲突）。
- 不合并那「存量三套未知键实现」（`param-keys.mjs:6` 已注明收敛方向未定）。
- 不修 `unknownParamKeys` 的 symbol 键盲区（`main-param-closure.test.mjs:189` 已如实记为既有盲区）。
- 不动 `recycle` 面的任何逻辑，也不动 §2.4 之外的 recycle 相关文案。
- 不新增事件 kind / outcome / 参数键，不改协议请求面名，不动 `editor/board.tsx` 的调用形状。
- 不给 `command` 面的 `args` 内部再加一层键校验（那是各命令自己的契约，不在本单）。

## 5. 验收

四闸（评审侧在**合并后的干净主线**上重跑，命令与 cwd 写死）：

| 闸         | 口径                                                                                                                            | 期望                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| vitest     | `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` @`plugins/fleet-console`                                | 退出码 0；**文件数 66**、用例数 **2351 + 本单新增例数**、且 `Tests` 行里 **skipped=0** |
| oxlint     | `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` @**仓库根** | 退出码 0，**0 warnings / 0 errors**                                                    |
| 格式权威   | 提交态 LF blob 逐格 `oxfmt --check`                                                                                             | 每格 `exit=0 matched=1`                                                                |
| 合入完整性 | `git diff <分支尖> HEAD -- plugins/fleet-console`                                                                               | 0 字节                                                                                 |

**计数不变量必须带 skipped**：把一条用例改成 `it.skip`，vitest 既不减 collected 总数、也不退非零
（F-750 实测 `2350 passed | 1 skipped (2351)`、退出码 **0**）。只写「全绿」是漏的。

反查刀（评审侧亲跑，每刀只允许点名目标用例红，还原后 `hash-object == HEAD:<file>` 且该格
`git status` 为空）：

| 刀  | 注入                                                | 必须红                                                                   |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------ |
| N1  | 删掉 `fleet.why` 那行 `assertParamKeys`             | 只有 §2.3-1 里 `fleet.why` 那条拒未知键用例红                            |
| N2  | 把 `WHY_PARAM_KEYS` 写成 `['taskId']`（少 `runId`） | 只有「合法载荷确实放行」族里 `fleet.why` 那条红（带 runId 的调用被误拒） |
| N3  | 把 `setGithubToken` 的闸挪到 `secrets.set` 之后     | 只有次序用例红（调用数不再是 0）                                         |
| N4  | 把未知键的值拼进错误消息（改 `param-keys.mjs:44`）  | 哨兵断言红，且 F-744 那族同哨兵用例一起红——**这条要如实计入影响面**      |
| N5  | `COMMAND_PARAM_KEYS` 里塞一个不存在的键 `'ghost'`   | §2.3-5 那条「清单与读取一致」的静态锚红                                  |

结构尺（不过即判负）：`grep -c "assertParamKeys({" worker/main.mjs` 必须 **5 → 10**；
`shared/param-keys.mjs` 的相对 import 数仍为 **0**。

**旧家指针的尺（立项时先纠自己一次）**：`grep -rn 'recycle\.mjs`' shared worker`（排除 docs）实测
**7 处**，本单只改其中 2 处——另外 5 处（`worker/host/deps-shell.mjs:6/:24/:61`、
`worker/host/worktree-deps.mjs:34/:53`）逐条读过来，说的是**模块本体**（谁是调用方、谁只读只发 git、
拦截闸门落在哪个文件），`createRecycleSurface`与整个闭包体确实还住在`recycle.mjs`，那 5 句**仍然成立，
不许动**。所以改后的期望是：`shared/fleet-protocol.mjs:215`与`worker/host/worktree-deps.mjs:592`
两处不再把已搬走的符号（`RECYCLE_PARAM_KEYS`、`recyclePathKey`）指向旧家，剩余 5 处命中原文照旧进入
报告并逐条注明「说的是模块本体」。**判据不是命中数为 0**——我第一稿就把这条尺写成了 0，那是没数过的说法。
