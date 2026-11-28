# 执行提示词：线与运行模型收口、节点包作者体验、组合与脚本节点、内置节点协议化

> 直接把本文件整份交给执行者。所有设计决定已由用户在 2026-11-28 拍板，见第一节；执行中如发现与这些决定冲突、或需要新的产品决定，**停下来报告，不要自行取舍**。

---

## 零、开工前

1. 先读：`AGENTS.md`、`docs/ai-index.md`、本文件，再读背景文档 `docs/architecture-review.md`（第四、七、十节）、`docs/plan-node-protocol.md`、`docs/research-custom-nodes.md`（第三、四、五、八节）。
2. **前置条件**：主工作区当时有一批未提交的测试裁剪改动（见 `docs/plan-test-slimming.md`）。运行 `git status --short`，若这批改动仍未提交，**不要开工**，先报告用户。确认已提交后，从最新 `master` 新建 worktree 和分支工作，不在主工作区直接改。
3. 环境红线：目标是已发布的 `@deepseek-ai/dsh@0.2.2-rc.3`；不改 `node_modules/@deepseek-ai/*`、ACL、沙箱策略；不意外改动 `pnpm-lock.yaml`；文本统一 LF；Windows 跨 worktree 的 `node_modules` 联接损坏时按 `AGENTS.md` 处理。
4. 验证按 `AGENTS.md` 当前规定：日常 `pnpm check`；改调度器、运行时、消息、插槽、触发器后加跑 `pnpm test:smoke`；改进程包运行器后加跑 `pnpm test:heavy`；界面改动用 `pnpm dev:mock` 目视检查。
5. 测试组织按 `AGENTS.md`：回归写进对应领域测试文件，**不要**新建 `step*`、`stage*`、`followup*` 之类按阶段命名的测试文件；测行为和契约，不写源码正则、样式像素或 HTML 快照断言。
6. 所有存储格式变化都必须在加载边界（`src/core/migrate.ts` 及其接入点）做**确定性、幂等、无损**迁移，覆盖主文档、模板、快照和持久化的 `run.graph`。旧画布打开后行为不变，除非本文件明确要求改变。
7. 分四个阶段 A → B → C → D 顺序推进。每阶段结束：跑完门禁、把结果（命令、通过数、日志位置）追加到 `docs/architecture-followup-progress.md`、单独提交一次。不推送远端。用户可以在任一阶段后叫停。
8. 修改 `src/index.ts` 的 `@Remote` 接口或共享类型后先 `pnpm build` 再 typecheck；新增双端共享文件要加入 `packages/flowspace/tsconfig.client.json`，且不得引用 `node:*`。

---

## 一、已拍板的决定

| # | 问题 | 决定 |
| --- | --- | --- |
| 1 | 卡片"启动 Agent"是否带下游 | **继续带下游**（保持设计 3.6）；另加"只跑这一个" |
| 2 | 运行走到选区/分组边界 | **干净结束**并写运行备注，需要时手动从边界继续；不再停下等放行 |
| 3 | 同一对节点同向既有接续线又有事件线 | **连线时拒绝**；旧存档加载时给诊断提示，不删线 |
| 4 | 分叉 | **从接续线挪到目标 Agent 的"会话来源"设置**；接续线内容只剩"结论 / 会话记录" |
| 5 | 循环轮数上限 | **改成整个环一个值**，环上显示"第 n / N 轮"徽标并在那里修改 |
| 6 | 新建菜单 | **按类合并近义节点**，存储里的 `flowType` 不变 |
| 7 | 范围 | 本文件 A–D 四个阶段全部要做 |

---

## 阶段 A：线与运行模型收口

### A1 节点运行方式合并为一个字段
- 现状：`participation`（global / manual / paused / bypassed）、`nativeTrigger`、`rerun`、每条入边的 `trigger`、`planMode`，加全局 `nativeChatTriggers` 与自动触发总闸，共同决定节点跑不跑。
- 节点级合并为 `runMode: "auto" | "confirm" | "bypass" | "off"`，迁移映射：`global→auto`、`manual→confirm`、`bypassed→bypass`、`paused→off`。语义与原值完全一致（`confirm` 即原 `manual`：输入到达后进入待办等确认）。
- 边上的 `trigger: "confirm"` 保留为唯一的边级关卡。`nativeTrigger`、`rerun`、`planMode` 与两个全局开关不合并，但在检查器里收进"高级"并配一句说明，且全部纳入 A4 的解释。
- 所有读 `participation` 的地方（调度器、事件路由、导演补丁、Operator、界面）改读 `runMode`；导演的 `node_catalog` / `DocumentPatchOp` 同步。

