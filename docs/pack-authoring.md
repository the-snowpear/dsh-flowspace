# FlowSpace 节点包作者指南

一个节点包由静态 `pack.json` 和入口模块组成。Host 扫描清单、处理信任并执行节点，画布从目录读取配置表单和端口。本指南对应 DSH `0.2.2-rc.5`、FlowSpace 节点包协议 `1`。[SDK 类型](../packages/flowspace/src/sdk/index.ts) · [清单校验器](../packages/flowspace/src/core/nodes/catalog.ts)

## 五分钟做一个文本节点

### 在画布上保存组合节点

选中多个节点，在选区检查器或命令面板点击「存为节点」。也可以从分组检查器保存整个组。在对话框填写 ID、显示名和描述，选择注册工作区或用户目录。勾选要公开的接续、引用和事件端口，为其填写外部名称。边界连线与尚未连接的内部端口都会列为候选。在「提升参数」勾选需要让实例作者编辑的字段，例如常量的 `value` 或便签的 `text`。保存后，原节点和连线留在画布上。从新建目录搜索显示名即可放置单节点实例。

第一版支持非触发器 Flow 节点和独立资源，包括便签、看板、文件和展示节点。选中分组会递归检查成员。Agent、团队、触发器、绑定会话的工具卡片及缺少配对的扇出不能封装。任何端点落在选区中的消息线（包括停用线、组内线与跨组选区边界的线）也暂不支持封装；预览与 Host 保存都会明确拒绝并提示先移除相关消息线，不会静默丢弃。其他拒绝消息会列出节点名称和原因。可移植快照清理会话标识、账号选择和已有执行授权，保留不可信来源标记。

工作区定义位于 `.flowspace/composites/<id>/<version>.json`，用户定义位于 `<DSH_HOME>/flowspace/composites/<id>/<version>.json`。在相同位置再次保存该 ID 会发布下一个整数版本。实例锁定版本，运行时由 Host 展开为内部步骤。运行记录用「实例 › 内部步骤」显示状态与输出。检查器中的「升级到新版本」迁移兼容参数，并提示失效的参数、端口或连线；一次撤销可以一并恢复旧版本、参数和连线。[组合定义与升级](../packages/flowspace/src/core/composites.ts) · [Host 展开](../packages/flowspace/src/host/expandComposites.ts)

### 在画布上编写脚本并导出

新建「脚本」得到独立的 `flowspace/script` 节点。卡片内可以编辑 JavaScript 并保存，检查器还可以修改端口 ID、类型和标签，配置超时及权限。默认 `in`、`out` 都是文本端口，`inputs`、`outputs` 也支持 `list`、`record`、`signal`、`file`、`any`。端口 ID 在本节点内唯一。代码可导出具名 `run`、默认函数或带 `run` 方法的默认对象。`run(request, ctx)` 的输入、具名输出、分支和上下文与下文的沙箱 `run` 面一致。默认脚本在没有输入时输出 `Hello`。`flowspace/code` 继续用于判断分支。

脚本默认权限为 `{}`。需要模型、匿名 HTTP、变量或文件时，在检查器声明 `llm`、`hosts`、`vars` 或 `files`，保存并点击「确认权限并启用」。也可以启动后在统一待办中查看代码和权限，再批准或拒绝。Host 将确认绑定到节点、代码和规范化权限声明。改动代码或权限会触发重新审阅。带污点输入、HTTP 返回值及不可信变量会标记输出，下游副作用仍受执行审批约束。超时可设置为 1–30000 毫秒，QuickJS 同步 CPU 片和内存限制同样生效。

选择「升级为节点包」后，核对工作区路径，填写新包 ID、显示名与描述。Host 会生成 `pack.json`、适配入口 `index.mjs`、原始源码 `script.mjs` 和 `self.test.mjs`。在生成目录运行 `node --test self.test.mjs` 可在本机 QuickJS 中离线检查入口与调用契约。包管理面板会显示待信任的新包。审阅并启用后，从目录放置 `<id>/script`；适配入口保留脚本所见的逻辑 `flowType` 和配置。新包的 `ctx.state` 从空开始，账号需按新包的声明重新绑定。OAuth 服务声明使用下文的节点包连接协议。[脚本描述](../packages/flowspace/src/core/nodes/script.ts) · [授权与导出](../packages/flowspace/src/host/packs/scriptService.ts)

### 从脚手架开始

