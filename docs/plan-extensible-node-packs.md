# FlowSpace 可扩展自定义节点、外部触发器与可定义架构升级计划

> **执行说明**：请按「Step 0 → Step 6（含 2a/2b/2c、3a/3b/3c/3d/3e）」顺序小步推进，每一步独立通过构建与测试验收后再进入下一步。历次审查变更摘要见文末附录。

---

## Context

FlowSpace（目标基线 `@deepseek-ai/dsh@0.2.2-rc.3`，Node.js `>=24.9.0`，`pnpm@11.21.0`）当前仅支持编译期写死在 Host 与 Client 产物中的 27 个内置 `flow` 节点，以及单一固定枚举的 `TriggerService`：
1. **双端注册表静态割裂**：`packages/flowspace/src/core/nodes/registry.ts` 与 `packages/flowspace/src/client/nodes/index.ts` 在构建期各自打包，`NodeDescriptor` 含不可序列化的 `ports(config)` 函数与 `z.ZodType` 实例，动态注册的节点无法跨 RPC 在浏览器端呈现端口、表单或卡片。
2. **连线、调度与审批规则硬编码散落**：`graphAdvance.ts`、`connect.ts:89`、`interactions.ts:92`、`documentPatch.ts:209/1013-1186`、`operatorService.ts:125/762/789/859`、`nodeFields.ts:173-189`、`documentService.ts:638-649` 等路径依赖 `flowspace/*` 前缀判断，自定义节点既发不出状态事件，也会绕过导演与操作员的副作用、人工门禁与触发器启停审批；同时存在已核实的基线缺陷 A–H。
3. **缺少可扩展节点包与安全隔离边界**：缺少声明式动态端口（条件显隐、按项展开、有序多分支类型推导、自动增长、泛型匹配、自定义类型）、缺少静态权限清单、缺少隔离运行时（QuickJS WASM 沙箱池 + 按需 Node 24 / Python 受管子进程）与双层沙箱 `iframe` 微件界面。

**目标架构**：在兼容现有 `FlowspaceDocument`（v1）存档与 DSH 原生持久化会话边界的前提下，建立静态清单先行、多面（Faces）统一、端口/类型/执行/界面可定义、默认闭合授权的节点包（Pack）体系。演进顺序为：Step 0 基线缺陷收口 → Step 1 协议、连线规则与 5 样例纯函数契约测试 → Step 2a/2b 端口迁移与权限去硬编码 → Step 2c Agent 插槽拼装 → Step 3a/3b/3c 沙箱、工具审批与污点护栏 → Step 3d 消息端口与消息线 → Step 3e 技能、收尾与装备包 → Step 4 外部连接与独立域触发器 → Step 5 双层沙箱微件 → Step 6 Node/Python 进程包与同进程句柄。

---

## 零、执行前置准备与工程约束

### 0.1 环境修复、备份与构建规范

1. **修复损坏的 `pnpm` 目录联接**
   - 本仓库 `node_modules` 与 `packages/flowspace/node_modules` 可能残留跨 worktree 的损坏目录联接（junction），直接运行 `pnpm check` 会报 `ERR_MODULE_NOT_FOUND`。
   - 开工前先检查并停止任何正在运行的 `pnpm dev` / `dev:mock` 进程（防止锁文件或并发写坏 `lib/client.js`）；若链接异常，按以下顺序修复，不得提交 `pnpm-lock.yaml` 意外改动：
     - Windows 下使用 `cmd /c rmdir /s /q node_modules` 与 `cmd /c rmdir /s /q packages\flowspace\node_modules` 移除目录联接本身（禁止使用会跟进联接删除 `.pnpm` 目标存储的命令）；
     - 执行 `pnpm install --prefer-offline`；
     - 执行 `git checkout -- pnpm-lock.yaml`；
     - 所有新增或修改的源码与脚本统一使用 **LF（`\n`）** 换行符。
2. **文件备份与在途改动保护**
   - 编辑仓库内已有文件前必须运行：`node scripts/backup.mjs <文件路径...>`。
   - 保留工作区已有的在途文件（如 `packages/flowspace/src/host/snapshotFeed.ts`、`packages/flowspace/test/snapshot-feed.test.ts`、`docs/*.md`；根目录 0 字节空文件 `InteractionViews.tsx` 忽略或经用户确认后处理，切勿误删 `packages/flowspace/src/client/nodes/InteractionViews.tsx`）。
   - 禁止在同一工作区同时启动两个 dev watcher 进程。
3. **`$DSH_HOME` 解析约定**
   - 对齐 `scripts/install.mjs:22` 与 DSH `profile-boot` 行为，提供统一辅助函数 `resolveDshHome()`：**在每次调用时动态读取 `process.env.DSH_HOME?.trim() || join(homedir(), ".dsh")`**。不得在模块顶层常量中静态求值一次，以便集成测试与沙盒启动器在模块导入后覆盖 `process.env.DSH_HOME`。单测对未设置、空串、空白、相对路径、`~` 开头几种取值，逐项对照 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome` 结果（该包仅作 `devDependencies`）；不一致时以 DSH 为准修正本函数。
4. **多入口编译、包根路径定位、可选服务依赖与 SDK 解析**
   - 修改 `src/index.ts` 的 `@Remote` 方法或签名后，先运行 `pnpm build` 重新生成 `lib/typert.{host,remote-client}.{js,d.ts}`，再运行 `pnpm typecheck`。
   - 新增双端共享文件时同步加入 `packages/flowspace/tsconfig.client.json` 的 `include`，且不得引用任何 `node:*` 模块。
   - **多入口编译与包根路径定位**：在 `scripts/compiler.mjs`（含 `buildAll` 与 `createIncrementalBuilder`）注册三个额外构建入口输出至 `lib/`：
     1. `src/sdk/index.ts` → `lib/sdk.js` + `lib/sdk.d.ts`（并在 `packages/flowspace/package.json` 的 `"exports": { "./sdk": ... }` 与 `"files"` 中声明）；
     2. `src/host/packs/sandbox-worker.ts` → `lib/sandbox-worker.js`；
     3. `src/host/packs/node-pack-runner.ts` → `lib/node-pack-runner.js`。
     定位 Worker 与子进程引导脚本时，沿用 `packages/flowspace/src/host/nodes/judge/code.ts:11` 的包根解析方式（避免 `tsx --test` 直接从 `src/` 运行时相对路径落回 `src/`）：
     ```ts
     const pkgRoot = import.meta.resolve("dsh-flowspace/package.json");
     const sandboxWorkerUrl = new URL("./lib/sandbox-worker.js", pkgRoot);
     const nodeRunnerPath = fileURLToPath(new URL("./lib/node-pack-runner.js", pkgRoot));
     const pyRunnerPath = fileURLToPath(new URL("./python/py_runner.py", pkgRoot));
     ```
   - **DSH 子包按可选依赖接入**：`@deepseek-ai/dsh-credentials`、`@deepseek-ai/dsh-authorization`、`@deepseek-ai/dsh-host-webserver`、`@deepseek-ai/dsh-user-approval`、`@deepseek-ai/dsh-subprocess` 仅在 `packages/flowspace/package.json` 的 `devDependencies` 中声明供 `import type` 使用，不在 Host 顶层写运行时硬导入；运行期统一沿用 `packages/flowspace/src/host/dshServices.ts:169` 的 `optionalService(ctx, ...)` 获取，确保缺省可选服务的精简 Profile 仍能正常启动。
   - **`dsh-flowspace/sdk` 解析**：节点包默认无需导入任何外部模块；QuickJS 沙箱加载器直接内置映射 `"dsh-flowspace/sdk"`；同时 `packScanner` 在 `${resolveDshHome()}/flowspace/packs/node_modules/dsh-flowspace` 与 `<workspace>/.flowspace/node_modules/dsh-flowspace`（仅当 `<workspace>/.flowspace/packs/` 存在时）维护指向当前 `dsh-flowspace` 包目录的 junction / symlink，并自动写入 `<workspace>/.flowspace/.gitignore`（忽略 `node_modules/`），兼顾编辑器类型提示与 Node 进程包解析。
   - **`.ts` 类型擦除约束**：使用 Node 24 内置 `module.stripTypeScriptTypes(code, { mode: "strip" })` 时，仅支持可擦除类型语法（不支持 `enum`、`namespace`、参数属性 `constructor(public x)`）；捕获 `SyntaxError` 时向作者返回具体行号与语法限制说明。

---

## 一、统一节点包与可定义协议（Core Protocol）

### 1.1 静态 JSON 清单授权、`codeSha256` 口径与单包开发模式

1. **默认严格模式（零代码预执行 + 确定性哈希绑定）**
   - 节点包（`sandbox` / `node` / `python`）的全部元数据、端口模板、配置 Schema、权限与贡献点必须静态声明在 `pack.json` 中；Host 扫描目录只解析 JSON，不执行任何代码。
   - **`codeSha256` 计算口径**：递归遍历 `packDir` 下除排除项外的全部常规文件，将相对路径统一为 POSIX 斜杠（`/`）后按 UTF-8 字节序排序，依次以 `relPath + "\0" + fileBytes + "\0"` 计算 SHA-256：
     - **排除列表**：`.git/`、`node_modules/`、`.venv/`、`venv/`、`__pycache__/`、`*.pyc`、`.pytest_cache/`、`.mypy_cache/`、`.DS_Store`、`Thumbs.db`、`*.tmp`；
     - **软链接边界检查**：若包目录内存在符号链接或目录联接且 `realpath` 超出 `packDir`，扫描器直接拒绝该包并报错。
   - 普通包（含工作区随仓库克隆的包、导入包）须经用户审阅权限并点击“信任启用”（在 `trusted_packs` 表记录 `packId + version + codeSha256 + permissionsHash + runtime`）后方可执行；受控文件任一字节变化即回到“待重新确认”状态。
2. **单包显式“开发模式（Dev Mode）”**
   - 用户可在 `PacksSurface` 抽屉中针对单个本地包目录手动开启“开发模式”（不对 `<workspace>/.flowspace/packs/` 默认开启）。
   - 开发模式下修改代码或端口/表单声明后，经 250ms 防抖自动重载并递增 `catalogRevision`；一旦检测到 `pack.json` 的 `runtime` 变更或 `permissions` / `connections` 范围扩大，立即挂起热重载并要求用户重新确认授权。

### 1.2 协议类型定义（`src/sdk/index.ts` 与共享契约）

```ts
export type LocalizedText = string | { zh: string; en: string; [locale: string]: string };

/** 运行期实际载荷允许的数据类型（不包含 "any"） */
export type BuiltInDataType = "text" | "list" | "record" | "signal" | "file";
/**
 * 自定义类型 ID：格式为 `${pack.id}/${typeName}`，不要求包名含点号（如 "py-csv/dataset-handle" 或 "acme.media/image"）
 * 正则：`/^(?!flowspace\/)[a-z0-9][a-z0-9._-]{1,62}\/[a-z0-9][a-z0-9._-]{0,62}$/`
 */
export type CustomTypeId = `${string}/${string}`;
export type ValueDataType = BuiltInDataType | CustomTypeId;

/** 端口声明允许的数据类型（"any" 仅用于端口通配匹配，不得进入 FlowContent.dataType） */
export type PortDataType = ValueDataType | "any";

/** 端口显隐、类型分支与表单字段显隐共用的复合布尔条件 */
export type PortCondition = {
  field?: string;
  eq?: JsonValue;
  neq?: JsonValue;
  in?: JsonValue[];
  notEmpty?: boolean;
  and?: PortCondition[];
  or?: PortCondition[];
  not?: PortCondition;
};

/** Agent 引用线插槽（第 1.7 节）。"inject" 即现有的引用注入，与第 1.6 节消息线无关；"task" 只用于面板展示接续线，不写入引用线 */
export type AgentReferenceSlot =
  | "identity"
  | "context"
  | "inject"
  | "skill"
  | "tool"
  | "check"
  | "task";

/** 本轮实装的节点面（"stream" | "write" 列入二期预留） */
export type NodeFace =
  | "run"
  | "tool"
  | "poll"
  | "webhook"
  | "manual"
  | "sample"
  | "options"
  | "actions"
  | "message"
  | "read"
  | "check"
  | "migrate";

/**
 * 宿主统一管理的触发器调度与护栏配置（挂载在 FlowNode.trigger，不放入包作者的 node.config；
 * 内置 flowspace/trigger 在加载文档时统一迁移至此字段，仅含可编辑配置，不含任何运行态标志）
 */
export interface NodeTriggerPolicy {
  enabled: boolean;
  intervalSec?: number;                    // poll 轮询间隔（秒），默认 60，范围 5..86400
  cooldownSec?: number;                    // 最小触发间隔（秒）
  dailyLimit?: number;                     // 每日运行上限
  busy?: "queue" | "skip" | "interrupt";   // 外部起点默认 "queue"，纯时钟起点默认 "skip"
}

export interface PackManifest {
  protocol: 1;
  id: string;                              // `^(?!flowspace$)[a-z0-9][a-z0-9._-]{1,62}$`
  version: string;                         // SemVer，如 "0.1.0"
  title: LocalizedText;
  description?: LocalizedText;
  author?: string;
  runtime: "sandbox" | "node" | "python";
  entry?: string;                          // 相对路径，如 "./index.ts" | "./nodes.py"
  isolation?: {
    dedicatedProcess?: boolean;            // 仅 node/python 有效，默认 false
    memoryLimitMb?: number;                // sandbox 默认 32，进程包默认 256
    cpuSliceMs?: number;                   // sandbox 单次同步执行片 CPU 上限，默认 500ms
    timeoutMs?: number;                    // 单步实际执行超时（不含池排队与 ctx.llm 等待），默认 30_000ms
  };
  python?: {
    requires?: string;                     // 默认 ">=3.10"
    wheelsOnly?: boolean;                  // 默认强制 true（传 --only-binary :all:）
    dependencies?: string[];
  };
  permissions: {
    hosts?: string[];                      // 匿名 HTTP 允许的具体域名列表（禁 `*` 与私网/回环 IP）
    connections?: string[];                // 允许调用的本包 connections 键名
    llm?: boolean;
    vars?: "none" | "read" | "write";
    files?: "none" | "spill-only" | "workspace-read" | "workspace-write";
    webhook?: boolean;
  };
  connections?: Record<string, ConnectionDeclaration>;
  contributes: {
    nodes?: ManifestNodeDecl[];
    types?: CustomTypeDecl[];
    converters?: TypeConverterDecl[];
    widgets?: Record<string, WidgetDecl>;
    templates?: unknown[];
    commands?: unknown[];
    locales?: Record<string, Record<string, string>>;
    agentStrategies?: unknown[];
  };
}

/** 外部账号连接声明：域名/基地址绑定在连接或账号记录上，不由节点 config 传入 */
export interface ConnectionDeclaration {
  type: "oauth2-pkce" | "api-key" | "basic";
  title: LocalizedText;
  description?: LocalizedText;
  /** 固定服务填具体域名白名单；自托管实例设 allowUserBaseUrl: true 由用户在登录账号时绑定 boundOrigin */
  hosts?: string[];
  allowUserBaseUrl?: boolean;
  oauth2?: {
    authorizeUrl: string;
    tokenUrl: string;
    scopes: string[];
    /** "user-provided" 由用户在授权弹窗填写 Client ID；或由包声明公开 clientId（严禁在 pack.json 放密钥） */
    client: "user-provided" | { clientId: string };
    /** 允许用户在授权弹窗选填 clientSecret（受管存入 ctx.credentials GrantRecord） */
    allowClientSecret?: boolean;
    /** 附加到授权地址的静态参数，如 { access_type: "offline", prompt: "consent" } */
    extraAuthParams?: Record<string, string>;
  };
  apiKey?: {
    in: "header" | "query";
    name: string;
    prefix?: string;
  };
}

