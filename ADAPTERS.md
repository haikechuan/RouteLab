# 多 Agent 适配器架构与扩展说明

RouteLab 通过 [adapters.cjs](adapters.cjs) 统一管理可执行 Coding Agent（**不包含 Claude Code，也不接裸大模型 API 作为新执行器**），采用**双轨额度机制**：

| 额度模式 (`quotaMode`) | 适用 Agent | 额度来源与切换方式 |
|---|---|---|
| `live`（官方实时额度） | **Codex** (`codex`)、**Antigravity** (`agy`) | 每次派单前实时读取官方 5 小时 / 每周窗口；`ds` 仅保留为旧版按量 API 兼容池（默认关闭） |
| `ledger`（本地账本配额） | **DeepSeek Harness** (`dsh`)、**Qoder CLI** (`qoder`)、**OpenCode** (`opencode`) 及后续扩展 Agent | 读取本机 CLI 就绪状态；额度由共享账本按窗口上限（`ROUTELAB_<ID>_TOKENS` / `ROUTELAB_AGENT_WINDOW_TOKENS` / 共享窗口上限）动态扣减，并参与 `switchAfterTokens` 自动切池 |

## 内置 Coding Agent 适配器

1. **`codex`（Codex）**：`codex exec --ephemeral --sandbox read-only --disable shell_tool --output-schema answer.json -`
2. **`agy`（Antigravity）**：`agy --input-format stream-json --output-format stream-json --sandbox --settings ... --json-schema answer.json`
3. **`dsh`（DeepSeek Harness）**：`dsh --profile headless --patch worker.patch.yml --json -`
   - 临时补丁自动启用 `dsh` 自身凭据库（无需向 RouteLab 额外注入 `DEEPSEEK_API_KEY`），把会话持久化隔离到临时工作目录，并关闭全部 Shell、文件、联网、MCP、子代理与标题生成插件。
   - 从 `step_end` 事件累加 `usage`（`inputTokens`/`outputTokens`/`cacheReadTokens`/`totalTokens`/`reasoningTokens`），检测到任何 `tool_call` 或缺失用量即按安全规则拦截。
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
