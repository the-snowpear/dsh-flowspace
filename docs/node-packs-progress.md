# 节点包架构实施记录

执行计划：[可扩展节点包计划](plan-extensible-node-packs.md)。基线提交：`2f67591`。工作分支：`codex/extensible-node-packs`。

## Step 0 — 已验收

修复 A–H、单输入选择、运行外变量事件总闸，并补齐循环放行与扩展并发的配额事务。旧画布连线判定保持兼容。编辑前通过 `scripts/backup.mjs` 保存到 `.backups/`。

- `pnpm check`：345/345 通过（原基线 324/324）。
- `pnpm test:integration`：38 项真实 DSH 运行、冷启动恢复、移植检查通过。
- 原始端口与连线基线：27 节点、41 配置、5,417 条连接判定。
- 日志：`artifacts/step0-verified.log`（本地，未提交）。

## Step 1 — 已验收

新增自包含SDK、静态清单校验、动态端口/泛型/严格匹配、消息/插槽纯函数与五个完整示例。发布版Typert的模板字符串投影限制由本地构建兼容层解决，不修改已安装DSH包。

- `pnpm check`：376/376 通过。
- 27 节点 / 41 配置 / 5,417 连线兼容基线全部相等。
- `pnpm pack:plugin` 与 `node scripts/package-smoke.mjs` 通过，SDK可从发布包导入且类型声明独立。
- 常规与增量构建通过；原生集成回归38项通过。
- 日志：`artifacts/step1-final.log`、`artifacts/step1-integration.log`。

## Step 2a — 已验收

27个内置节点采用声明式端口，Host发布目录RPC，客户端按修订水合端口与几何缓存。存储保留缺包/坏配置/删除端口并下发派生诊断，新增编辑严格，运行前检查参与范围。

- `pnpm check`：400/400 通过。
- 原生集成38项通过；27节点默认配置、41配置与5,417连线基线通过（仅计划允许的exec工具引用限制及purpose新增差异）。
- 浏览器：真实Host展示自定义关键词节点/端口/配置表单，改配置即时更新端口，单次撤销恢复；卸载冷启仍显示原端口、保留线并标需修复/断开。
- 视觉证据：`output/playwright/catalog-node.png`、`catalog-inspector.png`、`catalog-missing.png`。
- 日志：`artifacts/step2a-full.log`。

## Step 2b — 已验收

统一能力/副作用判断、触发策略单真源与四路径默认关闭；多出口执行、输入值适配、首次执行审批已进入真实调度边界。手动面也是受管步骤，先校验/审批再执行，重试保留输入。

- `pnpm check`：434/434 通过；38项原生集成通过。
- 样例1/2真实Scheduler、signal汇合、record单口多份拒绝、按端口历史输入/预览通过。
- 门禁覆盖代码变更重审、拒绝error、缺参校验与写入、取消零执行、manual首批确认及重试。
- 剩余业务节点特判扫描仅计划白名单内的fanout/merge结构。
- 导演启用条款冲突已询问用户，当前保留计划的严格实现：导演编辑触发器关闭；界面真人启用可用。
- 日志：`artifacts/step2b-gates-final.log`；最终manual重试变更已定向测试并重新构建。

## Step 2c — 已验收

Agent身份/背景/对话插槽、会话限定的原生提示词提供方、缓存限流、背景回合固定与只读最终提示词预览已接入。旧引用保持inject；新插槽不再重复进胶囊。

- 全量463/463通过，13项原生插槽服务及原生预览一致性测试通过。
- 真实DSH首请求含身份/背景各一次，inject只有一份source，预览不追加session event；原有38项集成通过。
- 浏览器验证hover浮层→预览、原生段收起/画布段展开、背景改对话立即出现胶囊、单步撤销恢复；未改变节点布局。
- 日志：`artifacts/step2c-check.log`、`step2c-verified.log`；视觉：`output/playwright/agent-slots.png`、`prompt-preview-final.png`。

## Step 3a — 已验收

静态扫描双目录、哈希信任、单包开发模式、QuickJS独立Runtime池与Host能力桥接、Packs管理抽屉已接入。执行使用同次哈希的冻结源码，撤权取消在途/队列，变量写入串行且泳道隔离。网络能力仍按阶段锁定。

