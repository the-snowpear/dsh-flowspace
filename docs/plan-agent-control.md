# FlowSpace Agent 控制与编排实施计划（v3.1 · 产品重构与三审补全）

> 状态：三审补全稿。阶段 0–2 规格已补全，可按序开工；阶段 3–5 在各自开工前再做一次代码复核。本稿只做过静态核对，未经实现验证
> 适用项目：`dsh-flowspace`（目标运行时：`@deepseek-ai/dsh@0.2.2-rc.3`）
> 配套索引：[AI 项目索引](ai-index.md) · [产品决策](product-decisions.md) · [DSH 能力映射](capabilities.md) · [画布扩展计划](plan-canvas-extensions.md)

---

## 0. 产品重构与定稿决策台账（C01–C26）

### 0.1 核心定位与角色分工
让 FlowSpace 中的 Agent 能够在明确授权下原生操作画布与工作流，而不是仅在聊天中输出操作建议：
- **导演 Agent（Canvas Director，`canvasRole: "director"`，紫徽章 `--violet`）**：核心惊喜体验——“说一句话，画布上长出工作流”。负责**画布体检、讲解导览、从零搭建/增补工作流、自动排版、编辑改图与聚焦展示**，同时继承执行 Agent 的全部操作能力。
- **执行 Agent（Canvas Operator，`canvasRole: "operator"`，青徽章 `--teal`）**：嵌入普通工作流的画布操作节点。按上游与自身指令**查询、安全启动、暂停/重跑控制、事件监听唤醒、处理授权人工待办与看板卡片**，完成后将结论传给下游。
- **普通 Agent**：专注完成自身节点任务，不暴露画布控制工具。
- **彼此独立、可多实例、与原生 Team 正交共存**：无上下级强制关系，可自由组合与普通节点或团队节点共存。

### 0.2 三档权限心智模型（渐进披露）
把原有的“角色 × 范围 × 两类策略 × 8 个动作 × 6 项限额”折叠为卡片与主检查器上的**三档快捷模式（`trustTier`）**，高级细粒度配置收进可折叠的**「高级权限设置」**：

| 档位 | 中文标签 | 导演 Agent（Director）能力 | 执行 Agent（Operator）能力 |
| :--- | :--- | :--- | :--- |
| **`observe`** | **只看** | 只读画布体检、结构校验、讲解导览与聚焦展示 | 只读查询画布/运行/待办/看板（零写入、零启动） |
| **`collaborate`** | **协作（默认）** | 只看 + **增补搭建新工作流与编辑自建草稿** + 聚焦展示；修改已有节点/危险变更弹原生确认 | 只看 + 安全启动/控制/事件监听 + A1 人工节点代答；A2 流程放行弹原生确认（对齐 D44） |
| **`autonomous`** | **放手** | 协作 + 授权范围内可直接编辑普通已有节点（关闭 `planMode`、删除多节点/绑定会话、修改运行中节点、开启触发器、授予容器写权限、绕过关卡仍需确认） | 协作 + A2 流程放行自动通过（仍受目标节点 `human-only` 与 B 类安全审批硬约束） |

> 权限解析遵循统一函数 `resolveEffectivePolicy(node, canvasSettings)`：先按 `(canvasRole, trustTier)` 生成默认动作集与策略，再叠加「高级权限设置」中用户显式填写的 `scope`、`humanHandling`、`releaseHandling`、`allowedActions`、`limits`。档位描述的是最终形态，能力随阶段开放：阶段 2 中修改已有节点一律拒绝，阶段 5 起才按档位确认或放行。

### 0.3 前置工作区条件与暂不纳入范围
- **工作区重叠提醒**：当前工作区存在约 36 个未提交的画布性能重构改动（涉及 `CanvasApp.tsx`、`CanvasNodeCard.tsx`、`useCanvasViewport.ts`、`flow-ext.css`、`tokens.css` 等）。**建议先合入画布性能改动**；阶段 0（离线基准脚本）与独立的 `core/`、`host/` 模块可零冲突并行推进。
- **本轮暂不纳入**：常驻无人值班、无需用户请求的自主创作、Agent 竞标拍卖、虚拟办公室；「上帝之手」与「平行宇宙实验室」保留后续；不重复封装通用 Git commit / PR 的 `canvas_*` 工具。

### 0.4 定稿产品与技术决策台账（C01–C26）