### A2 提示词字段收成两个
- 现状：`task`、`draft`、`continuationPrompt`、`lastSubmittedTask` 四个字段，调度器 `scheduler.ts` 约 1972–1990 行按嵌套条件取值；`core/document.ts:355` 会在首次绑定后把 `task` 复制成 `continuationPrompt`；卡片和检查器显示的框不一致。
- 改为：**常驻指令** `instruction`（被上游触发时使用）与**本次消息** `draft`（手动发送时使用，发送后清空）。`lastSubmittedTask` 只作只读历史，不再作为可编辑字段出现。
- 迁移必须保证：已有画布被上游触发时**实际发出的提示词不变**。`instruction = continuationPrompt ?? task`；若 `task` 与 `continuationPrompt` 不同且节点尚未绑定会话，把 `task` 放入本次消息草稿。删除自动复制逻辑。卡片、检查器、导演补丁统一只用这两个字段。

### A3 启动动词
- 保留"启动"带下游。新增 `StartRequest.kind: "only"`（只跑这一个，不推进下游令牌，结果正常记录）。"跑到这里"已有 `to-node`，在卡片菜单、右键、检查器、命令面板统一露出。
- 现在"启动"（`single`）与"从此节点向下游运行"（`from-node`）差别只在是否补取上游已有结论。核实这一点后，**合并为同一行为**（启动时也补取上游已完成结论），界面只保留"启动"一个入口；若核实发现差异不止于此，停下报告。
- 最终入口：启动（带下游）/ 只跑这一个 / 跑到这里；范围：选区、分组、全局。

### A4 "为什么没跑"
- Host 新增 `@Remote explainNode(nodeId)`，返回结构化原因列表：运行方式为停用/旁路、等待哪些入边、边级确认、Plan 未退出、循环上限、断点、预算、总闸关闭、上游被跳过、上游出错、不在本次范围内等。数据来源与统一待办 `PendingItem` 同一套派生，不另写判断。
- 卡片在节点未运行或等待时显示一行原因，点击展开完整列表。

### A5 范围边界干净结束
- 走到 `hardBoundaryScope` 边界的令牌不再挂起：本次运行正常结束，并在运行记录写备注"在 X 处到达范围边界，可从这里继续"。`PendingItem` 的 `gate: "boundary"` 与相关界面状态移除。
- 已持久化、仍挂在边界上的旧令牌，加载时按新规则结束并写同样的备注。

### A6 分叉挪到会话来源
- 目标 Agent 新增 `sessionOrigin`：新会话（默认）或"从某节点分叉"。接续线 `mode` 只剩 `conclusion | session`。
- 迁移：`mode: "fork"` 的接续线改为 `conclusion`，目标节点写入 `sessionOrigin = { fork: 源节点 }`。分叉的执行行为、只允许未绑定草稿的限制、每个目标最多一个分叉来源，全部保持。
- 检查器里分叉设置出现在目标 Agent 上，不再出现在线上。

### A7 循环上限改为环级
- 现状：每条边有 `maxRounds`，检查器通过 `cycleEdgesOf` 同步整环，运行期取环内最小值。
- 改为文档级环配置：以强连通分量的稳定键（如排序后的节点 ID）保存 `maxRounds`；环被拆开或合并时按"取最小值"确定新值。边上去掉 `maxRounds`。迁移取环内最小值，非环边的值丢弃。
- 画布在环上显示"第 n / N 轮"徽标，点击修改；"+1 轮"放行作用于整环（沿用现有整环放行逻辑）。

### A8 接续与事件同对拒绝
- `canConnect` 拒绝：已有 A→B 接续时再建 A→B 事件，反之亦然，给出明确原因文案。反向（B→A）不受影响。
- 旧存档加载时出现这种组合，生成 `GraphDiagnostic` 提示，保留原线。

