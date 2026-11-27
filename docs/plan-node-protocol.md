# 节点协议、上下文插槽与自定义节点（设计稿）

2026-11-23 讨论稿，尚未实现。可定义程度的调研与补充见 [自定义节点调研](research-custom-nodes.md)，两者冲突时以调研文档为准。承接 [架构审查](architecture-review.md)，替代其中 7.1 的"资源线档位"和 7.2–7.4、7.7 的草案。标注沿用：**【实测】** 跑过、**【读码】** 从源码得出、**【待测】** 还没验证。

## 一、核心想法

一个节点由一组可选的**面**组成，每个面就是一个函数。**实现了哪个面，就长出哪个插口；线插在哪里，就调用哪个面。** 内置节点、脚本节点、文件夹节点、插件节点都遵守同一份协议。

| 面 | 签名 | 由什么触发 | 对应的线 |
| --- | --- | --- | --- |
| `run` | `(input, ctx) → { 端口: 内容包 }` | 上游完成 | 接续线 |
| `read` | `(ctx) → 内容包` | 使用者取值 | 资源线：身份 / 背景 / 对话 / 技能 |
| `tool` | `(args, ctx) → 结果` | Agent 自己决定调用 | 资源线：能力 |
| `check` | `(turn, ctx) → { ok } 或 { feedback }` | Agent 想结束回合 | 资源线：收尾 |
| `poll` / `webhook` / `stream` | `→ { events, cursor, gap? }`，见第八节 | 定时、入站请求、长连接 | 起点：开启新运行 |
| `options` | `(field, ctx) → 选项列表` | 打开配置表单 | 动态下拉，如邮箱标签 |
| `write` | `(packet, ctx)` | 上游写入 | 接续线到写入口 |
| `migrate` | `(config, from) → config` | 读取旧配置 | — |

这是 E34"线型决定调用方式"的推广。例：终端执行 = `run` + `tool`；便签 = `read` + `write`；条件判断 = `run` + `check`（所以判断节点天然能当收尾守门）；过滤（规则模式）= `run` + `read`（所以能在资源线上拼装）。

能自定义的类别：步骤、资源、起点。执行者（Agent）和结构（分组、扇出）保持内置。

## 二、Agent 插槽（已定）

| 插槽 | 落到 DSH 哪里 | 实测 |
| --- | --- | --- |
| 身份 | `agent.ctx.systemPrompt.section`，可选 `complete` 独占 | 【实测】替换、清空、隔离均成立 |
| 背景 | `agent.ctx.systemPrompt.context` | 【实测】不变不重发；变了追加新版，旧版留在历史并由 DSH 声明失效 |
| 对话 | `agent/pre-step` 附到用户消息 | 现有实现 |
| 技能 | `agent.ctx.inject(["skills"])` 后注册 | 【实测】目录只出现在该 Agent；正文加载【待测】 |
| 能力 | `agent.ctx.tools.register` | 【实测】只对该 Agent 可见 |
| 收尾 | `agent/turn-stopping` + `steer` | 【实测】同一回合内继续一步 |
| 任务 | 接续线 | 现有实现 |

决定：

1. **平时外观不变**，仍是一个引用口。鼠标移到引用口，或拖线靠近卡片时，以浮层展开全部插槽，显示每槽已插的来源、状态与 token 数，也是落点。浮层不改变卡片尺寸，不触发避让。复用现有多输入悬停（`activeHubLayout`、`fs-hub-corridor`）。键盘聚焦端口同样展开。
2. **背景在回合中途更新。** DSH 每个模型步骤会重读上下文提供方。提供方是同步函数，所以文件、终端画面这类异步来源由 Host 监听并写入缓存，提供方只读缓存。线上可锁定为"本回合固定"。
3. **装备包是新节点**：按顺序收纳多条资源线（含各自插槽），一条线装到多个 Agent。装备包只有 `read` 类语义，展开时等价于其中各条线。

规则：接续线内容在触发时固化；资源线取最新值。身份求稳、背景求新，因为系统提示词变化会让前缀缓存从变化处失效。AI 产出接入身份槽时线上警示，并在运行开始时固化。`check` 必须有次数上限（默认 2）。

