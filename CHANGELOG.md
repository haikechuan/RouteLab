# 版本记录与回档

## v1.3.2 · 主脑闭环、自动续轮与实测体验修复（2026-12-31）

- **主脑闭环契约与状态指引**：补全 MCP `initialize.instructions`、`routelab_plan`/`routelab_progress` 工具描述、`调度规则说明.md`《主脑职责》与 `HARNESS.md`《主脑闭环》；`job-lifecycle.cjs` 输出机器可读 `nextStep`（8 态）、`nextStepText`、`failStreak`、`taskFailStreak` 与跨轮 `artifacts`（优先读取持久化的 `taskStates`），`status()` 注入 `outputDir`，未确认计划查询 `routelab_progress` 返回 `await_user_confirm`；实验台任务卡新增产物路径列表展示。
- **实验台受控自动续轮（`autoContinue`）**：确认与追加授权弹窗新增默认关闭的独立复选框（经 `/operator` 顶层可选布尔字段提交，不混入 `consentOptions` / `strictGrant`，严禁 MCP 与 `/host` 传入）；同进程多轮由内存表 `operatorAutoContinue` 授权，遇 `reconciliation_required`、`decision.grant`、`exhausted`、`maxRounds`、共享预算归零、无合规候选或冷重启恢复（`adopt`）一律硬停。
- **首次使用体验与实测可靠性修复（D1–D6 / C1–C10 / F1）**：优先展示宿主计划并将草稿编辑器隔离到离线回放模式；修复含 `user_consent` 决策时工作台渲染空白；`format_error` 同轮重试保留用户 `userOverride` 并加入词法级字面 `\n` 修复与防双重转义提示；探活阶段提前识别原生模块 ABI 不匹配；阻止含未结清 `unknown` 用量的计划被撤下、支持预算条独立核对与脱敏诊断参考、持久化 `dismissed` 防止重启复活；支持思维深度（`effort`）覆盖、显式上限调整、15 分钟计划续期、固定端口与启动 Node/ABI 日志。
- **回归测试**：新增 `test/first-use-ux.e2e.cjs`、`test/host-workbench.e2e.cjs`、`test/live-issues-regression.test.cjs` 与 `test/host-closed-loop.test.cjs`。
- 升级时先停止旧服务，保留数据目录并更新宿主程序路径；可直接从 v1.3.1 平滑升级。

## v1.3.1 · 订阅学习池量与 API 纯预算池（2026-12-29）

- 订阅池（Codex / Antigravity / Claude Code）去掉本地写死的默认 `80,000 Token / 4 次` 上限，主闸门仍以 5 小时与周剩余百分比及保护红线为准。
- 订阅池消耗换算与容量展示改为基于账本 `quota_sample` 的实测学习值（按 `pool|family` 取最近最多 7 条孤立样本的截尾中位数，按 `100 / pctPer10k × 10000` 反推窗口大概池量）；单窗口累计至少 3 条有效样本后启用，不足 3 条时侧栏显示「估算中（n 个样本）」并沿用默认换算。
- API 账本池（DeepSeek Harness / MiniMax Code 等）改为纯 Token 预算池：取消 5 小时窗口与调用次数上限，额度池对话框修改池容量即时生效，兼容旧账本回放（忽略历史窗口锁死）。
- 额度池对话框和侧栏同时展示池容量与已用/剩余 Token 的官方牌价预估金额区间（80% 输入 / 20% 输出、USD→CNY 7.2，仅供参考）。
- 升级时先停止旧服务，保留数据目录并更新宿主中的程序路径；可直接从 v1.3.0 平滑升级。

## v1.3.0 · 额度恢复与多轮队列（2026-12-29）

