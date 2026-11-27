# FlowSpace 连线体系、安全门禁与双引擎收口执行计划

> **面向执行模型（Worker / Codex / GPT）的刚性执行规范**
> 请严格按 **Step 0 → Step 1 → Step 2 → Step 3 → Step 4** 顺序逐阶段小步推进（Step 5 仅在用户明确要求时执行）。
> **硬门禁**：每个 Step 完成后必须先跑通对应的构建、单测与集成冒烟，并把验收结果追加写入 `docs/wire-refactor-progress.md`，严禁跳步、严禁删改或跳过失败测试以强行通过。

---

## 零、执行前置准备与红线约束

### 0.1 环境与仓库规范（来自 `AGENTS.md`）
1. **目标基线**：`@deepseek-ai/dsh@0.2.2-rc.3`（严禁修改 `node_modules/@deepseek-ai/*`，严禁针对 GitHub master 写代码）。Node.js `>=24.9.0`，`pnpm@11.21.0`。
2. **文件备份红线**：**编辑任何仓库已有文件前**，必须先执行：
   ```bash
   node scripts/backup.mjs <文件路径1> <文件路径2> ...
   ```
   新建文件无需备份。全部源码与文档统一使用 **LF（`\n`）** 换行符。
3. **保护工作区已有文件**：
   - 开工前先运行 `git status --short`，保留工作区已有未提交文档与测试（`docs/architecture-review.md`、`docs/plan-node-protocol.md`、`docs/research-custom-nodes.md`、`packages/flowspace/src/host/snapshotFeed.ts`、`packages/flowspace/test/snapshot-feed.test.ts`）。
   - **唯一允许删除的冗余文件**：仓库根目录 0 字节的 `InteractionViews.tsx`（**切勿误删** `packages/flowspace/src/client/nodes/InteractionViews.tsx`！）。
   - 若遇到 Windows 跨 worktree 导致的 `node_modules` junction 损坏，先停止任何 dev watcher，用 `cmd /c rmdir /s /q node_modules` 与 `cmd /c rmdir /s /q packages\flowspace\node_modules` 后运行 `pnpm install --prefer-offline && git checkout -- pnpm-lock.yaml`。
4. **构建与共享边界**：
   - 凡改动 `packages/flowspace/src/index.ts` 的 `@Remote` 接口或共享类型，先运行 `pnpm build` 生成 `lib/typert.*`，再跑 `pnpm typecheck`。
   - 新增双端共享文件（`src/core/*`）须同步纳入 `packages/flowspace/tsconfig.client.json`，且不得导入任何 `node:*` 模块。
   - **验证命令**：
     - 全量编译 + 类型检查 + 单测：`pnpm check`
     - 定向单测：`pnpm exec tsx --test packages/flowspace/test/<文件名>.test.ts`
     - 运行时/调度/消息/插槽/触发器改动后必跑：`pnpm test:integration`
     - 修改客户端样式或组件后检查 `style-contract.test.ts` 与相关 UI 单测。

### 0.2 已锁定的架构边界与非目标（Non-Goals）
执行期间**不得违背**以下已拍板前提：
- **消息管道 vs 原生团队消息**：DSH 原生团队消息（主管 ↔ 成员）归 DSH 原生机制；FlowSpace `messageLinks` 专用于不同主 Agent / 节点包端点之间的持久异步管道。**绝不合并两套通道**，只做视觉/提示词区隔与 `messageLinks` 基础设施补齐。
- **动态与静态边界**：**接续拓扑与状态线拓扑在启动时冻结进 `run.graph`**；**引用装配（6 槽 + 装备包 + 容器写权限）在每步执行前从实时 `state.doc` 解析**并将实际生效快照固化进 `RunStep`。
- **非目标**：
  - 不重写 `Scheduler` 令牌内核；
  - 不把 `detail`（执行详情浮随卡）转成 `doc.edges`；
  - 不允许 `flowspace/ai-judge` 挂入 `check` 收尾检查槽（`check` 仅支持确定性检查）；
  - 不破坏旧画布/模板/快照加载：所有格式变化必须在加载边界自动无损迁移；
  - 除非用户额外指令，否则在 **Step 4 验收通过后停止**（Step 5 为可选后续阶段）。

### 0.3 `builtin-protocol-compatibility.test.ts` 基线更新原则
`packages/flowspace/test/builtin-protocol-compatibility.test.ts` 锁死了 27 个内置节点的 41 份配置端口与 5,417 条连线基线：
- **Step 0**：必须保持 100% 原始基线不动。
- **Step 1 / Step 2 / Step 3**：凡涉及本计划明确拍板的端口变更（参考入口 `"in"` → `"ref"`、Agent 新增 `"error"` 出口、`display` 开放 `"reference/in"`、Judge 开放 `"ref"` 口、容器新增 `emitsStatusEvents`），**严禁删除或注释掉基线测试**；必须在测试中以**显式白名单断言**精确覆盖预期增量（沿用该文件第 28–39 行和第 53–54 行的既有模式）。

---

## Step 0：P0 安全止血、UI 死路与断链修复（零文档迁移风险）

> **目标**：先彻底封堵已核实的 3 处污点绕过漏洞、修复自定义包/变量审批死路与多项前端/消息断链，不改动文档结构与端口基线。

### 0.1 封堵 `canvas_answer` 污点洗白
- **涉及文件**：
  - `packages/flowspace/src/core/humanGate.ts`
  - `packages/flowspace/src/core/scheduler.ts`
  - `packages/flowspace/src/host/operatorService.ts`
- **具体要求**：
  1. 为 `HumanGateController.answer` 与 `Scheduler.answerHuman` 增加可选参数 `caller: "human" | "agent" = "human"`。
  2. 仅当 `caller === "human"` 时，才允许 `resolveHuman`（`humanGate.ts:105`）和 `fields` 表单提交（`humanGate.ts:206`）调用 `clearSnapshotTaint(source)`；当 `caller === "agent"` 时必须调用 `inheritTaint(source, step, step.sources)` 保留输入污点（并且若传入 `step.human.proposal` 的 `actorSessionId` 已受污染，同样继承 `"untrusted"`）。
  3. `OperatorService` 调用 `scheduler.answerHuman`（包括定时自动提交的 `proposal`）时一律传入 `caller: "agent"`。

