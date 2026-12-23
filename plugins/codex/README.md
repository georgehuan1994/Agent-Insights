# @agent-insights/plugin-codex

读取 Codex CLI 和桌面端的本地会话，按时间查看用户提问、模型回复、命令执行和文件变更。默认读取 `~/.codex`，可在启动工作台前用 `CODEX_HOME` 指定其他目录。

## 使用与恢复

[Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 已预装此官方插件，管理命令使用标识 `codex`。安装工作台后即可使用。

```sh
npm install -g @agent-insights/cli
ainsights
```

| 操作 | 命令 |
| --- | --- |
| 重新启用已禁用的插件 | `ainsights plugin enable codex` |
| 离线恢复随当前应用发布的版本 | `ainsights plugin restore codex` |
| 卸载后从官方市场重新安装 | `ainsights plugin install market:codex` |
| 更新已安装的插件 | `ainsights plugin update codex` |

[Codex 会话解析](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/codex.md) · [插件安装与发布](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/plugins.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
