# 更新日志

## v0.1.2 (2026-12-24)

- [@agent-insights/sdk](https://www.npmjs.com/package/@agent-insights/sdk/v/0.1.2) 0.1.1 → 0.1.2
- [@agent-insights/testing](https://www.npmjs.com/package/@agent-insights/testing/v/0.1.2) 0.1.1 → 0.1.2
- [@agent-insights/plugin-codex](https://www.npmjs.com/package/@agent-insights/plugin-codex/v/1.0.2) 1.0.1 → 1.0.2
- [@agent-insights/plugin-claude-code](https://www.npmjs.com/package/@agent-insights/plugin-claude-code/v/1.0.2) 1.0.1 → 1.0.2
- [@agent-insights/plugin-copilot](https://www.npmjs.com/package/@agent-insights/plugin-copilot/v/1.0.2) 1.0.1 → 1.0.2
- [@agent-insights/plugin-ued](https://www.npmjs.com/package/@agent-insights/plugin-ued/v/1.0.2) 1.0.1 → 1.0.2
- [@agent-insights/cli](https://www.npmjs.com/package/@agent-insights/cli/v/0.1.2) 0.1.1 → 0.1.2

### 新功能

- workbench · 自研会话时间轴并更新 README 截图 ([1d76d81](https://github.com/georgehuan1994/Agent-Insights/commit/1d76d81ab229f8652b572bfad66a0513fdb36484))
- site · 新增双语产品主页、交互式使用指南和在线演示 ([fc1e26e](https://github.com/georgehuan1994/Agent-Insights/commit/fc1e26e166934603ce08d8aa8a968a968b5632d2))
- workbench · 展示 Claude 工具调用参数与结果，保留搜索上下文 ([065a410](https://github.com/georgehuan1994/Agent-Insights/commit/065a4103e83aceb598a6d055bef78bc231f5442b))
- workbench · 新增快捷设置与独立设置页，调整默认分栏比例 ([b9c4f91](https://github.com/georgehuan1994/Agent-Insights/commit/b9c4f91664026d7a2b2b42a7faffabb9ecc58b99))
- demo · 新增多客户端游戏开发会话并完善工作台指南 ([b1ff48b](https://github.com/georgehuan1994/Agent-Insights/commit/b1ff48b23e92d9af8ce5e949d259c56f0c9d5f83))
- release · 一条命令识别受影响的包、生成更新日志并按标签发布 GitHub Release ([312b7dc](https://github.com/georgehuan1994/Agent-Insights/commit/312b7dccad6aed8d85856564460051ba390a914d))

### 修复

- engine · 等待 IPC 通道关闭后再判定插件未返回结果 ([ba029ba](https://github.com/georgehuan1994/Agent-Insights/commit/ba029ba092df2f147b0ebbfaa41c0f3f67b9c012))

### 其他

- readme · 精简快速开始，补充逐段英文翻译和 GitHub Pages 徽章 ([f59e34c](https://github.com/georgehuan1994/Agent-Insights/commit/f59e34c92b4cf02fafe58534357bdce27996feb3))

[查看全部变更](https://github.com/georgehuan1994/Agent-Insights/compare/v0.1.1...v0.1.2)

## v0.1.1 (2026-12-23)

- [CLI](https://www.npmjs.com/package/@agent-insights/cli/v/0.1.1)、[SDK](https://www.npmjs.com/package/@agent-insights/sdk/v/0.1.1) 和 [测试工具](https://www.npmjs.com/package/@agent-insights/testing/v/0.1.1) 由 0.1.0 升至 0.1.1
- Codex、Claude Code、Copilot 和 UED 官方插件由 1.0.0 升至 1.0.1

### 修复

- 预装插件和独立插件从同一份清单读取版本，离线工作台显示随应用安装的版本

### 其他

- 接入 Windows、macOS 和 Linux 的发行验证、npm Trusted Publishing 和官方插件市场自动同步

[查看发行提交](https://github.com/georgehuan1994/Agent-Insights/commit/89e14d45b5e3319c8e3294447b61cb83e68869c6)

## 0.1.0 (2026-12-23)

- 首次公开发布 CLI、SDK 和测试工具，提供本地工作台、个人服务器、本地化和插件管理
- 首次发布 Codex、Claude Code、Copilot 和 UED 四个官方插件 1.0.0