1. 在 DSH 打开目标工作区。在画布侧栏选「节点包 → 新建节点包」，核对工作区的完整路径。选「文本处理步骤」，包 ID 填 `minimal-step`，显示名填 `Greeting`。用 CLI 时，在 FlowSpace 仓库根目录执行 `pnpm pack:new --id minimal-step --title Greeting --template sandbox-step --workspace "目标工作区的实际路径"`。两种入口生成相同的 `.flowspace/packs/minimal-step/`。CLI 的工作区默认是当前目录，包 ID 默认 `my-pack`，显示名默认采用 ID，描述可用 `--description` 填写。
2. 在生成的包目录运行 `node --test self.test.mjs`。打开节点包详情，核对目录和权限，保留已勾选的「此包开发模式」，点击「信任并启用」。CLI 生成的包遵循同一流程。首次审阅前包处于「待信任」；默认勾选适用于原样生成的模板，先编辑过的包可在审阅时手动勾选。
3. 在画布新建菜单中搜索 `Greeting`，放两个实例。将第一个的接续输出 `out` 连到第二个的接续输入 `in`。把第一个前缀设为 `  Hi `（开头两个空格，末尾一个），第二个设为 `Result: `（末尾一个空格）。启动第一个节点。两个步骤完成，第二个的输出为 `Result:   Hi world`。
4. 打开生成的 `index.mjs`，替换为下面的示例入口。它会清理输入两端的空白，并把纯空白输入作为错误。也可编辑 `pack.json` 的 `description`，用包详情里的描述确认监听器已收到本次改动。再次启动同一节点，第二个输出变为 `Result: Hi world`。这次修改可直接用最小示例自带的测试检验。[示例入口](../examples/packs/minimal-step/index.mjs) · [对应测试](../examples/packs/minimal-step/self.test.mjs)

```js
export default {
  "minimal-step/step": {
    run({ inputs, config }) {
      const name = (inputs.in ?? "world").trim();
      if (!name) throw new Error("Enter a name");
      return { outputs: { out: config.prefix + name } };
    },
  },
};
```

另两套模板也可以离线验证。`sandbox-poll-trigger` 首次记录基线 `0`，后续轮询产生有稳定 ID 的计数事件，试拉会返回第一个事件。它只用 Host 游标，权限表为空。`python-process` 在 `nodes.py` 导出 `NODES`，在生成目录运行 `python test_nodes.py`。这些模板都从插件自带的同一份素材生成。[模板素材](../packages/flowspace/scaffolds/) · [生成器](../packages/flowspace/src/host/packs/scaffold.ts)

## 清单参考

下表列出顶层字段。Host 使用严格对象校验；扩展数据放在协议允许的位置。完整清单可分别查看文本节点和带账号的三个 Gmail 节点。[最小清单](../examples/packs/minimal-step/pack.json) · [Gmail 清单](../examples/packs/gmail/pack.json)

| 字段 | 取值与作用 |
| --- | --- |
| `protocol`、`id`、`version` | 必填。协议号固定为数值 `1`。包 ID 匹配 `^(?!flowspace$)[a-z0-9][a-z0-9._-]{1,62}$`，长度 2–63，保留 `flowspace`。`version` 为 SemVer 字符串，可含预发布和构建标识。脚手架还排除 Windows 设备名、末尾的点和扫描器忽略的 `venv`、`node_modules` 目录。所有被扫描位置的包 ID 必须唯一。 |
| `title`、`description`、`author` | 标题必填。标题、描述接受字符串，或同时提供 `zh`、`en` 的对象，可加其他语言键。查找次序为请求语言、基础语言、英文、中文。作者为可选字符串。 |
| `runtime`、`entry` | 运行时必填，取 `sandbox`、`node`、`python`。贡献节点时必须有入口。入口和微件入口均用包内相对路径，指向实际受控文件，禁绝对路径、上行目录和越界链接。 |
| `isolation`、`python` | 可选。隔离项为 `dedicatedProcess`、`memoryLimitMb`、`cpuSliceMs`、`timeoutMs`，数字须为正。`python` 专用于 Python，含 `requires`、`wheelsOnly`、`dependencies`，支持范围见「运行时」。 |
| `permissions`、`connections` | 权限对象必填，无权限写空对象。可声明 `hosts`、`connections`、`llm`、`vars`、`files`、`webhook`。顶层 `connections` 按自选键定义服务，权限表引用这些键。详见「权限、污点与账号」。 |
| `contributes` | 可贡献 `nodes`、`types`、`converters`、`widgets`、`templates`、`commands` 和 `locales`。非空的 `agentStrategies` 会在包详情显示一条忽略警告。 |
| `readOnlyEntry` | Node、Python 包提供只读面时填写包内 JS 或可擦除类型的 TS 模块路径，例如 `./hooks.mjs`。沙箱包从通常的 `entry` 导出这些面。 |

`nodes[]` 中的 `flowType` 使用 `包ID/本地名`。本地名长 1–63，以小写字母或数字开头，其余可用小写字母、数字、点、短横线、下划线。类型 ID 与节点 ID 的命名空间必须属于本包。节点声明必填正整数 `version`、`family`（`logic`、`data`、`trigger`、`human`、`exec`、`container`）、`icon`、`title`、`faces`、`configSchema`、`ports`、`capabilities`。同包节点名、自定义类型名和同节点的面各自唯一。

可选 `description`、`ui`、`toolSchema`、`messagePort`、`widget`、`actions` 在对应章节说明。`size.compact` 和 `size.full` 都是正数宽高对。`quickCreate.canvas` 控制画布入口，`afterContinuationOut`、`afterReferenceOut` 声明拉线新建候选。默认新建位置为画布。`capabilities` 的布尔字段有 `resourceOnly`、`callsModel`、`runsCode`、`sideEffects`、`needsHuman`、`emitsTriggerTokens`、`exposesAgentTool`、`acceptsEvents`、`emitsStatusEvents`、`acceptsStream`、`writableContainer`；用相应面和端口提供实现。Host 对网络、账号、工作区写入和原生进程另行推导副作用。[节点声明](../packages/flowspace/src/sdk/index.ts) · [能力判断](../packages/flowspace/src/core/nodes/policy.ts)

