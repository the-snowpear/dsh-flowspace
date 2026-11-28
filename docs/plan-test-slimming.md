# FlowSpace 测试与验证体系大幅裁剪与提速执行计划（方案 A）

> **面向执行 Agent（Antigravity / Codex / Claude Code 等）的独立可执行规格书**
> 请严格按 **Step 1 → Step 2 → Step 3 → Step 4 → Step 5 → Step 6** 顺序执行，每个 Step 完成后跑完本阶段门禁再进入下一步。
> 本计划已获用户批准按**方案 A（全量裁剪 + 提速 + 规范瘦身）**落地。

---

## 零、任务目标与红线约束

### 0.1 目标量化指标

当前项目一次完整验证（`pnpm check` + `pnpm test:integration`）耗时约 **12.5 分钟（~750s）**，包含 126 个 `.test.ts` 文件（992 用例 / 20,088 行）、14 次串行冷启动 DSH Host、7,918 行静态 JSON 兼容快照及 17 个 SSR UI 脆弱测试。本计划执行完毕后必须达成：

| 指标 | 执行前（实测） | 执行后硬目标 |
| --- | --- | --- |
| 日常快检 `pnpm check:fast`（增量 build + 并行 typecheck + 快速单测） | ~210s | **≤ 20s**（目标 10–15s） |
| 常规 `pnpm build`（`@Remote` 契约未改动时） | 14.35s | **≤ 1.5s** |
| 并行增量 `pnpm typecheck` | 7.05s | **≤ 5s** |
| 快速单测 `pnpm test` | 189.09s（126 文件） | **≤ 10s**（24 个领域文件，0 fail / 0 skip） |
| 重型子进程单测 `pnpm test:heavy` | 混在 `pnpm test` 中（97s） | **≤ 50s**（4 个独立 heavy 文件，0 fail / 0 skip） |
| 精简集成冒烟 `pnpm test:smoke` | ~540s（14 次 Host 冷启动） | **≤ 120s**（2 次 Host 启动，0 fail / 0 skip） |
| 连续稳定性 | — | `pnpm test` 连续执行 **3 次** 均 `exit 0`、0 flaky |

### 0.2 执行红线（严禁违背）

1. **严禁破坏业务生产代码**：原则上**不改动** `packages/flowspace/src/**` 的任何运行时行为。唯一允许的极小例外是：为消除单测里的硬编码长等待（如 `AgentSlotService` 的 2000ms 超时或文件监听去抖），允许把硬编码常量改为构造函数可选参数并**保持原默认值 100% 不变**。
2. **严禁修改 DSH 依赖与环境安全策略**：锁定 `@deepseek-ai/dsh@0.2.2-rc.3`，不得修改 `node_modules/@deepseek-ai/*`、ACL、沙箱策略或 `pnpm-lock.yaml`。
3. **禁止“删断言换绿灯”**：本计划中明确要求“吸收/合并”的高价值业务与安全回归（调度、污点传递、单次审批、错误出口、Loadout 只读降权、草稿 CAS、增量持久化、Director 精准撤回、冷重启不重放）必须完整保留并真实通过。
4. **开工前先检查工作区**：先运行 `git status --short`，严禁覆盖或删除用户已有未提交工作。本计划所有操作均在 Git 版本控制下可追溯，**执行本计划期间无需对要删除/合并的测试文件运行 `scripts/backup.mjs`**（Step 5 将正式取消该日常强制规范）。
5. **换行符**：所有新建与修改的文本文件（`.ts` / `.mjs` / `.json` / `.md`）统一使用 **LF（`\n`）**，`git diff --check` 必须通过。
6. **不要擅自 `git commit` 或 `git push`**，除非用户额外明确要求。

---

## Step 1：构建、类型检查与单测执行引擎提速（先不删测试逻辑）

> **目标**：先改造构建、类型检查和测试运行基础设施，验证所有提速机制在现有仓库上稳定生效。

### 1.1 按需跳过 Typert 与 SDK `.d.ts` 生成

