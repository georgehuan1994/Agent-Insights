# @agent-insights/plugin-copilot

在同一目录查看 GitHub Copilot CLI 和 VS Code 的 Copilot 聊天。两端续用同一份 SDK 会话时，工作台只列出一次。`COPILOT_HOME` 指定 Copilot 数据目录，`VSCODE_USER_HOME` 指定 VS Code 的 `Code/User` 目录。

## 使用与恢复

[Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 已预装此官方插件，管理命令使用标识 `copilot`。安装工作台后即可使用。

```sh
npm install -g @agent-insights/cli
ainsights
```

| 操作 | 命令 |
| --- | --- |
| 重新启用已禁用的插件 | `ainsights plugin enable copilot` |
| 离线恢复随当前应用发布的版本 | `ainsights plugin restore copilot` |
| 卸载后从官方市场重新安装 | `ainsights plugin install market:copilot` |
| 更新已安装的插件 | `ainsights plugin update copilot` |

[Copilot 会话解析](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/copilot.md) · [VS Code 本地聊天](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/vscode-copilot.md) · [插件安装与发布](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/plugins.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