## 执行面

JS 入口默认导出以 `flowType` 为键的对象，每个面是同步或异步函数。通常签名为 `(request, ctx)`，请求含 `callId`、`flowType` 和经 Host 校验的 `config`。下表列出追加字段和返回契约。所有跨边界数据须可表示为 JSON，未到达或未产出的端口可省略。各面受同一份包授权、取消和超时约束，抛出异常会结束本次调用。[请求与返回类型](../packages/flowspace/src/sdk/index.ts) · [执行入口](../packages/flowspace/src/host/packs/packService.ts)

| 面 | 何时调用、请求追加字段 | 返回值、错误处理与能力限制 |
| --- | --- | --- |
| `run` | 调度器执行步骤。`inputs` 按端口 ID 取值，另有 `runId`、`stepId`。 | 必填 `outputs`，可加 `summary`、`route` 或 `routes`。默认走有值的出口。Host 检查接续出口名及值类型。激活空的信号出口可合成 `true`，空文本出口可用摘要，其余需要值。异常在步骤中记录。 |
| `tool` | Agent 的能力槽调用节点，`args` 已按 `toolSchema.parameters` 校验。 | `content` 为字符串，可附 JSON `structured`。节点需声明 `toolSchema.description` 与 `parameters`，可给 `name`。工具注册到绑定会话，调用前后检查引用/配置/授权；有副作用的调用受原生审批约束。 |
| `poll` | Host 到达轮询时间。用可选 `cursor` 接续上次成功页。 | `events` 数组，可加 `cursor`、`gap`。异常记入触发记录并按下次轮询重试。持久化规则见下文。 |
| `webhook` | 启用端点收到请求。`request` 含 `method`、`query`、`headers`、`rawBodyBase64`。 | `events`，可加 `status`、`responseBody`。返回 400 及以上拒收，成功入箱后响应 202；处理失败返回 503。声明 `permissions.webhook` 并按服务协议验证入站数据。 |
| `manual` | 用户启动触发器，Host 将可选 `values` 带入预分配的运行步骤。 | 单个事件或 `null`。`null` 表示没有输出。与 poll 的事件数组形状不同。 |
| `sample` | 从触发器面板试拉，SDK 允许可选 `values`，当前面板发送节点配置。 | 单个事件或 `null`。Host 只更新预览；游标、收件箱与运行数保持原值。错误反馈给调用方。 |
| `options` | 动态下拉加载选项。`field` 为字段名，`config` 是当前表单值。 | 返回 `{label, value}` 数组，两个字段均为字符串。可以用已授权连接获取选项；未选账号时通常返回空数组。 |
| `actions` | 微件调用节点已声明的操作。`actionId`、可选 JSON `payload`。 | 对象可含 `configPatch`、`summary`、`data`。Host 拒绝未声明操作；配置补丁走正常编辑校验。进程 RPC 方法名为 `node.action`。 |
| `message` | 消息线投递到节点。`nodeId` 和 `envelope`（包括 `id`、`from`、`parts` 等）。 | 返回 `status` 为 `accepted`、`deferred` 或 `rejected`；后两者带 `reason`，延迟可带 `retryAfterMs`。用信封 ID 识别重投，文本从 `parts` 读取。常驻消息会话的可用能力见下文。 |
| `read` | 引用槽读取资源时，Host 将线上的出口 ID 放入可选的 `request.portId`。旧存档可能省略此字段。 | 返回 `{type, value}`，可附 `version`、`name`、`description`。每个节点实例的各个出口独立缓存 5 秒，单次限时 2 秒。具名出口的 `type` 须符合端口声明。 |
| `check` | Agent 收尾检查。`output` 为待检查值，`round` 为轮次。 | 成功返回 `ok: true`，需修订返回 `ok: false` 并给 `feedback` 字符串。检查受会话轮次和超时限制，污点随反馈传递。 |
| `migrate` | 已信任节点的存储配置版本低于声明版本。签名 `(request)`，取 `oldConfig` 和 `fromVersion`。 | 返回 `{config}`，通过新 Schema 后才替换配置并更新 `configVersion`。迁移失败记录错误，保留旧值。当前处理文档节点、模板和快照。 |

### 人工关卡与静态引用

声明 `needsHuman: true` 和 `run` 后，包可以返回 `awaiting`，其中 `question` 必填。`options` 是允许提交的接续出口 ID，省略时使用 `out`。`fields`、`initial` 使用内置人工表单的字段和值格式。`humanKind` 可选 `approval`、`select`、`form`、`score`、`review`，可以在能力中指定默认值，在单次等待中覆盖。Host 保存问题、选项、初值和步骤归属。恢复后用户可以直接回答原待办。选项走对应分支，提交表单 `out` 得到经过字段校验的答案，审阅表单以 `text` 字段作为审阅后的正文。[实际审稿节点](../examples/packs/editorial/index.mjs) · [待办处理](../packages/flowspace/src/core/humanGate.ts)