- **涉及文件**：`scripts/compiler.mjs`、`scripts/build.mjs`、`package.json`
- **具体要求**：
  1. 在 `scripts/compiler.mjs` 中新增契约哈希缓存（存储于 `.local/build-tools/build-cache.json`）：
     - **Typert 契约输入集**（经核查全仓仅 `src/index.ts` 含 `@Remote`，其生成类型仅引用以下文件）：
       - `packages/flowspace/src/index.ts`
       - `packages/flowspace/src/types.ts`
       - `packages/flowspace/src/sdk/index.ts`
       - `packages/flowspace/src/sdk.ts`
       - `packages/flowspace/package.json`
       - `packages/flowspace/tsconfig.host.json`
       - `tsconfig.base.json`
       - `scripts/typert-compat.mjs`
     - **Typert 输出检查**：`packages/flowspace/lib/typert.host.js`、`typert.host.d.ts`、`typert.remote-client.js`、`typert.remote-client.d.ts` 全部存在且内容哈希与缓存一致时，跳过 `generateTypert()`。
     - **SDK 声明输入集**：`packages/flowspace/src/sdk/index.ts`（及 `src/sdk/**` 下全部 `.ts` 文件）；若哈希未变且 `packages/flowspace/lib/sdk.d.ts` 存在，跳过 `emitSdkDeclarations()`。
  2. 修改 `buildAll({ forceTypert = false, withLicenses = false } = {})` 默认值：
     - `scripts/build.mjs` 默认调用 `buildAll({ forceTypert: process.argv.includes("--force"), withLicenses: process.argv.includes("--licenses") })`。
     - `package.json` 中新增 `"build:full": "node scripts/build.mjs --force --licenses"`，并将 `"pack:plugin"` 改为先运行 `pnpm build:full` 再 `pnpm --dir packages/flowspace pack --pack-destination ../../artifacts`。
  3. 当 `generateTypert` 被跳过时，日志应明确打印 `Skipped Typert (contracts unchanged)`，便于排障。

### 1.2 并行 + 增量 Typecheck

- **涉及文件**：新增 `scripts/typecheck.mjs`，修改 `package.json`
- **具体要求**：
  1. 新建 `scripts/typecheck.mjs`：
     - 支持 `--host`、`--client` 参数（默认双端并行执行）。
     - 使用 `child_process.spawn`（`windowsHide: true`，直接解析本地 `typescript/bin/tsc`，避免 PowerShell/shell 包装开销与 `DEP0190` 警告）并发运行：
       - `tsc -p packages/flowspace/tsconfig.host.json --noEmit --incremental --tsBuildInfoFile .local/tsc-host.tsbuildinfo`
       - `tsc -p packages/flowspace/tsconfig.client.json --noEmit --incremental --tsBuildInfoFile .local/tsc-client.tsbuildinfo`
     - 确保 `.local/` 目录预先 `mkdir(..., { recursive: true })`；任一子进程非 0 退出时透传完整错误输出并以非 0 退出。
  2. 在 `package.json` 配置：
     - `"typecheck": "node scripts/typecheck.mjs"`
     - `"typecheck:host": "node scripts/typecheck.mjs --host"`
     - `"typecheck:client": "node scripts/typecheck.mjs --client"`

### 1.3 分片快速单测运行器（`scripts/test-runner.mjs`）

- **涉及文件**：新增 `scripts/test-runner.mjs`，修改 `package.json`
- **具体要求**：
  1. 新建 `scripts/test-runner.mjs`，支持模式：
     - 默认 / `--fast`：扫描 `packages/flowspace/test/*.test.ts`（不递归 `heavy/`）。
     - `--heavy`：扫描 `packages/flowspace/test/heavy/*.heavy.test.ts`。
     - `--all`：依次跑 `--fast` 和 `--heavy`。
     - 允许传具体文件路径或 `--shards=N` 覆盖分片数（fast 默认 `Math.min(4, Math.max(1, os.availableParallelism() - 1))`，若文件数 ≤ 6 则直接 1 路）。
  2. **执行方式**：
     - fast 层每个分片启动一个子进程：`process.execPath` + `["--import", "tsx", "--test", "--test-isolation=none", ...shardFiles]`。
     - heavy 层每个文件独立进程或低并发（2 路）执行，避免真实 Python/Node/Git 子进程互相抢占 IO 与超时。
     - **重要避坑**：在 `--test-isolation=none` 下，多个测试文件共享同一个 Node 进程，因此要求：
       - 任何涉及 `setLanguage`、`registerPackManifest`、`process.env.DSH_HOME`、`globalThis.React`、`globalThis.OffscreenCanvas` 的测试必须通过 `t.after(...)` 严格恢复现场；
       - 任何含 CPU 密集型沙箱超时测试（如 `sandbox-runner.test.ts`）与高并行分片同跑时若发生墙钟抖动，需合理分配至单独分片或放宽测试端等待断言（不得放宽业务安全限制）。
     - 输出清晰的汇总行（总文件数、总耗时、各分片状态）；任一分片失败时完整打印其 stdout/stderr 并以非 0 退出。
  3. 在 `package.json` 中设置：
     - `"test": "node scripts/test-runner.mjs --fast"`
     - `"test:heavy": "node scripts/test-runner.mjs --heavy"`
     - `"test:all": "node scripts/test-runner.mjs --all"`
     - `"check:fast": "pnpm build && pnpm typecheck && pnpm test"`
     - `"check": "pnpm check:fast"`
     - `"check:full": "pnpm build:full && pnpm typecheck && pnpm test:all"`

### Step 1 阶段门禁

- 连续跑两次 `pnpm build`：第二次耗时 ≤ 1.5s，且改动 `src/index.ts` 一个注释后 `pnpm build` 自动触发 Typert 重新生成（验完恢复该注释）。
- `pnpm typecheck` 退出 0 且耗时 ≤ 5s。