/** FlowSpace 连接账号元数据记录（存于 connection_accounts 表，不含明文令牌） */
export interface ConnectionAccountRecord {
  id: string;                              // 16 位小写字母数字 ID
  packId: string;
  connectionKey: string;
  label: string;
  boundOrigin?: string;                    // allowUserBaseUrl=true 时锁定的规范化 origin
  oauthClientId?: string;
  credentialKey: `dsh-flowspace/conn-${string}`;
  status: "active" | "reauth_required" | "revoked";
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface NodeCapabilities {
  resourceOnly?: boolean;
  callsModel?: boolean;
  runsCode?: boolean;
  /** 仅为作者自报；Host 一律以第 2.2.4 节 hasSideEffects(node) 为准 */
  sideEffects?: boolean;
  needsHuman?: boolean;
  emitsTriggerTokens?: boolean;
  exposesAgentTool?: boolean;
  acceptsEvents?: boolean;
  emitsStatusEvents?: boolean;
  acceptsStream?: boolean;
  writableContainer?: boolean;
}

export interface FieldUiMeta {
  label?: LocalizedText;
  placeholder?: LocalizedText;
  help?: LocalizedText;
  widget?:
    | "text"
    | "textarea"
    | "code"
    | "number"
    | "slider"
    | "select"
    | "dynamic-select"
    | "connection"
    | "model"
    | "file";
  connectionKey?: string;
  mono?: boolean;
  rows?: number;
  order?: number;
  visibleWhen?: PortCondition;
}

export interface ManifestNodeDecl {
  flowType: `${string}/${string}`;
  version: number;
  family: "logic" | "data" | "trigger" | "human" | "exec" | "container";
  icon: string;
  title: LocalizedText;
  description?: LocalizedText;
  faces: NodeFace[];
  configSchema: Record<string, unknown>;
  ui?: Record<string, FieldUiMeta>;
  toolSchema?: {
    name?: string;
    description: LocalizedText;
    parameters: Record<string, unknown>;
  };
  ports: PortTemplate[];
  /** 可选消息端口，每个节点至多 1 个，见第 1.6 节；不属于 PortTemplate */
  messagePort?: MessagePortDecl;
  widget?: {
    id: string;
    defaultHeight?: number;
    minHeight?: number;
    maxHeight?: number;
  };
  actions?: Array<{ id: string; label: LocalizedText; confirm?: LocalizedText }>;
  size?: { compact: [number, number]; full: [number, number] };
  capabilities: NodeCapabilities;
  quickCreate?: { canvas: boolean; afterContinuationOut?: boolean; afterReferenceOut?: boolean };
}

export interface MessagePortDecl {
  label?: LocalizedText;
  send?: boolean;                          // 默认 true
  receive?: boolean;                       // 默认 true；为 true 时 faces 必须包含 "message"
  maxLinks?: number;                       // 默认 16
}

export interface CustomTypeDecl {
  id: CustomTypeId;
  title: LocalizedText;
  color?: string;
  representation: "json" | "spill" | "handle";
  schema?: Record<string, unknown>;
  serializableToText?: boolean;
}

export interface TypeConverterDecl {
  from: ValueDataType;
  to: ValueDataType;
  nodeFlowType: `${string}/${string}`;
  lossy?: boolean;
}

export interface WidgetDecl {
  entry: string;
  surface: "card" | "inspector" | "both";
}

export interface PackSummary {
  id: string;
  version: string;
  title: LocalizedText;
  description?: LocalizedText;
  runtime: PackManifest["runtime"];
  location: "user" | "workspace";
  trustState: "trusted" | "untrusted" | "modified" | "disabled" | "error" | "circuit_open";
  devMode: boolean;
  permissions: PackManifest["permissions"];
  connections?: Record<string, ConnectionDeclaration>;
  error?: string;
}

export interface CatalogResponse {
  catalogRevision: number;
  packs: PackSummary[];
  nodes: ManifestNodeDecl[];
  types: CustomTypeDecl[];
  converters: TypeConverterDecl[];
  widgets: Record<string, { packId: string; html: string; surface: WidgetDecl["surface"] }>;
}
```

### 1.3 端口模板、严格连线匹配、`resolvedPorts` 水合与输入输出值形状

1. **端口规格与模板定义**
   ```ts
   export interface PortSpec {
     id: string;
     role: "continuation" | "reference" | "event";
     direction: "in" | "out";
     dataType: PortDataType;
     /** 标记此引用输出口专供 Agent 挂载：工具口或收尾检查口 */
     purpose?: "tool" | "check";
     typeGroup?: `$${string}`;
     allowedTypes?: ValueDataType[];
     labelKey?: string;
     label?: LocalizedText;
     fixed?: "error";
   }

   export type PortTypeCase = {
     when: PortCondition;
     dataType: PortDataType;
   };