`read` 面可为 Agent 提供静态文字、结构化数据和技能。`staticReadable: true` 显式声明这种用途，需要提供 `read` 面。`defaultReferenceSlot` 可指定 `context`、`prompt`、`inject`、`tool`、`check`，拖到具体插槽仍须符合该槽的端口与能力规则。`prompt` 将可信文本作为用户消息正文发出，`inject` 将参考附件追加到消息末尾。Host 会检查来源及快照的可信性，身份、技能和消息指令槽均只授予读取权限。[插槽规则](../packages/flowspace/src/core/agentSlots.ts)

### 编辑、运行与流式投递

`fingerprint`、`needs`、`onConnect`、`onConfigChange`、`define` 各自列入 `faces`。这五个面统一由 Host 在 QuickJS 中加载受信任的冻结模块，单次预算为 2 秒，CPU 片 100 毫秒，内存 16 MiB。上下文提供取消信号。Node/Python 作者可在 `readOnlyEntry` 中按相同 `flowType` 导出这些函数；普通执行面沿用原生 `entry`。一次拖线或配置保存只需这个只读模块。浏览器接收端口、表单元信息和错误原因。[只读分派](../packages/flowspace/src/host/packs/packService.ts) · [Host 编辑事务](../packages/flowspace/src/host/packs/editHooks.ts)

| 面 | 请求和行为 |
| --- | --- |
| `fingerprint` | 读取 `inputs`、`config`，返回字符串启用缓存。`null` 或 `undefined` 使本次正常执行。Host 将指纹与实例 ID、输入值、配置、端口、代码哈希、权限哈希和输出信任组合，只复用同一实例最近一次成功的冻结出口、分支和摘要。进程句柄随运行失效。节点设为 `rerun: "always"` 或局部重跑失败步骤时强制执行。复用时保留来源污点。 |
| `needs` | `inputs` 给出已到达的数据，`availablePorts` 和 `connectedPorts` 分别是已有值和已连接的输入端口。返回仍需满足的端口 ID。返回空数组或所有请求端口已有值即可执行，晚到的其他支路归入同一轮。普通汇合默认 `logic: "all"`，`logic: "any"` 可从先到的有效分支开始。 |
| 流式 `run` | JS `async *run` 可逐次 `yield` 具名 `outputs`、`routes`、`summary`，也可调用 `ctx.progress`。每次产出经过 Host 值边界后沿流式线递送。函数返回值作为最终结果，省略返回值时取最后一片。Python 使用异步生成器，最终结果取最后一片。普通函数继续返回一次结果。 |
| `onConnect` | 输入含 `direction`、`portId`、`role`、`peer` 和 `existingEdges`。两个端点可分别返回 `{ ok: true }` 或 `{ ok: false, reason }`。Host 在画布编辑写入前完成检查，拖线失败时显示作者的原因。 |
| `onConfigChange` 与 `define` | 前者接收 `oldConfig`、`newConfig` 和 `changedFields`，可返回 `configPatch`、`uiPatch`。Host 将合法补丁合入同一次保存。`define` 读取当前 `config` 和 `edges`，返回 `ports` 及可选 `ui`。端口可用解析后的规格或固定、逐项、增长模板。解析后 ID 必须唯一，每实例最多 256 个端口。 |
| `expand` | 在运行构图时返回 `nodes`、`edges`、`portMap`、可选 `loopLimits`。每个映射包含 `name`、`nodeId`、`portId`、`direction`、`role`。Host 共用组合节点的选区校验、端口重接、路径归属和稳定 ID。可展开本包节点、内置纯计算与画布资源。生成图拒绝 Agent、团队、触发器、内联脚本和借用外部包权限；文件资源及需要额外执行权限的内置节点也受限制。每次运行展开包子图最多生成 1024 个成员，每张返回图最多 4096 条边，嵌套深度上限 16。原画布保留包实例。 |
| `write` | 提供此面并声明 `writableContainer: true`。连线投递进入常规步骤的副作用审批，审批后调用带 `content`、可选 `operation`、来源节点 `source`、`runId`、`stepId` 的请求。可返回 `version`、`summary`、`data`。写入结果记录在步骤中，存入 `ctx.state` 的值随来源保留污点。 |
| `stream` | 提供此面并声明 `acceptsStream: true`。将接续线的产出时机设为「随出随发」。每次收到 `chunk`、从 0 开始的 `index`、`done`、`runId`、`stepId`。最后一次调用的 `done` 为 `true`。返回普通具名输出可继续向下游传递，仅返回 `summary` 可记录本片摘要，返回 `null` 或省略返回值表示本片没有输出。同一目标的投递串行执行。 |

### 包模板、命令与翻译

- `locales` 的结构为语言到键值词典的映射。包、节点、表单、动作、模板和命令的文案可写成 `$t:key`。查找次序是请求语言、基础语言、`en`、`zh`，最后显示键名。直接字符串和 `{ zh, en }` 文案继续可用。配置默认值和命令 `payload` 按原始数据处理。
- `templates[]` 填入本包命名空间内唯一的 `id`、`title`、`description`、便携 `nodes`、`edges` 和可选 `loopLimits`。Host 清理会话标识、授权等运行态并校验图。用户可从新建目录的「蓝图」放置模板，整次放置支持撤销与重做。
- `commands[]` 填入包内唯一的命名空间 `id`、`title`、可选 `description`、本包 `flowType`、已声明的 `actionId` 及可选 JSON `payload`。目标节点须提供 `actions` 面。`target: "selected"` 是默认值；`"canvas"` 允许从画布上的匹配实例调用。存在多个候选时菜单显示实例标题。动作确认、配置补丁校验和反馈复用节点动作的 Host 接口。
- `agentStrategies` 仍为预留项。包管理器按包显示一条警告。