---

## Step 2：大幅裁剪脆性测试与合并 129 个单测文件 → 28 个领域文件

> **目标**：把 `packages/flowspace/test/` 从 **126 个 `.test.ts` + 3 个 `.cases.ts`（129 文件 / 992 用例）** 精准裁剪并重组为 **24 个快速领域文件 + 4 个重型子进程文件 = 28 个文件（约 300–380 个高价值用例）**。
> **原则**：删除所有脆性 UI SSR / CSS / 源码正则测试和 7,918 行静态 JSON 快照基线；彻底消除 28 个 `wire-refactor-*` 与阶段命名测试文件，只吸收其中保护核心运行期、安全与数据完整性的行为回归。

### 2.1 删除巨型静态快照夹具（2 个文件）

直接删除：
- `packages/flowspace/test/fixtures/builtin-connections-baseline.json`（6,135 行）
- `packages/flowspace/test/fixtures/builtin-ports-baseline.json`（1,783 行）

**必须保留的夹具（切勿误删）**：
- `packages/flowspace/test/fixtures/packs/**`（供 pack 单测与集成冒烟使用）
- `packages/flowspace/test/fixtures/widgets/security-attacks.mjs`（供 `scripts/widget-security.mjs` 使用）
- `packages/flowspace/test/trigger-fixture.ts`（供 `trigger-runtime.test.ts` 使用，或内联后删除）

### 2.2 直接删除的脆性 UI SSR / 样式 / 源码正则 / 冗余测试（23 个文件）

以下文件直接删除（**仅对标注的 2 个文件在删除前提取指定纯逻辑断言**）：

| 类别 | 直接删除的文件（路径均在 `packages/flowspace/test/` 下） | 删除前需提取的极少量纯逻辑 |
| --- | --- | --- |
| CSS / 源码正则锁死 | `style-contract.test.ts`、`wire-refactor-step0-ui.test.ts` | 无（彻底废除 CSS 像素/色值锁死与 `readFile("CanvasApp.tsx")` 源码正则断言） |
| 浅层 React SSR 文案/HTML 断言 | `agent-slot-ui.test.ts`、`canvas-polish.test.ts`、`connected-fields-ui.test.ts`、`content-view.test.ts`、`emission-view.test.ts`、`lane-view.test.ts`、`loadout-ui.test.ts`、`message-ui.test.ts`、`outlet-layout.test.ts`、`packs-ui.test.ts`、`taint-ui.test.ts`、`tool-permission-ui.test.ts`、`trigger-ui.test.ts`、`widget-ui.test.ts` | 无 |
| 重构步骤 UI / 视觉快照 | `wire-refactor-step1-ui.test.ts`、`wire-refactor-step2-ui.test.ts`、`wire-refactor-step3-visual.test.ts`、`wire-refactor-step4-ui.test.ts`、`wire-refactor-step5-ui.test.ts` | 仅从 `wire-refactor-step5-ui.test.ts` 提取 `pendingActions(...)` 纯函数路由断言（第 92–117 行，不含 React SSR）并入 `pending-persistence.test.ts` |
| 历史基线壳 / 预设内容 | `baseline-defects.test.ts`、`baseline-ui-reference.cases.ts`、`museum-content.test.ts` | 仅从 `baseline-ui-reference.cases.ts` 提取纯 `canConnect` 工具仅连 Agent 断言并入 `connect-protocol.test.ts`，以及 `ReferenceService.prepareReferences` 断言并入 `agent-slots.test.ts` |

### 2.3 目标 24 个快速领域测试文件完整映射表（覆盖剩余全部 106 个原文件）

按以下映射完成合并、去重并删除已合并的源文件。合并时**主动去除重复场景与过度细碎的边界排列**，保持每个目标文件精炼、语义清晰、总计约 300–380 个高质量用例：