- 快速计划遇到额度耗尽时先处理其他可执行的独立任务。轮末显示待处理项和原因。额度恢复后刷新实验台，或选择有额度的模型，再手动开始下一轮。
- 重启后用同一数据目录恢复计划。已确认的产物通过哈希校验后保留，缺失或被改动的文件重新进入待处理队列。用量未知时先对账，避免重复派单。
- 修复额度恢复后仍无法续跑的问题。保留原始账本，消耗率统计排除不足 500 Token 的样本和达到记录上限的窗口读数。每个池与模型族的两个窗口各自积累至少 3 条有效样本后才采用实测估算。
- 修复尾部任务未分配模型时错误提示默认池耗尽的问题。实验台支持预设任务分支、按任务调整模型、查看旧模型选项和更快的计划编辑。
- Windows x64 完整包内含 Node.js 和对应许可。跨平台包需 Node.js 24 或更新版本，均无需安装 npm 依赖。
- GitHub Actions 中限制测试文件并发数，并单独为 Chrome 首次启动设置超时，避免冷启动拖慢时误报页面测试失败。
- 升级时先停止旧服务，保留数据目录并更新宿主中的程序路径。回退至 v1.2.1 前先完成当前多轮计划并备份数据目录，旧版本不支持多轮续跑。

## v1.2.1 · 确认指引

- `routelab_plan` 在受控模式下返回 `userAction`，说明如何打开实验台、找到计划并在有效期内确认。同步更新宿主提示和仅规划模式说明。

## v1.2.0 · 终局一致、会话隔离与真机签收

- 统一 MCP、审批队列和离线分工页面的终局决定。复算保留能力、隐私、风险和前置依赖约束。旧快照须重新规划。
- 将发现情况、登录证据、模型准入、预算与读数时效分别展示，并修复成功返回帮助文案中包含 `login` / `Sign in` 时误判为 `login_required` 的探活缺陷。连接首次成功打开协同或提交快速计划后锁定模式。
- 协同预算提示区分单波调用次数、Token 缺口和相关共享组冻结。
- 草稿修改会使预览失效，重新拆分前允许保留手调内容。新增只读自检、反馈空状态、回放警示和窗口恢复。
- 在 Windows x64 完成 Node 24/26 双运行时 159 项离线回归，并在 Node 26 独立目录完成 `agy`、`dsh`、`mcode` 三池最小额度人工审批签收，脱敏记录见 [验证报告](验证报告.md)。
- 回退时一起还原服务代码、浏览器脚本、样式和单文件页面。保留账本、原始产物、注册表与用户配置。

## v1.1.1 · 队列生命周期

拆分运行、等待确认与终态。队列移除和过期只取消仍可取消的任务，已结束的计划在有效期内可按原连接查询。

## v1.1.0 · 调度、预算与本地反馈

- 调度只在计费方式和基准口径可比时判断支配，保留回退候选。超过 400k 上下文需要明确授权，授权后仍受模型物理窗口限制。
- 升级报价、预算预留和结算增加守恒校验。模型毕业后仍须满足风险门限。
- 增加本机使用摘要和可选详报。默认隐藏精确用量，配额按窗口独立判断样本量。保存时校验已审阅内容，阻止向工作区导出。
- 更新 DeepSeek Harness 客户端的通信测试，覆盖规划和重新规划。

## v1.0.0

- **实测资料脱敏**。公开报告省略账户额度、重置时间和逐次用量。注册表保留统一的验证范围，账本适配器按模型核对公开复验结果。早期回放改用合成样本，参见 [验证记录](验证报告.md)。