| 编号 | 议题 | 定稿方案 | 关键依据与代码核对 |
| :--- | :--- | :--- | :--- |
| **C01** | 节点建模 | 复用 `kind: "agent"`，新增 `canvasRole?: "director" \| "operator"`、`trustTier?: "observe" \| "collaborate" \| "autonomous"` 与可选高级覆盖 `canvasPolicy?: CanvasControlPolicy` | 避免改造 ~70 处 `kind` 穷举，100% 复用原生持久化 DSH Session 与嵌入卡 |
| **C02** | 与原生 Team 关系 | 架构与 `teamRef` / `teamConfig` 正交共存；团队 `settling` 优先于 watch 挂起（§5.3） | 复用 `agent/pre-step` 简报与工具注册机制 |
| **C03** | 默认参与与卡内对话行为（修正 `nativeTrigger`） | **Operator**：`participation: "global"`、`nativeTrigger: "inherit"`。<br>**Director**：`participation: "manual"`、`nativeTrigger: "disabled"`。<br>**关键源码修正**：[scheduler.ts:504](../packages/flowspace/src/core/scheduler.ts#L504) 中 `canvas \|\| (...)` 会让已挂载卡片的对话绕过 `nativeTrigger: "disabled"` 并创建 Run。因此 `Scheduler.native` 增加专项规则：**当 `node.canvasRole === "director" && node.nativeTrigger === "disabled"` 时，卡内直接对话不创建工作流 Run、也不自动推进下游**（不改动普通 Agent 既有卡内聊天行为）；若导演后续主动调用 `canvas_watch_run`，按需挂接 `watchOnly` 轻量 Run | 诚实对齐 `scheduler.ts:504` 与 `CanvasApp.tsx:304` 的 `presence` 机制，避免导演每次聊两句就刷出一堆垃圾 Run 或意外推进连线 |
| **C04** | 默认范围、硬边界截断与自重入 | 新建默认 `scope: { kind: "canvas" }`，高级设置可收窄为 `groups` / `nodes`。Agent 启动的 Run 携带 `hardBoundaryScope`（截断至调用方可见范围）；**跨越 `hardBoundaryScope` 时不产生悬空 `boundary` 等待令牌**（改为截断跳过并写运行备注，使 Run 正常 `completed`）。**自我重入校验基于 `reachable(roots)` 与 `hardBoundaryScope` 的完整可达交集**（绝不依赖 `single` 模式下为空的 `plan.later`） | 解决 `single` 绕过自重入检查以及越界令牌令 Run 永久停在 `waiting` 无法收尾的缺陷 |
| **C05** | 真实模型先验基准（阶段 0） | 正式造工具前先花 1–2 天跑 ~20 条真实需求的离线基准（优先输出 `WorkflowTemplate` JSON 走现有 `workflowTemplateSchema` + `instantiateTemplate` + `checkDocument`），量化合法率、可用率、Token 成本与高频错误类型，再反哺阶段 1–2 的 `node_catalog` 裁剪与工具提示词 | 先验证模型到底能不能造出好工作流，避免重金建完工具链才发现模型造图质量不达标 |
| **C06** | 消除重复审批 & WASM `code` 免审 | 1) **`exec-terminal` / `exec-git`**：创建本身零副作用，**取消创建审批与启动前中间审批**；导演新建/修改时自动剥离 `approved: []` 并打标 `agentAuthored: true`；在 [OperationService.requiresApproval](../packages/flowspace/src/host/nodes/operations.ts#L139) 首行（早于 `fullAccess`）按**已确认配置哈希**强制确认（判定见 §3.4），同一配置仅在首次实际执行前弹**唯一一次**带完整命令与 `cwd` 的 B 类确认。<br>2) **`flowspace/code` 与数据代码节点**：已源码核实（[code.ts](../packages/flowspace/src/host/nodes/judge/code.ts) + [code-worker.mjs](../packages/flowspace/src/host/nodes/judge/code-worker.mjs)）运行在独立 `worker_threads` + QuickJS WASM（32 MiB 堆 / 256 KiB 栈 / 100–5000 ms 硬超时 / 纯 JSON / 零宿主回调与 I/O），**确认隔离边界安全，免审批** | 彻底消除 3 次重复弹窗的体验摩擦，同时保持外部命令执行零旁路 |
| **C07** | 硬禁止 vs 审批确认边界（不误伤用户意图） | **硬禁止（不可审批绕过）**：仅限真正不可变安全底线——① 导演修改**自身** `canvasRole`/`trustTier`/`canvasPolicy` 或删除自身（防自提权）；② B 类安全审批（`step.human.operation`、`planGate`、`budgetPause`、DSH 原生工具审批）；③ 越界访问 `scope` 之外；④ 用 `update_node.columns` 粗暴覆写已有看板卡片。<br>**改走原生审批（带醒目风险提示，满足用户明确指令）**：关闭已有节点 `planMode` / `canvasToolsOnly`、弱化 `agentPolicy` / `agentReleasePolicy`、新建/升级其他控制角色节点（且权限不高于自身）、为已有容器添加 `permission: "edit" \| "advance"` 引用边、连线接入关卡下游节点、修改/删除运行中节点、开启触发器、删除绑定会话/非空分组/≥3 个节点 | 兼顾安全性与产品可用性：用户明说“关掉这个 Plan 模式”时弹一次确认即可完成，不再硬拒 |
| **C08** | 基于文档 Diff 的统一风险判定 | 不再按单条 op 类型粗略判断风险，而是在内存中将整批 `ops`（含展开后的 `instantiate_template`）完整应用得到 `afterDoc`，通过 `classifyDocumentDiff(beforeDoc, afterDoc, actorNode)` 扫描最终结构差异判定风险与审批项；模板实例化自动剥离 `canvasRole`/`canvasPolicy`、禁用触发器、对 `exec-*` 打标 `agentAuthored` | 全面封堵“新建节点连到关卡下游绕过关卡”、“模板夹带触发器/高危节点”、“新建 `edit` 引用线静默赋权”三类旁路 |
| **C09** | 增量合并与 `Ctrl+Z` 随导演增补同步交付（阶段 2） | 引入 `doc.directorRevision` 与 `director_batches`（记录元素级 `before`/`after` 与 `elementStatuses`）；`saveDocument` 在客户端 `directorRevision < host.directorRevision` 时执行元素级 3-way 合并；前端 `useCanvasDocument` 参照 `receiveGeneration` 实现 `receiveDirectorBatches` 压入 `history`；`performUndo` 保留最新 `directorRevision`；`flush()` 仅在飞行期间无新本地编辑（`revision.current === currentRevision`）时清除 `dirty` | 彻底解决用户拖拽/平移画布看导演干活或按 `Ctrl+Z` 时把导演刚建节点抹掉的严重缺陷 |
| **C10** | 元素级修订号（替代过敏的整图修订号） | Host 维护单调递增 `docRevision` 及**元素级结构版本映射 `elementRevs`**（仅对实际改动了结构性字段的节点/边递增，完全忽略 `viewport`、`prefs`、`tab`、`window`、`nudge`、`collapsed`、未触碰元素的 `draft` 与坐标拖拽）。导演写操作仅校验**触碰元素**的 `elementRev <= expectedRevision`；纯增补新节点不因用户拖卡/输草稿/自动切 tab 冲突 | 彻底消除日常画布交互引发的假阳性修订号冲突 |
| **C11** | 看板列编辑与卡片写路径统一 | 看板卡片读写走 `canvas_board_action`（复用 `ContainerStore`，与显式引用边权限取严）；为已有看板新增/重命名列通过 `DocumentPatchOp` 专属结构操作 `add_board_column` / `rename_board_column` 完成，绝不覆盖现有卡片与 `ContainerChange` 历史（阶段 2 仅限自建看板，用户已有看板在阶段 5 开放） | 补齐“给已有看板加列”能力，同时守住容器版本锁与撤回链 |
| **C12** | 运行中节点修改与真实隔离披露 | 如实承认 [scheduler.ts:1295-1300](../packages/flowspace/src/core/scheduler.ts#L1295-L1300) 会读取实时文档的 `continuationPrompt` 与 `planMode`。导演修改/删除任意活跃 Run 关联节点默认需原生审批，并在审批卡如实披露对未执行下游 `continuationPrompt` 的影响 | 与调度器真实行为 100% 一致 |
| **C13** | 人工交互与流程放行三层分类（对齐 D44） | **A1（工作流人工输入节点）**默认 `allow`；**A2（`confirm` 边、`manual` 节点、`boundary`、`loopCapReached`）**默认 `confirm`（对齐 D44，`autonomous` 档为 `allow`）；**B 类（`step.human.operation`、`planGate`、`budgetPause`、DSH 原生审批）**硬性 `human-only`。三层策略（画布默认 × 调用方 × 目标节点/边）取更严者，目标 `human-only` 绝对优先 | 既满足人工节点可托管，又严格遵循 D44 与安全审批不可绕过 |
| **C14** | 无 `RunStep` 时的限额与幂等归属 | 工具调用统一解析 `InvocationContext`：在工作流步骤内归属 `step.id`；在直聊（无活跃 step，如导演卡内对话）时归属当前会话回合 `turn:${sessionId}:${currentTurn}`，共享同一套单回合启动数、树总量、监听注册数与复合幂等键约束 | 彻底堵住直聊无 step 时限额、深度、幂等键全部悬空的漏洞 |
| **C15** | 完整唤醒归属链、插话与 `claim` 安全合并 | 1) 分配新 `wakeupRequestId = "watch:${watchId}:a${attempt}"` 时**同步清空 `delete step.turn`**，确保崩溃重启时 `reconcile` 绝不会回退读取第 1 回合的旧 `turn/end`；<br>2) `RunStep` 增加 `sideRequestIds` / `sideTurns`：等待期或唤醒回合中，用户向同一 Session 发消息（含插话/steer）挂到该 step（首回合与普通 Agent 不适用） 而不新建竞争 `chat` Run；<br>3) 修复 [scheduler.ts:542-558](../packages/flowspace/src/core/scheduler.ts#L542-L558) `claim` 合并：同 turn 碰撞时**绝不删除工作流步骤** | 彻底修复唤醒误用首回合结果、插话无法认领、`steer` 误删 Operator 步骤三个隐蔽状态机 bug |
| **C16** | 终态电平（含 `interrupted`）+ 非终态游标边沿触发 | 监听终态默认全含 `completed / error / cancelled / interrupted`（电平触发）；非终态 `human_waiting / security_waiting / paused` 严格按 `(stateSeq, seenPendingKeys)` 游标边沿触发，绝不因既有状态 `alreadyMatched`（彻底杜绝活锁） | 零轮询、无活锁、不遗漏重启中断目标 |
| **C17** | 重启恢复按步挂起（对齐 D42，不暂停整个 Run） | Host 启动顺序固定：`scheduler.recover()` → 会话/团队水合 → 全部 `ctx.on(...)` 监听注册 → `watchService.recover()`。离线期间已结束/超时的 watch **不暂停整个 Run、也不写 `pausedBy: "user"`**（避免冻结并行分支与误记来源），而是保持 `run.state = "waiting"`，仅在对应步骤设置 `step.watching.resumeRequired = true`，由该步骤卡片上的**「继续唤醒」**按钮（`@Remote resumeWatchedStep`）单步恢复投递（提供可选画布设置 `autoWakeWatchesOnRestart: false`） | 严格遵守 D42，零副作用波及并行分支，语义纯净 |
| **C18** | 死锁环检测方向与树级护栏 | 死锁检测图边向 **`(parentRunId → childRunId) ∪ (watcherRunId → targetRunId)`**，禁止 `target` 可达 `watcher`；限额覆盖单步/单回合（`maxStartsPerStep=10`、`maxWakeupsPerStep=10`、`maxWatchRegistrationsPerStep=20`）、深度（`maxSpawnDepth=3`）与整棵树（`maxTreeRuns=30` + 树级预算归集），`rerun_failed` 同步计入 | 修复 `child→parent` 误杀主场景 B，防止指数派生 |
| **C19** | 静态简报、导入清洗与可移植重映射 | `<canvas-control-brief>` 只含低频角色/档位/策略/铁律（按哈希去重），动态状态由工具返回；`importWorkflow` 默认 `enableAgentControl: false` 剥离导入节点的 `canvasRole`/`trustTier`/`canvasPolicy`；模板/复制/扇出同步重映射 `scope.ids` 与 `allowedNodeIds` | 消除提示词抖动、导入提权投毒与复制后 ID 悬空 |
| **C20** | 导演首次对话与入口 | 新建导演卡后**立即调用 `bind` 绑定会话并切到对话页**，不经过草稿任务编辑器（否则首条消息走 `start(single)`，仍会建 Run 并推进下游，C03 管不到）。入口：新建菜单、命令面板「问导演」、选区右键「交给导演」。空对话显示 4 条示例指令 | 复用 `bindAgentSession`；画布上已有导演时入口定位到最近使用的一张，没有才新建 |
| **C21** | 选区上下文（导演知道“这里”是哪里） | 「交给导演」把选中项变成导演卡上的**上下文胶囊**，随下一条消息发送后清空；没有胶囊时只附带可见视口范围作为落点提示。详见 §3.5 | 点击导演卡会改变当前选择，所以不能在发送时读取 selection，必须单独保存胶囊 |
| **C22** | 落点就近 | `layout.mode = "auto_new"` 依次尝试：显式 `anchorNodeIds` → 上下文胶囊旁 → 视口内空闲处 → 画布最右侧。任何一步都不得移动已有节点 | D40 的右侧追加只约束工具栏与模板落位，不与此冲突 |
| **C23** | 创作闭环 | 展示浮条固定提供**试跑 / 继续修改 / 撤回本轮 / 存为模板**。同一会话回合内的多个批次共用 `turnKey`，撤回与 `Ctrl+Z` 以**一轮**为单位 | 用户感知的是“刚才那次修改”，不是工具调用次数 |
| **C24** | 导演启动须用户点头 | `collaborate` 档的导演调用 `canvas_start` 必须 `requestToolApproval`；`autonomous` 档免审。执行 Agent 不受此条影响 | 阶段 3 起导演继承启动能力，“绝不擅自试跑”不能只靠提示词保证 |
| **C25** | 代答可见、可拦截、让位于人（阶段 5） | A1 `allow` 档不立即提交：先在人工卡上展示 Agent 的答案、理由与**倒计时（默认 10 秒，可设 0 立即提交）**，用户可改可拦。用户聚焦表单或已有未提交输入时，Agent 代答自动挂起 | 保留“默认可托管”，同时避免抢答覆盖用户正在填写的内容 |
| **C26** | 展示不驱动执行 | Host **永不写** `doc.viewport`。客户端跟随镜头走与用户平移相同的本地视口路径（会随文档保存，但不进撤销历史），用户一旦手动操作视口立即停止跟随 | 客户端相机状态就存在 `docRef.current.viewport`，“完全不改 viewport”无法实现，只能约束为 Host 不写 |

---

## 1. 全局工程约束

1. **目标基线**：严格基于本地锁定的 `@deepseek-ai/dsh@0.2.2-rc.3`，不引用未发布 API。
2. **先备份再编辑**：改动任何已有文件前用 `node scripts/backup.mjs <文件路径...>` 备份；保留其他贡献者未提交改动。
3. **四条架构红线**：真实持久化 Session；调度与授权驻留 Host（渲染层不驱动执行）；文档与运行态分离（Undo 绝不重放模型）；校验集中在 Host 边界。
4. **锁纪律（强制）**：`Scheduler.transact` 为不可重入串行队列。任何调用 `await requestToolApproval(...)` 的工具必须三段式执行：① 事务外短读预检 → ② 事务外 `await requestToolApproval(...)` → ③ 事务内 `exec.signal.throwIfAborted()` + 二次复验权限/元素版本/活跃态后原子提交。
5. **字段同步清单**：给 `FlowNode` / `FlowEdge` 新增持久化字段时同步更新：[types.ts](../packages/flowspace/src/types.ts)、[storage.ts](../packages/flowspace/src/host/storage.ts)（`documentSchema` + `checkDocument`）、[nodeFields.ts](../packages/flowspace/src/core/nodeFields.ts)、[core/templates.ts](../packages/flowspace/src/core/templates.ts) & [client/subgraphs.ts](../packages/flowspace/src/client/subgraphs.ts)（ID 重映射）。
6. **样式契约**：遵守 [style-contract.test.ts](../packages/flowspace/test/style-contract.test.ts)——不向 `flow-ext.css` 添加未批准变量；新增 `styles/agent-control.css` 遵守零 `:has()`、零 `backdrop-filter`/`filter`、仅用既有 token 与 `--dur-*`、适配亮/暗主题与 `data-perf-tier="L1"`、`reducedMotion`。文案统一入 [i18n.ts](../packages/flowspace/src/client/i18n.ts)（双语前缀 `ctrl_`）。
7. **验证门禁**：每阶段跑 `pnpm check`；涉及运行时/调度/持久化改动必跑 `pnpm test:integration`。Windows Shell 经 PowerShell 调用 Git Bash（`D:\Program Files\Git\bin\bash.exe`）。

---

## 2. 总体数据模型与存储架构

### 2.1 共享类型扩展（`packages/flowspace/src/types.ts`）

```ts
export type CanvasAgentRole = "director" | "operator";
export type CanvasTrustTier = "observe" | "collaborate" | "autonomous";
export type AgentHumanPolicy = "allow" | "confirm" | "human-only";

export type CanvasControlAction =
  | "inspect"
  | "read_doc"
  | "validate"
  | "present"
  | "edit_add"
  | "edit_full"
  | "start"
  | "control"
  | "watch"
  | "answer"
  | "release"
  | "board";

export interface CanvasControlScope {
  kind: "canvas" | "groups" | "nodes";
  ids?: string[];
  canvasId?: string; // 预留多画布，当前恒为 "main"
}

export interface CanvasControlLimits {
  maxSpawnDepth?: number;                // 默认 3
  maxStartsPerStep?: number;             // 默认 10
  maxTreeRuns?: number;                  // 默认 30
  maxWakeupsPerStep?: number;            // 默认 10
  maxWatchRegistrationsPerStep?: number; // 默认 20
  maxWatchDurationSec?: number;          // 默认 3600
}

export interface CanvasControlPolicy {
  scope?: CanvasControlScope;            // 省略默认 { kind: "canvas" }
  humanHandling?: AgentHumanPolicy;      // 覆盖 A1 策略
  releaseHandling?: AgentHumanPolicy;    // 覆盖 A2 策略
  allowedActions?: CanvasControlAction[];// 高级覆盖；省略由 (canvasRole, trustTier) 推导
  limits?: CanvasControlLimits;
}

export interface CanvasAgentControlSettings {
  defaultHumanPolicy?: AgentHumanPolicy;      // A1 默认 "allow"
  defaultReleasePolicy?: AgentHumanPolicy;    // A2 默认 "confirm"（对齐 D44）
  autoWakeWatchesOnRestart?: boolean;         // 默认 false（对齐 D42）
  limits?: CanvasControlLimits;
}

export interface HumanNodeAgentPolicy {
  mode: AgentHumanPolicy;
  allowedNodeIds?: string[];
}

export interface RunSpawnOrigin {
  rootRunId: string;
  parentRunId?: string;
  parentStepId?: string;
  actorNodeId: string;
  actorSessionId?: string;
  depth: number;
  idempotencyScopeKey?: string;
}

export type DirectorElementStatus = "applied" | "reverted" | "superseded";
```

#### 现有结构增量字段
1. **`FlowNode`**：
   - `canvasRole?: CanvasAgentRole`（仅 `kind === "agent"` 允许）
   - `trustTier?: CanvasTrustTier`（仅含 `canvasRole` 时有效，省略默认 `"collaborate"`）
   - `canvasPolicy?: CanvasControlPolicy`（高级细粒度覆盖）
   - `agentAuthored?: boolean`（导演创建/修改过的 `exec-terminal` / `exec-git` 打标，**Host 所有**：`saveDocument` 始终以 Host 值为准；仅当客户端提交的 `config` 与 Host 现值不同，即用户亲自改过配置，才清除。复制与模板实例化**保留**此标）
   - `agentAuthoredApproved?: string`（用户已确认执行的配置哈希，Host 所有；复制、模板、导入时剥离）
   - `authoredByDirectorNodeId?: string`（由哪位导演新建，供阶段 2 增补边界与动画使用；Host 所有，**复制、粘贴、模板、导入时剥离**，避免用户副本被当作导演自建）
   - `directorRevision?: number`（节点最后由导演变更时的批次修订号；Host 所有，复制、模板、导入时剥离）
2. **`FlowEdge`**：
   - `agentReleasePolicy?: HumanNodeAgentPolicy`（用于 `confirm` 边）
   - `authoredByDirectorNodeId?: string`
   - `directorRevision?: number`
3. **`FlowspaceDocument`**：
   - `docRevision?: number`（单调递增，随结构性编辑递增；阶段 2 启用，阶段 1 的工具一律返回 `0`）
   - `directorRevision?: number`（单调递增，**仅在导演批次应用或撤回时递增**，与 `generationRevision`、`containerRevision` 平行，驱动增量合并与 `Ctrl+Z`）
   - `settings.agentControl?: CanvasAgentControlSettings`
4. **`WorkflowImportRequest`**：
   - `enableAgentControl?: boolean`（默认 `false`，导入时默认剥离 `canvasRole`、`trustTier`、`canvasPolicy`）
5. **`FlowspaceRun`**：
   - `spawnedBy?: RunSpawnOrigin`
   - `hardBoundaryScope?: string[]`（Agent 启动 Run 的硬授权边界；越界不产生 `waiting` 边界令牌）
   - `pausedBy?: "user" | "agent" | "budget"`
   - `watchOnly?: boolean`（无工作流 Run 时为 `canvas_watch_run` 创建的轻量承载 Run）
   - `stateSeq?: number`（Run 状态或待办变更时单调递增，供边沿 watch 游标使用）
6. **`RunStep`**：
   - `requestHistory?: string[]`（历次请求与唤醒 ID 历史；`step.requestId` 始终为当前最新在途请求 ID）
   - `sideRequestIds?: string[]`（等待期或唤醒回合中同 Session 的用户插话/steer 请求 ID，供 `claim` 识别）
   - `sideTurns?: number[]`（已认领的插话回合号，供 `finish` 区分主回合与插话回合）
   - `watching?: { watchIds: string[]; targetRunIds: string[]; summary: string; deadline?: number; wakeups: number; maxWakeups: number; resumeRequired?: boolean; pendingWakeup?: { watchId: string; reason: string; payload: string } }`
   - `controlStats?: { starts: number; wakeups: number; watchRegistrations: number }`
7. **`FlowspaceSnapshot`**：
   - `presentation?: DirectorPresentation | null`
   - `directorBatches?: DirectorBatchSummary[]`
   - `watches?: CanvasWatchRecord[]`
   - `controlAudit?: ControlAuditEntry[]`

### 2.2 持久化存储表扩展（`packages/flowspace/src/host/storage.ts`）

在 `flowspaceDomain` 新增 3 张表（兼容已有 `version: 1` 目录，按阶段渐进启用）：

| 表名 | 启用阶段 | Key | 核心字段 |
| :--- | :--- | :--- | :--- |
| `director_batches` | 阶段 2 | `batch.id` | `id, at, actorNodeId, actorSessionId, runId?, stepId?, kind("apply"\|"revert"), revertOf?, turnKey, baseDocRevision, resultDirectorRevision, summary, reason?, opsCount, createdNodeIds, updatedNodeIds, deletedNodeIds, createdEdgeIds, updatedEdgeIds, deletedEdgeIds, beforeNodes, beforeEdges, afterNodes, afterEdges, elementStatuses: Record<string, DirectorElementStatus>, revertedAt?, revertedBy?`（撤回也写成一条 `kind: "revert"` 批次，`before`/`after` 对调；保留最近 100 条，快照只下发最近 30 条摘要，不含 `before`/`after`） |
| `control_audit` | 阶段 2（写审）/ 阶段 3（全量） | `audit.id` | `id, at, actorNodeId, actorSessionId, actorRole, runId?, stepId?, turn?, tool, targetIds, summary, approved?, ok, error?`（保留最近 500 条） |
| `watches` | 阶段 4 | `watch.id` | `id, watcherRunId, watcherStepId, watcherNodeId, watcherSessionId, targetRunIds, mode("any"\|"all"), terminalEvents[], edgeEvents[], cursors: Record<string, { stateSeq: number; seenPendingKeys: string[] }>, state("active"\|"ready_to_wake"\|"triggered"\|"timeout"\|"cancelled"\|"expired"), createdAt, deadlineAt, triggeredAt?, triggerPayload?, deliveryAttempt, wakeupRequestId?, idempotencyScopeKey?` |

### 2.3 人工节点与放行边的代答策略（阶段 5 启用）
`human-choice`、`human-form`、`human-score`、`human-review` 的 `configSchema` 各增加可选字段，其余节点不加：
```ts
agentPolicy: z.object({
  mode: z.enum(["allow", "confirm", "human-only"]),
  allowedNodeIds: z.array(z.string()).optional(),
}).optional()
```
`agentPolicy` 位于 `node.config` 内，**不是** `FlowNode` 顶层字段。放行边使用 `FlowEdge.agentReleasePolicy`。`manual` 节点、`boundary` 与 `loopCapReached` 没有目标级策略，只按画布默认与调用方策略取严。

---

## 3. 完整 `DocumentPatchOp`、`clientId` 引用与静态校验规格

> 本节为阶段 1–2 与阶段 5 导演引擎的直接编码依据，完整保留全部 Op Schema、临时 ID 解析与校验清单。

### 3.1 `DocumentPatchOp` 联合类型（Zod 严格校验）

```ts
export type DocumentPatchOp =
  | {
      op: "add_node";
      /** 批次内临时 ID（如 "$plan"、"$grp1"），后续 op 可引用；不可与已有节点 ID 冲突 */
      clientId: string;
      kind: FlowNode["kind"];
      flowType?: string;            // kind === "flow" 时必填
      title: string;
      x?: number;                   // 省略时由 layout 模式自动摆放
      y?: number;
      width?: number;
      height?: number;
      parentId?: string;            // 可填已有 group ID 或本批 clientId
      task?: string;
      continuationPrompt?: string;
      text?: string;                // note / file 节点内容或路径
      config?: JsonObject;          // flow 节点配置（经对应 descriptor.configSchema 校验）
      columns?: BoardColumn[];      // kind === "board" 初始化列
      color?: FlowNode["color"];
      participation?: FlowNode["participation"];
      planMode?: boolean;
      rerun?: FlowNode["rerun"];
      roleLabel?: string;
      canvasRole?: CanvasAgentRole;
      trustTier?: CanvasTrustTier;
      canvasPolicy?: CanvasControlPolicy;
      staffOf?: string;             // kind === "role" 时可填已有 ID 或本批 clientId
      slotId?: string;
      roleRef?: string;
      teamModel?: TeamModel;
    }
  | {
      op: "update_node";
      nodeId: string;               // 已有节点 ID 或本批 clientId
      /** 禁止通过 update_node 直接覆写已有看板的 columns（增改列请用 add_board_column / rename_board_column） */
      patch: Partial<Pick<FlowNode,
        | "title" | "task" | "continuationPrompt" | "text" | "config"
        | "x" | "y" | "width" | "height" | "parentId" | "color"
        | "participation" | "nativeTrigger" | "planMode" | "canvasToolsOnly"
        | "rerun" | "roleLabel" | "breakpoint" | "budget"
        | "canvasRole" | "trustTier" | "canvasPolicy"   // 人工节点的 agentPolicy 通过 config 修改
      >>;
    }
  | {
      op: "remove_node";
      nodeId: string;
      /** 若删除的是分组：true 一并删除成员，false 仅解散分组保留成员（默认 false） */
      cascadeChildren?: boolean;
    }
  | {
      op: "add_edge";
      clientId?: string;
      source: string;               // 已有节点 ID 或本批 clientId
      target: string;               // 已有节点 ID 或本批 clientId
      kind: FlowEdge["kind"];       // "continuation" | "reference" | "event"
      sourcePort?: string;
      targetPort?: string;
      mode?: FlowEdge["mode"];      // 默认 "conclusion"
      trigger?: FlowEdge["trigger"];// 默认 "auto"（reference 边为 "off"）
      maxRounds?: number;           // 默认 3
      always?: boolean;
      emitMode?: FlowEdge["emitMode"];
      permission?: FlowEdge["permission"]; // "read" | "advance" | "edit"
      ask?: boolean;
      delivery?: FlowEdge["delivery"];
      logic?: FlowEdge["logic"];
      event?: FlowEdge["event"];
      agentReleasePolicy?: HumanNodeAgentPolicy;
    }
  | {
      op: "update_edge";
      edgeId: string;
      patch: Partial<Pick<FlowEdge,
        | "sourcePort" | "targetPort" | "mode" | "trigger" | "maxRounds"
        | "always" | "emitMode" | "permission" | "ask" | "delivery"
        | "logic" | "event" | "agentReleasePolicy"
      >>;
    }
  | {
      op: "remove_edge";
      edgeId: string;
    }
  | {
      op: "instantiate_template";
      templateId: string;
      /** 可选为实例外层分组绑定 clientId，供同批后续 op 调整标题或连线 */
      groupClientId?: string;
      x?: number;
      y?: number;
      title?: string;
    }
  | {
      /** 安全给已有或新建看板追加列，绝不覆写已有卡片与 ContainerChange 历史 */
      op: "add_board_column";
      nodeId: string;
      columnId?: string;
      name: string;
      role?: BoardColumnRole;
      color?: BoardColumnColor;
      afterColumnId?: string;
    }
  | {
      /** 安全修改已有看板列的名称/角色/颜色，保留全部卡片 */
      op: "rename_board_column";
      nodeId: string;
      columnId: string;
      name?: string;
      role?: BoardColumnRole;
      color?: BoardColumnColor;
    };
```

### 3.2 `clientId` 临时引用解析契约
1. 批次内所有 `add_node.clientId`、`add_edge.clientId`、`instantiate_template.groupClientId` 必须非空、批次内唯一、且不得与现有文档任何 `node.id` / `edge.id` 重名。
2. 预演与应用开始时先为每个 `clientId` 分配真实 `uid()`，建立 `idMap: Map<string, string>`。
3. 顺序执行 `ops` 时，对 `parentId`、`staffOf`、`nodeId`、`source`、`target`、`edgeId` 以及 `layout.groupId` 统一通过 `resolveId(ref) = idMap.get(ref) ?? ref` 解析。
4. 若某 `op` 引用了尚未在前面 `op` 中创建且现有文档中也不存在的 ID，记录明确错误（`path: "ops[i].source"`, `code: "unknown_ref"`）。
5. 应用成功后，工具返回值附带 `idMap: Record<string, string>`，便于导演在后续 `canvas_present` 或二次修改中直接使用真实 ID。
6. 以上 TypeScript 仅为契约说明，实现时以 `z.discriminatedUnion("op", [...])` + `strictObject` 为准，未知字段一律报错，**不得**让模型写入 `sessionId`、`agentAuthored*`、`authoredByDirectorNodeId`、`directorRevision`、`generatedBy` 等 Host 字段。
7. 单批上限 60 个 op，单个文本字段上限 8000 字符；超限返回可重试错误，提示拆批。

### 3.3 完整静态校验规则清单（`canvas_validate` & 预演共用）
全量收集所有 `errors`（阻塞提交）与 `warnings`（非阻塞，用于体检与模型自修），绝不在第一个错误处中断：

**Error 清单（10 类，与 [storage.ts](../packages/flowspace/src/host/storage.ts#L515-L616) / [connect.ts](../packages/flowspace/src/core/connect.ts#L82-L118) 100% 对齐）**
1. **身份与引用**：重复 `node.id` / `clientId` / `sessionId`；边 `source`/`target` 不存在；`update_node` 试图直接改写已有看板的 `columns`。
2. **分组层级**：`parentId` 目标不存在或非 `group`、自指、超过两层嵌套。
3. **扇出结构**：`fanout` 分组缺少 `fanId`/`mergeId` 或不在组内、泳道节点元数据不完整。
4. **流程节点配置**：`kind === "flow"` 缺少有效 `flowType` 描述符，或 `descriptor.configSchema.safeParse(config)` 失败（返回精确字段路径）。
5. **端口与连线契约**：调用 `canConnect(...)` 校验全部边（端口存在性、角色匹配、接续数据类型兼容、合法 `fork` 唯一性、看板卡片引用存在性、容器权限/投递合法性、`event` 目标合法性及禁止 `continuous` 接模型节点）。
6. **事件环路与冷却**：发往 Agent 或构成环路的 `event` 边缺少 `cooldownMs`，构成环路缺少 `maxTimes`。
7. **产出流契约**：`emitMode` 须满足 `agent → 结构化输入端口`，`emitMode: "stream"` 目标须满足 `canStreamTo`。
8. **团队约束**：`teamRef` 与 `teamConfig` 不可共存；`staffOf` 须为 `role → agent` 且同团队 `slotId` 不重复。
9. **触发器校验**：调用 `validateTriggers(doc)`（合法 cron / interval / watch 目标）。
10. **控制角色与看板列**：`canvasRole`/`trustTier`/`canvasPolicy` 仅限 `kind === "agent"`；看板列 ID 唯一且名称非空。

**Warning 清单（7 类，直接驱动阶段 1「画布体检」）**
1. 可执行 Agent 节点同时缺少 `task`、`draft` 与 `continuationPrompt`（启动会被跳过）。
2. 孤立节点（无任何入边与出边的普通执行节点，排除导演、便签、触发器）。
3. 高风险循环（SCC `maxRounds > 10` 或循环内无出口分支）。
4. `exec-terminal` / `exec-git` 节点缺少必填参数或仍带 `agentAuthored: true`（提示首次执行会弹确认）。
5. `flowspace/trigger` 处于禁用状态（`enabled: false`），提示用户按需手动开启。
6. 多分支判断节点（`condition` / `code` / `ai-judge` / `human-choice`）存在未连线的死分支端口。
7. 引用边指向缺失文件路径或空看板，或存在无效/过期的 `scope.ids`。

### 3.4 基于文档 Diff 的安全与审批判定（`classifyDocumentDiff`）
输入 `(beforeDoc, afterDoc, actorNode, activeRunNodes)`，扫描**最终差异**（包含模板展开后的全部节点与连线）：

| 风险级别 | Diff 命中条件 | 处理方式 |
| :--- | :--- | :--- |
| **硬禁止** | ① 触碰 `actorNode.id` 自身的 `canvasRole` / `trustTier` / `canvasPolicy` 或删除自身；<br>② 触碰 `actorNode` `scope` 之外的已有节点或边；<br>③ **阶段 2（增补模式）**：修改/删除非本导演新建的已有节点或边；新增边的 `target` 为非本导演新建的节点；`staffOf` 指向非本导演新建的 Agent（会把它变成团队主管）；`parentId` 指向已有的扇出分组（会成为泳道母版）；编辑已运行或正在运行的自建节点；`layout.mode` 为 `arrange_group` / `arrange_all` | 直接拒绝，返回中文原因与可行替代 |
| **原生审批（事务外 `requestToolApproval`，事务内复验）** | ① 修改/删除任意**运行中节点**（活跃步骤、运行中会话、或未执行下游目标——文案如实披露对未执行下游 `continuationPrompt` 的影响）；<br>② 关闭已有节点的 `planMode`（`true→false`）或 `canvasToolsOnly`（`true→false`）；<br>③ 弱化已有节点/边的 `agentPolicy` 或 `agentReleasePolicy`；<br>④ 新建或升级其他节点的 `canvasRole`（且权限不可高于当前导演自身）；<br>⑤ 新增/修改 **`source` 为已有容器**的 `reference` 边，且 `containerPermission(source, edge)` 结果为 `edit` / `advance`，或关闭 `ask`（写权限方向是容器 → Agent，只看 `target` 会漏判）；`source` 为已有 `exec-*` 的 `reference` 边（等于授予 `flow_execute`）；<br>⑥ 新增边将节点接入 `beforeDoc` 中位于 `confirm` / `manual` / `human-*` / `exec-*` 关卡下游的已有节点（防绕过关卡；**仅阶段 5 会走到这里**，阶段 2 已由硬禁止 ③ 拒绝）；<br>⑦ 删除已绑定 `sessionId` 的节点、删除非空分组、单批删除 ≥3 个已有节点；<br>⑧ 启用 `flowspace/trigger`（`enabled: true`）或 `settings.automaticTriggers = true` | 弹出原生审批卡列明红色风险清单；拒绝则零变更；同意后进 `transact` 复验再提交 |
| **直接原子提交（零审批打断）** | 增补新节点/分组/连线/模板（模板自动剥离 `canvasRole`、禁用触发器、对 `exec-*` 打标 `agentAuthored`）、新建/修改 `flowspace/code`（WASM 沙箱免审）、新建/修改 `exec-terminal`/`exec-git`（自动打标 `agentAuthored: true` + 清空 `approved: []`，留待执行前唯一一次审批）、编辑本导演自建未运行草稿、新增/重命名**自建**看板的列（给用户已有看板加列属修改已有节点，阶段 5 开放）、`auto_new` 排版 | 全量静态校验通过后直接提交，写入 `director_batches`，返回 `idMap` |

> **`agentAuthored` 的运行期判定**：`requiresApproval(node, config, operation)` 首条为 `node.agentAuthored && liveNode?.agentAuthoredApproved !== hash(config)`，其中 `config` 是本次实际执行的配置。用户在执行卡点「执行」，或批准 `flow_execute` 后，由 Host 把该哈希写到**文档中的实时节点**。不能只清除标记：`run.graph` 是冻结副本，循环里会重复询问；而用户改过配置后，旧 Run 仍可能用旧命令免审执行。按哈希判定两种情况都成立。

### 3.5 选区与落点上下文（`<canvas-focus>`，阶段 1 交付）
1. **类型**：`DirectorFocus = { token: string; nodeIds: string[]; viewport: { x: number; y: number; w: number; h: number } }`。
2. **客户端**：「交给导演」把选中项写入该导演卡的胶囊栏（可逐个移除）；胶囊变化**立即**、视口变化防抖调用 `@Remote setDirectorFocus({ nodeId, focus })`，避免紧接着发送时上下文尚未到达。
3. **Host**：按导演 `nodeId` 存内存，不落盘；更新时不 `publish`，仅在消费时发布一次，快照携带该导演最近消费的 `token`，客户端据此清空对应胶囊。`onInboxInserted` 收到该会话的用户消息时**冻结一份绑定到 `message.id`**；`onPreStep` 把它追加到这条消息，只注入一次。排队消息因此各自携带发送时的上下文。
4. **内容**：只含 `scope` 内节点的 ID、标题、类型、所在分组与包围盒，以及视口范围，上限 40 个节点。标题属于数据，需转义并声明不是指令。
5. **落点**：`canvas_apply_changes.layout` 增加 `anchorNodeIds?: string[]`；省略时取本轮 `<canvas-focus>`，按 C22 顺序落位。

---

## 4. 元素级修订、并发增量合并与 `Ctrl+Z` 设计（随阶段 2 交付）

### 4.1 元素级修订号（取代过敏的整图修订号）
- `HostState` 维护内存中的元素级结构版本表 `elementRevs = { nodes: Map<id, number>, edges: Map<id, number>, settings: number }` 与 `doc.docRevision`（初始 0）。
- **统一在 `DocumentService.persist()` 计算**，不放在 `saveDocument`：`bind`、`display`、`draft`、`restoreSnapshot`、`refreshDataFiles`、看板写入与导演提交都会绕过 `saveDocument` 直接改 `state.doc`。`persist()` 以上次落盘指纹为基线，对每个节点/边剥离 **UI 瞬态字段**（`viewport`、`prefs`、`tab`、`window`、`nudge`、`collapsed`、`subAgentsExpanded`、`continuationCollapsed`、`gitTab`、`sentVersion`、`currentVersion`、`lastSubmittedTask`、`directorRevision`、`generatedRevision`）后比较结构指纹；仅当结构字段实际变化时递增 `doc.docRevision` 并把**发生变化的那个元素 ID** 记为新 `docRevision`。
  - 坐标 `x/y/width/height` 与 `draft` 单独追踪为 `layoutRevs` / `draftRevs`：只有当导演 patch 显式修改该节点的坐标或草稿时才参与冲突校验！
- `canvas_apply_changes({ expectedRevision, ops })` 在事务内只校验：**本批 `ops` 触碰到的已有节点/边**的 `elementRev <= expectedRevision`（以及所引用 `parentId` / 端点仍存在）。用户拖拽其他卡片、平移缩放、输入草稿、自动切换对话 tab **绝不触发冲突**。
- **重启**：`elementRevs` 不落盘，启动时全部元素初始化为当前 `docRevision`。重启前读到的旧 `expectedRevision` 因此会保守冲突，导演重读后重试。每次 `canvas_apply_changes` 成功后返回 `resultDocRevision`，导演同一轮连续提交时以它作为下一次的 `expectedRevision`，否则会被自己的上一批误判为冲突。

### 4.2 防止前端保存覆盖导演新建节点（解决复审阻塞 #1）
1. **导演提交**：`DirectorService` 提交批次时递增 `state.doc.directorRevision`，给本批新建/修改元素写入 `directorRevision`，并持久化一条 `director_batches`（每个元素初始 `elementStatuses[key] = "applied"`）。
2. **Host 端增量合并（`mergePendingDirectorBatches`）**：
   - 在 [DocumentService.saveDocument](../packages/flowspace/src/host/documentService.ts#L264-L270) 中，紧接 `rebaseContainerChanges` 和 `mergePendingGeneration` 之后：
   - 若 `!portable && (next.directorRevision ?? 0) < (previous.directorRevision ?? 0)`：
     - 收集客户端未见过的批次（含 `revert`）触碰到的元素 ID。**`base` 取该 ID 最早一条未见批次的 `before`，`host` 取 Host 当前文档 `previous`，`local` 取 `next`**，逐元素 3-way。**不得重放 `batch.after`**：它可能缺少试跑后绑定的 `sessionId`，也会把已在别处删除或撤回的元素重新造出来。
     - **`host` 有、`local` 无**：`base` 为空（未见过的新增）且边的两端点仍在 → 取 `host`；`base` 非空说明是用户主动删除 → 维持删除并标 `superseded`。
     - **`host` 无**：`local` 与 `base` 的结构指纹相同或 `local` 也没有 → 维持删除；用户改过 → 保留 `local` 并标 `superseded`。
     - **两边都有**：逐字段合并，仅一方改动取改动方；同字段都改则**用户胜出**，只把该元素标为 `superseded`，同批其余元素不受影响。指纹与字段比较一律使用 §4.1 的剥离规则，避免 `sentVersion` 等新鲜度字段造成假冲突。
     - 客户端修订号早于最老的保留批次时：`host` 中 `directorRevision` 更大且 `local` 没有的元素按新增保留，其余以用户为准。
   - 合并完成后置 `next.directorRevision = previous.directorRevision` 并返回合并后的文档给前端。
3. **前端接入 `history`、`Ctrl+Z` 与 `dirty` 清除纪律**：
   - `client/directorHistory.ts` 仿照 [generationHistory.ts](../packages/flowspace/src/client/generationHistory.ts) 实现 `receiveDirectorBatches(local, host, batches)`：当 `snapshot` 或 `bridge.save()` 返回更高 `directorRevision` 时，把导演改动合入 `local`，**按 `turnKey` 归组**，每轮只推入一个轮前快照到 `history`，并清空 `future`。保存返回路径的 3-way 基线是本次 `submitted`，快照路径的基线是 `lastHostDoc`，与现有 `reconcileLaneChanges` 相同；脏编辑期间也必须合入，不得等到 `!dirty`。
   - [useCanvasDocument.ts:158-161](../packages/flowspace/src/client/canvas/useCanvasDocument.ts#L158-L161) 的 `flush()` 已有此判断，改造时不得破坏：**仅当 `revision.current === currentRevision`（`save` 飞行期间用户没有新的本地编辑）时才置 `dirty.current = false; setSaved(true)`**；若飞行期间有新本地编辑，保留 `dirty.current = true` 等待下一次防抖保存。
   - [useCanvasActions.ts:1160](../packages/flowspace/src/client/canvas/useCanvasActions.ts#L1160) 的 `performUndo` 与 `restored.generationRevision = d.generationRevision` 平行增加：**`restored.directorRevision = d.directorRevision`**。于是用户按 `Ctrl+Z` 撤销导演刚建的批次时，Host 收到相等的 `directorRevision`，识别为显式撤销而非过期草稿，干净撤回全部节点。
   - **撤销状态回写**：Host 在 `persist()` 发现某批次新建的元素已全部消失时，将其 `elementStatuses` 标为 `reverted`，历史抽屉不再提供撤回。
   - **陈旧标签页**：标签页 B 落后于标签页 A 的撤销时，`previous` 已无该元素、`local` 也没有，按上表维持删除，不会复活。
   - 跨刷新撤回：`@Remote revertDirectorBatch(batchId)` 在 `transact` 内执行，仅撤回 `elementStatuses[k] === "applied"`、自提交后未被改动且无运行中步骤的元素，写入一条 `kind: "revert"` 批次并递增 `directorRevision`，返回实际撤回与跳过清单。`@Remote revertDirectorTurn(turnKey)` 按倒序撤回同一轮的全部批次，供浮条使用。已绑定会话的元素默认跳过并说明原因，不静默删除会话卡片。

---

## 5. 执行 Agent（Operator）调度与事件唤醒状态机规格（阶段 3 & 阶段 4）

### 5.1 统一调用上下文（解决无 `RunStep` 限额归属）
所有工具调用先通过 `resolveInvocationContext(sessionId)` 归属到唯一计费/幂等作用域：
- **工作流步骤内**（`activeSessionStep` 或处于 `awaiting (watching)` 的步骤）：`scopeKey = "step:" + step.id`，`rootRunId = run.spawnedBy?.rootRunId ?? run.id`，`depth = (run.spawnedBy?.depth ?? 0) + 1`，计数落盘在 `step.controlStats`。
- **直聊无步骤**（例如导演卡内直接对话）：读取 Host 追踪的该 Session 当前回合号 `currentTurn`，`scopeKey = "turn:" + sessionId + ":" + currentTurn`，`rootRunId = "turn:" + sessionId + ":" + currentTurn`，`depth = 1`，计数保存在 `ControlService.turnStats`（LRU 上限 500）。`currentTurn` 取自 `agent/inbox/claimed` 的 `turn`。同一模型步可能并行发起多个工具调用，**计数的检查与递增必须在同一次 `transact` 内完成**。
- 复合幂等键统一为 `${sessionId}:${scopeKey}:${idempotencyKey}`，既防同回合模型重试重复启动，又不影响后续回合复用 `"deploy"` 等常用键名。

### 5.2 安全启动、边界截断与关卡防绕过（阶段 3）
1. **范围与硬边界**：调用 `canvas_start` 时，所有显式目标须在 `visibleNodeIds` 内，并向 `Scheduler.start` / `startTriggered` / `rerunFailed` 传入 `hardBoundaryScope = [...visibleNodeIds]`。
   - 当令牌在 [schedulerTokens.ts:64](../packages/flowspace/src/core/schedulerTokens.ts#L64) 遇到 `!run.hardBoundaryScope.includes(target.id)`：不生成 `needsRelease: true` 的悬空边界令牌，改为跳过该跨界边并写备注，确保 Run 在范围内步骤全部完成后正常进入 `completed`。
   - 同时把 `run.participants` 与 `hardBoundaryScope` 求交；容器投递与 `event` 边同样受约束。
   - **扇出**：[runFanout.ts:107](../packages/flowspace/src/core/runFanout.ts#L107) 运行时生成的泳道节点不在启动时的范围里，须与 `run.scope` 同步并入 `hardBoundaryScope`，否则泳道会被整体截断。
2. **完整可达自重入检查**：计算 `fullReachable = reachable(plan.roots, doc.edges, doc.nodes)` 与 `hardBoundaryScope` 的交集，**无论 `kind` 为 `single` 还是其他模式**，只要 `actorNodeId ∈ fullReachable` 一律拒绝。
3. **可达子图关卡防绕过**：遍历 `fullReachable` 中全部节点——若 `plan.roots` 直接落入某条既有工作流中未放行的 `confirm` / `manual` / `human-*` 上游关卡下游（沿全部祖先**传递**判断，不只看直接入边；门控节点本身在本次启动范围内的不算绕过），按目标策略拒绝（`human-only`）或走 `requestToolApproval`（`confirm`）。
4. **`trigger` 走校验入口**：`kind: "trigger"` 必须调用 `TriggerService.launch(nodeId, triggerValues, { spawnedBy, hardBoundaryScope })`，保留表单校验与命中统计。
5. **`forceRoots` 与 `inputText`**：`forceRoots: true` 允许重跑任务未变节点（仍遵守 `busy`/`paused`）；`inputText` 仅覆盖本次根步骤运行输入，不改写文档 `task`/`draft`。
6. **控制与暂停保护**：`canvas_control("pause")` 写 `pausedBy: "agent"`；`resume` 若 `pausedBy === "user" | "budget"` 必须先走 `requestToolApproval`；`rerun_failed` 透传 `spawnedBy` 与 `hardBoundaryScope`，计入深度/单步/树总量限制。禁止对调用方自身所属 Run 及其祖先 Run 执行 `pause` / `cancel`。
7. **导演启动确认（C24）**：`collaborate` 档导演调用 `canvas_start` / `rerun_failed` 先走 `requestToolApproval`，卡片列出将启动的节点与预计后续；`dryRun` 免审。浮条「试跑」由用户点击，不经过此路径。
8. **等待中的 Operator**：`start(single)` 传入空的 busy 集合，`busy()` 拦不住；须显式拒绝启动 `awaiting (watching)` 的节点，并提示“先取消等待”。

### 5.3 唤醒归属链、插话、死锁与单步 D42 恢复（阶段 4）
1. **唤醒 ID 分配与清空 `step.turn`（修复复审阻塞 #2）**：
   - 投递唤醒前在 `scheduler.transact` 内原子落盘：`watch.deliveryAttempt += 1`、`watch.wakeupRequestId = "watch:${watch.id}:a${watch.deliveryAttempt}"`、`step.requestHistory.push(step.requestId)`、`step.requestId = watch.wakeupRequestId`、**`delete step.turn`**、`step.state = "queued"`。
   - 若崩溃发生在落盘后、消息尚未进会话前，[DshRuntime.reconcile](../packages/flowspace/src/host/runtime.ts#L425-L426) 找不到 `input` 且 `step.turn === undefined`，绝不会回退读取第 1 回合的旧 `turn/end`。
   - 重投前检查 `observeSession`：若该 `wakeupRequestId` 已在队列或已产生 `turn/start` 则跳过；否则递增 `deliveryAttempt` 避开 DSH `hasPromptRequest` 去重静默吞消息（该去重**包含已被移除的消息**，同 ID 重投会返回 accepted 但不执行）。
   - **唤醒回合中崩溃**：`scheduler.recover()` 先于 `watchService.recover()`，会把 `queued` / `running` 的唤醒步骤经 `reconcile` 判为 `interrupted`。因此 `recover` 须识别 `step.watching?.pendingWakeup` 且唤醒消息未产生 `turn/start` 的步骤，**退回 `awaiting` 并置 `resumeRequired`**；已产生 `turn/start` 但未结束的，按现有规则 `interrupted` 并清理 watch。`pendingWakeup` 在唤醒回合的 `turn/start` 落盘后才清除。
   - `Scheduler.dispose()` 对上述步骤同样保留可恢复状态。
   - `DshRuntime.cancel(step)` 清理 `[step.requestId, ...(step.requestHistory ?? [])]` 全部排队消息。
2. **插话 `sideRequestIds` 与 `claim` 安全合并（修复复审阻塞 #2）**：
   - `ReferenceService.onInboxInserted` 检查该 Session 是否有 **`awaiting (watching)` 或因唤醒而 `queued` / `running`（`requestHistory` 非空）** 的步骤：若有（**普通 Agent 与首回合不适用**，否则排在运行中步骤之后的用户消息将不再触发下游，改变现有行为），**不调用 `scheduler.native` 建新 Run**，而是调用 `scheduler.registerSideRequest(step.id, rpcId)` 追加到 `step.sideRequestIds`。
   - `Scheduler.claim(requestId, turn)`：
     - 若命中 `step.sideRequestIds` → 追加 `step.sideTurns.push(turn)`，**不修改 `step.state` / `step.requestId` / `step.turn`**。
     - 若命中普通 `step.requestId` 且存在同 `sessionId` 同 `turn` 的另一未结束步骤 `existing`：**绝不删除工作流步骤**（若其中一个为独立 `chat` Run 且无下游，则仅合并吸收该 `chat` 步骤并保留工作流步骤；两者都是工作流步骤时都保留，共用该回合结束事件）。DSH 认领时 `nextStep` 的 steer 消息先于 `nextTurn`，故 chat 步骤可能先占住 `turn`，不能以先后顺序决定保留谁。
   - `Scheduler.finish(sessionId, turn, ...)`：若命中 `step.sideTurns`，清理该 `sideTurn`；若此时仍存在活跃 watch 则保持 `step.state = "awaiting"`；若用户在该插话回合取消了全部 watch 且 `ending === "completed"`，则顺畅进入 `finishStep`，输出取插话回合的结论。
     - 插话回合的 Token 与耗时计入该步骤（`recordTelemetry` 同时匹配 `sideTurns`），预算不留缺口。
     - 在 UI 空闲状态取消最后一个 watch 时，以该步骤最近一次输出结束，并在备注写明“等待已取消”。
3. **电平 + 边沿触发与无活锁**：
   - 终态 `terminalEvents` 默认 `["completed", "error", "cancelled", "interrupted"]`（电平触发，已达终态返回 `alreadyMatched: true`）。
   - 非终态 `edgeEvents`（`human_waiting` / `security_waiting` / `paused`）严格记录注册时刻的 `cursors[targetRunId] = { stateSeq, seenPendingKeys }`，仅当后续出现**新增**待办或新暂停时触发；注册时已有待办仅作为 `currentPending` 附带返回，**永不 `alreadyMatched`**。
4. **死锁环检测**：
   - 边集 `E = { (parentRunId → childRunId) } ∪ { (watcherRunId → targetRunId) }`，禁止从任意新 `targetId` 沿 `E` 可达 `watcherRunId`。
5. **Host 重启恢复顺序 & 单步 D42 恢复（不暂停整条 Run）**：
   - 启动顺序：`scheduler.recover()` → 会话与团队水合 → 全部 `ctx.on(...)` 监听注册 → `watchService.recover()`。
   - 目标仍未结束：重挂超时定时器继续等待，零自动模型调用。
   - 离线期间目标已达终态或超时：默认 `autoWakeWatchesOnRestart === false`（对齐 D42）时，**保持 `run.state = "waiting"`（绝不把整个 Run 置为 `paused` 或 `pausedBy: "user"`，不影响并行分支）**，仅将 watch 标为 `"ready_to_wake"`、写入 `step.watching.resumeRequired = true` 与 `pendingWakeup`；步骤卡片与运行栏展示**「继续唤醒」**按钮，用户点击 `@Remote resumeWatchedStep({ runId, stepId })` 后仅投递该步骤的唤醒消息。该项须进入「等你」队列与屏外提醒：现有 `waitingHumanSteps` 只收 `human` / `debug`，要扩展。
6. **并发、暂停与异常清理**：
   - `Scheduler.busy()` 纳入 `step.state === "awaiting" && !!step.watching`。
   - 若调用方 Run 处于 `paused` 时 watch 触发，事件暂存 `step.watching.pendingWakeup`，不冲掉 `paused`，待恢复后投递。
   - 回合 `aborted`/`error`/`interrupted`、Run `cancel`、`interruptAllActive`、或团队 `stopSettlingTeam` 同步清理 watch 与定时器；与 Team Lead 共存时先 `settling` 等子代理空闲再进入 `awaiting (watching)`。

---

## 6. 完整工具契约总览（分阶段上线）

| 所属阶段 | 工具名 | 所属角色（最低档位） | 核心输入与输出 |
| :--- | :--- | :--- | :--- |
| **阶段 1** | `canvas_read_document` | 导演（`observe`） | `{ section?: "overview" \| "nodes" \| "edges" \| "templates" \| "node_catalog" \| "all", groupId?, nodeIds?, flowTypes? }` → `{ docRevision, directorRevision, settings, groups, nodes, edges, templates, catalog? }`（受 `scope` 过滤；`node_catalog` 支持按家族/类型按需拉取，控制 Token 成本） |
| **阶段 1** | `canvas_validate` | 导演（`observe`） | `{ ops?: DocumentPatchOp[] }` → `{ ok, errors, warnings, healthScore }`（支持内存预演 `ops` 或体检当前画布） |
| **阶段 1** | `canvas_present` | 导演（`observe`） | `{ batchId?, nodeIds?, groupIds?, title, summary, usageHint?, steps?: { title, detail, nodeIds }[], canTryRun?: boolean, expandGroups? }` → `{ presentationId, shown: true }`（广播 `state.presentation`，**Host 不写 `doc.viewport`**；支持多步导览；`canTryRun` 仅控制是否显示按钮，试跑始终由用户点击） |
| **阶段 2** | `canvas_apply_changes` | 导演（`collaborate` 增补 / 阶段 5 开放全量） | `{ expectedRevision, summary, reason?, layout?: { mode: "none" \| "auto_new" \| "arrange_group" \| "arrange_all", groupId?, anchorNodeIds? }, ops: DocumentPatchOp[] }` → `{ batchId, turnKey, baseDocRevision, resultDocRevision, resultDirectorRevision, idMap, createdNodeIds, updatedNodeIds, deletedNodeIds, createdEdgeIds, deletedEdgeIds, validation }` |
| **阶段 3** | `canvas_inspect` | Operator & Director（`observe`） | `{ view: "summary" \| "nodes" \| "groups" \| "runs" \| "run_detail" \| "boards" \| "variables" \| "watches", ids?, runId?, includeOutputs?, limit? }` → 8 种裁剪视图 + `self` 动态配额 |
| **阶段 3** | `canvas_pending_list` | Operator & Director（`observe`） | `{ runId?, kind?: "all" \| "human" \| "release" \| "security" }` → `{ items }`（区分 A1/A2/B 及 `delegatable`） |
| **阶段 3** | `canvas_start` | Operator & Director（`collaborate`） | `{ kind, nodeIds?, triggerNodeId?, triggerValues?, excludeRootIds?, forceRoots?, inputText?, idempotencyKey?, dryRun? }` → `{ runId, state, roots, later, confirmation, skipped, deduplicated?, remainingStarts, remainingTreeRuns }` |
| **阶段 3** | `canvas_control` | Operator & Director（`collaborate`） | `{ runId, action: "pause" \| "resume" \| "cancel" \| "rerun_failed" \| "extend_loop", edgeId?, nodeId?, extraRounds? }` → `{ runId, state, newRunId? }` |
| **阶段 4** | `canvas_watch_run` | Operator & Director（`collaborate`） | `{ runIds, mode?: "all" \| "any", terminalEvents?, edgeEvents?, timeoutSec?, reason?, idempotencyKey? }` → `{ watchId, state, alreadyMatched?, snapshot?, currentPending?, remainingRegistrations }` |
| **阶段 4** | `canvas_watch_cancel` | Operator & Director（`collaborate`） | `{ watchId?, all? }` → `{ cancelledIds }` |
| **阶段 5** | `canvas_answer` | Operator & Director（`collaborate`） | `{ runId, stepId, option, values?, rationale }` → `{ ok, runId, stepId, route }` 或 `{ state: "proposed", submitAt }`（倒计时提案，见 §10.1；B 类 `step.human.operation` 硬拒） |
| **阶段 5** | `canvas_release` | Operator & Director（`collaborate` 确认 / `autonomous` 自动） | `{ runId, tokenId, accept, rationale }` → `{ ok, runId, tokenId, accepted }`（`planGate` 硬拒） |
| **阶段 5** | `canvas_board_action` | Operator & Director（`observe` 读 / `collaborate` 写） | `{ nodeId, action: "read" \| "add" \| "edit" \| "delete" \| "move" \| "toggle" \| "comment" \| "check", itemId?, expectedVersion?, text?, columnId?, checklistId? }`（写必填 `expectedVersion`，与显式引用边取严） |

---

## 7. 产品优先的 6 阶段实施路线（阶段 0 → 阶段 5）

> 导演体验前置、真实模型先验验证、安全与增量合并随对应阶段一步到位。

| 阶段 | 周期/重点 | 交付物 | 独立验收标准 |
| :--- | :--- | :--- | :--- |
| **阶段 0** | **1–2 天 · 真实模型造图试验** | `scripts/director-eval.ts` + 20 条覆盖 5 类工作流的测试提示词；先让真实模型输出 `WorkflowTemplate` JSON 经现有 `workflowTemplateSchema` + `instantiateTemplate` + `checkDocument` + `arrangeCanvas` 离线校验与落图（`importWorkflow` 依赖 Host，不在离线链路内） | 产出定量报告：首轮合法率、单次自修后合法率、可执行可用率、Token 成本、高频错误分布；据此锁定阶段 1–2 的 `node_catalog` 精简格式与 `DocumentPatchOp` 提示模板 |
| **阶段 1** | **导演只读：画布体检与讲解导览** | `canvasRole`/`trustTier`/`canvasPolicy` 基础模型、`core/controlPolicy.ts`（三档解析 + scope）、`core/documentPatch.ts`（完整静态校验 Error+Warning）、`host/directorService.ts`（只读工具 `canvas_read_document` / `canvas_validate` / `canvas_present`）、静态 `<canvas-control-brief>`、导演创建入口（紫徽章）与三档切换、**选区上下文胶囊与问导演入口（C20/C21）**、**轻量导览浮条（支持多步讲解聚焦、节点高亮、自动跟随开关，Host 不写 `doc.viewport`）** | 往博物馆或 TDD 画布放一张导演卡，说“帮我体检这张画布并带我逛一遍”，零写风险、准确找出断线/空任务/禁用触发器并用多步浮条平滑导览 |
| **阶段 2** | **导演增补、搭建动画、增量合并撤销与一键试跑** | `core/layout.ts`（从 `canvasLayout.ts` 抽离）、`core/documentPatch.ts`（`DocumentPatchOp` + `clientId` 解析 + 看板加列/改列 + `classifyDocumentDiff` 风险扫描 + 3-way 增量合并）、`canvas_apply_changes`（增补 + 改自建草稿 + 模板净化）、`director_batches` + `elementRevs` + **`mergePendingDirectorBatches` + `receiveDirectorBatches` + `performUndo` 保 `directorRevision` + `dirty` 精确清除** + `@Remote revertDirectorBatch`、`importWorkflow` 默认剥离控制角色、`OperationService.requiresApproval` 首行 `agentAuthored` 配置哈希兜底（WASM `code` 免审）、**落点就近（C22）、按拓扑的搭建动画、浮条四动作「试跑 / 继续修改 / 撤回本轮 / 存为模板」（C23）** | 说“帮我搭一个竞品调研→撰写→人工审核→发看板的工作流”：① 卡片平滑长出且无重叠；② 用户边拖动画布/缩放边看导演搭建，新建节点**零丢失**；③ 点「试跑」立刻运行（导演绝不擅自试跑）；④ 按 `Ctrl+Z` 或刷新后点「撤回本轮」干净回滚；⑤ 导演新建 `exec-terminal` 创建免审、仅首次执行弹 1 次确认；新建 `code` 节点全程免审 |
| **阶段 3** | **执行 Agent（Operator）：查询、安全启动与控制** | 执行 Agent 创建入口（青徽章）与三档切换、`control_audit` 落盘、`InvocationContext`（步骤 + 直聊回合双模式限额/复合幂等键）、`Scheduler` 支持 `hardBoundaryScope`（越界干净截断不挂 `waiting`）/`forceRoots`/`inputText`/`pausedBy`、`TriggerService.launch` 透传、`canvas_inspect`（8 视图）、`canvas_pending_list`、`canvas_start`（完整可达自重入拦截 + 可达子图关卡防绕过）、`canvas_control` | 场景 A 端到端通过；普通 Agent 不可见控制工具；`single` 自重入、越界传播、绕过关卡、无 step 刷启动全被拦截 |
| **阶段 4** | **持久化监听与唤醒状态机** | `watches` 表、`WatchService`（置于全部监听器与团队水合之后）、`canvas_watch_run` / `canvas_watch_cancel`、终态电平（含 `interrupted`）+ 非终态游标边沿触发、`step.requestId`/`requestHistory`/`deliveryAttempt` + **清空 `step.turn`** + `sideRequestIds`/`sideTurns` + 安全 `claim` 合并、`busy()` 覆盖 `awaiting (watching)`、暂停期暂存、**单步 D42 重启恢复（`resumeRequired` + 「继续唤醒」按钮，不暂停整条 Run）**、修正方向死锁检测、团队 `settling` / 异常清理、卡片等待胶囊 | 场景 B 端到端通过（零轮询、重启不误用首回合结果、插话/steer 不删 Operator 步骤、非终态零活锁、并行分支不受重启恢复波及、互等死锁拦截） |
| **阶段 5** | **代答、放行、看板与导演任意改图** | `canvas_answer`（A1 默认 `allow` / B 类硬拒）、`canvas_release`（A2 默认 `confirm` 对齐 D44 / `planGate` 硬拒）、`canvas_board_action`（复用 `ContainerStore` 与边权限取严）；解锁导演 `edit_full` 编辑/删除已有节点与边（元素级版本校验、逐元素 `superseded` 3-way 合并、运行中节点披露 `continuationPrompt` 审批、关闭 `planMode` 等走红标确认不硬拒）；高级权限设置折叠面板、导演历史抽屉与活动审计子标签、更新 `docs/ai-index.md` | 场景 C & D 全量通过；修改已有工作流精准不丢并行编辑；用户明确要求关 Plan 模式经确认可执行；给已有看板加列保留全部卡片与变更历史 |

---

## 8. 阶段 0、阶段 1、阶段 2 可直接执行任务拆解

### 阶段 0：真实模型造图基准（1–2 天，零侵入主代码）
- **新增文件**：`scripts/director-eval.ts`、`scripts/director-eval-cases.json`（20 条用例，覆盖线性、分支判断、扇出+看板、有界循环+触发器、基于现有画布增补 5 大类）。
- **执行链路**：复用 `packages/flowspace/src/host/storage.ts` 的 `workflowTemplateSchema` + `checkDocument` + `core/templates.ts` 的 `instantiateTemplate` + `client/canvasLayout.ts` 的纯布局函数，调用真实配置模型（复用 `pnpm test:real` 同款模型路由），对比：
  - A 组：完整 JSON Schema + 全量节点目录；
  - B 组：精简目录摘要 + 按需节点规格 + 1 轮 `validate` 错误回传自修。
- **输出产物**：`artifacts/director-eval-report.md`（记录首轮合法率、自修后合法率、人工可用率、平均 Token/耗时、Top 5 建模错因），经确认后作为阶段 1–2 提示词与 `node_catalog` 设计的直接输入。
- **增补类用例**：`WorkflowTemplate` 无法表达“接到现有节点”，这 4 条改用 §3.1 的 `add_node` / `add_edge` 子集与一个仅供脚本使用的最小应用器，单独统计。
- **评分**：合法率由脚本判定；可用率由人工盲评（任务是否具体、拓扑是否合理、是否需要大改），每条 0–2 分，≥1 分计可用。
- **开工门槛**（建议值，跑完首轮后可调整并记录）：

| 结果 | 条件 | 动作 |
| :--- | :--- | :--- |
| 通过 | 自修后合法率 ≥ 80% 且人工可用率 ≥ 60% | 进入阶段 1–2 |
| 待改进 | 合法率 60%–80%，或可用率 40%–60% | 调整目录与提示后重跑，最多两轮 |
| 收窄 | 仍不达标 | 阶段 2 先做“选模板并填参数”，自由搭建后移 |

- **费用**：运行前打印用例数、模型与预计调用次数，默认 `--dry-run`，真实调用须显式 `--run`。

---

### 阶段 1：导演只读底座、画布体检与讲解导览

#### T1.1 基础类型、三档策略模型与导入清洗
- **涉及文件**：`types.ts`、`host/storage.ts`、`core/nodeFields.ts`、`core/document.ts`、`core/templates.ts`、`client/subgraphs.ts`、`host/documentService.ts`、`core/scheduler.ts`
- **关键改动**：
  1. `types.ts` & `storage.ts` 增加 `canvasRole`、`trustTier`、`canvasPolicy`、`docRevision`、`directorRevision`、`settings.agentControl`、`DirectorPresentation`、`DirectorFocus`；`checkDocument` 校验 `canvasRole`/`trustTier`/`canvasPolicy` 仅限 `kind === "agent"`。
  2. `nodeFields.ts` 同步模板与扇出覆盖字段；`templates.ts` & `subgraphs.ts` 重映射 `canvasPolicy.scope.ids`。
  3. `DocumentService.importWorkflow`：当 `!request.enableAgentControl` 时自动剥离导入节点（经 `workflowNodes`，含模板与快照）上的 `canvasRole`、`trustTier`、`canvasPolicy`，以及整文档导入的 `settings.agentControl`。
  4. `Scheduler.native`：当 `node.canvasRole === "director" && node.nativeTrigger === "disabled"` 时不从卡内聊天创建工作流 Run（对齐 C03）。
  5. `core/document.ts` 新增 `newControlAgentNode("director" | "operator", x, y, locale)`。

#### T1.2 策略解析、全量静态校验与只读导演服务
- **涉及文件**：新建 `core/controlPolicy.ts`、新建 `core/documentPatch.ts`（本阶段实现校验与体检部分）、新建 `host/directorService.ts`、修改 `host/referenceService.ts`、`index.ts`
- **关键改动**：
  1. `core/controlPolicy.ts`：实现三档默认动作映射 `resolveEffectivePolicy` 与 `resolveVisibleNodeIds`。
  2. `core/documentPatch.ts`：实现 §3.3 全部 10 类 Error + 7 类 Warning 校验函数 `validateDocument(doc)`。
  3. `host/directorService.ts`：注册 `canvas_read_document`（支持按需 `node_catalog`）、`canvas_validate`、`canvas_present`（维护 `state.presentation` 并广播，Host 不写 `doc.viewport`）。
  4. `host/referenceService.ts`：在 `onPreStep` 注入按内容哈希去重的静态 `<canvas-control-brief>`；并按 §3.5 冻结与注入 `<canvas-focus>`。消息来源类型须在 `MessageSourceMap` 声明。
  5. `index.ts` 暴露 `@Remote setDirectorFocus` 与 `@Remote dismissPresentation`，同步 `bridge.ts`。

#### T1.3 导演入口、三档切换与导览浮条 UI
- **涉及文件**：`client/i18n.ts`、`client/canvas/CanvasTopBar.tsx`、`client/canvas/CanvasNodeCard.tsx`、`client/surfaces/InspectorNodeSection.tsx`、新建 `client/components/DirectorPresentBar.tsx`、新建 `client/styles/agent-control.css`（引入 `style.css`）
- **关键改动**：
  1. 新建菜单增加「新建导演 Agent」（紫徽章 `--violet`）；检查器顶部提供**「只看 / 协作 / 放手」三档分段开关**，高级权限收进折叠区。
  2. `DirectorPresentBar` 渲染 `snapshot.presentation`：标题、摘要、多步导览切换（「上一步 / 下一步」）、自动跟随镜头开关（仅调用前端 `focusNodes`，Host 不写 `doc.viewport`；用户手动平移或缩放即停止跟随）、高亮边框与关闭按钮。
  3. 新建导演卡即绑定会话并打开对话页（C20）；空对话显示示例：“体检这张画布”“带我逛一遍”“解释选中的节点”“这条流程哪里会卡住”。阶段 2 再加入“帮我搭一个……”。
  4. 命令面板「问导演」、选区右键「交给导演」、卡上胶囊栏（C21）。
  5. 体检结果按严重度分组，每条可点击定位；语气由导演自由发挥，**问题清单必须来自 `canvas_validate`，不得由模型编造**。
  6. 单元测试 `test/control-policy.test.ts`、`test/director-validate.test.ts`、`test/director-focus.test.ts`（胶囊冻结、排队消息各自携带、越界节点过滤、仅注入一次）；跑通 `pnpm check` 与 `pnpm test:integration`（本阶段改了 `Scheduler.native`）。

---

### 阶段 2：导演增补、搭建动画、增量合并撤销与一键试跑

#### T2.1 无 DOM 布局抽离与补丁/Diff 风险引擎
- **涉及文件**：新建 `core/layout.ts`、更新 `client/canvasLayout.ts`（重导出保兼容）、完善 `core/documentPatch.ts`
- **关键改动**：
  1. 抽离 `arrangeCanvas` / `arrangeGroup` / `placeNewSubgraphInFreeSpace` 到 `core/layout.ts`（零 DOM 依赖）。
  2. 在 `core/documentPatch.ts` 完整实现 §3.1 全部 9 类 `DocumentPatchOp`、§3.2 `clientId` 映射解析、§3.4 `classifyDocumentDiff`（含模板净化、阶段 2 增补边界校验、关卡绕过与容器赋权扫描）、以及 `applyDocumentPatch` 与 `mergePendingDirectorBatches`。

#### T2.2 Host 元素级版本、增量合并、`director_batches` 与运行期 `agentAuthored` 兜底
- **涉及文件**：`host/storage.ts`、`host/documentService.ts`、`host/directorService.ts`、`host/nodes/operations.ts`、`index.ts`
- **关键改动**：
  1. `storage.ts` 启用 `director_batches` 与 `control_audit` 表。
  2. `DocumentService` 在 `persist()` 维护 `elementRevs`，并在 `saveDocument` 接入 `mergePendingDirectorBatches`（元素级 3-way 合并，用户编辑胜出时仅标该元素 `"superseded"`）。
  3. `OperationService.requiresApproval` 签名改为接收 `node`，首行（早于 `fullAccess`）按 §3.4 的配置哈希判定；执行确认与 `flow_execute` 批准后由 Host 写入 `agentAuthoredApproved`。`saveDocument` 对全部 Host 所有字段以 Host 值为准。
  4. `DirectorService` 注册 `canvas_apply_changes`（三段式无锁审批 + 事务内元素级版本复验 + 写入 `director_batches` + 写 `control_audit`）并在 `index.ts` 暴露 `@Remote revertDirectorBatch(batchId)` 与 `@Remote revertDirectorTurn(turnKey)`。

#### T2.3 前端 `receiveDirectorBatches`、`Ctrl+Z`、搭建动画与创作闭环
- **涉及文件**：新建 `client/directorHistory.ts`、修改 `client/canvas/useCanvasDocument.ts`、`client/canvas/useCanvasActions.ts`、`client/components/DirectorPresentBar.tsx`、`client/canvas/CanvasNodeCard.tsx`、`client/styles/agent-control.css`、`client/bridge.ts`
- **关键改动**：
  1. `useCanvasDocument.ts` 接入 `receiveDirectorBatches`（压入 `history` 清空 `future`），并在 `flush()` 严格校验 `revision.current === currentRevision` 后才清除 `dirty`。
  2. `useCanvasActions.ts` 的 `performUndo` 同步保留 `restored.directorRevision = d.directorRevision`。
  3. **搭建动画**：Host 一次性提交，客户端按拓扑层级让卡片依次落位、连线随后生长，总时长不超过 2 秒，超过 24 个节点时按层合并；只动 `transform` / `opacity`，连线走现有 WireCanvas 绘制路径。动画期间数据已完整，用户可随时操作或跳过；`reducedMotion` 与 `data-perf-tier="L1"` 直接显示终态。
  4. `DirectorPresentBar` 提供四个动作（C23）：**试跑**（先 `flush`，再以本轮新建分组或节点走现有 `launchScope`）、**继续修改**（把本轮节点设为胶囊并聚焦输入框）、**撤回本轮**（`revertDirectorTurn`）、**存为模板**（有外层分组时走现有 `saveTemplate`，没有则先提示建组）。
  5. 撤销提示写明对象，例如“已撤回导演的 8 个节点”；拒绝与冲突提示给出下一步动作，例如“超出授权范围 · 去调整”。
- **验收**：新建 `test/director-patch.test.ts` 与 `test/director-merge-undo.test.ts`（覆盖平移/拖拽不丢导演新建节点、并发编辑仅单元素 `superseded`、`dirty` 飞行中不误清、`Ctrl+Z` 与跨刷新撤回、`exec-terminal` 创建免审执行单审、`code` WASM 全程免审、模板夹带触发器/角色净化、连入已有节点硬拒、容器与 `exec-*` 引用边审批、`staffOf` 与扇出 `parentId` 硬拒、双标签页撤销后陈旧保存不复活、试跑绑定会话后陈旧保存不丢 `sessionId`、循环内 `exec` 只问一次且旧 Run 用旧命令仍须确认、同一轮多批次一次撤销）；跑通 `pnpm check` 与 `pnpm test:integration`。

---

## 9. 端到端验收矩阵（覆盖复审全部缺陷与场景 A–D）

| 场景 / 专项 | 必检断言 |
| :--- | :--- |
| **阶段 0 基准** | 20 条真实需求离线造图报告达标，明确首轮合法率、自修合法率、可用率与 Token 成本 |
| **场景 D1：导演体检与导览（阶段 1）** | 新建导演卡首条消息与后续卡内聊天均不产生工作流 Run、不推进下游；「交给导演」后问“这几个是干什么的”能准确指向选中项；只读档位下准确查出断线/空任务/坏配置并通过多步导览浮条聚焦展示（Host 不写 `doc.viewport`，手动平移即停止跟随） |
| **场景 D2：导演增补、并发合并与一键试跑（阶段 2）** | 首次创作从发送到节点出现的耗时、一次通过校验率、每次创作审批次数（普通 0 次、含命令执行 ≤1 次）均有记录；一句话增补工作流 + 自动无重叠排版 + 搭建动画 + 浮条四动作；用户拖动画布/输入草稿/自动切 tab 时不触发 `expectedRevision` 冲突且**不丢失导演新建节点**；`flush()` 飞行期间有新编辑时不误清 `dirty`；`Ctrl+Z` 与跨刷新 `revertDirectorBatch` 干净撤回；`exec-terminal` 创建免审、仅执行前单次审批（早于 `fullAccess`）；`code` WASM 节点免审；导入外部工作流与模板实例化自动剥离 `canvasRole` 与禁用触发器；连入任何非自建节点在阶段 2 直接拒绝；为已有容器授予写权限、引用已有 `exec-*` 走审批；新节点落在选区或视口附近且不移动已有节点；一轮对话一次撤回 |
| **场景 A：Operator 启动即继续（阶段 3）** | Operator 启动工作流 B → 当轮 `completed` 推进下游；无 step 直聊与步骤内均执行限额与复合幂等键；`single` 完整可达自重入被拒；越界 `hardBoundaryScope` 干净截断并正常 `completed`（不卡 `waiting`）；可达子图内绕过关卡被拦截；`trigger` 走 `TriggerService.launch` |
| **场景 B：事件等待与唤醒（阶段 4）** | `A` 派生并监听 `B` 通过死锁检测，`B` 监听 `A` 或 `A↔B` 互等被拒；等待期零 LLM 轮询且 `busy()` 防重入；非终态按游标边沿触发零活锁；目标 `interrupted` 命中终态；唤醒分配新 ID 时清空 `step.turn`，崩溃重启 `reconcile` 不误用首回合结果；`sideRequestIds` 承接插话/steer，`claim` 合并绝不删 Operator 步骤；离线已结束 watch 按 D42 仅在单步置 `resumeRequired` 供「继续唤醒」，不暂停整个 Run 也不影响并行分支 |
| **场景 C & D3：人工隔离、看板与任意改图（阶段 5）** | A1 人工节点默认 `allow` 代答；A2 放行默认 `confirm` 对齐 D44（`autonomous` 可自动）；B 类安全审批硬拒绕过；看板卡片操作取严于显式边权限，看板加列/改列保留全部卡片与撤回链；导演修改运行中节点走审批并披露 `continuationPrompt` 影响；关闭 `planMode` 经用户确认后可完成，导演改自身权限硬拒；冲突元素用户优先且仅该元素 `superseded` |

---

## 10. 体验与可玩性路线（不阻塞主线）

| 时机 | 内容 | 约束 |
| :--- | :--- | :--- |
| 阶段 1 | **画布体检**：“吐槽我的画布”等语气可选；**导览模式**：上一步 / 下一步 / 跳过 | 问题来自校验器，语气不影响事实 |
| 阶段 2 | **搭建动画**、四动作创作闭环、一轮一撤 | 见 C23 与 T2.3 |
| 阶段 2 后 | **三选一方案**：同一需求给出极简 / 稳健 / 创意三张缩略图，选中才落盘 | 方案以未应用的 `ops` 保存在 Host 内存并预演校验，不写文档；复用模板缩略图渲染 |
| 阶段 3 | **Agent 光标**：启动、控制、移动看板卡时光标移到目标节点并显示短动作标签 | 消费审计事件，全画布共用一个 `transform` 图层；L1 与 `reducedMotion` 下改为静态徽标 |
| 阶段 4 | **监控线**：等待期从 Operator 到目标的虚线，完成闪一次，失败变色 | 复用 WireCanvas 临时线层；只展示，不参与运行图 |
| 阶段 5 后 | **创作回放**：用 `director_batches` 做延时回放 | 只读，不重放模型请求 |

### 10.1 代答提案与让位（C25，阶段 5）
1. A1 `allow` 档调用 `canvas_answer` 时，Host 写入 `step.human.proposal = { actorNodeId, option, values, rationale, submitAt }` 并返回 `{ state: "proposed", submitAt }`，**工具不阻塞等待**；Host 定时器到期后在 `transact` 内复验策略与步骤状态再提交。画布设置 `proposalDelaySec` 默认 10，设为 0 时立即提交。
2. 人工卡展示答案、理由与倒计时，用户可**立即采用 / 修改后提交 / 拦截**。拦截后同一步骤不再接受 Agent 代答。
3. 用户聚焦表单或已有未提交输入时，客户端调用 `@Remote holdHuman({ runId, stepId, hold })`；持有期间不提交、新的 `canvas_answer` 返回“用户正在填写”。持有带 60 秒心跳租约，标签页关闭后自动释放。
4. Host 重启后未到期的提案**不自动提交**（对齐 D42），转为待用户采用。
5. A2 的 `confirm` 审批进行中，若用户在节点或连线上直接放行，须通过关联的 `AbortController` 撤下审批卡，并告知 Agent “用户已处理”。

### 10.2 度量
阶段 2 起在本地记录（不上传）：首次节点出现耗时、一次通过率、采用率（未在 5 分钟内撤回）、每次创作审批次数、撤回率。用于判断是否继续投入阶段 3–5。