| # | 目标文件名（`packages/flowspace/test/`） | 合并来源（合并后删除旧文件） | 合并与裁剪要点 |
| --- | --- | --- | --- |
| 1 | `scheduler.test.ts` | `scheduler.test.ts`、`flow-recovery.test.ts`、`baseline-scheduler.cases.ts`、`p1-foundations.test.ts`、`wire-refactor-step1.test.ts`、`wire-refactor-step4.test.ts`（事件调度部分）、`wire-refactor-step4-assign.test.ts`、`features.test.ts`（仅 M02/R5 调度测试，第 92–200 行） | 保留串行/并行汇合、循环上限、确认释放、重启恢复不重放、`rerunFailed`、`continuationPrompt` 隔离、Agent `error` 出口路由与防死锁、同 Run 状态线与赋值隔离；去掉重复基础链测试。 |
| 2 | `connect-protocol.test.ts` | 重写 `builtin-protocol-compatibility.test.ts` + 合并 `connect.test.ts`、`builtin-port-migration.test.ts`、`node-fields-p0.test.ts`、`multi-output.test.ts`、`baseline-ui-reference.cases.ts`（纯 `canConnect`） | 用 **~15–20 条语义不变量** 替代 5,417 对 JSON 基线：所有 28 个内置描述符 `portsOf` 与 `evalPortTemplates` 一致、`ref`/`in`/`out`/`error` 角色约束、工具类节点仅可连 Agent、禁止自环与非法端口、动态/缺失包端口容错。 |
| 3 | `migrate.test.ts` | `wire-refactor-step1-migration.test.ts`、`wire-refactor-step2-display.test.ts`（迁移部分）、`wire-refactor-step4.test.ts`（`EventPolicy.mode` 迁移）、`pack-migration.test.ts` | 只保留每类旧格式 1–2 条代表性幂等迁移用例（旧 `off` 接续转引用、固定参考口 `in→ref`、`display.sourceNodeId` 转边、旧 `EventPolicy.mode` 清洗、pack 迁移），删掉重复排列组合。 |
| 4 | `flow-nodes.test.ts` | `flow-nodes.test.ts`、`code-judge.test.ts`、`tdd-template.test.ts`、`wire-refactor-step1-payload.test.ts`、`wire-refactor-step3-payload.test.ts` | 保留条件/代码/AI/人工判断节点、多路接续合流与列表键消歧、X-Ray 载荷透视核心行为、TDD 模板同步核心断言。 |
| 5 | `fanout.test.ts` | `fanout.test.ts`、`fanout-editing.test.ts`、`fanout-runtime.test.ts`、`fanout-sessions.test.ts`、`merge-sort.test.ts` | 合并并去重：保留母版/泳道编排、并发限制、`all/any/quorum/cancelRest` 汇合策略、失败与恢复不重放、session 保留。 |
| 6 | `data-transforms.test.ts` | `data-transforms.test.ts`、`data-executor.test.ts`、`data-text.test.ts`、`data-form.test.ts`、`baseline-data.cases.ts` | 保留 split/join/map/filter/sort/dedupe/extract/parse/accumulate、QuickJS 无损 JSON、命名模板输入、列表截断与原长度保留。 |
| 7 | `data-preview.test.ts` | `data-preview.test.ts`、`data-preview-host.test.ts`、`data-file-watch.test.ts` | 保留预览计算、候选预览与文件监听刷新；检查 `data-file-watch.test.ts` 避免不必要长 sleep。 |
| 8 | `content-emission.test.ts` | `content.test.ts`、`content-spill.test.ts`、`content-template.test.ts`、`emission.test.ts`、`generation.test.ts` | 保留类型化内容、64KB spill、`flow_emit` 流式/turn 结束投递、模板捕获与实例化。 |
| 9 | `board.test.ts` | `board.test.ts` | 保持精简，涵盖看板列/卡片移动、引用与删除清理。 |
| 10 | `team.test.ts` | `team.test.ts` | 保持精简，涵盖角色/团队资产、版本冲突与派活编排。 |
| 11 | `trigger-runtime.test.ts` | `trigger-runtime.test.ts` + `wire-refactor-step4.test.ts`（统一触发器部分）+ `wire-refactor-review-fixes.test.ts`（无效时区/异常隔离） | 保留统一 `TriggerRuntime` 收件箱、去重、背压、`busy:skip`、`dailyLimit` 时区、异常隔离与 `cron/rrule` 计算。 |
| 12 | `agent-slots.test.ts` | `agent-slots-protocol.test.ts`、`agent-slots-host.test.ts`、`agent-slots-integration.test.ts`、`loadout.test.ts`、`prompt-preview.test.ts`、`wire-refactor-step0.test.ts`、`wire-refactor-step2.test.ts`、`wire-refactor-step2-slots.test.ts`、`wire-refactor-step2-checks.test.ts`、`wire-refactor-step2-runtime.test.ts`、`wire-refactor-step2-display.test.ts`（非迁移读取）、`baseline-ui-reference.cases.ts`（`ReferenceService`） | **重点提速与去重**：① 将 `agent-slots-host.test.ts:160` 的 2s 异步等待改为向 `AgentSlotService` 注入短超时（如 `attachTimeoutMs: 50`，源码默认仍为原值）；② 保留 6 槽装配、Loadout 递归展开与只读降权、实时引用与冻结运行图分离、检查轮次上限与异常 steer、预览零副作用。 |
| 13 | `taint-security.test.ts` | `taint-guard.test.ts`、`taint-propagation.test.ts`、`execution-gate.test.ts`、`http-policy.test.ts`、`wire-refactor-step0-security.test.ts`、`wire-refactor-step0-approval.test.ts`、`wire-refactor-review-fixes.test.ts`（污点与看板只读修复） | **核心安全防线（高优先级保留）**：不可信内容包装与会话标记、受控分叉拒绝、单次审批责任边界（`tainted \|\| edge.ask` 不重复弹窗）、`canvas_answer` agent 调用不洗白污点、看板无引用默认只读、执行审批门禁、HTTP 域名边界策略。 |
| 14 | `messages.test.ts` | `message-protocol.test.ts`、`message-document.test.ts`、`message-adapter.test.ts`、`message-service.test.ts` | 保留独立 `messageLinks` 协议、投递幂等、放行唤醒授权、撤回、背压上限与 7 天 TTL 清理（确保纯内存/极速执行）。 |
| 15 | `director.test.ts` | `director-patch.test.ts`、`director-edit-full.test.ts`、`director-hardening.test.ts`、`director-merge-undo.test.ts`、`director-focus.test.ts`、`director-validate.test.ts`、`wire-refactor-step5-director.test.ts` | 保留增量 patch 应用、校验、撤销合并边界与 Step 5 精准元素级撤回（复用节点/消息线保留）。 |
| 16 | `operator-watch.test.ts` | `operator-control.test.ts`、`watch-wakeup.test.ts`、`control-policy.test.ts`、`agent-control-review.test.ts`、`agent-delegation-board.test.ts`、`wire-refactor-review-fixes.test.ts`（`inspect` 与 `WatchService` 污点包裹） | 保留权限策略、代答提案/延迟/拦截、Watch 唤醒（含已匹配快照与污点传播）、`inspect` 视图隔离与不可信包装。 |
| 17 | `pending-persistence.test.ts` | `p3a-persistence-perf.test.ts`、`snapshot-feed.test.ts`、`wire-refactor-step5-host.test.ts`、`wire-refactor-step5-persistence.test.ts`、`wire-refactor-step5-ui.test.ts`（仅纯 `pendingActions`） | 保留 Host 单一派生 `pendingItems`、增量持久化（跳过未改表项与失败重试）、`draft()` 节点级 CAS 与三方合并、`pruneHostState`、`snapshotFeed`。 |
| 18 | `packs-catalog.test.ts` | `catalog.test.ts`、`host-catalog.test.ts`、`client-catalog.test.ts`（去掉 React SSR，仅留同步逻辑）、`pack-protocol-spec.test.ts`、`pack-capabilities.test.ts`、`pack-trust.test.ts`、`pack-values.test.ts`、`pack-storage.test.ts`、`pack-service.test.ts`、`sdk-codec.test.ts`、`pack-scanner.test.ts` | 保留清单元数据解析、权限哈希、信任撤销、目录扫描与值编解码；**缩短 `pack-scanner` 文件监听防抖等待**（把 733ms 压到 <150ms 或注入短 debounce）。 |
| 19 | `pack-tools-policy.test.ts` | `pack-tools.test.ts`、`pack-policy.test.ts`、`connections.test.ts`、`wire-refactor-step3.test.ts` | 保留作用域化工具注册、内置 Terminal/Git 具名工具 schema 与参数冻结、解绑/只读撤销、外部连接 OAuth/凭据策略。 |
| 20 | `sandbox-runner.test.ts` | `sandbox-runner.test.ts` | 保留 QuickJS 沙箱隔离、模块越界拒绝与取消处理；若 CPU 死循环超时用例在 4 路分片并发下有抖动，可把该单条压力用例移入 `test/heavy/pack-process.heavy.test.ts`。 |
| 21 | `canvas-layout-ops.test.ts` | `canvas-layout.test.ts`、`canvas-graph-ops.test.ts`、`canvas-integration.test.ts`、`features.test.ts`（非 Git/非调度部分：D38/M05/M06 结构归属、输入 Hub 布局、默认状态、`sanitizeDocumentForWire`、文件指纹） | 保留全部纯几何/布局/图操作/结构归属测试；**不保留 React 渲染**。 |
| 22 | `wire-routing.test.ts` | `wire-routing.test.ts` | 原样保留（纯算法，<5ms）。 |
| 23 | `canvas-performance.test.ts` | `canvas-performance.test.ts` | 原样保留（纯内存索引/Atlas/LRU/命中分发，<20ms）。 |
| 24 | `canvas-gestures-catalog.test.ts` | `wire-refactor-step5-gestures.test.ts`、`wire-refactor-step5-catalog.test.ts` | **仅保留纯逻辑状态机**：`pointerTracker` 互斥/取消/末帧提交/原生 `rAF` 绑定测试，以及 `nodeCreateCatalog` 纯数据目录一致性与执行器测试；删除其中 `renderToStaticMarkup` 断言。 |