### A9 边结构按种类拆分，删除旧分支
- `FlowEdge` 改为按 `kind` 区分的联合类型：接续线（`trigger: "auto" | "confirm"`、`mode`、`emitMode`、`delivery`、`logic`、`waypoints` 等）、引用线（`slot*`、`permission`、`ask`、`readOnlyOverride`、`snapshot*`、`sentVersion` 等）、事件线（`event`）。各种类不再携带对它无意义的字段（例如引用线不再有 `trigger: "off"`、`maxRounds`）。
- 加载边界剥离无关字段，Host 校验拒绝新写入的无关字段。
- 迁移代码只留在 `migrate.ts`。其余所有 `edge.kind === "continuation" && edge.trigger === "off"` 判断全部删除（当前出现在 `agentSlots.ts`、`scheduler.ts`、`referenceService.ts`、`preview.ts`、`documentPatch.ts`、`directorService.ts`、`storage.ts`、`emission.ts`、`eventRouter.ts`、`operations.ts`、`wireCanvasPalette.ts`、`nodeCreateCatalog.ts`、`useCanvasActions.ts` 等处，以 `rg 'trigger === "off"|trigger: "off"'` 为准）。

### A10 连线规则表
- 把 `core/connect.ts` 里对内置 `kind`（便签、看板、文件、展示、Git、Changes、终端、Agent、角色、装备包、分组、详情）的特判，改为与 Flow 节点描述符同一格式的端口与能力声明；`connectionPort`、`canConnect`、拉线菜单候选、检查器选项都从这张表推导。
- 现有连线兼容基线测试的结果必须保持一致，仅允许本文件明确改变的项（A6、A8）以显式白名单列出。

### A11 待办由 Host 给出操作
- `PendingItem` 增加 `actions: { id; label; primary? }[]`，Host 新增统一的 `resolvePending(itemId, actionId, payload?)`。放行、+1 轮、批准、拒绝、跳过、撤回等全部经由它。
- 界面（顶栏、侧栏、卡片、连线标签、底部面板、运行记录页）只渲染 Host 给的操作，不再按 `kind` 自行判断。人工表单这类需要输入的，`payload` 走现有校验。

### A12 新建菜单合并
- 在 `client/nodeCreateCatalog.ts` 合并四组：判断（条件 / 代码 / AI / 随机）、人工（选择 / 表单 / 打分 / 审阅）、取列表（拆分 / 提取 / 解析）、列表变换（映射 / 过滤 / 排序 / 去重）。菜单里每组一项，创建后在卡片和检查器里切换子类型；搜索子类型名仍能直接命中并创建对应子类型。
- 切换子类型要在 `flowType` 之间迁移兼容的配置，丢失的配置项明确提示。存储不变。

**阶段 A 验收**：每项都有对应领域文件里的回归测试（迁移前后行为对照、拒绝原因、解释内容、环级上限、待办操作）；`pnpm check`、`pnpm test:smoke` 全绿；`dev:mock` 目视检查卡片、检查器、环徽标、待办和菜单。另外更新 `docs/architecture-review.md` 第七、十节的完成状态。

---

## 阶段 B：节点包作者指南与脚手架

### B1 作者指南 `docs/pack-authoring.md`
- 以**当前代码为准**（`src/sdk/index.ts`、`src/core/nodes/catalog.ts` 的清单校验、`src/host/packs/*`），不要照抄计划文档；与代码不一致处以代码为准并在进度记录里列出。
- 内容：五分钟上手；`pack.json` 全部字段；每个面的签名、何时被调用、返回什么；端口模板（固定、each、grow、when、typeCases、泛型）；自定义类型、句柄、转换器；配置 Schema 与表单元信息；权限与 `ctx` 能力；外部连接（OAuth / API key，令牌由 Host 代签）；触发器 poll / webhook 与投递契约（去重、游标、gap）；微件 iframe；信任与开发模式；Node / Python 进程包；用录制响应写测试；常见报错排查。
- 指南里出现的每段代码，都必须来自 B3 中真实存在且被测试覆盖的示例包。

### B2 脚手架
- 包管理面板加"新建节点包"，以及等价的命令 `pnpm pack:new`，两者共用同一套模板代码：在 `<workspace>/.flowspace/packs/<id>/` 生成可直接运行的包并默认开启开发模式。模板至少三种：沙箱步骤节点、沙箱轮询触发器、Python 进程包。
- 生成的包带一个可运行的自带用例。

### B3 示例包 `examples/packs/`
- 至少两个：一个最小步骤节点；一个真实外部服务的 **Gmail** 包（收信轮询触发器 + 回复工具 + 搜索工具），客户端凭据由用户自己填写，仓库内不得有任何密钥。
- 测试只用录制响应或假服务器，不连真实账号。覆盖：首次启用只看之后的邮件、翻页、令牌刷新、429 退避、游标失效标记 gap、未声明域名被拒、重复投递不开第二次运行。
- 示例包纳入现有测试门禁。

