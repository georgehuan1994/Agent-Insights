# 个人部署与维护

## 选择运行方式

在 Node.js 22.23.2 或更新环境中安装[发行包](../README.md#启动)。npm 安装阶段会获取 `esbuild` 等运行依赖。安装完成后，四个官方插件、英语和简体中文、示例会话及时间轴均可离线使用。

| 场景 | 命令 | 行为 |
| --- | --- | --- |
| 本地 | `ainsights` | 只监听 127.0.0.1，打开默认浏览器 |
| 演示 | `ainsights --demo` | 加载合成样本，关闭安装和升级入口 |
| 个人服务器 | `ainsights serve --port 4317` | 只监听回环地址，不打开浏览器 |
| 受限内网 | `ainsights serve --host 192.168.1.20 --port 4317` | 只绑定指定主机 IP，需另行限制访问 |
| 独立域名 | `ainsights serve --public-url https://insights.example.org` | 允许配置的代理来源，只支持根路径 |

**所有模式均免登录。** 每位可以访问工作台的人都能查看会话。在正式工作区，访问者还能读写管理设置、上传并授权运行插件。只向本人开放网络访问。建议用专用的低权限系统账户运行，将原始数据按只读方式挂载到服务主机。第三方代码可使用该账户的文件和网络权限。服务端模式不提供本机 VS Code 文件跳转。

### 使用反向代理

让应用保持默认的回环监听。独立域名或独立端口应指向站点根路径。代理应保留浏览器的 Host（含非默认端口）和 Origin。应用只接受明确配置的外部地址和实际监听地址，忽略转发头中的主机名。以下 Nginx 示例放在已有的 HTTPS 站点中，将允许的 IP 替换为自己的客户端地址。

```nginx
location / {
    allow 192.168.1.30;
    deny all;
    client_max_body_size 16m;
    proxy_set_header Host $http_host;
    proxy_pass http://127.0.0.1:4317;
}
```

内网直接访问使用 `http://192.168.1.20:4317/` 这类地址。若以 `0.0.0.0` 监听，启动日志打印的是本机可打开的回环地址。若出现 403，请核对代理的 Host、浏览器地址与 `--public-url`、端口和协议是否一致。跨站请求或缺失来源的写操作会被拒绝。

## 配置与数据

配置默认保存在 `~/.agent-insights`。服务管理器和管理命令应由同一账户运行，并使用同一个 `AGENT_INSIGHTS_HOME`。每个目录只运行一个受管实例。多个实例请使用不同目录和端口。原始会话目录由插件各自决定，见[数据来源](../README.md#数据来源)。

| 路径 | 用途 |
| --- | --- |
| `settings.json` | 后台检查、自动更新及 CLI 语言偏好 |
| `plugins.json` 与 `plugins/` | 安装、授权、禁用、卸载记录和独立模块 |
| `data/<id>/` | 上传和市场安装的第三方插件默认数据根 |
| `languages.json` | 已验证的扩展词典 |
| `updates.json` 与 `versions/` | 已确认版本、候选、回滚信息及应用文件 |

可先停止服务再备份整个配置目录。目录内可能包含用户自备的数据、路径与授权过的代码，恢复备份前要确认来源。网页显示语言单独保存在当前浏览器中。

首次改写旧版插件清单前会保留 `plugins.json.bak` 和它引用的模块。需要恢复迁移前状态时，请先停服并备份现有配置，再将备份清单复制回 `plugins.json`。

## 升级与恢复

npm 包提供启动器和可离线运行的基线。应用新版本先安装到配置目录，启动器等候新进程在原端口就绪。切换失败时尝试恢复旧版和配置。重连会保留地址中的会话定位，原始数据已变化时需重新读取。

首次运行约一分钟后检查更新，随后每 12 小时检查一次。默认只检查。要完全关闭后台联网检查，执行 `ainsights settings check off`。手动打开市场或检查更新仍会访问相应来源。应用检查使用 npm 官方注册表，插件和语言包使用[市场目录](plugins.md#维护市场)，手动 npm 插件按包名查询版本。不会把会话内容发给更新源。

```sh
ainsights settings
ainsights update status --json
ainsights update check
ainsights update install
ainsights update rollback
```

手动安装或回滚会向运行中的启动器请求重启。未启动服务时，下次运行生效。存在待生效版本时，`rollback` 先取消该版本。使用 `ainsights update restart` 可提前启用已经准备好的版本。

| 命令 | 开启后的行为 |
| --- | --- |
| `ainsights settings check on` | 允许后台检查，默认开启 |
| `ainsights settings app on` | 本地在下次启动切换。服务器在所有页面关闭或隐藏、没有活动任务并持续空闲两分钟后重启 |
| `ainsights settings plugins on` | 自动安装兼容的官方插件更新。第三方更新逐版确认，本地插件手动重新导入 |
| `ainsights settings languages on` | 自动更新已安装的纯数据语言包 |

将 `on` 换为 `off` 可单独关闭相应策略。网页在「插件 → 管理插件与更新 → 更新」提供相同开关。下载失败时先确认磁盘、网络和 npm 是否可用，核对版本和失败提示后手动重试。恢复时可用 `ainsights --bundled --no-open` 临时运行 npm 随附版本，避免消费候选。若配置文件已损坏，请停服并从备份恢复。需要升级启动器时安装新的本地发行包，或在正式发布后使用 `npm install -g @agent-insights/cli@latest`。

## 卸载

停止服务后运行 `npm uninstall -g @agent-insights/cli`。卸载启动器会保留配置目录和原始会话。若要清除实例，请先核对实际的 `AGENT_INSIGHTS_HOME` 并备份其中的 `data/`，再移除该实例目录。浏览器偏好可通过清除相应站点数据重置。