### 2.4 目标 4 个重型子进程测试文件（`packages/flowspace/test/heavy/`）

新建目录 `packages/flowspace/test/heavy/`，放入以下 4 个文件并做进程/环境复用优化：

| # | 目标文件名 | 来源 | 提速优化要求 |
| --- | --- | --- | --- |
| 1 | `test/heavy/git-service.heavy.test.ts` | `features.test.ts` 第 335–430 行（`M08: HostGitService`） | 独立迁出，不阻塞日常快速单测。 |
| 2 | `test/heavy/node-runner.heavy.test.ts` | `node-runner.test.ts` | 合并同类管道/句柄/取消场景以减少重复冷启动子进程数量，并确保每个 `t.after` 彻底回收进程与临时目录。 |
| 3 | `test/heavy/python-runner.heavy.test.ts` | `python-runner.test.ts` | 无 Python 3.10+ 时优雅跳过；在文件级复用已创建的 isolated Python 环境或精简重复冷启，降低 21.8s 耗时。 |
| 4 | `test/heavy/pack-process.heavy.test.ts` | `wire-refactor-step5-packs.test.ts` | 与 `node-runner.heavy.test.ts` 去重，保留 PackService 单次校验不重扫、熔断不重扫、污点调用清理、并发关闭无 EPIPE 等核心回归。 |

