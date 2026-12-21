# RouteLab v0.7.0-beta.1 公测版

本版把本机实验台、统一网关和共享账本放在同一套流程中。可以先查看分工和额度，再决定是否让 Agent 执行。默认仅规划，真实派单需要本人独立确认。

## 快速体验

1. 下载本次发布的完整源码压缩包并解压。准备 Node.js 24 或更新版本，无需安装项目依赖。
2. Windows 双击 `启动RouteLab.cmd`。其他系统在项目根目录运行 `node local-server.cjs`，用本机浏览器打开终端显示的链接。请勿分享该链接。
3. 载入 AA 示例，选择“模拟预览”或“用本机额度规划”。实际执行前，请安装并登录要使用的官方 CLI，核对任务、要发送的内容、输出文件和预算。确认后才会消耗模型额度。独立 API 费用预算默认为零。
4. 接入宿主时，运行 `node cli.cjs --config --gateway` 打印标准 MCP 配置。无 MCP 的宿主可向 `node gateway.cjs --submit --wait` 的标准输入发送任务 JSON。保持实验台运行。

## 相对 v0.6.0 的变化

- 同一入口处理计划、审批、执行和进度查询。每步读取可用额度与执行回执，再分配后续任务。
- 多个进程和会话共享预留与结算。重复回执不重复记账。异常退出后，可能已经提交且用量未知的请求保留预留，等待核对。
- 新用户的数据目录默认为个人主目录下的 `.routelab`。Windows 已有 `D:\App-Data\RouteLab\ledger` 时沿用旧目录。可用 `ROUTELAB_HOME` 指定本机绝对路径。所有入口须使用同一目录，已有数据不会自动迁移。
- 采用 [MITNC-1.0 (MIT + NO CLAUDE)](https://github.com/haikechuan/RouteLab/blob/v0.7.0-beta.1/LICENSE) 源码可用协议。

## 两项已知限制

1. **插件无法替代宿主自身的 Shell 权限隔离。** 独立命令、其他模型工具和网络请求可能绕过网关。需要强制统一派单时，请在宿主端限制相应权限。
2. **首次调用的 Token 预估可能低于实际消耗。** 在同一账本窗口内，后续任务若使用同一池且原始估值相同，会按已确认的较高实耗抬高预留下限。预留无法保证已发出的请求绝不超额。

[网关接入](https://github.com/haikechuan/RouteLab/blob/v0.7.0-beta.1/HARNESS.md) · [共享账本与恢复](https://github.com/haikechuan/RouteLab/blob/v0.7.0-beta.1/LEDGER.md) · [工程验证](https://github.com/haikechuan/RouteLab/blob/v0.7.0-beta.1/验证报告.md)