- **Wave 1 · 单核调度收敛与安全硬锁**（`v1.0.0-w1`）：抽离共享候选解析核与两阶段硬门槛过滤/校准能力排序（`effectiveAbility()`），输出不可拆分原子元组 `{ poolId, adapterId, modelId, effort }` 并切换为跨池 v2 联合求解；封死 v2 拒单后回退 v1 与 `default` 占位模型逻辑，无合法候选统一返回 `HOLD_AND_ESCALATE`；移除池名硬编码动态纳管 `agyPartner` 20% 保护红线；补齐 L1 四钩子上下文与 `runId` 隔离；建立红牌最低严重等级下限（`unsafe_write` 等强制下限 `blocker`）。
- **Wave 2 · 注册表隔离、严格探活与账本反馈闭环**：实现 `registryId` 快照归属校验、毫秒时间戳+递增序号防撞、并发互斥锁与 `--dry-run` 冲突拒绝及非零失败退出码；收紧 `verify_model_1shot`（`strict-1shot-v2` 精确回显、`outputTokens <= 128`、阻断跨池/厂商/适配器错配与模型替换）；支持 `mcode`/`dsh` 动态目录与 `pendingEvaluation` 持久化；将 `qoder`/`opencode` 强制锁定为 `probe_only`；实现金丝雀按 `callId` 去重、独立计数器与连续 2 次 `adapter_fault` 自动熔断，并增加账本 `40,000` 条事件告警日志；完成全部 **13/13** active 模型（9/9 非 Codex + 4/4 Codex 补测）的 `strict-1shot-v2` 真机复验并输出 [reports/wave2-13models-reverify.json](reports/wave2-13models-reverify.json)。
- **Wave 3 · 工作流预算前瞻、容量对齐与核心省 Token 链路接线**：接入工作流启动与每阶段前瞻预算硬拦截（`#09`，首轮最少 6 次及三档 Token 区间）；统一上游单候选文件 `40,000` 字节硬上限与 `PAYLOAD_BUDGET_EXCEEDED` 错误码（`#15`），补齐英文高风险词表（`#18`）；统一接入五维成本估算与五维记忆写入；正式接线 `applyOutputGovernance()` 与错误四分法；启用增量返工上下文、`summarizeRoundClosure()` 与调度理由展示；在启动阶段加载并校验 `ROUTELAB_MODEL_PROFILE`，消除残留幽灵入口。
- **Wave 4** 修复账本故障类型校验，加入全生命周期离线回归，更新性能基准和平台验证记录。

## v0.9.2

