# 发布 Agent Insights

V3 切换到插件 API 2。正式发版前请核对 [M7 联合验收与已知局限](architecture/m7-readiness.md) 和[仓库外安装](../CONTRIBUTING.md#本地打包)。CLI、SDK、测试工具和四个官方插件分别核对版本增量与破坏性变更说明。旧协议归档不得沿用新协议声明。市场的下载地址和摘要由已经核验的发行回执写入。

在仓库根目录的 `main` 分支提交好改动，保持工作区干净。正式发版只需要一条命令。

```sh
pnpm release
```

命令默认提升受影响包的补丁版本，自动生成 [CHANGELOG.md](../CHANGELOG.md)，并将发版提交和一个新标签一起推到 `origin`。如果本地有尚未推送的主线提交，它们也会随本次推送上线。命令返回后，[Release 工作流](https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml) 继续执行。以工作流成功为发版完成的标志。

## 选择版本与范围

| 命令 | 用途 |
| --- | --- |
| `pnpm release --dry-run` | 预览已提交的本地改动、目标版本、标签和日志，不联网、不写文件 |
| `pnpm release` 或 `pnpm release patch` | 自动识别改动，补丁升版，如 0.1.1 → 0.1.2 |
| `pnpm release minor` | 对受影响的包提升次版本，如 0.1.1 → 0.2.0 |
| `pnpm release major` | 对受影响的包提升主版本，如 0.1.1 → 1.0.0 |
| `pnpm release --only plugin-codex` | 只更新独立的 Codex 插件 |
| `pnpm release minor --only sdk --dry-run` | 预览仅 SDK 升次版本的结果 |

`--only` 可指定 `sdk`、`testing`、`plugin-codex`、`plugin-claude-code`、`plugin-copilot` 或 `plugin-ued`。省略时按各包最近一次整套或独立发行的标签，逐包比较到当前主线的文件变化。没有需要升级的包时直接结束。

- 工作台、应用、随包示例和文档改动会提升 CLI 版本。插件实现同时影响独立插件和包含它的 CLI。单独发过的插件下次整套发布时无需再次升版。
- SDK 运行时改动会传递给固定依赖其版本的测试工具、插件和 CLI。若 SDK 尚有待发布改动，应先发布 SDK 或使用默认整套命令。
- 构建脚本、依赖锁文件和根许可证的变化按全部包处理。只改测试、工作流、发布脚本或机器人写回的官方插件版本与下载信息不会发版。
- 日志根据 Git 提交标题归类。`feat:` 对应新功能，`fix:` 对应修复，`feat!:` 等带叹号的标题标出破坏性变更。版本增量由命令参数决定。自动发版和市场同步提交会被过滤。

## 从命令到上线

1. 命令获取远端主线和标签，必要时快进本地 `main`。若分支分叉、工作区不干净、版本已手工更改或上次 npm 发行尚未完成，先解决提示的问题。请使用有完整历史和标签的仓库。
2. 命令在临时工作树中更新各包的 `package.json` 和日志，原子推送主线与标签。整套标签如 `v0.1.2`，单包标签如 `plugin-codex-v1.0.2`。无需手动改版本、写市场摘要或打标签。
3. 只有新建的发行标签触发正式流水线。预检验证主线归属、目标包升版、对应日志和 npm 版本。随后在 Windows、macOS、Linux 上构建、测试、打包并验证仓库外安装。普通推送、PR 和合并均不触发。需要时可手动运行 [Validate release packages](https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release-check.yml)。
4. 工作流用 npm Trusted Publishing 发布验证过的 Linux 归档。它按依赖顺序上传新版本，回读 npm 核对 SHA-512 和 SHA-256，最后只向 `main` 的 [市场清单](../market.json) 写入核实过的官方插件更新。
5. 市场任务成功后，工作流用同一份日志正文创建 [GitHub Release](https://github.com/georgehuan1994/Agent-Insights/releases)。只有主程序发行会更新 GitHub 的 Latest 标记。已存在的发行说明和草稿会保留。

## 权限与恢复

日常发版需要推送 `main` 和标签的权限。七个 npm 包已授权 `georgehuan1994/Agent-Insights` 的 `release.yml` 和 `npm` 环境。工作流使用短期 OIDC 身份和 GitHub 自带的令牌。重新配置时由包维护者参照 [npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/) 和 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 逐包核对。

```sh
npm trust list @agent-insights/cli
npm trust github @agent-insights/cli --repo georgehuan1994/Agent-Insights --file release.yml --environment npm --allow-publish
```

- 推送被拒绝时，Git 服务端不会只接受分支或标签中的一个。若网络中断，先检查远端标签和 Actions，确认结果后再操作。
- 推送成功后遇到网络、权限或市场写入故障，修复原因并在原 Actions 记录中重跑失败任务。已发布的 npm 版本会跳过上传。GitHub Release 创建失败可单独重跑该任务。
- 需要修复代码时，保留原标签及日志，在修复提交上手动推送如 `v0.1.2-retry.1` 的重试标签。重试沿用原版本的发布说明，GitHub Release 绑定实际通过验证的标签。已发布制品内容不可替换，需进一步修改时应另发新版本。
