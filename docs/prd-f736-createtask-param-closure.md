# F-736 派单 brief：`fleet.createTask` 必须当场拒绝未知入参，`fleet.command newTask` 的闭集由同一份键集驱动

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-13
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip；不在 brief 里写死哈希，免得回填时自我指涉）（F-734/F-735 已并入，`fleet.recycle` 已有同形状闸，别照抄旧写法）
- 目标仓：`D:/project/orca-fleet-console`，分支由宿主给（`fleet-agent/agent-<taskId>`）
- 体量：一轮做完，不许扩范围

## 1. 问题（评审侧现读，非猜测）

`fleet.createTask` 逐键读入参、清单外的键连看都不看：

- 实现 `worker/host/task-actions.mjs:1222` `async function createTask(input)`，`const params = typeof input === 'object' && input !== null ? input : {}`；随后逐键读 `params.title`(:1225) / `params.prompt`(:1229) / `params.projectId`(:1233) / `params.agentKind`(:1258) / `params.timeoutSec`(:1280) / `params.base`(:1290) / `params.maxTurns`(:1298) / `params.budgetUsd`(:1308) / `params.briefPath`(:1320)（**这份清单是评审侧 grep `params.` 得到的，未必全**——你要自己再 grep 一遍并把完整清单写进报告，缺一个键就是把闸留了个洞）。
- 后果比 `fleet.recycle` 轻但更常见：**拼错的键静默消失**。真机口径举两个例子——`{maxTurn: 400}`（少个 s）会以默认 maxTurns 建任务并正常派发，跑几十分钟才发现额度不是你要的；`{timeOutSec: 3000}` 同理。返回体一路 `ok`，没有任何一条线索指向「你那个键白写了」。
- `fleet.command` 的 `newTask` 是同一条链的另一半：`worker/surface/commands.mjs:126-132` 的 `COMMAND_ARGS` 里 `newTask` 是 **`closed: false`**，注释（:114-115）写得很诚实——「入参要转交 fleet.createTask，键的把关归 createTask，这里只校它自己读得懂的两键，避免把 D61 扩成 createTask 的重构」。而 :920 `newTask(args)` 在 title/prompt 齐了之后 `await taskActions.createTask(params)`（:935）原样转交。所以 **createTask 加上闸，newTask 这条转交链就自动有了闸**；但 `closed: false` 这个形状会误导下一个读代码的人，以为「这个面的键没人管」。

现成形状就在本仓，照抄别另造：`worker/surface/recycle.mjs:148` 的 `RECYCLE_PARAM_KEYS`（F-734，刚并入）+ 同文件 `assertRecycleParamKeys`，以及 `task-actions.mjs:301` 的 `ACTION_TOP_LEVEL_KEYS` + `:349` 的 `assertKnownActionKeys`（D49）。**措辞、点名单个未知键、回显允许清单、抛在任何副作用之前**——这三条都要与它们一致。

## 2. 要做的事

### 2.1 `createTask` 的键闭集

- 在 `worker/host/task-actions.mjs` 内新增**导出的**常量（建议 `CREATE_TASK_PARAM_KEYS`，形状照 `RECYCLE_PARAM_KEYS`：`Object.freeze([...])`）。键集**只能来自你 grep `params.` 的现读结果**，并在报告里逐键给行号。
- `createTask` 体内在任何 store 写入、任何 `appendAudit`、任何 idempotency 计算**之前**做校验；未知键即抛，文案 `fleet.createTask: 未知入参 "a"、"b"——fleet.createTask 只接受 <允许清单>，未创建任务`（前缀与 `fleet.recycle` 同形，便于调用方一眼认出口径）。多个未知键**全部点名**、去重、**字典序**（与书写顺序无关）。
- **只校键名，绝不顺手收紧键值**：`undefined` 与 `null` 在现网都是「这一项没给」的合法写法——`params.timeoutSec !== undefined && params.timeoutSec !== null`（:1280）这类判据是**既有契约**，一个都不许改。`null` 值不抛、不报错、不降级。
- 不许改 `dependsOn` / `parentTaskId` 的语义（F-106 拆单），不许改幂等键派生口径（F-103），不许改 `pending_approval` 初始态。

