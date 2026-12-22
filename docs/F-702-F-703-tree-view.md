# F-702 / F-703 — 看板的项目维度（Project → Task → SubTask 树 + 项目筛选器）

任务：S2 · 分支 `fleet-agent/agent-T-148` · 基线 `76f048df`

## 1. 落点

| 文件                              | 改动                                                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `editor/board-projection.mjs`     | **新增**纯函数投影 `projectTree` / `treeRows` + 常量 `ALL_PROJECTS` / `NO_PROJECT_ID` / `LINEAGE` / `EMPTY_COLLAPSE` / `lineageNote` + 谓词 `projectBucketOf` / `hasParentColumn` / `matchesProjectFilter`。`projectBoard` 一行未动。 |
| `editor/board.tsx`                | 视图切换（泳道 ↔ 项目树）、项目筛选器 chips、树段/树行渲染、折叠；`filter` 增加第三维 `projectId`。                                                                                                                                   |
| `editor/board-projection.test.ts` | +33 条投影用例（边界逐条钉死）。                                                                                                                                                                                                      |
| `editor/board.test.tsx`           | +10 条板面冒烟。                                                                                                                                                                                                                      |

请求面不变：仍是 **15 请求 + 1 事件**，树全部从 `snapshot.projects[].{id,name,limit,active}` 与
`snapshot.tasks[].{projectId,parentTaskId,dependsOn,status}` 派生，没有新增任何 `plugin.request`。
`worker/**`、`shared/fleet-protocol.mjs`、`editor/protocol.d.ts` 未触碰。

## 2. 树投影的边界逐条怎么落地

层级只有三层：Project → Task → SubTask（`parentTaskId`）。Run / AgentSession 不在本单。
`dependsOn` 画成徽标 + `tree.edges`（`{from,to,fromProject,toProject,status,satisfied}`），
**不做门控**——上游 failed / 不在快照时子节点照旧渲染，红绿口径由 `dependencyView` 与调度器同源。

实现关键：连边、定深、命中判定全是**迭代**（候选链走链 + BFS 定深 + 按 depth 倒序回填 visible），
函数签名上没有一处递归，深链与长环都不会爆栈。

| 边界                               | 落地                                                                                                                                              | 测试名（`board-projection.test.ts`）                                                                                                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 父任务不在快照（已回收 / 已删）    | 子节点 `lineage=orphan`，**挂自己项目的根**，`claimedParentId` 保留声称的父，进 `anomalies` 台账                                                  | `父任务不在快照里（已回收 / 已删）→ 子节点按孤儿挂项目根，一张卡都不丢` / `孤儿进 anomalies 台账（kind + 声称的父），供表头一句「N 条血缘断边」`                                                                                                                |
| 自引用 `parentTaskId === id`       | 判在连边之前，直接断边落根，`children` 不可能包含自己                                                                                             | `自引用（parentTaskId === id）→ 断边按根处理，children 不含自己`                                                                                                                                                                                                |
| 成环                               | 每点至多一条父边（函数式图），按 id 升序走链，命中「重新进入当前路径」的那个节点即**只断这一条边**，环内其余节点照常成链；`counts.cycle` 记断边数 | `两节点成环 A→B→A：恰好断一条边，两条卡都在，depth 有限` / `长环（8 节点首尾相连）也只断一条边，且不递归爆栈`                                                                                                                                                   |
| 深链不爆栈                         | 迭代 BFS 定深 + 残余环安全网（visited 命中就断开补挂根）                                                                                          | `深链 5000 层（无环）也不爆栈：迭代实现，depth 一路加到底、一张卡不丢`                                                                                                                                                                                          |
| `parentTaskId` 缺省 vs `null`      | `null` → `lineage=root`（**确认**无父）；字段缺省 / 显式 `undefined` / 值不是串 → `lineage=unknown`（血缘未投影）                                 | `parentTaskId 缺省（老库没这列）= 血缘未知，不许当成「已确认的根」` / `parentTaskId = null（有父列、确认无父）= 真根，与缺省分得开` / `hasParentColumn 分清 null / 缺省 / 显式 undefined` / `脏值（父列在、值既不是串也不是 null）按血缘未知，不冒充确认过的根` |
| `projectId` 在 `projects[]` 查不到 | 合成项目节点：`known=false`、显示名兜底用 projectId，排在 `projects[]` 已知项目之后                                                               | `projectId 在 projects[] 里查不到 → 仍出项目节点，显示名兜底用 projectId` / `未知项目节点排在 projects[] 已知项目之后（顺序稳定，不闪）`                                                                                                                        |
| `projectId` 缺省 / 空串            | 落进 `NO_PROJECT_ID` 合成桶「未归项目」                                                                                                           | `projectId 缺省 / 空串 → 落进未归项目合成桶，卡不丢`                                                                                                                                                                                                            |
| 跨项目父子（父在别的项目）         | 子**不挪卡**：留在自己项目的根，`lineage=cross`，两个项目的 `counts.byProject` 都不双计                                                           | `跨项目父子：子留在自己项目的根上并标 cross，既不挪卡也不双计`                                                                                                                                                                                                  |
| 任何脏数据都不丢卡                 | `nodeCount` 恒等于可用任务对象数；空快照 / `tasks:null` / 数组里的 `null` 都不抛                                                                  | `空快照 / 非数组 tasks / 数组里的 null 都不抛，节点数与卡数对得上` + 各用例的 `tree.nodeCount` 断言                                                                                                                                                             |
| 计数口径                           | `counts`（含 `byProject`）永远全量，筛选只影响 `visibleCount` / `contextCount`                                                                    | `counts 不受筛选影响：同一份快照带筛选与不带筛选的 counts 完全一致` / `项目筛选：只看某项目时别的项目节点整片不出，但 counts 保持全量`                                                                                                                          |

