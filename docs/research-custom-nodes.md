# 调研：节点如何做到高度可定义

2026-11-23。目标是 ComfyUI 那种程度：节点的端口、类型、界面、执行方式，乃至给应用加新能力，都能由作者决定。结论已并入 [节点协议设计稿](plan-node-protocol.md)。

## 一、各家让作者定义什么

| 系统 | 最值得学的 | 代价或教训 |
| --- | --- | --- |
| **ComfyUI V3** | 动态端口三件套：选项带出不同输入（DynamicCombo）、接一个长一个（Autogrow）、类型跟随连线（MatchType）；自定义类型；惰性输入；节点返回一张子图（expansion）；`fingerprint_inputs` 缓存；异步执行与进度图 | `execute` 改成无状态类方法，正是因为实例状态难管 |
| **ComfyUI 前端** | 注册控件、DOM 控件、侧栏、命令、快捷键、设置、右键菜单；服务端可加路由 | 早期靠改写内部原型，官方现已标记弃用；Nodes 2.0 换渲染器后，直接在画布上绘制的控件大面积失效 |
| **ComfyUI V4（PR，未合并）** | 包声明依赖、域名、路由；引擎对象只以**句柄**跨界；可选每包一个进程；附旧包转换器 | 动机原文：包直接触碰内部，"those change with every release, so packs break" |
| **n8n** | 表单能力最强：条件显示、动态选项、资源定位器、字段映射器；旧流程锁定旧节点版本 | 社区节点与运行时之间没有沙箱，2026 年 1 月出现伪装成集成的恶意包窃取 OAuth 令牌；官方验证因此禁止外部依赖、环境变量和文件访问 |
| **Langflow** | 改字段即回调 `update_build_config` 重塑表单；画布内直接改代码；输入标 `tool_mode` 就能给 Agent 用 | 代码在服务端直接执行，官方提供整体禁用开关 |
| **Dify** | 一个插件可混合工具、触发器、HTTP 端点、数据源；**Agent 策略**也能自定义 | 模型插件不能混合 |
| **Node-RED** | **配置节点**：多个节点共享一个连接；卡片上自带按钮；完整的编辑期钩子 | 无类型系统 |
| **Houdini** | 把一张网络封装成资产、提升参数、挂事件处理器（创建、连线变化、加载、删除）；名字含命名空间与版本，旧实例继续可用 | 学习曲线 |
| **Blender** | 同一个节点组可以是修改器、工具，**或两者都是** | — |
| **TouchDesigner** | 给任意组件挂扩展类与自定义参数页 | — |
| **Figma** | 逻辑在无浏览器 API 的沙箱里，界面在 iframe 里，靠消息通信；域名白名单 | 来回通信略繁琐 |
| **MCP Apps** | 界面放沙箱 iframe，JSON-RPC 通信，宿主传主题与标准 CSS 变量；规范标为稳定 | — |

Blender 的"修改器、工具或两者都是"与我们的"面"是同一个思路，说明方向成立。

## 二、三条规律

1. **自由来自正式的接缝，不是开放内部。** ComfyUI 花了四代才从"随便改内部"走到"调用表 + 句柄"。我们一开始就该给足接缝。
2. **界面不能画在宿主的画布上。** FlowSpace 正在把远景改成 Canvas 绘制，若允许自定义节点参与绘制，就会重演 Nodes 2.0。自定义界面只能是 iframe 或组件，远景由宿主按数据绘制。
3. **自由与安全要分级，让用户选。** 只给沙箱，做不了 ComfyUI 能做的事（任意 Python 库）；全放开，就是 n8n 的下场。

## 三、对照后发现上一版缺什么

