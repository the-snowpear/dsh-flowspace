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

## 阶段 B　节点包作者体验（2026-11-28）

基线 `a2220f7`，开工时 `feat/architecture-followup` 状态干净。修改前已在隔离 worktree 的 `.backups/` 归档基线。

| 项目 | 实现及验收 |
| --- | --- |
| B1 作者指南 | [作者指南](pack-authoring.md)覆盖首次创建与运行、完整清单字段、12 个面、端口与类型、表单、连接、触发投递、微件、信任、进程与排错。唯一可运行代码块逐字取自测试通过的最小示例，37 个仓库内链接已逐个检查。 |
| B2 UI 与 CLI | [生成器](../packages/flowspace/src/host/packs/scaffold.ts)与[三套模板](../packages/flowspace/scaffolds/)为 [CLI](../scripts/pack-new.mjs) 和 `createPack` 共用。Host 只接受已注册工作区，排他创建目标目录，拒绝非法 ID、目录冲突和路径穿越。面板显示目标工作区和目录，创建后定位到权限审阅。新模板与已知生成内容逐文件匹配时建议开发模式；首次信任仍由 `PackTrustStore` 写入冻结哈希，用户可取消勾选，扩权后重新审阅。 |
| B3 示例与门禁 | [最小步骤](../examples/packs/minimal-step/)与 [Gmail](../examples/packs/gmail/)都有可独立运行的测试。Gmail 的收信、搜索和回复共用用户提供客户端的 PKCE 连接。`packs-catalog.test.ts` 实际加载示例/模板自测，`pack-tools-policy.test.ts` 用 QuickJS、真实 `Connections`、本地假 HTTP 服务和 `TriggerRuntime` 串起七项契约。另测采样和两个工具。均随现有 `pnpm check` 执行。 |
| B4 扫描警告 | `templates`、`commands`、`locales`、`agentStrategies` 每个非空项生成一条警告，空项和缺省项无告警。扫描结果经 `PackService` 和 `HostCatalog` 的摘要透传到包详情。测试确认清单内容、激活状态和全部四条消息；浏览器实测中文、英文显示。 |

### 指南核对发现的文档/代码差异清单

| 早期草案或声明 | 本版实测与代码口径 |
| --- | --- |
| `plan-node-protocol.md` 的单节点 `type/kind/config/needs` 与入口直接导出 `run` | 包用 `id` 和 SemVer，节点在 `contributes.nodes` 下，节点版本是正整数。入口按 `flowType` 导出，各面接收 request，`run` 返回具名 `outputs`。 |
| `role: "flow"`、`when.path`、代码 `define`、自动出错口 | 当前模板为 `fixed/each/grow`，使用 `continuation/reference/event`、`when.field` 与 `typeCases`。自定义包声明自己的出口，代码定义端口、`write`、`stream` 属于后续阶段。 |
| `ctx.connection.get`、`ctx.llm.ask`、连接声明的平铺 `authorize/token/scopes/client` | 实装为 `ctx.connection.fetch`、`ctx.llm.complete`。OAuth 字段嵌套在 `oauth2` 下，端点名为 `authorizeUrl/tokenUrl`；节点选账号 ID，令牌存原生 DSH Grant。匿名 HTTP 与连接响应的可用字段有差别，指南分别列出。 |
| 早期起点草案提出关闭总闸即停止轮询，启用后可选择回补、跳过或询问 | 已启用的外部轮询仍可收件，总闸控制自动派发。`poll` 返回一页事件及游标，`webhook` 无游标，`manual/sample` 返回单事件或 `null`。去重窗口为最近 7 天、最多 500 条已派发记录及当前收件箱。 |
| SDK 的 `PackReadContext` 和 `dedicatedProcess` 字段 | Host 还拦截 `read` 的 `vars.set` 与 `files.write`；进程监管器实际按包复用进程。`model/file` 字段提示也不保证出现专属选择器；转换器发布元数据，需放置转换节点。 |
| 早期“开发模式手动开启”与阶段 B 的“默认开启” | 新脚手架首次审阅时预选开发模式，显式信任后生效。任意拷入的包继续执行现有审阅流程；已编辑的模板可在审阅时手动选中。 |

### 从零走查

1. 从 Git Bash 运行 `pnpm pack:new --workspace .local/pack-walk --template sandbox-step --id minimal-step --title Greeting`，自带 JS 测试 1/1 通过。从 PowerShell 新建 `python-process`，`python -B test_nodes.py` 1/1 通过。
2. 在真实 rc.3 Host 注册 worktree 内的临时工作区。CLI 包扫描为 `untrusted`，首次审阅默认勾选开发模式；确认后目录出现 `minimal-step/step`。在实际画布文档放两个 `Greeting` 实例，用 `out → in` 接续，依次配置前缀，启动第一个节点，完成两步，输出 `Result:   Hi world`。
3. 将生成入口替换为最小示例，修改清单描述。监听器自动更新目录版本、保留信任；再次启动相同画布，两步完成，输出 `Result: Hi world`。两次运行之间没有手动重扫。
4. 首次 `dev:mock` 浏览器走查选中了 DSH 在用户文档目录注册的默认工作区。发现后逐文件核对生成内容，清理临时包、本次生成的 SDK 联接及 `.flowspace` 目录。随后显式注册并核对 worktree 内的工作区，重新通过浏览器创建 Python 包。非法 ID 阻止提交，创建后审阅开发模式，编辑清单后中英文警告可见，真实 Python 画布步骤输出 `Python: world`。捕获的页面异常为 0。
5. 已清理走查生成的三个工作区包目录。门禁日志在隔离 worktree 的 `.local/pack-{check,smoke,heavy,gmail}.log`；创建与警告界面的目视记录在 `output/playwright/pack-create.png` 和 `output/playwright/pack-warnings.png`。这些均为本机验收资料。

