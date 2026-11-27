# Wire architecture refactor 执行记录

## 执行准备（2026-11-26，Asia/Shanghai）

- 已按顺序先运行 `git status --short`，再完整阅读 `AGENTS.md`、`docs/ai-index.md` 和 `docs/plan-wire-architecture-refactor.md`。
- 执行工作树：`D:/Project/.worktrees/wire-architecture-refactor`。
- 分支：`codex/wire-architecture-step0-4`；起点：`deab1c5`。
- 原工作区 `D:/Project/dsh-flowspace` 的全部 4 个已修改文件和 7 个未跟踪文件均复制到新工作树，原工作区内容未更改。覆盖新工作树的已有文件之前已运行备份脚本。
- Node.js `v24.13.0`、pnpm `11.21.0`；按原锁文件执行 `pnpm install --prefer-offline`，使用发布版 `@deepseek-ai/dsh@0.2.2-rc.3`，未修改锁文件或 `node_modules/@deepseek-ai/*`。
- 备份保存在本工作树 `.backups/`，每个参与修改的已有文件均先运行 `node scripts/backup.mjs <paths>`。构建前也已备份 `packages/flowspace/lib`。
- 受保护的四份未提交文档以及 `snapshotFeed.ts`、`snapshot-feed.test.ts` 已逐一与原工作区核对 SHA-256，6/6 完全一致。
- Step 0 兼容基线文件 SHA-256：`bc1a78cc0b2fb990fead5ee7e952ffd48c95567286ebcf399de59f3adcd3d4d1`，至暂停时未修改。

## Step 0：已验收（2026-11-26）

### 改动文件

Host / core：

- `packages/flowspace/src/core/humanGate.ts`
- `packages/flowspace/src/core/scheduler.ts`
- `packages/flowspace/src/core/i18n.ts`
- `packages/flowspace/src/host/agentSlots.ts`
- `packages/flowspace/src/host/containers.ts`
- `packages/flowspace/src/host/variables.ts`
- `packages/flowspace/src/host/operatorService.ts`
- `packages/flowspace/src/host/watchService.ts`
- `packages/flowspace/src/host/taintGuard.ts`
- `packages/flowspace/src/host/messages/messageService.ts`
- `packages/flowspace/src/host/packs/packService.ts`
- `packages/flowspace/src/index.ts`

Client：

- `packages/flowspace/src/client/CanvasApp.tsx`
- `packages/flowspace/src/client/canvas/CanvasChrome.tsx`
- `packages/flowspace/src/client/canvas/CanvasNodeCard.tsx`
- `packages/flowspace/src/client/canvas/CanvasSidebar.tsx`
- `packages/flowspace/src/client/canvas/CanvasTopBar.tsx`
- `packages/flowspace/src/client/canvas/CanvasWorld.tsx`（保留原有未提交改动）
- `packages/flowspace/src/client/canvas/ViewportCard.tsx`
- `packages/flowspace/src/client/canvas/layers/GroupsLayer.tsx`
- `packages/flowspace/src/client/canvas/useCanvasActions.ts`
- `packages/flowspace/src/client/components/DirectorPresentBar.tsx`
- `packages/flowspace/src/client/nodes/FlowShell.tsx`
- `packages/flowspace/src/client/nodes/InteractionViews.tsx`
- `packages/flowspace/src/client/nodes/OperationView.tsx`
- `packages/flowspace/src/client/nodes/judge/HumanApproval.tsx`
- `packages/flowspace/src/client/surfaces/RunOverviewDock.tsx`
- `packages/flowspace/src/client/surfaces/RunWidgets.tsx`

测试：

- 新建 `packages/flowspace/test/wire-refactor-step0.test.ts`。
- 新建 `packages/flowspace/test/wire-refactor-step0-security.test.ts`（包含后续复核的 `nodeDetails.error` 污点包装回归）。
- 新建 `packages/flowspace/test/wire-refactor-step0-approval.test.ts`。
- 新建 `packages/flowspace/test/wire-refactor-step0-ui.test.ts`。
- 更新 `packages/flowspace/test/agent-slots-host.test.ts`：保留原测试，按计划将检查异常由静默放行改为 steer。
- 更新 `packages/flowspace/test/message-service.test.ts`：保留原测试，按计划确认显式放行可唤醒空闲端点，同时仍验证未放行消息的自动唤醒授权。
- 更新 `packages/flowspace/test/taint-propagation.test.ts`：为受污染 `var_set` 补充单次审批 fixture 和断言，保留原污点断言。

构建曾更新 `packages/flowspace/lib/{client.js,index.js,index.js.map,typert.host.js,typert.remote-client.js,typert.remote-client.d.ts.map}`。暂停前最后两个 UI 回归和副作用谓词提取发生在该构建之后，最终交付构建仍需重跑。

另已先备份并验证绝对路径、大小为 0 后，只删除本工作树根目录的 `InteractionViews.tsx`。`packages/flowspace/src/client/nodes/InteractionViews.tsx` 保留并完成对应修复。原有 `CanvasDialogsHost.tsx`、`useCanvasShortcuts.ts` 改动完整保留，本 Step 未改动这两份源码。

### 关键取舍与行为

- HumanGate / Scheduler 的回答新增默认 `human` 调用者，Operator 的立即提交、确认提交与定时 proposal 一律使用 `agent`，保留来源和 actor 会话污点。真人审核仍可清除当前输出污点。
- 看板无引用边时默认只读。画布副作用工具使用同一个生产谓词 `isFlowspaceSideEffectTool`，由直接回归覆盖，`canvas_board_action(read)` 保持只读放行。
- 容器和变量工具通过精确的实时写挂载识别审批责任；正常路径内部按 `tainted || edge.ask` 只审批一次，无有效写挂载或无内部审批责任时 Guard 继续兜底。
- Watch 唤醒同时核查实时 Run 与持久化对象/数组/根级快照；原 Run 已移除时仍传播污点。inspect 输出和 sources 受到包裹，并标记读取会话。
- 所有 Host `packs.invokeFace` 路径及 PackService 内部执行/read/migrate 路径均补齐异常或中止时的 per-call taint 清理；消息适配器既有的 finally 清理保留。
- FlowShell 默认渲染 executionApproval；OperationFull 明确接管。普通人工表单/选择即使保留 approved 元信息，也只有在 Shell 真正接管时才隐藏自身控件，防止恢复态死路。
- 修复计划中的消息放行、检查异常/超时 steer、messageLinks 快照恢复、bridge/loop 回调、awaiting 阻塞提醒、快捷键拦截、Memo、结构卡检查器与文案。
- 未改文档结构或端口契约；未删除、注释或跳过失败测试；未进入 Step 1–5。

### 验证记录

