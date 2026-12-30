# RouteLab · 本地多 Agent 调度插件

RouteLab 把同一批子任务分配给本机可用的 Coding Agent。当前会话模型负责拆解和判断难度，资源计算留在本地。默认仅规划。显式启用受控执行后，插件可以在独立目录生成文件，每步根据执行器回执和最新额度重新安排剩余工作。

本版内置[七种角色与旧配置迁移](调度规则说明.md)，每轮最多六项任务。支持[单池单次放行](EXECUTION.md)和[分池账本](LEDGER.md)。DeepSeek Harness 的登录与独立余额查询需分别核对，详见[适配器说明](ADAPTERS.md)。首次试用请指定独立的 `ROUTELAB_HOME`，避免新旧服务共写同一账本。

**[v1.3.1 · 订阅学习池量与 API 纯预算池](https://github.com/haikechuan/RouteLab/releases/tag/v1.3.1)** · [运行版本](package.json) · [版本变化与回档](CHANGELOG.md) · [下阶段清单](NEXT.md) · [测试数据和下一步](验证报告.md) · [离线基准原始数据](bench/results.json)

额度耗尽时，快速计划会先处理其他可执行的独立任务。恢复额度后刷新实验台，核对待处理项，再点击“开始第二轮”。重启可从原数据目录恢复计划。遇到用量未知的回执，先对账再继续。

**[Windows x64 完整包](https://github.com/haikechuan/RouteLab/releases/download/v1.3.1/RouteLab-v1.3.1-windows-x64.zip)** 内含 Node.js。解压后运行 `安装RouteLab.cmd` 选择安装位置，或直接打开 `RouteLab` 目录双击 `启动RouteLab.cmd`。在程序目录用 `runtime\node.exe cli.cjs --config --gateway` 打印 MCP 配置。外部 Agent CLI 及其账号需单独配置。

**[跨平台包](https://github.com/haikechuan/RouteLab/releases/download/v1.3.1/RouteLab-v1.3.1-universal.zip)** 需要 Node.js 24 或更新版本。解压后运行 `node cli.cjs --help`。升级前先停止旧服务，保留原数据目录并更新宿主中的程序路径。

本仓库采用 [MITNC-1.0 (MIT + NO CLAUDE)](LICENSE) 源码可用协议。使用和再分发前请阅读完整条款，尤其是第 2 条的排除范围。协议原文来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)。

开发前和阶段切换时运行 `node checkpoint.cjs`，只读检查 Codex 的 5 小时窗口。剩余不超过 1% 时提示收尾。它不常驻、不自动提交，也不会替你调用模型。

## 实测资料与公开版本

公开注册表和复验报告只保留准入结论、适配器指纹和统一的用量范围。`usageBounds` 表示这批回执满足输出为 1 至 128 个 Token、总量至少覆盖该上限的条件。范围值不能用来估算单次开销。DSH 与 MiniMax Code 还会按模型和适配器核对随附的复验报告。

如需保留自己的逐次回执，请先将 `model-registry.json` 复制到仓库外的私有目录，将 `ROUTELAB_MODEL_REGISTRY` 设为副本的绝对路径。验证和运行时使用同一副本。`--verify-model` 会把精确用量写入所选注册表。发布前运行 `node --test test/regression-wave2-registry-canary.test.cjs`，检查公开副本是否混入私人读数。

## 先选使用目标

在项目目录运行 `node cli.cjs --doctor`，对照 Node、CLI 启动路径和数据目录。需要机器可读的自检结果时加 `--json`。自检不启动外部工作模型，原生模块能静态识别时会核对 ABI。标注“待本人核验”的登录与执行能力仍需操作人检查。

| 使用目标 | 打印 MCP 配置 | 使用方式 |
| --- | --- | --- |
| 只看分工建议 | `node cli.cjs --config --live` | 按探测结果规划，无法执行 |
| 网页审批 | `node cli.cjs --config --gateway` | 先启动实验台，再从同一数据目录连接 |
| 受控写文件 | `node cli.cjs --config --execute 已有独立目录` | 使用者独立授权，只向指定目录写入 |
| 分工快照 | `node cli.cjs --config --board --live` | 只读显示原计划，可切换到模拟试算 |

网关与快照参数互斥。纯规划与受控模式各自的分工页面保留任务编号和脱敏约束，澄清原文只在原会话中显示。旧格式缺少约束时请重新规划。快速派单与协同工作流使用不同宿主连接，移除卡片、过期或取消均不解锁模式。

## 本机实验台

下载并解压完整源码，使用 Node.js 24 或更新版本，无需安装依赖。Windows 双击 [启动RouteLab.cmd](启动RouteLab.cmd)，也可在项目根目录运行 `node local-server.cjs`。Windows 会打开操作页。按 O 可再次打开，按 Ctrl+C 安全停服。若已有实例，请回到原终端。其他系统仅提供本机服务提示，终端不会输出授权链接。打开工作台后，在已连接的主脑里描述一次需求。主脑通过 MCP 下发任务、依赖和可选分支。工作台会显示主脑连接状态、模型建议、预计 Token 及其占本轮上限的比例。一次性网关提交后连接可以结束，已提交计划仍可核对。真实请求由操作人在独立页面核对后单独批准，关闭终端会停止服务。草稿和 AA 示例仅在离线回放工作台底部的「离线演示」中提供。详见[共享预算与恢复](LEDGER.md)。

登录声明与预算设置由实验台启动时的环境决定。只给 `gateway.cjs` 设置变量不会改变已运行的实例。声明登录仅表示本人确认。

推荐用 `node cli.cjs --config --gateway` 生成连接本机实验台的配置。不同宿主在相同数据目录下共用预算和统一派单入口。网关也支持 JSON 标准输入。接入步骤见[宿主契约](HARNESS.md)。

新用户的账本和产物默认保存在个人目录下的 `.routelab`。Windows 若已有 `D:\App-Data\RouteLab\ledger`，会继续使用原数据目录。可在启动前将 `ROUTELAB_HOME` 设为本机绝对路径，实验台和各宿主须使用同一目录。详见[目录设置与升级](LEDGER.md)。

### 在同一个计划中续跑

本机实验台的快速派单支持多轮执行。当前任务超时或额度不足时，调度器先处理其他已就绪的任务。依赖该任务的后续项会一起等到下一轮。任务卡会标出跳过原因和已完成文件。

1. 如果有「待核对」记录，先查提供方回执或账单，点击「核对并结清」。未核对的预算组保持冻结。
2. 刷新额度，必要时为待办任务改选可用模型。调度器不会自行扩大池量。转到账本池、使用保护区额度或遇到低余额时仍会单独询问。
3. 点击「开始第二轮」。实验台重新检查可用模型和预算，只派发未完成的任务。默认每轮最多 4 次、80,000 Token，每个计划最多 3 轮。共享预算和各池窗口保持原来的计数。

重启后请用相同的数据目录和运行模式打开实验台。队列会恢复到待核对或等待下一轮，只有手动点击才会继续。新计划的 `outputs/<planId>/job-state.json` **包含任务正文**，请勿把整个输出目录公开或当成网页站点发布。交付文件以任务清单为准。旧版没有检查点的输出目录无法自动续跑。详见[队列与对账](LEDGER.md#实验台的多轮队列)。

### 同时限制单池与跨计划用量

下面的 PowerShell 示例让同一个数据目录中的计划在本地 5 小时窗口内合计最多派单 3 次、预留和已用合计不超过 40,000 Token。已发出的请求可能超出预留。单池仍按各自的时间和上限重置。只想限制一项就只设置对应变量。

```powershell
$env:ROUTELAB_HOME = Join-Path $HOME 'RouteLab-beta'
$env:ROUTELAB_SHARED_CALLS = '3'
$env:ROUTELAB_SHARED_TOKENS = '40000'
node local-server.cjs
```

确保所有入口使用同一目录和配置。实验台同时显示「跨计划总剩余」与「各池独立剩余」。MCP 的 `routelab_status` 返回 `shared.global.remaining` 和 `shared.pools.<池名>.remaining`。跨计划次数和 Token 默认各自未设限，未设限字段为 `null`。每池默认仍有 4 次、80,000 Token。每轮另受 `ROUTELAB_MAX_CALLS` 和 `ROUTELAB_STOP_TOKENS` 限制。详见[窗口与记账](LEDGER.md)。

### 已知使用注意

1. **插件无法替代宿主自身的 Shell 权限隔离。** 宿主独立发出的命令、外部工具调用和网络请求可能绕过审批与记账。需要统一派单时，请在宿主侧限制这些权限。
2. **首次调用的 Token 预估可能低于实际消耗。** 同一账本窗口内，同一资源池、原始估值相同的后续任务会按已确认的较高实耗抬高预留下限。已经发出的请求仍可能超出预留。受控执行按适配器预估启动输入、依赖文本和输出，实耗以有效回执为准。
3. **DSH 的本地剩余额度不等于钱包余额。** 首次使用应由本人验证 DSH 登录，再设置 `ROUTELAB_DSH_LOGIN_CONFIRMED=1`。未绑定同一账号的查询 Key 时无法核实金额。即使旧版 API 预算为零，DSH 账号仍可能产生费用。

### 其他入口

| 我想做什么 | 入口 |
| --- | --- |
| 验证通用 MCP 接入 | `node examples/plan.cjs` 立即体验。`node bench/contract.cjs` 验证受控流程。详见[宿主接入契约](HARNESS.md) |
| 立即试三模型 | 下载并双击 [模型调度台.html](模型调度台.html)，无需安装任何东西 |
| 只用本机检测到的命令试分工 | Windows 双击 [本机匹配.cmd](本机匹配.cmd)，或运行 `node cli.cjs --desktop` 后打开生成的本机调度台 |
| 由当前会话模型拆分，再按本地规则调度 | 在支持本地 stdio 的 MCP 客户端配置 [mcp.cjs](mcp.cjs) |
| 从 Agent Autoloop 接受需求 | [agent.ts](agent.ts) 提供只读分工建议 |
| 理解决策依据 | [调度规则说明](调度规则说明.md) |

单文件页面只用浏览器。以下命令和插件建议使用 Node.js 24 或更新版本，在当前目录执行，无需 npm install。任务正文通过 UTF-8 标准输入传递，不能放在命令行参数里。运行 `node cli.cjs --help` 查看参数。通用单文件只模拟。本机版会生成带时间戳的快照，真实读数与项目预算、模拟消耗分开显示。

![混合项目在 API 仅剩五分钱时的分工](调度预览.png)

## 受控执行

直接运行 `node mcp.cjs` 时默认只提供规划、重算和状态查询。启用后，每个计划须由操作人在宿主外单独确认。模型只提交任务和内容类型，不能指定输出路径、网址、密钥、命令或额度。使用前请阅读[执行边界与验收步骤](EXECUTION.md)。

进度中的 `unaccountedCalls` 表示用量未知的调用数。存在未知用量时，`tokens` 为 `null`，`confirmedTokens` 仍显示已知小计。实验台可继续处理其他预算组的独立任务。独立 stdio 文件票据仍只授权一次执行，遇到未知用量即停止。离线验收可运行 `node --test test/quota-defer-round.test.cjs`。

在 v0.4.0 的 Windows Alma 会话中，DeepSeek Flash 完成拆解，Antigravity 生成计算脚本。首步实际用量触发切换，Codex 接手网页并引用脚本。该例使用单独设置的测试阈值，详见[工程记录](验证报告.md)。该历史样例未使用 DSH。v0.8 的 DSH 与 Codex 实测见[本版记录](验证报告.md)。

## 本地反馈和隐私

在本机实验台选择「导出反馈」，先查看摘要。默认只给出已确认调用次数区间和质量反馈覆盖区间，少于 3 次不显示调用区间。已反馈与未反馈两组都至少有 3 次时才显示覆盖区间。7 天和 30 天都按 UTC 自然日计算，包含今天。

需要核对账单时，单独勾选「本机详报」。详报含精确 Token、费用、使用日期、环境和低频保护后的模型分组。JSON 还含配额指标。五小时、七天两个窗口分别需要至少 3 个有效样本。预览后若内容改变，请重新确认。公开反馈只写问题描述和合成示例，勿上传详报、原始日志或账户截图。

```sh
node cli.cjs --export-feedback --format md --window 7d
node cli.cjs --feedback-plan-stats status
```

命令行默认将摘要输出到标准输出。只有显式加 `--local-details` 才生成详报，避免把它输出到共享终端或 CI 日志。需要落盘时加 `--out` 和本机独立目录的绝对路径，目录必须在 Git 工作区、账本和注册表之外。不会覆盖同名文件，不会自动联网或发送报告。

网页反馈预览会区分从未执行、仅有规划统计、已有回执和账本损坏。没有账本时不会创建空账本，命令行导出仍以退出码 2 结束。账本损坏时不导出，命令行退出码为 1。

仅规划统计默认关闭。`--feedback-plan-stats on` 开启聚合计数，`off` 停止新增且保留历史，`reset` 清空计数并保持开关状态。计数与账本分开存放。精确统计仅进入本机详报。

## v1.0.0 已知边界与后续路线图

- **已验证平台声明**：`v1.0.0` 当前仅在 **Windows x64（Node.js 24+）** 完成实机验证；macOS / Linux 跨平台真机实测列入 `v1.1`，不声明未实测平台结论。
- **Wave 2 Phase 2B 复验结果**：全部 **13/13** active 已登记模型（9/9 非 Codex + 4/4 Codex）均已完成 `strict-1shot-v2` 实机复验并落盘签章，详见 [reports/wave2-13models-reverify.json](reports/wave2-13models-reverify.json)。
- **v1.1 范围冻结延后项**：
  - `#14` Qoder / OpenCode 真机适配：`v1.0.0` 强制锁定为 `probe_only`，严禁进入严格模式可用候选池。
  - `#15` 大文件分段审查汇总：`v1.0.0` 上游单候选文件硬上限收紧至 `40,000` 字节（为下游 `64,000` 字节审查提示词硬预留 `24,000` 字节），超限明确返回 `PAYLOAD_BUDGET_EXCEEDED`。
  - `#22` 账本快照与增量读取：维持现有事件回放机制。
  - `#23` 5 万条事件分段归档：`v1.0.0` 仅在账本事件数达到 `40,000` 条时输出告警日志。
  - `#24` 多文件清单与分批交付：维持单候选文件交付契约。
  - `#25` 断线后工作流完整恢复：维持现有审批状态机。
  - `#26` 前端完整准入管理界面：`v1.0.0` 仅通过 CLI/JSON 暴露状态字段。

## 本机接入

在解压后的项目目录运行下列命令。前三个配置命令只打印适合当前目录的片段，不会修改宿主设置。

```powershell
node cli.cjs --config --live
node cli.cjs --codex --live
node cli.cjs --dsh --live
node cli.cjs --scan
node cli.cjs --desktop
```

| 宿主 | 操作 |
| --- | --- |
| Alma 和通用 MCP 客户端 | 合并 `--config` 打印的 JSON。要保存最新一次分工的本地页面可使用 `--config --live --board` |
| Codex | 将 `--codex` 生成的 TOML 放入该用户的 Codex MCP 配置，重新加载后启用 routelab。[官方配置文档](https://developers.openai.com/codex/mcp/) |
| DeepSeek Harness | 用 `--dsh` 生成 Cordis 组件行，加入所选 profile 的 MCP 客户端配置。[官方客户端说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md) |
| 其他 Agent | 使用标准 MCP stdio。命令是 Node 的绝对路径，参数为 mcp.cjs 的绝对路径及 `--live`。未接 MCP 时可直接调用 cli.cjs |

默认检查固定命令、Ollama 和 LM Studio 的本机端口。v0.5.0 起只在指定 `--alma` 时读取 Alma 模型与本月统计。已有用户如需保留这项读取，可用 `node cli.cjs --config --live --alma --board` 打印新配置自行核对。会启动 Codex 和 agy 的只读查询，可能访问对应厂商服务。它不会遍历硬盘、导出对话或提取其他应用密钥。仅在信任本机 PATH 和对应工具时启用。命令存在不代表已登录，模型目录也不等于本地已下载权重。

- Codex 使用 [App Server](https://developers.openai.com/codex/app-server/) 的模型、额度、用量接口。仅自动采用已验证的 300 和 10080 分钟窗口，缺少数据、过期或不支持的组合不派单。
- Antigravity 优先用 [agy usage](https://antigravity.google/docs/cli/commands/usage/)，兼容的旧版本可走 `-p /usage --output-format json`。默认选择 Gemini 共享组。有单独双窗口的合作组独立参与人工规划。可用环境变量 `ROUTELAB_AGY_GROUP` 精确选择一个其他组。遇到多个未匹配的组时暂停。
- DeepSeek 只在进程环境提供 `DEEPSEEK_API_KEY` 时访问官方 [余额接口](https://api-docs.deepseek.com/api/get-user-balance/) 和模型列表。不接受由模型传入密钥。本版按人民币金额比较，向下取整到分，按账户余额和项目上限取小值。没有独立密钥时，Alma 的月度 Token 只能反映该宿主的历史用量。

## 分层与隐私

- `fast`、`standard`、`deep` 是推荐档位。CLI 的已探测模型、桌面端建议与实际授权分开。Antigravity 的独立合作组须有独立双窗口，Team 或 PAYG 不套用个人窗口。套餐或登录身份未知时请核对两端账号。
- Ollama 和 LM Studio 的目录来自回环地址。本地池没有云端窗口。任务可选 `privacy: "local_only"`，限制沿依赖传播，无本地候选就暂停。敏感任务从离线页面录入，不要先发给云端主模型。配置文件可以在调度台导入，时效提示不主动联网。
- [规则与 v2 角色映射](调度规则说明.md)说明了如何在保持旧配置可读的前提下添加角色。界面可切换深色和英语主控，部分说明保留中文。

## 两分钟演示

以下基于三模型版、初始分工及均衡策略。右上角「重置」会清除该页面已保存的演示记录。

1. 选择「混合项目」和「日常开发」。按钮文案是简单前端任务，初选 DeepSeek。并发库存一致性是复杂后端任务，初选 Codex。订单单元测试按常规编码处理。点行末 ⓘ 查看命中词、能力、成本和被过滤原因。
2. 选「API 仅剩几分」。剩余 ¥0.05 仍能支付文案的 ¥0.02，预计 ¥0.09 的测试改交 Codex。选「API 耗尽」后点「对比固定分工」，固定方案只能分配两项，自动方案可以分配三项。
3. 选「简单项目」和「API 仅剩几分」。三项正好 ¥0.05。点击「模拟执行一轮」，历史记录保留刚才的 DeepSeek 分配，列表已重算下一轮，改由两个订阅承接。可撤销上一轮。另试「API 消耗过快」，该信号会主动限制 API。
4. 选「月末临期」。三项简单工作均改给 Codex。把时钟步长改为 6 小时，点「推进时间」，模拟月额度重置后重新选择 DeepSeek。自动推进每 3 秒走一个步长，弹窗或页面隐藏时暂停。时钟本身不扣量。
5. 选「复杂项目」和「双订阅耗尽」。两项低于目标分，显示需复核。切到「全部耗尽」，所有任务暂停。「单个小任务」只生成一项。

### 修改输入

- 需求可用分号或换行隔开，点击「分析并拆分」或按 Ctrl+Enter。小任务按需选角色，宽泛的整站需求可能生成三项草稿。点击任务文字编辑内容、依赖和 Token。预计用量留空会自动估算，手动填写时须为 1 至 1,000,000 的整数。行内修改角色、难度。一次最多 6 项。
- 项目难度是最终子任务难度的最高等级。指定项目难度会覆盖所有选择「自动」的子任务。子任务单独指定的等级优先。再次分析会替换原拆分。依赖可引用任意其他编号，拒绝循环，前序暂停时后续也暂停，真实完成情况尚未跟踪。
- 点角色名可调整按能力分排序的候选，0 分表示禁止。角色下拉框设置首选，锁定后严格遵守。关闭自动调度后所有任务只能使用首选。切换模板会重设首选并解除锁定。
- 资源卡可以设置启用开关、余量、重置倒计时、累计 Token 和模拟价格。场景仅重置三个内置资源的模拟用量与时钟，保留启用状态、策略、角色、能力分、API 总预算、费率和模型档位。自定义资源不随内置场景重置。最多增加三个模型。
- API 卡在提供 `pricing` 时分别显示每百万 Token 的缓存命中、未命中和输出价格。当前试算按约 75% 未命中输入和 25% 输出估算。本地池卡可直接启停参与试算，不会启动或关闭本机服务。
- 插件配置含 `pricing`、`tiers`、`rules`、扩展角色或本地池时，整份导入仅在当前页面生效，页面会持续提示。切换场景保留这些字段。要在下次使用，请点「导出插件配置」并自行保管文件。浏览器原有偏好保持不变。
- 页面只在内存中保留项目和模拟记录，仅将偏好存到浏览器。旧版数据未自动删除，可在浏览器中清除。执行后修改环境或刷新会失去上一轮的快捷撤销。
- 「外部助手分析」支持手动复制提示词、粘贴 JSON、检查后采用。请先移除敏感信息。外部服务按其规则计费。页面本身没有网络请求，不需要平台密钥。

## 接入当前会话的模型

宿主负责选择模型和发起工具调用。建议在支持工具的对话中启用本地 MCP 服务，保留原有认证方式。可以在 [Alma 的 MCP 设置](https://alma.now/docs/settings/mcp)中手动添加服务。具体模型能否调用取决于所用客户端与模型配置。[DeepSeek 工具调用文档](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/)说明了客户端执行工具的方式。这里没有验证 DeepSeek 官方聊天网页或手机应用可安装本地插件。

运行以下任一命令打印带有本机绝对路径的配置片段。将 `routelab` 项合入宿主已有配置，或在图形界面使用输出的 command 及 args。现有服务可以保留。

```powershell
node cli.cjs --config --demo
node cli.cjs --config
node cli.cjs --config --profile "./routelab.profile.json"
```

| 启动方式 | 资源来源 |
| --- | --- |
| `--demo` | 内置三模型和模拟余量，适合首次体验 |
| 不加参数或 `--live` | 启动即采集，按需刷新。无项目配置时不使用余额未知的 API |
| `--live --profile 文件路径` | 实测窗口与用户偏好结合。同时指定 `--alma` 且 Alma 配有 DeepSeek 时，若未提供独立密钥，可用明确设置的项目预算试算，结果标示余额未知 |
| `--verified-only` | 排除自定义模拟上限，只让已核实资源参与规划，可结合 `--profile` 使用 |
| `--profile 文件路径` | 使用「导出插件配置」下载的 JSON。将示例路径改为实际配置文件路径，CLI 生成配置时会转换为绝对路径。每次规划或重算都会重新读取文件，错误时停止规划 |

离线演示和本机采集互斥。配置快照包含首选、能力分、估计用量参数和模拟余量，不包含项目正文、拆分内容或历史记录。页面改动后须把新快照保存到同一路径，插件才会读到新值。没有安装后台服务，也没有监控账号。自动识别只能覆盖当前进程 PATH 中的已知命令，部分图形应用需要手动添加。同一池内切换档位共用一份预算，身份未核实的自定义入口无法自动合并。

对宿主模型可以这样说

> 请把“改购物车按钮文字，设计并发下单的库存扣减逻辑，补订单测试”按实际工作拆分，分别判断难度和角色，调用 routelab_plan。按序号说明初选、最后分配和原因，保留 planId。只预览，不执行。

工具的输入示例也可用于页面的「外部助手分析」。

```json
{
  "tasks": [
    {"text":"改购物车按钮文字","role":"前端与交互","level":"简单","why":"只改文字","after":[]},
    {"text":"设计库存扣减逻辑","role":"后端与数据","level":"复杂","why":"同时下单需防止超卖","after":[]},
    {"text":"补订单测试","role":"测试与排错","level":"常规","why":"覆盖既定业务规则","after":[2]}
  ],
  "question":"取消订单时是否立即释放预留库存？"
}
```

- `routelab_plan` 的输入只允许子任务、角色、难度、判断依据、隐私、依赖和待确认问题。受控模式额外接收白名单格式。返回任务编号、初选、分配、复核、模拟 API 分币和 planId。模型没有设置预算、修改配置或执行命令的工具。
- `routelab_replan` 只接收 `{"planId":"上次返回的编号"}`。进程内最多缓存 16 份任务结构。仅启用快照时可在重启后恢复最近一份。缓存省去了再次分析，宿主侧对话或工具调用仍可能计费。插件无需另配模型密钥。
- 本机模式另提供 `routelab_status`，参数 `{"refresh":true}` 可跳过 60 秒读数缓存。越过重置点会提前失效。插件默认不写分工快照。若需要持续自动调整，打开演示页模拟推进时钟。MCP 模式由宿主发起重算，没有常驻轮询。规划工具的 `executed` 恒为 false。执行工具只在实际落盘后标记为 true。
- 单独试命令可运行 `"改按钮文案；设计并发库存控制" | node cli.cjs --demo`。去掉 `--demo` 按本机检测结果试算。`node cli.cjs --scan` 输出本地采集 JSON。

### 可选的本地分工快照

在 MCP 启动参数的资源选项前加 `--board`，例如 `node mcp.cjs --board --live --profile "./routelab.profile.json"`。也可以用 `node cli.cjs --config --board --demo` 生成配置片段。启用后两项工具会额外更新项目目录内的 `Alma分工台.local.html`，沿用旧文件名，`--board` 本身不启用 Alma 探测。页面保留最近一份分工，重启可恢复这一份计划的编号。对话与页面使用同一个本地调度器。请勿将包含项目描述的本机快照公开。

- 快照用任务编号、脱敏约束和原终局分工替代正文、分析理由和澄清问题原文。只保留待澄清标志。文件仍含资源信息，请勿公开。再次生成时覆盖。重启只恢复可复算的结构化分工，不能凭快照执行。
- 未启用 `--board` 时保持原来的只读模式。启用此模式需要同时保留 `preview.cjs`、`build.cjs`、页面源文件与路由模块。使用 [Alma 的工具输出设置](https://alma.now/docs/settings/mcp)中定义的 `exact` 标记保留结构化回执。

## 作为 AutoLoop 的规划插件

按 [Agent Autoloop 插件约定](https://github.com/KKKKhazix/agent-autoloop/blob/main/docs/plugins.md)实现 `command` 和 `read`。宿主把一轮工作派给本插件，插件返回分配摘要和逐项原因。它不会再次向 AutoLoop 派单，避免循环触发，也不会自动启动 Codex 等执行器。

需要启用时，可将 `agent.ts`、`cli.cjs`、`bridge.cjs`、`router.js`、`telemetry.cjs`、`probes.cjs`、`package.json` 一起放进独立的 `plugins/routelab/` 目录。若将本目录单独作为 Git 仓库发布，可用 `routelab` 作为仓库名。以下片段供在隔离的规则草稿中合并，worker 应使用本机已注册的名字。

```json
{
  "agents": {
    "planner": {"name":"RouteLab","worker":"my-computer","use":"routelab","access":"read"}
  }
}
```

在一条测试规则中设置 `"to": "planner"`，并把 prompt 设为单独一行 `ROUTELAB 修改前端文案；设计并发控制`，或设为 `ROUTELAB @event` 读取当轮 context.json 的事件摘要，缺失时用 subject。固定需求上限 1800 字。默认按本机命令预演，也可以在工作进程的环境变量 `ROUTELAB_PROFILE` 指定用户导出的资源配置路径。配置了文件时用 `ROUTELAB_LIVE=1` 启用采集。先用 `agent-autoloop check 规则草稿路径` 校验，勿覆盖原有规则。真实规则的通知行为由宿主配置决定。

## 构建与测试

```powershell
node build.cjs
node build.cjs --check
node bench/check.cjs
node bench/contract.cjs
node bench/measure.cjs
```

- `router.js` 实现任务拆解、能力分配、组合调度和模拟扣减。`app.js`、`index.html` 和 `style.css` 实现页面。修改后重新构建单文件。`bridge.cjs` 负责本机命令检测、配置校验和只读输出。
- `node bench/measure.cjs` 验证历史静态结果，并分别计时静态、批内边际与反向依赖场景。维护者发布前用 `node bench/measure.cjs --write` 在本机刷新带版本号的 `bench/results.json`。CI 默认只打印结果。稳定版本的 `bench/check.cjs` 同时核对当前版本的基准、变更记录、验证报告与交接清单。改动版本号时，请先刷新基准和对应标题。
- `test.cjs` 覆盖 11 个场景、27 种首选组合、难度与依赖、锁定与降级、MCP 约束和 3,000 组随机检查。
- `node bench/workers.cjs` 使用模拟子进程和内存响应验证适配器。`node bench/execution.cjs` 覆盖升档、改派、用量、超时及迟到回执。`node bench/contract.cjs` 用独立的标准输入输出客户端核对相同的进度字段。
- `integration.cjs` 使用临时配置启动本地 MCP 子进程，验证同一 planId 复算，并测试 AutoLoop 适配器。可额外传入已安装的、可信的 AutoLoop app 源码目录作为参数，以隔离模式测试其加载器、提示构造和回执解析。无需实际启动模型。
- GitHub 分享时只打包本目录的通用代码、文档与演示页面。本机匹配页、机器路径配置、导出的资源快照、账号资料和个人数据不应放进公开包。