### 2.2 `newTask` 的闭集由同一份键集驱动

- `COMMAND_ARGS.newTask` 改成 **`closed: true`**，其 `keys` 表**必须从 `CREATE_TASK_PARAM_KEYS` 导出**（引用同一份常量），而不是再手抄一遍——两处清单迟早漂移。若现有 `keys` 的 `{ type }` 形状无法表达「转交给 createTask 校验」，就给它加一个最小、单点的表达方式（例如允许 `type: 'any'`），并在报告里说明你为什么这样选、为什么不复制一份清单。
- **必须过的一条回归**：类型不对的**已知键**（数字 taskId 那一类，见 :37 的 D61 注释与 `shapeHint`）在 newTask 上的既有行为不许变；未知键在 `fleet.command {command:'newTask', ...}` 上抛出的文案要能指回 `fleet.createTask` 的口径（谁拒的就说谁），别出现「同一个错被报两遍」或「两道闸文案打架」。
- 同步 `shared/fleet-protocol.mjs` 里 `fleet.command` / `fleet.createTask` 的注释（该文件 421 行 / 额度 450，有余量）：把「清单外的键当场拒」写进调用方真正会读的那份契约。**这是本单唯一允许的跨文件文档改动**，动别的 shared 语义算越界。

### 2.3 现网调用方必须一个都不破

- 先 grep 全仓（含 `editor/`、`worker/observer/`、`worker/surface/`）谁在发 `fleet.createTask` / `newTask`，把每一处的入参键列进报告。**评审侧自己的派发载荷就是键集 `title,prompt,projectId,agentKind,base,maxTurns,timeoutSec,briefPath,idempotencyKey`——这条必须原样收得下**，把它写成一条真用例（不是常量比对）。
- 编辑器新建任务面板（`plugins/fleet-console/editor/`）发的那一份是最容易漏的回归源，务必自己读一遍它拼的键。

## 3. 测试矩阵（`worker/host/task-actions.test.mjs` 与 `worker/surface/commands.test.mjs`）

1. 未知键当场抛：`{title, prompt, projectId, maxTurn: 400}` → 抛，文案含 `"maxTurn"` **与**完整允许清单；断言抛之前 `store.createTask` **一次都没被调用**、`appendAudit` 一条没落（形状抄 F-734 那条 `git.commands()==[] && audits==[]`）。
2. 多个未知键全点名 + 字典序稳定（两种书写顺序给出逐字相同的文案）。
3. 全合法键一次给全（含 §2.3 评审侧那一套）→ 建任务成功，返回 taskId；这是「闸没把正门夹死」的证据。
4. `null` 值仍合法：`{title,prompt,projectId, timeoutSec:null, maxTurns:null, agentKind:null, base:null}` → 与省略它们同结果（既有契约不许被顺带收紧）。
5. `fleet.command {command:'newTask'}` 带未知键 → 拒，且 `taskActions.createTask` 未被调用（转交之前就被拦下）。
6. `fleet.command {command:'newTask'}` 已知键类型不对（如 `title: 123`）→ **既有行为不变**（这条是防你把 D61 改出新语义）。

**既有用例零改动**是硬要求。若某条既有用例本来就靠「未知键被忽略」活着，**必须点名是哪条、为什么**（说清它原来传了什么键、现在改成什么）。测试只写语义断言，不许测常量的字面值凑数。

## 4. 门禁与体积（只认命令自己的退出码）