### 0.2 封堵 `canvas_board_action` 越权 + `TaintGuard` 覆盖全量控制工具 + 消除双重弹窗
- **涉及文件**：
  - `packages/flowspace/src/host/operatorService.ts`
  - `packages/flowspace/src/host/taintGuard.ts`
  - `packages/flowspace/src/index.ts`
  - `packages/flowspace/src/host/containers.ts`
  - `packages/flowspace/src/host/variables.ts`
- **具体要求**：
  1. 修复 `operatorService.ts:1103-1109` 与 `1131-1135`：当 `refs.length === 0`（Operator/Director 与目标看板之间无引用边）时，默认权限必须为 **`"read"`**（最小权限原则），严禁以 `"edit"` 作为 `reduce` 初值。
  2. 扩展 `src/index.ts:306` 的 `TaintGuard.isSideEffectTool`：纳入全部画布写/控工具：
     - `canvas_apply_changes`、`canvas_start`、`canvas_control`、`canvas_answer`、`canvas_release`、`canvas_board_action`（仅写动作，即 `args?.action !== "read"` 时视为有副作用）。
  3. **消除正常路径双重审批弹窗**：对已在工具内部执行 `requestToolApproval` / `approveWrite` 的写入工具（`file_write`、`note_write`、`board_write`、`var_set`），当会话已受污染且 `edge.ask === true` 时，由工具内部统一按 `tainted || edge.ask` 触发**恰好一次**审批，避免 `TaintGuard.preExecute` 与工具内部各弹窗一次（在 `taintGuard` 与 `containers.ts`/`variables.ts` 之间明确唯一审批责任点，并确保当没有任何 `edge` 或未走内部审批时 `TaintGuard` 仍兜底拦截）。
  4. 清理 `src/index.ts:197` 的 `taintedPackCalls` 泄漏：所有 `packs.invokeFace` 调用包裹 `try/finally` 确保抛错或中止时也能删除 `callId`。

### 0.3 `WatchService` 唤醒与 `OperatorService.inspect` 污点传播
- **涉及文件**：
  - `packages/flowspace/src/host/watchService.ts`
  - `packages/flowspace/src/host/operatorService.ts`
  - `packages/flowspace/src/index.ts`
- **具体要求**：
  1. `WatchService` 注入 `markSessionTainted?: (sessionId: string, reason: string) => Promise<void>` 与 `isSessionTainted?: (sessionId: string) => boolean`。
  2. `WatchService.triggerWakeup`（`watchService.ts:440-505`）检测目标 Run 或快照源是否含不可信污点（任一目标步骤 `step.taint === "untrusted"`、任一 `source` 受污染、或目标会话受污染）；若是，则：
     - 调用 `markSessionTainted(watcherSessionId, "watch-wakeup")`；
     - 用 `wrapUntrustedData(...)` 包裹 `<canvas-watch-wakeup>` 正文；
     - 在 `outbound.taint` 标记 `"untrusted"`。
  3. `OperatorService.inspect`（`operatorService.ts:704-742`）若读取到受污染 Run/Step 的 `output` / `sources`，必须标记当前调用者会话为受污染并用 `wrapUntrustedData(...)` 包裹对应文本。

### 0.4 `FlowShell` 统一渲染 `executionApproval`（消灭审批死路）
- **涉及文件**：
  - `packages/flowspace/src/client/nodes/FlowShell.tsx`
  - `packages/flowspace/src/client/nodes/judge/HumanApproval.tsx`
  - `packages/flowspace/src/client/nodes/OperationView.tsx`
  - `packages/flowspace/src/client/nodes/InteractionViews.tsx`
- **具体要求**：
  1. 在 `FlowShell.tsx` 中检测 `awaitingStep(props)`：当存在 `step.state === "awaiting" && step.human?.operation && step.executionApproval` 且调用方未显式声明自行接管（可加布尔 prop `handlesOperationApproval?: boolean`，仅 `OperationFull` 传 `true`）时，在 `FlowShell` 工作区顶部自动渲染 `<HumanApproval {...props} run={run} step={step} />`。由此 `flowspace/assign`、`flowspace/variable`、`GenericFlowFull`（自定义包）、`ExternalTriggerFull` 全部自动具备审批界面。
  2. 修复 `HumanApproval.tsx:115-116`：将 `option === "reject"` 映射到明确的拒绝文案（如新增 i18n 键 `flow_exec_reject`：“拒绝执行” / `"Reject"`），不再误显示为 `flow_exec_skip`（“跳过”）。

### 0.5 修复 7 处已证实的功能断链与 Bug
1. **`checkTurn` 异常/超时静默放行**（`packages/flowspace/src/host/agentSlots.ts:326-332`）：`catch` 块在记录 `checks.push({ ..., ok: false, error })` 的同时，必须向 `failures.push(...)` 追加错误原因，禁止跳过 `steer` 静默放行。
2. **`MessageService.release()` 空闲放行死锁**（`packages/flowspace/src/host/messages/messageService.ts:280-283, 311`）：
   - 当 `released === true` 时，豁免 `!allowWake` 的拦截条件；
   - 调用 `adapter.deliver(...)` 时传入 `allowWake: allowWake || released`，并调整 `delivery` 为 `{ ...delivery, whenBusy: released ? "next-step" : delivery.whenBusy, whenIdle: released ? "wake" : delivery.whenIdle }`。
   - 同步修复 `src/index.ts:901-905`：`MessageService.executionGate` 在用户首次放行 Agent 创建的节点后，持久化写入 `agentAuthoredApproved = executionHash(...)`，避免每条消息重复审批。
3. **快照恢复丢失 `messageLinks`**（`packages/flowspace/src/client/canvas/useCanvasActions.ts:1677-1700`）：`handleRestoreSnapshot` 同步恢复 `d.messageLinks = structuredClone(snap.messageLinks ?? [])`。
4. **`ActivitySurface` 与 `RunOverviewDock` 断链**（`packages/flowspace/src/client/canvas/CanvasChrome.tsx:355-385`、`packages/flowspace/src/client/surfaces/RunOverviewDock.tsx:134`）：
   - `CanvasChrome.tsx` 向 `<ActivitySurface>` 补传 `bridge` 与 `onExtendLoop`；
   - `RunOverviewDock.tsx` 向 `<HumanWaitRows>` 补传 `bridge`。