- 原始兼容基线 + 消息定向测试：22/22，通过，0 失败、0 跳过。
- Agent slots + Step 0 Host 定向测试：22/22，通过，0 失败、0 跳过。
- 安全定向组合：64/64，通过，0 失败、0 跳过。
- 审批生产规则补测后：Step 0 approval 56/56；连同 taint-guard 为 65/65，通过，0 失败、0 跳过。
- UI 最后补测后：9/9，通过，0 失败、0 跳过。此前 style-contract / outlet-layout / trigger-ui / connected-fields-ui 联合 24/24 通过。
- `pnpm check`：构建与双端类型检查通过；698/698 单测通过，0 失败、0 跳过。日志：`artifacts/wire-refactor/step0-check.log`。此后增加了 30 项 canvas 副作用直接回归和 2 项 UI 恢复态回归，均已定向通过，**尚未对最终源码重跑完整 check**。
- 发现并修复了 `OperatorService.inspect().nodeDetails[].error` 未包裹的问题，覆盖节点污点、最新步骤污点与会话污点；回归测试断言原始错误作为不可信文本被转义包装，且调用者会话被标记。
- Step 0 最终 `pnpm check`：构建与双端 TypeScript 检查通过；**731/731** 单测通过，0 失败、0 跳过。日志：`artifacts/wire-refactor/step0-final-check.log`。包含全部最新 Host 与 UI 测试。
- 修复宿主目录 ACL 后重跑完整 `pnpm test:integration`：`initial` 17 项和 `restored` 3 项断言通过；`portable` 仍在交互终端执行时失败，整个命令退出码 1。错误仍是 DSH 原生沙箱 `SetNamedSecurityInfoW failed (Win32 5)`；因 `&&` 短路，后续 `native-smoke` 没有运行。日志：`artifacts/wire-refactor/step0-final-integration.log`。
- `git diff --check` 通过；全部改动源码/文档和复制保留的文件检查到 0 个 CRLF 文件。

### 历史阻塞详情（已于续跑验收解除）

失败入口：

- `scripts/integration.ts:944`：portableChecks 调用 `verifyOperations(fresh)`。
- `scripts/extension-checks.ts:74`：等待 interactive terminal 步骤完成。
- `packages/flowspace/src/host/nodes/operations.ts:257–260`：调用 DSH 原生 `controller.openForAgent(...)`，沿用会话沙箱策略（该执行路径本 Step 未修改）。

原始错误：

```text
SandboxPreparationError: sandbox-local: windows-acl workspace grant failed:
Win32Error: SetNamedSecurityInfoW failed (Win32 5):
grantWrite(D:\Project\.worktrees\wire-architecture-refactor\.local\integration-1795697477532-57492-portable\workspace).
The command did not run; check that the current user can change permissions on the workspace and temp directories, or run with danger-full-access.
```

完整失败日志：`artifacts/wire-refactor/step0-final-integration.log`。

调用者确认了 DSH ACL 所需的权限机制，并表示已给 `.local` 添加当前用户的继承 Full Control。重跑后对此新建的 portable 工作目录只读检查有效 ACL，观察到该用户 ACE 并未出现在 `.local`、portable 目录或 workspace 目录；三层仍只显示 `Authenticated Users:(M)`，没有所述当前用户 `(OI)(CI)F`。当前进程身份为 `desktop-p7jn2k9\the_snowpear`（SID `S-1-5-21-1577961770-3968227231-3811004584-1001`）。这表示报告的 ACL 授权没有体现在本工作树实际访问的路径上，无法确认是否改到了不同用户、不同工作树或未成功继承。

严格按要求保留原沙箱策略：没有切换 `danger-full-access`，没有改 ACL、原生包或测试，也没有运行 `native-smoke` 来掩盖短路。完整 `pnpm check` 已通过，但 Step 0 的集成门禁未全绿，因此不验收 Step 0，也未开始 Step 1–4。

### 续跑最终验收（2026-11-26，Asia/Shanghai）

- 继续使用原工作树与分支，保留全部已有改动。先运行 `git status --short` 并读取原对话、项目索引与执行计划；未修改业务源码即重跑完整 `pnpm test:integration`。
- 只读检查确认 `.local` 已有调用者明确授权的 `(OI)(CI)(F)` ACE，本次新建 portable workspace 正确继承 `(I)(OI)(CI)(F)`；未修改 ACL、沙箱策略或原生 DSH 包。
- 最终 `pnpm check` 保持 **731/731**，0 失败、0 跳过；对应最终源码未变。日志：`artifacts/wire-refactor/step0-final-check.log`。
- 完整 `pnpm test:integration` 退出码 **0**：`initial` **17/17**、`restored` **3/3**、`portable` **18/18**；随后 `native-smoke` **11/11**（10 个用例，message-adapter 含两次冷启动阶段）。合计 **49/49**，0 失败、0 跳过，Python 包用例实际执行通过。日志：`artifacts/wire-refactor/step0-resumed-integration.log`。
- 原阻塞的交互终端 `controller.openForAgent(...)` 路径本次通过。原始兼容基线 SHA-256 仍为 `bc1a78cc0b2fb990fead5ee7e952ffd48c95567286ebcf399de59f3adcd3d4d1`；六份受保护文件与原工作区逐一比对，6/6 一致；`git diff --check` 通过。

**当前状态：Step 0 已验收，允许进入 Step 1；Step 1–4 按顺序逐阶段闭环；Step 5 不执行。**


## Step 1：已验收（2026-11-26，Asia/Shanghai）

### 改动文件

- 新建共享迁移引擎：`src/core/migrate.ts`，加入 `tsconfig.client.json`。接入 `core/connect.ts`、`host/storage.ts`、`host/documentService.ts`；统一 `core/nodes/{operations,interactions,variables,fanout,loadout,data/descriptors}.ts` 参考口。
- 载荷与执行：`sdk/index.ts`、`types.ts`、`core/nodes/input.ts`、`core/humanGate.ts`、`host/nodes/{judge/index,operations,interactions,data,merge}.ts`、`host/variables.ts`。
- 调度与错误出口：`core/{scheduler,schedulerTokens,graphAdvance,emission,geometry,graph}.ts`。
- Client：`canvas/{canvasGraphOps,useCanvasMenus,useCanvasActions,CanvasNodeCard}.ts(x)`、`nodes/{ConfigForm,edgeLabels}.ts(x)`、`surfaces/{InspectorEdgeSection,formatters}.ts(x)`、`styles/extensions.css`、`core/i18n.ts`。
- 新增四份 `wire-refactor-step1*.test.ts` 回归（迁移、载荷、UI、调度）；精确更新 `builtin-protocol-compatibility`、`baseline-data.cases`、`canvas-graph-ops`、`canvas-integration`、`fanout`、`code-judge`、`emission-view`、`merge-sort` 原断言/fixture。构建产物位于 `packages/flowspace/lib`。
- `scripts/integration.ts` 的新建引用 fixture 改为显式 `reference + inject`、Flow `ref`，Judge 下游精确断言新增 `meta.route` 且上游快照不变；全部场景及验证保留。以上源码/测试路径均相对 `packages/flowspace`（scripts 除外）。