- **Routing Kernel v2.0 · Phase 1（纯事实注册表与 Bellman ECP 求解）**：新增 `model-registry.json`（`schemaVersion: 2`，5 大家族纯客观事实，禁止主观 `roleScores`）、四重准入筛选器 `model-filter.cjs`（Gate 1 协议三件套 / Gate 2 退役与 `orchestrator` 非原子拦截 / Gate 3 能力槽位下限 / Gate 4 严格同池同槽位 `standby_dominated` 与降级自动晋升）；在浏览器安全纯函数 `router.js` 中新增需求侧风险防呆 `classifyTaskRisk`、无重复计费单步 Bellman ECP × 易逝配额影子价格 `shadowPriceOf`（含 DeepSeek 峰谷倍率与 `reset: null` 中性兜底）及波次逆序预留 `solveWaveV2`，同步重建单文件 `模型调度台.html` 并完成 `agyPartner` 独立预算组接线。
- **Routing Kernel v2.0 · Phase 2（抗噪账本、衰退熔断与只读事实提案）**：在 `ledger.cjs` 新增 v1–v8 兼容哈希链事件 `quality_feedback`（仅接收明确 `p2_review` / `p3_acceptance` / `explicit_quality` 信号）与 `quota_sample`（仅接收孤立未跨重置样本），聚合 3 统计族难度标准化残差 `abilityResiduals`（防辛普森悖论，$w = \min(0.40, n/(n+6))$）、7 样本截断中位数 `quotaBurnMedians`（抗外部并发噪声）与衰退熔断器 `driftBreaker`（近 8 次残差 `< -0.18` 标 `degraded` 降权 24h 并自动晋升 `standby_dominated`）；新增单调级联升级 `escalateCandidateV2`（最多 2 次、`passProb >= +0.08` 跃迁、精简错误摘要 ≤ 480 字）及 `validId` `:[1-3]$` 扩展；新增操作端专用 `registry-ops.cjs` 与 MCP/CLI 只读事实提案 Diff 审批、常量时间 `confirmDiff` 校验与字节级回滚快照协议（保持默认 MCP 工具数量 3 / 2 / 6 不变）。
- **联调缺陷修复与路由调优**：修复 `workflow.cjs` / `execution.cjs` 审校模板文案混入 `classifyTaskRisk` 导致普通 `plan_review` 误升格双旗舰的问题；收窄 `implementation` / `acceptance` 阶段 `blocking` 判定至高风险、`hard` 或 `minimum === 90` 审校场景，避免普通单文件实现误派高耗时旗舰档；在 `telemetry.cjs` 将 `deepseek-harness` 纳入已知 CLI 别名。
- **Routing Kernel v2.0 · Phase 3（MiniMax Code `mcode` 沙箱适配器与 1M 守卫）**：在 `adapters.cjs` 新增 `mcodeTokens()`（对齐 `usageTotalIncludesCacheRead: true` 暖缓存拆分口径）与 `mcode` 适配器注册（`exec --input - --mode lightweight --no-ptc --max-steps 1 --output-format stream-json --output-schema answer.json --model <provider>/<model>`，默认 Session `providerId` 经真机实测修正为 `minimax`，支持 `stream-json` 与 `json` 双解码、`usageIncomplete` / `unavailable` 强制置空防误入账）；在 `probes.cjs` 注入 `MCODE_DISABLE_TELEMETRY=1` 并允许 `MINIMAX_DATA_DIR`；在 `workers.cjs` 扩展 `exec.completed` 错误提取与 `account_on_hold` 分类；在 `telemetry.cjs` 新增 `readMcode()` 与 `ROUTELAB_MCODE_LOGIN_CONFIRMED=1` 操作人确认门禁；在 `model-filter.cjs`、`execution.cjs`、`router.js`、`model-profiles.json`、`app.js`、`local.js`、`local-server.cjs` 与 `模型调度台.html` 完成接线，并在 `model-registry.json` 补齐 `MiniMax-M3` 的 `contextWindowWarningAt: 1000000` 防止 600K 上下文绕过 1M 溢价守卫。
- **验证与已知限制**：`node build.cjs --check`、`node bench/check.cjs` 31/31、全部 `bench/p0/p1/p2-*.cjs` 13/13 与 Go/No-Go 自动检查全绿；本机只读 `node cli.cjs --scan` 耗时 `5,619ms`，实测识别 `MiniMax Code`（`version: "0.9.2"`, `cliReady: true`, `protocolCheck` 3/3 true, 未设置确认环境变量时保持 `state: "login"`）。5 轮受控人工审批真机联调（`run1`–`run5`，`live_human_gated`）完成联调与回执核验，`run4` 达成零返工跨 CLI `P1 → P4 completed` 终态闭环（6/6 `confirmed`、隔离自测 `PASS 12/12`）。`mcode` 亦已完成受控真机核验（Run 1 暴露默认 `minimax_api/` 前缀错误并验证诊断落盘与 `unknown_frozen` 熔断；修正为 `minimax/` 后 Run 2 达成 `completed`、`official_receipt`、`stream.usageSource: "completed_responses"`、产物隔离测试 8/8 通过与干净账本结算）。Phase 4 `run5`（`agy + codex`）完成 6/6 `confirmed` / `official_receipt`（`unknown: 0`，`gpt-6.2-sol low -> high` + `gemini-helium-high`，P2 R2 双池均达成 `overReservation: 0`，两轮审校均诚实拦截真实边界缺陷止于 `round_limit`，`recovery.cjs` 核查无未结或冻结项）。

## v0.9.1

