# 接入任意支持本地 MCP stdio 的宿主

宿主选择会话模型，拆分任务、判断难度并展示结果。RouteLab 在本地根据资源、预算和依赖决定分工。默认模式只做规划。宿主不需要提供用量 API，也不需要安装 Alma。

## 统一执行入口

先启动 [本机实验台](LEDGER.md)，在同一用户、同一数据目录下，根据宿主选择一条命令。生成器仅打印配置，不会修改任何宿主。

```sh
node cli.cjs --config --gateway
node cli.cjs --codex --gateway
node cli.cjs --dsh --gateway
```

把生成的 stdio 配置交给宿主。接入端通过本机命名管道或 Unix 域套接字连接操作人已启动的服务。每条连接单独保存计划。只允许使用返回的 planId。服务未启动、计划过期、额度未知、用户拒绝或能力不足时停止，禁止降级为直接运行 CLI。操作人 URL 仅供本人在本机打开，不放入宿主配置。

- 快速直派的 MCP 会话先用 `routelab_plan`。检查 `execution.mode`、`execution.next`、`manifest`、`limits` 和 `admission.shared`。得到 `plan_only` 应停在建议阶段。`controlled` 允许请求执行，交给用户在实验台核对。没有批准时 `routelab_execute` 返回 `awaiting_confirmation`。用户在独立页确认后启动，使用 `routelab_progress` 查询，`routelab_cancel` 可撤回未执行计划或取消后续派单。
- 没有 MCP 的客户端可将相同的 UTF-8 JSON 经标准输入送给 `node gateway.cjs --submit`，仅接收一行分工并留在实验台等待核对。追加 `--wait` 后，允许执行的计划会保持连接直到收到另一行终态。等待模式下，计划不可执行时只输出分工并以 2 退出。退出码 0 表示提交成功，等待模式下还要求执行完成。没有任务正文命令行参数。
- 每条会话最多保留 16 份计划。未批准计划 15 分钟后过期。重新计算会更换本机确认标识。服务重启后旧连接和未批准的计划失效。实验台会恢复带检查点的未完成快速计划，只有操作人可以开始下一轮。账本继续有效。
- 对不应直调模型的宿主，只授予该接入端及必要的只读能力，在宿主侧禁用 Shell、其他模型调用和任意网络请求。没有工具隔离的宿主仍可在插件范围外行动，不能声称其全部流量均已受控。宿主自行拆解任务时产生的主脑费用不由本账本自动采集。

最小标准输入示例

```json
{"tasks":[{"text":"实现一个整数均分函数","role":"通用编码","level":"简单","after":[],"format":"js"}]}
```

## 协同审校工作流

> `v1.0.0` 起，创建工作流及每阶段启动前强制执行前瞻预算检查（首轮最少 6 次调用及“最低 / 预计 / 最高”三档 Token 区间），预算不足在待确认前即返回 `budget_stop` / `HOLD_AND_ESCALATE`。上游单候选文件最大允许字节数收紧至 `40,000` 字节（为下游 `64,000` 字节审查提示词硬预留 `24,000` 字节），超限明确返回 `PAYLOAD_BUDGET_EXCEEDED`。

工程项目保持一条网关连接，调用 MCP 工具 `routelab_workflow`。无 MCP 的宿主可用 `node gateway.cjs --workflow`，每行发送同样的 JSON 参数，按行读取响应。标准输入保持打开。连接关闭会停止未完成的派单，已提交的调用仍须核账。单条连接只支持一个工作流。独立的 `mcp.cjs` 和演示模式不提供该工具。

```json
{"action":"open","request":"生成一个小组件，返回单文件实现及最小验证方式","level":"normal","format":"js","zeroDependencies":true}
```

后续请求带服务返回的 `workflowId`。除 `status` 和 `read`，还必须带上最新 `revision`。不得向宿主提供操作人链接、挑战票据或审批标识。只发送允许交给执行池的材料，事先移除密钥和个人数据。需要保密时传 `privacy: "local_only"`，无合适执行路径时停在 `privacy_stop`。

| 步骤 | 宿主动作 | 本机门禁 |
| --- | --- | --- |
| 独立提案 | 按 `next` 发送 `preview`。通过 `status` 查询。两路都结束后用 `read` 加返回的 `sha256` 读取产物 | 使用者核对执行池、材料、预算，逐条确认本批风险 |
| 双审 | 提交 `draft`，其 `packet` 包含 `plan`、`repository` 和 `packages`。再预览 | 工程审校和逻辑红队独立审查。缺证据先补齐。用新稿替换已审方案会消耗下一轮并使旧授权失效 |
| 方案拍板 | `next=wait_for_operator` 时等待。不得转快速直派 | 核实资料后，使用者单独拍板当前版本。执行批次需另行确认 |
| 实现与独立验收 | 提交 `evidence`，其 `packet` 包含本轮 `candidateHash`、`diff`、`dependencies`、`tests`（`status` 为 `passed` 或 `failed`，附 `summary`）及 `packages`。再预览 | 人工复核测试与依赖证据。未通过按反馈返工，方案审查和实现验收各最多两轮 |
| 交接 | 只在 `completed` 后，由宿主另行完成归档或代码合入 | 本机确认移交不会执行构建、安装、修改仓库或推送 |

`packages` 无新增依赖时传空数组。有外部项目时，每项给出固定版本 `id`（如 `example@1.0.0`）和 `checks`。五个键分别为 `existence`、`adoption`、`license`、`engineering`、`stability`。单项填写 `status`（`supported`、`pending` 或 `failed`），主张有据时必须提供 HTTPS `source` 和 `evidence`。处于 `awaiting_sources` 时用 `sources` 提交 `packet.packages` 补齐缺项。服务不访问这些网址，材料真实性由使用者核实。选择零依赖后新增外部项目直接打回。

