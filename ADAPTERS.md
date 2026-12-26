# 多 Agent 适配器架构与扩展说明

RouteLab 通过 [adapters.cjs](adapters.cjs) 统一管理可执行 Coding Agent（**不包含 Claude Code，也不接裸大模型 API 作为新执行器**），采用**双轨额度机制**：

| 额度模式 (`quotaMode`) | 适用 Agent | 额度来源与切换方式 |
|---|---|---|
| `live`（官方实时额度） | **Codex** (`codex`)、**Antigravity** (`agy`) | 每次派单前实时读取官方 5 小时 / 每周窗口，本地防跑飞计数对齐各自官方 5h 重置点；预计余量 ≤ 5% 时请示是否允许本次进入保护区；`ds` 仅保留为旧版按量 API 兼容池（默认关闭） |
| `ledger`（分池独立账本） | **DeepSeek Harness** (`dsh`)、**MiniMax Code** (`mcode`)；**Qoder CLI** (`qoder`)、**OpenCode** (`opencode`)（`v1.0.0` 锁定 `probe_only`） | 读取本机 CLI 就绪状态（Windows 支持自动刷新用户 PATH 及时发现新装 CLI）；每池拥有各自独立的 5h 账本窗口与跨窗用量记忆，互不连坐；会员耗尽时按任务、资源池和尝试逐次确认切换 |

## 内置 Coding Agent 适配器

1. **`codex`（Codex）**：`codex exec --ephemeral --sandbox read-only --disable shell_tool --output-schema answer.json -`
2. **`agy`（Antigravity）**：`agy --input-format stream-json --output-format stream-json --sandbox --settings ... --json-schema answer.json`
3. **`dsh`（DeepSeek Harness）**：`dsh --profile headless --patch worker.patch.yml --json -`
   - 临时补丁自动启用 `dsh` 自身凭据库（无需向 RouteLab 额外注入 `DEEPSEEK_API_KEY`），把会话持久化隔离到临时工作目录，并关闭全部 Shell、文件、联网、MCP、子代理与标题生成插件。
   - 从 `step_end` 事件累加 `usage`（`inputTokens`/`outputTokens`/`cacheReadTokens`/`totalTokens`/`reasoningTokens`），检测到任何 `tool_call` 或缺失用量即按安全规则拦截。
   - **登录确认**。探针用帮助信息核对 CLI 能力，绝不打开 DSH 私有凭据文件。有独立 API Key 也不会自动判定 DSH 已登录。当前版本没有可依赖的无凭据登录状态查询，需本人先在 DSH 核验登录，再在启动 RouteLab 的环境设置 `ROUTELAB_DSH_LOGIN_CONFIRMED=1`。这是操作人声明。探针明确报告登录失败时仍停用。
   - **余额归属**。只在本人确认 DSH 使用 `deepseek-official` 且独立查询 Key 与 DSH 属于同一账户后，可将该 Key 原始字符串的 UTF-8 SHA-256 小写十六进制摘要设为 `ROUTELAB_DSH_WALLET_KEY_SHA256`。实际 Key 只经 `DEEPSEEK_API_KEY` 提供给父进程。未绑定、Key 已换或使用自定义提供方时，独立余额不参与 DSH 决策。Key 指纹只能识别换 Key，无法自动核实 DSH 当前账号。切换账户时请清除两项声明并重新核实。不要把 Key 或摘要写入项目。
   - **失败处理**。明确的 402 或欠费错误报告耗尽。429 表示临时限流，不据此要求充值。缺少有效用量回执时先停等核对。
4. **`mcode`（MiniMax Code）**：`exec --input - --mode lightweight --no-ptc --max-steps 1 --output-format stream-json --output-schema answer.json --model minimax/<model>`（`quotaMode: 'ledger'`，需操作人确认 `ROUTELAB_MCODE_LOGIN_CONFIRMED=1`）
5. **`qoder`（Qoder CLI）**：`qoder -p --output-format stream-json`（`quotaMode: 'ledger'`，**`v1.0.0` 强制锁定为 `probe_only`，未完成真机全套契约验证，严禁进入严格模式可用候选池；真机适配延后至 `v1.1`**）
6. **`opencode`（OpenCode）**：`opencode run --format json`（`quotaMode: 'ledger'`，**`v1.0.0` 强制锁定为 `probe_only`，未完成真机全套契约验证，严禁进入严格模式可用候选池；真机适配延后至 `v1.1`**）

## 受控执行的启动输入估值

适配器的 `startupTokens` 为非负整数，单位是 Token。Codex 取 13,200，DSH 取 2,400。数值参考一次隔离联调的输入量，其中也可能包含任务、协议和前置文本，无法单独测出精确的启动成本。没有独立样本的 CLI 暂用 2,400 作为可覆盖的起点，旧版无 CLI 的 `ds` 取 0。调用 `register()` 时不填此字段仍兼容。详见[预留与实耗](EXECUTION.md)。

## 接入新的 Coding Agent

只需在 [adapters.cjs](adapters.cjs) 调用 `register({...})` 注册一个适配器对象，无需修改 `ledger.cjs`、`execution.cjs` 或 `workers.cjs`：

```js
adapters.register({
  id: 'my_agent',
  name: 'My Agent CLI',
  cli: 'my-agent',
  kind: 'subscription',
  quotaMode: 'ledger',
  abilities: [86, 88, 90],
  models: ['default'],
  invocation(model, message, effort, cwd) {
    return { args: ['--headless', '--json'], stdin: message };
  },
  decode(raw) {
    // 解析 stdout，严禁放行工具调用事件，返回 { content, usage } 或 { error, usage }
  }
});
```