- 抽取编排器无关的 L1 三钩子路由内核（`routing-kernel.cjs`：`advise` / `reserve & settle` / `recordQualityFeedback`），与 L2 参考编排器完全解耦，旧导出函数保留薄兼容门面，维持零外部依赖。补充 L1 标准契约文档（`docs/routing-kernel-contract.md`）与零依赖可运行 L3 参考示例（`examples/l3-orchestrator-example.cjs`）。
- 加固共享账务与安全隔离：建立三层资源身份（`adapterId`/`poolId`/`budgetGroupId`）、可空双维共享预算组与 `unknown_frozen` 组内同步熔断；引入 `usageSource` 四级分级净化学习样本；强制 `callId` 幂等、安全整数校验与 `Map` 防原型键污染；物理隔离 `hostToken` 与 `operatorApprovalToken`（跨权返回 `403`），区分 `live_human_gated` / `replay_benchmark` 双运行模式，提供独立人工审批 CLI（`approve.cjs`）及候选产物隔离落盘。
- 增强降 Token 与保质调度：支持 `explicit_stages` / `envelope_watermark` 双视野及 `{ calls, tokens }` 双维前瞻预留与三态准入；保留五维 `memory5d` EWMA 代价预估（自动透传角色、模型、难度、推理档位与输入/输出拆分）及三条确定性保质升级规则；在 `adapters.cjs` 显式声明 `paramCapabilities`（`native_param` / `prompt_guard`），区分截断与质量失败并落地增量上下文组装。
- 修复审校门禁、诊断与双适配器暖缓存回执解析：切割 P2 方案审校与 P3 实现验收边界并引入三级缺陷分类；收紧 `quality.cjs` 审校提示词以消除“不适用”占位红牌误杀，并在 `parseReview()` 支持单层 `{ content }` 包裹解包（兼容双轮输出结构而不影响既有产物接口）；针对 DeepSeek Harness 与 Antigravity 的暖缓存拆分口径，分别新增 `dshTokens()` 与 `agyTokens()` 双口径归一化（同时提取 `thinking_tokens` 为 `reasoning` 并禁用隐式 `llm-retry`），接线脱敏诊断包原子落盘（`docs/dsh-usage-root-cause.md`）。
- 验证与已知限制：离线构建校验、既有 31 项回归、12 项新增专项测试、Go/No-Go 自动检查及 L3 参考示例全部通过。`bench/replay-compare.cjs` 使用合成用量检验完成率、沉没成本和预估误差，并核对缺陷拦截率。受控人工审批联调已完成 P1 独立提案、P2 双核审校通过与方案拍板、P3 跨池独立验收打回、预算感知自动改派返工、行数约束收敛及同池全新上下文复核验证，暖缓存双口径修复上线后连续多轮实现零 `unknown_frozen`、零 `invalid_report`；待维护者确认合并与标签发布、可选 P4 终态样本及跨 CLI 补测。

## v0.9.0 协同工作流基础（并入 v0.9.1）

- 协同工作流沿用跨进程账本和分池窗口。并发前联合预检，回执全部结算后再推进。未知用量停等核对。
- 方案双审和候选验收分开。采用五项选型证据、结构化打回意见、两轮上限和独立确认。版本、证据或风险变化须重新核对。
- 通过本机网关接入 MCP 和逐行 JSON 宿主。宿主提交材料，操作人控制每轮派单、方案拍板、核验和移交。单独运行的只读入口保持原状。
- 离线回归涵盖版本替换、补证、票据重放、跨会话拒绝和合成回执。每轮实现限一个候选文件，来源与测试结果由人复核。尚未开展本轮真实派单。

## v0.8.0-beta.1 公测候选

[发布说明](RELEASE-v0.8.0-beta.1.md) · [验证报告](验证报告.md) · [升级与账本](LEDGER.md)

- 同一数据目录支持在分池独立窗口上叠加跨计划次数与 Token 总额。两项独立可选，预留时再次检查，控制台和 MCP 状态并列显示。
- 受控执行按适配器启动输入、上游文本和预计输出逐项预留，在前置文件生成后重算。保留同窗实耗下限和跨窗记忆。
- 独立实验台完成联调，验证 DSH → Codex 接力及单池授权后取消。总额和启动估值收口后仅用隔离测试验证。24 项检查与 4,000 组静态对照通过。

### 七角色分工

- 内置角色扩展至七个，前三个 ID 保持原序。新增架构、审查、测试和文档，适配器、界面、模板、MCP 与调度共用角色定义。常规估值和预置分数可自定义。
- v1/v2 三角色配置与离线浏览器偏好自动补齐，兼容旧中文名称及三维适配器。旧自定义角色按 ID 保留。每轮仍限六个任务。
- 多 Agent 协同审校和双关门禁仅列入 v0.9.0 规划，尚未启用。

