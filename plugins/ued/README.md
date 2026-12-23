# @agent-insights/plugin-ued

读取 Universe Editor 的宿主记录，核对 ACP 通信和文件变更。与 Codex 或 Claude Code 插件同时启用时，可查看能够关联到的后端会话。默认读取系统配置目录中的 `Universe Editor`，可通过 `UED_HOME` 覆盖。

## 使用与恢复

[Agent Insights](https://github.com/georgehuan1994/Agent-Insights/blob/main/README.md) 已预装此官方插件，管理命令使用标识 `ued`。安装工作台后即可使用。

```sh
npm install -g @agent-insights/cli
ainsights
```

| 操作 | 命令 |
| --- | --- |
| 重新启用已禁用的插件 | `ainsights plugin enable ued` |
| 离线恢复随当前应用发布的版本 | `ainsights plugin restore ued` |
| 卸载后从官方市场重新安装 | `ainsights plugin install market:ued` |
| 更新已安装的插件 | `ainsights plugin update ued` |

[Universe Editor 会话解析](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/ued.md) · [插件安装与发布](https://github.com/georgehuan1994/Agent-Insights/blob/main/docs/plugins.md) · [MIT 许可证](https://github.com/georgehuan1994/Agent-Insights/blob/main/LICENSE)