5. **`RunWidgets.tsx` 阻塞器恒为空**（`packages/flowspace/src/client/surfaces/RunWidgets.tsx:57-72`）：将 `blocker` 筛选改为 `stepItems.find((s) => s.state === "waiting" || s.state === "awaiting")`。同时修补 `CanvasSidebar.tsx:130`、`GroupsLayer.tsx:80-84`、`useCanvasActions.ts:356` 将 `"awaiting"` 纳入等待判定。
6. **快捷键穿透 7 个弹窗 & Memo 漏比**（`packages/flowspace/src/client/CanvasApp.tsx:741-752`、`packages/flowspace/src/client/canvas/ViewportCard.tsx:350-463`、`packages/flowspace/src/client/canvas/CanvasWorld.tsx:230`）：
   - `hasOpenDialog` 补齐 `packsOpen || variablePanel || arenaOpen || !!batchHumanId || !!reportRun || !!teamPicker || !!workflowImport`；
   - `ViewportCard.tsx` 比较器补齐 `presentation`、`controlAudit`、`diagnostics`；
   - `CanvasWorld.tsx:230` 右键拦截选择器补齐 `.fs-agent-slots, .fs-agent-slot-corridor, .fs-message-tag, .fs-message-waypoint, .fs-message-port`；
   - `CanvasApp.tsx:1305-1358` 向 `InspectorPanel` 补传 `selectedStructureCard`（激活结构卡检查器）；
   - 将硬编码中文（`CanvasTopBar.tsx:181`、`CanvasNodeCard.tsx:891,898`、`DirectorPresentBar.tsx:113,115`）抽到 `core/i18n.ts`。
7. **删除根目录 0 字节 `InteractionViews.tsx`**（先确认大小为 0 字节且路径为仓库根目录）。

### Step 0 验收清单
- 新增/补充单测（建议新建 `packages/flowspace/test/wire-refactor-step0.test.ts`）：
  1. Operator `canvas_answer` 回答受污染人工节点后，下游步骤仍保持 `taint: "untrusted"` 并触发 `executionGate`；真人 `answerHuman` 才清除污点。
  2. 无引用边时 `canvas_board_action` 拒绝写操作（仅允许 `read`）；受污染会话调用 `canvas_*` 被 `TaintGuard` 拦截。
  3. `WatchService` 唤醒和 `inspect` 传播污点并包裹 `<untrusted-external-data>`。
  4. 自定义包 / `assign` / `variable` 命中 `executionApproval` 时 `FlowShell` 渲染审批界面，`"reject"` 显示拒绝文案。
  5. `checkTurn` 抛异常与超时均触发 `agent.steer` 而非静默放行。
  6. `MessageService.release()` 可成功唤醒 `whenIdle: "hold"` 的空闲 Agent。
  7. `handleRestoreSnapshot` 完整保留 `messageLinks`。
- 运行：`pnpm check` 全绿 + `pnpm test:integration` 全绿 → 记录到 `docs/wire-refactor-progress.md`。

---

## Step 1：接续线（`continuation`）契约重构与加载期无损迁移

> **目标**：把接续线收敛为“只管推进执行 + 主产物传递（含写入容器与 `error` 异常支路）”，彻底消除 `continuation(trigger: "off")` 假引用、端口 `"in"` 重名碰撞与单值节点静默丢输入。

### 1.1 加载期无损迁移引擎（`src/core/migrate.ts`）
- **新增文件**：`packages/flowspace/src/core/migrate.ts`（双端共享，纳入 `tsconfig.client.json`）。
- **接入点**：`host/storage.ts` 的 `checkGraph` / `checkDocument` 入口、`host/documentService.ts` 文档与模板/快照导入入口。
- **确定性、幂等迁移规则**：
  1. **旧 `continuation(trigger: "off")` 迁移**：
     - 若 `edge.kind === "continuation" && edge.trigger === "off"`：
       - 若 `edge.mode === "fork"` 且目标为未绑定草稿 Agent（`!target.sessionId`）：迁移为 `trigger: "confirm"`（保留未执行的一次性分叉接续）；
       - 否则迁移为 `kind: "reference"`，`trigger: "off"`，并若目标为 Agent 且未设 `slot`，按兼容原则设 `slot: "inject"`（若 `edge.targetPort === "in"` 且目标为 Flow 节点，转 `targetPort: "ref"`）。
  2. **Flow 节点参考入口端口 ID 隔离（`"in"` → `"ref"`）**：
     - 将所有内置 Flow 节点描述符（`core/nodes/operations.ts`、`core/nodes/interactions.ts`、`core/nodes/variables.ts`、`core/nodes/data/*`、`core/nodes/loadout.ts` 等）中 `role === "reference" && direction === "in" && id === "in"` 的端口 ID 统一改为 `"ref"`。
     - `migrateGraph` 自动把所有旧边中 `edge.kind === "reference" && target.kind === "flow" && (edge.targetPort === undefined || edge.targetPort === "in")` 且目标存在 `reference/in` 的 `"ref"` 端口的边，迁移为 `targetPort: "ref"`。
     - 同步确保 `connectionPort`（`core/connect.ts:11-28`）在 `role === "reference" && direction === "in"` 且 `portId` 省略时，对 `flow` 节点优先匹配 `"ref"`（再兼容 `"in"`，保证自定义包若声明了 `id: "in"` 的参考口仍可工作）。
  3. **`@Agent` 提及改建引用线**：修改 `packages/flowspace/src/client/canvas/useCanvasMenus.ts:1054-1069`，`@` 任何画布节点（含 Agent）一律建立/复用 `reference` 线，彻底不再生成 `continuation(trigger: "off")`。
  4. **迁移后 `continuation` 仅接受 `trigger: "auto" | "confirm"`**：在 `storage.ts` 的 `checkGraph` 中对新建/编辑态拒绝 `kind === "continuation" && trigger === "off"`。

### 1.2 统一载荷元信息 `Packet.meta` & 多路接续自动合并
- **涉及文件**：
  - `packages/flowspace/src/sdk/index.ts`、`packages/flowspace/src/types.ts`
  - `packages/flowspace/src/core/nodes/input.ts`
  - `packages/flowspace/src/host/nodes/judge/index.ts`、`ai.ts`、`code.ts`
  - `packages/flowspace/src/host/nodes/operations.ts`、`interactions.ts`、`data.ts`、`merge.ts`
  - `packages/flowspace/src/host/variables.ts`
  - `packages/flowspace/src/core/humanGate.ts`
