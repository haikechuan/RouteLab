# 在独立项目中启用执行

默认运行 `node mcp.cjs` 只提供规划、重算和状态。启用 `--board` 会另外写入快照。启用执行前请核对使用的模型账号、服务条款、任务内容与计费范围。真实调用会消耗额度。

优先使用[统一接入端](HARNESS.md)和[本机实验台](LEDGER.md)。下方为保留的独立 stdio 方式。两种入口共用调度器、执行器与账本。实验台只接受本机页面确认，不接受外部审批文件。

实验台快速派单支持[人工对账与多轮续跑](LEDGER.md#实验台的多轮队列)。以下独立 stdio 方式继续使用单次文件票据，不会将任务正文保存为实验台检查点。

## 由人确认，宿主发起

1. 新建独立输出目录，不要选择源码目录或包含个人资料的位置。下列命令仅打印 MCP 配置，手动接入前先备份原配置。用其它客户端可把 `--config` 换成 `--codex` 或 `--dsh`。

```powershell
New-Item -ItemType Directory -Path ../RouteLab-output
node cli.cjs --config --execute ../RouteLab-output
```

2. 宿主先调用 `routelab_plan`，最多 6 个任务。每项 `text` 最多 500 字，写清接口和验收条件。单文件 `format` 可选 js、html、json、css、md、txt、py。固定组合 `web` 在 taskN-web 下写入 index.html、app.js 和 style.css。`android` 在 taskN-android 下写入 MainActivity.kt、activity_main.xml 和 AndroidManifest.xml 源码片段，不包含构建工具。组合只接受预告的完整文件集，校验通过后才整体移入目标目录。第一个 HTML 固定为 index.html，其余按原始任务编号命名为 task1.js 等。依赖通过 `after` 声明。前置文件的内容会传给相应的后续执行器。不要把秘密发给宿主或云端执行器。

> 为我制作可离线打开的 AA 分账工具。示例可交给云端执行。先规划两项，第一项用普通浏览器脚本实现 splitCents，金额按整数分均摊，余数从第一人起分配。第二项依赖第一项，制作中文 HTML 表单并加载 task1.js。每项描述控制在 200 字内。请只调用 routelab_plan，展示目标文件、预计消耗、执行上限和 planId，等待我确认。

3. 检查任务和依赖，解决所有澄清问题。在自己的终端执行以下命令，将示例编号替换为刚收到的 planId。确认范围包括本计划允许的重排与重试。禁止将批准命令交给可操作终端的模型代办。

```powershell
node approve.cjs (Resolve-Path ../RouteLab-output).Path <planId> --confirm-once
```

4. 让宿主调用 `routelab_execute`，只提供 planId。空的授权标记有效期 5 分钟，首次启动时消耗。过期后可重新核对并运行同一批准命令。只续期未启动计划下的原始普通空文件，遇到链接或异常内容会拒绝。计划目录一经建立即拒绝重复启动。启动前状态为 awaiting_confirmation 时没有调用执行器。用 `routelab_progress` 查询同一个 planId，可加 `waitSeconds` 等待 0 到 15 秒。用 `routelab_cancel` 中止后续派单。已发出的请求可能计费，远端不保证中断。保持 MCP 进程运行，关闭后不会自动恢复。
5. 在输出目录中的 planId 子目录检查文件。completed 仅表示所有目标已写入。JS 只做语法解析，JSON 做结构解析，HTML 只检查基本标记。请先审查代码再另行运行。执行器不执行产出的代码或安装依赖。回执包含内容摘要、观测窗口和用量，保存在进程内。宿主的对话持久化由宿主控制。

### 等待风险确认时

`--confirm-once` 只批准计划启动。实际执行遇到 `confirmation_required` 时，先核对进度返回的 `decision.prompt` 和 `decision.grant`。实验台由本人在页面逐轮确认。独立 stdio 方式由本人在独立终端核对本轮字段后按以下顺序签发票据，不要让宿主代办。

```text
node approve.cjs <绝对输出目录> <planId> --continue <decisionId> <pool> <kind> <task> <attempt> <maxTokens> <expectedTokens>
```

`calls` 固定为 1。`maxTokens` 是本次最大预留量，实际用量可能更高。票据有效期 5 分钟，消费时校验轮次和全部字段。旧的布尔放行参数已停用。批准后由宿主只携带原计划编号请求执行。出现新决策需再次核对。等待中取消即终止，不能使用旧票继续。

若出现 `reconciliationRequired: true`，即使同时报告限流或耗尽，也必须先按[账本核对说明](LEDGER.md)核查。禁止自行换池重试。

## 读懂受控分工预览

启用执行器时，`admission.calls` 和 `admission.tokens` 表示预算上限，`admission.nextTask` 给出当前预计可先执行的任务编号，无可用任务时为 `null`。仍需独立确认。候选池见 `candidates`，任务实际建议看 `items[].assigned` 和 `reason`。

受控模式按适配器分别计算 Token。设角色和难度给出的初值为 N，预计输出为 N 的四分之一向上取整。冷启动预估取 N 与「启动输入 + 预计输出」中的较大值，再加每个直接依赖的文本估值。前置文件尚未生成时用前置任务的预计输出，拿到文件后按 UTF-8 字节数除以 3 向上取整。该换算仅为近似。相同角色和难度的任务也会单独估算。

`estimateBand` 给出 `startupTokens`、`dependencyTokens`、`outputTokens` 和冷启动值 `prior`。满三个样本后用历史总量校准，保留本次启动与依赖输入下限及同窗实耗下限。依赖正文只在内存中传递。普通预留采用 `expected`，单池边界放行时以 `reservedTokens` 为准。实耗读 `usage.total`，缺失时必须核对。

`apiCents` 为预计费用，`admission.reservedApiCents` 为本批 API 预留，两者单位均为人民币分。预留会考虑输入和输出上限。旧版 API 的现金保护项在预览时只含已知正文，执行前用实际依赖再计算。预留可能释放，后续任务也可能因输入变长而暂停或改派。计划同时受[共享账本](LEDGER.md)约束。预览不扣款，派单时核对序号并逐项预留。

## 核对一次改派

执行前检查 `candidates`、`targets` 和 `limits`。预览与派单共用可执行池筛选，实际工作前会重新读取资源。执行后比较 `decisions` 中同一任务的前后分配。完成的任务不再参与后续分配。

- `token_threshold` 表示本轮累计回执达到切换阈值，而且在同一份最新读数下取消这一限制就会保留原分配。
- `fresh_quota_or_reservation` 代表更新的可用资源或剩余任务的预留改变了分配。额度未知也可能使候选退出。
- `worker_unavailable` 表示之前的执行器已被排除。遇到 `paused` 时检查 `receipts` 中最后一次的状态及窗口，再核对已生成的文件。同数据目录的计划共享已结和未结的预算，原任务内容及审批不会自动移交。

## 核对用量和耗时

先按 `planId` 查询 `routelab_progress`。每个 `receipts[]` 元素代表一次尝试，`state` 说明执行结果，`usageStatus` 单独说明记账状态。

| `usageStatus` | 判定与处理 |
| --- | --- |
| `not_submitted` | 确认没有交出任务，例如 CLI 启动失败、缺少密钥、上下文过长或发送前取消。用量字段为空。该次尝试占用调用次数上限。 |
| `confirmed` | 收到可用的 Token 统计，按量 API 还须具备输入和输出明细。即使文件格式错误或随后取消，也保留已确认的消耗。 |
| `unknown` | 请求可能已经发出，尚无可靠统计。执行中可能暂时显示此状态。尝试结束时仍未知，停止派单，不写该次文件，不自动重试。 |

- `usage` 包含 `input`、`output`、`cached`、`total` 和可选明细 `reasoning`。推理明细缺失为 `null`，明确报告零才显示 0。缓存和推理明细不再加到合计。计费池的余额变化可能来自其他会话，不能代替单次用量。
- `unaccountedCalls` 统计当前状态为 `unknown` 的尝试。只要存在这样的尝试，计划的 `tokens` 就返回 `null`，`confirmedTokens` 仍给出已知小计。DeepSeek 有未知调用时，按量费用 `estimatedCents` 同样返回 `null`，其他已确认请求可查逐条估价。
- `estimatedTokens` 是派单前的预测。`initialScanMs` 是计划首次读取资源的耗时。每条回执的 `durationMs` 记录执行器耗时，`scanMs` 单列该步结束后刷新资源的耗时，单位均为毫秒。尚未完成或跳过的计时为 `null`，发生错误或中途取消的探测保留已用时间。超时、执行中取消会跳过后续探测。
- 例如第一步确认 60 Token 并生成文件，第二步遭遇限流且没有用量回执。此时 `confirmedTokens=60`、`tokens=null`、`unaccountedCalls=1`。只保留第一步文件。先到平台核对第二次请求，再决定是否另行批准余下任务。迟到响应不会补写文件或更改后续计划。

将最终 `receipts` 中的文件摘要与磁盘文件核对。诊断 agy 时可查看 `stream` 中的步骤数、最终结果数及是否剥离重复包装。不同 CLI 的缓存与输入口径可能不同，合计以各自回执为准。主脑的对话开销由宿主另计。结束后恢复原配置、清空临时环境变量并重连，确认执行、进度、取消工具均已退出。

## 资源和停止条件

- 启动参数 `--execute` 必须放在 mcp.cjs 后面第一位，后跟已存在的绝对输出目录。CLI 配置生成器会转换相对路径。只使用可信本机目录、程序和宿主，避免其他用户同时写入。文件独占创建。批准是本机操作流程，不能防御拥有同一系统用户文件权限的其他程序。
- 只在已核验的计费池和实测模型清单内调度，使用 [Codex 非交互 CLI](https://developers.openai.com/codex/noninteractive/) 或 [Antigravity 无交互模式](https://antigravity.google/docs/cli/headless/)。指令经 stdin 提交，返回单个文件内容或固定文件集的内容映射。运行目录是临时目录，要求只返回内容，拒绝工具事件。合作模型组与本地服务本版只提供规划，`local_only` 及其后继在执行时暂停，不能转发到云端。
- 每份计划内部串行，多个会话共同争用共享预算。每次继续派单前强制更新官方读数，并从剩余任务中重新求解。不会把预计扣减再从最新读数中扣一次。全账号窗口可能受其他会话影响。读数改变不一定导致换人。
- 默认单次超时 90 秒，每计划最多 4 次尝试。每项最多重试一次。格式错误且用量已确认时，预先计算高一档的模型和推理强度，刷新目录后再次比对。若两者都未改变，直接排除此池，找不到替代池就暂停。确认未启动的 CLI 可以换池。遇到限流，只有已确认用量或能证明未提交时才可换池。超时、取消或用量未知时停止。
- 默认累计到 24,000 Token 后，如果覆盖和能力达标情况不下降则优先换池。累计达到 80,000 或下项估计超出余量就停止。单次请求可能超出预计，不能保证硬账单上限。
- 本机操作人可通过环境变量 `ROUTELAB_MAX_CALLS`、`ROUTELAB_SWITCH_TOKENS`、`ROUTELAB_STOP_TOKENS` 改阈值。每个执行会话同时运行一个计划。等待时间可通过 `ROUTELAB_TIMEOUT_SECONDS` 指定。不同会话共享同一目录中的预留与结算。
- DeepSeek 执行默认关闭。需要独立的 `DEEPSEEK_API_KEY`、可核实的人民币余额、明确的 `ROUTELAB_API_CENTS` 项目上限、`ROUTELAB_SHARED_API_CENTS` 共享上限和 `--profile` 中的 `pools.ds.pricing` 费率。仅比较人民币，分别按缓存命中、未命中和输出估算，保守取回执估价与余额降幅中的较大值。若不同模型定价不一致，按允许模型中各项最高费率配置。调用前复核[官方定价](https://api-docs.deepseek.com/quick_start/pricing)。消费估计不等于平台账单。
- 工具同时返回 text 和 structuredContent。资源 `routelab://rules` 提供规则，提示模板 `plan` 用于发起只读分工。