### 关键取舍

- 确定性幂等加载迁移覆盖主文档、内嵌与独立 templates/snapshots 表以及持久化 `run.graph`；旧 off 接续转引用，未绑定 fork 转 confirm，旧固定 Flow 参考口转 ref；自定义/动态命名 in 保留。迁移不改 tokens、steps、sourcePorts、人工等待或历史载荷。新编辑态禁止 off 接续。
- 多路接续按入口隔离并按序合并，单路保留原快照；列表键碰撞确定性消歧，透传结构化 content、污点、spill 与 meta。Judge 和 Notice 保留主输入；错误输出附原因及实际退出码。
- Agent error/aborted 有有效 error 出口时独占错误支路、普通支路发 skip，保证汇合不死锁；步骤保留失败历史，Run 可继续完成。无错误出口保持原报错/局部重跑语义；取消/中断不自动派发错误支路。
- @ 提及统一引用线，低噪 Agent error 口在普通出口下方24px；SCC 环内同步轮数上限，容器显式写入与 flow_emit 结构标签，高级流控折叠。
- 41 份配置 / 5,417 对连线兼容基线完整保留，仅按显式白名单允许计划内参考口变化与 Agent error 出口。

### 验证记录

- 编辑前全部已有文件均运行备份脚本；构建前备份 lib。
- 独立 `pnpm build` 通过：`artifacts/wire-refactor/step1-build.log`。
- 首轮 check 766 项中6处为计划内旧契约预期失配；保留全部原覆盖并精确更新 ref fixture、error 口、flow_emit 标签与 meta envelope 断言，定向复核通过。首轮日志 `step1-check.log` 留存。
- 最终 `pnpm check`：完整构建、Host/Client 类型检查与 **766/766** 单测通过，**0 失败、0 跳过**。日志：`artifacts/wire-refactor/step1-final-check.log`。
- 完整 `pnpm test:integration` 退出码 **0**：initial **17/17**、restored **3/3**、portable **18/18**、native-smoke **11/11**，合计 **49/49**，**0 失败、0 跳过**，Python 实际执行。日志：`artifacts/wire-refactor/step1-accepted-integration.log`。此前两次遇到旧fixture的日志完整留存，未改沙箱/原生包/ACL或跳过测试。
- `git diff --check` 通过；全部新增/改动源码、文档及构建文本0个CRLF；六份受保护文件与原工作区SHA-256完全一致。

**当前状态：Step 0、Step 1 已验收，进入 Step 2；继续顺序闭环至 Step 4，通过后停止；Step 5 不执行。**

## Step 2：已验收（2026-11-27，Asia/Shanghai）

### 改动文件

- 六槽、装备展开与权限：`core/{agentSlots,connect,documentPatch,templates}.ts`、`types.ts`、`host/{agentSlots,containers,variables,packTools,storage}.ts` 与 `host/packs/packService.ts`；统一自然槽、直接装配优先、嵌套装备只读降权及有效授权。
- 展示卡与检查输入：`core/migrate.ts`、`core/nodes/judge/common.ts`、`host/sessionIngestor.ts`、`core/nodes/data/preview.ts`；display 真实入边及历史字段迁移，Judge 固定 ref 口，detail 保留浮随关系。
- 运行边界与人工检查：`core/{scheduler,humanGate,fanout}.ts`、`host/{runtime,referenceService,operatorService}.ts`、`index.ts`；实时引用装配与静态运行拓扑分离，检查超限由真人决定下一步。
- Client：Agent 卡片托盘、`AgentSlotPanel`、`InspectorEdgeSection`、`CanvasApp` 接线、展示卡读取及检查待办/执行详情；相关布局、菜单、样式和双语标签同步。
- 新增 `wire-refactor-step2{,-display,-slots,-ui,-checks,-runtime}.test.ts`；保留全部原测试并精确更新受影响 fixture 与兼容白名单。`scripts/native-smoke-cases.ts` 增强 Loadout 原生检查重试场景。路径除 scripts 外均相对 `packages/flowspace`。

### 关键取舍与回归收口

- 新建引用显式使用自然槽，历史缺省仍为 inject；卡片托盘和装配面板统一使用递归展开结果。Loadout 每层直接装配覆盖同来源同槽的嵌套项，任一路径只读即降为 read、撤销写工具，虚拟边 ID 与来源链保持稳定。
- display 的旧 `sourceNodeId` 确定性迁为真实 reference 入边，现有入边优先；fixed/pinned、自有截取与空字符串快照保留。Judge 的 AI 参考条件与主输入分离，确定性 check 不允许 AI Judge。
- 后续 Agent/Flow 步骤从当前文档解析实时引用与装备；运行接续拓扑、已捕获输入和历史输出保持冻结。显式结构化或文本快照（包括空字符串）优先，删除实时来源时拒绝读取旧运行图材料。
- 检查累计轮次达到上限立即进入 human-only awaiting，不再额外 steer、不释放接续令牌。真人 proceed/error/retry-check 分别正常完成、进入错误支路或用发布版 rc.3 `Agent.steer` 在同一 Run/Step 追加检查回合；恢复等待不重放任务。
- 首次完整 check 暴露的静态扇出列表回归已修复：执行时按实时文档计算当前列表并临时冻结，保留原测试全部场景。
- 首次 integration 在 portable 的 `checkWatchedContent` 发现保存前候选文件被误查旧 `state.doc`。修复为 `previewFile` 使用传入候选 source/target，关闭来源、目标、display/detail 及文件目标回退的实时查表；`reference()` 继续实时解析。新增两项回归覆盖未提交的新建/已修改文件、目标类型替换、数据预览、保存前扇出生成及删除运行期来源报错，污点继承保留。
- 原始 27 类节点、41 份配置与 5,417 对连线基线完整保留；只以显式白名单允许 display 输入和 condition/code/AI/human/random 共用 Judge 参考口的预期增量。

### 最终验证记录