### Step 2 阶段门禁

1. 核对文件数：`packages/flowspace/test/*.test.ts` 精确为 **24 个**，`packages/flowspace/test/heavy/*.heavy.test.ts` 精确为 **4 个**，且不存在任何残留 `wire-refactor-*`、`baseline-*`、`p1-*`、`p3a-*`、`*-ui.test.ts` 文件。
2. 连续运行 `pnpm test` **3 次**：每次均 `exit 0`、0 fail / 0 skip、耗时 **≤ 10s**。
3. 运行 `pnpm test:heavy`：`exit 0`、0 fail / 0 skip、耗时 **≤ 50s**。
4. 运行 `pnpm typecheck`：`exit 0`。

---

## Step 3：重塑集成冒烟测试（9 分钟 / 14 次启动 → ≤ 90 秒 / 2 次启动）

> **目标**：集成测试只守住 **FlowSpace ↔ 真实 DSH `0.2.2-rc.3` 原生运行时** 之间的胶水边界，删除与单测重复的纯业务逻辑排列组合，消除 `native-smoke.ts` 的 11 次串行冷启动浪费。

### 3.1 重写统一冒烟脚本 `scripts/smoke.ts`（取代旧 `integration.ts` + `native-smoke.ts` 串行链）

- **涉及文件**：新建 `scripts/smoke.ts`（或直接精简重写 `scripts/integration.ts`），精简 `scripts/native-smoke.ts` 为进程专项 `scripts/smoke-process.ts`，更新 `package.json`。
- **架构设计（严格 2 次 Host 启动：`initial` + `restored`）**：
  - 沿用 rc.3 profile disposal 进程退出约束：主入口只依次 spawn **2 个**子进程（`initial` 与 `restored`，共享同一个临时 sandbox 名称与目录）。
  - **自动清理沙盒**：当 `initial` 与 `restored` 全部通过（exit 0）时，主入口自动 `rm(home, { recursive: true, force: true })` 清理 `.local/smoke-*`；失败时保留目录并打印路径便于排障。
  - **Phase 1（`initial`，1 次 Host 启动，覆盖 ~9 个不可单测替代的原生 DSH 边界）**：
    1. **原生 Session + 串行接续 + 确认释放 + 原生聊天触发/禁用覆盖**：3 节点串行（含 1 个 `confirm` 边）、验证原生 session 创建/流式完成/确认放行、原生 `sessionController.prompt` 触发且仅触发 1 次 Run、`nativeTrigger: "disabled"` 不触发。
    2. **原生 Fork + 引用胶囊 + 原生 64KB Spill**：验证 `mode: "fork"` 产生继承历史的新 session，验证原生 embedded composer 注入 `canvas-reference`，验证 >64KB 引用走 DSH 原生 `ctx.spill` 落盘且可读回。
    3. **Agent 插槽（identity/context/skill/loadout）+ 污点与审批拦截**：验证 `agentPromptPreview` 不写 session 事件、首轮系统/用户消息含对应槽位、Loadout 挂载技能且失败检查达到上限进入 `human-only awaiting`（含 `retry-check` 一次 `Agent.steer`）、不可信源标记会话污点并拒绝受控 fork、直连终端进入执行审批等待。
    4. **原生工具注册、参数冻结与单次审批**：合并验证 `flow_emit` 结构化产出、容器 `board_write` 单卡范围+审批+回滚、变量版本冻结、以及内置具名 Terminal/Git 工具经 Loadout 注册并在真实原生 turn 中各触发一次审批、只读降权后撤销。
    5. **独立消息线原生适配器**：验证 `message_send` 工具幂等投递、不创建 Run、写入自定义 `flowspace-message` source、`withdraw` 丢弃暂扣消息；同时持久化一条待冷重启复查的消息记录。
    6. **沙箱节点包与私有 Webhook 触发器**：在同一次 Host 环境的 `flowspace/packs/` 中预置 `demo.keyword-router` 与最小 `event-spec`（在 `boot` 前由 `prepare` 写入），验证未信任时不暴露节点、信任后 QuickJS 沙箱执行成功、代码改动吊销信任、Webhook 幂等入队并在开启 `automaticTriggers` 后消费一次且传递污点。
    7. **团队派活 + 最小化扇出与人工选择/Operator 提案**：验证最小化原生团队 `team_delegate` + `send_message` 结论续接下游、最小化 2 项扇出真实执行、人工选择拒错并路由正确、Operator `canvas_answer` 提案/hold/intercept 生效。
    8. **准备冷重启恢复夹具**：保留草稿/布局/运行态、暂停一条未完成 Run、写入重启校验 JSON。
  - **Phase 2（`restored`，第 2 次 Host 启动，复用 Phase 1 沙盒）**：
    1. 验证冷重启后文档、草稿、布局与历史 Run ID 保留，且**不自动重放**已完成工作。
    2. 验证暂停态 Run 恢复后仅执行剩余未完成步骤，不重复派发已完成原生请求。
    3. 验证 `DshAgentAdapter.confirm(...)` 冷重启后仍可识别自定义 `flowspace-message` 事件源。