默认每个工作流最多 10 次、160,000 Token 预留预算，服务启动前可用 `ROUTELAB_WORKFLOW_CALLS` 和 `ROUTELAB_WORKFLOW_TOKENS` 收紧。各池、单计划和跨计划额度仍分别生效。预留无法保证实耗上限。正常首轮为 6 次调用，实际可行性取决于池资格和剩余额度。出现未知用量须先核账。可用 `cancel` 停止后续派单。票据 15 分钟有效，按工作流、计划、版本、轮次、材料摘要及预算校验，不支持断线后自动续跑。

当前每轮实现交付一个候选文件。允许的格式为 `js/json/html/css/txt/md/py`。两个审查窗口分别检查方案和候选变更。任一材料不符、复核未完成或调用受限时均不得宣称成功。宿主仍需自行隔离 Shell 与其他执行权限。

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
| `routelab_status` | 实时模式可用。发送空对象读取缓存，`{"refresh":true}` 请求刷新。读取跨计划剩余用 `shared.global.remaining`，单池余量用 `shared.pools.<id>.remaining`。总额字段为 `null` 表示该维度未设限。窗口、模型目录、用量来自不同入口，不能相互推定。 |
| `resources/list` 与 `resources/read` | 使用固定 URI `routelab://rules` 读取调度规则。 |
| `prompts/list` 与 `prompts/get` | 获取无参数的 `plan` 提示词。仅支持工具的客户端可直接按输入 schema 构造请求。 |
| `routelab_execute` | 操作人事先启用受控执行并核对计划后，宿主只传 planId。未批准返回 awaiting_confirmation，不会调用执行器。 |
| `routelab_progress` 与 `routelab_cancel` | 按 planId 查询或取消。进度可另传 waitSeconds，范围 0–15。等待中可并发 ping 或取消，最终以进度中的状态为准。 |

成功回执优先读 `result.structuredContent`。客户端只转发文本时解析 `result.content[0].text` 的 JSON，两者内容一致。先判断协议层 `error` 与工具层 `result.isError`，遇错展示说明，不把错误文本当成计划。任务编号对应原始输入顺序。所有试算都返回 `executed=false`。

## 主脑闭环

RouteLab 只负责规划、派单、记账与产物落盘，**整条闭环由主脑（当前会话模型）负责收尾**：

```text
用户需求 -> ① routelab_plan 拆解 -> ② 用户在实验台核对并确认 -> ③ routelab_progress 轮询 -> ④ 主脑读产物逐项审查 -> ⑤ 四段式最终结论
```

宿主按 `routelab_progress` 返回的 `nextStep`（配合 `nextStepText`、`failStreak`、`taskFailStreak`、`outputDir`、`artifacts`）推进：

| `nextStep` | 宿主动作 |
| --- | --- |
| `await_user_confirm` | 原样转告 `userAction`（含地址、`planId` 前 8 位、15 分钟有效期），等待用户点击确认 |
| `poll_progress` | 调用 `routelab_progress(planId, waitSeconds<=15)` 继续轮询（含自动续轮切轮过渡期 `autoContinuing: true`） |
| `relay_decision` | 原样转告 `decision.prompt`，等待用户在实验台授权（禁止代点或代写票据） |
| `reconcile_required` | 报出待核对 `callId` 尾号与预留 Token，引导用户在实验台「核对并结清」（禁止自动结清） |
| `prompt_next_round` | 说明待处理原因并提示点「开始第 N 轮」；若 `failStreak >= 2`，给出二选一（A. 主脑直接接手 / B. 继续按 RouteLab 跑并可勾自动续轮） |
| `review_outputs` | 读取 `outputDir` / `artifacts` 中的全部文件（跨轮从 `taskStates` 汇总），至少做语法检查与对照原需求逐项验收，输出四段式结论 |
| `report_blocked` | 结合 `exhausted`、`notices`、`nextRoundBlock` 说明阻塞原因、重置时间与选项（等重置 / 换池 / 调池量 / 主脑接手） |
| `closed` | 已取消，结束并告知用户 |

操作人可在实验台确认弹窗勾选独立的「自动续轮」（默认关）。该开关经 `/operator` 顶层布尔字段 `autoContinue` 提交，严禁混入 `consentOptions`，也不对 MCP 工具或 `/host` 开放。遇到 `reconciliation_required`、`decision.grant`、`exhausted`、`round >= maxRounds`、共享预算归零、无合规候选、`cancelled` 或服务重启 `adopt()` 时，自动续轮一律硬停并交回人工处理。

## 执行与权限

- 不使用实验台时，直接 MCP 受控模式须由本机操作人显式指定 `--execute` 和独立目录，核对模型、费用和发送范围后在宿主外手动批准。参见[执行边界](EXECUTION.md)。密钥、命令、输出路径、任意 URL 和预算均不接受工具参数指定。示例和契约测试都不需要真实批准文件或账号，测试在临时目录自动创建和清理模拟计划的票据。
- 快速计划在轮内依次执行已就绪的任务。检查 `receipts` 中的预估、回执用量和耗时，按 `decisions[].changes` 展示改派。已生成的文件保持原样。计划中止时列出已完成和剩余任务。对同一 `planId` 重复请求执行只返回当前状态。已有输出目录阻止重复发起首轮。收到 `round_done` 或 `reconciliation_required` 后，请列出 `pendingNextRound` 和 `reconcile`，提醒操作人到实验台处理。宿主不得自动重试或结清。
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