- 所有已有文件修改前均备份，独立构建及 check 构建前均备份 lib。本次预览修复备份起点：`.backups/2026-11-26T17-13-18-046Z`；验收记录备份：`.backups/2026-11-26T17-30-28-242Z`。
- 独立 `pnpm build` 通过：`artifacts/wire-refactor/step2-preview-build.log`。
- 最终 `pnpm check`：完整构建、Host/Client 类型检查、**841/841** 单测，**0 失败、0 跳过、0 cancelled**。日志：`artifacts/wire-refactor/step2-accepted-check.log`。候选预览定向回归 21/21；此前 839/839 check 与 portable 失败日志留存，不替代最终验收。
- 完整 `pnpm test:integration` 退出码 **0**：initial **17/17**、restored **3/3**、portable **18/18**、native-smoke **11/11**，合计 **49/49**，**0 失败、0 跳过**。Python 实际执行；原生检查重试、Webhook 与进程消息均通过。日志：`artifacts/wire-refactor/step2-accepted-integration.log`。
- `git diff --check` 通过；132 个新增/改动文本文件 0 个 CRLF；六份受保护文件与主工作区 SHA-256 完全一致。完整记录：`artifacts/wire-refactor/step2-accepted-integrity.json`。未修改 ACL、沙箱策略、原生 DSH 包或受保护计划。

**当前状态：Step 0、Step 1、Step 2 已验收，进入 Step 3；随后闭环 Step 4，通过后停止；Step 5 不执行。**

## Step 3：已验收（2026-11-27，Asia/Shanghai）

### 改动文件

- Host：`host/packTools.ts`、`host/nodes/operations.ts`、`host/taintGuard.ts`、`host/edgeInspector.ts`、`index.ts`；内置 Terminal/Git 具名工具、单次审批与全类型载荷透视。
- Client：`client/wireCompatibility.ts`、`client/PayloadPeekPopover.tsx`、`client/sceneModel.ts`、`client/canvas/{edgeVisualState,wireCanvasPalette,useCanvasScene,wireStageScene}.ts`、`WireCanvasStage.tsx`、`layers/EdgeTagsLayer.tsx`、`CanvasDialogsHost.tsx`、`client/styles/{tokens,wires}.css`；保留 CanvasDialogsHost 原有未提交改动。
- 回归：新增 `test/wire-refactor-step3{,-visual,-payload}.test.ts`，更新 `test/multi-output.test.ts`；原生冒烟更新 `scripts/{mock-model.mjs,native-smoke-cases.ts}`。除 scripts 外路径均相对 `packages/flowspace`；构建产物位于 `packages/flowspace/lib`。

### 关键取舍

- 内置 exec-terminal / exec-git 复用 PackToolService 的稳定具名工具、Loadout 展开、直连覆盖、签名失效及只读降权撤销机制；非 fixed 参数进入 JSON Schema，审批前冻结参数、cwd、配置与 Git revision，单次审批后复核。移除泛化 flow_execute。
- 仅 inject 槽使用 pending/sent/updated/always；其余五槽为固定槽状态、Loadout 为静态双段虚线。error 接续口暗红/亮红，容器写权限及 tool/check/loadout 有短标。独立 messageLinks 使用青色，原生团队通信使用紫色双弧，帮助图例同步区分。
- X-Ray 显示六槽、变量真实值/作用域/版本、装备展开及只读降权、具名工具参数与审批策略、检查规则/通过条件；静态读取携带 target，保留显式空字符串快照；客户端远端刷新依赖涵盖装配变化。
- 原生工具集成曾因夹具在空闲会话外申请审批报 `approval.request() outside an open turn`；已改为模拟模型发起真实原生 Agent turn，验证 Terminal 输出 42、Git 成功、每次调用一次审批。遵循发布版 rc.3 的原生生命周期。

### 最终验证与客户端证据

- 定向组合 **57/57**：`artifacts/wire-refactor/step3-targeted-final.log`；原生工具专项：`artifacts/wire-refactor/step3-native-tool-regression.log`。
- 独立 `pnpm build`：`artifacts/wire-refactor/step3-final-build.log` / `.exit`（**0**）。
- 完整 `pnpm check`：构建、双端类型检查、**883/883** 单测，**0 失败、0 跳过、0 cancelled**；`artifacts/wire-refactor/step3-final-check.log` / `.exit`（**0**）。
- 完整 `pnpm test:integration`：initial **17/17**、restored **3/3**、portable **18/18**，加 native-smoke **11/11**，**38 + 11 = 49/49**，**0 失败、0 跳过**；`artifacts/wire-refactor/step3-accepted-integration.log` / `.exit`（**0**）。Python 和消息适配器冷启动均实际执行。
- 实际客户端截图：`output/playwright/wire-step3/{help,canvas,canvas-exchanges,xray-identity,xray-context,xray-inject,xray-skill,xray-tool,xray-check,xray-variable,xray-loadout,xray-file}.png`。真实 DOM/透视值记录：`artifacts/wire-refactor/step3-client-evidence.log`、`step3-canvas-states.log`。
- 续跑核查确认上述最终 build 后无源码/测试/scripts 改动，沿用结果。完整性：`artifacts/wire-refactor/step3-integrity.json`（148 个文本，0 CRLF，受保护文件 SHA-256 **6/6** 一致，diff check 通过）。追加本记录后再次核查并保存 `step3-accepted-integrity.json`。
- 本次记录修改前备份进度文档；未修改 ACL、沙箱策略、原生 DSH 包或受保护文件。

**当前状态：Step 0–3 已验收，进入 Step 4；Step 4 验收后停止，不执行 Step 5。**

## Step 4：已验收（2026-11-27，Asia/Shanghai）

### 改动文件

本阶段源码/测试清单见 `artifacts/wire-refactor/step4-changed-files.json`（49 项，路径相对工作树）。主要分组如下，除配置外路径相对 `packages/flowspace/src`：

- 事件契约与调度：`types.ts`、`core/{eventPolicy,eventRouter,scheduler,migrate,connect,document,documentPatch,i18n}.ts`、`core/nodes/{policy,variables,interactions}.ts`、`host/{storage,containers}.ts`。
- 单一触发器：`host/{triggerRuntime,builtinTriggers,operatorService,taintGuard}.ts`、`host/nodes/interactions.ts`、`index.ts`、`sdk/index.ts`。
- 客户端事件入口：`client/QuickCreateMenu.tsx`、`client/nodes/InteractionViews.tsx`、`client/canvas/{CanvasTopBar,layers/EdgeTagsLayer}.tsx`。
- 独立消息线：`client/CanvasApp.tsx`、`client/canvas/{messageLinkScene,useMessageLinks,wireStageScene}.ts`、`client/canvas/{MessageLinksLayer,WireCanvasStage,CanvasDialogsHost}.tsx`、`client/{sceneWires,wireRouting}.ts`、`client/surfaces/{MiniGraph,WelcomeStudio,WorkflowsSurface}.tsx`、`client/styles/surfaces.css`、`host/{directorService,teamRuntime}.ts`、`host/messages/tools.ts`。
- 回归：新建 `packages/flowspace/test/wire-refactor-step4{,-ui,-assign}.test.ts` 与共享 `trigger-fixture.ts`；更新 `builtin-protocol-compatibility.test.ts`、`baseline-scheduler.cases.ts`、`pack-policy.test.ts`，保留全部原场景。
- `packages/flowspace/tsconfig.client.json` 纳入新增纯 core 模块 `eventPolicy.ts`，未引入 `node:*`；构建产物在 `packages/flowspace/lib`。CanvasDialogsHost 原有改动保留。

