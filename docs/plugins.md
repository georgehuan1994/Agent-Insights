# 插件安装与发布

在工作台的管理中心查看已安装插件，或在运行应用的机器上执行 `ainsights plugin list`。同一个应用配置目录下，网页与 CLI 共用安装记录。插件使用启动服务的系统账户权限运行。免登录服务的访问者可以安装和授权插件，部署者应限制工作台和管理接口的网络访问。

## 选择安装方式

| 来源 | 网页 | CLI |
| --- | --- | --- |
| 官方市场 | 搜索名称并选择安装 | `ainsights plugin search codex`，再用 `ainsights plugin install market:codex` |
| npm | 输入包名，可带版本 | `ainsights plugin install @demo/reader@1.0.0` |
| 本地安装包 | 从浏览器所在电脑上传 `.tgz` | `ainsights plugin install ./reader-1.0.0.tgz` |
| 开发目录 | 仅 CLI 支持 | `ainsights plugin install ./reader --root ./logs` |

`@demo/reader` 和 `reader` 是示例包名与插件标识。使用自己信任的插件替换示例。官方市场收录的第三方插件仍须逐版确认。

从笔记本访问服务器时，浏览器上传的插件安装到服务器。上传包、市场包、npm 包使用服务器配置目录下的 `data/<插件标识>` 作为默认会话数据根。开发目录默认使用项目内的 `fixtures`。可在服务器上用 `ainsights plugin enable reader --root /srv/reader/logs --trust` 指定另一处目录。

## 审阅和切换版本

第三方插件初次安装默认禁用。查看来源、包名、版本和模块摘要，确认后才会加载代码。以下命令演示在终端审阅并授权。也可以在网页完成相同操作。

```sh
ainsights plugin list
ainsights plugin enable reader --trust
ainsights plugin updates
ainsights plugin update reader
ainsights plugin list
ainsights plugin confirm reader --trust
```

安装新版本后，旧版继续运行。可以在 `enable` 或 `confirm` 后追加 `--digest <完整摘要>`，将操作绑定到审阅时所见的副本。网页会自动提交该摘要。即使版本号相同，重新上传的归档内容变化也需再次确认。执行 `ainsights plugin cancel reader` 可丢弃待确认版本。禁用的插件在确认新版后仍保持禁用。

CLI 用 `plugin update reader ./reader-1.1.0.tgz` 或 `plugin update reader ./reader` 更新本地插件。网页可再次上传同名包。切换安装来源前请先移除旧记录。`plugin disable reader` 保留安装，`plugin remove reader` 移除受管模块和记录。两者都保留用户原始会话和插件开发目录。

## 预装与离线使用

Codex、Claude Code、GitHub Copilot 和 UED 首次启动即已安装。四个插件的标识依次为 `codex`、`claude`、`copilot`、`ued`。更新应用后，禁用和卸载选择仍然保留。执行 `ainsights plugin restore claude` 可恢复随当前应用附带的 Claude Code 版本，无需联网。执行 `ainsights plugin update claude` 可安装市场中的新版。

上传前请在插件项目中运行 `npm pack`。安装包须以 `package/` 为根，包含 `package.json` 以及 `agentInsights.entry` 或 `main` 指向的源码或编译入口。安装包上限为 16 MiB，解压后上限为 64 MiB，最多包含 4096 个归档记录。链接、越界路径及设备文件不能导入。请预先打包运行依赖。离线导入不运行安装脚本，也不联网补装缺失依赖。

## 维护市场

默认读取此仓库主分支的 [market.json](../market.json)。默认市场不可达时，应用使用构建时随附的清单。运行前可将 `AGENT_INSIGHTS_MARKET` 设为自己的 HTTPS 目录地址或本机 JSON 文件绝对路径，开发时也可指定回环 HTTP 地址。只使用自己信任的目录。目录决定哪些官方制品可以自动更新，网页不能修改来源。

每个条目声明唯一 `id`、`kind`、`name`、`version` 和 `description`。第三方插件使用 `kind: "plugin"`，提供 npm 的 `package` 字段或同时提供归档的 `url` 与 `sha256`。相对路径以目录文件为基准。`apiVersion` 默认为 1。不兼容的条目不能安装。语言包使用 `kind: "language"`、`locale` 与纯 JSON 资源地址和摘要。

四个官方插件从各自的 `package.json` 读取运行时版本。用 `pnpm release` 连同预装该插件的 CLI 一起发版，或用 `pnpm release --only plugin-codex` 单独发布 Codex 插件。版本和标签由[发版命令](release.md)生成。工作流从 npm 下载已发布的归档，校验通过后自动更新主分支市场中的版本、下载地址和 SHA-256 摘要。请保留旧市场条目直到同步完成。外部 npm 安装和上传包不能占用四个官方标识或包名。