- **具体要求**：
  1. 在 `ContextSnapshot` 上新增可选结构化元信息字段：
     ```ts
     meta?: {
       reason?: string;
       confidence?: number;
       error?: string;
       exitCode?: number;
       route?: string;
       mergedCount?: number;
     };
     ```
  2. **判断节点透传原结构**：`condition`、`code`、`ai-judge`、`human-choice` 通过时保留上游 `content`（不再丢失 `list`/`record`），将 `verdict.reason` / `confidence` / `route` 写入 `meta`。
  3. **通知节点透传主输入**：`noticeExecutor`（`host/nodes/interactions.ts:56-58`）不再用通知文案覆盖主输入；主输入原样透传向下游，通知正文记入步骤 `output`/通知历史。
  4. **执行节点携带退出码**：`OperationService` 将 `exitCode` 写入 `meta.exitCode`；所有节点的 `error` 出口统一传 `content = 原输入`（终端/Git 非零退出保留 `stdout+stderr`）+ `meta.error = 错误原因` + `meta.exitCode`。
  5. **单值步骤多路接续自动按序合并**（替代静默取第 1 条的 `primaryInput`）：
     - 在 `core/nodes/input.ts` 提供 `mergePrimaryInputs(node, step, contextText)`：筛选所有来自 `continuation` 入口的 sources（靠端口隔离，不再与 `ref` 混用）：
       - 0 条返回空；1 条原样返回；
       - `>= 2` 条按顺序合并：若全为 `list` 则按序拼接 `items`；若含 `record` 则组装为 `list`；否则以 `\n\n` 拼接文本，并在 `meta.mergedCount = N` 记录合并路数，同时传播 `inheritTaint`。
     - `operations.ts`、`variables.ts`、`interactions.ts`、`humanGate.ts`（含 `human-score`！）全部改用 `mergePrimaryInputs`。
     - `InspectorEdgeSection` / 节点运行详情在 `meta.mergedCount > 1` 时显示“已合并 N 路输入”。

### 1.3 Agent 节点新增 `error` 接续出口
- **涉及文件**：
  - `packages/flowspace/src/core/connect.ts`
  - `packages/flowspace/src/core/scheduler.ts`、`core/schedulerTokens.ts`、`core/graphAdvance.ts`
  - `packages/flowspace/src/client/geometry.ts`、`client/canvas/CanvasNodeCard.tsx`、`client/canvas/canvasGraphOps.ts`
- **具体要求**：
  1. `connectionPort(agent, "continuation", "out", "error")` 返回 `{ id: "error", role: "continuation", direction: "out", dataType: "text", fixed: "error", labelKey: "flow_error" }`。
  2. `wirePortIds` / 几何端点计算为 Agent 的 `continuation/out` 增加 `"error"` 端口坐标（位于右侧 `continuation/out` 下方约 24px）。
  3. **低噪端口显隐**：`CanvasNodeCard.tsx` 在 Agent 右侧接续口下方渲染该 `error` 端口，CSS 默认低透明度/缩小为小圆点，**仅在卡片悬停、拖线连接或已连线时显露清晰红色错误口标识**。
  4. **调度触发语义**：
     - 当 Agent 步骤因执行报错（`error`）、超时/中止（`aborted`）、或 Step 2 中 `check` 超限人工选择走 `"error"` 分支结束时：
       - 若图上存在从该 Agent 的 `sourcePort === "error"` 出发的有效接续边，发出携带 `{ content: 原输入或已有输出摘要, meta: { error: step.error } }` 的令牌沿 `error` 支路推进，同时对其余普通出口发 `skip` 令牌（保证下游汇合不死锁），**且不把整次 `run.state` 置为 `"error"`**。
       - 若未接 `error` 边，完全维持现有报错语义（步骤与运行标为 `error`，允许局部重跑）。

### 1.4 接续线检查器、标签与循环上限精准收口
- **涉及文件**：
  - `packages/flowspace/src/client/surfaces/InspectorEdgeSection.tsx`
  - `packages/flowspace/src/client/nodes/edgeLabels.ts`
  - `packages/flowspace/src/client/nodes/ConfigForm.tsx`
  - `packages/flowspace/src/core/graph.ts`
- **具体要求**：
  1. `trigger` 按钮组仅保留 **`auto`（自动） / `confirm`（等待确认）** 两项。
  2. `mode`（`conclusion` / `session` / `fork`）仅在 `sourceNode?.kind === "agent" && targetNode && !isContainer(targetNode) && !structuredInput(targetNode, edge.targetPort)` 时渲染；且 `fork` 仅在 `targetNode.kind === "agent" && !targetNode.sessionId` 时可选/可见（已绑定目标仅显示 `conclusion` / `session`）。
  3. **容器写入显式化**：当 `targetNode` 为容器（`note`/`board`/`file`/`variable`）时，左侧端口显示明确“写入”图标，连线标签标出写入模式（如 `覆盖` / `按行建卡` / `追加`），检查器隐藏 `mode`、`emitMode`、`maxRounds`、`EdgeLogicForm`。
  4. **结构化产出显式化**：当 `source` 为 Agent 且目标要求 `list`/`record` 时，`edgeLabels.ts` 明确输出 `列表(flow_emit)` / `记录(flow_emit)`（开启流式加 `·流式`）。
  5. **循环上限仅对环边显示**：在 `core/graph.ts` 导出辅助函数 `cycleEdgesOf(edges)`，仅当该边属于强连通环（SCC）时在检查器显示 `maxRounds`，修改时同步更新该 SCC 内全部边的 `maxRounds`（避免“改了这条边但被同环另一条边最小值盖掉”的困惑）。
  6. **高级流控折叠**：将 `EdgeLogicForm`（`delayMs`、`fromRound`、`maxTimes`、`negate`）收入 `<details>` 折叠块“高级流控”，并在 `maxTimes` 下方标注提示：“单边硬上限：达到次数后静默截断（循环暂停等 +1 轮请使用循环轮数上限）”。

### Step 1 验收清单
- 更新 `builtin-protocol-compatibility.test.ts` 的显式白名单，断言 `"ref"` 参考口与 Agent `"error"` 出口。
- 新增 `packages/flowspace/test/wire-refactor-step1.test.ts` 覆盖：旧 `continuation(off)` 迁移、旧 Flow `targetPort: "in"` 迁移、多路接续自动合并、Judge 透传 `list`/`record` + `meta.reason`、Notice 透传输入、Agent `error` 支路执行与不标 Run 报错、SCC 环同步 `maxRounds`。
- 运行：`pnpm check` + `pnpm test:integration` 全绿 → 记录到 `docs/wire-refactor-progress.md`。

