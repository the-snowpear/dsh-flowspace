/** The serializable node-pack protocol. This entry has no Host or browser dependencies. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
    [key: string]: JsonValue;
}
export interface Waypoint {
    x: number;
    y: number;
}
export interface FlowSpill {
    locator: string;
    preview: string;
    bytes: number;
}
export interface FlowItem {
    key: string;
    value?: JsonValue;
    spill?: FlowSpill;
    taint?: "untrusted";
}
export interface FlowContent {
    taint?: "untrusted";
    dataType: ValueDataType;
    value?: JsonValue;
    items?: FlowItem[];
    originalCount?: number;
    spill?: FlowSpill;
}
export interface ContextSnapshot {
    id: string;
    kind: "conclusion" | "session" | "fork" | "text" | "file";
    referenceKind?: "file" | "changes" | "git" | "terminal" | "display" | "note" | "board-card" | "board" | "variable";
    missing?: boolean;
    sourceNodeId: string;
    sourceSessionId?: string;
    seq?: number;
    title: string;
    text: string;
    content?: FlowContent;
    meta?: {
        reason?: string;
        confidence?: number;
        error?: string;
        exitCode?: number;
        route?: string;
        mergedCount?: number;
    };
    textSpill?: FlowSpill;
    capturedAt: number;
    version?: string;
    taint?: "untrusted";
}
/** Minimal structural node contract; adapters can specialize it to the Host FlowNode. */
export interface MessageAdapterNode {
    id: string;
    kind: string;
    flowType?: string;
    config?: JsonObject;
    sessionId?: string;
    masterOf?: string;
    generatedBy?: string;
    paused?: boolean;
    bypassed?: boolean;
}
export type LocalizedText = string | {
    zh: string;
    en: string;
    [locale: string]: string;
};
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
export declare const agentReferenceSlots: readonly ["identity", "skill", "context", "prompt", "inject", "tool", "check"];
export type AgentReferenceSlot = (typeof agentReferenceSlots)[number];
export declare const readOnlyFaces: readonly ["fingerprint", "needs", "onConnect", "onConfigChange", "define"];
export type ReadOnlyFace = typeof readOnlyFaces[number];
export type NodeFace = ReadOnlyFace | "expand" | "write" | "stream" | "run" | "tool" | "poll" | "webhook" | "manual" | "sample" | "options" | "actions" | "message" | "read" | "check" | "migrate";
/**
 * 宿主统一管理的触发器调度与护栏配置（挂载在 FlowNode.trigger，不放入包作者的 node.config；
 * 内置 flowspace/trigger 在加载文档时统一迁移至此字段，仅含可编辑配置，不含任何运行态标志）
 */
