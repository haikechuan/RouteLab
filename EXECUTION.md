# 在独立项目中启用执行

默认运行 `node mcp.cjs` 只提供规划、重算和状态。启用 `--board` 会另外写入快照。启用执行前请核对使用的模型账号、服务条款、任务内容与计费范围。真实调用会消耗额度。

## 由人确认，宿主发起

1. 新建独立输出目录，不要选择源码目录或包含个人资料的位置。下列命令仅打印 MCP 配置，手动接入前先备份原配置。用其它客户端可把 `--config` 换成 `--codex` 或 `--dsh`。

```powershell
New-Item -ItemType Directory -Path ../RouteLab-output
node cli.cjs --config --execute ../RouteLab-output
```

2. 宿主先调用 `routelab_plan`，最多 6 个任务。每项 `text` 最多 500 字，写清接口和验收条件。每个任务一个文件，`format` 只能是 js、html、json、css、md、txt、py。第一个 HTML 固定为 index.html，其余按原始任务编号命名为 task1.js 等。依赖通过 `after` 声明。前置文件的内容会传给相应的后续执行器。不要把秘密发给宿主或云端执行器。

> 为我制作可离线打开的 AA 分账工具。示例可交给云端执行。先规划两项，第一项用普通浏览器脚本实现 splitCents，金额按整数分均摊，余数从第一人起分配。第二项依赖第一项，制作中文 HTML 表单并加载 task1.js。每项描述控制在 200 字内。请只调用 routelab_plan，展示目标文件、预计消耗、执行上限和 planId，等待我确认。

3. 检查任务和依赖，解决所有澄清问题。在自己的终端执行以下命令，将示例编号替换为刚收到的 planId。确认范围包括本计划允许的重排与重试。禁止将批准命令交给可操作终端的模型代办。

```powershell
node approve.cjs (Resolve-Path ../RouteLab-output).Path <planId> --confirm-once
```

4. 让宿主调用 `routelab_execute`，只提供 planId。空的授权标记有效期 5 分钟，首次启动时消耗。过期后可重新核对并运行同一批准命令。只续期未启动计划下的原始普通空文件，遇到链接或异常内容会拒绝。计划目录一经建立即拒绝重复启动。启动前状态为 awaiting_confirmation 时没有调用执行器。用 `routelab_progress` 查询同一个 planId，可加 `waitSeconds` 等待 0 到 15 秒。用 `routelab_cancel` 中止后续派单。已发出的请求可能计费，远端不保证中断。保持 MCP 进程运行，关闭后不会自动恢复。
5. 在输出目录中的 planId 子目录检查文件。completed 仅表示所有目标已写入。JS 只做语法解析，JSON 做结构解析，HTML 只检查基本标记。请先审查代码再另行运行。执行器不执行产出的代码或安装依赖。回执包含内容摘要、观测窗口和用量，保存在进程内。宿主的对话持久化由宿主控制。

## 核对一次改派

执行前检查 `candidates`、`targets` 和 `limits`。预览与派单共用可执行池筛选，实际工作前会重新读取资源。执行后比较 `decisions` 中同一任务的前后分配。完成的任务不再参与后续分配。

- `token_threshold` 表示本轮累计回执达到切换阈值，而且在同一份最新读数下取消这一限制就会保留原分配。
- `fresh_quota_or_reservation` 代表更新的可用资源或剩余任务的预留改变了分配。额度未知也可能使候选退出。
- `worker_unavailable` 表示之前的执行器已被排除。遇到 `paused` 时检查 `receipts` 中最后一次的状态及窗口，再核对已生成的文件。新计划不会继承旧计划的消耗，重新批准前需要扣除前次开销。

`receipts[].estimatedTokens` 为派单前预测，`durationMs` 从发起执行器调用计到它返回或抛错，等待期间为空，不含额度探测。`usage` 来自执行器，缺失或超时不代表免费。进度长轮询期间仍可取消。日志只记录出错环节与分类。

将最终 `receipts` 中的文件摘要与磁盘文件核对。诊断 agy 时可查看 `stream` 中的步骤数、最终结果数及是否剥离重复包装。不同 CLI 的缓存与输入口径可能不同，合计以各自回执为准。主脑的对话开销由宿主另计。结束后恢复原配置、清空临时环境变量并重连，确认执行、进度、取消工具均已退出。

## 资源和停止条件

- 启动参数 `--execute` 必须放在 mcp.cjs 后面第一位，后跟已存在的绝对输出目录。CLI 配置生成器会转换相对路径。只使用可信本机目录、程序和宿主，避免其他用户同时写入。文件独占创建。批准是本机操作流程，不能防御拥有同一系统用户文件权限的其他程序。
- 只在已核验的计费池和实测模型清单内调度，使用 [Codex 非交互 CLI](https://developers.openai.com/codex/noninteractive/) 或 [Antigravity 无交互模式](https://antigravity.google/docs/cli/headless/)。指令经 stdin 提交，返回单个文本文件。运行目录是临时目录，要求只返回内容，拒绝工具事件。合作模型组与本地服务本版只提供规划，`local_only` 及其后继在执行时暂停，不能转发到云端。
- 真实调用串行运行。每步后强制更新官方读数，并从剩余任务中重新求解。不会把预计扣减再从最新读数中扣一次。全账号窗口可能受其他会话影响。每次回执的 Token 分列输入、输出、缓存和合计，缓存不重复相加。读数改变不一定导致换人。
- 每次超时 90 秒，每计划最多 4 次尝试，格式错误且有回执时最多升一档重试一次，明确限流或无法启动时尝试换池。超时、取消或无法确认用量时停止。模型目录缺少更高档位时不能保证升档。默认累计到 24,000 Token 后，如果覆盖和能力达标情况不下降则优先换池。累计达到 80,000 或下项估计超出余量就停止。单次请求可能超出预计，不能保证硬账单上限。
- 本机操作人可通过环境变量 `ROUTELAB_MAX_CALLS`、`ROUTELAB_SWITCH_TOKENS`、`ROUTELAB_STOP_TOKENS` 改阈值。每个进程同时只运行一个计划，多个进程不共享账户预留。
- DeepSeek 执行默认关闭。需要独立的 `DEEPSEEK_API_KEY`、可核实的人民币余额、明确的 `ROUTELAB_API_CENTS` 项目上限和 `--profile` 中的 `pools.ds.pricing` 费率。仅比较人民币，分别按缓存命中、未命中和输出估算，保守取回执估价与余额降幅中的较大值。若不同模型定价不一致，按允许模型中各项最高费率配置。调用前复核[官方定价](https://api-docs.deepseek.com/quick_start/pricing)。消费估计不等于平台账单。
- 工具同时返回 text 和 structuredContent。资源 `routelab://rules` 提供规则，提示模板 `plan` 用于发起只读分工。