---

## Step 2：引用线（`reference`）、六槽同源、装备包总线与动静边界

> **目标**：彻底消除引用线的四方打架（拖线 / `@` / 模板 / 导演）、卡片托盘隐身、装备包虚构状态、`display` 假端口与 `run.graph` / `state.doc` 动静撕裂。

### 2.1 全局唯一 `defaultSlotForSource` 与四方对齐
- **涉及文件**：
  - `packages/flowspace/src/core/agentSlots.ts`
  - `packages/flowspace/src/core/templates.ts`
  - `packages/flowspace/src/core/documentPatch.ts`
  - `packages/flowspace/src/client/canvas/canvasGraphOps.ts`
  - `packages/flowspace/src/client/canvas/useCanvasMenus.ts`
- **具体要求**：
  1. 统一 `defaultSlotForSource(source, options)` 规则（所有入口共用，零例外）：
     - `port.purpose` 存在 → 用 `port.purpose`（`"tool"` 或 `"check"`）；
     - `isOperation(source.flowType)` 或 `tool` 能力/面 → **`"tool"`**；
     - `["note", "board", "git"].includes(source.kind)` 或 `flowspace/variable` / `flowspace/constant` → **`"context"`**（常驻背景 · System）；
     - `["file", "changes", "terminal", "display", "agent"].includes(source.kind)` 或其余文本源 → **`"inject"`**（随讯附件 · User 胶囊）。
  2. 明确区分中文/英文文案（`core/i18n.ts`）：
     - `context` = **“常驻背景”** / `"Live context"`
     - `inject` = **“随讯附件”** / `"Message attachment"`
  3. 同步更新内置模板（`core/templates.ts`）和导演 `add_edge`（`core/documentPatch.ts`）：新建指向 Agent 的 `reference` 边若未显式传 `slot`，统一调用 `defaultSlotForSource` 写入 `edge.slot`（仅老旧存档的缺省 `slot` 通过 `effectiveReferenceSlot` 保持历史兼容，但新建一律落盘显式 `slot`）。

### 2.2 Agent 卡片装配托盘与 `AgentSlotPanel` 100% 同源 + 直连规则
- **涉及文件**：
  - `packages/flowspace/src/client/canvas/CanvasNodeCard.tsx`
  - `packages/flowspace/src/client/canvas/cards/AgentNodeBody.tsx`
  - `packages/flowspace/src/client/canvas/AgentSlotPanel.tsx`
  - `packages/flowspace/src/client/canvas/agentSlotLayout.ts`
  - `packages/flowspace/src/client/canvas/useCanvasActions.ts`
- **具体要求**：
  1. 修改 `CanvasNodeCard.tsx:490-493` 与 `AgentNodeBody.tsx:148-253`：卡片底部装配区不再用 `isInjectReference` 过滤隐藏其他槽位，而是直接读取全部入站 `reference` 边（含挂载的装备包），按槽位着色展示紧凑胶囊（`人设`/`背景`/`附件(待发·已发)`/`技能`/`工具`/`检查`/`装备包`），点击胶囊可原地切槽、切换 `live/turn`、重发或跳转检查器；点击右侧图标可展开 `AgentSlotPanel` 排序与预览 Prompt。
  2. 修复 `agentSlotLayout.ts:30-34` 的 `slotAccepts`：传入 `taint: source.taint`，防止 `AgentSlotPanel` 把受污染节点高亮为可拖入 `identity`/`skill` 槽。
  3. 修改 `useCanvasActions.ts:775-796`：删除从 Agent 引用口拖向另一 Agent 卡片时自动生成中间 `display` 节点的分支，**一律直连 `Agent A → Agent B`**（落入 `defaultSlotForSource` 即 `inject`，或落到用户指定的 `AgentSlotPanel` 槽位）。

### 2.3 `display` 升级真实 `reference` 线 + Judge 开放 `ref` 口 + `detail` 边界
- **涉及文件**：
  - `packages/flowspace/src/core/migrate.ts`、`core/connect.ts`、`core/nodes/judge/common.ts`
  - `packages/flowspace/src/host/nodes/judge/ai.ts`、`host/documentService.ts`、`host/sessionIngestor.ts`
  - `packages/flowspace/src/client/canvas/useCanvasScene.ts`、`client/canvas/useCanvasActions.ts`、`client/canvas/CanvasNodeCard.tsx`
- **具体要求**：
  1. `connect.ts:25` 放开 `node.kind === "display" && role === "reference" && direction === "in"`（单源，若已有入边则替换或拒绝并提示换源），`display` 左侧端口成为真实可拖、可断开、可换源的引用口。
  2. `migrate.ts` 在加载旧文档时，把带 `display.sourceNodeId` 且尚无对应 `reference` 边的展示卡自动补建一条 `reference` 边（`source: display.sourceNodeId, target: display.id`）并清理冗余状态；新建/提取展示卡统一写入真实 `reference` 边；`sessionIngestor.ts` 同步跟随展示卡时沿 `reference` 边查找来源。
  3. **`detail` 保持浮随卡**：`useCanvasScene.ts:596-633` 的 `accessoryWires` 仅保留 `node.kind === "detail"`（不写入 `doc.edges`），并隐藏 `detail` 左侧的假引用端口圆点。
  4. **Judge 节点开放 `ref` 口**：`core/nodes/judge/common.ts` 的 `judgePortTemplates` 增加 `{ kind: "fixed", id: "ref", direction: "in", role: "reference", dataType: "text" }`；`host/nodes/judge/ai.ts` 在拼装评判提示词时读取所有来自 `ref` 口的参考来源作为评分标准/参考资料段（并传播污点）。

### 2.4 `loadout` 装备总线重构（权限继承、仅只读降权、直连优先）
- **涉及文件**：
  - `packages/flowspace/src/types.ts`、`host/storage.ts`
  - `packages/flowspace/src/core/agentSlots.ts`、`core/connect.ts`
  - `packages/flowspace/src/host/containers.ts`、`host/variables.ts`
  - `packages/flowspace/src/client/canvas/AgentSlotPanel.tsx`、`client/surfaces/InspectorEdgeSection.tsx`