- 全量套件：cwd 必须在 `plugins/fleet-console`，用绝对入口
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`。
  基线（`3f90180d` 现读）：**60 files / 2246 tests / EXIT=0**。文件数不许跌。
- oxlint：cwd 在仓库根，`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`。基线 **120 files / 0 errors / 2 warnings**（那两条 `import(no-cycle)` 是既有告警，不许新增）。
- 体积表 `editor/size-budget.test.ts` 现读（`3f90180d`）：

  | 文件 | 实测 | 额度 |
  | --- | --- | --- |
  | `worker/host/task-actions.mjs` | 2176 | 2200（**只剩 24 行**） |
  | `worker/host/task-actions.test.mjs` | 3650 | **3650（零余量）** |
  | `worker/surface/commands.mjs` | 1062 | 1100 |
  | `worker/surface/commands.test.mjs` | 1400 | **1400（零余量）** |
  | `shared/fleet-protocol.mjs` | 421 | 450 |

  预授权上限：`task-actions.mjs` 2200→**2260**、`task-actions.test.mjs` 3650→**3760**、`commands.test.mjs` 1400→**1500**、`commands.mjs` 1100 不动。**F-734 的先例照办：预授权是上限不是指标，实测没顶到就不许抬格子**（那条交付把源文件格留在 900 是对的，评审侧认了）。抬了哪一格都要写实测行数。
- **`check:changed` / `pnpm exec` / `pnpm install` / `pnpm run` 一律不许跑**（`plugins/fleet-console` 下装依赖会污染主仓链接树，这是硬红线）。主仓 `D:/project/orca-fleet-console/node_modules` 只读，不许建、不许改、不许删。

## 5. 纪律（违反一条就驳回）

1. 分段提交：fix / test / chore 各一笔，`git add <具体文件>`，**绝不 `git add -A`**。
2. **绝不 `--no-verify`**、绝不 push、绝不建 PR、绝不 `git push --force`、绝不改 git config。
3. 临时脚本一律写到仓库外：`%LOCALAPPDATA%/Temp/fleet-review/f736/`，**不要提交进仓库**，也不要在报告里声称跑过没跑的东西。
4. 判红绿只认命令自身的退出码：不许写 `命令 | tail; echo $?`（那是 `tail` 的码），不许在同一语句里用 `$(...)` 之后再读 `$?`（命令替换会把 `$?` 洗成替换的码）。
5. **oxfmt 的坑**（评审侧已量过，别再报假数）：本仓 `core.autocrlf=true`，工作树是 CRLF，`oxfmt --check` 对**任何**插件文件都报红，与内容无关；而且 `plugins/**` **不在 lint-staged 的 glob 里**（`!(cloud|plugins)/**`），钩子不会替你兜底。要判「内容格式对不对」：把文件以 **LF** 复制到一个放着 `.oxfmtrc.json` 的临时目录再 `--check`。上一波 F-734 的交付就漏了一行 101 字符超 `printWidth=100`，由评审侧代补。**你这波要自己把它过了**，报告里写清用的什么方法。
6. 报告里的可核对断言（行数、用例数、退出码、"零改动"）必须来自你自己的命令输出，不许凭记忆写。上一波有交付写「既有 45 条语义一行未改」而 diff 里有删除行——**写了就要能被 `git diff --numstat` 验伪**。

## 6. 交付报告必须回答

1. `CREATE_TASK_PARAM_KEYS` 的逐键来源行号，以及你 grep 的方式（命令 + 输出片段）。
2. 全仓 `fleet.createTask` / `newTask` 调用方清单，和每一处传的键。
3. 你为「已知键类型校验」和「未知键闭集校验」这两件事的分工是怎么定的（谁先谁后、文案怎么不互相打架）。
4. `commands.test.mjs` / `task-actions.test.mjs` 零余量格子你最后抬没抬、实测多少行。
5. 反向取证：摘掉校验调用那一行，哪些用例红了（贴命令与红用例名）；还原方式与证明（`git hash-object` == `git rev-parse HEAD:<path>`）。
6. 你判不了 / 没做的，照实写。宁可写「判不了」，也不要编一个机制。
