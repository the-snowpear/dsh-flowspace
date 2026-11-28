# FlowSpace AI 项目索引

FlowSpace 是 DeepSeek Harness（DSH）Web 的持久化 Agent 画布插件。Agent 卡片绑定原生会话，画布组织任务、上下文和连线，Host 负责推进工作流。插件包名为 `dsh-flowspace`，目标环境是已发布的 DSH `0.2.2-rc.3`。开发环境使用 Node.js `>=24.9.0` 和 `pnpm@11.21.0`。 [工作区清单](../package.json) · [插件清单](../packages/flowspace/package.json)

接手任务时先读仓库约定，按下表定位源码和测试。编辑前查看 `git status --short`，保留工作区里的其他修改。当前行为以源码和测试为准，设计稿和阶段计划用于查询需求与取舍。 [仓库约定](../AGENTS.md)

## 执行与数据边界

- **Host 启动和调度。** `FlowspaceService` 注册 Typert `@Remote` 接口及节点执行器。画布启动经 `FlowClient.start` 到 `FlowspaceService.start`，再交给 `Scheduler`。`DshRuntime` 接入原生 Session，Host 把 DSH 事件交回调度器。输入校验放在负责执行的 Host 边界。 [Host 入口](../packages/flowspace/src/index.ts) · [调度器](../packages/flowspace/src/core/scheduler.ts) · [DSH 适配](../packages/flowspace/src/host/runtime.ts)
- **Client 发起请求和渲染。** Web 插件通过 DSH slots 挂载画布，并用 `conversation.content` 嵌入原生对话和审批。`FlowClient` 通过 `follow` 订阅 `FlowspaceSnapshot`，画布用快照展示运行进度。 [Web 入口](../packages/flowspace/src/client/index.tsx) · [Client 桥接](../packages/flowspace/src/client/bridge.ts)
- **画布与运行分别保存。** `FlowspaceDocument` 记录可编辑节点、连线、视口、草稿等数据，`FlowspaceRun` 记录运行图、步骤和令牌。撤销和重做只作用于画布编辑，重启恢复由 `Scheduler.recover` 处理。`flowspaceDomain` 声明 `documents`、`runs`、`templates`、`snapshots` 和其他持久化表。 [共享类型](../packages/flowspace/src/types.ts) · [存储与校验](../packages/flowspace/src/host/storage.ts)
- **连线按用途查找。** `reference` 提供上下文，`continuation` 按触发策略推进工作流，`event` 传递运行和容器等事件。原生消息线展示 DSH Agent 之间的通信。上下文模式在类型中使用 `conclusion`、`session`、`fork`。 [端口与连线规则](../packages/flowspace/src/core/connect.ts) · [原生消息线](../packages/flowspace/src/client/sceneWires.ts)

## 按任务找源码和测试