- 全量494/494通过；原生pack信任/执行/撤信/dev热更新冒烟、38项integration、发布包smoke通过。
- 12项真实Worker涵盖4+2配额、CPU/OOM、LLM等待、排队取消、模块边界及源码TOCTOU；scanner/trust官方路径对照和扩权挂起通过。
- 浏览器信任启用/提供节点/停用状态通过，证据`output/playwright/packs-enabled.png`。
- 日志：`artifacts/step3a-final.log`。锁文件仅新增官方home-paths direct devDependency。

## Step 3b — 已验收

工具引用按Agent原生作用域注册，稳定名称避免冲突；参数校验、审批前后身份/配置/hash复核、删线/换绑注销和内置执行工具三态询问一致。

- 全量507/507、10项真实Tools服务测试、38项原生integration通过。
- 真实Host工具→可信QuickJS tool面成功，另一Agent不可见，删线后持有旧对象也不可执行。
- 工具引用检查器三态询问与合法连线回归通过。
- 日志：`artifacts/step3b-check.log`、`step3b-native.log`。

## Step 3c — 已验收（原生空历史分叉限制见下）

持久会话家族/消息身份索引与不可逆污点、原生tool pre-execute保护、直接步骤门禁、容器/变量/数据/spill传播、身份禁入与背景边界标签、严格网页开关及固定DNS网络白名单已实现。

- 全量533/533、38项原生integration、native never→APPROVAL_REJECTED零执行、direct terminal await及解绑/分叉smoke通过。
- 外部内容不能决定程序名/Git动作；人工审阅仅净化输出，批准执行不净化；网络调用后的同调用写文件须重新确认。
- 官方rc.3普通fork无来源/owner拦截钩子：FlowSpace拒污染来源fork，原生有继承消息身份的分叉继承污点；**原生空历史或仅system种子没有可靠来源，不能宣称其创建动作被禁止**。用户取舍问题待答复，未包装原生API。
- 日志：`artifacts/step3c-verified.log`；最终DNS callback与容器tool名单已重新构建/定向验证。

## Step 3d — 已验收

独立messageLinks文档/复制/模板/导演/撤销，底边消息口与双向线/远景/分组/检查器，Host独立per-record域、授权/顺序/限流/污点/去重/恢复、DSH与沙箱适配器及原生message工具已接入。物理域名flowspace_messages遵rc.3只允许下划线约束，所有磁盘记录键采用路径安全hash。

- 全量569/569及38项原生integration通过；20项消息存储含真实JSON文件后端；原生自定义来源冷启可读、撤回事件实测通过。
- 真实Agent消息唤醒不创建run，重复ID只投一次；慢pre-step确认窗口/冷机持久inbox保waiting，消息turn遥测/产物不归awaiting工作流。
- 浏览器拖口到卡片、方向修改、Delete/undo保线且run计数不变；证据`output/playwright/message-line.png`。
- 日志：`artifacts/step3d-final.log`、`step3d-discard-spike.log`。

## Step 3e — 已验收

原生会话技能、有限收尾打回、装备包三层展开/去重/换装、规则静态引用及包read/check能力已接入；read缓存≥5秒/2秒超时且禁模型网络写操作，污点不能经变量/装备进入技能身份。

- 全量588/588、38项integration和原生loadout skill/identity+同turn两次check后放行smoke通过。
- 旧41配置/5417连线仅新增loadout/staticref/check，原执行口几何保持。浏览器证据`output/playwright/loadout.png`。
- 多分支检查首分支为通过（已向用户提问确认，当前文案明确此规则）；log `artifacts/step3e-verified.log`。

## Step 4 — 已验收

原生凭据Grant+账号metadata、OAuth PKCE/固定callback/回环回退、严格origin/path/redirect、刷新单飞与退避；独立flowspace_triggers域、4KiB落盘、私有Webhook、200/300背压、预分配runId恢复及管理UI已接入。

- 全量611/611及38项integration通过；最终11连接+12trigger定向真实HTTP/凭据/恢复测试通过。
- 真实Webhook总闸关闭重复事件留箱一次、启用后一次run、污点传播通过；token不进snapshot。
- 浏览器试拉、积压、动态栏目、连接账号表单通过，未连接真实外部账号；证据`output/playwright/external-trigger.png`。
- 日志：`artifacts/step4-check.log`、`step4-native.log`、`step4-final-targeted.log`。

## Step 5 — 已验收