### 关键取舍与批准增量

- event 只从有效 Run 的冻结图路由，运行外变量变化不在 Scheduler 创建 Run；Host 将其交给显式配置的统一 TriggerRuntime。容器提交后的回调保留 Run/Step 归属。
- EventPolicy.mode 仅作旧数据兼容；加载时按旧 mode 过滤有效 kinds 后移除该字段。运行期按 kinds 订阅和批处理，高频事件同时校验非模型目标与冷却；旁路 Flow 目标在发送/交付时均跳过。界面使用生命周期/高频两组九项勾选。
- note/board/file 增加状态出口；event 拖至空白推荐通知、赋值、条件判断、便签、看板、Agent，默认冷却 1000ms。
- 用户明确批准的附加增量：`flowspace/assign` 仅新增 `acceptsEvents: true`，保留 sideEffects，不开启 emitsStatusEvents。5,417 对兼容断言完整执行；容器状态出口与 `kind === "event" && target.flowType === "flowspace/assign" && source 具备 event/out` 分别使用显式白名单。两份原始 JSON 基线数据未改。
- 真实运行回归发现事件快照未继承步骤来源污点，已修复 EventRouter 及容器/变量回调的污点传递，事件与延迟批次也保留来源。通过真实 Scheduler → DshRuntime → VariableStore 验证同 Run 赋值、审批前零写入、批准后一次写入、拒绝后零写入及其他 Run 值隔离。
- TriggerService 已合并并移除独立一秒轮询；内置 launchpad/interval/cron/rrule/file/git/terminal/container/variable 与包 poll/webhook/manual/sample 共用 flowspace_triggers 收件箱、预分配 runId、去重、背压及七天清理。旧状态的计数、观察基线、nextAt 和冻结队列按持久迁移标记幂等导入。busy:skip 计数并丢弃；dailyLimit 尊重配置时区，默认本地时区。
- snapshot 仅输出 TriggerRuntime.list()；Operator 支持查看收件箱、按现有启动权限处理一项与经审批跳过；自定义外部触发器也显示顶栏总闸。
- messageLinks 复用正交避障、routingBoxes 与 WireWorker；实际绘制层及反向脉冲保留已算路径，手动 waypoints 保留。折叠端口按 (groupId,nodeId) 汇总 links/held，分开呈现。导演目录、增删改审计和 MiniGraph 模板预览补齐消息线；message_send 与原生团队 send_message 始终分离。

### 回归与客户端收口

- Step 4 专项 + 兼容 + Scheduler 基线定向组合 **44/44**，0 失败、0 跳过：`artifacts/wire-refactor/step4-final-targeted.log` / `.exit`。绘制投影补测 **7/7**：`step4-render-regression.log`；均被最终完整 check 覆盖。
- 首轮完整 check 为 910/911，唯一失配为旧基线要求运行外变量经 event 新建 Run；按计划更新该用例，同时保留总闸开/关、统一引擎创建一次、同 Run 事件不受总闸影响的断言。原失败日志保留：`step4-final-check.log`。
- 浏览器实测修复了“避障布局正确但绘制层重算曲线”的遗漏；之后完整重跑。真实 DSH 客户端已打开事件拖空白菜单、事件设置、消息画布和模板预览。
- 最终截图：`output/playwright/wire-step4/{canvas-final,event-menu,event-settings-final,template-message}.png`；截图哈希及操作记录索引：`artifacts/wire-refactor/step4-client-evidence.json`。实际 DOM 确认六项菜单、九项事件勾选、1 秒冷却、两个不同位置的分组成员端口和真实 held 计数。仅预览本地夹具；预览浏览器与本任务 Host 已关闭。

### 最终验收

- 在交付源码上按顺序执行，**三个退出码均为 0**：
  - 独立 `pnpm build`：`artifacts/wire-refactor/step4-delivery-build.log` / `.exit`。
  - 完整 `pnpm check`：构建、双端类型检查、**912/912** 单测，**0 失败、0 跳过、0 cancelled**；`artifacts/wire-refactor/step4-delivery-check.log` / `.exit`。
  - 完整 `pnpm test:integration`：initial **17/17**、restored **3/3**、portable **18/18**、native-smoke **11/11**，合计 **49/49**，**0 失败、0 跳过**；`artifacts/wire-refactor/step4-delivery-integration.log` / `.exit`。Python、Webhook、消息适配器冷启动和进程消息全部实际执行。
- 自动核验汇总：`artifacts/wire-refactor/step4-acceptance.json`；核验脚本：`verify-step4-acceptance.mjs`。交付源码清单 **161/161 SHA-256 一致**：`step4-delivery-source-manifest.json`。
- 完整性：`git diff --check` 通过，**173** 个新增/改动文本均为 LF（0 CRLF），六份受保护文件 SHA-256 **6/6 一致**；`artifacts/wire-refactor/step4-accepted-integrity.json`。本验收记录写入后再次运行完整性核验。
- 每次已有文件编辑前均运行备份脚本；构建前备份 lib。批准增量首次备份：`.backups/2026-11-27T09-22-50-233Z`。保持原工作树/分支；未新建工作树、重置、清理、提交、修改 ACL、沙箱策略、原生包或六份受保护文件；DSH 固定发布版 **0.2.2-rc.3**。

## Step 0–4 最终交付汇总（2026-11-27）

| 阶段 | 完整 check 单测 | 完整 integration | 交付 |
| --- | ---: | ---: | --- |
| Step 0 | 731/731 | 49/49 | 运行期、安全、人工审批与 UI 基础修复 |
| Step 1 | 766/766 | 49/49 | 连线迁移、合流载荷与 Agent error 接续 |
| Step 2 | 841/841 | 49/49 | 六槽、Loadout 权限、实时引用与检查超限 |
| Step 3 | 883/883 | 49/49 | 具名工具、四线视觉、真实 X-Ray 预览 |
| Step 4 | 912/912 | 49/49 | 同 Run 状态线、统一触发器、独立消息管道 |

各阶段最终验收均为零失败、零跳过；最终 build/check/integration 证据以 Step 4 delivery 日志为准。全部改动留在 `D:/Project/.worktrees/wire-architecture-refactor`、分支 `codex/wire-architecture-step0-4`，保留用户已有未提交内容。