`FlowEdge` 变化：资源线新增 `slot`，`allowWrite` 取代 `permission`（看板的"推进"作为 `allowWrite: "advance"`），取消接续线的 `trigger: "off"`。

## 三、清单（manifest）

纯 JSON，Host 与浏览器都能直接用。

```json
{
  "protocol": 1,
  "type": "me/keyword-gate",
  "version": 1,
  "kind": "step",
  "title": { "zh": "关键词关卡", "en": "Keyword gate" },
  "icon": "filter",
  "config": {
    "type": "object",
    "properties": {
      "words": { "type": "array", "items": { "type": "string" }, "default": ["PASS"] },
      "summarize": { "type": "boolean", "default": false }
    }
  },
  "ports": [
    { "id": "in", "role": "flow", "direction": "in", "type": "text" },
    { "each": "words", "label": "$item", "role": "flow", "direction": "out", "type": "text" },
    { "id": "else", "role": "flow", "direction": "out", "type": "text" },
    { "id": "summary", "role": "flow", "direction": "out", "type": "text",
      "when": { "path": "summarize", "in": [true] } }
  ],
  "faces": ["run", "check"],
  "needs": ["llm"],
  "entry": "node.js"
}
```

```js
// node.js
export default {
  async run({ inputs, config }, ctx) {
    const text = inputs.in.text;
    const hit = config.words.find(word => text.includes(word)) ?? "else";
    const out = { [hit]: inputs.in };
    if (config.summarize) out.summary = await ctx.llm.ask({ prompt: "用一句话概括：" + text });
    return out;
  },
  async check({ output, config }) {
    const ok = config.words.some(word => output.includes(word));
    return ok ? { ok } : { feedback: "结论里需要包含：" + config.words.join("、") };
  },
};
```

### 3.1 端口模板

六种写法：固定、`each`（按配置数组展开）、`when`（按配置显隐，可嵌套）、`type` 由配置决定（`from` + `map`，或有序 `cases`）、`grow`（接一个长一个）、`$T`（泛型，同名端口类型一致）。仍不够时用代码兜底 `define(config, 连线) → 端口`。

**【实测】** 用前四种写法重写现有 27 个内置节点的端口函数，在默认与各分支配置下共 41 组，**结果与原函数全部一致**。过程中发现一处不一致：合并分拣的"出错"口类型跟随输出格式变成列表，其他节点都是文本。

每个实现了 `run` 的节点自动获得一个"出错"口，内容是原始输入，错误原因放在 `note.error`。

### 3.2 配置

用 JSON Schema。表单本来就由 `z.toJSONSchema` 驱动，Host 侧用 `z.fromJSONSchema` 还原校验。**【实测】** 27 个内置节点里 25 个往返后默认配置仍通过；另外 2 个（变量、赋值）是正则用了 `\p{L}`，丢了 `u` 标志，由协议统一按 `u` 编译解决。跨字段约束写在节点的 `validate(config)` 里。

### 3.3 内容包

`{ type, value, from, note? }`，类型为 `text`、`list`、`record`、`file`、`signal`。允许命名空间自定义类型（如 `me/image`），只与同名类型相连，或经由声明为转换器的节点。

### 3.4 上下文能力 `ctx`

| 能力 | 说明 | 风险 |
| --- | --- | --- |
| `log`、`progress` | 日志与进度 | 免授权 |
| `state` | 节点私有存储，按节点 / 运行 / 画布 | 免授权 |
| `vars` | 读写画布变量 | 免授权，写入留痕 |
| `llm` | 单次请求，自动计费并计入预算 | 需声明 |
| `ask` | 弹出表单，等待用户回答 | 需声明 |
| `connection` | 用已登录的账号发请求，Host 注入令牌，见第八节 | 需授权 |
| `http` | 匿名请求，按域名白名单 | 需授权 |
| `files` | 工作区内读；写需单独声明 | 需授权 |
| `shell`、`git` | 只能走现有执行审批（E37） | 每次确认 |

未声明即拒绝。授权绑定"类型 + 版本 + 代码哈希"，代码变了要重新确认。导入的工作流带自定义节点时默认禁用。

## 四、写法分级，一份协议