### 3.2 抽离重型外部进程冒烟（按需手动运行，不进默认门禁）

- 新建精简的 `scripts/smoke-process.ts`（仅保留原 `native-smoke-cases.ts` 中的 `python-pack` 和 `process-messages` 这 2 个强依赖本机 Python/常驻 Node 进程的用例，通过后自动清理 `.local/` 临时目录）。
- 在 `package.json` 中更新脚本：
  - `"test:smoke": "tsx scripts/smoke.ts"`
  - `"test:integration": "pnpm test:smoke"`（保持旧命令名兼容，指向精简版！）
  - `"test:smoke:process": "tsx scripts/smoke-process.ts"`（替代原 `test:native` 全家桶，可选保留 `"test:native": "tsx scripts/smoke-process.ts"`）

### 3.3 删除已合并/废弃的集成碎片脚本（10 个文件）

经核查以下脚本仅被旧 `integration.ts` 或 `native-smoke.ts` 引用，无其他脚本依赖，完成 3.1/3.2 后直接删除：
- `scripts/integration.ts`（若新脚本直接复用 `scripts/integration.ts` 文件名，则改为 `test:smoke` 指向 `integration.ts`，省去重命名成本——推荐直接就地重写 `scripts/integration.ts`！）
- `scripts/native-smoke.ts`、`scripts/native-smoke-cases.ts`
- `scripts/flow-emit-spike.mjs`
- `scripts/container-checks.ts`
- `scripts/extension-checks.ts`
- `scripts/fanout-checks.ts`
- `scripts/fanout-policy-checks.ts`
- `scripts/data-checks.ts`
- `scripts/content-template-checks.ts`

### Step 3 阶段门禁

- 运行 `pnpm test:smoke`（即 `pnpm test:integration`）：**退出码 0、0 fail / 0 skip、耗时 ≤ 120s**（目标 60–90s），且 `.local/` 中不残留本次新建的 `smoke-*` / `integration-*` 目录。
- 运行 `pnpm test:smoke:process`：退出码 0（无 Python 时 `python-pack` 允许 skip，`process-messages` 必须 pass），且 `.local/` 不残留临时目录。

---

## Step 4：清理外围一次性脚本与优化 `package-smoke.mjs`

- **涉及文件**：`scripts/team-spike.mjs`、`scripts/package-smoke.mjs`、`package.json`
- **具体要求**：
  1. 删除历史开发期一次性探针脚本 `scripts/team-spike.mjs`，并从 `package.json` 移除 `"test:team:spike"`。
  2. 给 `scripts/package-smoke.mjs` 增加通过后自动清理 `.local/package-smoke-*` 临时目录的逻辑（失败时保留）。
  3. 保留以下按需/发版脚本不动（不纳入日常门禁）：`package-smoke.mjs`、`real-smoke.ts`、`team-real-smoke.ts`、`canvas-perf.mjs`、`canvas-interactions.mjs`、`widget-security.mjs`、`director-eval.ts`、`director-eval-cases.json`。

---

## Step 5：瘦身工程规范与项目索引（固化轻快开发流）

> **目的**：消除导致仓库再次膨胀的制度根源，让后续所有人与 AI Agent 默认遵循轻快、分级的开发验证流。

### 5.1 更新 `AGENTS.md`

将 `AGENTS.md` 更新为精简、清晰的规则（保留全部既有架构边界，替换旧的重型验证与备份规则）：

- **保留的架构铁律**：
  - Target the published DeepSeek Harness `0.2.2-rc.3` packages, not GitHub master.
  - Preserve other contributors' changes (`git status --short` before editing).
  - Use the native DSH Session, embedded Conversation factory, approvals and storage domain.
  - Keep the workflow scheduler in the Host. Rendering never drives execution.
  - Runtime state and editable canvas documents are separate. Undo must not replay a prompt.
  - Input validation belongs at the executing Host boundary; avoid redundant wrappers.
  - Windows shell: Git Bash at `D:\Program Files\Git\bin\bash.exe`, invoked through PowerShell if the tool's shell selector resolves to WSL.