可在 `examples/packs/editorial` 运行 `node --test self.test.mjs`。完整清单和入口演示从草稿流到审稿表单、写入归档、惰性合流、生成子图，以及双语模板和命令。项目快速测试还将同一套只读面装入 Python 包，验证使用 `readOnlyEntry` 时原生入口保持未加载。[清单](../examples/packs/editorial/pack.json) · [入口](../examples/packs/editorial/index.mjs) · [自测](../examples/packs/editorial/self.test.mjs) · [Host 回归](../packages/flowspace/test/packs-catalog.test.ts)

## 端口、类型和配置表单

`fixed` 给出 `id`、`role`、`direction` 和 `dataType` 或 `defaultDataType`。角色有 `continuation`、`reference`、`event`。`typeCases` 按声明顺序选择第一个满足 `when` 的类型，然后回退到默认类型或 `dataType`。三种模板都可用 `when`：点分 `field` 配合 `eq`、`neq`、`in`、`notEmpty`，或组合 `and`、`or`、`not`。一个节点的同角色同方向端口 ID 必须唯一。要暴露错误出口，可显式声明带 `fixed: "error"` 的出口。

`each` 从 `field` 指向的数组取项。标量可直接作为 ID，对象默认取 `id`、`label`，也可指定 `itemIdField`、`itemLabelField`。生成 ID 默认为 `字段名:项ID`，自定义 `idPrefix` 须非空。**相邻**的 `each` 若字段、前缀及 ID/标签映射一致，会先为第一项展开各模板，再展开第二项，适合成对的输入。`grow` 按 `prefix` 加从 0 起的索引生成端口，至少 `min` 个，末个已连接端口之后预留一个，最多 `max` 个；断线后回收多余端口。`each`、`grow` 用于接续或引用端口。[模板求值](../packages/flowspace/src/core/nodes/portTemplates.ts)

值类型有 `text`、`list`、`record`、`signal`、`file` 和命名空间自定义类型。`any` 用于端口匹配。同一个 `$` 开头的 `typeGroup` 共享类型绑定；各 `allowedTypes` 取交集，至少一处给出非空约束，具体类型必须在交集中。连线后传播实际类型，断开后重新求值。`purpose` 只用于固定引用输出口，`tool` 或 `check` 须有同名面。消息端口独立声明为单个 `messagePort`，可给 `label`、`send`、`receive`、`maxLinks`；默认双向、最多 16 条，开启接收须有 `message` 面。[目录与泛型收敛](../packages/flowspace/src/core/nodes/catalog.ts) · [消息端点](../packages/flowspace/src/core/messages.ts)

`contributes.types[]` 需要 `id`、`title`、`representation`，可给 `color`、JSON `schema`、`serializableToText`。`json` 传 JSON 值；`spill` 的端口也提交符合 Schema 的 JSON，由内容边界冻结、按需落盘和还原。`handle` 仅适用于进程包：`ctx.handles.register` 保留本地对象，只传 `kind`、`handleId`、`customType` 和可选 `summary`，再由同包、同运行、同进程的 `ctx.handles.get` 取回。运行结束释放，进程退出令旧令牌失效；持有句柄期间暂停空闲回收。句柄禁止隐式转文本。`converters[]` 声明 `from`、`to`、本包已声明的 `nodeFlowType` 和可选 `lossy`。Host 把转换器元数据发布到目录，画布上可显式放置该转换节点执行转换。[值边界](../packages/flowspace/src/host/packs/values.ts) · [句柄回收](../packages/flowspace/src/host/packs/handleStore.ts)

`configSchema.type` 必须是 `object`，Host 用 `z.fromJSONSchema` 校验，创建节点时收集 `properties` 的显式 `default`，包括嵌套对象属性。用 `required`、`enum`、数值范围、`additionalProperties` 描述约束。`ui` 以字段名为键，可指定多语言 `label`、`placeholder`、`help`，以及 `mono`、`rows`、`order`、`visibleWhen`。可接受的 `widget` 为 `text`、`textarea`、`code`、`number`、`slider`、`select`、`dynamic-select`、`connection`、`model`、`file`。普通字段的实际控件也取决于 Schema 类型（如布尔开关、`enum` 下拉、数字输入和嵌套数组）；单独标注 `model` 或 `file` 不会替作者选择模型或授予文件访问。`connection` 配 `connectionKey` 存账号 ID，`dynamic-select` 在已有节点上下文调用 `options`。表单显隐不改变 Host 校验。[表单实现](../packages/flowspace/src/client/nodes/ConfigForm.tsx) · [示例表单](../examples/packs/gmail/pack.json)

## 权限、污点与账号

