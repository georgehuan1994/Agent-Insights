# @agent-insights/plugin-claude-code

读取 Claude Code 会话，关联工具调用与结果，查看子代理活动及原始记录。默认读取 `~/.claude`，可在启动工作台前用 `CLAUDE_CONFIG_DIR` 指定其他目录。

## 使用与恢复

[Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 已预装此官方插件，管理命令使用标识 `claude`。安装工作台后即可使用。

```sh
npm install -g @agent-insights/cli
ainsights
```

| 操作 | 命令 |
| --- | --- |
| 重新启用已禁用的插件 | `ainsights plugin enable claude` |
| 离线恢复随当前应用发布的版本 | `ainsights plugin restore claude` |
| 卸载后从官方市场重新安装 | `ainsights plugin install market:claude` |
| 更新已安装的插件 | `ainsights plugin update claude` |

[Claude Code 会话解析](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/claude-code.md) · [插件安装与发布](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/plugins.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
