# 多 Agent 适配器架构与扩展说明

RouteLab 通过 [adapters.cjs](adapters.cjs) 统一管理可执行 Coding Agent（**不包含 Claude Code，也不接裸大模型 API 作为新执行器**），采用**双轨额度机制**：

| 额度模式 (`quotaMode`) | 适用 Agent | 额度来源与切换方式 |
|---|---|---|
| `live`（官方实时额度） | **Codex** (`codex`)、**Antigravity** (`agy`) | 每次派单前实时读取官方 5 小时 / 每周窗口，本地防跑飞计数对齐各自官方 5h 重置点；逼近 ≤ 5% 红线时请示使用者是否耗尽；`ds` 仅保留为旧版按量 API 兼容池（默认关闭） |
| `ledger`（分池独立账本） | **DeepSeek Harness** (`dsh`)、**Qoder CLI** (`qoder`)、**OpenCode** (`opencode`) 及后续扩展 Agent | 读取本机 CLI 就绪状态（Windows 支持自动刷新用户 PATH 及时发现新装 CLI）；每池拥有各自独立的 5h 账本窗口与跨窗用量记忆，互不连坐；会员耗尽时主动询问使用者是否切换本地账本直到完成 |

## 内置 Coding Agent 适配器

1. **`codex`（Codex）**：`codex exec --ephemeral --sandbox read-only --disable shell_tool --output-schema answer.json -`
2. **`agy`（Antigravity）**：`agy --input-format stream-json --output-format stream-json --sandbox --settings ... --json-schema answer.json`
3. **`dsh`（DeepSeek Harness）**：`dsh --profile headless --patch worker.patch.yml --json -`
   - 临时补丁自动启用 `dsh` 自身凭据库（无需向 RouteLab 额外注入 `DEEPSEEK_API_KEY`），把会话持久化隔离到临时工作目录，并关闭全部 Shell、文件、联网、MCP、子代理与标题生成插件。
   - 从 `step_end` 事件累加 `usage`（`inputTokens`/`outputTokens`/`cacheReadTokens`/`totalTokens`/`reasoningTokens`），检测到任何 `tool_call` 或缺失用量即按安全规则拦截。
   - **余额与耗尽保护**：不读取 `~/.dsh` 私有凭据文件；若使用者在运行环境显式提供 `DEEPSEEK_API_KEY`，则直连官方 `/user/balance` 核对钱包余额（不透传给子进程），余额偏低时请示使用者并附带充值提醒；未提供 Key 时在授权切入时明确提醒将继续执行直到完成或耗尽，遇到 `402` / `ACCOUNT_QUOTA` / 余额不足时明确返回 `exhausted`。
4. **`qoder`（Qoder CLI）**：`qoder -p --output-format stream-json`（`quotaMode: 'ledger'`）
5. **`opencode`（OpenCode）**：`opencode run --format json`（`quotaMode: 'ledger'`）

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