| 任务 | 源码入口与搜索词 | 相关测试 |
| --- | --- | --- |
| 启动范围、并行汇合、循环、确认、重试和恢复 | [graph.ts](../packages/flowspace/src/core/graph.ts) 的 `launchPlan`， [scheduler.ts](../packages/flowspace/src/core/scheduler.ts) 的 `start`、`release`、`rerunFailed`、`recover` | [scheduler.test.ts](../packages/flowspace/test/scheduler.test.ts) |
| 会话绑定、原生聊天触发、引用胶囊、分叉 | [Host 入口](../packages/flowspace/src/index.ts) 的 `bind`、`prepareReferences` 和 `agent/` 事件监听， [runtime.ts](../packages/flowspace/src/host/runtime.ts) 的 `ensure`、`reference`、`capture`， [bridge.ts](../packages/flowspace/src/client/bridge.ts) 的 `watchDraft` | [agent-slots.test.ts](../packages/flowspace/test/agent-slots.test.ts) · [taint-security.test.ts](../packages/flowspace/test/taint-security.test.ts) · [原生冒烟](../scripts/integration.ts) |
| 新增节点、修改端口或配置、判断分支 | [节点描述与注册表](../packages/flowspace/src/core/nodes/) 的 `NodeDescriptor`、`flowType`、`portsOf`， [connect.ts](../packages/flowspace/src/core/connect.ts) 的 `canConnect`， [Host 执行器](../packages/flowspace/src/host/nodes/)， [视图映射](../packages/flowspace/src/client/nodes/index.ts) 的 `viewOf` | [connect-protocol.test.ts](../packages/flowspace/test/connect-protocol.test.ts) · [migrate.test.ts](../packages/flowspace/test/migrate.test.ts) · [flow-nodes.test.ts](../packages/flowspace/test/flow-nodes.test.ts) |
| 画布编辑、节点摆放、分组与剪贴板 | [CanvasApp.tsx](../packages/flowspace/src/client/CanvasApp.tsx) 的 `edit`， [geometry.ts](../packages/flowspace/src/client/geometry.ts)， [canvasLayout.ts](../packages/flowspace/src/client/canvasLayout.ts) 的 `arrangeCanvas`， [subgraphs.ts](../packages/flowspace/src/client/subgraphs.ts) | [canvas-layout-ops.test.ts](../packages/flowspace/test/canvas-layout-ops.test.ts) · [canvas-gestures-catalog.test.ts](../packages/flowspace/test/canvas-gestures-catalog.test.ts) |
| 连线路由、缩放与大画布性能 | [interactionStore.ts](../packages/flowspace/src/client/canvas/interactionStore.ts)、[WireCanvasStage.tsx](../packages/flowspace/src/client/canvas/WireCanvasStage.tsx)、[wireImageCache.ts](../packages/flowspace/src/client/canvas/wireImageCache.ts)、[wireStageScene.ts](../packages/flowspace/src/client/canvas/wireStageScene.ts)、[TemporaryWireLayer.tsx](../packages/flowspace/src/client/canvas/TemporaryWireLayer.tsx)、[wireFlowMesh.ts](../packages/flowspace/src/client/wireFlowMesh.ts)、[useWirePointer.ts](../packages/flowspace/src/client/canvas/useWirePointer.ts)、[画布渲染层](../packages/flowspace/src/client/canvas/layers/)、[wireRouting.ts](../packages/flowspace/src/client/wireRouting.ts)、[sceneWires.ts](../packages/flowspace/src/client/sceneWires.ts)、[sceneModel.ts](../packages/flowspace/src/client/sceneModel.ts)、[cameraFrame.ts](../packages/flowspace/src/client/cameraFrame.ts)、[wireWorker.ts](../packages/flowspace/src/client/wireWorker.ts)、[wireRouting.worker.ts](../packages/flowspace/src/client/wireRouting.worker.ts) | [wire-routing.test.ts](../packages/flowspace/test/wire-routing.test.ts) · [canvas-performance.test.ts](../packages/flowspace/test/canvas-performance.test.ts) · [浏览器性能脚本](../scripts/canvas-perf.mjs) |
| 低缩放概览、DOM 交接与原生保活 | [OverviewCardAtlas.ts](../packages/flowspace/src/client/canvas/OverviewCardAtlas.ts) 的持久分页图集、[OverviewCanvasLayer.tsx](../packages/flowspace/src/client/canvas/OverviewCanvasLayer.tsx) 的固定视口绘制、[overviewScene.ts](../packages/flowspace/src/client/canvas/overviewScene.ts) 的视觉与几何快照、[CanvasPointerDispatcher.ts](../packages/flowspace/src/client/canvas/CanvasPointerDispatcher.ts) 的命中优先级、[OverviewActiveOverlay.tsx](../packages/flowspace/src/client/canvas/OverviewActiveOverlay.tsx) 的操作浮条与键盘代理、[useOverviewMounts.ts](../packages/flowspace/src/client/canvas/useOverviewMounts.ts) 的可取消分批挂载、[ViewportCard.tsx](../packages/flowspace/src/client/canvas/ViewportCard.tsx) 的隐藏会话及滚动保留 | [canvas-performance.test.ts](../packages/flowspace/test/canvas-performance.test.ts) · [overview-stage / lodDragSample / native-large](../scripts/canvas-interactions.mjs) |
| 卡片、主题、双语与动效 | [节点和卡片组件](../packages/flowspace/src/client/nodes/)， [i18n.ts](../packages/flowspace/src/client/i18n.ts)， [样式入口](../packages/flowspace/src/client/style.css) 与 [主题变量](../packages/flowspace/src/client/styles/tokens.css) | `pnpm dev:mock` 目视确认 · [按需浏览器交互验证](../scripts/canvas-interactions.mjs) |
| 结构化产出、数据变换、预览与文件刷新 | [flowEmit.ts](../packages/flowspace/src/host/flowEmit.ts) 的 `flow_emit`， [数据节点描述](../packages/flowspace/src/core/nodes/data/)， [Host 执行器](../packages/flowspace/src/host/nodes/data.ts)， [dataPreview.ts](../packages/flowspace/src/host/dataPreview.ts)， [dataFileWatch.ts](../packages/flowspace/src/host/dataFileWatch.ts)， [内容落盘](../packages/flowspace/src/host/content.ts) | [content-emission.test.ts](../packages/flowspace/test/content-emission.test.ts) · [data-transforms.test.ts](../packages/flowspace/test/data-transforms.test.ts) · [data-preview.test.ts](../packages/flowspace/test/data-preview.test.ts) |
| 扇出母版、泳道、合并分拣与恢复 | [fanout.ts](../packages/flowspace/src/core/fanout.ts) 的 `reconcileFanout` 处理画布泳道， [runFanout.ts](../packages/flowspace/src/core/runFanout.ts) 的 `FanoutExecution` 处理运行批次， [fanoutDrafts.ts](../packages/flowspace/src/host/fanoutDrafts.ts) 处理 Host 草稿同步 | [fanout.test.ts](../packages/flowspace/test/fanout.test.ts) · [原生冒烟](../scripts/integration.ts) |
| 看板、便签、文件容器及变量 | [board.ts](../packages/flowspace/src/core/board.ts) 的条目和引用， [containers.ts](../packages/flowspace/src/host/containers.ts) 的授权、投递与回滚， [variables.ts](../packages/flowspace/src/host/variables.ts) 的读写与作用域 | [board.test.ts](../packages/flowspace/test/board.test.ts) · [taint-security.test.ts](../packages/flowspace/test/taint-security.test.ts) · [原生冒烟](../scripts/integration.ts) |
| 人工输入、触发器、通知、Git 和终端执行 | [交互执行器](../packages/flowspace/src/host/nodes/interactions.ts) 的 `humanExecutor`，统一 [TriggerRuntime](../packages/flowspace/src/host/triggerRuntime.ts)， [operations.ts](../packages/flowspace/src/host/nodes/operations.ts) 的 `OperationService` | [trigger-runtime.test.ts](../packages/flowspace/test/trigger-runtime.test.ts) · [flow-nodes.test.ts](../packages/flowspace/test/flow-nodes.test.ts) · [pack-tools-policy.test.ts](../packages/flowspace/test/pack-tools-policy.test.ts) |
| 运行回放、断点、预算与战报 | [PlayViews.tsx](../packages/flowspace/src/client/nodes/PlayViews.tsx) 的 `replayAt`， [scheduler.ts](../packages/flowspace/src/core/scheduler.ts) 的 `debugStep`， [budget.ts](../packages/flowspace/src/core/budget.ts) 的 `budgetHit`， [play.ts](../packages/flowspace/src/host/nodes/play.ts) 的 `buildReport` | [scheduler.test.ts](../packages/flowspace/test/scheduler.test.ts) · [operator-watch.test.ts](../packages/flowspace/test/operator-watch.test.ts) · `pnpm dev:mock` 查看回放 |
| 团队角色、编制、派活与成员状态 | [teamAssets.ts](../packages/flowspace/src/host/teamAssets.ts)、[teamRuntime.ts](../packages/flowspace/src/host/teamRuntime.ts)、[teamDelegate.ts](../packages/flowspace/src/host/teamDelegate.ts) 的 `team_delegate`， [TeamCanvas.tsx](../packages/flowspace/src/client/TeamCanvas.tsx) | [team.test.ts](../packages/flowspace/test/team.test.ts) · [原生冒烟](../scripts/integration.ts) |
| Agent 控制与编排、代答提案、流程放行、看板与导演增量编辑 | [directorService.ts](../packages/flowspace/src/host/directorService.ts)、[operatorService.ts](../packages/flowspace/src/host/operatorService.ts)、[controlPolicy.ts](../packages/flowspace/src/core/controlPolicy.ts)、[documentPatch.ts](../packages/flowspace/src/core/documentPatch.ts)、[watchService.ts](../packages/flowspace/src/host/watchService.ts)；客户端入口见 [ActivitySurface.tsx](../packages/flowspace/src/client/surfaces/ActivitySurface.tsx)、[HumanApproval.tsx](../packages/flowspace/src/client/nodes/judge/HumanApproval.tsx) | [director.test.ts](../packages/flowspace/test/director.test.ts) · [operator-watch.test.ts](../packages/flowspace/test/operator-watch.test.ts) · [pending-persistence.test.ts](../packages/flowspace/test/pending-persistence.test.ts) |
| 工作流模板、导入导出与画布快照 | [templates.ts](../packages/flowspace/src/client/templates.ts) 的 `captureTemplate`、`instantiateTemplate`、`synchronizeTemplate`、`buildSnapshot`， [Host 入口](../packages/flowspace/src/index.ts) 的 `importWorkflow`、`restoreSnapshot` | [content-emission.test.ts](../packages/flowspace/test/content-emission.test.ts) · [migrate.test.ts](../packages/flowspace/test/migrate.test.ts) |
| 项目骨架、分支、worktree、Changes 和终端卡片 | [structure.ts](../packages/flowspace/src/client/structure.ts) 的 `buildDerivedStructure` 和 `resolveDraftAffiliation`， [ToolNodeViews.tsx](../packages/flowspace/src/client/ToolNodeViews.tsx)， [git.ts](../packages/flowspace/src/host/git.ts)， [Host 入口](../packages/flowspace/src/index.ts) 的 `projectStructures`、`sessionChanges`、`readTerminalScreen` | [canvas-layout-ops.test.ts](../packages/flowspace/test/canvas-layout-ops.test.ts) · [git-service.heavy.test.ts](../packages/flowspace/test/heavy/git-service.heavy.test.ts) |
| 独立消息线、去重投递、冷重启确认 | [消息服务与原生适配器](../packages/flowspace/src/host/messages/) | [messages.test.ts](../packages/flowspace/test/messages.test.ts) · [原生冒烟](../scripts/integration.ts) |
| 节点包清单、端口、信任和沙箱 | [Host 包服务](../packages/flowspace/src/host/packs/) · [SDK](../packages/flowspace/src/sdk/index.ts) | [packs-catalog.test.ts](../packages/flowspace/test/packs-catalog.test.ts) · [pack-tools-policy.test.ts](../packages/flowspace/test/pack-tools-policy.test.ts) · [sandbox-runner.test.ts](../packages/flowspace/test/sandbox-runner.test.ts) |
| Node、Python、进程句柄与熔断 | [ProcessSupervisor](../packages/flowspace/src/host/packs/processSupervisor.ts) · [Python 引导](../packages/flowspace/python/py_runner.py) | [node-runner.heavy.test.ts](../packages/flowspace/test/heavy/node-runner.heavy.test.ts) · [python-runner.heavy.test.ts](../packages/flowspace/test/heavy/python-runner.heavy.test.ts) · [pack-process.heavy.test.ts](../packages/flowspace/test/heavy/pack-process.heavy.test.ts) · [进程冒烟](../scripts/smoke-process.ts) |