最新分级（组合、脚本、沙箱包、进程包、插件）见 [调研第五节](research-custom-nodes.md#五自由度阶梯)，下表为初稿。

| 级别 | 怎么写 | 在哪运行 | 界面 | 适合 |
| --- | --- | --- | --- | --- |
| 0 组合 | 选中一组节点，"存为节点"，挑选对外端口与参数 | 调度器展开 | 自动 | 不写代码 |
| 1 脚本 | 画布里的脚本节点，边写边试，可"升级为类型" | 沙箱 | 自动表单 | 一次性小逻辑 |
| 2 文件夹 | `.flowspace/nodes/<名字>/`（随项目）或用户目录（随人），保存即热更新 | 沙箱 | 声明式视图 | 自己常用、分享 |
| 3 插件 | DSH 插件，TypeScript | Host 原生 | React 插槽 | 重度集成、发布到插件市场 |

0–2 级在沙箱里跑，3 级沿用 DSH 插件的"安装即信任"。3 级的安装、启停、热重载直接用 DSH 自带的插件管理与 HMR。

声明式视图提供：文本、Markdown、列表、进度、图片、按钮（触发节点的 `actions`）、绑定配置的输入框。

因为清单是 JSON、代码在沙箱，**可以让画布上的 Agent 帮你写节点**：写文件夹 → 跑自带用例 → 在画布上预览 → 你点启用。

## 五、沙箱

沿用现有 QuickJS WASM，增加异步能力调用。原型在独立目录实测：

| 用例 | 结果 |
| --- | --- |
| 并发调用 `llm`、读写 `state` | 成功；`process`、`require`、`fetch` 均不可见 |
| 调用未声明的 `http` | 拒绝，节点可捕获 |
| 死循环；`await` 之后再死循环 | 都在 500 ms CPU 处中断 |
| 内存耗尽 | 32 MiB 处报错，但**耗时约 6.5 秒，CPU 上限没拦住** |
| 单次冷启动 | 约 0.5 ms |

所以必须继续放在 worker 线程里，由主线程硬超时终止，不能只靠中断回调。CPU 与等待时间分开计时，等模型回复不消耗 CPU 预算。

## 六、现状差距

| 差距 | 位置 |
| --- | --- |
| Host 与浏览器各有一份注册表，Host 注册的节点浏览器看不到 | [registry.ts](../packages/flowspace/src/core/nodes/registry.ts)、[index.ts:155](../packages/flowspace/src/index.ts#L155) |
| 视图表是写死的 Map，没有注册入口 | [nodes/index.ts](../packages/flowspace/src/client/nodes/index.ts) |
| 描述里有函数和 zod 对象，过不了 RPC | [types.ts](../packages/flowspace/src/core/nodes/types.ts) |
| 一次只能走一个出口 | `ExecResult.route`、[schedulerTokens.ts:150](../packages/flowspace/src/core/schedulerTokens.ts#L150) |
| 执行器拿不到存储、提问、HTTP 等能力 | `ExecutionOptions` |
| 标题、说明必须是内置词典的键 | `titleKey`、`descKey` |
| 大量按类型名或 `family === "data"` 的特判 | [connect.ts](../packages/flowspace/src/core/connect.ts) 等 44 个文件 |
| 事件口、流式输入、容器靠白名单与正则 | [connect.ts:89](../packages/flowspace/src/core/connect.ts#L89)、[interactions.ts:87](../packages/flowspace/src/core/nodes/interactions.ts#L87) |

已有、可直接沿用：配置版本与 `migrate`、缺插件占位并保留数据与连线、Host 边界校验、记账、QuickJS worker、静态求值。

## 七、路线

| 步骤 | 内容 | 验收 |
| --- | --- | --- |
| 0 | 修依赖链接；提交在途改动；修审查缺陷 A–G | `pnpm check` 与集成冒烟通过 |
| 1 协议内核 | 清单与端口模板；清单随快照下发浏览器；连线规则由清单推导；多出口；27 个内置节点迁移 | 端口 41 组一致；节点目录之外不再出现 `flowspace/xxx` 字面量（扇出等结构节点除外） |
| 2 插槽切片 | 身份 / 背景 / 对话、悬停展开、最终提示词预览 | 同一便签换槽即换位置；预览与真实请求一致 |
| 3 写节点 | `ctx` 能力、脚本节点、文件夹节点、授权、热更新 | 不改 FlowSpace 源码写出并使用一个节点 |
| 3b 外部连接 | 节点包、连接、起点投递契约、不可信标记、样例试拉（第八节） | 只靠一个文件夹做出 Gmail 收信触发器；杀进程重启不丢不重 |
| 4 插槽补全 | 技能、能力、收尾、装备包、规则类数据节点的 `read` | 换装擂台模板可用 |
| 5 生态 | 组合节点、插件 SDK 与 React 视图、Agent 写节点、导出依赖清单 | 第三方插件端到端可用 |

第 1 步是其余一切的前提：插槽本质上就是 `read`、`tool`、`check` 三个面，先有协议，插槽和自定义节点都是自然延伸。

## 八、外部系统：连接与起点

以"Gmail 收到邮件"为标尺：别人只按协议写一个文件夹，就能接进画布，且可靠。

### 8.1 节点包

分发单位是**包**，不是单个节点。一个包共享账号与代码：

```
gmail/
  pack.json         名称、版本、连接声明、节点列表
  trigger.js        起点：收到邮件
  reply.js          步骤 + 工具：回复邮件
  search.js         工具：搜索邮件
  tests/*.json      自带用例（录制的响应）
```

### 8.2 连接

包声明需要什么账号，**登录、存储、刷新、注入全部由 Host 完成，节点代码永远拿不到令牌**。

```json
"connections": {
  "google": {
    "type": "oauth2-pkce",
    "authorize": "https://accounts.google.com/o/oauth2/v2/auth",
    "token": "https://oauth2.googleapis.com/token",
    "scopes": ["https://www.googleapis.com/auth/gmail.readonly"],
    "hosts": ["gmail.googleapis.com"],
    "client": "user-provided"
  }
}
```

- 类型：`oauth2-pkce`、`api-key`、`basic`。其他方式走插件级。
- 节点写 `ctx.connection.get({ url })`，Host 校验域名、附加令牌、处理 401 刷新与 429 退避。跨域重定向不带令牌。
- 复用 DSH：`credentials` 的凭据记录（`modifyRecord` 独占写，文档明确用于防止并发轮换刷新令牌）、`authorization` 的登录流程（`registerFlow`）、`webServer.register` 的回调路由。回调路由能否绕过 Web 登录校验【待测】。
- 一个包可登录多个账号，节点上选用哪个；画布与模板只存账号引用，导出时剥离。
- **限度**：DSH 文档说明本地凭据文件以同一系统用户可读，拥有 shell 的 Agent 读得到。我们能防节点代码，防不了完全访问的 Agent，界面要说清楚。

### 8.3 起点的三种形态

| 形态 | 适合 | 运行方式 |
| --- | --- | --- |
| `poll` | 默认。无需公网地址，绝大多数服务够用 | 沙箱，每次短时执行 |
| `webhook` | 对方主动推送 | Host 收请求 → 沙箱 `verify` 与 `map`；需要用户自备公网入口 |
| `stream` | WebSocket、SSE | Host 持有连接并重连，逐帧交给沙箱 `map` |

原始 TCP（如 IMAP IDLE）只能用插件级。

### 8.4 投递契约

节点只需返回 `{ events: [{ id, value, files? }], cursor, gap? }`。其余由 Host 保证：

1. **事件与游标一次原子写入**发件箱，写完才算消费。
2. **去重**：按"节点 + 事件 id"，保留期可配。运行 ID 由事件 id 派生，重投不会开第二次运行。
3. **至少一次**：崩溃后重拉或重投，结合 2 达到不丢不重地**启动**运行。运行内的副作用（如发邮件）不在此列，按现有"重启不重放"处理。
4. **首次启用**默认只看之后的事件，可选回补最近 N 条。
5. **游标失效**时节点返回 `gap`，卡片明示"可能有遗漏"，不静默。
6. **每个起点独立调度**，有超时与退避，互不阻塞。
7. 总闸关闭时停止轮询并保留游标；重新打开时按"补 / 跳过 / 询问"处理积压。

事件到运行：每事件一次 / 攒批成列表 / 按键合并（如同一邮件会话）。附并发上限。**外部起点的忙时策略默认排队**，不是跳过。

### 8.5 现有触发器的差距【读码】

| 问题 | 位置 |
| --- | --- |
| 忙时默认 `skip`、冷却与每日上限都直接丢事件 | [interactions.ts](../packages/flowspace/src/host/nodes/interactions.ts) 的 `fire` |
| 先存状态再启动运行，中间崩溃就丢；`queued.shift()` 同理 | 同上 |
| 所有触发器在一个串行队列里逐个等待，一个慢全都慢 | `tick` |
| 模式是写死的枚举，无账号、无游标、无事件 id | [interactions.ts](../packages/flowspace/src/core/nodes/interactions.ts) 的 `triggerConfig` |

内置的定时、文件、Git、终端、看板触发器也应改用同一契约。

### 8.6 外部内容默认不可信

邮件正文可以由任何人写，里面可能藏着给 Agent 的指令。

- 起点产出的内容包带 `untrusted` 标记，经过数据节点、Agent 产出后**继续携带**，线上可见。
- 不可信内容**不能进身份槽**，也不能作为执行节点的程序名或 Git 操作。
- 步骤输入带此标记时，执行类操作**一律确认**。现有 E37 规定"会话处于完全访问模式则跳过确认"，在这里必须例外，否则一封邮件就可能触发命令。
- 注入 Agent 时用明确边界包裹，说明是外部数据。
- 用户可在节点上人工放行，经审阅节点修改后的内容视为可信。

### 8.7 写节点的体验

- **拉一条样例**：真实请求一次，不推进游标；样例钉住后，下游预览、模板、条件都能直接用它调试。
- **声明输出结构**，下游可选字段，不必猜。
- **动态选项**：`options("label")` 列出邮箱标签。
- **健康状态**：正常、需重新登录、限流、有遗漏、已停用。"需重新登录"进入统一等待清单。
- **录制回放**：样例可存为用例，离线测试不碰真实账号。
- **附件**是文件句柄，由 Host 下载落盘并限制大小，不进入沙箱内存。

### 8.8 原型验证

用假 Gmail 服务加沙箱实测，节点代码约 20 行：

| 场景 | 结果 |
| --- | --- |
| 首次启用忽略旧邮件；翻 3 页、过滤后 4 封 | 通过 |
| 提交前崩溃 / 提交后崩溃 / 启动后未确认崩溃 | 均恰好启动一次 |
| 令牌过期自动刷新；3 个并发 401 | 只刷新 1 次 |
| 连续 429 | 退避后成功 |
| 游标失效 | 重新同步，无重复，标记遗漏 |
| 访问未声明域名 | 拒绝 |
| 附件 | 以句柄传递，令牌不出现在事件与代码中 |

这是内存里的模拟，没有连真实 Gmail，也没有走真实 OAuth。

### 8.9 Gmail 的现实约束

- 历史游标通常至少保留一周，偶尔只有几小时，过期返回 404 并要求全量同步，所以 8.4 的 `gap` 必不可少。
- 推送通知可能延迟或丢失，官方建议仍要轮询兜底。默认轮询是对的。
- Google 项目处于"测试中"时，Gmail 权限的刷新令牌 7 天过期，测试用户上限 100；未经验证的公开应用也有警告与 100 人上限；改密码也会使令牌失效。因此包不内置客户端密钥，由用户填自己的 OAuth 客户端，并把"需重新登录"当作常态设计。

### 8.10 顺带可得

DSH 已有 MCP 客户端。可以做一个通用的"MCP 工具"步骤，把用户已配置的 MCP 服务器工具直接当步骤用，覆盖大量"动作类"集成；起点类仍靠本节协议【待测】。

## 九、待定

1. 文件夹节点默认放项目内还是用户目录？建议两处都扫描，项目内优先，同名时明确提示。
2. ~~2 级节点是否允许自带界面~~ 已改为允许沙箱 iframe 界面，实测可行，见调研第六节。
3. `read` 能否调用模型？建议不能，避免每次取值都花钱；需要时用 `run` 产出后写入资源。
4. 最终提示词预览能否用 `systemPrompt.assemble` 做无副作用诊断【待测】。
5. 会话重启后在 `agent/created` 重新注册插槽的时序【待测】，团队主管已有先例。