**最终状态：Step 0–4 已逐阶段验收；按要求在 Step 4 完成后停止，未执行 Step 5。**

## Step 5：架构债清理（用户明确授权后续做，2026-11-27）

继续使用原工作树 `D:/Project/.worktrees/wire-architecture-refactor` 与原分支 `codex/wire-architecture-step0-4`。开工先执行 `git status --short`，再核对根目录与分支；没有重置、清理或提交。Step 4 的 delivery 源码清单 161/161 与已有验收一致。以下为子阶段记录，Step 5 尚未最终验收；最终 build/check/integration 在全部改动完成后执行。

### 5.1 统一待办：实现与定向验证通过

- 新增 `src/host/{pendingItems,nativePending}.ts`、`src/client/surfaces/PendingItemsView.tsx`；在共享 `types.ts` 定义必填 `pendingItems: PendingItem[]`，由 Host `snapshot()` 单一派生。人工审批、表单、选择、评分、审阅、执行审批、check 超限、确认/边界/Plan/循环令牌、原生审批和提问、预算/断点/watch、结构化输出补交、暂扣消息、触发器队列均覆盖。消息查询取全部有效 held，保留禁用管道的撤回入口，未与原生团队消息合并。
- `RunOverviewDock` 与 `ActivitySurface` 共享待办组件和操作，移除重复拼装；保留全部运行、产出、审计、回放操作，补具体 Run 跳转。同 Step 审批/表单阶段切换使用独立 React key，普通提案/hold/初值快照不打断编辑。`CanvasApp`、`CanvasChrome`、`CanvasTopBar`、`CanvasSidebar` 接入统一数量与入口。
- 原生审批通过发布版 rc.3 的被动 request waterfall 与 userQuestions projection 跟踪，继续使用原生 UI 回答。新增固定版本 devDependency `@deepseek-ai/dsh-user-questions@0.2.2-rc.3` 引入公开类型；锁文件仅追加对应 importer，未升级或编辑原生包。构建首次缺少 projection 类型声明的日志保留，修复后 build/typecheck 已过。
- 新增 `wire-refactor-step5-{host,ui}.test.ts`；旧手工快照补必填字段，原断言保留。最终 5.1 专项组合 **40/40**（含完整 5,417 对兼容断言测试）：`artifacts/wire-refactor/step5-1-complete-targeted.log/.exit=0`；Host 与受影响 UI 组合 **60/60**：`step5-1-host-ui-targeted.log/.exit=0`。阶段构建与双端类型检查：`step5-1-final-build`、`step5-1-final-typecheck`，均退出 0；随后顶栏计数修复由 5.2 build/typecheck 覆盖。
- 真实客户端完成表单提交（North harbour）、5 星评分（Clear bearing）、审阅提交和消息撤回，待办 4→0、3 份结果具体值正确；第二个预览验证顶栏/侧栏/两面板同源计数与底部表单提交、Run 跳转。截图位于 `output/playwright/wire-step5/pending-{activity,results,unified,dock,run-jump}.png`，同目录带时间戳 CLI 日志保留操作证据。

### 5.2 统一创建目录：实现与定向验证通过

- 新增 `src/client/nodeCreateCatalog.ts`，集中基本节点、控制 Agent、Plan Agent、Flow 描述符、自定义包、会话、团队与模板的顺序、分类、标题/描述、关键词和创建 selection。`QuickCreateMenu` 与 `useCanvasMenus` 统一消费，工具栏 + 复用可搜索菜单，Ctrl+K 使用相同执行器、取消 20 项截断；保留 @mention 与“询问已有导演”独立命令。
- 拖线菜单从共享目录派生接续/引用/事件变体，再执行端口兼容过滤；事件六推荐及 1000ms 冷却保持。扇出仍成对创建，不暴露孤立 merge-sort；group/detail 仍为上下文操作。`CanvasDialogsHost` 仅调整命令项 key 与证据 ID，保留原有未提交内容；未改 `useCanvasShortcuts`。
- 新增 `wire-refactor-step5-catalog.test.ts` 8 项行为回归；组合 **55/55**：`artifacts/wire-refactor/step5-2-targeted.log/.exit=0`。`step5-2-build` 与 `step5-2-typecheck` 退出码均为 **0**。真实浏览器三入口显示相同的 **53** 项目录、顺序一致：`output/playwright/wire-step5/catalog-{toolbar,command,context}.png`，DOM ID 清单在同目录操作日志。

**当前状态：5.1、5.2 定向闭环完成，推进 5.3；未将 Step 5 记为最终验收。**

### 5.3 统一手势：实现与定向验证通过

- 新增 `client/canvas/pointerTracker.ts`，普通连线、独立消息线、waypoint、移动/缩放共用一份指针 owner；取消旧交互后再初始化新状态，保留 pointerId、末帧提交、Escape/pointercancel/blur/unmount 收尾。同步 owner/epoch 阻止过期 hover RAF 恢复；修复未拔线时取消仍选择旧边的问题。
- 消息几何/Worker 迁入无交互状态的 `useMessageWireScene.ts`，保留正交避障、40 条 Worker 阈值、手动拐点与折叠端口。helpers/types 移入 `messageLinkScene`/`canvasTypes`；`CanvasApp`、World、卡片和端口组件统一接 gestures。旧 `useMessageLinks.ts` 已备份后删除并清全部引用。原生团队消息仍独立。
- 首轮真实浏览器发现 `requestAnimationFrame` 被作为环境对象方法调用，产生 `Illegal invocation`；已改为保留原生 receiver 的包装，新增默认环境敏感回归。首次失败证据保留为 `output/playwright/wire-step5/gesture-debug.png` 及 CLI console 日志。
- 最终专项 **60/60**（新增 13 项，保留原 message/performance/Step 4/UI 断言），`artifacts/wire-refactor/step5-3-browserfix-targeted.log/.exit=0`；最终构建/类型检查 `step5-3-ready-build`、`step5-3-ready-typecheck`，退出码均为 0。
- 真实浏览器完成消息线取消→普通接续成功→消息线成功→普通线取消，零拖拽/悬停残留；成功连接各持久化一次，取消没有写入。截图 `output/playwright/wire-step5/gesture-{message-drag,connected}.png`；可复现脚本 `verify-gestures.js`；持久结果 `artifacts/wire-refactor/step5-3-gesture-persistence.json`。自定义包目录也已在真实客户端按 flowType 搜索验证，截图 `catalog-custom.png`。

**当前状态：5.1–5.3 定向与真实客户端验证完成，进入 5.4；Step 5 完整门禁待全部源码收口后执行。**