| 声明或能力 | 调用约定与执行边界 |
| --- | --- |
| `permissions.hosts` | 匿名 `ctx.http.fetch(url, options)` 只访问具体域名或允许的公网 IP。禁 `*`、私网、回环、保留地址；Host 检查 DNS 解析结果，再把连接固定到已检查地址。每次重定向重新校验，跨源剥离敏感头。当前匿名返回可用 `status`、`headers`、`data`。 |
| `permissions.connections` | 用 `ctx.connection.fetch(key, options)` 访问顶层声明的连接。选项含 `accountId`、`path` 或 `url`，以及 `method`、`headers`、`body` 或 `json`、`allowStatuses`。结果含 `status`、`headers`、`data`、`text`、`taint`。默认 HTTP 错误抛异常；仅为有专门恢复逻辑的状态开放白名单，例如 Gmail 历史过期的 404。 |
| `llm` | 设为 `true` 后用 `ctx.llm.complete` 提交 `userText`，可带 `system`。通过请求或节点配置选择 `provider` 和 `model`，从结果读取 `text`。 |
| `vars` | `none`、`read`、`write`。`ctx.vars.get(name)` 读取，`set(name, value, operation?)` 可执行 `set`、`append`、`increment`、`decrement`、`merge`，由 Host 处理当前运行及泳道作用域。 |
| `files` | `none`、`spill-only`、`workspace-read`、`workspace-write`。`ctx.files.read` 读取获准的输入 spill 或工作区文本，写文本须 `workspace-write`。受管进程还可在工作区读权限下用 `openReadPath` 取得核准路径。 |
| `webhook` | 布尔声明，展示于权限审阅。启用端点并取得私有 URL 后才把它配置给发送服务。入站契约见下节。 |
| 公共上下文 | `ctx.log(level, message)`、`ctx.progress(ratio, detail?)`；`ctx.state.get/put/delete(scope, key, …)` 的 `scope` 为 `node`、`run` 或 `canvas`，运行作用域要求有效 `runId`。`ctx.messages.peers/send` 经当前消息端点和连线投递。取消由 Host 管理。 |

网络/账号读取、外部触发事件、已标为不可信的输入和变量，都会进入 Host 的污点传播。结果快照、端口输出、变量写入、消息和相关 Agent 会话按调用路径继承标记。带污点的副作用可要求人工确认；包自身的信任和进程输出信任分别核准。沙箱不能自行清除 Host 的来源标记。[能力桥](../packages/flowspace/src/host/packs/capabilityBridge.ts) · [HTTP 边界](../packages/flowspace/src/host/packs/http.ts) · [Host 调用接线](../packages/flowspace/src/index.ts)

连接声明需要 `type`、`title`，可附 `description`。固定服务在 `hosts` 写 API 主机，凭据请求匹配完整 HTTPS origin。自托管服务用 `allowUserBaseUrl`，用户添加账号时输入无路径/查询/凭据的基地址，保存为该账号的 `boundOrigin`。`api-key` 在 `apiKey` 中指定 `in`（`header` 或 `query`）、`name`、可选 `prefix`；`basic` 由连接界面收取用户名和密码。包仅提交请求路径和账号 ID，Host 校验地址、重定向和路径，附加凭据。

`oauth2-pkce` 在 `oauth2` 声明 `authorizeUrl`、`tokenUrl`、`scopes` 和 `client`。`client` 可为公开的 `clientId` 对象或 `"user-provided"`。Gmail 示例采用后者，允许用户输入可选 Client Secret，并通过 `extraAuthParams` 申请 `access_type=offline` 和 `prompt=consent`。在 Google 项目启用 Gmail API、配置同意屏幕及 OAuth 客户端，再于「管理连接」中填写该客户端并按界面给出的重定向 URI 配置授权。Host 校验一次性 state，以 PKCE S256 换取 Grant，账号表只存元数据。401 经单飞刷新并重试一次，失败时可要求重新授权。429 最多退避三次，优先 `Retry-After`，否则从 500 ms 指数增长，每次限制在 100 ms–30 s。令牌由 DSH 凭据域管理。[连接实现](../packages/flowspace/src/host/connections.ts) · [Gmail 声明](../examples/packs/gmail/pack.json)

## 通过多个引用出口提供资料

假设天气节点声明了 `temp`、`humidity` 和 `advice` 三个 `reference/out` 文本口。Agent 可以把温度、湿度同时连入背景槽，也可以只引用穿衣建议。悬停或聚焦总口可选具体槽位，卡片上方的接续口各自对应一条执行分支。

在触发器设置中启用轮询并将间隔设为 10 秒。让 `poll` 使用清单已授权的天气 API 把新观测写入节点状态，返回空事件数组即可完成刷新。`read` 从本地状态取出指定字段，沿用来源的网络污点。

```js
async function poll({ config }, ctx) {
  const { data } = await ctx.http.fetch(config.weatherUrl);
  await ctx.state.put("node", "weather", {
    temp: `${data.temperature} °C`, humidity: `${data.humidity}%`, advice: data.advice,
  });
  return { events: [] };
}

async function read({ portId = "temp" }, ctx) {
  const weather = await ctx.state.get("node", "weather");
  return { type: "text", value: weather?.[portId] ?? "暂无观测" };
}
```

