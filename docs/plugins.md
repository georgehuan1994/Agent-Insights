# 插件安装与发布

在工作台的管理中心查看已安装插件，或在运行应用的机器上执行 `ainsights plugin list`。同一个应用配置目录下，网页与 CLI 共用安装记录。插件使用启动服务的系统账户权限运行。免登录服务的访问者可以安装和授权插件，部署者应限制工作台和管理接口的网络访问。

## 升级到插件 API 2

V3 架构只加载插件 API 2。运行 `ainsights plugin list` 检查当前版本和待确认版本。出现 `plugin.apiVersion` 时，即使传入 `--trust`，旧模块也不会执行。作者需按[开发教材](architecture/plugin-development.md)迁移源码和 `package.json`，用匹配的 SDK 重新构建。仅修改协议号无法迁移旧接口。

- 使用预装版本的来源跟随应用升级，保留原有禁用和卸载选择。单独安装的旧官方制品可用 `ainsights plugin restore <id>` 恢复为当前应用的预装版本。
- 第三方插件请保留安装记录，在原来源提供兼容版后更新。以开发目录为例，执行 `ainsights plugin update reader ./reader`，检查 `ainsights plugin list` 给出的新摘要，再执行 `ainsights plugin confirm reader --trust --digest <摘要>`。已禁用的插件仍需单独启用。不要将旧制品的确认直接沿用到新制品。
- 管理操作改写旧版清单前在应用配置目录备份 `plugins.json`。升级保留用户设置、同一浏览器站点的会话置顶和仍有效的目录授权。旧索引按新版本重新生成，旧快照链接可能失效。升级无需改写产品会话。
- 已安装的插件使用服务账户权限执行代码，命名根控制宿主提供的读取接口。审查第三方代码时仍需考虑其直接使用系统权限的能力。

## 选择安装方式

| 来源 | 网页 | CLI |
| --- | --- | --- |
| 官方市场 | 搜索名称并选择安装 | `ainsights plugin search codex`，再用 `ainsights plugin install market:codex` |
| npm | 输入包名，可带版本 | `ainsights plugin install @demo/reader@1.0.0` |
| 本地安装包 | 从浏览器所在电脑上传 `.tgz` | `ainsights plugin install ./reader-1.0.0.tgz` |
| 开发目录 | 仅 CLI 支持 | `ainsights plugin install ./reader --root ./logs` |

`@demo/reader` 和 `reader` 是示例包名与插件标识。使用自己信任的插件替换示例。官方市场收录的第三方插件仍须逐版确认。

从笔记本访问服务器时，浏览器上传的插件安装到服务器。上传包、市场包、npm 包使用服务器配置目录下的 `data/<插件标识>` 作为默认会话数据根。开发目录默认使用项目内的 `fixtures`。可在服务器上用 `ainsights plugin enable reader --root /srv/reader/logs --trust` 指定另一处目录。

## 授权数据目录

`--root` 指定主根。插件声明附加目录时，由服务主机上的 CLI 在 `enable` 或 `confirm` 时使用 `--bind` 授权。网页无法指定任意服务器路径。下面以脚手架生成的示例为例。

```sh
ainsights plugin create map-agent
ainsights plugin install ./map-agent
ainsights plugin list
ainsights plugin enable map-agent --trust --bind archive=./map-agent/archive
ainsights plugin enable map-agent --trust --clear-bindings
```

多次 `--bind id=路径` 共同给出这次授权的完整集合。省略时保留仍由新版本声明的已有授权，新增目录须显式指定。`--clear-bindings` 撤销全部附加根，无法与 `--bind` 同时使用。缺少必需根时切换失败，缺少可选根时仍可使用其余来源。`plugin check` 和 `plugin dev` 的 `--bind` 只对本次调试有效。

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

第三方插件等待确认期间，已启用且兼容的当前版本继续运行。可以在 `enable` 或 `confirm` 后追加 `--digest <完整摘要>`，将操作绑定到审阅时所见的副本。网页会自动提交该摘要。即使版本号相同，重新上传的归档内容变化也需再次确认。执行 `ainsights plugin cancel reader` 可丢弃待确认版本。禁用的插件在确认新版后仍保持禁用。

CLI 用 `plugin update reader ./reader-1.1.0.tgz` 或 `plugin update reader ./reader` 更新本地插件。网页可再次上传同名包。切换安装来源前请先移除旧记录。`plugin disable reader` 保留安装，`plugin remove reader` 移除受管模块和记录。两者都保留用户原始会话和插件开发目录。

## 预装与离线使用

Codex、Claude Code、GitHub Copilot 和 UED 首次启动即已安装。四个插件的标识依次为 `codex`、`claude`、`copilot`、`ued`。更新应用后，禁用和卸载选择仍然保留。执行 `ainsights plugin restore claude` 可恢复随当前应用附带的 Claude Code 版本，无需联网。执行 `ainsights plugin update claude` 可安装市场中的新版。

上传前请在插件项目中运行 `npm pack`。安装包须以 `package/` 为根，包含 `package.json` 以及 `agentInsights.entry` 指向的源码或编译入口。清单必填 `name`、`version`、`agentInsights.id`、`agentInsights.apiVersion: 2` 和 `agentInsights.entry`。只声明 `main` 无法通过校验。入口导出的插件标识、版本和协议号须与清单一致。安装包上限为 16 MiB，解压后上限为 64 MiB，最多包含 4096 个归档记录。链接、越界路径及设备文件不能导入。请预先打包运行依赖。离线导入不运行安装脚本，也不联网补装缺失依赖。

## 维护市场

默认读取此仓库主分支的 [market.json](../market.json)。默认市场不可达或仍提供旧协议官方插件时，应用使用构建时随附的清单。运行前可将 `AGENT_INSIGHTS_MARKET` 设为自己的 HTTPS 目录地址或本机 JSON 文件绝对路径，开发时也可指定回环 HTTP 地址。只使用自己信任的目录。目录决定哪些官方制品可以自动更新，网页不能修改来源。

每个条目声明唯一 `id`、`kind`、`name`、`version` 和 `description`。第三方插件使用 `kind: "plugin"`，提供 npm 的 `package` 字段或同时提供归档的 `url` 与 `sha256`。相对路径以目录文件为基准。所有插件条目都要显式声明 `apiVersion: 2`。自定义市场若包含省略协议号或协议不兼容的条目，会被拒绝。语言包使用 `kind: "language"`、`locale` 与纯 JSON 资源地址和摘要。

四个官方插件从各自的 `package.json` 读取运行时版本。用 `pnpm release` 连同预装该插件的 CLI 一起发版，或用 `pnpm release --only plugin-codex` 单独发布 Codex 插件。版本和标签由[发版命令](release.md)生成。工作流从 npm 下载已发布的归档，校验通过后自动更新主分支市场中的版本、下载地址和 SHA-256 摘要。切换协议时，预装版本条目暂不填写旧制品的 `url` 和 `sha256`，离线安装使用与 CLI 同包的模块。待新制品通过发布校验后再同步地址和摘要。外部 npm 安装和上传包不能占用四个官方标识或包名。