export interface NodeTriggerPolicy {
    enabled: boolean;
    intervalSec?: number;
    cooldownSec?: number;
    dailyLimit?: number;
    busy?: "queue" | "skip" | "interrupt";
}
export interface PackManifest {
    protocol: 1;
    id: string;
    version: string;
    title: LocalizedText;
    description?: LocalizedText;
    author?: string;
    runtime: "sandbox" | "node" | "python";
    readOnlyEntry?: string;
    entry?: string;
    isolation?: {
        dedicatedProcess?: boolean;
        memoryLimitMb?: number;
        cpuSliceMs?: number;
        timeoutMs?: number;
    };
    python?: {
        requires?: string;
        wheelsOnly?: boolean;
        dependencies?: string[];
    };
    permissions: {
        hosts?: string[];
        connections?: string[];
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
        templates?: PackTemplate[];
        commands?: PackCommand[];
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
        client: "user-provided" | {
            clientId: string;
        };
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
    id: string;
    packId: string;
    connectionKey: string;
    label: string;
    boundOrigin?: string;
    oauthClientId?: string;
    credentialKey: `dsh-flowspace/conn-${string}`;
    status: "active" | "reauth_required" | "revoked";
    lastError?: string;
    createdAt: number;
    updatedAt: number;
}
export type HumanKind = "approval" | "select" | "form" | "score" | "review";
export interface NodeCapabilities {
    humanKind?: HumanKind;
    staticReadable?: boolean;
    defaultReferenceSlot?: "context" | "prompt" | "inject" | "tool" | "check";
    /** Built-in scheduler semantics. */
    accumulates?: boolean;
    eventSink?: boolean;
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
    widget?: "text" | "textarea" | "code" | "number" | "slider" | "select" | "dynamic-select" | "connection" | "model" | "file";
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
    configSchema: JsonObject;
    ui?: Record<string, FieldUiMeta>;
    toolSchema?: {
        name?: string;
        description: LocalizedText;
        parameters: JsonObject;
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
    actions?: Array<{
        id: string;
        label: LocalizedText;
        confirm?: LocalizedText;
    }>;
    size?: {
        compact: [number, number];
        full: [number, number];
    };
    capabilities: NodeCapabilities;
    quickCreate?: {
        canvas: boolean;
        afterContinuationOut?: boolean;
        afterReferenceOut?: boolean;
    };
}
export interface MessagePortDecl {
    label?: LocalizedText;
    send?: boolean;
    receive?: boolean;
    maxLinks?: number;
}
export interface CustomTypeDecl {
    id: CustomTypeId;
    title: LocalizedText;
    color?: string;
    representation: "json" | "spill" | "handle";
    schema?: JsonObject;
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
    directory?: string;
    runtimeStatus?: "idle" | "preparing" | "running" | "error";
    runtimeDetail?: string;
    trustedOutput?: boolean;
    trustState: "trusted" | "untrusted" | "modified" | "disabled" | "error" | "circuit_open";
    devMode: boolean;
    /** Suggested choice for the first explicit trust review of a stock workspace scaffold. */
    suggestDevMode?: boolean;
    warnings?: string[];
    permissions: PackManifest["permissions"];
    connections?: Record<string, ConnectionDeclaration>;
    error?: string;
}
export interface CreatePackRequest {
    workspace: string;
    id: string;
    title: string;
    description?: string;
    template: "sandbox-step" | "sandbox-poll-trigger" | "python-process";
}
export interface PackGraphNode extends JsonObject {
    id: string;
    kind: "flow" | "agent" | "role" | "file" | "board" | "note" | "display" | "detail" | "group" | "git" | "changes" | "terminal";
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
}
export interface PackTemplate {
    id: string;
    title: LocalizedText;
    description: LocalizedText;
    nodes: PackGraphNode[];
    edges: PackEdge[];
    loopLimits?: Record<string, number>;
}
export interface PackCommand {
    id: string;
    title: LocalizedText;
    description?: LocalizedText;
    flowType: string;
    actionId: string;
    payload?: JsonValue;
    target?: "selected" | "canvas";
}
export interface CatalogResponse {
    templates?: PackTemplate[];
    commands?: PackCommand[];
    locales?: Record<string, NonNullable<PackManifest["contributes"]["locales"]>>;
    catalogRevision: number;
    packs: PackSummary[];
    nodes: ManifestNodeDecl[];
    types: CustomTypeDecl[];
    converters: TypeConverterDecl[];
    widgets: Record<string, {
        packId: string;
        html: string;
        surface: WidgetDecl["surface"];
    }>;
}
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
export type PortTemplate = {
    kind: "fixed";
    id: string;
    role: "continuation" | "reference" | "event";
    direction: "in" | "out";
    dataType?: PortDataType;
    purpose?: "tool" | "check";
    typeCases?: PortTypeCase[];
    defaultDataType?: PortDataType;
    typeGroup?: `$${string}`;
    allowedTypes?: ValueDataType[];
    label?: LocalizedText;
    labelKey?: string;
    fixed?: "error";
    when?: PortCondition;
} | {
    /** Adjacent each declarations sharing field/ID/label mapping expand item-by-item in declaration order. */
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
} | {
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
export interface MessageEndpoint {
    nodeId: string;
    portId: "message";
}
export interface MessageDelivery {
    whenBusy: "next-step" | "next-turn" | "hold";
    whenIdle: "hold" | "wake";
}
export interface MessageLink {
    id: string;
    a: MessageEndpoint;
    b: MessageEndpoint;
    direction: "both" | "a-to-b" | "b-to-a";
    enabled: boolean;
    delivery: {
        a: MessageDelivery;
        b: MessageDelivery;
    };
    limits: {
        maxHops: number;
        perMinute: number;
    };
    title?: string;
    waypoints?: Waypoint[];
    authoredByDirectorNodeId?: string;
    directorRevision?: number;
}
export type MessagePart = {
    type: "text";
    text: string;
};
export type MessageState = "pending" | "held" | "accepted" | "delivered" | "failed" | "expired" | "cancelled";
export interface MessageEnvelope {
    id: string;
    linkId: string;
    seq: number;
    from: MessageEndpoint;
    to: MessageEndpoint;
    parts: MessagePart[];
    replyTo?: string;
    hop: number;
    taint?: "untrusted";
    state: MessageState;
    reason?: string;
    attempts: number;
    createdAt: number;
    updatedAt: number;
}
export interface MessageEndpointAdapter<Node extends MessageAdapterNode = MessageAdapterNode> {
    readonly kind: string;
    supports(node: Node): boolean;
    status(node: Node): Promise<{
        availability: "ready" | "busy" | "offline";
        sessionId?: string;
    }>;
    deliver(envelope: MessageEnvelope, context: {
        node: Node;
        delivery: MessageDelivery;
        allowWake: boolean;
        rendered: string;
        signal: AbortSignal;
    }): Promise<{
        status: "accepted";
        receipt?: JsonValue;
    } | {
        status: "deferred";
        reason: string;
        retryAfterMs?: number;
    } | {
        status: "rejected";
        reason: string;
    }>;
    /** 重启或超时后核对是否已读到 */
    confirm?(envelope: MessageEnvelope, receipt?: JsonValue): Promise<"delivered" | "waiting" | "lost">;
    withdraw?(envelope: MessageEnvelope, receipt?: JsonValue): Promise<boolean>;
    linksChanged?(node: Node, links: MessageLink[]): void;
    dispose?(): Promise<void>;
}
export interface TriggerDurableRecord {
    id: string;
    flowType: string;
    configHash: string;
    cursor?: JsonValue;
    gap?: boolean;
    checkpointSeq: number;
    day?: string;
    hits: number;
    missed: number;
    lastAt?: number;
    nextAt?: number;
    inbox: Array<{
        eventId: string;
        runId: string;
        at: number;
        summary: string;
        source: ContextSnapshot;
        portOutputs?: Record<string, ContextSnapshot>;
    }>;
    dispatched: Array<{
        eventId: string;
        runId: string;
        dispatchedAt: number;
    }>;
    samplePreview?: ContextSnapshot;
    updatedAt: number;
}
/** These fields belong to reference wires; the task row represents continuation wires only. */
export interface AgentSlotConnection {
    slot?: AgentReferenceSlot;
    slotOrder?: number;
    slotLabel?: string;
    slotPin?: "live" | "turn";
}
export interface AgentSlotPolicy {
    identityMode?: "append" | "persona" | "exclusive";
    maxCheckRounds?: number;
}
export interface SlotManifestEntry {
    edgeId: string;
    slot: AgentReferenceSlot;
    version: string;
    hash: string;
    bytes: number;
}
export interface GraphDiagnostic {
    messageLinkId?: string;
    nodeId?: string;
    edgeId?: string;
    code: string;
    message: string;
}
export interface HandleToken {
    kind: "handle";
    handleId: string;
    customType: CustomTypeId;
    summary?: string;
}
/** Undefined is reserved for an absent port, and is omitted on the wire. */
export type NodeValue = JsonValue | HandleToken;
export type NodeInputs = Record<string, NodeValue | undefined>;
export type NodeOutputs = Record<string, NodeValue | undefined>;
export type MaybePromise<T> = T | Promise<T>;
export interface NodeCallRequest<Config extends JsonObject = JsonObject> {
    callId: string;
    flowType: string;
    config: Config;
}
export interface NodeRunRequest<Config extends JsonObject = JsonObject, Inputs extends NodeInputs = NodeInputs> extends NodeCallRequest<Config> {
    inputs: Inputs;
    runId: string;
    stepId: string;
}
export interface NodeRunResult {
    route?: string;
    routes?: string[];
    outputs: NodeOutputs;
    summary?: string;
}
export type NodeStreamResult = NodeRunResult | {
    summary: string;
} | null | void;
export interface NodeAwaitingResult {
    awaiting: {
        question: string;
        options?: string[];
        fields?: Array<{
            name: string;
            label: string;
            type: "text" | "number" | "boolean" | "select" | "score" | "review" | "like";
            required?: boolean;
            choices?: string[];
        }>;
        initial?: JsonObject;
        humanKind?: HumanKind;
    };
}
export interface NodeToolRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    args: JsonObject;
}
export interface NodeToolResult {
    content: string;
    structured?: JsonValue;
}
export interface NodeReadRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    /** The reference outlet selected by this wire. Older wires may omit the port ID. */
    portId?: string;
}
export interface NodeReadResult {
    type: ValueDataType;
    value: NodeValue;
    version?: string;
    name?: string;
    description?: string;
}
export interface NodeCheckRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    output: NodeValue;
    round: number;
}
export type NodeCheckResult = {
    ok: true;
} | {
    ok: false;
    feedback: string;
};
export interface NodeTriggerEvent {
    id: string;
    summary: string;
    outputs: NodeOutputs;
}
export interface NodePollRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    cursor?: JsonValue;
}
export interface NodePollResult {
    events: NodeTriggerEvent[];
    cursor?: JsonValue;
    gap?: boolean;
}
export interface WebhookRequest {
    method: string;
    query: Record<string, string | string[]>;
    headers: Record<string, string>;
    rawBodyBase64: string;
}
export interface NodeWebhookRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    request: WebhookRequest;
}
export interface NodeWebhookResult {
    status?: number;
    events: NodeTriggerEvent[];
    responseBody?: string;
}
export interface NodeManualRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    values?: JsonObject;
}
export type NodeSampleRequest<Config extends JsonObject = JsonObject> = NodeManualRequest<Config>;
export interface NodeOptionsRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    field: string;
}
export interface NodeOption {
    label: string;
    value: string;
}
export interface NodeActionRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    actionId: string;
    payload?: JsonValue;
}
export interface NodeActionResult {
    configPatch?: JsonObject;
    summary?: string;
    data?: JsonValue;
}
export interface NodeMessageRequest<Config extends JsonObject = JsonObject> extends NodeCallRequest<Config> {
    nodeId: string;
    envelope: MessageEnvelope;
}
export type NodeMessageResult = {
    status: "accepted";
} | {
    status: "deferred";
    reason: string;
    retryAfterMs?: number;
} | {
    status: "rejected";
    reason: string;
};
export interface NodeMigrateRequest {
    callId: string;
    flowType: string;
    oldConfig: JsonValue;
    fromVersion: number;
}
export interface NodeMigrateResult<Config extends JsonObject = JsonObject> {
    config: Config;
}
export type MessageAvailability = "ready" | "busy" | "offline";
export interface MessagePeer {
    nodeId: string;
    portId: "message";
    linkId: string;
    title: string;
    canSend: boolean;
    canReceive: boolean;
    availability: MessageAvailability;
}
export interface MessageSendRequest {
    to: string;
    parts: MessagePart[];
    replyTo?: string;
    clientMessageId?: string;
}
export interface MessageSendResult {
    id: string;
    state: MessageState;
}
export interface MessageSessionRequest<Config extends JsonObject = JsonObject> {
    sessionToken: string;
    nodeId: string;
    config: Config;
    peers: MessagePeer[];
}
export type StateScope = "node" | "run" | "canvas";
export type VariableOperation = "set" | "append" | "increment" | "decrement" | "merge";
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface HttpRequestOptions {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    json?: JsonValue;
    allowStatuses?: number[];
}
export interface HttpResponse<Data extends JsonValue = JsonValue> {
    status: number;
    headers: Record<string, string>;
    text: string;
    data: Data;
    taint: "untrusted";
}
export type ConnectionFetchOptions = HttpRequestOptions & {
    accountId?: string;
} & ({
    path: string;
    url?: never;
} | {
    url: string;
    path?: never;
});
export interface LlmCompleteRequest {
    system?: string;
    userText: string;
    provider?: string;
    model?: string;
}
export interface LlmCompleteResult {
    text: string;
    usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
    };
}
export interface FileReadOptions {
    encoding?: "utf8" | "base64";
}
export interface FileWriteOptions {
    encoding?: "utf8" | "base64";
}
export interface FileWriteResult {
    locatorOrPath: string;
    bytes: number;
}
/** Every capability is authorized and executed by the Host. */
export interface PackContext {
    readonly signal: AbortSignal;
    log(level: LogLevel, message: string): void;
    progress(ratio: number, detail?: string): void;
    state: {
        get(scope: StateScope, key: string): Promise<JsonValue | undefined>;
        put(scope: StateScope, key: string, value: JsonValue): Promise<void>;
        delete(scope: StateScope, key: string): Promise<void>;
    };
    vars: {
        get(name: string): Promise<JsonValue>;
        set(name: string, value: JsonValue, operation?: VariableOperation): Promise<JsonValue>;
    };
    http: {
        fetch<Data extends JsonValue = JsonValue>(url: string, options?: HttpRequestOptions): Promise<HttpResponse<Data>>;
    };
    connection: {
        fetch<Data extends JsonValue = JsonValue>(connectionKey: string, options: ConnectionFetchOptions): Promise<HttpResponse<Data>>;
    };
    llm: {
        complete(request: LlmCompleteRequest): Promise<LlmCompleteResult>;
    };
    messages: {
        peers(): Promise<MessagePeer[]>;
        send(request: MessageSendRequest): Promise<MessageSendResult>;
    };
    files: {
        read(locatorOrPath: string, options?: FileReadOptions): Promise<string>;
        write(locatorOrPath: string, content: string, options?: FileWriteOptions): Promise<FileWriteResult>;
        /** Process packs only. */
        openReadPath(locatorOrPath: string): Promise<string>;
    };
    handles: {
        /** Objects stay inside the same managed process; only the returned token crosses RPC. */
        register<T>(customType: CustomTypeId, value: T, options?: {
            summary?: string;
        }): Promise<HandleToken>;
        get<T = unknown>(token: HandleToken): T;
    };
}
export type PackReadContext = Omit<PackContext, "llm" | "http" | "connection" | "handles" | "state" | "vars" | "files" | "messages"> & {
    state: Pick<PackContext["state"], "get">;
    vars: Pick<PackContext["vars"], "get">;
    files: Omit<PackContext["files"], "write">;
    messages: Pick<PackContext["messages"], "peers">;
};
export interface PackMessageSessionContext {
    log: PackContext["log"];
    messages: PackContext["messages"] & {
        setAvailability(availability: MessageAvailability): Promise<void>;
    };
}
export type ReadOnlyContext = Pick<PackContext, "signal">;
export interface PackEdge extends JsonObject {
    id: string;
    kind: PortSpec["role"];
    source: string;
    target: string;
}
export interface PackPortMap {
    name: string;
    nodeId: string;
    portId: string;
    role: PortSpec["role"];
    direction: PortSpec["direction"];
}
export interface NodeRuntimeDefinition<Config extends JsonObject = JsonObject, Inputs extends NodeInputs = NodeInputs> {
    run?(request: NodeRunRequest<Config, Inputs>, context: PackContext): MaybePromise<NodeRunResult | NodeAwaitingResult> | AsyncGenerator<NodeRunResult, NodeRunResult | void>;
    fingerprint?(request: NodeCallRequest<Config> & {
        inputs: Inputs;
    }, ctx: ReadOnlyContext): MaybePromise<string | null | undefined>;
    needs?(request: NodeCallRequest<Config> & {
        inputs: Inputs;
        availablePorts: string[];
        connectedPorts: string[];
    }, ctx: ReadOnlyContext): MaybePromise<string[]>;
    onConnect?(request: NodeCallRequest<Config> & {
        direction: PortSpec["direction"];
        portId: string;
        role: PortSpec["role"];
        peer: {
            kind: string;
            flowType?: string;
            portId: string;
            dataType?: PortDataType;
        };
        existingEdges: PackEdge[];
    }, ctx: ReadOnlyContext): MaybePromise<{
        ok: true;
    } | {
        ok: false;
        reason: string;
    }>;
    define?(request: NodeCallRequest<Config> & {
        edges: PackEdge[];
    }, ctx: ReadOnlyContext): MaybePromise<{
        ports: Array<PortSpec | PortTemplate>;
        ui?: Record<string, FieldUiMeta>;
    }>;
    onConfigChange?(request: NodeCallRequest<Config> & {
        oldConfig: Config;
        newConfig: Config;
        changedFields: string[];
    }, ctx: ReadOnlyContext): MaybePromise<{
        configPatch?: JsonObject;
        uiPatch?: Record<string, FieldUiMeta>;
    }>;
    expand?(request: NodeCallRequest<Config>, ctx: PackContext): MaybePromise<{
        nodes: PackGraphNode[];
        edges: PackEdge[];
        portMap: PackPortMap[];
        loopLimits?: Record<string, number>;
    }>;
    write?(request: NodeCallRequest<Config> & {
        content: FlowContent;
        operation?: string;
        source?: string;
        runId: string;
        stepId: string;
    }, ctx: PackContext): MaybePromise<{
        version?: string | number;
        summary?: string;
        data?: JsonValue;
    }>;
    stream?(request: NodeCallRequest<Config> & {
        chunk: NodeValue;
        index: number;
        done: boolean;
        runId: string;
        stepId: string;
    }, ctx: PackContext): MaybePromise<NodeStreamResult>;
    tool?(request: NodeToolRequest<Config>, context: PackContext): MaybePromise<NodeToolResult>;
    read?(request: NodeReadRequest<Config>, context: PackReadContext): MaybePromise<NodeReadResult>;
    check?(request: NodeCheckRequest<Config>, context: PackContext): MaybePromise<NodeCheckResult>;
    poll?(request: NodePollRequest<Config>, context: PackContext): MaybePromise<NodePollResult>;
    webhook?(request: NodeWebhookRequest<Config>, context: PackContext): MaybePromise<NodeWebhookResult>;
    manual?(request: NodeManualRequest<Config>, context: PackContext): MaybePromise<NodeTriggerEvent | null>;
    sample?(request: NodeSampleRequest<Config>, context: PackContext): MaybePromise<NodeTriggerEvent | null>;
    options?(request: NodeOptionsRequest<Config>, context: PackContext): MaybePromise<NodeOption[]>;
    actions?(request: NodeActionRequest<Config>, context: PackContext): MaybePromise<NodeActionResult>;
    message?(request: NodeMessageRequest<Config>, context: PackContext): MaybePromise<NodeMessageResult>;
    migrate?(request: NodeMigrateRequest): MaybePromise<NodeMigrateResult<Config>>;
    messageOpen?(request: MessageSessionRequest<Config>, context: PackMessageSessionContext): MaybePromise<void>;
    messageClose?(request: MessageSessionRequest<Config>, context: PackMessageSessionContext): MaybePromise<void>;
}
export type PackDefinition = Record<string, NodeRuntimeDefinition>;
/** Optional author helpers preserve inference and do not inspect or execute a pack. */
export declare function defineNode<const Node extends NodeRuntimeDefinition>(node: Node): Node;
export declare function definePack<const Pack extends PackDefinition>(pack: Pack): Pack;
export interface RpcMethod<Params, Result> {
    params: Params;
    result: Result;
}
export type RpcId = string | number;
export interface RpcRequest<Method extends string = string, Params = JsonValue> {
    jsonrpc: "2.0";
    id: RpcId;
    method: Method;
    params: Params;
}
export interface RpcNotification<Method extends string = string, Params = JsonValue> {
    jsonrpc: "2.0";
    method: Method;
    params: Params;
}
export type RpcResponse<Result = JsonValue> = {
    jsonrpc: "2.0";
    id: RpcId;
    result: Result;
} | {
    jsonrpc: "2.0";
    id: RpcId | null;
    error: {
        code: number;
        message: string;
        data?: JsonValue;
    };
};
export interface HostToRunnerMethods {
    "pack.init": RpcMethod<{
        packId: string;
        packDir: string;
        entry: string;
    }, {
        ok: true;
        facesByNode: Record<string, NodeFace[]>;
    }>;
    "node.run": RpcMethod<NodeRunRequest, NodeRunResult | NodeAwaitingResult>;
    "node.expand": RpcMethod<NodeCallRequest, Awaited<ReturnType<NonNullable<NodeRuntimeDefinition["expand"]>>>>;
    "node.write": RpcMethod<Parameters<NonNullable<NodeRuntimeDefinition["write"]>>[0], Awaited<ReturnType<NonNullable<NodeRuntimeDefinition["write"]>>>>;
    "node.stream": RpcMethod<Parameters<NonNullable<NodeRuntimeDefinition["stream"]>>[0], Exclude<NodeStreamResult, void>>;
    "node.tool": RpcMethod<NodeToolRequest, NodeToolResult>;
    "node.read": RpcMethod<NodeReadRequest, NodeReadResult>;
    "node.check": RpcMethod<NodeCheckRequest, NodeCheckResult>;
    "node.poll": RpcMethod<NodePollRequest, NodePollResult>;
    "node.webhook": RpcMethod<NodeWebhookRequest, NodeWebhookResult>;
    "node.manual": RpcMethod<NodeManualRequest, NodeTriggerEvent | null>;
    "node.sample": RpcMethod<NodeSampleRequest, NodeTriggerEvent | null>;
    "node.options": RpcMethod<NodeOptionsRequest, NodeOption[]>;
    "node.action": RpcMethod<NodeActionRequest, NodeActionResult>;
    "node.message": RpcMethod<NodeMessageRequest, NodeMessageResult>;
    "message.open": RpcMethod<MessageSessionRequest, {
        ok: true;
    }>;
    "message.close": RpcMethod<MessageSessionRequest, {
        ok: true;
    }>;
    "node.migrate": RpcMethod<NodeMigrateRequest, NodeMigrateResult>;
    "handle.dispose": RpcMethod<{
        handleId: string;
    }, {
        ok: true;
    }>;
    "call.cancel": RpcMethod<{
        callId?: string;
    }, {
        ok: true;
    }>;
    "pack.shutdown": RpcMethod<{
        callId?: string;
    }, {
        ok: true;
    }>;
}
export type MessageCaller = {
    callId: string;
    sessionToken?: never;
} | {
    sessionToken: string;
    callId?: never;
};
export interface RunnerToHostMethods {
    "ctx.yield": RpcMethod<{
        callId: string;
        result: NodeRunResult;
    }, null>;
    "ctx.log": RpcMethod<{
        callId: string;
        level?: LogLevel;
        message?: string;
    }, null>;
    "ctx.progress": RpcMethod<{
        callId: string;
        ratio?: number;
        detail?: string;
    }, null>;
    "ctx.state.get": RpcMethod<{
        callId: string;
        scope: StateScope;
        key: string;
    }, JsonValue | null>;
    "ctx.state.put": RpcMethod<{
        callId: string;
        scope: StateScope;
        key: string;
        value: JsonValue;
    }, null>;
    "ctx.state.delete": RpcMethod<{
        callId: string;
        scope: StateScope;
        key: string;
    }, null>;
    "ctx.vars.get": RpcMethod<{
        callId: string;
        name: string;
    }, JsonValue>;
    "ctx.vars.set": RpcMethod<{
        callId: string;
        name: string;
        operation?: VariableOperation;
        value: JsonValue;
    }, JsonValue>;
    "ctx.http.fetch": RpcMethod<{
        callId: string;
        url: string;
    } & HttpRequestOptions, HttpResponse>;
    "ctx.connection.fetch": RpcMethod<{
        callId: string;
        connectionKey: string;
        accountId?: string;
        pathOrUrl: string;
    } & HttpRequestOptions, HttpResponse>;
    "ctx.llm.complete": RpcMethod<{
        callId: string;
    } & LlmCompleteRequest, LlmCompleteResult>;
    "ctx.messages.peers": RpcMethod<MessageCaller, MessagePeer[]>;
    "ctx.messages.send": RpcMethod<MessageCaller & MessageSendRequest, MessageSendResult>;
    "ctx.messages.setAvailability": RpcMethod<{
        sessionToken: string;
        availability: MessageAvailability;
    }, null>;
    "ctx.files.read": RpcMethod<{
        callId: string;
        locatorOrPath: string;
    } & FileReadOptions, string>;
    "ctx.files.write": RpcMethod<{
        callId: string;
        locatorOrPath: string;
        content: string;
    } & FileWriteOptions, FileWriteResult>;
    "ctx.files.openReadPath": RpcMethod<{
        callId: string;
        locatorOrPath: string;
    }, string>;
    "ctx.handles.register": RpcMethod<{
        callId: string;
        runId: string;
        customType: CustomTypeId;
        summary?: string;
    }, {
        handleId: string;
    }>;
}
export type HostToRunnerRequest = {
    [Method in keyof HostToRunnerMethods]: RpcRequest<Method, HostToRunnerMethods[Method]["params"]>;
}[keyof HostToRunnerMethods];
export type RunnerToHostRequest = {
    [Method in keyof RunnerToHostMethods]: RpcRequest<Method, RunnerToHostMethods[Method]["params"]>;
}[keyof RunnerToHostMethods];
