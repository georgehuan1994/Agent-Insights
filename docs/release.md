# 发布 npm 包

只有向 [georgehuan1994/Agent-Insights](https://github.com/georgehuan1994/Agent-Insights) 推送符合规则的 Git 标签才会触发正式发布。标签须指向已合入 `main` 的提交。普通 `main` 推送和手动运行 [Release](https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml) 只执行演练和跨平台验证。

## 首次配置

在 GitHub 仓库中配置名为 `npm` 的环境。包维护者登录 npm 后，为下表七个已有的包逐一授权 `release.yml` 发布。以下以 CLI 为例，核对授权后，将两条命令中的包名换成下一个包。

```sh
npm trust github @agent-insights/cli --repo georgehuan1994/Agent-Insights --file release.yml --environment npm --allow-publish
npm trust list @agent-insights/cli
```

发布任务使用 GitHub Actions 签发的短期 OIDC 身份。无需保存长期 npm 凭据，任务会拒绝已设置 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN` 的环境。配置细节见 [npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/) 和 [npm 可信发布](https://docs.npmjs.com/trusted-publishers/)。

## 选择版本和范围

只修改本次需要发行的包的 `package.json` 中的 `version`。使用三段数字的稳定版本号，例如 `0.1.2`。四个插件直接从各自清单读取版本。保留现有 `market.json`，待线上归档通过核验后自动更新。

| npm 包 | 版本来源 | Git 标签示例 |
| --- | --- | --- |
| `@agent-insights/cli` | 根目录 `package.json` | `v0.1.2`，检查整套七个包 |
| `@agent-insights/sdk` | `packages/sdk/package.json` | `sdk-v0.1.2` |
| `@agent-insights/testing` | `packages/testing/package.json` | `testing-v0.1.2` |
| `@agent-insights/plugin-codex` | `plugins/codex/package.json` | `plugin-codex-v1.0.2` |
| `@agent-insights/plugin-claude-code` | `plugins/claude-code/package.json` | `plugin-claude-code-v1.0.2` |
| `@agent-insights/plugin-copilot` | `plugins/copilot/package.json` | `plugin-copilot-v1.0.2` |
| `@agent-insights/plugin-ued` | `plugins/ued/package.json` | `plugin-ued-v1.0.2` |

整套发行按 SDK、测试工具、四个插件、CLI 的顺序处理。只上传高于 npm `latest` 且尚未发布的版本，等于 `latest` 的包跳过上传。降级或版本号被占用会中止预检。其余标签各选一个包。单独发布测试工具或插件时，工作区所引用的 SDK 版本必须已在 npm 上可用。

## 演练和发布

1. 在仓库根目录运行 `node scripts/release.mjs --check`，联网读取 npm 版本，核对「待发布」和「已发布」清单。要预检单个插件，可在调整版本后运行 `node scripts/release.mjs --check plugin-codex-v1.0.2`。
2. 将改动合入 `main`，确认 `Release` 演练通过。它会复用 [Validate release packages](https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release-check.yml)，在 Windows、macOS 和 Linux 上测试、[打包和验证安装](../CONTRIBUTING.md#本地打包)。也可以单独手动运行该验证工作流。
3. 获取最新的 `main`，核对提交哈希与已通过演练的版本一致。以下示例发布整套。单包发行时将最后两条命令中的标签替换为表中对应的标签。**推送标签会触发真实发布。**

```sh
git fetch origin main
git log -1 --oneline origin/main
git tag -a v0.1.2 origin/main -m "Release v0.1.2"
git push origin refs/tags/v0.1.2
```

工作流重新预检并验证三个平台，使用 Linux 任务交付的 `packages` 归档公开发布到 `latest`。发布后重新下载 npm 归档，核对 SHA-512 完整性和 SHA-256 摘要。市场任务根据 `verified-plugins` 回执再次核验插件身份和内容，仅将更新版本的官方插件写入 `main` 上的 [market.json](../market.json)，保留其他条目。

## 中断后恢复

- 网络中断、授权失败或部分包已上线时，排除故障后在原标签的 Actions 记录中重跑失败任务。已是 `latest` 的版本会跳过上传，插件仍会核验并补齐市场更新。
- npm 已发布但市场写入失败时，检查 `main` 的分支保护、写入权限和并发提交。可重跑市场任务，或在最新 `main` 的干净工作区将该次 `verified-plugins` 解压到 `.local/verified-plugins`，运行 `node scripts/release-market.mjs .local/verified-plugins/receipts.json`，审阅 `market.json` 的差异后通过合并请求提交。
- 若修复需合入新的提交，待 `main` 演练通过后使用 `v0.1.2-retry.1` 或 `plugin-codex-v1.0.2-retry.1` 等新标签。重试编号只用于 Git 标签，保留原标签。若已发布的包需要改变内容，必须提升对应包版本并按新版本发布。