### 5.4 Host 债务：实现与定向验证通过

- `DocumentService.persist()` 为 `director_batches`、`control_audit`、`watches` 增加初始化序列化缓存；只写新增/变化项、只删删除/裁剪项，成功操作后更新缓存，失败可重试。保持原有批次/审计保留数与状态更新。
- `PackService.invokeFace()` 保留每次一次单包哈希核验，运行状态通过 `HostCatalog.updatePackRuntime()` 发布，准备/运行/异常/退出/熔断不再重复发现扫描。显式 reload、文件监听、信任与 dev 路径继续完整校验；保留 widgets、代码变化输出降信、权限扩张冻结、准备后取消与 active identity 检查。成功污点留给上层消费，失败清理。真实进程测试发现重复 shutdown 的 EPIPE，已让 active close 共享 Promise、发现刷新及 dispose 等待关闭，未用 reset 或跳过测试规避。
- `DirectorService.applyRevertToDocument()` 按元素状态、before/after/current 核对每条普通边与消息线；移除整批删边和全局过滤。被用户复用的节点及父组保留；恢复旧边须有端点，恢复节点须有最终有效父组，同批父子恢复顺序无关。撤回失败仍恢复文档、状态及审计。
- `draft()` 沿用 Scheduler 串行队列，加入可选节点级 expectedDraft/expectedRevision 与 `DraftResult`；通过统一 persist 更新 docRevision/draftRevs。旧请求在入队时捕获基准，文档写失败回滚内存修订；stale 整图保存保留 Host 最新稿，客户端按已确认值串行提交，清空立即入队，后续本地编辑与冲突旧基准通过三方合并保留。`@Remote` 更新后已先 build 再 typecheck；没有给整份文档增加粗粒度拒绝逻辑。
- 新增 `wire-refactor-step5-{persistence,packs,director}.test.ts`。分别 **27/27**、**64/64**、**42/42**（含既有回归），日志 `artifacts/wire-refactor/step5-4-{persistence-final,packs-targeted,director-accepted}.log`，退出均 0。全 Step 5 与兼容专项组合 **81/81**：`step5-combined-targeted.log/.exit=0`。
- 实际原生会话编辑器快速“输入→清空→新输入”，Host 保存 `Draft after clear`、docRevision 18；证据 `output/playwright/wire-step5/native-draft.png`、`artifacts/wire-refactor/step5-4-client-draft.json`。最终预览 console 为 0 errors / 0 warnings；任务预览 Host 和浏览器已关闭。

**当前状态：5.1–5.4 实现完成；最终 build 及 check（988/988）已通过，完整 integration 正在执行，尚未宣称 Step 5 最终验收。**

## Step 5 最终验收：已通过（2026-11-27，Asia/Shanghai）

### 交付文件与证据

- 本阶段清单：`artifacts/wire-refactor/step5-changed-files.json`，**65** 项（包括新增/修改/删除的源码、测试、包依赖与文档，不含生成 lib）。生成产物由最终构建更新；`docs/ai-index.md` 同步指向统一待办、目录、手势和草稿模块。
- 共新增 **76** 项测试，由 912 增至 988；分别覆盖全类型待办、目录与动作一致性、互斥手势、增量写入计数、真实包扫描/重载/清理、精确撤回和草稿并发。兼容测试文件及两份原始 JSON 基线均未改变，原 **5,417** 对断言与 Step 0–4 显式白名单完整保留。
- 真实 DSH 客户端验证采用 Playwright，11 张交付截图及操作证据见 `artifacts/wire-refactor/step5-client-evidence.json` 与 `output/playwright/wire-step5/`；包括统一待办/提交结果/运行跳转、三处完整创建目录/自定义包、普通与消息连线成功及取消、原生输入框连续草稿。已关闭任务预览浏览器与 Host。

### 最终完整门禁

以下均在冻结的最终源码上按顺序执行，**三个退出码均为 0**：

| 门禁 | 实测结果 | 日志与退出码 |
| --- | --- | --- |
| `pnpm build` | Host、Client、SDK、Typert 生成成功 | `artifacts/wire-refactor/step5-delivery-build.log` / `.exit` |
| `pnpm check` | 全量构建、双端类型检查、**988/988** 单测；0 失败、0 cancelled、0 跳过 | `artifacts/wire-refactor/step5-delivery-check.log` / `.exit` |
| `pnpm test:integration` | initial **17/17**、restored **3/3**、portable **18/18**、native-smoke **11/11**，合计 **49/49**；0 失败、0 跳过 | `artifacts/wire-refactor/step5-delivery-integration.log` / `.exit` |

Python、Webhook、具名 Terminal/Git、污点审批、消息适配器冷重启、Loadout 超限检查/同 Step retry 和常驻进程消息均实际执行。最终集成环境：`.local/integration-1795781734749-60872`，三阶段结果文件与退出码已逐一核对。

- 自动汇总：`artifacts/wire-refactor/step5-acceptance.json`；验证器 `verify-step5-acceptance.mjs`。最终源码/测试/scripts/config 清单 **487/487 SHA-256 一致**：`step5-delivery-source-manifest.json`。
- 完整性：`git diff --check` 通过；**209** 个新增/改动文本文件全部 LF（0 CRLF）；六份受保护文件与 Step 4 验收 SHA-256 及原工作区均 **6/6 一致**。证据 `step5-accepted-integrity.json`，本记录写入后再次核验。
- 特别保护：`useCanvasShortcuts.ts` 与 Step 4 完全相同；`CanvasDialogsHost.tsx` 在原未提交内容上只改命令项 key 并新增 data-command-id。准确差异及哈希记录于 `step5-preserved-ui.json`。
- 每次已有文件修改/删除前均备份，最终 build 与 check 的构建前均备份 lib；依赖追加固定发布版 `0.2.2-rc.3` 类型包，无原生包源码、ACL 或沙箱策略修改。原工作树/分支保留，未重置、清理、丢弃或提交现有改动。

## Step 0–5 最终交付汇总（2026-11-27）

| 阶段 | 完整 check | 完整 integration | 最终交付 |
| --- | ---: | ---: | --- |
| Step 0 | 731/731 | 49/49 | 运行期、安全与人工审批基础修复 |
| Step 1 | 766/766 | 49/49 | 无损连线迁移、合流载荷与 error 接续 |
| Step 2 | 841/841 | 49/49 | 六槽、Loadout 权限、实时引用、候选预览与超限检查 |
| Step 3 | 883/883 | 49/49 | 具名工具、四线视觉与真实 X-Ray |
| Step 4 | 912/912 | 49/49 | 同 Run 状态路由、统一触发器与独立消息管道 |
| Step 5 | **988/988** | **49/49** | 统一待办/目录/手势，增量持久化、单次包校验、精确撤回与草稿并发保护 |