- **新增/替换的轻量开发与验证规则**：
  - **无需再强制每次编辑前运行 `scripts/backup.mjs`**（仓库由 Git 管理；仅在非 Git 跟踪或高危批处理前按需备份）。
  - **分级验证门禁（Tiered Gates）**：
    - **日常改动（默认）**：运行 `pnpm check`（即 `pnpm check:fast`，增量构建 + 并行类型检查 + 快速单测，~10–15s）。UI/样式改动在 `pnpm dev:mock` 目视确认即可，**不要求补写 SSR HTML 正则测试、Playwright 截图或 SHA-256 验收清单**。
    - **修改 DSH 原生胶水 / 调度核心 / 阶段合入前**：额外运行 `pnpm test:smoke`（~60–90s）；仅修改进程 Runner 或 `HostGitService` 时运行 `pnpm test:heavy`。
    - **发版前（按需）**：`pnpm pack:plugin` + `node scripts/package-smoke.mjs` + `pnpm test:smoke:process`。
  - **测试防膨胀纪律**：
    - 新回归优先追加到对应的领域测试文件，**禁止按 `step*` / `p0~p3` / `review-fixes` 新建碎片测试文件**。
    - 禁止新增源码正则扫描、CSS 像素/色值锁死、纯文案/HTML 标记快照测试。
    - 快速单测不得拉起真实外部进程或使用 >100ms 真实计时器等待（需放进 `test/heavy/` 或注入短超时）。

### 5.2 同步更新 `docs/ai-index.md`

- 将“按任务找源码和测试”表格及“开发与验证”命令表同步更新为重构后的 **24 个快速领域测试 + 4 个 heavy 测试 + 新命令**（`pnpm check` / `pnpm check:full` / `pnpm test` / `pnpm test:heavy` / `pnpm test:smoke` / `pnpm test:smoke:process`）。
- 移除指向已删除文件（如 `wire-refactor-step5-*`、`style-contract.test.ts`、`builtin-protocol-compatibility.test.ts` 旧基线说明、`fanout-policy-checks.ts`、`container-checks.ts`、`extension-checks.ts`、`content-template-checks.ts`、`native-smoke.ts`）的失效链接，改为指向对应新文件，并删除“编辑前运行 `backup.mjs`”的旧指引。

---

## Step 6：最终全量验收与本地垃圾清理

### 6.1 最终必跑验证清单（按顺序执行，全部必须退出码 0）

1. `pnpm build:full` — 验证完整冷构建（含 Typert、SDK `.d.ts`、licenses）正常。
2. 紧接着再跑一次 `pnpm build` — 实测输出包含跳过 Typert 日志且耗时 **≤ 1.5s**。
3. `pnpm check`（即 `pnpm check:fast`）— 验证构建 + 并行类型检查 + 24 个快速单测全部通过，耗时 **≤ 20s**。
4. 连续再跑 2 次 `pnpm test` — 验证 3/3 次稳定通过、0 fail、0 skip、耗时 **≤ 10s**。
5. `pnpm test:heavy` — 验证 4 个重型子进程测试全部通过，耗时 **≤ 50s**。
6. `pnpm test:smoke` — 验证精简版 2 阶段真实 DSH Host 冒烟全部通过，耗时 **≤ 120s**，且 `.local/` 无残留目录。
7. `pnpm test:smoke:process` — 验证进程包/Python 冒烟通过（无 Python 环境时允许 Python 用例 skip）。
8. `git diff --check` — 验证 0 格式错误、新增/改动文件均为 LF。

### 6.2 本地历史垃圾清理（仅清理 gitignored 目录，不触碰任何 Git 跟踪文件）

- **自动清理**（明确安全）：删除 `.local/integration-*`、`.local/smoke-*`、`.local/package-smoke-*` 僵尸目录（切勿删除 `.local/flowspace*` 用户日常开发沙盒与 `.local/build-tools`）。
- **需向用户简要确认后再清理**（或若用户已授权全清则直接执行）：`.backups/`（~453 MB）、`output/playwright/`（~1.92 GB）、`artifacts/wire-refactor/`（历史过程日志）。

### 6.3 交付汇报要求

执行完成后，请向用户简洁汇报：
1. **实测前后对比表**（`pnpm build` 增量、`pnpm typecheck`、`pnpm test`、`pnpm check`、`pnpm test:heavy`、`pnpm test:smoke` 的实测耗时与用例数）。
2. **测试文件变更统计**（删除数量、合并后 24 fast + 4 heavy 清单）。
3. **脚本与规范变更摘要**（`package.json`、`AGENTS.md`、`docs/ai-index.md`）。
4. 若未自动清理 `.backups/` 与 `output/playwright/`，说明可释放的空间大小待确认。