| 维度 | 上一版 | 补充 |
| --- | --- | --- |
| 动态端口 | 按配置展开、显隐 | 加**接一个长一个**、**泛型**；再加代码兜底 `define(config, 连线) → 端口` |
| 类型 | 五种 + 命名空间类型 | 加**句柄**（数据库连接、浏览器页面、图像等由宿主持有的对象）与**转换器** |
| 卡片界面 | 只有声明式 | 加**沙箱 iframe**，作者可用任何前端技术 |
| 表单 | JSON Schema | 加条件显示、字段变化回调、自定义控件、资源选择器 |
| 执行 | `run` 一次 | 加惰性输入、缓存指纹、流式产出、批处理方式、**返回子图** |
| 生命周期 | 无 | 加创建、连线（可否决）、改配置、加载、删除、运行开始与结束 |
| 共享 | 只有账号连接 | 加**服务**：多个节点共用一个句柄，账号连接是其中一种 |
| 扩展应用 | 无 | 加**贡献点**，见第四节 |
| 语言与依赖 | 仅 JS 沙箱 | 加**进程包**：Node 或 Python，自带依赖 |
| 版本 | `migrate` | 加节点替换映射；旧流程锁定旧版本 |

## 四、贡献点：包能给应用加什么

一个包不只贡献节点：

| 贡献 | 例子 |
| --- | --- |
| `nodes` | 节点 |
| `types`、`converters` | 图像类型、图像转文字 |
| `widgets` | 表单控件：颜色轮、日历、地图 |
| `views` | 卡片界面、检查器面板、浮窗、侧栏页 |
| `slots` | Agent 的新插槽，如"记忆" |
| `strategies` | Agent 的收尾或重试策略 |
| `services`、`connections` | 共享句柄与账号 |
| `events` | 新的事件种类 |
| `commands`、`menus` | 命令面板、右键菜单、快捷键 |
| `templates`、`themes`、`locales` | 模板、主题、语言 |

**内置功能也用同一套贡献点实现**，这是检验协议够不够用的唯一办法。

不开放：改文档内部结构、改调度器内部、读其他节点的私有状态、自绘连线与画布。需要改图时提交图补丁，由宿主校验并进入撤销栈。

## 五、自由度阶梯

| 级别 | 能力 | 隔离 | 启用方式 |
| --- | --- | --- | --- |
| 0 组合 | 选节点封装、提升参数 | 无代码 | 直接可用 |
| 1 脚本 | 画布里写 JS | WASM 沙箱 | 直接可用 |
| 2 沙箱包 | JS 逻辑 + iframe 界面 | WASM + 独立来源 iframe | 授权声明的能力 |
| 3 进程包 | Node 或 Python，任意依赖、本地模型、GPU | 独立进程、独立依赖；**不是安全沙箱** | 明确警告后信任 |
| 4 插件 | 进程内，全部 DSH 接口与 React | 无 | DSH 插件安装 |

五级共用一份清单与同样的面，从 1 升到 4 不用重写节点定义。第 3 级是"像 ComfyUI"的关键：依赖冲突由每包一个进程解决，ComfyUI 自己也在往这走（pyisolate、V4）。

## 六、实测

**端口**：在原有四种写法上加泛型、增长、嵌套选项，原型得到预期结果：未连时为任意类型；连上列表后同组端口全部变列表；冲突与越界类型被拒；增长受上下限约束，断开中间一根不丢后面的；两层嵌套选项正确显隐。

**沙箱 iframe 界面**（Chrome 157 无头，模拟缩放平移的画布）：

| 项目 | 结果 |
| --- | --- |
| 读父页面、本地存储、跳转顶层、联网 | 全部被阻止，来源为 `null` |
| 消息往返 | 约 0.3 ms |
| iframe 死循环 1.5 秒 | 画布最长停顿 18 ms，**不卡主界面** |
| 10 / 30 个同时平移缩放 | 60 帧，与普通 DOM 无差别 |
| 60 个 | 50 帧，最长 50 ms；同数量普通 DOM 为 59 帧 |

结论：可行，同屏挂载上限取 24 到 30 个，其余用静态摘要。iframe 会吞掉滚轮、拖拽与快捷键，所以未聚焦时盖一层透明遮罩，点击进入后才放行。这是空闲内容的 iframe，内部有重动画时会更差。

## 七、界面协议

直接采用 MCP Apps 的做法：沙箱 iframe、JSON-RPC、初始化时传主题、尺寸与能力，用标准 CSS 变量换肤。好处是现成的 MCP App 有机会直接变成卡片，作者也不用学新东西。是否逐条兼容待做时决定。