### 门禁结果

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `pnpm build` | 0 | 生成 Host、Client、Typert Remote 和 SDK，先于类型检查执行。 |
| `pnpm check` | 0 | Host/Client 类型检查通过；24 个快速测试文件，385 通过，0 失败，0 跳过。 |
| `node --test examples/packs/minimal-step/self.test.mjs examples/packs/gmail/self.test.mjs` | 0 | 2 通过，0 失败，0 跳过。 |
| `node --import tsx --test --test-isolation=none --test-name-pattern="Gmail inbox" packages/flowspace/test/pack-tools-policy.test.ts` | 0 | 9 通过（1 个父测试、8 个子测试），0 失败，0 跳过。覆盖首次基线、翻页和写入失败重试、401 刷新、429 退避耗尽、404 gap、越域拒绝、重复 ID，以及试拉/搜索/回复。 |
| `pnpm test:smoke` | 0 | `initial`、`restored` 两阶段通过，11 条 PASS，0 失败，0 跳过，103.768 秒。 |
| `pnpm test:heavy` | 0 | 4 个文件，19 通过，0 失败，0 跳过。 |
| `pnpm --dir packages/flowspace pack --pack-destination ../../.local/pack-archive` | 0 | 实际 tarball 含三套模板全部 9 个文件。 |
| `git diff --check` 与 `git diff --cached --check` | 0 | 空白错误 0，提交文本均为 LF，锁文件差异 0。 |

## 阶段 C　组合节点与内联脚本（2026-11-28）

隔离分支 `feat/architecture-followup` 从干净的阶段 B 提交 `3ecb4f7` 开始。编辑前将基线归档为 `.backups/stage-c-baseline-3ecb4f7.zip`。

**C1。**「存为节点」保留选区，在用户或已注册工作区的 `composites/<id>/<version>.json` 排他发布新版本。Host 清理不可移植字段并归档冻结版本。目录只提供最新版供新建，画布实例的 `flowType` 包含版本。已有实例可以继续使用旧端口和参数，显式升级通过一次画布编辑迁移兼容参数并处理失效连线。调度器在私有运行图中展开子图和嵌套映射，保留内部 ID、实例归属与标题路径。内部引用、容器投递、范围、环限和失败步骤重试使用这张运行图。[选择与升级](../packages/flowspace/src/core/composites.ts) · [版本存储](../packages/flowspace/src/host/compositeService.ts) · [Host 展开](../packages/flowspace/src/host/expandComposites.ts)

**C2。** `flowspace/script` 提供动态端口、卡片代码编辑与检查器权限表单。Host 在独立 `script_grants` 表保存代码与规范化权限的 SHA-256 指纹。审批入口校验所审阅的指纹，普通画布编辑不能写入授权。运行中未授权的请求进入真人待办。脚本与沙箱包共用 QuickJS worker 池、能力桥、输入解包、输出校验和污点标记。导出的包带原始模块、入口适配、权限清单及 QuickJS 离线自测，首次启用需要审阅。状态和账号从新包的独立作用域开始。[脚本与授权](../packages/flowspace/src/host/packs/scriptService.ts) · [执行与导出](../packages/flowspace/src/host/packs/packService.ts) · [作者指南](pack-authoring.md)

### 验证结果

| 门禁 | 退出码 | 结果 |
| --- | ---: | --- |
| `pnpm build:full`、`pnpm build` | 0 | 完整重建 Typert Remote、Host、SDK 与客户端，再通过日常构建。 |
| `pnpm check` | 0 | Host/Client 类型检查通过。24 个快速测试文件，392 通过，0 失败，0 跳过。 |
| `pnpm test:smoke` | 0 | 已发布 rc.3 的 initial、restored 两阶段通过，11 条 PASS，0 失败。 |
| `pnpm test:heavy` | 0 | 4 个真实进程测试文件，19 通过，0 失败，0 跳过。 |
| 导出目录的 `node --test self.test.mjs` | 0 | 1/1 通过。在 QuickJS 内链接真实入口，并以固定输入验证入口适配与上下文契约。 |
| `pnpm dev:mock` 与浏览器走查 | 130（完成后主动停止） | 两轮真实 Host 走查，页面未捕获异常与控制台错误均为 0。 |
| `git diff --check`、暂存区检查 | 0 | 提交文本为 LF，`pnpm-lock.yaml` 无差异。 |

### 浏览器走查

1. 从分组检查器保存 v1，确认原分组与子节点仍在。从目录放置一个实例，撤销后实例消失，重做后恢复。将提升参数从 `hello` 改为 `Locked v1`，实测撤销、重做分别恢复这两个值。
2. 发布移除该参数的 v2。原实例继续显示 v1，运行时间线显示 `Studio greeting › Greeting source` 和 `Locked v1`。显式升级后撤销，原参数值恢复；重做后回到 v2。
3. 重启 Host 后从磁盘新增 v3。检查器自动提示升级。同一实例先按 v2 运行得到 `hello`，显式升级后运行得到 `Disk v3`。
4. 在脚本检查器编辑代码并申请变量读取，保存、确认并运行。随后从卡片修改代码，再运行时进入统一待办，人工批准后继续。冷启动保留了相同代码的有效授权。在面板审阅导出包的变量读取权限，启用并放置包节点，产出与原脚本相同的 `Studio output`。
5. 两轮均核对过实际注册的 worktree 内工作区。已停止 `3237` 端口的服务，逐文件核对并删除两个导出包和含三个版本的组合目录。记录在 `.local/stage-c-{build,check,smoke,heavy,standalone}.log`，走查截图在 `output/playwright/stage-c-export.png`。
