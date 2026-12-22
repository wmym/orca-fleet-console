# F-737 派单 brief：PR 映射面（`fleet.setPrMap` / `fleet.prMapDelete`）也要当场拒绝未知入参

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-13
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip；不在 brief 里写死哈希，免得回填时自我指涉）（F-736 的 brief 已提交；F-734/F-735 已在主线，`fleet.recycle` 有同形状闸可抄）
- 目标仓：`D:/project/orca-fleet-console`
- 体量：只做这两个面，`fleet.reportMetric` / `fleet.setGithubToken` / `fleet.clearGithubToken` **不许顺手改**（同形状，另立单）

## 1. 问题（评审侧现读，含一条对上一波交付报告的更正）

`worker/host/pr-map.mjs` 的两个写入口都是「逐键读我认识的，清单外的看都不看」：

- `upsert`（写入口，:441 起）第一行就是 `const verdict = validatePrMapInput(input)`；`validatePrMapInput`（:185-213）内部是一张固定四键的 `specs` 表（`projectId`/`upstream`/`fork`/`base`），逐键过 `checkCommon` + 深校验，然后**只用这四键拼 `entry` 返回**——清单外的键从这里开始就不存在了，调用方以为自己传了的东西对落库结果毫无影响。
- `remove`（:494-517）只读 `params.projectId`（:500），其余键连引用都没有。
- **更正**：上一波 F-734 的交付报告 §6.1 写「`:452 delete next[projectId]` 是真删 KV 行，和 recycle 同罪、优先级最高」。评审侧现读：:452 那条 `delete` 在 `upsert` 的 D68「等价即撤销覆盖」分支里（:451-452），是**写入口的正常收敛**，不是注销面；真正的注销是 `remove`（:494 起）。**本单的风险等级因此比那份报告说的低**：
  - 拼错**必需**键现在就是响的——`checkCommon(undefined, …)` 给 `{ok:false, reason:'missing'}`（:117），`validatePrMapInput` 直接带 `field` 返回，`upsert` 抛 `PrMapValidationError`。所以「把 `fork` 写成 `forkRepo`」不会静默写坏映射。
  - 真正静默的是**多余键**：调用方以为自己开了某个开关（`hard`、`force`、`deleteAll`、`cascade` 这类它凭空发明的词），实际什么都没发生，返回 `ok:true` 且映射照写/照注销。注销面尤其扎手：它本来就只该有一个入参，多给的任何键都只可能是误解。
  - 结论：**这是 D49/D50/F-734 那条「破坏性与写库面的入参键必须是闭集」纪律的补漏，不是事故复现**。报告里请按这个口径写风险，不要拔高。

现成形状照抄，别造方言：`worker/surface/recycle.mjs:148` 的 `RECYCLE_PARAM_KEYS` + `:264` 的 `assertRecycleParamKeys`（F-734，刚并入），以及 `task-actions.mjs:301` `ACTION_TOP_LEVEL_KEYS` + `:349` `assertKnownActionKeys`（D49）。

## 2. 要做的事

### 2.1 两个面各自的键闭集

- 在 `pr-map.mjs` 内新增两个导出的常量（建议 `PR_MAP_SET_KEYS = ['projectId','upstream','fork','base']`、`PR_MAP_DELETE_KEYS = ['projectId']`），形状 `Object.freeze([...])`。**`validatePrMapInput` 的 `specs` 表与 `remove` 读的键必须与它们同源**——不许出现「校验查五个、文档写四个」这种漂移（这正是 F-734 立单的理由）。
- 未知键即拒，**先于任何 KV 读写**：`upsert` 里要在 `await runtime()`（:447）之前，`remove` 里同样在 `await runtime()`（:511）之前——不许出现「先把 KV 读一遍再告格式错」。
- 文案点名**每一处**未知键（去重、字典序、与书写顺序无关），并回显该面的允许清单。两个面的清单不同（四键 vs 单键），文案要能说清是谁拒的。

### 2.2 拒绝原因要走既有闭集，不许另开口径

- 本面的错误通道是 `PrMapValidationError(field, reason, length, { face })`，`reason` 必须落在 `PR_MAP_REJECT_REASONS`（:79-91，12 条）里——**这张表被测试钉着**（`pr-map.test.mjs:140`、`:158`、`:459` 都断言 `expect(PR_MAP_REJECT_REASONS).toContain(reason)`）。
- 因此：若你新增一个 reason（建议 `unknown_keys`），**必须同时把它加进 `PR_MAP_REJECT_REASONS`**，并新增一条用例断言它在表里；否则审计侧那条「拒绝原因闭集」就出现了逃逸口径。
- `field` 与 `face` 怎么填要定清楚并在报告里说明：未知键不属于任何一个具体字段，建议 `field: 'payload'`。`face` 现读只有一半边——`pr-map.mjs:60` 有 `export const PR_MAP_DELETE_REQUEST = REQUESTS.prMapDelete`，**set 面没有对应常量**（`main.mjs:1760` 直接写 `panels.handle(REQUESTS.setPrMap, …)`）。二选一：按 :60 同一形状补一个 `PR_MAP_SET_REQUEST = REQUESTS.setPrMap`（本文件已经 import 了 `REQUESTS`，这不算扩面），或直接用 `REQUESTS.setPrMap`；别在 `face` 里硬编码字符串。
- **错误消息里绝不回显未知键的值**（未知键里装的可能是凭据；这条 D49 已经立过规矩，见 `fleet.action` 的注释）。键名可以回显，值不行。
- 不许改 `PrMapValidationError` 的构造签名、不许改 `too_many_entries` 那条「死锁出口」提示（:461-470）、不许改 D68 等价撤销语义、不许改 `sanitizeEntry` / `resolve()` 的取数顺序。