新增 `kind: "flow"` 节点时，从带命名空间的 `flowType` 查起，沿描述、Host 执行器和 `viewOf` 检查配置与端口是否一致。改动持久化字段时一起核对共享类型、`documentSchema`、`checkDocument` 以及模板和快照。 [节点契约](../packages/flowspace/src/core/nodes/types.ts) · [存储与迁移](../packages/flowspace/src/host/storage.ts)

## 开发与验证

人工待办由 Host [pendingItems.ts](../packages/flowspace/src/host/pendingItems.ts) 单一派生为 `snapshot.pendingItems`，原生审批/提问来源见 [nativePending.ts](../packages/flowspace/src/host/nativePending.ts)。底部面板与运行记录共用 [PendingItemsView.tsx](../packages/flowspace/src/client/surfaces/PendingItemsView.tsx)。工具栏、命令面板与拖线菜单共用 [nodeCreateCatalog.ts](../packages/flowspace/src/client/nodeCreateCatalog.ts)。文档增量持久化与草稿并发保护在 [DocumentService](../packages/flowspace/src/host/documentService.ts)，客户端确认值串行提交及三方合并在 [draftPersistence.ts](../packages/flowspace/src/client/draftPersistence.ts)。对应回归见 [pending-persistence.test.ts](../packages/flowspace/test/pending-persistence.test.ts) · [director.test.ts](../packages/flowspace/test/director.test.ts) · [canvas-gestures-catalog.test.ts](../packages/flowspace/test/canvas-gestures-catalog.test.ts)。