### 多 Agent 受控执行与适配器

- 风险审批绑定计划、决策轮次、任务、尝试、池和预留范围。旧的布尔放行参数停用。等待审批时可以取消，禁止覆盖执行中的计划。
- 保留未知用量并停止本轮派单。区分欠费、限流、鉴权和网络错误。Windows 系统工具和执行器共用过滤后的环境。
- 分池上限写入预留事件。同窗只收紧，按池重置冷启动下限。展示、预留和边界判断共用同一预估。
- 将 DSH 登录确认与余额 Key 绑定分开。账户切换需要人工复核。新增账本字段不适合与旧版共写。
- 通过统一适配器接入 DeepSeek Harness。保留旧版 DeepSeek API 兼容入口，默认关闭。

## 历史版本

RouteLab 的 Git 历史从现存的 v0.2.0 压缩包开始。初次提交时间是归档导入时间。

| 标签 | 可复现的变化 | 适合查看 |
| --- | --- | --- |
| v0.2.0 | 由当时保留的 18 个发布文件恢复，内置离线演示、组合穷举、MCP 分工与重算、AutoLoop 规划 | 原始调度策略和界面 |
| v0.2.1 | 逐项最优可行时直接返回，冲突时用分支限界。保留旧求解器和随机差分测试 | 性能对比和算法回退 |
| v0.3.0-rc.1 | 增加真实额度与模型目录采集、快照恢复、分组和缓存，加入多宿主测试 | 本机接入的实现 |
| v0.3.0 | 发布接入指南、基准结果和验证报告，完成 Alma 实测与跨宿主复核 | 双窗口正式版 |
| v0.3.1 | 固定跨系统换行规则，校验从 Git bundle 恢复后的页面构建。 | 跨平台构建 |
| v0.3.2 | 独立检查 Codex 五小时窗口，加入 1% 收尾标准和下窗口清单。 | 开发交接 |
| v0.3.3 | 统一探测入口，修复窗口判定、缓存、参数、重算和快照，新增离线构建校验与三系统 CI。 | 只读规划与兼容性 |
| v0.4.0-rc.1 | 分开计费池与模型档位，加入批内边际成本、任意无环依赖、仅限本地和角色映射。 | 双层路由基线 |
| v0.4.0-rc.2 | 增加一次性确认、串行执行、额度反馈、重排和取消，默认不开启。 | 隔离验证通过，真实宿主执行待测 |
| v0.4.0 | 在 Alma 完成双执行器实测，修复慢速查询、预览候选差异、结构化脚本包装与改派归因。 | 受控执行正式版 |
| v0.4.1 | 修复长轮询阻塞、过期重批、角色与档位、订阅组、依赖编号和批内报价顺序。 | 控制通道和确定性调度 |
| v0.5.0 | 标准 MCP stdio 接入、可选 Alma 用量、额度与 CLI 目录隔离、独立客户端自检。 | 通用宿主接入与迁移 |
| v0.6.0 | 用量状态、独立探测耗时、同参数重试保护、费率与本地池控制。 | 执行记账和异常收尾 |

### v0.7.0-beta.1 本机实验台、统一网关与共享账本

[公测发布说明](RELEASE-v0.7.0-beta.1.md) · [核验记录](验证报告.md)

- 同一服务接收 MCP stdio 与 JSON 标准输入。外部客户端不能修改额度、指定任意命令或批准执行。新增本机操作页及独立审批。
- 共享账本使用顺序事件、原子预留、幂等结算及异常恢复。重新读取用量后重排后续任务，未知回执保留预留。
- 同一窗口内，同池且原始估值相同的后续任务按已确认实耗抬高预留下限。仅在 CLI 明确支持时为 xhigh 型号配套传入推理强度。固定文件组合写入与功能验收分别标记。
- 新用户默认使用个人目录下的 `.routelab`。兼容已有 Windows 账本，支持 `ROUTELAB_HOME` 指定路径。详见[账本说明](LEDGER.md)。
- 许可改为 [MITNC-1.0 (MIT + NO CLAUDE)](LICENSE) 源码可用协议。
- 受控分工预览和执行共用调用次数、Token 与 API 费用检查，区分预计费用和预留金额。收到回执后按实际依赖内容重新规划。
- 支持的 Antigravity CLI 优先读取 `agy usage --json`，按组区分五小时和每周额度，拒绝把次数解释为百分比。
- 已知限制包括宿主 Shell 权限需要独立隔离，首次调用的 Token 预估可能偏低。构建检查、完整回归与 4,000 组历史静态对照通过。

