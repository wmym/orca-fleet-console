# F-738 派单 brief：PR 映射的拒绝面——审计要分得清是谁被拒，文案不许有两份事实

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-13
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip）
- 目标仓：`D:/project/orca-fleet-console`
- 体量：只做 PR 映射的拒绝面。`fleet.reportMetric` / `setGithubToken` / `clearGithubToken` 的同形状敞口**不许顺手改**（另立单）。

## 1. 问题（评审侧现读，全部给了行号）

F-737 刚把两面的未知入参键闭上了，但**拒绝在审计面上仍然是糊的**，而且文案里埋了一份会漂的重复事实：

1. **两面在审计里长得一模一样。** `worker/main.mjs:1767`（set 面）与 `:1796`（delete 面）
   都写 `kind='pr.map.rejected'`、`detail={field, reason, length}`——同一个 kind、同一组键。
   评审侧今天想回答「这波到底是写入口被拒还是注销面被拒」，**光看 `fleet.db` 的 audit 表答不出来**，
   只能去正则扫 `Error.message` 的前缀。
2. **错误对象里有答案，但没往审计带。** `worker/host/pr-map.mjs:248-266` 的 `PrMapValidationError`
   构造函数收了 `{ note, face }`（`:254`），却只把它们拼进消息（`:259-260`），
   实例上只赋 `name/field/reason/length`（`:261-264`）。所以 handler 拿不到 `e.face`——
   **这是 F-737 交付时评审侧就没钉住的约束，责任在我，不在交付**（见台账 §32.3 第 8 条）。
3. **`bad_payload` 的文案硬编码了两份键清单，而且没有任何测试钉着它。**
   `pr-map.mjs:239-245` 的 `bad_payload: '入参必须是对象（写入口 { projectId, upstream, fork, base }，注销面 { projectId }）'`
   ——这份清单与 `PR_MAP_SET_KEYS`（`:190`，由 `FIELD_SPECS` 导出）/ `PR_MAP_DELETE_KEYS`（`:191`）
   是**两处独立事实**。评审侧现读 `grep` 过：全仓**没有一条测试**断言这段花括号文案，
   所以「加一个合法键、这里悄悄留在旧清单」今天是**不可见**的。
   对照同一函数里的 `unknown_keys` 面：`assertPrMapKeys`（`:271` 起）用的是 `allowed.join(' | ')`，
   **已经是派生**，并且被 `pr-map.test.mjs:622-623` 逐字钉住——**那就是本件要抄的形状**。
4. **`pr-map.mjs` 已经顶到天花板**：实测 **572 / 额度 575**，只剩 3 行。任何「往上加」的做法都放不下，
   这本身就是信号：拒绝面该搬出去（F-726 那条「先搬薄再执法」的路线，见 `docs/milestone-coverage.md` §18.7/§18.8）。

## 2. 要做的事

### 2.1 把拒绝面搬薄（主件）

- 新建 `worker/host/pr-map-errors.mjs`，把 **`REASON_TEXTS`、`SHAPE_REASONS`、`FIELD_LABELS`、
  `PrMapValidationError`** 整体搬过去（搬，不是复制；`pr-map.mjs` 里不留第二份）。
- `pr-map.mjs` 从新模块 `import`，并**继续原样再导出**这些名字（`export { … } from './pr-map-errors.mjs'`）。
  现读有 8 个文件引用 `pr-map.mjs`（`shared/fleet-protocol.mjs`、`worker/main.mjs`、
  `worker/host/task-actions.mjs`、以及 `pr-map.test.mjs` / `pr-map-faces.test.mjs` / `pr-map-d68.test.mjs` /
  `task-actions.test.mjs` / `observer/main-wiring.test.mjs`）——**一个都不许改引用路径**。
  再导出的意义就是：这一单是搬代码，不是逼八个调用方跟着动。

### 2.2 让审计分得清是谁被拒（功能件）

- `PrMapValidationError` 实例上带 **`face`**（值就用现有的两个常量之一：`PR_MAP_SET_REQUEST` /
  `PR_MAP_DELETE_REQUEST`，别造第三个字符串）。
- `worker/main.mjs` 两处 catch（`:1767`、`:1796`）把 `face` 写进 `detail`：
  `{ field, reason, length, face: cause.face ?? null }`。
  kind **保持 `pr.map.rejected` 不变**——不许为这个新增 kind，观测面已有按 kind 过滤的用法。
- **`note` 一律不进审计。** `unknown_keys` 的 note 里含调用方自己写的键名（`assertPrMapKeys` 点名未知键），
  那是**攻击者可控字符串**；审计表是要长期留存与全文检索的地方。消息面上照旧点名（F-737 已定），
  持久面上只留枚举。交付报告里请把这条写清：**为什么带 face 不带 note**。

### 2.3 文案改成派生（收敛件）

- `bad_payload` 的两份清单从 `PR_MAP_SET_KEYS` / `PR_MAP_DELETE_KEYS` 派生，别手抄。
  形状抄同一函数里 F-737 已经做对的 `allowed.join(' | ')`。
