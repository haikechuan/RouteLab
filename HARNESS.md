# 接入任意支持本地 MCP stdio 的宿主

宿主选择会话模型，拆分任务、判断难度并展示结果。RouteLab 在本地根据资源、预算和依赖决定分工。默认模式只做规划。宿主不需要提供用量 API，也不需要安装 Alma。

## 最短自检路径

在仓库目录用 Node.js 24 或更新版本运行。下列命令不需要安装依赖或登录模型平台。

```sh
node examples/plan.cjs
node bench/contract.cjs
node cli.cjs --config --demo
```

第一条启动独立进程，输出两项模拟分配。结果应为 `simulation=true`、`executed=false`，前端文案分给 DeepSeek，并发库存设计分给 Codex。[示例源码](examples/plan.cjs)演示顺序请求。第二条用隔离探针和模拟执行器验证完整接口。第三条打印适用于这台电脑的启动命令和参数。将打印出的 `command` 和 `args` 交给宿主的 stdio 客户端。若配置结构不同，按宿主要求包装这两个字段即可。不要把本机绝对路径提交到仓库。

要接入真实读数，运行 `node cli.cjs --config --live`。只按个人配置试算可用 `--config --profile 文件`，实时采集与配置合用需显式加 `--live`。仅在需要读取 Alma 本机模型和月度统计时加 `--alma`，它同时启用实时探测，不能与 `--demo` 合用。缺少此选项时状态对象省略 `alma` 字段。旧的 `--board` 参数、快照文件名与 `alma/outputSafetyMode` 元数据继续兼容。

## 协议约定

每条 UTF-8 JSON-RPC 消息占一行，输入上限 65,536 字节。标准输出只写协议消息。客户端先发 `initialize`，再发 `notifications/initialized` 通知，接着查询 `tools/list`。示例声明版本 `2025-11-25`。异步客户端按 `id` 关联应答，不能依赖返回顺序。

| 入口 | 宿主的处理方式 |
| --- | --- |
| `tools/list` | 根据当前服务公开的工具和角色枚举生成请求。更改 profile 后重新获取。 |
| `routelab_plan` | 一次提交 1–6 项。每项包含 text、role、level、after。after 从 1 编号，无依赖填空数组。可加 why、privacy。仅启用执行时支持 format。 |
| `routelab_replan` | 只传本会话的 planId，复用任务结构并重新分配。失效、角色被删除或角色顺序改变时重新规划。 |
| `routelab_status` | 实时模式可用。发送空对象读取缓存，`{"refresh":true}` 请求刷新。窗口、模型目录、用量来自不同入口，不能相互推定。 |
| `resources/list` 与 `resources/read` | 使用固定 URI `routelab://rules` 读取调度规则。 |
| `prompts/list` 与 `prompts/get` | 获取无参数的 `plan` 提示词。仅支持工具的客户端可直接按输入 schema 构造请求。 |
| `routelab_execute` | 操作人事先启用受控执行并核对计划后，宿主只传 planId。未批准返回 awaiting_confirmation，不会调用执行器。 |
| `routelab_progress` 与 `routelab_cancel` | 按 planId 查询或取消。进度可另传 waitSeconds，范围 0–15。等待中可并发 ping 或取消，最终以进度中的状态为准。 |

成功回执优先读 `result.structuredContent`。客户端只转发文本时解析 `result.content[0].text` 的 JSON，两者内容一致。先判断协议层 `error` 与工具层 `result.isError`，遇错展示说明，不把错误文本当成计划。任务编号对应原始输入顺序。所有试算都返回 `executed=false`。

## 执行与权限

- 真实执行须由本机操作人显式指定 `--execute` 和独立目录，核对模型、费用和发送范围后在宿主外手动批准。参见[执行边界](EXECUTION.md)。密钥、命令、输出路径、任意 URL 和预算均不接受工具参数指定。示例和契约测试都不需要真实批准文件或账号，测试在临时目录自动创建和清理模拟计划的票据。
- 每轮只执行一个就绪任务。检查 `receipts` 中的预估、回执用量和耗时，按 `decisions[].changes` 展示改派。已生成的文件保持原样。计划中止时列出已完成和剩余任务。对同一 `planId` 重复请求执行只返回当前状态。进程重启后已有目录阻止重复启动。
- v0.6.0 起读取 `receipts[].usageStatus`。区分 `confirmed`（用量已确认）、`unknown`（待核对）和 `not_submitted`（确认未提交）。`durationMs` 和 `scanMs` 分开记录执行与随后探测。缺失的推理明细 `usage.reasoning` 为 `null`，取值时先检查 `usage` 是否存在。
- 兼容旧客户端时请更新数值校验。若 `unaccountedCalls > 0`，显示 `confirmedTokens` 和待核对次数，允许总量 `tokens` 为 `null`。按量请求有待核对项时同样允许 `estimatedCents` 为空。等待执行中的计划完成后再看最终状态。遇到终态 `timeout`、`cancelled`、`provider_limit` 或 `missing_usage` 时请核对账单，禁止由宿主自动重发。
- `local_only` 会传播到依赖该任务的后续任务。没有符合条件的执行器时暂停。若内容必须保密，请在送入会话模型之前选用本地宿主与模型。
- Antigravity 的额度窗口、套餐提示、登录状态和目录各自展示。只有目录可见时账号状态仍可能未知。有独立桌面能力时可在本地配置 `tiers` 作为人工偏好。执行仍需要当次 CLI 返回的可调用模型标识和结构化输出能力。

## 兼容范围

| 环境 | 已验证的范围 |
| --- | --- |
| 独立 Node 客户端 | 真实 stdio 进程、只读和受控工具发现、两种成功回执、资源与提示、模拟改派、三态记账、重复执行、取消及两种预算保护。 |
| Codex App Server、DeepSeek Harness MCP 客户端组件 | 本机只读工具调用、规划与重算，使用模拟资源。 |
| AutoLoop | 本机加载器、提示构造与回执解析。它使用独立的规划适配器。 |
| Alma | v0.4.0 曾完成双执行器实测。从 v0.5.0 起有可选接口和兼容性回归，本版没有重复付费派单。 |
| 其他支持本地 stdio 的宿主 | 按上述契约接入后逐一自检，尚未逐个实测。只支持远程 HTTP 或专有接口的宿主需要适配。 |

本机提供真实宿主时可运行 `node bench/hosts.cjs codex`。DeepSeek Harness 组件测试依赖维护者本地已有的客户端安装，通用自检不加载该依赖。更多测试范围见[工程记录](验证报告.md)。