| 命令 | 用途 |
| --- | --- |
| `pnpm install` | 按工作区锁文件安装依赖。 |
| `pnpm dev:mock` | 启动默认端口为 `3191` 的隔离沙盒，使用真实 DSH Host 和确定性模型夹具。可在 Git Bash 运行 `./flowspace.sh museum`，或在 PowerShell 运行 `.\flowspace.cmd museum`，打开预置的博物馆画布。 |
| `pnpm check` 或 `pnpm check:fast` | 日常门禁。先增量构建，再并行执行 Host/Client 类型检查和快速单测。UI 样式在 `pnpm dev:mock` 中目视确认。 |
| `pnpm build` / `pnpm build:full` | 常规构建校验契约及生成物指纹。完整构建强制重新生成 Typert、SDK 声明及许可证。 |
| `pnpm typecheck` | 两个独立增量缓存并行检查 Host 和 Client。可分别运行 `typecheck:host`、`typecheck:client`。 |
| `pnpm test` | 分片运行 24 个快速领域文件。单文件用 `node scripts/test-runner.mjs packages/flowspace/test/scheduler.test.ts`。 |
| `pnpm test:heavy` / `pnpm test:all` | 前者独立运行 4 个真实子进程文件，修改 Runner 或 HostGitService 时使用。后者依次运行 fast 和 heavy。 |
| `pnpm check:full` | 强制完整构建，然后执行双端类型检查和两层单测。 |
| `pnpm test:smoke` 或 `pnpm test:integration` | DSH 胶水、调度核心改动和阶段合入前执行。两个真实 rc.3 Host 进程共享一个临时 profile，验证首次运行、冷恢复、消息源与原生请求不重放。 |
| `pnpm test:smoke:process` | 发版时验证 Python 包与 Node 常驻进程消息。缺少 Python 3.10+ 时仅跳过 Python 用例。 |
| `pnpm pack:plugin` 后运行 `node scripts/package-smoke.mjs` | 从实际 tarball 验证 SDK、Host 和生成的 Remote 接口。冒烟成功后回收沙盒，失败保留现场。 |
| `pnpm test:real` 或 `pnpm test:team:real` | 使用已配置的真实模型验证工作流或团队，会产生模型用量。 |

