# 发布 Agent Insights

正式发版前请完成[测试](../CONTRIBUTING.md#测试)和[仓库外安装验证](../CONTRIBUTING.md#本地打包)，逐包核对 CLI、SDK、测试工具和四个官方插件的版本增量与破坏性变更说明。插件的协议号、包版本和入口须与发行制品一致。

在仓库根目录的 `main` 分支提交好改动，保持工作区干净。正式发版只需要一条命令。

```sh
pnpm release
```

命令默认提升受影响包的补丁版本，更新 [CHANGELOG.md](../CHANGELOG.md)，只推送 `main` 分支。本地尚未推送的主线提交也会一起上线。请在 [Release 工作流](https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml) 查看进度。工作流成功后，发版才算完成。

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

## 预览 GitHub Release

`pnpm release --dry-run` 按已提交的改动计算下一版的版本号和日志，预览时读取工作区里的版本介绍，方便边写边看。要用已有版本检查排版，在仓库根目录运行以下只读命令，无需登录 GitHub。

```sh
node scripts/github-release.mjs --preview v0.3.0
```

默认按新功能、修复、其他的顺序选取本版最多三条亮点。破坏性变更单独列在安装入口之前。整套发行提供在线演示、用户指南和指定版本的 CLI 安装命令，单独发行的包链接到对应的 npm 版本。展开 **Full changelog · 完整更新日志** 可查看包版本、提交记录和版本对比链接。

重点版本可以在发版前提交 `.github/release-notes/<标签>.md`，参考 [v0.3.0 的双语介绍](../.github/release-notes/v0.3.0.md)。可选的首行 `# 主题` 会追加到版本标题，后续正文替换自动亮点。演示、图片和文档使用绝对链接。介绍只匹配同名标签，不改写 `CHANGELOG.md`，工作流重跑也会保留已有的发布和草稿。

## 从命令到上线

1. 命令获取远端主线和标签，必要时快进本地 `main`。若分支分叉、工作区不干净、版本已手工更改或上次 npm 发行尚未完成，先解决提示的问题。请使用有完整历史和标签的仓库。
2. 命令在临时工作树中更新各包的 `package.json` 和日志，生成 `chore(release): <tag>` 提交。推送到 `main` 后自动触发 Release。普通 PR 和合并不会发布。
3. 工作流核对目标版本、日志与 npm 记录，在 Windows、macOS 和 Linux 上构建、测试、打包并验证仓库外安装。手动运行 [Validate release packages](https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release-check.yml) 只做验证。
4. 三个平台全部通过后，工作流通过 npm Trusted Publishing 按依赖顺序发布 Linux 归档，再从 npm 下载归档，核对 SHA-512 和 SHA-256。
5. 核对通过后，机器人将正式标签指向本次通过验证的提交 `GITHUB_SHA`，整套发行如 `v0.1.2`，单包发行如 `plugin-codex-v1.0.2`。工作流同步主分支的[市场清单](../market.json)，再用对应日志创建 [GitHub Release](https://github.com/georgehuan1994/Agent-Insights/releases)。只有主程序发行会更新 Latest 标记。

## 权限与恢复

发版人需要推送 `main` 的权限。工作流使用 GitHub 令牌创建标签、更新市场和创建发行说明。七个 npm 包通过 OIDC 信任 `georgehuan1994/Agent-Insights` 的 `release.yml` 和 `npm` 环境。重新配置时请确认环境允许从 `main` 部署，并参照 [npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/) 和 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) 逐包核对。

```sh
npm trust list @agent-insights/cli
npm trust github @agent-insights/cli --repo georgehuan1994/Agent-Insights --file release.yml --environment npm --allow-publish
```

- **推送中断**　先检查远端 `main` 和 Actions，确认发版提交是否已送达。
- **临时故障或部分包已上传**　排除故障后，在原 Actions 记录中选择 **Re-run failed jobs**。若归档已过期且尚未创建标签，可在原记录中选择 **Re-run all jobs** 重新构建。已上传的包须通过摘要比对才会跳过，不能替换已发布内容。
- **验证失败且尚未上传任何包**　若需修改代码，先将修复合并到 `main`，再到 **Actions → Release → Run workflow** 选择 `main`，直接运行即可恢复同一版本。无需填写参数、再次升版或手动打标签。