界面能做的事：读写自己的配置与状态、调用自己的 `actions`、申请尺寸、弹出浮窗、请求宿主选文件或账号。逻辑面与界面面分离，界面关掉不影响运行。

每个节点必须提供一份**纯数据摘要** `summary(state) → { title, detail, status, thumbnail? }`，供精简卡、远景绘制、小地图、运行记录使用。

## 八、执行语义补充

```js
export default {
  needs({ inputs, config }) {},          // 惰性：返回还需要哪些输入
  fingerprint({ config }) {},            // 缓存：值不变就复用上次结果
  async *run({ inputs, config }, ctx) {  // 可 yield 多次，流式产出
    yield ctx.progress(0.5, { preview });
    yield { out: packet };
    return ctx.expand(subgraph);         // 返回子图，由调度器展开
  },
  hooks: {
    onCreate, onConnect,                 // onConnect 可否决并说明原因
    onConfigChange,                      // 可重塑表单与端口
    onLoad, onDelete, onRunStart, onRunEnd,
  },
  actions: { refresh },                  // 卡片按钮
};
```

子图展开：扇出已经会在运行中把节点加进参与者（`runFanout.ts:106`），但那些节点是预先生成的；任意插入新节点尚未验证，依赖先修审查缺陷 A（参与者必须动态维护）。

## 九、来源

ComfyUI：[V3 迁移](https://docs.comfy.org/custom-nodes/v3_migration) · [执行模型](https://docs.comfy.org/development/comfyui-server/execution_model_inversion_guide) · [节点展开](https://docs.comfy.org/custom-nodes/backend/expansion) · [惰性求值](https://docs.comfy.org/custom-nodes/backend/lazy_evaluation) · [前端钩子](https://docs.comfy.org/custom-nodes/js/javascript_hooks) · [对象与劫持](https://docs.comfy.org/custom-nodes/js/javascript_objects_and_hijacking) · [路由](https://docs.comfy.org/development/comfyui-server/comms_routes) · [注册表规范](https://docs.comfy.org/registry/standards) · [V4 API PR](https://github.com/Comfy-Org/ComfyUI/pull/17647) · [节点替换 PR](https://github.com/Comfy-Org/ComfyUI/pull/12014) · [pyisolate](https://github.com/Comfy-Org/pyisolate) · [Nodes 2.0 兼容问题](https://github.com/Comfy-Org/ComfyUI_frontend/issues/7594) · [子图](https://docs.comfy.org/interface/features/subgraph)

n8n：[界面元素](https://docs.n8n.io/integrations/creating-nodes/build/reference/ui-elements/) · [版本](https://docs.n8n.io/integrations/creating-nodes/build/reference/node-versioning/) · [验证规范](https://docs.n8n.io/integrations/creating-nodes/build/reference/verification-guidelines/) · [供应链攻击](https://thehackernews.com/2026/01/n8n-supply-chain-attack-abuses.html) · [Endor Labs 分析](https://www.endorlabs.com/learn/n8mare-on-auth-street-supply-chain-attack-targets-n8n-ecosystem)

其他：[Langflow](https://docs.langflow.org/components-custom-components) · [Dify](https://docs.dify.ai/en/develop-plugin/getting-started/choose-plugin-type) · [Node-RED 编辑器](https://nodered.org/docs/creating-nodes/node-html) · [Node-RED 配置节点](https://nodered.org/docs/creating-nodes/config-nodes) · [Houdini 资产](https://www.sidefx.com/docs/houdini/assets/intro.html) · [Houdini 事件](https://www.sidefx.com/docs/houdini/hom/locations.html) · [Blender 节点组](https://docs.blender.org/manual/en/latest/interface/controls/nodes/groups.html) · [TouchDesigner 扩展](https://docs.derivative.ca/Extensions) · [Figma 插件](https://developers.figma.com/docs/plugins/how-plugins-run/) · [VS Code Webview](https://code.visualstudio.com/api/extension-guides/webview) · [MCP Apps](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)

局限：V4 PR 页面很长，后半部分只读到摘要；它未合并，可能改变。Houdini 视图状态页 404，未覆盖。部分结论来自搜索摘要。