- **具体要求**：
  1. `FlowEdge` 与 `storage.ts` edge schema 新增可选字段 `readOnlyOverride?: boolean`（仅用于 `isLoadoutNode(source) && (target.kind === "agent" || isLoadoutNode(target))` 的挂载边）。
  2. **去重优先级反转**（`core/agentSlots.ts:102-138`）：`expandAgentReferences` 改为先扫描**直连边**再递归展开**装备包**（保持稳定顺序：展示/拼装顺序仍可先装备包后直连，但按 `[source.id, slot]` 去重时**直连覆盖装备包**！）。
  3. **权限继承与降权**：
     - `connect.ts:150-155` 允许 `target` 为 `loadout` 的实时引用边配置 `permission` 与 `ask`；
     - 递归展开装备包时，若路径上任一挂载边设了 `readOnlyOverride: true`，展开后的虚拟边强制将 `permission` 降为 `"read"` 并设 `ask: false`（工具调用若涉及副作用亦自动禁用或标记降权跳过，文档写明仅降容器写权限，不改变只读/技能/检查）；
     - `ContainerStore.mounts`（`host/containers.ts`）与 `VariableStore.mounts`（`host/variables.ts`）改用 `expandAgentReferences`，使装备包内的可写看板/便签/文件/变量对挂载 Agent 完整生效。
  4. **`AgentSlotPanel` 与检查器修复**：
     - 挂载 `loadout` 的边不再归入 `inject` 槽、不渲染切槽下拉框；在 `AgentSlotPanel` 顶部专设“**已挂载装备包**”区（含“仅只读降权”开关与断开按钮）；
     - 下方 6 个槽位同时渲染来自 `expandAgentReferences` 的展开条目（标注浅色来源徽标 `来自: <装备包名>`），`ready` 状态匹配真实/虚拟 `edgeId`，`previewKey` 纳入装备包内部节点与边指纹，彻底消除恒定 pending。
     - `InspectorEdgeSection.tsx` 选中 `Loadout → Agent` 边时显示“仅只读降权”开关和展开条目只读预览。

### 2.5 运行期动静边界统一（实时解析引用装配）
- **涉及文件**：
  - `packages/flowspace/src/core/scheduler.ts`
  - `packages/flowspace/src/host/runtime.ts`
  - `packages/flowspace/src/host/referenceService.ts`
- **具体要求**：
  1. 接续拓扑与状态线拓扑仍严格读取启动时冻结的 `run.graph`。
  2. `Scheduler.enqueue` / `admitPrepared` 组装 `inject` 引用与静态材料时，统一改从实时 `this.store.document()` 读取当前指向目标节点的 `reference` 边（经 `expandAgentReferences`），不再读冻结的 `run.graph.edges`；当次实际注入的快照与版本完整写入 `step.sources` 与 `step.slotManifest`，保证执行可热挂载且历史回放 100% 确定。
  3. `DshRuntime.readReference` 统一对 `agent` 与 `flow` 目标都从实时 `document()` 读取最新容器/材料节点，消除原先 `agent` 读实时、`flow` 读冻结的不一致。

### 2.6 `check` 收尾检查超限进入 `awaiting`（`human-only`）
- **涉及文件**：
  - `packages/flowspace/src/types.ts`、`host/storage.ts`
  - `packages/flowspace/src/index.ts`、`core/scheduler.ts`、`core/humanGate.ts`
  - `packages/flowspace/src/host/agentSlots.ts`、`host/operatorService.ts`
  - `packages/flowspace/src/client/canvas/cards/AgentNodeBody.tsx`、`client/nodes/AgentCheckResults.tsx`
- **具体要求**：
  1. 当 `agent/turn-stopping` 中 `agentSlots.checkTurn` 返回 `limitReached: true`（达到 `maxCheckRounds` 仍未通过）时，不直接完成并推向下游，而是由 `Scheduler` 将当前步骤挂起为 `state: "awaiting"`，填充 `step.human`：
     - `question`：汇总最后一次未通过的检查项与反馈；
     - `options`：`["proceed", "retry-check", ...(hasAgentErrorEdge ? ["error"] : [])]`；
     - 标记为默认 **`human-only`**（`OperatorService` 校验拒绝代答 `checkLimitReached` 步骤）。
  2. 三个动作处理：
     - `"proceed"`：按 `completed` 放行并照常向下游发普通接续令牌；
     - `"retry-check"`：将该 Agent 本回合检查上限临时 `+1`，向会话发送一次 `steer` 要求修正并回到 `running`；
     - `"error"`：走 Step 1.3 的 Agent `error` 接续出口。
  3. 在 `AgentNodeBody.tsx`（卡片顶部待办区与 `execution` 页签）挂载 `<AgentCheckResults>` 与操作按钮，并纳入顶栏/侧栏/HUD/运行面板的 `awaiting` 提醒。

### Step 2 验收清单
- 更新 `builtin-protocol-compatibility.test.ts` 白名单（`display` 的 `reference/in` 与 Judge 的 `ref` 口）。
- 新增 `packages/flowspace/test/wire-refactor-step2.test.ts` 覆盖：全局统一 `defaultSlotForSource`、卡片与 `AgentSlotPanel` 同源、Agent→Agent 直连不插 `display`、`display.sourceNodeId` 迁移、AI Judge 挂载评分便签 `ref`、Loadout 权限继承/仅只读降权/直连覆盖、运行中热增删引用线下一步生效、`check` 超限进入 `human-only awaiting` 及三动作（放行/再打回/走 `error`）。
- 运行：`pnpm check` + `pnpm test:integration` 全绿 → 记录到 `docs/wire-refactor-progress.md`。

---

## Step 3：内置 `exec-*` 具名工具统一、四线视觉规范与 X-Ray 透视

> **目标**：废除断链的泛化 `flow_execute`，让内置执行节点与节点包工具完全同构；落地清晰的四线视觉体系与全量连线透视。

### 3.1 内置 `exec-terminal` / `exec-git` 统一迁入 `PackToolService` 具名工具协议
- **涉及文件**：
  - `packages/flowspace/src/host/packTools.ts`
  - `packages/flowspace/src/host/nodes/operations.ts`
  - `packages/flowspace/src/host/taintGuard.ts`
  - `packages/flowspace/src/index.ts`
  - `packages/flowspace/src/client/wireCompatibility.ts`