### 2.3 现网调用方一个都不许破

- `worker/main.mjs:1760`（`REQUESTS.setPrMap`）与 `:1789`（`PR_MAP_DELETE_REQUEST`）是仅有的两个 handler，请把它们的入参透传路径读一遍并写进报告：如果 handler 在到达 `upsert`/`remove` 之前先自己塞了别的键（例如把 `payload` 摊平），那这道闸的键集就得按**到达时**的形状定，而不是按调用方发的形状定——这一条必须现读确认，不许猜。
- `worker/observer/main-wiring.test.mjs:194`、`:196` 引用了这两个请求面，属于既有接线钉；套件必须继续全绿。
- 编辑器侧：请自己 grep 一遍 `editor/**` 有没有发这两个请求（评审侧现读没找到，但你的口径要独立），有就把它的键列进报告。

## 3. 测试矩阵（`worker/host/pr-map.test.mjs`，基线 607 行 / 额度 650）

1. `setPrMap` 带多余键（如 `{projectId, upstream, fork, base, force: true}`）→ 抛 `PrMapValidationError`，`reason` 在 `PR_MAP_REJECT_REASONS` 里，文案含 `"force"` 与四键清单；且假 KV 的 `set` **一次都没被调用**、`get`/读路径也没发生（用 IO 流水断言，别只断言返回值）。
2. `prMapDelete` 带多余键（如 `{projectId, cascade: true}`）→ 同样抛，清单只有 `projectId`；注销没发生（KV 里那条还在 / 没有 tombstone 落库）。
3. 多个未知键全点名 + 书写顺序无关（逐字相同文案）。
4. 四个合法键一次给全 → 正常写入（防正门被夹死）；`prMapDelete` 单合法键 → 正常注销。
5. 拼错**必需**键的既有行为不变：`{projectId, upstream, fork, forkbased: 'x'}`（少了 `base`）→ 仍报 `field: 'base'`、`reason: 'missing'`，**不许**被新闸抢先改成 `unknown_keys`（这条钉的是两道校验的先后次序，是最容易写错的一条）。
6. 值不回显：未知键的值塞一段像口令的字符串，断言错误消息里不含它。

**既有用例零改动**是硬要求；若某条必须改，点名是哪条、为什么。

## 4. 门禁与体积

- 全量套件：cwd 在 `plugins/fleet-console`，`node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`。基线（`f0db6261` 现读）：**60 files / 2246 tests / EXIT=0**（注意：F-736 并行在飞，若你 rebase 后基线数变了，以你实际起点 commit 的读数为准并在报告里写清）。
- oxlint：仓库根，`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`，基线 120 files / 0 errors / 2 warnings。
- **体积是这单最紧的地方**，现读：

  | 文件 | 实测 | 额度 | 余量 |
  | --- | --- | --- | --- |
  | `worker/host/pr-map.mjs` | **550** | **550** | **0** |
  | `worker/host/pr-map.test.mjs` | 607 | 650 | 43 |

  `pr-map.mjs` 正好顶格。处理顺序：先按「两个常量 + 一个共用校验器」写最紧的实现；若确实装不下，才抬 `pr-map.mjs` 到 **575**（预授权上限，写实测行数）。**不许为了省行数把校验器塞成一行流**，也不许去 `shared/` 新开公共工具（本单不扩面）。若你判断该文件已到了必须拆的边界，**先停下来在报告里说明**，由评审侧决定是并给 F-726 的拆分主线，不在本单里顺手重构。
- `check:changed` / `pnpm install` / `pnpm exec` / `pnpm run` 一律不许跑；主仓 `node_modules` 只读。

## 5. 纪律

1. 分段提交（fix / test / chore），`git add <具体文件>`，绝不 `git add -A`。
2. 绝不 `--no-verify`、不 push、不开 PR、不 force、不改 git config。
3. 临时脚本写到仓库外 `%LOCALAPPDATA%/Temp/fleet-review/f737/`。
4. 红绿只认命令自身退出码：禁止 `命令 | tail; echo $?`，禁止在同一个语句里 `$(...)` 之后再读 `$?`。
5. **oxfmt 口径**（上一波 F-734 就是在这里漏了一行 101 字符超 `printWidth=100`，由评审侧代补）：本仓 `core.autocrlf=true`，工作树 CRLF 让 `--check` 对任何插件文件都假红；且 `plugins/**` 不在 lint-staged 的 glob（`!(cloud|plugins)/**`）里，钩子不兜底。判内容格式：把文件以 LF 复制到放着 `.oxfmtrc.json` 的临时目录再 `--check`。报告里写清你用的方法。
6. 可核对断言（行数、用例数、退出码）必须来自你自己的命令输出。

## 6. 交付报告必须回答

1. 两个面的键集各自的来源行号；`main.mjs` 那两个 handler 在到达 `upsert`/`remove` 之前有没有改写/追加键（现读结论）。
2. 新 reason 的名字、是否进了 `PR_MAP_REJECT_REASONS`、钉它的那条用例。
3. 未知键校验与既有「必需键 missing」校验的先后次序是怎么定的，第 5 条用例证明了什么。
4. `pr-map.mjs` 最后多少行、抬没抬格子、为什么。
5. 反向取证：摘掉校验调用 → 哪些用例红（贴命令与红用例名）；还原证明（`git hash-object` == `git rev-parse HEAD:<path>`）。
6. 判不了 / 没做的，照实写。不许编机制。