各阶段最终门禁均零失败、零跳过。最新交付依据为 **Step 5 delivery** 日志、源码清单与验收 JSON；历史失败和修复过程日志保留，不替代最终结果。全部改动留在 `D:/Project/.worktrees/wire-architecture-refactor`、分支 `codex/wire-architecture-step0-4`，等待用户统一审查提交。

**最终状态：Step 0–5 已完成验收。本次按明确授权完成 Step 5 后停止；没有自行 git commit。**

## Step 0–5 审查收尾与合回（2026-11-27，Asia/Shanghai）

本节接续上方阶段交付记录。用户已授权完成审查修复、提交并快进合回 `master`，并明确要求将原有四份设计文档、`snapshotFeed.ts`、`snapshot-feed.test.ts` 六个未跟踪文件一并纳入提交。

### 审查修复

- Fanout 引用输出拖线及插入使用固定 `ref` 输入口；手势卸载取消不再重入 `flushSync`。
- DocumentService 仅在文档写盘成功后推进内存版本；PackService 失败的 read Promise 立即退出缓存，允许重试。
- Operator inspect 按视图构建详情，避免无关运行错误污染读取；watch payload、看板及卡片读取、alreadyMatched watch 快照补齐污点传递与内容包装。
- Director 撤回补齐消息线修订；触发器处理无效时区、有界 catch-up 及单触发器异常隔离；NativePending 无实际删除时不再广播。
- 收尾修复看板简化 mock 缺少 `entries` 的兼容，并保持原返回结构；审查回归按卡片 ID 验证不可信内容包装及 clean 卡片保留，WatchService 使用真实 actor/policy/visible 参数签名。
- Scheduler 的 reference 边继续按执行时实时文档解析；continuation/event 使用冻结运行图，未改变既定设计。

### Worktree 完整验收

| 门禁 | 实测结果 | 证据 |
| --- | --- | --- |
| 审查相关定向测试 | **42/42**，0 fail / 0 skip | `artifacts/wire-refactor/review-handoff-targeted.log` / `.exit` |
| `pnpm check` | 构建、双端类型检查、**992/992** 单测；0 fail / 0 cancelled / 0 skip | `artifacts/wire-refactor/review-handoff-check.log` / `.exit` |
| `pnpm test:integration` | initial **17/17**、restored **3/3**、portable **18/18**、native **11/11**，合计 **49/49**；0 fail / 0 skip | `artifacts/wire-refactor/review-handoff-integration.log` / `.exit` |

- 集成环境 `.local/integration-1795789008699-41608`，三阶段结果与原生报告已核对；Python 与其他原生用例均实际执行。
- 验收汇总 `artifacts/wire-refactor/review-handoff-acceptance.json`；源码、测试、配置及构建产物共 **500** 份 SHA-256 清单见 `review-handoff-tested-manifest.json`。
- `git diff --check` 通过，**210** 个新增/改动文本文件全部 LF；全部 **482** 份源码/测试/scripts 文本无 CRLF。客户端 tsconfig 实际加载的 **211** 份项目源码无 `node:*` 引入。
- `builtin-protocol-compatibility.test.ts` 保持接手时 SHA-256；两份原始 JSON 基线与 `deab1c5` 字节相同，未删除、注释或跳过测试。
- 六个原有未跟踪文件 SHA-256 与主仓库全部一致；三处原有 UI 源码修改逐行核对保留。正式 `packages/flowspace/src/client/nodes/InteractionViews.tsx` 完整保留。
- 收尾源码编辑前备份 `.backups/2026-11-27T14-12-01-365Z`；构建前备份 lib。主仓库全部 **171** 个现有合回目标备份于 `.backups/2026-11-27T14-19-07-676Z`，原始脏文件另有 `.backups/2026-11-27T14-16-55-587Z`。
- 实现提交 `a8ac1dc` 共 **211** 项，已用 `git merge --ff-only codex/wire-architecture-step0-4` 合回 master；`.backups/`、`artifacts/`、`output/`、`.local/` 等产物均排除。

### master 合回复验

- 主仓库原有 4 个已跟踪修改和 7 个未跟踪文件额外留存于 stash `263d6f718f81206aef05f6bf2f573d225af5a2a9`（`wire-refactor-pre-merge-2026-11-27`），未自动 pop 或删除；六个需交付文件已纳入提交，根目录 0 字节 `InteractionViews.tsx` 已移出工作区，正式节点视图保持完整。
- `pnpm install --prefer-offline --frozen-lockfile` 成功，`dsh-user-questions` 为 `0.2.2-rc.3`，锁文件和包清单未改变。
- 暂存检查清理了 `builtinTriggers.ts` 与本记录末尾各一个多余空行；master 重建同步 `lib/index.js.map` 的内嵌源码。仅该源码末尾空白变化，运行时代码与接口不变。
- master `pnpm check` **992/992**，0 fail / 0 cancelled / 0 skip；证据 `artifacts/wire-refactor/review-master-check.log` / `.exit`。
- 首次 master integration 在 portable 阶段复现 `SetNamedSecurityInfoW Win32 5`，沙箱未能给 workspace 授权，终端命令未执行。原始失败记录保留为 `review-master-integration-acl-failure.log` / `.exit`。
- 仅对主仓库 `.local` 添加当前用户 `DESKTOP-P7JN2K9/the_snowpear` 的可继承 FullControl，已确认测试 workspace 获得继承权限；原 ACL SDDL 记录于 `review-master-local-acl.json`。未修改 DSH 安装包或沙箱策略。修复后从头重跑完整 `pnpm test:integration`。
- 最终 master `pnpm test:integration` **49/49**：initial **17/17**、restored **3/3**、portable **18/18**、native **11/11**，0 fail / 0 skip，退出码 0。Python、Webhook、污点审批、具名工具和常驻进程消息均实际执行；环境 `.local/integration-1795790312665-47516`。
- 最终证据为主仓库 `artifacts/wire-refactor/review-master-integration.log` / `.exit` 与 `review-master-acceptance.json`；失败日志单独保留，不替代最终结果。原工作树验收证据也已复制到主仓库同目录。
- master 源码、测试、配置与提交清单完全匹配；重建产物仅 `lib/index.js.map` 的 `builtinTriggers.ts` 内嵌源码少一个末尾空行，随本次验收记录同步。全部源码 LF、客户端无 `node:*`、兼容测试及原始 JSON 基线不变、六个原有文件 SHA-256 一致。

**收尾状态：Step 0–5 与审查修复已提交并合回 master；worktree 与 master 完整门禁均通过（992/992 单测、49/49 集成，零失败、零跳过）。备份和原始 stash 保留，未推送远端。**