- **具体要求**：
  1. 在 `host/nodes/operations.ts` 新增纯函数 `operationToolSchema(node)`：根据 `node.config.parameters` 生成标准 JSON Schema（暴露非 `fixed` 参数作为具名字段，描述清晰注明操作标题、命令/Git 动作、工作目录与参数含义），并新增 `executeAsTool(node, args, exec)` 复用现有参数校验与执行逻辑。
  2. 扩展 `PackToolService`（`host/packTools.ts`）：同时接管自定义包 `tool` 面与内置 `isOperation(source.flowType)` 节点（沿用同一套 `expandAgentReferences` 展开、稳定命名 `fs_<slug>_<hash>`、签名失效复核与 `packToolNeedsApproval` 单次审批）。
  3. 废除 `OperationService.registerTools` 中的泛化 `flow_execute` 注册，并从 `TaintGuard.isHighRiskNativeTool`（`host/taintGuard.ts:63`）移除 `"flow_execute"`，彻底消除双重审批弹窗。
  4. 修复 `client/wireCompatibility.ts:6-8`：改为 `isOperation(source.flowType) && target.kind !== "agent" && !isLoadoutNode(target)`，允许在 UI 中把 `exec-terminal` / `exec-git` 拖入装备包。

### 3.2 四线视觉规范全面落地（消除撞色与永动动画）
- **涉及文件**：
  - `packages/flowspace/src/client/canvas/wireCanvasPalette.ts`
  - `packages/flowspace/src/client/canvas/useCanvasScene.ts`
  - `packages/flowspace/src/client/canvas/wireStageScene.ts`
  - `packages/flowspace/src/client/canvas/WireCanvasStage.tsx`
  - `packages/flowspace/src/client/canvas/layers/EdgeTagsLayer.tsx`
  - `packages/flowspace/src/client/styles/tokens.css`、`wires.css`
- **具体要求**：
  1. 修复 `useCanvasScene.ts:330-337` 的 `edgeVisualState`：
     - `isLoadoutNode(source)` → 返回 `"loadout"`；
     - `slot === "inject"` → 走 `capsuleStateOf(edge, sourceVersions)`（保留 `pending/sent/updated/always`）；
     - 其余 5 槽（`identity`、`context`、`skill`、`tool`、`check`）直接返回对应槽状态（`"slot-identity"` / `"slot-context"` / `"slot-skill"` / `"slot-tool"` / `"slot-check"`），**绝不掉进 `pending` 永动动画**！
     - `continuation` 的 `sourcePort === "error"` 返回专属误差色标识（空跑时暗红、激活时亮红）。
  2. 更新 `wireCanvasPalette.ts` 的 `wireInk` 映射：
     - `continuation`：主干粗实线 `1.8px`（`confirm` 为 `[8, 5]` 粗虚线，`error` 口为红实线）；
     - `reference`：统一细虚线 `1.3px` `[5, 4]`（`loadout` 装备总线 `1.8px` 双段虚线），按槽着色：`identity`/`skill` 靛紫（告别红色！）、`context` 青蓝、`tool` 琥珀金、`check` 翠绿、`inject` 沿用胶囊状态色；
     - `event`：细点线 `1.2px` `[2, 4]`；
     - `messageLink`：青色双向线；原生团队双股消息线改为团队紫色（`team`），与青色 `messageLink` 彻底拉开。
  3. 在 `EdgeTagsLayer.tsx` 上为容器带写权限（`advance`/`edit`）的引用线与 `tool` / `check` / `loadout` 边呈现简明小图标/短标，并在帮助弹窗连线图例（`CanvasDialogsHost.tsx:945-985`）同步补齐全部线种说明。

### 3.3 `edgeInspector.ts`（X-Ray 透视）全面升级
- **涉及文件**：
  - `packages/flowspace/src/host/edgeInspector.ts`
  - `packages/flowspace/src/client/PayloadPeekPopover.tsx`
- **具体要求**：
  1. `inspectEdgePayload` 按边类型与插槽分支处理，彻底告别空字符串：
     - `isLoadoutNode(source)`：展开列出全部装配条目（槽位、来源名、是否受 `readOnlyOverride` 降权）；
     - `slot === "tool"`：展示生成的具名工具名、参数 Schema 与审批策略；
     - `slot === "check"`：展示检查节点类型、分支/规则与通过条件；
     - `isVariableNode(source)`：通过 `variables.reference(source)` 读取真实变量值与作用域；
     - 节点包 `read` 源与 `rule`-mode 数据节点：调用 `readStaticSlot`（务必传入 `target`！）以正确触发 `file → list` 与静态数据预览；
     - 容器带写权限时在摘要里明示赋予的工具与权限档位；
     - 仅 `inject` 槽按 `sentVersion`/`always` 算 `freshness`，其余槽位返回 `"live"`（或 `"turn"`）。

### Step 3 验收清单
- 新增 `packages/flowspace/test/wire-refactor-step3.test.ts` 覆盖：内置 `exec-terminal`/`exec-git` 经 `PackToolService` 注册具名工具 + Loadout 展开 + 单次审批、`wireInk`/`edgeVisualState` 无永动 pending、无红色 `identity`、`inspectEdgePayload` 对 6 槽/变量/装备包/工具/检查/规则数据均返回有效内容。
- 运行：`pnpm check` + `pnpm test:integration`（含 `native-smoke`）全绿 → 记录到 `docs/wire-refactor-progress.md`。

---

## Step 4：状态线（`event`）收口、触发器合一与独立消息管道补齐

> **目标**：把状态线收紧到“同 Run 旁路观测”、消除双触发器引擎冲突，并补齐独立 `messageLinks` 管道的路由/分组/导演设施。

### 4.1 状态线（`event`）收口与交互补齐
- **涉及文件**：
  - `packages/flowspace/src/core/scheduler.ts`、`core/eventRouter.ts`、`core/migrate.ts`、`core/nodes/policy.ts`
  - `packages/flowspace/src/host/containers.ts`
  - `packages/flowspace/src/client/nodes/InteractionViews.tsx`、`client/QuickCreateMenu.tsx`