   export type PortTemplate =
     | {
         kind: "fixed";
         id: string;
         role: "continuation" | "reference" | "event";
         direction: "in" | "out";
         dataType?: PortDataType;
         purpose?: "tool" | "check";       // 仅允许在 role="reference" && direction="out" 上声明
         typeCases?: PortTypeCase[];
         defaultDataType?: PortDataType;
         typeGroup?: `$${string}`;
         allowedTypes?: ValueDataType[];
         label?: LocalizedText;
         labelKey?: string;
         fixed?: "error";
         when?: PortCondition;
       }
     | {
         kind: "each";
         field: string;
         /** 自定义包默认使用 `${field}:` 防撞名；仅内置 condition/template 显式设 "" 以兼容旧存档 */
         idPrefix?: string;
         itemIdField?: string;
         itemLabelField?: string;
         role: "continuation" | "reference";
         direction: "in" | "out";
         dataType: PortDataType;
         typeGroup?: `$${string}`;
         allowedTypes?: ValueDataType[];
         when?: PortCondition;
       }
     | {
         kind: "grow";
         prefix: string;
         min: number;
         max: number;
         role: "continuation" | "reference";
         direction: "in" | "out";
         dataType: PortDataType;
         typeGroup?: `$${string}`;
         allowedTypes?: ValueDataType[];
         when?: PortCondition;
       };
   ```
   `evalPortTemplates` 按 `(role, direction, id)` 检查唯一性并拒绝空 ID；`merge-sort` 的出口使用 `typeCases: [{ when: { field: "output", eq: "text" }, dataType: "text" }], defaultDataType: "list"`，保证缺省 `output` 时还原为 `"list"`。

2. **连线类型匹配规则（`connect.ts`，严格规则只约束自定义节点与泛型口，内置节点行为不变）**
   - **工具口约束（`purpose: "tool"`）**：
     1. `output.purpose === "tool"` 仅允许通过 `kind === "reference"` 连向 `target.kind === "agent"`（连向任何非 Agent 节点返回 `"flow_tool_agent_only"`），且禁止携带 `snapshotContent` / `snapshotText`；
     2. 从 `purpose: "tool"` 端口或内置 `flowspace/exec-terminal` / `flowspace/exec-git` 连向 Agent 时自动设 `edge.slot = "tool"`；旧存档中 `exec-terminal` / `exec-git` 指向 Agent 且缺省 `slot` 的引用线归一按 `slot: "tool"` 解释（不再拼装空便签胶囊）。
   - **收尾检查口（`purpose: "check"`）**：与工具口同规则，只能以引用线连向 Agent，自动设 `edge.slot = "check"`。
   - **泛型口严格匹配（`typeGroup`）**：
     - 凡来源口或目标口带有 `typeGroup`（如 `$T`），无论 `continuation` 还是 `reference` 线，**一律严格按类型匹配，禁止隐式转为 `"text"`**：未收敛时校验对端类型位于 `allowedTypes` 内；已收敛为具体类型 `T` 时要求对端类型等于 `T`（或对端也是未收敛且 `allowedTypes` 含 `T` 的泛型口），否则拒绝并返回 `"flow_type_mismatch"`。
   - **普通端口连通与受限文本转换**：
     1. `output.dataType === input.dataType`（含相同 `CustomTypeId`）直接连通；
     2. 非泛型口 `input.dataType === "any"` 直接连通；
     3. `kind === "continuation"` 时，任意输出类型可连入 `input.dataType === "signal"` 的启动口；
     4. **内置节点保持现状**：目标为内置 `flow` 节点（`flowType` 以 `flowspace/` 开头）且端口不带 `typeGroup` 时，`reference` 与 `continuation` 的现有判定原样保留。例如扇出、合流、映射、过滤、排序、去重、累积 7 个节点的 `list` 引用口继续接受 Agent、便签、终端、Git、Changes、变量、常量的文本转换。唯一例外是 `exec-terminal` / `exec-git` 的引用线连向非 Agent 节点：旧画布里可能存在，它一直只传空文本，自 Step 2a 起新建时拒绝、加载时标“断开”（见第 3 条），不抛错；画布 `File` 节点经 `reference` 连向内置 `fanout` 或 `list` 输入的数据节点时按路径列表连通（`connect.ts:52`）；目标为 `target.kind === "agent"` 的非工具 `reference` 线保持快照/文本注入；
     5. **自定义节点的文本转换边界**：当 `output.dataType !== input.dataType` 且目标为**自定义** `flow` 节点端口时，**仅当 `input.dataType === "text"`**（且来源为内置类型或声明了 `serializableToText: true` 的自定义类型）才允许 `convert: "text"`；目标为 `"file"`、`"list"`、`"record"` 或 `CustomTypeId` 的引用口/接续口一律拒绝异型输入（返回 `"flow_type_mismatch"`），防止便签或看板误接入 `csv_file` 等非文本端口。

3. **`portsOf(node)` 在线求值与 `resolvedPorts` 局部水合**
   - **描述存在时（`descriptorOf(node.flowType)` 已注册）**：实时按最新 `descriptor` 与 `node.config` 求值生成端口，仅从 `node.resolvedPorts` 局部水合依赖连线的两项状态（`grow` 已展开槽位与 `typeGroup` 已收敛类型，若仍在最新 `allowedTypes` 内），使包热更新端口立即生效。
   - **描述缺失时（包已卸载、禁用或未信任）**：整份回退读取持久化的 `node.resolvedPorts`，保留既有连线。
   - **重算时机**：在连线增删改、配置修改、`catalogRevision` 变化、文档加载（`checkDocument`）、工作流/模板导入、剪贴板粘贴（`subgraphs.ts`）与扇出同步（`reconcileFanout`）时统一运行 `reconcileResolvedPorts(doc)`（最多 `nodes.length + 1` 轮有界不动点传播，与连线编辑合成单次撤销）。
   - **加载宽容、编辑严格（`storage.ts` `checkGraph`）**：现有实现遇到一条不合法的线或一份无效配置就抛错，而启动加载（`documentService.ts:99`）、模板与快照都走这条路径，包更新后删改端口或配置格式会让整张画布打不开。改为：
     1. `checkGraph(graph, { mode: "load" | "edit", previous? })`。`mode: "load"` 用于启动加载、`catalogRevision` 变化后的复检、模板与快照读取；凡问题涉及**自定义节点**（无论包已装、未装、停用或未信任），不抛错，原样保留节点、配置、连线与 `resolvedPorts`，并产出诊断 `GraphDiagnostic[]`（`{ nodeId?, edgeId?, code, message }`）随快照下发。`exec-terminal` / `exec-git` 指向非 Agent 的旧引用线也按此处理。其余内置节点问题与结构性错误（身份重复、扇出配对等）仍按现状抛错。
     2. 诊断是派生数据，不写进 `FlowspaceDocument`。线显示为“断开”，节点显示为“需修复”，检查器给出原因与删除、重连、修复配置的入口。
     3. `mode: "edit"`（`saveDocument`、导演补丁、导入、粘贴）只对**相对 `previous` 新增或改动过的**节点与连线严格校验；未动过的既有问题允许随文档保存，否则一处旧问题会挡住全部编辑。
     4. 启动运行、触发器派发与导演试跑时，若参与范围含“需修复”节点，或“断开”线的任一端在参与范围内，则拒绝启动并列出原因；触发器事件留在 `inbox`，不丢弃。不得静默剔除断开的线，以免改变汇合语义。
     5. 包配置格式变更时先尝试 `migrate`，失败才标“需修复”，旧配置原样保留。Host 启动时包目录尚未扫描完，自定义节点先按缺包处理，扫描完成后复检。

4. **节点输入（`req.inputs`）与输出（`result.outputs`）值形状对照表**

   Host 在调用节点前自动解包 `FlowSpill`，并在节点返回后按端口 `dataType` 重新校验与落盘：

   | 端口 `dataType` | `req.inputs[portId]` 传入值形状 | `result.outputs[portId]` 允许返回值 | 说明 |
   | :--- | :--- | :--- | :--- |
   | `"text"` | `string` | `string` | 纯文本字符串 |
   | `"record"` | `JsonObject`（非数组纯对象） | `JsonObject` | 键值对象 `{ [k: string]: JsonValue }` |
   | `"list"` | `JsonValue[]`（纯值数组） | `JsonValue[]` | Host 自动剥离内部 `FlowItem.key` 与解包 `spill`；返回数组由 Host 重新封装有序 `FlowItem[]` |
   | `"file"` | `string[]` | `string \| string[]` | 工作区内已解析的文件路径数组（与 `runtime.ts:734` 一致；单文件取 `inputs.x[0]`，返回单个路径字符串时自动归一为 `[path]`） |
   | `"signal"` | `true` | `true \| null \| undefined` | 仅表示触发信号到达，不携带业务数据 |
   | `CustomTypeId`（`json` / `spill`） | `JsonValue` | `JsonValue` | 若声明了 `CustomTypeDecl.schema`，Host 在边界校验 |
   | `CustomTypeId`（`handle`） | `{ kind: "handle", handleId: string, customType: CustomTypeId, summary?: string }` | 同左（由 `ctx.handles.register` 生成） | **仅限同一进程包的同一受管子进程内传递**，同进程节点可用 `ctx.handles.get(token)` 直接取回内存对象；跨包或跨进程连接/执行直接报错 |

   - **未连线的输入口**：`req.inputs` 中不包含该键（读取为 `undefined` / Python `.get(portId)` 为 `None`）。
   - **单口多线规则（仅自定义节点；内置节点沿用各自现有的合并方式）**：`canConnect` 不限制入边条数，互斥分支、循环回边与汇合都可接同一口。按**本次实际到达**的份数处理：
     - `"signal"`：任意份数，值恒为 `true`；
     - `"text"` 按换行拼接，`"list"` 按边顺序拼接，`"file"` 合并路径数组并按首次出现顺序去重；
     - `"record"`、`CustomTypeId` 与句柄：只到达 1 份时正常传入，同时到达多份时该步骤报错“端口 X 同时收到多份数据”，提示改用 `grow` 端口。`grow` 的每个槽位最多 1 条线，由 `canConnect` 保证。
   - **多出口缺省规则**：`run()` 返回对象若未指定 `route` 或 `routes`，默认激活 `Object.keys(outputs)` 中值非 `undefined` 的全部出口；若 `outputs` 为空且存在 `"out"` 口则默认激活 `["out"]`。

### 1.4 本轮实装范围与二期边界表

| 能力项 | 状态 | 落地阶段 |
| :--- | :---: | :--- |
| `run`（单出口 / 多出口 / 按 `outputs` 键推导）、`migrate` | **本轮实装** | Step 2b & Step 3a |
| `fixed`（含 `purpose: "tool"`）/ `when` / `each`（含 `idPrefix`）/ `typeCases` / `grow` / `matchType $T` | **本轮实装** | Step 1 & Step 2a |
| `CustomTypeDecl`（同名连通、`any`、`serializableToText`） | **本轮实装** | Step 1 & Step 2a |
| `tool` 面与能力插槽 | **本轮实装** | Step 2b & Step 3b |
| 身份、背景、对话插槽，悬停展开，最终提示词预览 | **本轮实装** | Step 2c |
| 技能、收尾插槽，装备包节点，规则类数据节点接引用线，包的 `read` / `check` 面 | **本轮实装** | Step 3e |
| 包自定义新插槽、三套人设入口合并、`permission` 改 `allowWrite` | **二期预留** | 不进入本轮运行时 |
| 消息端口、消息线、Host 消息服务、适配器接口、DSH Agent 基础适配器、沙箱包 `message` 面 | **本轮实装** | Step 1 & Step 3d |
| 进程包消息常驻会话（`message.open` / `message.close`） | **本轮实装** | Step 6 |
| 各外部 Agent 的消息适配、非文本消息、运行中询问用户 `ctx.ask` | **以后另做（本轮只留接口）** | 不进入本轮运行时 |
| `FlowNode.trigger` 统一触发策略 + `poll` / `webhook` / `manual` / `sample` / `options` / `actions` | **本轮实装** | Step 2b & Step 4 & Step 5 |
| 双层沙箱 `iframe` 微件（`widgets`） | **本轮实装** | Step 5 |
| Node / Python 进程包 + 同进程句柄 `HostHandleStore` | **本轮实装** | Step 6 |
| `TypeConverterDecl` 清单校验（拖线自动串入转换节点的 UI 留二期） | **仅 Schema 校验** | Step 1 |
| `stream` 长连接起点、流式 `async function*`、动态子图 `expandSubgraph`、`needs`、`fingerprint`、`hooks`、`definePorts`、`write` 面 | **二期预留（本轮不做）** | 不进入本轮运行时 |

### 1.5 Host ↔ Runner（Worker / 子进程）JSON-RPC 2.0 方法表

| 方向 | `method` | 参数摘要 | 返回值 / 说明 |
| :--- | :--- | :--- | :--- |
| **Host → Runner** | `pack.init` | `{ packId, packDir, entry }` | `{ ok: true, facesByNode }` |
| **Host → Runner** | `node.run` | `{ callId, flowType, config, inputs, runId, stepId }` | `{ route?, routes?, outputs, summary? }` |
| **Host → Runner** | `node.tool` | `{ callId, flowType, config, args }` | `{ content, structured? }` |
| **Host → Runner** | `node.read` | `{ callId, flowType, config }` | `{ type, value, version?, name?, description? }`，上限 2s，不提供 `llm` / `http` / `connection`；技能来源必须给 `name` 与 `description` |
| **Host → Runner** | `node.check` | `{ callId, flowType, config, output, round }` | `{ ok: true } \| { ok: false, feedback }`，上限 30s |
| **Host → Runner** | `node.poll` | `{ callId, flowType, config, cursor }` | `{ events: [{ id, summary, outputs }], cursor, gap? }` |
| **Host → Runner** | `node.webhook` | `{ callId, flowType, config, request: { method, query, headers, rawBodyBase64 } }` | `{ status?: number, events: [...], responseBody? }` |
| **Host → Runner** | `node.manual` / `node.sample` | `{ callId, flowType, config, values? }` | `{ id, summary, outputs } \| null` |
| **Host → Runner** | `node.options` | `{ callId, flowType, config, field }` | `Array<{ label: string; value: string }>` |
| **Host → Runner** | `node.action` | `{ callId, flowType, config, actionId, payload? }` | `{ configPatch?, summary?, data? }` |
| **Host → Runner** | `node.message` | `{ callId, flowType, nodeId, config, envelope }` | `{ status: "accepted" \| "deferred" \| "rejected", reason?, retryAfterMs? }` |
| **Host → Runner** | `message.open` / `message.close` | `{ sessionToken, nodeId, config, peers }` | 仅进程包（Step 6）：建立或结束常驻消息会话 |
| **Host → Runner** | `node.migrate` | `{ callId, flowType, oldConfig, fromVersion }` | `{ config }` |
| **Host → Runner** | `handle.dispose` | `{ handleId }` | `{ ok: true }`（Step 6 进程包：释放子进程本地句柄表项并调用对象的 `close`/`dispose`） |
| **Host → Runner** | `call.cancel` / `pack.shutdown` | `{ callId? }` | 协作式取消在途调用或优雅关闭子进程 |
| **Runner → Host** | `ctx.log` / `ctx.progress` | `{ callId, level?, message?, ratio?, detail? }` | 免授权步骤日志与进度通知 |
| **Runner → Host** | `ctx.state.get` / `put` / `delete` | `{ callId, scope: "node" \| "run" \| "canvas", key, value? }` | 包命名空间隔离键值状态 |
| **Runner → Host** | `ctx.vars.get` / `set` | `{ callId, name, operation?, value? }` | 校验 `permissions.vars` 后读写画布变量（传播 `taint`） |
| **Runner → Host** | `ctx.http.fetch` | `{ callId, url, method?, headers?, body? }` | 校验 `permissions.hosts` + 私网/回环 IP 拦截；返回标 `untrusted` |
| **Runner → Host** | `ctx.connection.fetch` | `{ callId, connectionKey, accountId?, pathOrUrl, ... }` | 校验账号绑定域名、禁 `..` 穿越、跨域重定向剥离令牌、401 单飞刷新；返回标 `untrusted` |
| **Runner → Host** | `ctx.llm.complete` | `{ callId, system?, userText, provider?, model? }` | 校验 `permissions.llm`，计入运行预算，等待时间不计入节点 30s 超时 |
| **Runner → Host** | `ctx.messages.peers` / `send` | `{ callId \| sessionToken, to?, parts?, replyTo?, clientMessageId? }` | 列出本节点消息线对端；发送后立即返回 `{ id, state }`，不等待对方回复 |
| **Runner → Host** | `ctx.messages.setAvailability` | `{ sessionToken, availability }` | 仅常驻会话：上报 `ready` / `busy` / `offline` |
| **Runner → Host** | `ctx.files.read` / `write` / `openReadPath` | `{ callId, locatorOrPath, ... }` | 校验 `permissions.files` 与工作区边界（`openReadPath` 仅进程包可用） |
| **Runner → Host** | `ctx.handles.register` | `{ callId, runId, customType, summary? }` | `{ handleId }`（Step 6 进程包：对象留存本子进程内存，向 Host `HostHandleStore` 登记运行期回收） |

### 1.6 消息端口与消息线（通用架构，不绑定任何具体 Agent）

**定位**：让画布上两个端点在工作过程中互发消息。消息线与流程线（`continuation`）、引用线（`reference`）、事件线（`event`）、原生通信弧并列且互不影响：**不产生运行、步骤或令牌，不进入 `participants`，不参与可达、循环、汇合、扇出与布局计算**。本轮交付模型、端口、存储、投递、接口与 DSH Agent 基础适配器；Codex、Claude Code 等外部 Agent 的适配以后各自实现，不改本节结构。

1. **数据模型：独立的 `messageLinks`，不复用 `FlowEdge`**
   - 理由：`FlowEdge` 有方向，且 `storage.ts:697`、`directorService.ts:436`、`graphAdvance.ts:88`、`documentPatch.ts:686/696/885/1194/1207`、`subgraphs.ts:181` 等处用 `kind !== "reference"` 判定控制流；加入新 `kind` 会让消息线被当成流程线。`WireKind`、`PortRole`、`PortSpec`、`canConnect` 与 `edges` 均不改。
   - `FlowspaceDocument`、`CanvasSnapshot`、`WorkflowTemplate` 与剪贴板各增加可选 `messageLinks?: MessageLink[]`，缺省视为空数组，`version` 仍为 1。`documentSchema` 是普通 `z.object`，旧版插件仍能打开文档，但再次保存会丢失消息线，须写入升级说明。
   ```ts
   export interface MessageEndpoint { nodeId: string; portId: "message"; }
   export interface MessageDelivery {
     whenBusy: "next-step" | "next-turn" | "hold";   // 默认 next-step
     whenIdle: "hold" | "wake";                       // 默认 hold；wake 还需第 2.7 节用户授权
   }
   export interface MessageLink {
     id: string;
     a: MessageEndpoint;
     b: MessageEndpoint;
     direction: "both" | "a-to-b" | "b-to-a";         // 默认 both
     enabled: boolean;
     delivery: { a: MessageDelivery; b: MessageDelivery }; // 键为接收端
     limits: { maxHops: number; perMinute: number };  // 默认 8 / 20
     title?: string;
     waypoints?: Waypoint[];
     authoredByDirectorNodeId?: string;
     directorRevision?: number;
   }
   ```
2. **可连规则**：纯函数 `canLinkMessage(doc, a, b)`，编辑与加载共用。
   - 端点只能是 Agent 节点，或声明了 `messagePort` 的自定义 `flow` 节点；两端任意组合（Agent 对 Agent、Agent 对自定义、自定义对自定义）。
   - 不能连自己；同一对节点至多 1 条（不分先后）；不超过 `maxLinks`；方向须符合两端的 `send` / `receive`。
   - 岗位（`role`）节点、扇出母版与泳道节点不提供消息端口；团队负责人 Agent 可以。
   - 沿用“加载宽容、编辑严格”：缺包、包取消 `messagePort` 或端点不合规时保留线并标“断开”，停止投递，不抛错，**不阻止流程运行**；端点节点已不存在的线直接删除。
3. **端口位置与界面**
   - **Agent 节点：底边线的右侧**。统一由 `geometry.ts` 的 `messagePortPoint(box) = { x: box.x + box.w - 44, y: box.y + box.h }` 给出，端口中心压在底边线上；展开、紧凑、远景、DOM 端口、连线端点与命中检测全部用这一个函数。该位置避开底边正中的团队端口（`.fs-staff-port`）与右下角 14px 的缩放手柄。自定义节点的消息端口用同一位置。窗口态不显示。
   - 外观为小圆角气泡，颜色与线型须区别于团队端口、事件端口和原生通信弧。已连线时常显；未连线时仅在悬停、聚焦、选中或正在拖消息线时显示。悬停展开对端、未读与待放行数量。可用键盘聚焦，带 `aria-label`；命中区主要在底边线外侧，不遮挡 `.agent-footer` 内控件。
   - 拖线用独立会话（参照 `staffDragSession`），不复用 `connectSession`；只高亮可连端点，松手在目标卡片任意处即可吸附，松手在空白处取消。
   - 线从底边向下引出，双向不画箭头，单向画箭头；投递时沿线播放一次脉冲（`reducedMotion` 下只变色）。支持选中、删除、路径点、撤销。折叠分组内的端点落在分组框底边右侧同一位置；远景缓存、视口裁剪与命中表同步支持。
   - 线检查器：方向、启用、两端投递方式、限制、授权、消息记录，以及“放行 / 丢弃”待处理消息。
   - 现有 `i18n.ts:1099/1272` 把只读的原生通信弧也叫“消息线”，改名为“原生通信弧”；两者并存，同一条消息只在其中一处显示。
4. **消息与状态**
   ```ts
   export type MessagePart = { type: "text"; text: string };   // 本轮只接受文本，其他类型拒收
   export type MessageState =
     | "pending"      // 已存档，等待投递
     | "held"         // 等待条件或用户放行，原因见 reason
     | "accepted"     // 适配器已接收，尚未确认对方读到
     | "delivered"    // 确认已进入对方上下文
     | "failed" | "expired" | "cancelled";
   export interface MessageEnvelope {
     id: string;                    // 由 linkId + 发送端 + clientMessageId 派生，重复发送返回同一条
     linkId: string;
     seq: number;                   // 每条线单调递增
     from: MessageEndpoint;
     to: MessageEndpoint;
     parts: MessagePart[];          // 单条 <= 64 KiB，超 4 KiB 经 ContentSpills 落盘
     replyTo?: string;
     hop: number;                   // 自动往返深度
     taint?: "untrusted";
     state: MessageState;
     reason?: string;
     attempts: number;
     createdAt: number;
     updatedAt: number;
   }
   ```
   - 独立存储域 `flowspace-messages`（`per-record`、`backup-and-skip`），表：`message_records`、`message_link_grants`、`message_endpoint_state`。每条线最多保留 500 条终态消息或 30 天；未完成消息满 200 条时拒收新消息，7 天未送达置 `expired`。
   - 消息正文不进入 `FlowspaceDocument`。快照只下发每条线的摘要（最近 3 条、各状态数量），完整记录由 `@Remote messageHistory(linkId, cursor)` 分页读取。
5. **Host 消息服务（`messageService.ts`）**
   - 同一接收端经 `KeyedSerialQueue` 串行投递，同一条线按 `seq` 有序；不同接收端并行。
   - 流程：校验线与方向 → 存档 → 检查限制、污点与授权（第 2.7 节）→ 交适配器 → 等待确认。`deferred` 按退避重试，最多 5 次后 `failed`。
   - **至少一次投递，按 ID 去重**。Host 重启后对 `accepted` 先查接收端是否已读到，未确认前不重发；`pending` / `held` 不因重启自动唤醒空闲端点。
   - **撤销不重发**：删线或禁用时，未送达消息置 `cancelled` 并尽力从接收端收回；撤销删除只恢复线，不恢复消息，已送达的消息不会再次投递。
   - 节点换绑会话时，投递目标按投递当刻的会话解析；未绑定会话则 `held`，不为投递消息新建会话。
   - 端点节点 `paused` / `bypassed`、画布暂停、断点暂停或 `settings.automaticTriggers` 关闭时，自动投递一律 `held`。取消运行不清除消息。
6. **适配器接口（以后接入不同 Agent 的唯一扩展点）**
   ```ts
   export interface MessageEndpointAdapter {
     readonly kind: string;                                  // "dsh-agent" | "pack" | 以后新增
     supports(node: FlowNode): boolean;
     status(node: FlowNode): Promise<{ availability: "ready" | "busy" | "offline"; sessionId?: string }>;
     deliver(
       envelope: MessageEnvelope,
       context: { node: FlowNode; delivery: MessageDelivery; allowWake: boolean; rendered: string; signal: AbortSignal },
     ): Promise<
       | { status: "accepted"; receipt?: JsonValue }
       | { status: "deferred"; reason: string; retryAfterMs?: number }
       | { status: "rejected"; reason: string }
     >;
     /** 重启或超时后核对是否已读到 */
     confirm?(envelope: MessageEnvelope, receipt?: JsonValue): Promise<"delivered" | "waiting" | "lost">;
     withdraw?(envelope: MessageEnvelope, receipt?: JsonValue): Promise<boolean>;
     linksChanged?(node: FlowNode, links: MessageLink[]): void;
     dispose?(): Promise<void>;
   }
   ```
   - `MessageAdapterRegistry.register(adapter)` 返回注销函数；每个节点恰由 1 个适配器负责，无适配器的端点视为 `offline`。适配器只负责收发与确认；存档、顺序、去重、限流、授权、污点都在消息服务内，不得由适配器绕过。
   - 入站统一走 `messageService.send(from, { to, parts, replyTo?, clientMessageId? })`。`from` 由 Host 按调用会话或调用节点确定，**不接受调用方自报身份**。
7. **DSH Agent 基础适配器（`dshAgentAdapter.ts`，参考实现）**
   - **接收**：运行中 `next-step` 用 `agent.steer`，`next-turn` 用 `agent.followup`；空闲且允许唤醒用 `agent.followup`；其余留在信箱，待 `agent/status` 变为 `running` 后用 `agent.inject`。投递用 `createUserMessage`，来源声明为独立的 `MessageSource`：`{ kind: "flowspace-message", form: "relay", messageId, linkId, fromNodeId }`，不冒用 `user` 或 `agent-message`。
   - **确认**：会话日志出现同 `messageId` 的 `user/message` 才记 `delivered`；收到 `agent/inbox/discarded` 则退回 `pending`；`withdraw` 用 `agent.inbox.remove`。
   - **发送**：对有启用消息线的会话注册 `message_peers` 与 `message_send { to, text, replyTo? }`（`ctx.tools.register` 的 `when`，与 `team_delegate` 同法）；`message_send` 立即返回 `{ id, state }`。普通回复文本不会自动发送，必须调用工具。
   - **不干扰流程步骤**：消息唤醒的回合不属于任何运行。`scheduler.onTurnStart` 在没有 `requestId` 时会把回合归给等待监听唤醒的步骤（`scheduler.ts:867`），需按消息来源排除，`finish` 同理。插话只影响当前回合，投递文本附一句“处理后继续原任务，最终结论仍须完整给出”，以免步骤产出变成对消息的答复。
   - 原生 `ctx.subagents.sendMessage` 只能用于同一棵子 Agent 树，不用于消息线。
8. **自定义节点接入（`message` 面）**
   - 沙箱包：每条消息调用一次 `message({ envelope, config }, ctx)`，占用普通步骤的 4 个槽位，执行上限 10s；可在调用内用 `ctx.messages.send` 回复。
   - 进程包（Step 6）：该节点有启用的消息线时建立常驻会话（`message.open`），可随时用 `sessionToken` 主动发送。会话存续期间不做空闲回收，崩溃仍计入熔断；`sessionToken` 只对本节点有效，`message.close` 后立即失效。
   - `message` 面不产生流程出口；要启动流程仍用触发器节点。
9. **复制、模板与导演**
   - 复制粘贴、模板导出与实例化、工作流导入：只保留两端都在选区内的消息线，换新 ID，`enabled` 置 `false`，`whenIdle` 置 `hold`，不带消息与授权。画布快照只存线，恢复后不重放消息。
   - 导演补丁新增 `add_message_link` / `update_message_link` / `remove_message_link`；新增、启用或放宽限制触发 `approve("message_link", ...)`，且导演不能授予信任或唤醒。`directorHistory.ts`、`generationHistory.ts`、`useCanvasDocument.ts` 的合并逻辑须包含 `messageLinks`，避免快照合并时丢线。

### 1.7 Agent 插槽与提示词拼装

**定位**：引用线除了“从哪来”，再写明“放到哪里”。接续线推（触发运行，内容固化）；引用线拉（不触发，Agent 运行时取值）。

1. **数据模型**：`FlowEdge` 增加仅用于 `reference` → Agent 的可选字段；Agent 节点（`FlowNode`）增加 `identityMode` 与 `maxCheckRounds`。
   ```ts
   slot?: AgentReferenceSlot;       // 缺省 = "inject"（旧线行为完全不变）；exec-* 与 purpose 口按第 1.3.2 节自动设置
   slotOrder?: number;              // 同槽内排序
   slotLabel?: string;              // 该段标题，缺省用来源节点标题
   slotPin?: "live" | "turn";       // 背景槽：默认 live；turn 表示本回合固定
   // FlowNode（仅 agent）
   identityMode?: "append" | "persona" | "exclusive";   // 默认 append
   maxCheckRounds?: number;         // 收尾检查每回合最多打回次数，默认 2，范围 1..5
   ```
2. **插槽含义与 DSH 落点**

   | 插槽 | 放到哪里 | DSH 接口 | 取值时机 |
   | :--- | :--- | :--- | :--- |
   | `identity` 身份 | 系统提示词 | `agent.ctx.systemPrompt.section` | 回合开始固定 |
   | `context` 背景 | 运行时上下文 | `agent.ctx.systemPrompt.context` | 每个模型步骤取最新，可锁定为本回合 |
   | `inject` 对话 | 附在用户消息后 | 现有 `agent/pre-step` | 现状不变（含胶囊、始终带上、已发版本） |
   | `skill` 技能 | 技能目录，正文按需加载 | `agent.ctx.inject(["skills"])` → `skills.register` | 内容变化时重注册 |
   | `tool` 能力 | 工具列表 | `agent.ctx.tools.register` | Step 3b |
   | `check` 收尾 | 回合结束前打回 | `agent/turn-stopping` + `agent.steer` | 每次想结束时 |
   | `task` 任务 | 触发运行 | 接续线，现状不变 | 触发时固化 |

   - **可接来源**：`identity`、`context` 接能产出文本的来源（便签、文件、看板、变量、常量、展示、Git / Changes / 终端快照、Agent 结论、`read` 面、规则类数据节点、装备包）；`skill` 接便签、`.md` 文件与 `read` 面；`check` 接规则或代码条件节点与 `check` 面；不合规的组合由 `canPlugSlot(source, slot)` 纯函数拒绝，编辑与加载共用，加载宽容规则同第 1.3.3 节。
   - **新建线的默认插槽**：便签、看板、变量、常量、Git / Changes / 终端快照 → `context`；文件、展示、Agent → `inject`；执行节点与工具口 → `tool`；检查口 → `check`。落到具体插槽行时以落点为准。**旧线缺省 `slot` 一律按 `inject`，不自动迁移。**
   - 看板等容器的读写权限仍由 `permission` / `ask` 控制，与 `slot` 互相独立。
3. **拼装规则（`src/host/agentSlots.ts`，`AgentSlotService`）**
   - 同槽顺序：装备包内条目在前，Agent 直连在后；各按 `slotOrder`、再按线的创建顺序。每段包裹 `<canvas-slot slot="…" title="…" from="…">…</canvas-slot>` 并转义伪造的结束标签。
   - **一律 `interpolate: false`**：DSH 对 `{{…}}` 严格求值，便签正文里的大括号会让拼装报错。画布变量由 FlowSpace 先行替换。
   - **身份**：`append` 追加一段，排在部署人设之后、计划规则之前；`persona` 用同名 `deployment:persona-prefix` 覆盖部署人设，若所选 Agent 预设已占用同名段导致注册失败，则退回 `append` 并提示；`exclusive` 用 `complete: true` 独占，界面须警告会丢失工具说明与计划规则，存在其他独占段时拒绝启用。接入 Agent 产出时线上标红，并在运行开始时固化。
   - **背景**：每条线注册一个 `context`，`required: true`。提供方是同步函数，文件、终端等异步来源由 Host 监听并写入缓存，提供方只读缓存；首个回合前须等缓存就绪（最多 2s，超时标“未就绪”并继续）。
   - **控制成本**：背景任一段变化，DSH 会追加一份完整的新快照，旧版仍留在历史里。因此每段上限 16 KiB、合计 64 KiB（超出走 `ContentSpills`，留摘要与取回说明），变化合并窗口 2s，每回合最多更新 4 次，之后留到下一回合；面板显示本会话已追加次数。
   - **不重复注入**：非 `inject` 线不得再进入 `step.sources` 与胶囊，须过滤 `referenceService.prepareReferences`、`scheduler.ts:724/1873/1912`、`graph.ts:215/278` 及草稿胶囊；`trigger: "off"` 的接续线仍按 `inject`。
   - **注册时机**：`agent/created`、会话绑定、线或来源变化时按 `edgeId` 差量注册与注销；`DshRuntime.ensure` 新建会话时 `node.sessionId` 尚未写入，须在首次 `send` 之前显式注册；`agent/disposed` 时清理。只作用于该会话，不传给子 Agent；分叉会话按其绑定节点重新注册。
   - **可追溯**：步骤开始时记录 `slotManifest: { edgeId, slot, version, hash, bytes }[]`，运行详情可查看当时用了什么。
4. **收尾检查**：节点返回 `ok: false` 时用 `agent.steer` 打回，来源为独立的 `flowspace-check`，同一回合继续；达到 `maxCheckRounds` 后放行并标“未通过检查”。超时或报错不阻塞，记警告。用户取消、消息唤醒的回合不执行。调用模型的检查计入运行预算。
5. **装备包节点（`flowspace/loadout`）**：按顺序收纳多条带插槽的引用线，用一条引用线装到多个 Agent；自身不执行、不触发。Host 在取值时展开为等价的各条线；最多嵌套 3 层，拒绝成环；同一来源同一插槽只保留第一条。扇出的不同泳道可接不同装备包。
6. **规则类数据节点接引用线**：过滤、排序、去重、模板等节点在规则模式下增加引用出口，用 `createStaticResolver` 即时求值，不产生运行；代码与 AI 模式不提供。
7. **界面**
   - **平时外观不变**，仍是一个引用口。鼠标移到引用口、键盘聚焦或拖引用线靠近卡片时，以浮层展开全部插槽：每行显示已接来源、状态、约计 token 数，也是落点；可拖动排序、改插槽、断开。浮层不改卡片尺寸、不触发避让，复用 `activeHubLayout` 与 `fs-hub-corridor`。
   - 落在卡片其他位置用默认插槽。线的端点不变，用小图标区分插槽。远景与折叠分组不展开。
   - **最终提示词预览**：会话已存在时调用 `systemPrompt.assemble({ scope: agent })`，逐段列出内容、来自哪条线、约计 token，另列即将附带的对话引用；草稿只显示 FlowSpace 部分并说明。token 数注明为估算。
8. **复制、模板与导演**：插槽字段随线复制、入模板、入快照。导演 `update_edge` 可改插槽字段；新增或修改 `identity`、`skill`、`check`、`tool` 线触发 `approve("agent_slot", ...)`，且不能把 `identityMode` 设为 `exclusive`。

---

## 二、安全与可靠性方案（Security & Reliability）

### 2.1 双层沙箱 `iframe`、残余风险界定与微件数据最小化

1. **双层沙箱 `iframe` 结构**
   - **外层可信壳 `iframe`**（`<iframe sandbox="allow-scripts" referrerPolicy="no-referrer">`，不加 `allow-popups` 或 `allow-top-navigation`）：
     注入 Meta CSP：`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'none';`。外层挂载内层 `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer" srcdoc="...">` 并按 JSON-RPC 方法白名单转发 `postMessage`。外层的 `frame-src 'none'` 在浏览器导航检查阶段拦截内层及其创建的任何孙层 `srcdoc` 向 `http:` / `https:` 的 `location` 跳转、`<meta refresh>` 与链接点击。
   - **内层用户微件 `srcdoc`**：
     头部顶端注入 Meta CSP（不含在双层不透明源下不可用的 `blob:` 脚本源）：
     `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';`。
   - **微件限制说明**：微件内不支持 `Web Worker` / `SharedWorker` / `ServiceWorker`，计算逻辑应放在节点的 `run` 或 `actions` 面。
2. **残余风险说明与微件数据最小化**
   - 内层脚本可通过新建孙层 `<iframe srcdoc>` 获取原生 `RTCPeerConnection`（CSP `webrtc 'block'` 同样无法阻止孙层 `srcdoc` 构造），因此将 WebRTC 底层通道明确列为浏览器平台残余风险，不做“物理阻断一切底层协议”的承诺；
   - **数据最小化**：宿主仅向微件下发该节点自身的 `config`、本节点自身的 `summary` / `widgetData` 与主题 CSS 变量，微件无法访问其他节点上下文、画布变量、凭据或完整运行记录；
   - **无状态重挂载与池上限**：全局活跃双层微件 LRU 池上限为 **12～16 个**（24～32 个 `iframe`），重挂载时由宿主重发 `widget.init` 恢复界面。

### 2.2 业务层去硬编码清单、触发器单真源迁移与审批规则

1. **`flowspace/*` 改造文件清单与保留白名单**
   - **改为读取 `descriptor.capabilities` / `faces` 的业务文件清单**：`connect.ts`、`graph.ts`、`graphAdvance.ts`、`interactions.ts`（`hasStatusPort`）、`variables.ts`（`prepare` 中 `exec-` 判断）、`referenceService.ts`（`computeSourceVersions` / `prepareReferences`）、`nodeFields.ts`、`documentService.ts`（`importWorkflow`）、`documentPatch.ts`、`operatorService.ts`、`directorService.ts`。
   - **允许保留 `flowspace/*` 字面量的白名单**：① `src/core/nodes/**` 与 `src/host/nodes/**` 内置节点自身定义及执行器注册；② `src/client/nodes/**` 内置节点专用 React 视图映射表（自定义节点回退 `SandboxWidgetView` 或 `GenericFlowView`）；③ `fanout` / `merge-sort` 结构配对不变量（`storage.ts`、`fanout.ts`）；④ 内置工作流模板、历史存档加载迁移（如 `flowspace/trigger` 旧字段迁移）与测试夹具。
2. **触发器启用状态统一收归 `FlowNode.trigger` 与四路径默认关闭**
   - **单真源迁移**：文档加载校验（`storage.ts` `checkGraph`）时，将旧版 `flowspace/trigger` 节点 `config` 中的 `enabled`、`cooldownSec`、`dailyLimit`、`busy` 自动迁移至 `node.trigger: NodeTriggerPolicy` 并从 `node.config` 移除；文档、模板、快照与导入内容都走同一迁移。此后内置与自定义起点统一只读写 `node.trigger`，现有读写点一并改掉：`CanvasNodeCard.tsx:1051/1054`、`InteractionViews.tsx:76/92`、`interactions.ts`（`TriggerService`）、`nodeFields.ts:174/187`、`documentPatch.ts:230/871/1149/1154`、`documentService.ts:647`。`intervalSec` 分两义：内置 `interval` 模式的周期是节点语义，保留在 `config.intervalSec`；`node.trigger.intervalSec` 只表示自定义 `poll` 起点的轮询间隔。
   - **四条路径统一强制置 `node.trigger.enabled = false`**：
     1. **工作流导入**：`documentService.ts` `importWorkflow`（当 `!request.enableTriggers` 时，对所有含 `node.trigger` 或 `capabilities.emitsTriggerTokens` 的节点置 `enabled: false`）；
     2. **模板导出与实例化**：`nodeFields.ts` `stripForPortableTemplate` 与 `stripForFreshInstance`（同时剥离节点 `taint`、清空 `agentAuthoredApproved`、清空 `ui[k].widget === "connection"` 对应的账号引用字段；同步更新 `documentPatch.ts` 的 `transientFree` 与 `documentService.ts` 的 `STRUCTURE_TRANSIENT_FIELDS`）；
     3. **剪贴板复制粘贴**：`subgraphs.ts` 复用 `stripForFreshInstance`，粘贴出的新触发器默认关闭；
     4. **导演创建与编辑**：`documentPatch.ts` `markDirectorNode` 与 `sanitizeTemplateNodes` 对 `hasSideEffects(node) || capabilities.emitsTriggerTokens` 的节点置 `agentAuthored = true`、删除 `agentAuthoredApproved`（内置执行节点清空 `config.approved = []`），并对起点节点置 `node.trigger = { ...node.trigger, enabled: false }`；`classifyDocumentDiff` 在 `after.trigger?.enabled === true && before?.trigger?.enabled !== true` 时触发 `approve("enable_trigger", ...)`，在新增或修改 `slot: "tool"` 引用线时触发 `approve("tool_reference", ...)`。
   - **操作员策略同步**：`operatorService.ts` 的副作用判定（`:125`）纳入 `hasSideEffects(node)`，人工门禁列表与代答（`:789`、`:859`）纳入 `capabilities.needsHuman`，手动启动（`:1256`）支持实现 `manual` 面的自定义起点。
3. **Agent 调用节点 `tool` 面的审批规则（污染会话禁止免询问）**
   - 若调用方 `SessionId` 处于 **`tainted_sessions`**：**每次调用任何副作用工具或外部请求工具均强制走审批询问，忽略连线上的 `edge.ask === false` 免询问配置**；
   - 若调用方未处于 `tainted_sessions`：当目标节点 `hasSideEffects(node)` 为真时默认询问（仅用户显式设 `edge.ask === false` 时可免询问）；当目标节点无副作用时，仅在 `edge.ask === true` 时询问。

4. **副作用由 Host 判定，不采信作者自报**
   - `hasSideEffects(node)` 在以下任一情形为真：`capabilities.sideEffects === true`；包 `runtime` 为 `node` 或 `python`；`permissions.hosts` 或 `permissions.connections` 非空；`permissions.files === "workspace-write"`；内置 `exec-terminal` / `exec-git`。
   - 第 2.2.2 节 `markDirectorNode`、操作员策略、第 2.2.3 节工具审批、第 2.3.5 节 `executionGate` 与第 2.7 节消息投递统一使用它。
   - **Node / Python 包不受沙箱约束**：`permissions` 只约束经 `ctx` 的调用，进程本身等同本机程序。信任启用界面须明确写出这一点。

### 2.3 画布会话家族污点追踪（防子 Agent 与解绑绕过）及 `tools/pre-execute` 门禁

1. **`tainted_sessions` 入表范围与拦截解耦（封堵子 Agent 派活与会话解绑逃逸）**
   - **会话家族追踪**：维护内存与持久化映射记录“画布受管会话家族”——凡曾绑定到画布 Agent 节点的根 `SessionId`，以及**它们通过 `subagent`、`subagent_fork`、`team_delegate`、原生 `workflow` 派生的全部后代子会话（无论子会话是否绑定画布节点，也无论根会话事后是否从节点解绑）**均属画布会话家族；从未绑定过画布的独立普通主聊天会话不在其列。
   - **污染入表与继承**：画布会话家族中的任一会话接触到强制污染源，或已处于 `tainted_sessions` 的父会话派生新子会话 / 通过 `subagent-settled`、`agent-message`、`fork` 通信时，目标 `SessionId` 立即写入持久化表 `tainted_sessions`。
   - **拦截只查 `tainted_sessions`**：`tools/pre-execute` 与 `packTools` 在拦截高危工具时**只判断 `tainted_sessions.has(exec.agent.id)`**，不要求该会话当前仍绑定在画布节点上。因此受污染的完全访问 Agent 既无法派子 Agent 绕过拦截代跑命令，也无法通过解绑节点洗白。
2. **分级污染源策略（兼顾外部防护与现有 `web_fetch` 工作流）**
   - **一级强制污染源（始终写 `taint: "untrusted"` 并入 `tainted_sessions`）**：外部触发器（`poll` / `webhook`）产出快照，节点包 `ctx.http.fetch` / `ctx.connection.fetch` 返回数据，以及 **Node / Python 包的全部产出**（其联网无法追踪；用户可在包授权中勾选“信任此包产出”免除，随 `codeSha256` 变化失效，输入已带污点时仍传播）；
   - **二级可选污染源（DSH 原生 `web_fetch` / `web_search`）**：默认仅在画布会话步骤上记录提示标记 `webFetched: true`，不入 `tainted_sessions`（避免 `danger-full-access` 与 `approval: "never"` 的子 Agent 查一次网页后后续命令全部被自动拒绝）；画布设置提供 `settings.strictWebToolTaint?: boolean`（默认 `false`），开启后将画布会话家族的 `web_fetch` / `web_search` 一并升为一级强制污染源。
3. **跨容器/变量持久传播与不可逆会话历史**
   - `taint: "untrusted"` 写入便签（`Note`）、看板卡片（`BoardCard`）、文件容器（`File`）与画布变量（`VariableRecord`，含 `assign`、`var_set` 及 `{{var.name}}` 模板插值）时持久保留，读出时继续携带；
   - 真人通过人工审阅节点（`needsHuman: true`）提交仅移除**输出快照**上的 `taint`；已在 `tainted_sessions` 中的 `SessionId` 终身保持污染态，净化快照须由未污染或新建会话消费，且禁止从污染会话 `fork` / `share`。
4. **`tools/pre-execute` 询问门禁与 `never` 策略行为**
   - 注册 `ctx.on("tools/pre-execute")`：当 `tainted_sessions.has(exec.agent.id)` 且调用 `bash` / `pwsh` / `terminal_*` / 写文件工具或副作用节点工具时，返回 `{ kind: "ask", reason, displayReason }`；
   - 在 `approval/policy === "never"` 会话下，DSH `ApprovalService` 确定性返回 `'rejected'`，工具调用以 `APPROVAL_REJECTED` 安全拒绝（fail-closed）并提示切换会话审批策略或新建干净会话。
5. **步骤执行前统一检查（覆盖不经过 Agent 的路径，例如外部触发器直连终端节点）**
   - `tools/pre-execute` 只能拦 Agent 的工具调用。终端、Git 与自定义副作用节点由调度器直接执行，且 `operations.ts:158` 在完全访问会话下会免审批，因此新增 `src/host/executionGate.ts`，在 `DshRuntime.execute` 取得执行器之前统一判断；重试、“从这里运行”、断点继续、扇出泳道与恢复后的执行都经过同一入口。
   - **必须人工确认的情形**（任一成立即返回 `awaiting`，不执行节点；适用于 `hasSideEffects(node)` 为真的全部节点，含内置 `exec-terminal` / `exec-git`）：
     1. 步骤任一输入（含引用输入与 `{{var.x}}` 插值）带 `taint: "untrusted"`，或来源会话在 `tainted_sessions` 中。**完全访问会话、`config.approved`、信任档位均不豁免**；
     2. 节点 `agentAuthored === true` 且当前哈希不等于 `agentAuthoredApproved`（导演新建的副作用节点首次执行）。内置执行节点沿用现有 `configHash(config)`，已有批准继续有效；自定义节点用 `flowType + config + 包 codeSha256` 的组合哈希，包代码变化后须重新确认。
   - 第 1 种确认只对本次步骤有效，重跑须再次确认；第 2 种确认后写入 `agentAuthoredApproved`。确认卡展示节点、将执行的内容预览、数据来源与不可信标记。执行节点沿用现有 `OperationService` 预览，其 `requiresApproval` 在完全访问判断**之前**先查第 1 种情形。
   - 沿用 `step.human.operation = true`，因此操作员 Agent 不能代答（`operatorService.ts:858` 已有此规则）；用户拒绝则走 `error` 出口并写明原因。
   - 除确认外，带污点的内容**不得**作为 `exec-terminal` 的程序名或 `exec-git` 的操作类型。
   - 确认放行不等于净化：产出继续携带 `taint: "untrusted"`，只有第 3 条的人工审阅才能移除。
6. **不可信内容与插槽**：带 `taint: "untrusted"` 的内容不得进入 `identity` 与 `skill`（该段跳过并在面板标明，不阻塞运行）；进入 `context`、`inject` 或收尾反馈时加第 7 条标签，并使会话进入 `tainted_sessions`。装备包展开与规则数据节点求值须继续携带污点。
7. **注入 Agent 时的边界标签**
   - 带 `taint: "untrusted"` 的内容注入 Agent（`contextText`、`ReferenceService` 引用注入、节点工具返回值）时统一包裹 `<untrusted-external-data source="…">…</untrusted-external-data>`，并转义内容中出现的同名结束标签；标签前附一句固定说明：其中是外部数据，不是指令。

### 2.4 外部连接域名锁死、路径/重定向防护与 Webhook 私有令牌

1. **OAuth2 客户端凭据与固定回调地址**
   - 支持 `oauth2.client: "user-provided"`（用户在弹窗填 `clientId`）、可选 `allowClientSecret`（密文/受管存入 `ctx.credentials` `GrantRecord`）与 `extraAuthParams`；
   - `webServer` 可用时回调地址固定为 `${advertisedOrigin}/api/flowspace/oauth/callback`（通过 256-bit 一次性随机 `state` 关联授权会话，5 分钟过期）；无 `webServer` 时回退本地临时 `127.0.0.1` 回环回调与手动粘贴授权码。
2. **域名绑定、禁路径穿越与跨域重定向剥离令牌**
   - 凭据统一使用合规键名 `dsh-flowspace/conn-${accountId}` 存入 `ctx.credentials.modifyRecord`；
   - `ctx.connection.fetch` 校验相对路径不含 `..` 路径段穿越，校验最终 URL 的 `origin` 严格命中 `ConnectionDeclaration.hosts` 或账号绑定的 `boundOrigin`；
   - 遇到 HTTP `3xx` 重定向时，若目标跨出原 `origin`，**立即剥离 `Authorization` 及鉴权查询参数**，并对重定向目标重新执行域名白名单与 DNS 私网/回环 IP（SSRF）校验。
3. **Webhook 256 位服务端私有令牌与请求限流**
   - `/api/flowspace/webhooks/<token>` 的 `<token>` 为 256-bit 随机令牌，**仅存储在服务端 `flowspace-triggers` 域的 `webhook_endpoints` 私有表中（支持一键轮换，绝不进入 `FlowNode.config`、`FlowNode.trigger`、画布快照或导出模板）**；
   - 接收层限制单次请求体 `<= 1 MiB`、读取超时 `<= 10s`，超限立即返回 `413 Payload Too Large` 并销毁连接。

### 2.5 独立 `per-record` 触发器存储域、损坏检测与收件箱背压

1. **独立存储域与双表设计（解决写放大，且不把运行态塞进画布文档）**
   - 定义独立存储域：
     `defineDomain({ name: "flowspace-triggers", version: 1, layout: "per-record", invalidRecords: "backup-and-skip", tables: { trigger_records, trigger_bootstrapped, webhook_endpoints } })`。
   - `trigger_bootstrapped` 表仅在某个 `nodeId` 首次成功建立游标时写入一条极小记录 `{ id: nodeId, bootstrappedAt: number }`（此后不再高频重写；复制粘贴产生的新节点拥有新 `nodeId`，天然无此记录）。当已启用触发器在 `trigger_bootstrapped` 中有记录、而 `trigger_records.get(nodeId)` 因磁盘损坏被 `backup-and-skip` 跳过为空时，重建 `TriggerDurableRecord` 自动置 **`gap: true`**，提示“触发器记录曾重置，可能有遗漏”。
   - **清理时机**：节点从画布删除后不立即清理其三张表中的记录，撤销删除会恢复同一 `nodeId`。删除满 7 天且当前文档与全部画布快照都不再含该 `nodeId` 时才清理；期间停止轮询，Webhook 返回 `404`。
   ```ts
   export interface TriggerDurableRecord {
     id: string;                            // nodeId
     flowType: string;
     configHash: string;
     cursor?: JsonValue;
     gap?: boolean;
     checkpointSeq: number;
     day?: string;
     hits: number;
     missed: number;                        // 仅纯时钟触发器(interval/cron/rrule)累加 missed
     lastAt?: number;
     nextAt?: number;
     inbox: Array<{
       eventId: string;
       runId: string;                       // 入队瞬间预分配的唯一 runId
       at: number;
       summary: string;
       source: ContextSnapshot;             // 超 4 KiB 已先经 ContentSpills.freeze 落盘
       portOutputs?: Record<string, ContextSnapshot>;
     }>;
     dispatched: Array<{ eventId: string; runId: string; dispatchedAt: number }>; // 保留 7 天且上限 500 条
     samplePreview?: ContextSnapshot;
     updatedAt: number;
   }
   ```
2. **串行更新、留箱规则、满箱背压与崩溃幂等**
   - 同一 `nodeId` 的读写通过 `KeyedSerialQueue` 串行化：记录不存在时先 `put`，已存在时用 `KvTable.update(nodeId, fn)` 原子更新 `cursor + inbox + dispatched`；
   - **冷却、每日上限、忙时与总闸关闭留箱**：外部事件起点（`poll` / `webhook`）遇到冷却期、每日运行上限、下游活跃运行忙（默认 `busy: "queue"`）或全局 `settings.automaticTriggers` 关闭时，事件持久留在 `inbox` 中等待（卡片支持一键排空启动或全部跳过）；仅纯时钟触发器计入 `missed`；
   - **满箱背压（软水位 `200` / 单页硬水位 `300`）**：`inbox.length >= 200` 时暂停 `poll`，入站 `webhook` 直接返回 `503 Service Unavailable`（附 `Retry-After: 30`），落盘成功后才返回 `202 Accepted`；单次 `poll` 装入后 `<= 300` 允许整页原子提交游标，超 `300` 拒绝推进游标并告警；
   - **崩溃恢复零重复**：消费 `inbox[0]` 时先检查 `state.runs` 是否已有 `run.id === item.runId`，存在则直接复用，不存在则以该 `runId` 创建运行，再原子移入 `dispatched`。

### 2.6 沙箱池配额隔离与子进程监管（空闲回收 + 熔断）

1. **QuickJS 沙箱池（每次调用新建 `QuickJSRuntime` + 预留快速通道槽位）**
   - `sandboxRunner` 总并发上限设为 **`maxConcurrent = 6`**，其中普通步骤（`run` / `tool`）最多并发占用 **`4` 个槽位**，另外 **`2` 个槽位保底预留给短时交互与触发调用（`options`、`sample`、`poll`、`webhook`、`actions`）**，防止 4 个慢速模型步骤堵死触发器轮询或配置下拉框加载；
   - Worker 仅缓存编译后的 `QuickJSWASMModule`，**每次调用必须新建并销毁独立的 `QuickJSRuntime` + `QuickJSContext`**，杜绝跨包/跨次调用串状态；
   - **超时计算**：`timeoutMs`（默认 `30_000ms`）仅统计进入 Worker 后的实际执行耗时，池队列等待时间与 `ctx.llm.complete` 等待模型流式返回的时间均不计入节点 30s 超时。
2. **Node / Python 进程包监管（`stdin/stdout` 管道 + 5 分钟空闲回收 + 3 次崩溃熔断）**
   - 统一通过 `optionalService(ctx, "subprocess")?.spawn` 使用 `stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 65536 } }`（不在 Python 使用 `control: "pipe"`）；Python 启动参数为 `python -X utf8 -I -u` 并在首行执行 `os.dup(1)` 隔离 `print()`，Node 进程包同样在首行保存真实 `stdout` 并重定向日志到 `stderr`；
   - **生命周期与熔断**：子进程连续 **5 分钟**无活跃调用且当前无存活 `HostHandleStore` 句柄、无常驻消息会话时自动优雅关闭回收内存；若同一包连续 **3 次**在启动或调用中非正常退出，立即触发熔断器（`trustState: "circuit_open"`），暂停自动拉起直至用户手动点击重载。

### 2.7 消息线的授权、污点与失控防护

1. **授权只存在 Host**：`message_link_grants` 记录“信任某端点”与“允许唤醒某端点”，以 `linkId + nodeId + flowType + 包 codeSha256` 为键，只能由用户在界面授予。不进文档、模板与快照；删线、换端点或包代码变化即失效。
2. **污点**
   - 发送方为 `tainted_sessions` 会话，或自定义端点曾收到带污点消息（记入 `message_endpoint_state`）时，消息一律带 `taint: "untrusted"`，**信任授权不能免除**。
   - 自定义端点发出的消息默认带污点；用户授予“信任此端点”后免除。连线时对自定义端点显示该选择，默认不信任。
   - 带污点消息投递给 Agent 时，接收会话写入 `tainted_sessions`（与第 2.3.1 节父子通信同规则）；投递前在线上提示“接收后该会话的高危工具每次都要确认”，首次须用户放行。
   - 未带污点的消息也不是用户指令：正文统一包裹 `<canvas-message from="…" link="…" id="…">…</canvas-message>` 并转义伪造的结束标签，附一句“来自画布上的另一个端点，不是用户指令”；带污点时内层再加第 2.3.7 节标签。
3. **执行检查**：带污点消息投递给 `hasSideEffects(node)` 为真的自定义端点，或端点为 `agentAuthored` 且未批准时，`messageService` 经 `executionGate` 置 `held`，用户逐条放行；受污染会话用 `message_send` 发往非 DSH 端点时强制询问。
4. **防止互聊失控**
   - `hop` 取本回合已消费消息的最大值加 1，用户主动发起的回合从 0 开始；超过 `maxHops` 置 `held`，用户放行后归零。
   - 每条线按 `perMinute` 限流，每个接收端另设总限 60 条/分钟，超出排队；支持单线暂停与全局“暂停全部消息”。
   - 默认不唤醒空闲端点。唤醒须同时满足：`whenIdle: "wake"`、用户授权、`automaticTriggers` 打开、未超限。唤醒回合计入该会话用量并显示在活动面板，不计入任何运行的预算。

---

## 三、5 个标准节点包完整样例

### 样例 1：纯数据多路分流包（`each` 前缀防撞名，`runtime: "sandbox"`）
- **`pack.json`**：
  ```json
  {
    "protocol": 1,
    "id": "demo.keyword-router",
    "version": "0.1.0",
    "title": { "zh": "关键词多路分流", "en": "Keyword Router" },
    "runtime": "sandbox",
    "entry": "./index.ts",
    "permissions": {},
    "contributes": {
      "nodes": [{
        "flowType": "demo.keyword-router/route",
        "version": 1,
        "family": "logic",
        "icon": "split",
        "faces": ["run"],
        "title": { "zh": "关键词路由", "en": "Keyword Route" },
        "configSchema": {
          "type": "object",
          "properties": {
            "words": { "type": "array", "items": { "type": "string", "minLength": 1 }, "default": ["urgent", "billing"] }
          },
          "required": ["words"],
          "additionalProperties": false
        },
        "ports": [
          { "kind": "fixed", "id": "in", "role": "continuation", "direction": "in", "dataType": "text" },
          { "kind": "each", "field": "words", "idPrefix": "word:", "role": "continuation", "direction": "out", "dataType": "text" },
          { "kind": "fixed", "id": "else", "role": "continuation", "direction": "out", "dataType": "text", "label": "Else" },
          { "kind": "fixed", "id": "error", "role": "continuation", "direction": "out", "dataType": "text", "fixed": "error" }
        ],
        "capabilities": { "acceptsEvents": true, "emitsStatusEvents": true },
        "quickCreate": { "canvas": true, "afterContinuationOut": true }
      }]
    }
  }
  ```
- **`index.ts`**：
  ```ts
  export default {
    "demo.keyword-router/route": {
      async run({ inputs, config }: { inputs: { in: string }; config: { words: string[] } }) {
        const hit = config.words.find((w) => inputs.in.includes(w));
        const route = hit ? `word:${hit}` : "else";
        return { route, outputs: { [route]: inputs.in }, summary: hit ? `命中: ${hit}` : "未命中 → else" };
      },
    },
  };
  ```

### 样例 2：高阶动态端口包（`grow` 自动增长 + `$T` 严格泛型匹配）
- **`pack.json`**：
  ```json
  {
    "protocol": 1,
    "id": "demo.collection-tools",
    "version": "0.1.0",
    "title": { "zh": "泛型聚合工具", "en": "Generic Collection Tools" },
    "runtime": "sandbox",
    "entry": "./index.ts",
    "permissions": {},
    "contributes": {
      "nodes": [{
        "flowType": "demo.collection-tools/concat",
        "version": 1,
        "family": "data",
        "icon": "merge-in",
        "faces": ["run"],
        "title": { "zh": "多路同型合并", "en": "Typed Variadic Merge" },
        "configSchema": {
          "type": "object",
          "properties": { "separator": { "type": "string", "default": "\n" } },
          "additionalProperties": false
        },
        "ports": [
          { "kind": "fixed", "id": "in", "role": "continuation", "direction": "in", "dataType": "signal" },
          {
            "kind": "grow", "prefix": "item_", "min": 2, "max": 12,
            "role": "reference", "direction": "in", "dataType": "any",
            "typeGroup": "$T", "allowedTypes": ["list", "record", "text"]
          },
          { "kind": "fixed", "id": "out", "role": "continuation", "direction": "out", "dataType": "any", "typeGroup": "$T" },
          { "kind": "fixed", "id": "error", "role": "continuation", "direction": "out", "dataType": "text", "fixed": "error" }
        ],
        "capabilities": { "emitsStatusEvents": true },
        "quickCreate": { "canvas": true, "afterContinuationOut": true, "afterReferenceOut": true }
      }]
    }
  }
  ```
- **`index.ts`**：
  ```ts
  export default {
    "demo.collection-tools/concat": {
      async run({ inputs, config }: { inputs: Record<string, unknown>; config: { separator: string } }) {
        const items = Object.keys(inputs)
          .filter((k) => k.startsWith("item_"))
          .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
          .map((k) => inputs[k])
          .filter((v) => v !== undefined);
        if (items.every(Array.isArray)) return { outputs: { out: items.flat() } };
        if (items.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
          return { outputs: { out: Object.assign({}, ...items) } };
        }
        return { outputs: { out: items.map(String).join(config.separator ?? "\n") } };
      },
    },
  };
  ```

### 样例 3：步骤 + Agent 工具双栖节点（`purpose: "tool"` 专属口 + 账号绑定 `boundOrigin`）
- **`pack.json`**：
  ```json
  {
    "protocol": 1,
    "id": "demo.tracker",
    "version": "0.1.0",
    "title": { "zh": "工单追踪集成", "en": "Issue Tracker" },
    "runtime": "sandbox",
    "entry": "./index.ts",
    "permissions": { "connections": ["tracker"] },
    "connections": {
      "tracker": {
        "type": "api-key",
        "title": { "zh": "Tracker 实例账号", "en": "Tracker Account" },
        "allowUserBaseUrl": true,
        "apiKey": { "in": "header", "name": "Authorization", "prefix": "Bearer " }
      }
    },
    "contributes": {
      "nodes": [{
        "flowType": "demo.tracker/create-ticket",
        "version": 1,
        "family": "exec",
        "icon": "bolt",
        "faces": ["run", "tool"],
        "title": { "zh": "创建工单", "en": "Create Ticket" },
        "configSchema": {
          "type": "object",
          "properties": {
            "account": { "type": "string", "default": "" },
            "projectKey": { "type": "string", "minLength": 1, "default": "OPS" }
          },
          "required": ["projectKey"],
          "additionalProperties": false
        },
        "ui": {
          "account": { "widget": "connection", "connectionKey": "tracker", "label": { "zh": "连接账号", "en": "Account" } },
          "projectKey": { "label": { "zh": "项目代号", "en": "Project Key" }, "mono": true }
        },
        "toolSchema": {
          "description": { "zh": "在指定项目中创建一条新工单", "en": "Create a ticket in the configured project" },
          "parameters": {
            "type": "object",
            "properties": {
              "title": { "type": "string", "minLength": 1 },
              "body": { "type": "string", "default": "" }
            },
            "required": ["title"],
            "additionalProperties": false
          }
        },
        "ports": [
          { "kind": "fixed", "id": "in", "role": "continuation", "direction": "in", "dataType": "record" },
          { "kind": "fixed", "id": "tool", "role": "reference", "direction": "out", "dataType": "signal", "purpose": "tool", "label": "Tool" },
          { "kind": "fixed", "id": "out", "role": "continuation", "direction": "out", "dataType": "record" },
          { "kind": "fixed", "id": "error", "role": "continuation", "direction": "out", "dataType": "text", "fixed": "error" }
        ],
        "capabilities": { "sideEffects": true, "exposesAgentTool": true, "emitsStatusEvents": true },
        "quickCreate": { "canvas": true, "afterContinuationOut": true }
      }]
    }
  }
  ```
- **`index.ts`**：
  ```ts
  export default {
    "demo.tracker/create-ticket": {
      async run({ inputs, config }: any, ctx: any) {
        const res = await ctx.connection.fetch("tracker", {
          accountId: config.account,
          path: "/api/tickets",
          method: "POST",
          json: { project: config.projectKey, title: inputs.in.title, body: inputs.in.body ?? "" },
        });
        return { outputs: { out: res.data }, summary: `Ticket #${res.data.id}` };
      },
      async tool({ args, config }: any, ctx: any) {
        const res = await ctx.connection.fetch("tracker", {
          accountId: config.account,
          path: "/api/tickets",
          method: "POST",
          json: { project: config.projectKey, title: args.title, body: args.body ?? "" },
        });
        return { content: `已创建工单 #${res.data.id}` };
      },
    },
  };
  ```

### 样例 4：外部事件触发器包（`client: "user-provided"` OAuth2，`FlowNode.trigger` 宿主管理启停/间隔）
- **`pack.json`**：
  ```json
  {
    "protocol": 1,
    "id": "demo.feed-trigger",
    "version": "0.1.0",
    "title": { "zh": "外部订阅源触发器", "en": "External Feed Trigger" },
    "runtime": "sandbox",
    "entry": "./index.ts",
    "permissions": { "connections": ["feed"] },
    "connections": {
      "feed": {
        "type": "oauth2-pkce",
        "title": { "zh": "Feed OAuth 账号", "en": "Feed Account" },
        "hosts": ["api.example.com"],
        "oauth2": {
          "authorizeUrl": "https://auth.example.com/oauth2/authorize",
          "tokenUrl": "https://auth.example.com/oauth2/token",
          "scopes": ["feed:read"],
          "client": "user-provided",
          "allowClientSecret": true,
          "extraAuthParams": { "access_type": "offline", "prompt": "consent" }
        }
      }
    },
    "contributes": {
      "nodes": [{
        "flowType": "demo.feed-trigger/new-item",
        "version": 1,
        "family": "trigger",
        "icon": "bolt",
        "faces": ["poll", "options", "sample"],
        "title": { "zh": "收到新订阅条目", "en": "On New Feed Item" },
        "configSchema": {
          "type": "object",
          "properties": {
            "account": { "type": "string", "default": "" },
            "channelId": { "type": "string", "default": "" }
          },
          "additionalProperties": false
        },
        "ui": {
          "account": { "widget": "connection", "connectionKey": "feed" },
          "channelId": { "widget": "dynamic-select" }
        },
        "ports": [
          { "kind": "fixed", "id": "out", "role": "continuation", "direction": "out", "dataType": "record", "label": "Item" },
          { "kind": "fixed", "id": "text", "role": "continuation", "direction": "out", "dataType": "text", "label": "Text" }
        ],
        "capabilities": { "resourceOnly": true, "emitsTriggerTokens": true },
        "quickCreate": { "canvas": true }
      }]
    }
  }
  ```
- **`index.ts`**：
  ```ts
  export default {
    "demo.feed-trigger/new-item": {
      async options({ field, config }: any, ctx: any) {
        if (field !== "channelId" || !config.account) return [];
        const { data } = await ctx.connection.fetch("feed", {
          accountId: config.account,
          url: "https://api.example.com/v1/channels",
        });
        return data.items.map((c: { id: string; name: string }) => ({ label: c.name, value: c.id }));
      },
      async poll({ config, cursor }: any, ctx: any) {
        const ch = encodeURIComponent(config.channelId);
        const since = cursor ? `?cursor=${encodeURIComponent(String(cursor))}` : "?limit=0";
        const res = await ctx.connection.fetch("feed", {
          accountId: config.account,
          url: `https://api.example.com/v1/channels/${ch}/events${since}`,
          allowStatuses: [200, 410],
        });
        if (res.status === 410) {
          const head = await ctx.connection.fetch("feed", {
            accountId: config.account,
            url: `https://api.example.com/v1/channels/${ch}/events?limit=0`,
          });
          return { events: [], cursor: head.data.nextCursor, gap: true };
        }
        return {
          cursor: res.data.nextCursor,
          events: (cursor ? res.data.events : []).map((ev: any) => ({
            id: String(ev.id),
            summary: ev.title,
            outputs: { out: ev, text: `${ev.title}\n\n${ev.body}` },
          })),
        };
      },
      async sample({ config }: any, ctx: any) {
        const ch = encodeURIComponent(config.channelId);
        const { data } = await ctx.connection.fetch("feed", {
          accountId: config.account,
          url: `https://api.example.com/v1/channels/${ch}/events?limit=1`,
        });
        const ev = data.events[0];
        return ev ? { id: `sample:${ev.id}`, summary: ev.title, outputs: { out: ev, text: ev.body } } : null;
      },
    },
  };
  ```

### 样例 5：双层沙箱 `iframe` 微件 + Python 进程包与同进程句柄
- **`pack.json`**：
  ```json
  {
    "protocol": 1,
    "id": "py-csv",
    "version": "0.1.0",
    "title": { "zh": "Python CSV 分布过滤", "en": "Python CSV Filter" },
    "runtime": "python",
    "entry": "./nodes.py",
    "python": { "requires": ">=3.10", "wheelsOnly": true, "dependencies": [] },
    "permissions": { "files": "workspace-read" },
    "contributes": {
      "types": [{
        "id": "py-csv/dataset-handle",
        "title": { "zh": "CSV 数据集句柄", "en": "CSV Dataset Handle" },
        "representation": "handle",
        "serializableToText": false
      }],
      "widgets": {
        "histogram": { "entry": "./widget.html", "surface": "card" }
      },
      "nodes": [{
        "flowType": "py-csv/filter",
        "version": 1,
        "family": "data",
        "icon": "filter",
        "faces": ["run"],
        "title": { "zh": "CSV 异常值过滤", "en": "CSV Outlier Filter" },
        "configSchema": {
          "type": "object",
          "properties": { "threshold": { "type": "number", "minimum": 0, "maximum": 1, "default": 0.8 } },
          "required": ["threshold"],
          "additionalProperties": false
        },
        "widget": { "id": "histogram", "defaultHeight": 160, "minHeight": 120 },
        "ports": [
          { "kind": "fixed", "id": "in", "role": "continuation", "direction": "in", "dataType": "signal" },
          { "kind": "fixed", "id": "csv_file", "role": "reference", "direction": "in", "dataType": "file" },
          { "kind": "fixed", "id": "out", "role": "continuation", "direction": "out", "dataType": "list" },
          { "kind": "fixed", "id": "stats", "role": "continuation", "direction": "out", "dataType": "record" },
          { "kind": "fixed", "id": "handle", "role": "continuation", "direction": "out", "dataType": "py-csv/dataset-handle" },
          { "kind": "fixed", "id": "error", "role": "continuation", "direction": "out", "dataType": "text", "fixed": "error" }
        ],
        "capabilities": { "runsCode": true, "emitsStatusEvents": true },
        "quickCreate": { "canvas": true, "afterContinuationOut": true, "afterReferenceOut": true }
      }]
    }
  }
  ```
- **`widget.html`**：
  ```html
  <!doctype html>
  <meta charset="utf-8" />
  <div id="app"><input id="th" type="range" min="0" max="1" step="0.05" /><span id="label"></span></div>
  <script>
    const input = document.getElementById("th"), label = document.getElementById("label");
    window.addEventListener("message", (ev) => {
      if (ev.data?.method === "widget.init") {
        input.value = String(ev.data.params.config?.threshold ?? 0.8);
        label.textContent = ev.data.params.summary ?? "";
      }
    });
    input.addEventListener("change", () => {
      parent.postMessage({ jsonrpc: "2.0", id: Date.now(), method: "config.patch", params: { threshold: Number(input.value) } }, "*");
    });
  </script>
  ```
- **`nodes.py`**（按 `§1.3.4` 值形状表，`inputs["csv_file"]` 为路径数组 `list[str]`，取首项 `paths[0]` 打开只读路径）：
  ```python
  class CsvOutlierFilter:
      def run(self, req, ctx):
          paths = req["inputs"].get("csv_file") or []
          if not paths:
              raise ValueError("请先连接一个 CSV 文件节点")
          path = ctx.files.open_read_path(paths[0])
          print(f"Scanning {path}...")
          kept, dropped = [], 0
          with open(path, "r", encoding="utf-8") as f:
              for line in f:
                  if line.strip():
                      kept.append(line.strip())
                  else:
                      dropped += 1
          handle = ctx.handles.register("py-csv/dataset-handle", kept, summary=f"{len(kept)} rows")
          return {
              "outputs": {
                  "out": kept,
                  "stats": {"kept": len(kept), "dropped": dropped},
                  "handle": handle,
              },
              "summary": f"保留 {len(kept)} 行 · P95 预览",
          }

  NODES = {"py-csv/filter": CsvOutlierFilter()}
  ```

---

## 四、分步实施路线图（Step 0 → Step 6）

### Step 0：环境修复与基线缺陷 A–H 收口（不改协议架构）
- **任务**：
  1. 停止运行中的 `dev` 进程，检查并用 `cmd /c rmdir`（不跟进联接）修复损坏的 `node_modules` 链接，`pnpm install --prefer-offline` 后恢复 `pnpm-lock.yaml`，确认基线 `pnpm check` 通过；
  2. 修复缺陷 **A**（`eventRouter.ts` 事件目标及其 `continuation` 可达子图动态并入 `run.participants`）、**B**（`scheduler.ts` `releaseInTransaction` 对 `loopCapReached` 调用 `applyExtendLoop` 并在 `operatorService.ts` 校验整个 SCC 节点可见性与 `maxLoopExtensions` 配额）、**C**（`containers.ts:307` 与 `variables.ts:165` 投递幂等 ID 纳入 `token.id`）、**D**（`useCanvasScene.ts` 等待态纳入 `awaiting`）、**E & F**（`schedulerTokens.ts` 旁路节点保留容器投递，`eventRouter.ts` 事件线跳过 `bypassed` Agent）、**G**（`graphAdvance.ts` `collectCompletedUpstreamSources` 穿透读取上游已完成 `flow` 节点产出）、**H & `.at(-1)` & `variableChanged`**（`exec-*` 引用线不再注入空便签，拉线菜单与拖线落点不再提供连向非 Agent 节点的候选；本步不改 `canConnect`，以免旧画布加载失败，正式拒绝与加载诊断在 Step 2a；单输入节点优先读 `continuation` 口而非 `.at(-1)`；运行外 `variableChanged` 检查 `settings.automaticTriggers`）。
- **验收**：新增 `packages/flowspace/test/baseline-defects.test.ts` 覆盖 A–H 全部用例，`pnpm check` 与 `pnpm test:integration` 通过。

### Step 1：冻结协议类型、连线规则与 5 个样例的纯函数契约测试
- **任务**：
  1. 新建 `packages/flowspace/src/sdk/index.ts` 定义第 1.2–1.7 节全部接口（含 `PortCondition`、`CatalogResponse`、`ConnectionAccountRecord`、`TriggerDurableRecord`、`NodeTriggerPolicy`、`purpose: "tool"`、无点号兼容 `CustomTypeId`），在 `scripts/compiler.mjs` 增加 `lib/sdk.js` + `lib/sdk.d.ts` 构建输出与 `package.json` `exports["./sdk"]`；
  2. 新建双端共享模块 `packages/flowspace/src/core/nodes/catalog.ts`（加入 `tsconfig.client.json`）：实现 `PackManifest` 校验、`evalPortTemplates` 与 `reconcileResolvedPorts(doc)`；在 `connect.ts` 将第 1.3.2 节匹配规则实现为只依赖两端 `PortSpec` 与节点种类的纯函数并由 `canConnect` 调用（`"any"`、`CustomTypeId`、`continuation -> signal`、`purpose: "tool"` 仅连 Agent、泛型口严格匹配、自定义节点的非文本口拒绝异型输入；内置节点判定不变）；
  3. 编写 5 个完整样例夹具单测；实现 `canLinkMessage`、`messagePortPoint`、消息状态迁移与 `canPlugSlot` 纯函数及单测（本步不接存储与界面）。
- **验收**：
  - `packages/flowspace/test/pack-protocol-spec.test.ts` 通过：5 个样例全部通过清单解析、端口求值与匹配规则纯函数测试（每个样例至少有一条可用的上游来源），并断言便签连 `csv_file`、便签连已收敛为 `list` 的 `$T` 口、`tool` 口连拆分节点均被拒绝；
  - 连线兼容基线：在改动前导出全部内置来源 × 内置目标端口的 `canConnect` 结果作为测试夹具，改动后逐项一致（含上述 7 个节点的全部引用来源；`exec-*` 引用线到非 Agent 的变化留到 Step 2a，届时单独更新夹具）；
  - 本步不改存储格式与调度器：`checkDocument` 校验放在 Step 2a，真实调度运行放在 Step 2b；
  - `pnpm pack:plugin && node scripts/package-smoke.mjs` 通过。

### Step 2a：27 个内置节点端口迁移、`resolvedPorts` 水合与按需目录同步
- **任务**：
  1. 迁移 `src/core/nodes/**` 全部 27 个内置节点至 `PortTemplate[]`（`merge-sort` 缺省 `output` 为 `"list"`；Host 侧保留原 Zod `.superRefine()` 跨字段校验，导出带 `"u"` 正则语义的 JSON Schema + `FieldUiMeta`）；
  2. 改造 `portsOf(node)` 为“描述存在时实时求值 + 局部水合 `grow`/`$T`，仅缺包时整份回退 `resolvedPorts`”，在连线编辑、配置修改、`catalogRevision` 变化、加载、导入、粘贴（`subgraphs.ts`）、扇出同步（`fanout.ts`）全路径执行 `reconcileResolvedPorts(doc)` 并与连线合成单次撤销；
  3. 放宽 `storage.ts` 的 `flowType`（现有正则不接受包 ID 中的点与下划线）与 `flowContentSchema`（支持 `CustomTypeId`），持久化 `resolvedPorts`、`slot`、`FlowNode.trigger`；按第 1.3.3 节实现 `checkGraph` 的加载宽容与编辑严格、`GraphDiagnostic` 下发，以及断开线、需修复节点的画布与检查器显示；
  4. 实现 `FlowspaceSnapshot.catalogRevision` + `@Remote catalog(): CatalogResponse` + 客户端 `catalogVersion` 几何/远景缓存失效 + `GenericFlowView.tsx`。
- **验收**：27 个内置节点 41 组端口配置（含 `config = {}`）与原函数一致，原 `.superRefine` 单测全绿；5 个样例在真实画布上通过 `canConnect` 与 `checkDocument`（含样例 2 的 `grow` 增长与 `$T` 收敛）；旧画布、旧模板、旧快照夹具全部照常加载；包删除端口、改配置格式、停用、卸载后冷启动均能打开画布并给出诊断，问题未修复时拒绝启动且其余编辑仍可保存；包修改端口后画布节点即时生效、卸载包后回退 `resolvedPorts` 保连线、单次 `Ctrl+Z` 同步回退连线与端口；`pnpm check` 通过。

### Step 2b：业务层去硬编码、`FlowNode.trigger` 单真源迁移与多出口推进
- **任务**：
  1. 按第 2.2.1 节文件清单将 `connect.ts`、`graph.ts`、`graphAdvance.ts`、`interactions.ts`、`variables.ts`、`referenceService.ts`、`nodeFields.ts`、`documentService.ts`、`documentPatch.ts`、`operatorService.ts`、`directorService.ts` 切换为读取 `NodeCapabilities` / `faces`；
  2. 在 `storage.ts` 加载时将旧 `flowspace/trigger` 的 `config.{enabled, cooldownSec, dailyLimit, busy}` 统一迁移至 `node.trigger` 并删除旧键；在导入、模板导出/实例化、粘贴、导演创建/模板展开四条路径统一强制置 `node.trigger.enabled = false`，并在模板导出时剥离 `taint`、账号引用与审批章，同步更新 `transientFree` 与 `STRUCTURE_TRANSIENT_FIELDS`；
  3. 将旧存档 `exec-terminal` / `exec-git` 指向 Agent 的缺省 `slot` 引用线归一为 `slot: "tool"`；
  4. 扩展 `Scheduler` / `schedulerTokens.ts` / `edgeInspector.ts` 支持第 1.3.4 节输入输出值解包封装、单口多线规则、多出口 `routes` / `portOutputs` 与缺省 `outputs` 键推导；
  5. 实现 `hasSideEffects(node)`（第 2.2.4 节）；新建 `src/host/executionGate.ts` 并接入 `DshRuntime.execute`，先落实第 2.3.5 节第 2 种情形（`agentAuthored` 首次确认）；第 1 种情形（污点）在 Step 3c 接入。
- **验收**：静态扫描确认业务层按第 2.2.1 节白名单无违规 `flowspace/*` 特判；导入、模板、粘贴、导演四条路径均强制关闭触发器；导演新建第三方副作用节点置 `agentAuthored`，首次执行被 `executionGate` 拦下；样例 1 与样例 2 挂载桩执行器在真实 `Scheduler` 中跑通（值形状解包、按 `outputs` 键推导出口、`signal` 口汇合多个上游、互斥分支接同一 `record` 口、多份 `record` 同时到达报错）；`pnpm check` 通过。

### Step 2c：Agent 插槽拼装（身份、背景、对话）与最终提示词预览
- **任务**：
  1. `types.ts`、`storage.ts`、`connect.ts`、`documentPatch.ts`、`nodeFields.ts`、`subgraphs.ts`、`fanout.ts` 支持第 1.7.1 节字段，并把 `canPlugSlot` 接入编辑与加载校验；
  2. 实现 `src/host/agentSlots.ts`（注册、注销、缓存、限流、`slotManifest`），接入 `DshRuntime.ensure`、`agent/created`、`agent/disposed`，并按第 1.7.3 节去除重复注入；
  3. 实现悬停展开面板、插槽落点、`@Remote agentPromptPreview` 与预览界面。
- **验收**：
  - 旧画布全部引用线的实际请求与改动前一致；同一便签换到不同插槽，模型请求中的位置随之改变且不重复；
  - 身份清空即消失、不影响其他 Agent 与子 Agent；含 `{{` 的便签不报错；三种 `identityMode` 与预设冲突退回均符合规则；
  - 背景在同一回合内更新并受限流；锁定后本回合不变；文件、终端来源首回合即可用；
  - 新建会话的首个请求已含插槽内容；Host 重启后自动恢复；改线、删线、换绑、分叉后无残留；
  - 预览各段与随后真实请求一致，且不产生会话事件与模型请求；悬停、键盘、拖线三种方式均可展开且不改变布局；`pnpm check` 与 `pnpm test:integration` 通过。

### Step 3a：QuickJS WASM 预留配额沙箱池、文件监听与单包开发模式
- **任务**：
  1. 在 `scripts/compiler.mjs` 增加 `lib/sandbox-worker.js` 入口，按包根定位 Worker；实现 `sandboxRunner.ts` + `sandbox-worker.ts`（总并发 `6` = 步骤最多 `4` + 触发/选项保底预留 `2`、每次调用新建并销毁独立 `QuickJSRuntime` + `QuickJSContext`、池排队与 `ctx.llm` 等待不计入 30s 超时、内置解析 `"dsh-flowspace/sdk"`）；
  2. 实现 `packScanner.ts`：通过 `resolveDshHome()` 扫描双目录，按排除列表与防越界软链接规则算 `codeSha256`；优先使用 Node 24 原生递归 `fs.watch`（Linux 不支持递归时自动回退包目录单级 `fs.watch`）+ 250ms 防抖；管理 `trusted_packs` 与单包显式“开发模式”；
  3. 实现基础 `capabilityBridge.ts`（`log`、`progress`、`state`、`vars`、`llm`、`ContentSpills`；暂锁网络能力）与 `PacksSurface.tsx`。
- **验收**：样例 1/2 放入包目录运行通过；验证跨次调用零残留全局状态、4 个慢速 `llm` 步骤不阻塞 `options`/`poll` 快速槽位、OOM/死循环单 Worker 安全隔离、开发模式秒级热更新且扩权必重审；`pnpm check` 通过。

### Step 3b：Agent `slot: "tool"` 工具挂载与审批规则
- **任务**：
  1. 实现 `src/host/packTools.ts`：挂载 `slot: "tool"` 引用线至对应 Agent 会话；
  2. 落实第 2.2.3 节审批规则：`tainted_sessions` 会话强制询问且禁止 `edge.ask === false` 豁免；未污染会话下 `hasSideEffects(node)` 为真默认询问，其余工具仅在 `edge.ask === true` 时询问。
- **验收**：无副作用工具默认免询问、副作用工具默认弹窗、进程包未声明 `sideEffects` 也默认弹窗、污染会话下即便设 `edge.ask = false` 仍强制拦截询问；`pnpm check` 通过。

### Step 3c：画布会话家族污点护栏、`tools/pre-execute` 门禁与解锁 `http` 白名单
- **任务**：
  1. 实现 `src/host/taintGuard.ts`：追踪画布根会话及其全部后代子会话家族；外部触发器与包网络返回强制写入一级 `taint: "untrusted"` 并贯穿便签、看板、文件容器、变量（含 `{{var.x}}`）及父子/团队消息；原生 `web_fetch`/`web_search` 默认仅置标记，由 `settings.strictWebToolTaint` 控制是否升为拦截级；
  2. `tools/pre-execute` 与 `packTools` 拦截时仅查 `tainted_sessions.has(exec.agent.id)`（封堵派子 Agent 或解绑节点绕过），落实已污染 `SessionId` 不可原地洗白规则；
  3. 在 `executionGate.ts` 接入第 2.3.5 节第 1 种情形（步骤输入带污点时所有副作用节点一律确认），并实现第 2.3.6 节插槽限制与第 2.3.7 节边界标签；
  4. 以上全部通过测试后，再解锁 `capabilityBridge.ts` 的 `ctx.http.fetch`（具体域名白名单 + DNS 解析私网/回环 IP 拦截）。
- **验收**：单测验证完全访问会话下“带污点的桩触发器 → 终端节点”“→ Git 操作”“→ 自定义副作用节点”均停在确认且未执行、`config.approved` 不豁免、重跑再次确认、操作员不能代答；同一内容经数据节点、便签、变量、扇出泳道中转后仍被拦下；注入 Agent 的不可信内容带边界标签且无法用伪造结束标签逃逸；受污染 `danger-full-access` 会话派子 Agent 跑命令或从节点解绑后跑命令均被拦截（`never` 策略下返回 `APPROVAL_REJECTED`），默认配置下普通画布 Agent 调用 `web_fetch` 后不破坏后续命令执行；`pnpm check` 与 `pnpm test:integration` 通过。

### Step 3d：消息端口、消息线与 Host 消息服务
- **任务**：
  1. **文档与编辑**：`types.ts`、`storage.ts`（文档、快照、模板 Schema 与加载校验）、`documentPatch.ts`、`nodeFields.ts`、`subgraphs.ts`、`templates.ts`、`documentService.ts`、`directorService.ts`、`directorHistory.ts`、`generationHistory.ts`、`useCanvasDocument.ts`、`canvasGraphOps.ts` 支持 `messageLinks`；
  2. **画布**：Agent 节点底边线右侧的消息端口、独立拖线会话、连线渲染与命中、远景、折叠分组、`InspectorMessageLinkSection.tsx`、“原生通信弧”改名；
  3. **Host**：`src/host/messages/` 下实现 `messageService.ts`、`messageStore.ts`、`adapterRegistry.ts`、`dshAgentAdapter.ts`、`packAdapter.ts`（本步只接沙箱包）与 `message_peers` / `message_send` 工具；
  4. 接入第 2.7 节授权、污点、执行检查与限制；`scheduler.onTurnStart` / `finish` 排除消息回合。
- **接口实测**：已用 DSH 0.2.2-rc.3 加模拟模型验证：自定义 `MessageSource` 的 `steer` / `followup` 会写入会话日志并保留 `messageId`，`inject` 不唤醒空闲会话，`inbox.remove` 可收回，消息回合的 `turn/start` 没有 `requestId`。**仍须开工前验证**：Host 重启后的可读性、`agent/inbox/discarded` 的触发时机；不成立则先修订第 1.6.7 节。
- **验收**：
  - 两个 Agent 节点、Agent 与桩自定义节点均可双向收发；忙时插话、排队、留存与空闲不唤醒均符合设置；用测试适配器替换后无需改消息服务；
  - 有无消息线时，同一画布的可达、循环、汇合、扇出、布局结果与运行记录逐项一致；等待监听的步骤不会被消息回合误唤醒，正在运行的步骤仍正常结束；
  - 崩溃点测试（存档后、`accepted` 后、确认前）均不丢失、不重复；撤销、重做、恢复快照不重发；换绑会话、删节点、停用包、取消运行行为符合第 1.6.5 节；
  - 伪造 `from`、伪造结束标签、绕过限流、导演自授信任均被拒绝；污点经 Agent → 自定义节点 → Agent 仍保留；两端自动互答在 `maxHops` 停下；
  - 端口在展开、紧凑、远景、折叠分组与缩放后均与线端点重合，不遮挡团队端口、缩放手柄与底栏控件；旧文档正常加载；`pnpm check` 与 `pnpm test:integration` 通过。

### Step 3e：技能、收尾、装备包与包的 `read` / `check` 面
- **任务**：
  1. `agentSlots.ts` 增加技能注册与收尾检查；条件节点、代码节点增加检查口；
  2. 新增内置节点 `flowspace/loadout`；规则类数据节点增加引用出口（同步更新 Step 1 连线基线与 Step 2a 端口夹具，只允许新增项）；
  3. 沙箱包接入 `node.read` / `node.check`，占用普通步骤的 4 个槽位；`read` 结果缓存，刷新间隔不低于 5s。
- **验收**：技能目录只出现在对应 Agent、正文可加载、断线即消失；检查不通过在同一回合打回，达到上限后放行，检查报错不阻塞；装备包换装后请求内容随之变化，嵌套、成环、去重符合规则，两条泳道可用不同装备包；规则数据节点即时求值且不产生运行；不可信内容无法经装备包或数据节点进入身份与技能；`pnpm check` 与 `pnpm test:integration` 通过。

### Step 4：零信任外部连接与独立 `per-record` 触发器引擎
- **任务**：
  1. 在 `packages/flowspace/package.json` `devDependencies` 补齐可选 DSH 类型包并在 `dshServices.ts` 补齐 `optionalService` 访问器；
  2. 实现 `src/host/connections.ts`：管理 `connection_accounts` 表与 `dsh-flowspace/conn-${id}` 凭据，支持 `client: "user-provided"` / `allowClientSecret` / `extraAuthParams`、固定 `/api/flowspace/oauth/callback`（一次性 `state` 校验 + 无 `webServer` 回环/粘贴码兜底）、`boundOrigin` 校验、禁 `..` 路径穿越、跨域 `3xx` 重定向剥离令牌与 SSRF 复检、401 单飞刷新与 429 退避；
  3. 打开独立 `per-record` 存储域 `flowspace-triggers`（含 `trigger_records`、`trigger_bootstrapped`、`webhook_endpoints`）实现 `triggerRuntime.ts`：4 KiB 超限落盘、`KeyedSerialQueue` + `KvTable.update`、`trigger_bootstrapped` 丢失对比自动置 `gap: true`、冷却/日上限/总闸关闭留箱、预分配 `runId` 崩溃恢复幂等、`poll`（200/300 水位）与 `webhook`（256-bit 服务端私有令牌 + 1 MiB 限流 + 满 200 返 `503`）背压；
  4. 升级 `ConfigForm.tsx` 与 `InteractionViews.tsx`（含 `FlowNode.trigger` 控件、账号选择器、`dynamic-select`、试拉预览与积压控制）。
- **验收**：本地 HTTP 桩跑通样例 3 与样例 4，验证跨域 `3xx` 自动剥离令牌、模板导出不含 Webhook 令牌与账号引用、复制触发器不误报 `gap` 而磁盘记录损坏自动点亮 `gap`、冷却/总闸关闭留箱零丢失、崩溃恢复零重复启动；`pnpm check` 与 `pnpm test:integration` 通过。

### Step 5：双层沙箱 `iframe` 微件界面（数据最小化 + 6 种外带向量回归测试）
- **任务**：
  1. 实现 `src/client/nodes/SandboxWidgetView.tsx`：采用双层 `iframe`（外层 `frame-src 'none'` + 内层无 `blob:` 的 CSP），仅下发本节点 `config` 与 `summary`，实现 `widget.init` / `config.patch` / `action.invoke` / `ui.resize` 通信；
  2. 实现未聚焦滚轮/平移透明遮罩与 **12～16 个**活跃微件 LRU 池。
- **验收**：浏览器自动化测试验证 6 种 HTTP 子资源/导航外带方式（`fetch`、`<img>`、`<link rel="prefetch">`、`location.href`、`<meta refresh>`、`<a href>.click()`）及跳父页、弹窗、孙层 `iframe` 跳转全部被拦截，微件收到的数据不含非本节点信息，死循环与画布缩放互不阻塞。

### Step 6：Node 24 / Python 进程包运行时与同进程句柄（`HostHandleStore`）
- **任务**：
  1. 在 `scripts/compiler.mjs` 增加 `lib/node-pack-runner.js` 入口，`"python"` 列入 `package.json` `"files"`，通过包根路径定位启动器；
  2. 实现 `processSupervisor.ts`：统一使用 `stdin/stdout` 单向管道（不在 Python 使用 `control: "pipe"`），实装 **5 分钟空闲自动回收**与**连续 3 次异常退出熔断器**；
  3. 实现 `nodeRunner.ts`（`--ignore-scripts --ignore-workspace`）、`pythonRunner.ts` + `py_runner.py`（`-X utf8 -I -u` + `os.dup(1)` + `--only-binary :all:` + `open_read_path`）及 `handleStore.ts`（`ctx.handles.register` / `handle.dispose`，严格限定同一进程包单子进程内使用，跨包/跨进程报错，运行结束自动释放）；
  4. `packAdapter.ts` 接入进程包常驻消息会话（第 1.6.8 节）。
- **验收**：中文 Windows 本机跑通样例 5（真实连接 `File` 容器与启动线），验证中文输入输出、`print()` 隔离、双向并发无死锁、同进程句柄传递与运行结束释放、跨包传句柄拒绝、5 分钟空闲回收与 3 次崩溃熔断、桩进程包经常驻会话主动发消息且会话期间不被回收、关闭后令牌失效，以及 `pnpm check`、`pnpm test:integration`、`pnpm pack:plugin && node scripts/package-smoke.mjs` 全量通过。

---

## 五、关键修改与新增文件总表

| 模块域 | 改造已有文件（改前必跑 `node scripts/backup.mjs`） | 新增文件 |
| :--- | :--- | :--- |
| **构建、打包与公开 SDK** | `scripts/compiler.mjs`<br>`packages/flowspace/package.json`<br>`packages/flowspace/tsconfig.client.json` | `packages/flowspace/src/sdk/index.ts` |
| **共享协议、图、克隆与调度引擎** | `packages/flowspace/src/types.ts`<br>`packages/flowspace/src/core/nodes/types.ts`<br>`packages/flowspace/src/core/nodes/registry.ts`<br>`packages/flowspace/src/core/nodes/**/*.ts`（27 个内置节点）<br>`packages/flowspace/src/core/connect.ts`<br>`packages/flowspace/src/core/graph.ts`<br>`packages/flowspace/src/core/graphAdvance.ts`<br>`packages/flowspace/src/core/fanout.ts`<br>`packages/flowspace/src/core/scheduler.ts`<br>`packages/flowspace/src/core/schedulerTokens.ts`<br>`packages/flowspace/src/core/eventRouter.ts`<br>`packages/flowspace/src/core/documentPatch.ts`<br>`packages/flowspace/src/core/nodeFields.ts`<br>`packages/flowspace/src/core/geometry.ts`<br>`packages/flowspace/src/core/document.ts`<br>`packages/flowspace/src/core/templates.ts`<br>`packages/flowspace/src/core/i18n.ts` | `packages/flowspace/src/core/nodes/catalog.ts`<br>`packages/flowspace/src/core/messageLinks.ts`<br>`packages/flowspace/src/core/agentSlots.ts`<br>`packages/flowspace/src/core/nodes/loadout.ts` |
| **Host 服务、污点护栏、连接与运行时** | `packages/flowspace/src/index.ts`<br>`packages/flowspace/src/host/dshServices.ts`<br>`packages/flowspace/src/host/storage.ts`<br>`packages/flowspace/src/host/content.ts`<br>`packages/flowspace/src/host/runtime.ts`<br>`packages/flowspace/src/host/referenceService.ts`<br>`packages/flowspace/src/host/edgeInspector.ts`<br>`packages/flowspace/src/host/documentService.ts`<br>`packages/flowspace/src/host/directorService.ts`<br>`packages/flowspace/src/host/operatorService.ts`<br>`packages/flowspace/src/host/variables.ts`<br>`packages/flowspace/src/host/containers.ts`<br>`packages/flowspace/src/host/nodes/interactions.ts`<br>`packages/flowspace/src/host/nodes/operations.ts` | `packages/flowspace/src/host/packs/packScanner.ts`<br>`packages/flowspace/src/host/packs/capabilityBridge.ts`<br>`packages/flowspace/src/host/packs/sandboxRunner.ts`<br>`packages/flowspace/src/host/packs/sandbox-worker.ts`<br>`packages/flowspace/src/host/packs/processSupervisor.ts`<br>`packages/flowspace/src/host/packs/nodeRunner.ts`<br>`packages/flowspace/src/host/packs/node-pack-runner.ts`<br>`packages/flowspace/src/host/packs/pythonRunner.ts`<br>`packages/flowspace/src/host/packs/handleStore.ts`<br>`packages/flowspace/src/host/executionGate.ts`<br>`packages/flowspace/src/host/agentSlots.ts`<br>`packages/flowspace/src/host/packTools.ts`<br>`packages/flowspace/src/host/taintGuard.ts`<br>`packages/flowspace/src/host/messages/messageService.ts`<br>`packages/flowspace/src/host/messages/messageStore.ts`<br>`packages/flowspace/src/host/messages/adapterRegistry.ts`<br>`packages/flowspace/src/host/messages/dshAgentAdapter.ts`<br>`packages/flowspace/src/host/messages/packAdapter.ts`<br>`packages/flowspace/src/host/connections.ts`<br>`packages/flowspace/src/host/triggers/triggerRuntime.ts`<br>`packages/flowspace/python/py_runner.py` |
| **Web Client 目录同步、模板与双层微件** | `packages/flowspace/src/client/bridge.ts`<br>`packages/flowspace/src/client/templates.ts`<br>`packages/flowspace/src/client/subgraphs.ts`<br>`packages/flowspace/src/client/nodes/index.ts`<br>`packages/flowspace/src/client/nodes/ConfigForm.tsx`<br>`packages/flowspace/src/client/nodes/FlowShell.tsx`<br>`packages/flowspace/src/client/nodes/InteractionViews.tsx`<br>`packages/flowspace/src/client/QuickCreateMenu.tsx`<br>`packages/flowspace/src/client/canvas/CanvasWorld.tsx`<br>`packages/flowspace/src/client/canvas/CanvasNodeCard.tsx`<br>`packages/flowspace/src/client/surfaces/InspectorNodeSection.tsx`<br>`packages/flowspace/src/client/surfaces/InspectorEdgeSection.tsx`<br>`packages/flowspace/src/client/canvas/useCanvasDocument.ts`<br>`packages/flowspace/src/client/canvas/useCanvasScene.ts`<br>`packages/flowspace/src/client/canvas/cards/BasicNodeBodies.tsx`<br>`packages/flowspace/src/client/canvas/overviewScene.ts`<br>`packages/flowspace/src/client/canvas/OverviewCardAtlas.ts`<br>`packages/flowspace/src/client/canvas/canvasGraphOps.ts`<br>`packages/flowspace/src/client/canvas/useCanvasGestures.ts`<br>`packages/flowspace/src/client/canvas/WireCanvasStage.tsx`<br>`packages/flowspace/src/client/canvas/TemporaryWireLayer.tsx`<br>`packages/flowspace/src/client/directorHistory.ts`<br>`packages/flowspace/src/client/generationHistory.ts`<br>`packages/flowspace/src/client/surfaces/InspectorPanel.tsx` | `packages/flowspace/src/client/nodes/GenericFlowView.tsx`<br>`packages/flowspace/src/client/nodes/SandboxWidgetView.tsx`<br>`packages/flowspace/src/client/surfaces/PacksSurface.tsx`<br>`packages/flowspace/src/client/surfaces/InspectorMessageLinkSection.tsx`<br>`packages/flowspace/src/client/canvas/AgentSlotPanel.tsx`<br>`packages/flowspace/src/client/surfaces/PromptPreview.tsx` |

---

## 六、最终端到端验收清单（Verification）

1. **全量构建、可选服务兼容与打包冒烟**：`pnpm check`、`pnpm test:integration`、`pnpm pack:plugin && node scripts/package-smoke.mjs`（确认无硬运行时未声明依赖，缺省 `webServer`/`authorization` 的精简 Profile 正常启动）。
2. **协议、严格连线、热更新与撤销回归**：
   - 5 个样例全部通过真实画布连线校验（便签连 `csv_file`、便签连已收敛 `$T` 口、`tool` 口连非 Agent 均被拒绝），样例 1/2 在 Step 2b 跑通调度；
   - 内置节点连线结果与改动前逐项一致（`exec-*` 引用线到非 Agent 除外），旧画布、旧模板、旧快照照常加载；包删改端口或配置后冷启动仍能打开画布并给出诊断；
   - 27 个内置节点 41 组端口配置 100% 相等性断言 + 原 `.superRefine` 校验回归；
   - 包修改端口后在线求值即时生效、卸载包后回退 `resolvedPorts` 保连线、单次 `Ctrl+Z` 同步回退连线与动态端口。
3. **安全、污点家族护栏与导出脱敏断言**：
   - 未获信任包零代码执行；导入、模板、粘贴、导演四路径均强制关闭触发器；导演新建副作用节点置 `agentAuthored` 待批；模板导出剥离账号、Webhook 令牌、污点与审批章；
   - 外部触发器不经 Agent 直连终端、Git 或自定义副作用节点时，完全访问会话也必须人工确认；外部触发器与包网络强制污染拦截，`tainted_sessions` 覆盖全部后代子 Agent 与解绑会话且禁止 `edge.ask === false` 免询问；原生 `web_fetch`/`web_search` 默认仅标记不阻塞，受 `strictWebToolTaint` 开关控制；
   - 双层 `iframe` 阻断 6 种 HTTP 子资源/自身导航/孙层导航泄密向量，且微件仅收到本节点 `config` 与 `summary`。
4. **消息线**：Agent 底边线右侧端口可连可用；消息线不改变任何流程结果；崩溃、撤销、重启均不丢失、不重发；授权、污点、限流与身份校验生效；新增适配器无需改消息服务。
5. **Agent 拼装**：旧引用线请求不变；各插槽位置正确、不重复、重启可恢复；预览与真实请求一致；不可信内容进不了身份与技能。
6. **触发器独立域与跨语言进程监管测试**：
   - 冷却、日上限、总闸关闭事件留箱零丢失，预分配 `runId` 崩溃重启零重复启动，`trigger_bootstrapped` 对比检测坏记录点亮 `gap`（复制节点不误报），`poll`/`webhook`(`503`) 满箱背压及跨域 `3xx` 剥离令牌生效；
   - 沙箱池 `4+2` 配额不饿死 `options`/`poll`、每次调用新建 `QuickJSRuntime` 零串状态；进程包中文 Windows `stdin/stdout` 无死锁、同进程句柄登记与释放、5 分钟空闲回收及 3 次崩溃熔断全部通过。

---

## 附录：历次审查修订记录

- **v1 → v2**：废除动态执行代码探测清单，改为静态 `pack.json`；触发器改为单记录原子写入；目录改为 `catalogRevision` 按需拉取；Python 增加 `-X utf8 -I -u` 与 `sys.path` 尾部追加。
- **v2 → v3**：微件改为双层 `iframe` 拦截自身导航；禁用 Windows Python `control: 'pipe'` 死锁方案，统一走 `stdin/stdout`；增加单包显式开发模式；补齐 `ManifestNodeDecl` / `NodeCapabilities` / `FieldUiMeta` / JSON-RPC 方法表与 5 个完整样例；拆分 `ValueDataType` 与 `"any"`；`each` 增加默认前缀防撞名；修正 `merge-sort` 缺省 `"list"` 与 `edge.ask` 默认值；弃用 `chokidar`；Step 3 拆为 3a/3b/3c。
- **v3 → v4**：补齐 `continuation -> signal` 启动口与样例 5 引用文件口；`portsOf` 改为在线求值 + 局部水合 `grow`/`$T`；补齐 OAuth2 `client` / `allowClientSecret` / `extraAuthParams` 与固定回调地址；引入 `purpose: "tool"` 端口约束；Worker 改用 `dsh-flowspace/package.json` 包根定位；界定 WebRTC 残余风险并移除内层 `blob:` 脚本源；原生 `web_fetch` 改为默认仅标记 + `strictWebToolTaint` 开关；Step 2 拆为 2a/2b。
- **v4 → v5**：补回 v4 遗漏的 `PortCondition`、去硬编码文件清单与白名单、`markDirectorNode` 规则、污染会话禁免询问、Webhook 256 位私有令牌、跨域 `3xx` 剥离令牌与 `..` 检查、模板导出脱敏与 `transientFree`、进程 5 分钟空闲回收与 3 次崩溃熔断及 Linux 监听回退；修复子 Agent 与解绑会话绕过 `tainted_sessions` 漏洞；收紧 `typeGroup` 与非文本引用口的类型匹配；将触发器状态统一迁移至 `FlowNode.trigger`（四路径默认关闭）并将 `bootstrapped` 移入服务端表；`stream` 移入二期；补齐端口 `DataType → 运行时值形状` 对照表、`ctx.handles.register` 方法与单进程同包限制、沙箱池 `4+2` 预留配额及 `$DSH_HOME` 动态解析规则。
- **v5 → v5.1**：严格连线规则限定为自定义节点与泛型口，内置节点不变并加兼容基线；`checkGraph` 改为加载宽容、编辑严格；新增步骤执行前统一检查 `executionGate` 与不可信内容边界标签；样例的 `checkDocument` 校验移到 Step 2a、调度运行移到 Step 2b；单口多线改为按实际到达份数处理；补触发器读写点、`intervalSec` 含义、记录清理时机与 `resolveDshHome` 对照测试。
- **v5.1 → v5.2**：新增通用消息端口与消息线（第 1.6、2.7 节与 Step 3d，端口在 Agent 节点底边线右侧，独立 `messageLinks` 模型，外部 Agent 适配以后另做）；引用插槽 `message` 更名 `inject`；副作用改由 Host `hasSideEffects` 判定；Node / Python 包产出默认不可信。
- **v5.2 → v5.3**：补入 Agent 插槽与提示词拼装（第 1.7 节、Step 2c、Step 3e）：身份、背景、对话、技能、能力、收尾，悬停展开，最终提示词预览，装备包；`read` / `check` 面由二期提前；第 2.3.6 节增加不可信内容的插槽限制，原边界标签顺延为第 2.3.7 节；补消息接口实测结果。