同一出口上的并发读取共享结果。成功写入或删除节点状态、成功执行 `write` 或包重载后，Host 会刷新相应缓存。已有单资料包可继续忽略 `portId`。`read` 可读取状态和已授权资源，网络、模型、写入、消息发送和进程句柄操作应由相应的执行面处理。[天气节点测试夹具](../packages/flowspace/test/fixtures/packs/weather-slots/)

## 轮询、Webhook 与投递

每个事件需要非空字符串 `id`、字符串 `summary`、按接续输出口组织的 `outputs`。选择服务提供的不可变事件标识；Gmail 用邮件 ID 去重，把邮件的 `threadId` 留在载荷中。第一次轮询用 `/profile` 的 `historyId` 建立基线，随后只读该基线之后 `INBOX` 的 `messageAdded` 记录。邮件搜索和试拉可以读取已有邮件。回复工具先取原信元数据和发信账号，生成带 `In-Reply-To`、`References`、原主题及 UTF-8 正文的 MIME 邮件，再把 base64url `raw` 与 `threadId` 交给 `messages/send`。[轮询与工具](../examples/packs/gmail/index.mjs) · [邮件编码](../examples/packs/gmail/reply.mjs)

- **提交一页。** Host 先校验并冻结所有出口，按节点串行，将去重后的收件项、预分配 `runId`、游标和检查点序号写入同一条持久记录。Gmail 每轮提交一段；中间页保存原 `historyId` 与 `nextPageToken`，超大 history 记录还保存页内偏移，每段至多 100 封。末页才换到服务的新 `historyId`。失败保留上次成功的检查点。404 会重取基线并置 `gap: true`，供用户识别可能遗漏的时间段。
- **背压。** 收件箱已达 200 时暂停轮询，Webhook 返回 503 并附 `Retry-After: 30`。单页加入去重事件后可达 300，超过 300 会整页拒绝。Webhook 请求体上限 1 MiB，成功持久化后才返回 202。配置在本次调用期间变更时，Host 丢弃过期结果。修改节点配置会重置轮询游标。
- **投递与恢复。** 调度使用入箱时确定的 `runId`，重启后复用同一运行。去重覆盖当前 inbox 以及近期已派发 ID，已派发记录保留 7 天且最多 500 条。把同一 ID 再投递到此窗口内只会得到原来的派发结果。`sample` 生成预览，便于在打开自动触发前检查账号和输出。
- **调度旋钮。** `NodeTriggerPolicy` 放在节点实例的 `trigger`。`enabled` 开启节点，`intervalSec` 默认 60 秒，范围 5–86400；`cooldownSec`、`dailyLimit` 限制派发，`busy` 可选 `queue`、`skip`、`interrupt`，外部事件默认排队，纯时钟默认跳过。节点与画布全局守卫共同生效。全局自动派发关闭时，已启用的外部轮询仍可收件，用户可以检查后放行。[触发运行时](../packages/flowspace/src/host/triggerRuntime.ts)

## 微件

`contributes.widgets` 按键声明包内 HTML `entry` 与 `surface`（`card`、`inspector`、`both`）。节点的 `widget.id` 引用该键，可设置 `defaultHeight`、`minHeight`、`maxHeight`。Host 仅向客户端下发已信任版本的冻结 HTML。外壳与内容均为 opaque origin 的 `sandbox="allow-scripts"` iframe，受 CSP 限制，无 Host 凭据、网络、表单提交、同源页面访问或顶层导航权限。

消息使用 JSON-RPC 2.0 的 `postMessage`。外壳确认内框加载后发 `widget.ready`，Host 以 `widget.init` 提供 `config`、`summary`、可选 `widgetData` 和主题变量。内容可发 `config.patch`（`params` 就是改动字段）、`ui.resize`（`height`）、`action.invoke`（`actionId`、可选 `payload`）；需要结果时使用唯一字符串/数字 `id` 接收 `result` 或 `error`。节点 `actions[]` 声明 `id`、`label`、可选 `confirm`，再实现 `actions` 面。配置更新经过编辑管线，后续执行仍由 Host 调度。[消息协议](../packages/flowspace/src/client/nodes/widgetProtocol.ts) · [微件宿主](../packages/flowspace/src/client/nodes/SandboxWidgetView.tsx)

## 信任与运行时

扫描位置为 DSH 用户目录的 `flowspace/packs/` 和注册工作区的 `.flowspace/packs/`。`untrusted` 等待首次审阅，`trusted` 可执行，`modified` 要求复核，`disabled` 由用户停用，`error` 表示扫描或激活失败，`circuit_open` 表示进程熔断。管理面板另列准备中、运行中和具体错误。信任键包含包 ID 和规范化绝对目录；记录绑定代码哈希、权限哈希、版本和运行时。

扫描按 UTF-8 文件名排序，把相对路径和文件字节纳入哈希，排除 `.git`、`node_modules`、虚拟环境、缓存等。每次执行再次核对哈希，QuickJS 使用同次读出的冻结模块，进程包从冻结字节准备执行目录。这样可防止检查和加载之间读到不同版本（TOCTOU）。每个包默认严格信任；开启 `devMode` 后，监听器约 250 ms 防抖重新扫描，无扩权的编辑可自动重新注册节点。变更 runtime、增加权限、扩大账号主机/scope 或改变认证参数会挂起开发模式，直至显式复核。同目录内的自带测试也属于受控字节。[扫描器](../packages/flowspace/src/host/packs/packScanner.ts) · [信任记录](../packages/flowspace/src/host/packs/trustStore.ts)

