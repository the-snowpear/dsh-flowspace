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

## 后续阶段

Step 2a、2b、2c、3a、3b、3c、3d、3e、4、5、6 尚待实现与各自验收。