- **字节级不许动的现钉文案**：`pr-map.test.mjs:622-623` 逐字钉着
  `'只接受 projectId | upstream | fork | base'` 与 `'只接受 projectId'`（那是 unknown_keys 的 note，
  已经派生）。本单**不该改动这两段输出**——如果改了，说明你把 `assertPrMapKeys` 的文案顺手重写了，
  那属于破既有断言。
- 反过来，`bad_payload` 这段现在**没人钉**：§3 第 4 条就是给它补上派生断言，让「两份清单漂移」从此变红。

## 3. 测试矩阵（新用例只往 `pr-map-faces.test.mjs` 放，基线 495 行 / 默认测试档 600，有 ~105 行余量）

- `pr-map.test.mjs` 实测 **650 / 额度 650，零余量**——这单**不许**往里加行；要加就往 faces 放。
- 必测：
  1. set 面被拒 → `audit.detail.face === 'fleet.setPrMap'`；delete 面被拒 → `=== 'fleet.prMapDelete'`。
     **两面各至少一条，且断言的是值不是存在性。**
  2. 形状类拒绝（如 `shell_meta`）同样带 face——不许只在未知键这一条上带。
  3. **note 不落库**：构造一个带未知键（键名用可识别的哨兵串，如 `sentinelKeyXYZ`）的入参被拒之后，
     `JSON.stringify(await audits(store))` 里 **不许出现该哨兵串**；而 `Error.message` 里必须出现。
     这条正面钉住 §2.2 的取舍。
  4. `bad_payload` 文案派生：断言要从 `PR_MAP_SET_KEYS` / `PR_MAP_DELETE_KEYS` **拼出来**再比消息，
     而不是把清单再抄第三遍——这条的价值就是「将来加键，旧文案会红」。
     同时 faces 里要留一条既有形状回归：`pr-map.test.mjs:622-623` 那两段 `只接受 …` 串仍逐字成立。
- 必改：`worker/host/pr-map-faces.test.mjs:159-163` 现在是 **`toEqual({ field, reason, length })` 严格键集**，
  加了 face 之后它必然红。**改它，别绕它**（不许改成 `toMatchObject` 蒙过去）。
  同文件 `:180` / `:340` 是按 `reason` 投影的，应当不受影响——如果受影响，说明你多写了 detail 键。

## 4. 门禁与体积（口径照抄 F-737，命令写死在这里，别自己发明）

- 全量套件：cwd 必须是 `plugins/fleet-console`，入口用**绝对路径**
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`（基线 60 文件 / **2257** 测试）。
  **判红绿只认这条命令自己的退出码**，不许写成 `... | tail`（管道拿到的是 tail 的 0）。
- lint：仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  （基线 120 文件 / 0 error / 2 条既有 warning）。
- 格式：**`plugins/fleet-console/**` 在工作树里 `oxfmt --check` 天然假红**（主仓 `core.autocrlf=true`）。
  正确判据：把 blob 以 LF 写到**放着 `.oxfmtrc.json` 的临时目录**，用**绝对路径**
  `node D:/project/orca-fleet-console/node_modules/oxfmt/bin/oxfmt --check <file>` 判。
  临时目录写在仓库外（`%LOCALAPPDATA%/Temp/…`），**不许**把测试产物落进 `plugins/**` 或 `node_modules`。
- 额度：`pr-map.mjs` 搬出之后**必须低于 575**（台账与报告都要给搬前/搬后两个实测数）；
  新格 `worker/host/pr-map-errors.mjs` 按**落库实测向上取整到 50**，且要比搬走前严；
  `main.mjs` 实测 2860 / 额度 2900，够。**不许抬任何既有格。**
- 新格要同时进 `editor/size-budget.test.ts` 的 `LINE_BUDGETS`（不登记就吃默认档 400，会假红或假绿）。

## 5. 纪律

- **零改动清单**：`worker/host/pr-map.test.mjs`（零余量）、`shared/fleet-protocol.mjs` 的 `REQUESTS` 取值、
  任何 `editor/**`（除 `size-budget.test.ts` 加新格）、`worker/host/recycle.mjs`。
- 不许改 git config、不许建/删 `node_modules` 里的任何东西、不许跑 `pnpm install|exec|run`。
- 提交分段：搬（§2.1）一笔、审计（§2.2）一笔、文案（§2.3）一笔、测试（§3）一笔——
  **搬代码那一笔必须是无行为变化的纯搬迁**（评审侧会逐字节比对搬迁前后文本）。
- 报告不许拔高：这一单没有事故复现，是 D49/D50/F-734/F-737 纪律的观测面补全。

## 6. 交付报告必须回答

1. `pr-map.mjs` 搬前/搬后实测行数；`pr-map-errors.mjs` 实测行数与新格额度。
2. 两面审计 detail 的**实际键集**（贴你自己跑出来的断言输出，别贴设计意图）。
3. §2.3 派生之后，`:622-623` 那两段既有文案是否仍**逐字**成立（是/否 + 证据）。
4. 你跑了哪几刀反向取证（至少：①把 `face` 从审计里摘掉 ②把 `bad_payload` 清单改回手抄并把一份清单改错
   ③删掉再导出中的一行），每刀的红用例名。
5. 有没有哪条既有测试被你改了断言？逐条点名并给理由（`pr-map-faces.test.mjs:159` 那条是预期内的，别藏）。