| 运行时 | 加载、资源和生命周期 |
| --- | --- |
| `sandbox` | 每次调用新建 QuickJS Runtime/Context。可导入包内相对 JS/可擦除类型的 TS 模块及 `dsh-flowspace/sdk` 辅助函数。默认内存 32 MiB，同步 CPU 片 500 ms，普通调用超时 30 s，排队和等待模型另计。六个 worker 槽中普通调用最多占四个，给短调用保留容量。 |
| `node` | DSH 原生子进程加载暂存副本。存在生产依赖时 Host 在暂存目录执行 pnpm 安装并禁用安装脚本。默认 V8 old-space 256 MiB；用 `isolation.memoryLimitMb`、`timeoutMs` 调整。进程代码有本机进程权限，需单独审阅。 |
| `python` | 入口导出以 flowType 为键的 `NODES` 字典；同步/异步方法接收请求和上下文，`migrate` 仅接收请求。Host 默认要求 Python ≥3.10，按包/版本哈希缓存 venv；`requires` 接受逗号分隔的数字版本比较，`wheelsOnly` 只接受 `true` 或省略。`dependencies` 使用可安装的 wheel 需求，pip 使用 `--only-binary=:all:` 并拒绝源码压缩包、VCS、file URI、pip 参数等。默认进程内存上限 256 MiB。 |

原生运行时都经 stdin/stdout 传一行一帧的 JSON-RPC。`pack.init` 加载定义后按 `node.*` 调用；stdout 留给协议。当前监管器按获准的包复用一个进程。`dedicatedProcess` 可在进程包声明，当前调度粒度仍是每包一个；沙箱不能设为 `true`。无挂起请求、常驻会话和句柄时，约五分钟空闲回收。进程可实现 `messageOpen`、`messageClose`，其会话上下文限于日志、对等端、发送和可用性。连续三次异常退出会熔断，成功的非初始化调用会重置崩溃计数。修正后在包详情重置运行环境。进程结果默认有污点，`trustedOutput` 是针对**当前代码哈希**的单独选择，代码变化即失效；来自网络或上游的污点仍会传播。[进程监管器](../packages/flowspace/src/host/packs/processSupervisor.ts) · [Python 引导](../packages/flowspace/python/py_runner.py)

## 离线测试与排错

把静态清单、入口、自带测试放在同一包目录。外部服务可另放脱敏响应，例如 Gmail 的 `recordings.json`。从包目录执行 `node --test self.test.mjs`。项目级测试从真实目录扫描示例，在 QuickJS 中运行实际入口，把 `Connections` 的传输接到本地假 HTTP 服务，注入等待函数记录退避，把游标、入箱及派发断言交给真实 `TriggerRuntime`。这样可以覆盖 OAuth 刷新、服务端错误与重复投递，测试不需要在线账号。`pnpm check` 包含这些测试。[Gmail 录制响应](../examples/packs/gmail/recordings.json) · [自带用例](../examples/packs/gmail/self.test.mjs) · [连接与投递集成](../packages/flowspace/test/pack-tools-policy.test.ts) · [脚手架与清单测试](../packages/flowspace/test/packs-catalog.test.ts)

| 看到的消息 | 从哪里查起 |
| --- | --- |
| `节点包缺少 pack.json`、`含节点贡献的包必须声明 entry` | 检查工作区选择、目录层级、清单文件名及入口相对路径。 |
| `包 ID 在多个目录中重复`、`Pack ID already exists` | 检查用户及工作区包目录，目录名不同的两份清单也可能使用同一 ID。 |
| `Contribution ID must belong to pack`、`Unknown permitted connection` | 对齐 flowType/type 命名空间或 `permissions.connections` 与声明键。 |
| `Duplicate port`、`Generic type group requires compatible allowedTypes` | 检查展开后的角色、方向、ID 和同一泛型组的类型交集。 |
| `节点返回了未声明的出口`、`节点未返回已激活出口的数据` | 对照 `outputs`、`routes` 与当前配置实际展开的接续输出口。 |
| `节点包代码已变化，请等待重载并重新确认` | 等待监听完成，检查包详情的状态、版本和权限变化。 |
| `请选择已授权的连接账号`、`连接请求失败（HTTP 429）` | 检查账号状态和实例绑定；429 的重试已耗尽，等待下次调度并检查保存的游标。 |
| `触发器单页超过300条收件箱硬上限，游标未推进` | 减小轮询页或像 Gmail 示例一样持久化页内位置，先处理已有收件。 |
| `read 面不允许模型、网络或写入调用`、`Sandbox CPU slice or execution timeout exceeded` | 把受限操作放入合适的执行面，检查同步计算量和单步时限。 |
| `Python 版本不符合节点包要求`、`节点包连续崩溃，已熔断，请手动重载` | 检查解释器、wheel 可用性和运行详情；修复入口后重置进程。 |