### v0.6.0 执行记账与验证范围

- 执行回执增加 `usageStatus`、`scanMs` 和推理 Token 明细。进度返回 `unaccountedCalls`、`confirmedTokens` 和 `initialScanMs`。有未知调用时总量可以为空，按量调用不明时费用估计也可以为空。[宿主接入契约](HARNESS.md)说明了兼容方式。
- 用量未确认时停止派单，保留已完成文件。格式异常重试前核对模型和强度。重复终帧、迟到结果和重复启动不会重复写入。修复子进程启动失败的监听清理和临时文件残留。
- 切换预设保留阶梯费率，零需求不再产生非法分数，所有计划都带有 `order`。支持 `hr`、`hrs` 和逗号分隔的重置时间。修正英语短语、Token 整数校验、本地池开关和高级配置保存提示。
- 构建、隔离执行、独立 MCP 客户端、只读宿主、离线浏览器及 4,000 组历史静态对照均通过。未发起付费请求，未验证真实 API 结算，也未实现跨进程共享预留。见[工程记录](验证报告.md)。

### v0.5.0 验证范围

通过独立 stdio 契约测试、本机三个只读客户端或加载器、三档浏览器宽度和完整工程回归。需要 Alma 模型与月度用量的旧配置请显式加 `--alma`。`--board` 继续写入原路径。默认不执行，不同进程之间仍无共享扣费保护。见[宿主接入契约](HARNESS.md)。

### v0.4.1 验证范围

通过单文件构建、执行器隔离回归、500 组双模式穷举、1,000 组独立任务换序与 4,000 组静态兼容检查。新增逐步耗时和预计 Token。模型族属于可覆盖的默认偏好，未验证每个别名都能实际扣费调用。旧版逐项边际报价与新版规范顺序的结果可能不同。

### v0.4.0 验证范围

通过完整构建与回归、只读宿主接入和 Windows 上的 AA 分账实测。默认无执行权限。独立 DeepSeek API 扣费、跨进程累计预算和其他系统的真实执行仍待验证。详见[工程记录](验证报告.md)。

## 安全查看旧版

先用 `git status --short` 检查工作区。想看旧版源码或演示时，直接导出一个独立压缩包，当前安装和工作区不会被改动。

```powershell
git log --oneline --decorate
git tag --list
git diff --stat v0.2.0 v0.3.1
git archive --format=zip --prefix=routelab/ -o ../RouteLab-rollback-v0.2.1.zip v0.2.1
```

要从旧版继续研发，请在保存现有工作后运行 `git switch -c recovery/v0.2.1 v0.2.1`，回到新版用 `git switch main`。在已配置插件的目录切版本前，先停用该 MCP 服务，避免旧代码收到新版参数。v0.2.x 使用 `--demo` 或单独的 `--profile`，不识别 `--live`。切回后恢复启动选项并重连。

本地设备数据、项目预算和会话没有进入历史，切换版本不会替你恢复这些数据。独立备份 Git 历史可运行 `git bundle create ../RouteLab.bundle --all`，在其他目录用 `git clone 路径/RouteLab.bundle routelab` 恢复。

## 后续贡献

从 main 新建分支。每次提交聚焦一项可验证变化。涉及分配策略时请附上触发问题的匿名输入、原分配、期望分配和测试结果。发布前运行 [README 的测试](README.md#构建与测试) 并更新本页。建议优先解决用量估算误差、共享账户和重试记账，再扩展模型数量。