`packages/flowspace/lib/` 中的 Host、Web 和 Typert 文件由构建生成。改 Remote 接口时编辑声明 `@Remote` 的 Host 源码，更新 Client 桥接，并运行构建。开发沙盒和构建工具文件位于 `.local/`，包和部分验证报告输出到 `artifacts/`。 [构建实现](../scripts/compiler.mjs) · [沙盒实现](../scripts/environment.mjs)

## 设计与验收文档

- 安装、沙盒入口和操作示例见项目 README。 [README](../README.md) · [English README](../README.en.md)
- 产品意图和交互规格见设计规范，原生 DSH API 的版本约束和取舍见能力映射与决策台账。 [设计规范](design.md) · [DSH 能力映射](capabilities.md) · [产品决策](product-decisions.md)
- 扩展节点、控制流和数据流的需求与阶段方案见扩展文档。 [扩展设计](canvas-extensions.md) · [实施计划](plan-canvas-extensions.md) · [P2](plan-canvas-extensions-p2.md) · [P3–P6](plan-canvas-extensions-p3-p6.md)
- 大画布渲染架构升级与性能优化方案见性能实施计划。 [画布性能架构计划](plan-canvas-performance-architecture.md)
- 历史验收、浏览器证据及性能复现方法见验证记录。 [验证记录](verification.md)

## 可扩展节点包、Agent 插槽与消息线

- 节点包协议、清单与端口：`src/sdk/index.ts`、`src/core/nodes/catalog.ts`、`portTemplates.ts`；内置端口和连线契约见 [connect-protocol.test.ts](../packages/flowspace/test/connect-protocol.test.ts)。
- Host 扫描和信任：`src/host/packs/packScanner.ts`、`trustStore.ts`、`packService.ts`；沙箱 `sandboxRunner.ts`，进程 `processSupervisor.ts`、`nodeRunner.ts`、`pythonRunner.ts`、`handleStore.ts`。Python引导在 `python/py_runner.py`，构建输出 `lib/sdk.*`、`lib/sandbox-worker.js`、`lib/node-pack-runner.js`。
- Agent身份/背景/技能/收尾：`src/host/agentSlots.ts`、`slotSources.ts`、`promptPreview.ts`；装备包展开 `src/core/agentSlots.ts`。
- 消息线：文档使用独立 `messageLinks`；Host独立域 `flowspace_messages`，源码 `src/host/messages/`；客户端手势统一在 `canvas/useCanvasGestures.ts` / `pointerTracker.ts`，几何与 Worker 派生在 `useMessageWireScene.ts` / `messageLinkScene.ts`，检查器在 `surfaces/InspectorMessageLinkSection.tsx`。与 DSH 原生团队消息保持独立。
- 外部连接和触发器：`src/host/connections.ts`、`triggerRuntime.ts`，运行态独立域 `flowspace_triggers`；凭据留在原生 Credentials Grant。
- 不可信内容保护：`src/core/untrusted.ts`、`src/host/taintGuard.ts`、`executionGate.ts`，网络边界 `src/host/packs/http.ts`。
- 双层沙箱微件：`src/client/nodes/SandboxWidgetView.tsx`、`widgetProtocol.ts`、`widgetPool.ts`；独立浏览器验证 `scripts/widget-security.mjs`。
- 分阶段验收、已知原生限制和本地证据：[实施记录](node-packs-progress.md)。
