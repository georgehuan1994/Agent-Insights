# 更新日志

## v0.3.1 (2026-12-31)

- [@agent-insights/sdk](https://www.npmjs.com/package/@agent-insights/sdk/v/0.3.1) 0.3.0 → 0.3.1
- [@agent-insights/testing](https://www.npmjs.com/package/@agent-insights/testing/v/0.3.1) 0.3.0 → 0.3.1
- [@agent-insights/plugin-codex](https://www.npmjs.com/package/@agent-insights/plugin-codex/v/1.2.1) 1.2.0 → 1.2.1
- [@agent-insights/plugin-claude-code](https://www.npmjs.com/package/@agent-insights/plugin-claude-code/v/1.2.1) 1.2.0 → 1.2.1
- [@agent-insights/plugin-copilot](https://www.npmjs.com/package/@agent-insights/plugin-copilot/v/1.2.1) 1.2.0 → 1.2.1
- [@agent-insights/plugin-ued](https://www.npmjs.com/package/@agent-insights/plugin-ued/v/1.2.1) 1.2.0 → 1.2.1
- [@agent-insights/cli](https://www.npmjs.com/package/@agent-insights/cli/v/0.3.1) 0.3.0 → 0.3.1

### 新功能

- ` i18n · 为工作台、CLI 和四款官方插件内置简中、英语、日语和韩语 (#37) ` ([02968f7](https://github.com/georgehuan1994/Agent-Insights/commit/02968f7ab1c0e69a0c7bd0e45460df65282f0a67))
- ` github · 优化 Release 展示并新增三种双语 Issue 表单 (#36) ` ([041249e](https://github.com/georgehuan1994/Agent-Insights/commit/041249e344d3f6e45b2b60d613ce0a47db20eca0))
- ` site · 增加双语分享卡片和站点地图，完善 npm 搜索信息 (#35) ` ([06fe3a7](https://github.com/georgehuan1994/Agent-Insights/commit/06fe3a7814e17564ebe3490075a69927d022c125))

### 修复

- ` release · 在 npm 发布校验通过后创建正式标签 (#33) ` ([4288316](https://github.com/georgehuan1994/Agent-Insights/commit/42883168a44447e8fb7cd4152bc6048683251c9c))

### 其他

- sdk · 提出让插件作者独立读懂公共接口的重构方案 ([01e3455](https://github.com/georgehuan1994/Agent-Insights/commit/01e3455f21ebec4580d351207d7f62fdebab1f29))
- ` readme · 增加双语产品演示、案例直达链接和 GitHub 分享预览图 (#34) ` ([85b8584](https://github.com/georgehuan1994/Agent-Insights/commit/85b85841fc16bf0bda1794e59f9d80b05e89ef1f))

[查看全部变更](https://github.com/georgehuan1994/Agent-Insights/compare/v0.3.0-retry.4...v0.3.1)

## v0.3.0 (2026-12-26)

- [@agent-insights/sdk](https://www.npmjs.com/package/@agent-insights/sdk/v/0.3.0) 0.2.0 → 0.3.0
- [@agent-insights/testing](https://www.npmjs.com/package/@agent-insights/testing/v/0.3.0) 0.2.0 → 0.3.0
- [@agent-insights/plugin-codex](https://www.npmjs.com/package/@agent-insights/plugin-codex/v/1.2.0) 1.1.0 → 1.2.0
- [@agent-insights/plugin-claude-code](https://www.npmjs.com/package/@agent-insights/plugin-claude-code/v/1.2.0) 1.1.0 → 1.2.0
- [@agent-insights/plugin-copilot](https://www.npmjs.com/package/@agent-insights/plugin-copilot/v/1.2.0) 1.1.0 → 1.2.0
- [@agent-insights/plugin-ued](https://www.npmjs.com/package/@agent-insights/plugin-ued/v/1.2.0) 1.1.0 → 1.2.0
- [@agent-insights/cli](https://www.npmjs.com/package/@agent-insights/cli/v/0.3.0) 0.2.0 → 0.3.0

### 破坏性变更

- ` sdk · 统一插件接口命名，移除旧配置迁移并加速 Web 测试 (#28) ` ([6229b0c](https://github.com/georgehuan1994/Agent-Insights/commit/6229b0ca3c428fca444d95530da3b9192edbf0bc))

### 新功能

- timeline · 展示 Token 累计消耗、上下文占用和压缩过程 ([83f635d](https://github.com/georgehuan1994/Agent-Insights/commit/83f635dc79313b01fd7c2379caf6fa30c595adfb))
- workbench · 恢复常用命令摘要并支持脚本两行预览和选中展开 ([ed53942](https://github.com/georgehuan1994/Agent-Insights/commit/ed539425cac3add6c2e8a8558e660ac67c52cb3f))
- workbench · 支持查看会话图片并仅遮盖敏感字段的值 ([f5bf686](https://github.com/georgehuan1994/Agent-Insights/commit/f5bf686b75a2dc6af4f34deb1a696c2525e96944))

### 修复

- codex · 合并带图用户输入的两条来源记录 ([36748c7](https://github.com/georgehuan1994/Agent-Insights/commit/36748c779670ffea10f900c11a4cd1db473dd748))
- workbench · 避免点击会话筛选文字时重新打开下拉菜单 ([204cc4b](https://github.com/georgehuan1994/Agent-Insights/commit/204cc4b96b8ebfed198ac4b0b2eefae43b9855d0))

### 其他

- readme · 中英文说明各自使用对应语言的章节标题 ([f7cede9](https://github.com/georgehuan1994/Agent-Insights/commit/f7cede95fbc9450133154fecf86256f1c5db16a1))
- workbench · 统一各语言的用量缩写策略并固定美式千进制格式 ([4cfd34b](https://github.com/georgehuan1994/Agent-Insights/commit/4cfd34b2af82fd933dd9730c11f47aa785222684))

[查看全部变更](https://github.com/georgehuan1994/Agent-Insights/compare/v0.2.0-retry.1...v0.3.0)

## v0.2.0 (2026-12-25)

- [@agent-insights/sdk](https://www.npmjs.com/package/@agent-insights/sdk/v/0.2.0) 0.1.2 → 0.2.0
- [@agent-insights/testing](https://www.npmjs.com/package/@agent-insights/testing/v/0.2.0) 0.1.2 → 0.2.0
- [@agent-insights/plugin-codex](https://www.npmjs.com/package/@agent-insights/plugin-codex/v/1.1.0) 1.0.2 → 1.1.0
- [@agent-insights/plugin-claude-code](https://www.npmjs.com/package/@agent-insights/plugin-claude-code/v/1.1.0) 1.0.2 → 1.1.0
- [@agent-insights/plugin-copilot](https://www.npmjs.com/package/@agent-insights/plugin-copilot/v/1.1.0) 1.0.2 → 1.1.0
- [@agent-insights/plugin-ued](https://www.npmjs.com/package/@agent-insights/plugin-ued/v/1.1.0) 1.0.2 → 1.1.0
- [@agent-insights/cli](https://www.npmjs.com/package/@agent-insights/cli/v/0.2.0) 0.1.2 → 0.2.0

### 破坏性变更

- ` readme · 拆分中英文说明，CLI 0.2.0 起仅加载 API 2 插件 ` ([9c8c692](https://github.com/georgehuan1994/Agent-Insights/commit/9c8c692db0cc1429ae8acbcee2893d2831d0632a))

### 新功能

- 完成插件生态迁移、离线演示与升级验收 ([08ec07c](https://github.com/georgehuan1994/Agent-Insights/commit/08ec07c15797225f88fc32faca827ac9e60e7114))
- 统一工作台各视图的端点查询、统计与交互 ([9f6fe2b](https://github.com/georgehuan1994/Agent-Insights/commit/9f6fe2b14f2f5f7ac573a1a29508a298efcc75a3))
- 迁移官方插件并统一命令与文件操作语义 ([0559714](https://github.com/georgehuan1994/Agent-Insights/commit/0559714ce571f3e907abe394dfab117174e58b8d))
- 实现消息目录、独立语言包与动态本地化 ([0ac369b](https://github.com/georgehuan1994/Agent-Insights/commit/0ac369b199607bc0d7c782f2494359bd487a80d6))
- 实现大入口资源控制、分段读取与可取消的快照发布 ([757add3](https://github.com/georgehuan1994/Agent-Insights/commit/757add37a52d0c67613b09ada66672d5cedf872a))
- 实现操作关联、身份去重、投影与统计 ([b90247c](https://github.com/georgehuan1994/Agent-Insights/commit/b90247ce890a813fef4a41e42c8564cba8ed7ef5))
- 实现插件 API 2、分批暂存与只读快照契约 ([a22b2e8](https://github.com/georgehuan1994/Agent-Insights/commit/a22b2e8e9b9d3441738b2c220a2be9a7f3c076b8))
- workbench · 支持会话置顶、操作清单和本地化活动摘要 ([23459bf](https://github.com/georgehuan1994/Agent-Insights/commit/23459bf9b10179e4a85c35de63299079d1b50f54))
- workbench · 支持对话消息吸顶和时间轴输入输出 Token 切换 ([f68efc7](https://github.com/georgehuan1994/Agent-Insights/commit/f68efc71b38e1e50a3d7c206c39b14d457c45498))

### 修复

- ci · 统一浏览器测试资源清理并诊断退出卡顿 ([6013d3f](https://github.com/georgehuan1994/Agent-Insights/commit/6013d3f9971ef433b3532321c82242958e8dac0b))

### 其他

- 固定三类会话的回放基线与架构验收用例 ([82b34e5](https://github.com/georgehuan1994/Agent-Insights/commit/82b34e5762cc38b564cb1ac8532cd5bf7cd7daa0))
- site · 更新 README 对话截图、官网时间轴与双语使用指南 ([5545cca](https://github.com/georgehuan1994/Agent-Insights/commit/5545ccaaa6eb6f448f627c3ad605056ae3bd75cc))
- readme · 更新本地安装、开发调试和贡献说明 ([a826e32](https://github.com/georgehuan1994/Agent-Insights/commit/a826e326e2925099ca99619538c828846ebb73e3))

[查看全部变更](https://github.com/georgehuan1994/Agent-Insights/compare/v0.1.2...v0.2.0)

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
