# 架构后续演进实施记录

执行计划：[架构后续执行计划](plan-architecture-followup.md)。基线提交：`bfea159`（`master`）。工作分支：`feat/architecture-followup`（隔离 worktree）。

---

## 阶段 A：线与运行模型收口 — 已验收

完成 A1–A12 全部代码、迁移、界面与回归验证：

- **A1 节点运行方式统一 (`runMode`)**：`participation`（`global / manual / bypassed / paused`）迁移并统一为 `runMode: "auto" | "confirm" | "bypass" | "off"`，对 Agent 与可执行 Flow 节点同等生效；`nativeTrigger`、`rerun`、`planMode` 在检查器收拢至折叠“高级”分组并附说明。
- **A2 提示词双字段 (`instruction` / `draft`)**：移除 `task`、`continuationPrompt` 及绑定自动复制逻辑；手动启动优先 `draft`（发送后清空）并回退 `instruction`，上游接续恒读 `instruction` 且保留 `draft`；`lastSubmittedTask` 仅作只读历史。
- **A3 启动动词收口**：保留 `single` 带下游并合并 `from-node` 别名（统一补取上游已完成结论），新增 `only`（`singleNodeOnly`，不推进下游令牌），统一在卡片、右键、检查器、命令面板露出 `启动 / 只跑这一个 / 跑到这里`。
- **A4 “为什么没跑”解释**：新增 Host `@Remote explainNode(nodeId)` 与快照摘要 `snapshot.nodeExplanations`，与 `derivePendingItems` 共用同一派生链路；新增 [NodeExplainChip.tsx](../packages/flowspace/src/client/components/NodeExplainChip.tsx)，在卡片闲置/等待态显示一行摘要，点击展开完整原因与待办操作。
- **A5 范围边界干净结束**：移除 `PendingItem.gate === "boundary"`；触及 `run.scope` 边界时干净结束并写入备注 `"在 X 处到达范围边界，可从这里继续"`；旧存档挂起的边界令牌在 `migrateRun` 加载边界自动收口；Operator 硬边界 `hardBoundaryScope` 维持严格截断。
- **A6 分叉迁至 `sessionOrigin`**：接续 `mode` 收口为 `"conclusion" | "session"`；分叉迁移至目标 Agent `sessionOrigin?: { fork: string }`（创建会话后在 Host 编辑校验层锁定禁止修改）。
- **A7 环级循环上限 (`loopLimits`)**：移除边级 `maxRounds`，改为文档/模板/快照/`run.graph` 级 `loopLimits?: Record<string, number>`（SCC 稳定键，拆合取最小值 `reconcileLoopLimits`）；画布在环上渲染单行 `"第 n / N 轮"` 徽标并支持点击内联修改。
- **A8 同向接续 + 事件冲突**：`canConnect` 与编辑校验拒绝同向 `A→B` 共存（返回 `flow_continuation_event_conflict`），允许反向 `B→A`；旧存档加载时保留双线并产生 `GraphDiagnostic`。
- **A9 `FlowEdge` 判别联合与清理 `trigger: "off"`**：拆分为 `ContinuationEdge | ReferenceEdge | EventEdge`，编辑边界 `documentSchema` 严格拒绝跨种类无关字段，加载边界通过 `migrateGraph` 迁移并剥离无关字段；源码审计 `rg 'trigger === "off"|trigger: "off"' packages/flowspace/src` 仅命中 `core/migrate.ts:145`。
- **A10 声明式内置节点规则表**：新增 [builtinSpecs.ts](../packages/flowspace/src/core/builtinSpecs.ts)（`BUILTIN_NODE_SPECS`），统一驱动 `connect.ts` 与 `nodes/policy.ts` 的端口和能力推导。
- **A11 Host 统一待办操作**：`PendingItem` 携带 Host 下发的 `actions: PendingItemAction[]`，新增统一 `@Remote resolvePending({ itemId, actionId, payload? })`，各界面不再按 `item.kind` 硬编码动作分支。
- **A12 新建菜单四族合并与就地子类型切换**：新增 [subtypeSwitch.ts](../packages/flowspace/src/core/nodes/subtypeSwitch.ts)（`SUBTYPE_GROUPS`、`switchNodeSubtype`），在 [nodeCreateCatalog.ts](../packages/flowspace/src/client/nodeCreateCatalog.ts) 浏览态折叠为 `判断 / 人工 / 取列表 / 列表变换` 四族入口，搜索直接命中子类型；Flow 卡片与检查器支持就地切换子类型并迁移兼容配置，提示丢失的非默认字段。

### 阶段 A 验证证据

- **`pnpm check`**：通过 — Host/Client 构建、双端增量类型检查 0 错，快速领域单测 **24 文件，372/372 pass，0 fail，0 skipped**。
- **`pnpm test:smoke`**：通过（98.98s）— 真实 rc.3 Host `initial`（`nativeTools`、`webhook`、`human`、`taint`、`messages`、`serial sessions / confirm / fork / spill / native chat`）与 `restored` 冷恢复全部通过。
- **旧分支清理门禁**：`rg -n 'trigger === "off"|trigger: "off"' packages/flowspace/src` 仅命中 `packages/flowspace/src/core/migrate.ts:145`。
- **`pnpm dev:mock` 目视检查**：已通过浏览器实测鉴权画布（`http://127.0.0.1:3191/#flowspace`）：
  - Agent 卡片（`节点指令` / `本次发送草稿` / `启动` / `只跑这一个`）与检查器（`参与模式` / `会话来源` / 折叠 `高级` / `为何未运行`）正常渲染且零控制台报错。
  - 新建菜单展示四族合并入口，搜索 `ai-judge` / `dedupe` 直接命中；创建 `条件判断` 后在卡片与检查器均可就地切换为 `AI 判断` 并更新端口与配置。
  - 实测中发现环徽标 `"第 0 / 3 轮"` 在零宽层下竖排折行，已补充 `width: max-content; white-space: nowrap;` 并锚定至回环底边，二次复核确认单行显示（`91.5 × 24.3 px`）且内联改值 `3 → 5` 立即生效。
  - 底部运行记录抽屉与“待确认与审批”页签渲染正常，全程零未捕获异常。
- 同步更新：[架构审查文档](architecture-review.md)（第七、十节）、[AI 项目索引](ai-index.md)。