## 3. 「null vs 缺省」在 UI 上怎么区分

两者**都必须落树**（否则丢卡），区别摆在血缘徽标上，不靠缩进或位置：

- `null`（S1 确认无父）→ 项目根，**不挂徽标**：它就是干净的根。
- 字段缺省 / 值不可用 → 项目根 + 徽标 **「血缘未知」**，`title` 写
  「parentTaskId 列缺省：血缘未投影，不能当成确认的根」。
- 孤儿 → **「孤儿」**（title 带声称的父与「不在快照」）；断环 → **「成环」**；自引用 → **「自引用」**；
  父在别的项目 → **「跨项目父」**。
- 树顶一行 `tree-anomalies` 汇总「血缘断边 N 条：T-3 孤儿 / C-1 成环 …」，超过 3 条用「等 N 条」收口。

板面证据：`board.test.tsx` 的
`边界在板面上说破：孤儿挂根带徽标、成环只断一条边、未归项目与未知项目都出节点`。

## 4. 视图切换与筛选叠加的交互口径

- **并存，不替换**：工具栏 `view-switch` 里「泳道 / 项目树」两颗 `aria-pressed` chip，默认仍是泳道。
  `projectBoard` 的分组、`counts`、`capSource`、`concurrency`、`starvation` 一字未改。
- **一份 filter**：`filter = { lanes, query, projectId }`，切视图**不清空**任何条件
  （测试 `视图切换共享同一份 filter：泳道里选的 lane 切到树仍然生效，父作为上下文留下`）。
- **项目筛选器**单选「只看某项目」，再点一次回「全部项目」；它与 `lanes` / `query` 叠加，
  判定顺序无关（测试 `项目 × lane × query 三个维度可叠加，且与判定顺序无关`）。
  泳道侧同样收口，但收口发生在渲染层（`matchesProjectFilter` 过 `lane.cards`），
  `projectBoard` 的返回值与 `counts` 不变（测试 `项目筛选同样收口泳道视图：只留该项目的卡，lane 计数仍是全量`）。
- **命中节点不许被父挡住**：父被 `lanes` / `query` 筛掉、子命中时，父作为**上下文行**留下（`.tree-row.context`，
  半透明），`visibleCount` 只数命中节点。整片不命中时项目节点仍出现（`matchedCount=0`），
  免得「筛没了」看起来像「项目没了」。
- **折叠 ≠ 筛选**：项目头与有子任务的任务行给 `▸/▾`，只影响 `treeRows` 出的行数，
  `tree-summary` 的「命中 / 共 / 上下文 / 依赖边」一字不变
  （测试 `折叠只藏行、不动计数（折叠是呈现，不是筛选）`）。
- 树行点击复用**同一个抽屉**（`openDrawer` → `buildDrawer`），不新造详情面。
- `board.tsx:2265` 的 `filtered` 判定扩到第三维：`lanes.length > 0 || query.trim() !== '' || projectId !== ALL_PROJECTS`。

## 5. 套件与质量门

| 门        | 基线 `76f048df`       | 本分支                                                                             |
| --------- | --------------------- | ---------------------------------------------------------------------------------- |
| 用例      | 41 文件 / 1797        | 41 文件 / **1840**（+43：投影 62→95，板面 212→222）                                |
| 执法 lint | 0 errors / 2 warnings | **0 errors / 2 warnings**（既有 `fleet-hooks ↔ orca-runner` import cycle，无新增） |

跑法（必须 `cd` 到插件目录用插件自己的 `vitest.config.ts`）：

```
cd plugins/fleet-console
node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run
node D:/project/orca-fleet-console/node_modules/oxlint/bin/oxlint \
  --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console   # 从工作树根跑
```

## 6. 已知取舍

- 树只到 SubTask 一层封顶（Run / AgentSession = S5）；跨项目的父只给徽标、不跨项目挪卡。
- ~~`dependsOn` 目前只到徽标 + `tree.edges` 数据，没画 SVG 连线~~（F-713 起画布按 `tree.edges`
  画虚线贝塞尔指向被依赖节点，徽标同时保留 id + 状态）。
- ~~树视图不做虚拟滚动：真机 46 条任务量级下 `treeRows` 展平是 O(n)，够；上万条再谈~~
  （F-713 换纯 Canvas：整棵树一次铺开，靠滚轮缩放 / 拖拽平移浏览，仍不做虚拟滚动）。
- ~~**无障碍技术债（F-713 遗留，另开单）**~~：**已随 F-714–F-721 清偿，不再另开单**（12-13 现读复核）。
  画布渲染器 `editor/board-tree-canvas.ts` 及其测试已删除，树改走 DOM+SVG：`board-tree-dom.ts:83-84`
  给舞台 `role="tree"` + `aria-label="项目树"`，`:242-251` 给每个节点 `role="treeitem"` 与逐字段
  `aria-label`（任务 = `T-NNN 标题`，项目 = 项目名），`:253-258` 挂 Enter / 空格激活。可聚焦性也不缺——
  节点本体就是 `<button>`，`buildProjectCard` 与 `buildTaskPill` 各带 `tabindex="0"`
  （`board-tree-dom-nodes.ts:47-48` / `:75-76`），Tab 能走到、`aria-label` 读得到。
  残留的是精修而非阻塞：折叠态没有 `aria-expanded`、子层没有 `role="group"` 包络、
  没有 roving tabindex 的树焦点管理。这三条按需在真实用户反馈出现时再立单，不作为待办挂着。