双opaque iframe/CSP壳、来源限定RPC、仅本节点init数据、配置单undo、操作白名单、14活跃LRU/失焦遮罩与HTML哈希冻结已实现。

- 全量620/620、38项integration通过。生产minified壳Chrome158九向量HTTP/导航/弹窗全部零sink请求；死循环时父heartbeat/缩放/移除保持响应。
- 实际页面action阈值0.8→0.5，单次undo恢复0.8；证据`output/playwright/sandbox-widget.png`；安全报告`output/playwright/widget-security-1795645374520/report.json`。
- CSP WebRTC底层通道仍是计划已说明的平台残余限制，不承诺阻断一切协议。
- 日志：`artifacts/step5-check.log`、`step5-integration.log`。

## Step 6 — 已验收

Node24/Python原生stdin/stdout进程包、哈希冻结文件缓存、中文UTF8/日志协议隔离、5分钟idle与3次崩溃熔断、同包同进程句柄、常驻消息会话及codehash绑定产出信任已完成。Node依赖采用原生node+pnpm入口、ignore-scripts/ignore-workspace/hoisted（兼容本机Windows文件重命名约束）；Python仅wheel依赖，Windows JobObject/POSIX资源限制。

- 最终 `pnpm check`：**641/641 通过**；`pnpm test:integration`：**38/38 通过**。
- Node 9项原生子进程测试、Python8项原生测试覆盖中文/并发/日志/依赖/idle/circuit/cancel/LLM等待/内存/句柄/驻留关闭。
- 真实Host样例5用中文CSV+File引用+启动线输出列表/统计/句柄且默认untrusted；真实进程messageOpen主动发中文消息、断线取消和正常关闭通过。
- `pnpm pack:plugin && node scripts/package-smoke.mjs`通过；包含SDK/QuickJS worker/Node runner/Python引导。包位于`artifacts/dsh-flowspace-0.2.0.tgz`。
- 最终日志：`artifacts/final-verification.log`；真实迁移面校验`artifacts/pack-migration-check.ts`通过。

## 交付状态与取舍

实施代码全部在独立工作树分支`codex/extensible-node-packs`，原工作区`D:/Project/dsh-flowspace`及原有未提交改动未修改。已有文件编辑前均备份到`.backups/`；浏览器证据在`output/playwright/`。

计划内的发布版API差异按rc.3落地：存储域名使用下划线，新增SDK入口和本地Typert兼容层，不修改安装的DSH包。WebRTC残余风险仍与计划一致。

## 验收后整理（分支 `claude/node-packs-polish`）

三项待定取舍的结论：

- **导演与触发器：改为"新建关闭，编辑保留"。** 原实现在导演任何改动（改名、移入分组）时都把触发器关掉，用户正在用的定时或 Webhook 会被悄悄停掉；同时计划里"导演启用需审批"的条款永远走不到。现在导演新建或展开模板时仍强制关闭；编辑时保留用户原来的开关；导演打开开关、或修改已启用触发器的配置与策略时走 `enable_trigger` 审批。执行节点也只在配置、类型真正改变时才重新要求首次确认，移动和改名不再清掉已有批准。
- **原生空历史分叉：维持证据归因。** 空历史或只有系统种子的分叉不继承任何不可信内容；受污染会话能把内容带出去的路径（子 Agent 启动、Agent 间消息、继承历史、工具调用）都已拦截或标记。rc.3 没有拦截钩子，再包一层原生 API 得不偿失。
- **收尾检查首分支代表通过：维持。** 与条件节点"按顺序取第一个匹配分支"的语义一致，`branches` 至少一项，检查器已写明规则。

其他整理：

- 新增 `scripts/native-smoke.ts`（用例在 `native-smoke-cases.ts`），把原先只在本地 `artifacts/` 的 10 个真实 Host 冒烟收进仓库并接入 `pnpm test:integration`；迁移面检查改为单元测试 `pack-migration.test.ts`。
- 进程包缓存与 Python 虚拟环境目录改用 16 位哈希前缀（完整哈希仍写在标记文件里核对），避免 Windows 路径超过 260 字符。
- 整理 `packService.ts` 与 `index.ts` 中压缩成一行的代码；修正收尾检查在进程包输出不可信时漏删 `taintedPackCalls` 记录的问题。
- Typert 兼容层保留：只在构建时改写生成器，锚点不匹配会直接报错；升级 DSH 时需先确认是否仍需要。