- **具体要求**：
  1. **硬边界（绝不开新 Run）**：`scheduler.variableChanged`（`core/scheduler.ts:621` 附近）仅当存在有效 `runId` 时才通过 `EventRouter` 路由 `container` 状态事件；当 `!runId`（运行外手动改变量或直聊改变量）时，不再由状态线开新 Run，转交统一触发器引擎（见 4.2）。
  2. **去掉冗余 `mode` 三选一**：
     - `EventPolicy.mode` 变为可选（仅兼容旧字段），运行期直接根据 `kinds` 判断是否含高频流式事件（`["output", "tool", "usage"]`）；`migrate.ts` 自动按旧 `mode` 清理不匹配的遗留 `kinds`。
     - `EventSettings`（`client/nodes/InteractionViews.tsx:159-191`）取消 `end / change / continuous` 切换按钮，改为两分组勾选：**生命周期事件**（`running`、`waiting`、`done`、`error`、`budget`、`container`）与**高频流式事件**（`output`、`tool`、`usage`，勾选任一项即受“非调用模型 + 需冷却”校验约束）。
  3. **容器状态口补齐**：`core/nodes/policy.ts:17` 为 `note`、`board`、`file` 补充 `emitsStatusEvents: true`；`ContainerStore.deliver`/`record` 在存在 `runId` 时调用调度器触发 `container` 状态事件。
  4. **尊重 Flow 节点 `bypassed`**：`core/eventRouter.ts:122, 216` 将 `target.kind === "agent" && target.participation === "bypassed"` 改为 `target.participation === "bypassed"`。
  5. **补齐空白处拖线菜单**：`client/QuickCreateMenu.tsx:126-406` 新增 `portKind === "event"` 分支，返回推荐旁路目标（`flowspace/notice`、`note`、`board`、`flowspace/assign`、`flowspace/condition`、`agent` 自动带默认 `cooldownMs: 1000`），彻底消灭空菜单。

### 4.2 合并 `TriggerService` 进 `TriggerRuntime`（单一触发器引擎）
- **涉及文件**：
  - `packages/flowspace/src/host/triggerRuntime.ts`
  - `packages/flowspace/src/host/nodes/interactions.ts`
  - `packages/flowspace/src/host/operatorService.ts`
  - `packages/flowspace/src/index.ts`
  - `packages/flowspace/src/client/canvas/CanvasTopBar.tsx`
- **具体要求**：
  1. 在 `TriggerRuntime` 内统一承接内置 `flowspace/trigger` 的全部模式（`launchpad`、`interval`、`cron`、`rrule`、`file`、`git`、`terminal`、`container` + 明确支持运行外 `variable` 变更）以及自定义包的 `poll`/`webhook`/`manual`/`sample` 面，复用单一 `flowspace_triggers` 持久收件箱、预分配 `runId`、背压与 7 天清理。
  2. 彻底修复原有 `TriggerRuntime` 缺陷：
     - 实现 `busy: "skip"`（忙时直接丢弃并计 `missed/skipped`，不再错落排队）；
     - 统一 `dailyLimit` 日界计算（尊重内置触发器配置的 `timeZone`，默认本地时区）；
     - `snapshot().triggers` 仅由单一 `TriggerRuntime.list()` 输出，彻底消除混合触发器节点同 `id` 重复记录；
     - `OperatorService` 接入统一 `TriggerRuntime`（支持查看与处理收件箱）。
  3. 启动时将旧 `flowspaceDomain.table("triggers")` 中的历史状态平滑迁入 `TriggerRuntime`（幂等），移除冗余的 `TriggerService` 1 秒轮询定时器。
  4. 修复 `CanvasTopBar.tsx:118`：用 `isTriggerNode(node)` 替代 `node.flowType === "flowspace/trigger"`，使画布只有自定义包外部触发器时顶栏仍显示自动触发总闸。

### 4.3 独立消息管道（`messageLinks`）基础设施补齐
- **涉及文件**：
  - `packages/flowspace/src/client/canvas/messageLinkScene.ts`
  - `packages/flowspace/src/client/canvas/MessageLinksLayer.tsx`
  - `packages/flowspace/src/client/canvas/CanvasDialogsHost.tsx`
  - `packages/flowspace/src/host/directorService.ts`
  - `packages/flowspace/src/host/messages/tools.ts`、`host/teamRuntime.ts`
- **具体要求**：
  1. `messageLinkScene.ts` 在 `prefs.wireRouting === "avoid"` 且无手动 `waypoints` 时接入现有正交避障路由管线（复用 `routingBoxes` / `WireWorker`），不再硬编码底部下垂贝塞尔穿卡。
  2. 修复 `MessageLinksLayer.tsx:18-28`：折叠分组内有多个节点挂外部消息线时，按 `(groupId, nodeId)` 或列表聚合而非 `groups.set(id, ...)` 互相覆盖，并汇总真实 `held` 暂扣数量。
  3. `directorService.ts` 的 `compactCatalog` 补齐 `messagePort` / `messageLinks` 说明，`audit.targetIds` 纳入消息线变更 ID；模板预览 `MiniGraph`（`CanvasDialogsHost.tsx:578-582`）渲染 `messageLinks`。
  4. 在 `host/messages/tools.ts`（`message_send` 工具描述）与团队系统提示词（`host/teamRuntime.ts`）中明确区隔：`send_message` 仅用于团队内部成员协作，`message_send` 仅用于画布上显式连接的跨 Agent 持久消息管道。

### Step 4 验收清单
- 更新 `builtin-protocol-compatibility.test.ts` 白名单（容器 `emitsStatusEvents`）。
- 新增 `packages/flowspace/test/wire-refactor-step4.test.ts` 覆盖：状态线不因运行外变量变化开新 Run、无 `mode` 字段新事件配置与旧配置迁移、容器 `container` 状态事件、Flow `bypassed` 跳过、`QuickCreateMenu` 状态口拖空白非空、统一 `TriggerRuntime` 的 `busy: "skip"` 与混合节点零重复 ID、折叠分组多消息线汇总。
- 运行：`pnpm check` + `pnpm test:integration` 全绿 → 更新 `docs/wire-refactor-progress.md` 并汇总最终交付报告。

---

## Step 5（可选后续阶段，未获用户明确指令前不执行）

若 Step 0–4 全部收官且用户要求继续清理架构债，按以下顺序推进：
1. Host 派生统一 `PendingItem[]`，合并 `RunOverviewDock` 与 `ActivitySurface`；
2. 统一工具栏 `+`、`Ctrl+K`、`QuickCreateMenu` 三份节点创建目录；
3. 合并 `useMessageLinks` 到 `useCanvasGestures` 统一拖拽/悬停状态机；
4. 修复 `DocumentService.persist` 全量重写 `director_batches`/`control_audit`/`watches`、`PackService.invokeFace` 重复扫盘与双 `reload`、`DirectorService.applyRevertToDocument` 误删边与 `DocumentService.draft()` 绕过乐观锁。