### B4 被静默忽略的贡献点
- `contributes.templates`、`commands`、`locales`、`agentStrategies` 目前能通过校验但没有代码读取。阶段 D3 会实现前三个；在此之前，扫描时给出"暂不支持，已忽略"的警告并显示在包管理面板。

**阶段 B 验收**：按指南从零走一遍（脚手架新建 → 修改 → 开发模式热重载 → 在画布上使用），把过程记录进进度文档；`pnpm check` 全绿，示例包测试通过。

---

## 阶段 C：组合节点与脚本节点

### C1 组合节点（"存为节点"）
- 选中一组节点 → "存为节点"：选择对外暴露的端口与要提升的参数，命名后保存为一个可复用类型（工作区 `.flowspace/` 或用户目录，规则与节点包扫描位置一致），出现在新建目录里。
- 画布上的实例是单个节点。运行开始时由调度器展开进 `run.graph`（生成稳定的内部 ID），污点、审批、执行审批、等待、事件和运行记录对内部节点照常生效；运行记录能看到内部步骤。
- 定义更新后，已有实例锁定原版本，提供显式"升级到新版本"。
- 第一版只允许包含 Flow 节点和资源节点；Agent、团队、触发器暂不允许放入，选中时说明原因。这条限制写进作者指南。

### C2 脚本节点
- 新增脚本节点：卡片里直接写 JS，运行在现有 QuickJS 沙箱，面与 `ctx` 契约与沙箱包的 `run` 面完全一致；输入输出端口由一份简单配置声明。
- 默认无任何权限；`llm`、`http` 等需要显式授予，审批与节点包相同；代码改动后重新确认。污点照常传播。
- 提供"升级为节点包"：导出成带 `pack.json` 与入口文件的包目录，导出后可直接被扫描并信任。

**阶段 C 验收**：组合节点的保存、实例化、展开运行、版本锁定、撤销重做；脚本节点的运行、权限拒绝、超时、导出为包后行为一致。`pnpm check`、`pnpm test:smoke` 全绿。

---

## 阶段 D：内置节点协议化与执行语义

### D1 去掉 `flowspace/*` 特判
- 开工时先统计 `src` 下 `"flowspace/<名>"` 字面量的数量与文件数（2026-11-28 为 120 处、47 个文件），完成后再统计，写进进度记录。
- 调度器（人工节点前缀判断、累积、通知、扇出输入等）、插槽规则（`core/agentSlots.ts` 的静态数据节点名单、检查槽白名单、默认槽规则）、`host/pendingItems.ts` 的人工类型映射等，改为读描述符里的能力声明。
- 目标：除节点自身定义文件和扇出、合并分拣等结构节点外，不再出现这类字面量。
- 安全的能力同时开放给节点包，例如节点包可以声明为人工关卡（复用现有人工等待与 `PendingItem`）、可声明静态可读以进入背景槽。

### D2 节点包执行语义
按以下优先级实现，每项都同时更新作者指南和示例：
1. `fingerprint`：配置与输入不变时复用上次结果。
2. `needs`：惰性输入，只等待真正需要的输入。
3. 流式 `run`：可多次产出与报告进度，与现有 `emitMode: "stream"` 对齐。
4. `onConnect`：连线时由 Host 在沙箱内调用，可否决并给出原因，界面显示原因。
5. `onConfigChange` 与代码定义端口 `define(config, edges)`：在 Host 沙箱内求值，结果经目录下发浏览器；浏览器不执行包代码。
6. `expand`：返回子图，复用 C1 的展开机制。
7. `write` 面与 `stream` 面。

这一节工作量大，可以拆成多次提交；做到哪一项，进度记录写清楚剩余项。

### D3 贡献点补齐
- 实现 `contributes.locales`（包内文案多语言）、`templates`（包自带工作流模板，出现在模板目录）、`commands`（进入命令面板，调用包的 `actions` 面）。
- `agentStrategies` 本次不做，保留 B4 的警告。

**阶段 D 验收**：字面量统计前后对比；每项执行语义有回归测试；改动进程包运行器时跑 `pnpm test:heavy`；`pnpm check`、`pnpm test:smoke` 全绿。

---

## 交付

- 每阶段一次提交，进度与证据在 `docs/architecture-followup-progress.md`。
- 同步更新 `docs/ai-index.md` 指向新增模块。
- 不推送远端；全部完成后汇报：各阶段提交、门禁结果、与本文件不一致或未完成的项。
