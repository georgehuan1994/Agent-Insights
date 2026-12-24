# 显示语言与翻译资源

工作台和命令行都内置英语与简体中文。安装后可以断网切换。网页默认跟随浏览器。点击左下角齿轮，展开「显示语言」子菜单即可立即切换。也可以从「打开设置… → 语言」修改同一项偏好。选择「跟随浏览器」可恢复自动匹配。浏览器按站点保存选择，切换端口或设备后可能需要重新选择。

工作台只翻译界面和插件声明的展示文案。原始对话、命令、日志、文件内容与证据仍然使用原文。数字、日期和复数按显示区域格式化，时间沿用浏览器时区。改变语言会保留已打开的会话、筛选、选中活动和分析区间。时间轴在本机加载 DevTools 中英文资源，其他语言下的上游控件使用英语。

## 命令行

命令行按本次 `--lang`、已保存的语言、`LC_ALL`、`LC_MESSAGES`、`LANG` 和系统区域的顺序选择语言。网页与命令行各自保存偏好，适合从本机浏览器查看其他语言环境的个人服务器。

```sh
ainsights --lang zh-CN --help
ainsights language list
ainsights language use en
ainsights language use auto
```

## 安装语言包

在正式工作区的「设置 → 语言」中点击「管理语言包」，或从「插件 → 管理插件与更新 → 语言」查看已安装的语言。点击「获取更多语言包」前往市场。安装后，在管理中心的「语言」页点击「设置显示语言」即可返回设置页选择新语言。也可以在运行服务的机器上依次执行下列命令。日语包提供部分界面的预览译文。

```sh
ainsights language market
ainsights language install ja
ainsights language use ja
ainsights language update ja
ainsights language remove ja
```

应用逐条查找译文。例如 `fr-CA` 会先查找加拿大法语，再查找法语，最后回退到英语。旧插件提供的普通字符串保留原文。应用的信任确认对话框使用内置文案。

语言包保存在应用配置目录下的 `languages.json`，与可执行插件分开管理。开启 `ainsights settings languages on` 后，自动检查时可更新已安装的语言包。使用 `ainsights settings languages off` 关闭自动安装。语言包不会替用户授权第三方插件。

## 为插件提供译文

`@agent-insights/sdk` 的 `IPlugin.translations` 按消息标识和语言标签组织。静态展示项可通过 `titleMessage` 指明消息。活动标题、字段、列、轨道、指标和检查器分组都支持这一形式，诊断使用 `messageRef`。已有的 `title` 或 `message` 仍是默认可读文本。

```ts
import type { IDiagnostic, TTranslations } from "@agent-insights/sdk";

const translations: TTranslations = {
    missingFile: { en: "Missing file {name}", zh: "缺少文件 {name}" }
};

const issue: IDiagnostic = {
    message: "Missing file demo.log",
    messageRef: {
        key: "missingFile",
        defaultMessage: "Missing file {name}",
        args: { name: "demo.log" }
    }
};
```

将 `translations` 放入插件声明，将 `issue` 放入相应批次的 `diagnostics`。插件 `my-agent` 的此条市场译文使用 `plugin.my-agent.missingFile`。翻译模板只读命名参数，插入值不作为新模板执行。缺少译文时使用 `defaultMessage`，省略该字段时直接显示原有字符串。动态内容应保留模板中的参数名，避免依赖已拼接的文案。

## 投稿纯翻译资源

以 UTF-8 保存独立的 JSON 文件。下例给法语用户提供工作台、命令行和示例插件的部分文案。

```json
{
  "locale": "fr",
  "name": "Français",
  "version": "1.0.0",
  "targets": {
    "app": "^0.1.0",
    "plugin.my-agent": ">=1.0.0 <2"
  },
  "messages": {
    "web.settings": "Paramètres",
    "web.count.activities.one": "{count} activité",
    "web.count.activities.other": "{count} activités",
    "cli.help.title": "Consulter les sessions locales ou démarrer un serveur personnel",
    "plugin.my-agent.missingFile": "Fichier manquant {name}"
  }
}
```

- `locale` 使用标准语言标签。`name` 用本语言书写。`version` 应与市场条目一致。
- `targets` 可省略。指定后仅加载列出的组件且版本必须匹配。`app` 同时约束网页与命令行，`plugin.<插件 ID>` 单独约束该插件。示例中插件升级至 2.0 后，它的法语译文就会停用，符合版本条件的工作台和命令行译文仍可使用。省略该字段时沿用不限制组件版本的通用译文。
- `messages` 是一层文本映射。应用界面以 `web.` 开头，命令行以 `cli.` 开头，插件以 `plugin.<插件 ID>.` 开头。工作台常用键见源码 `apps/workbench/catalog.ts`。插件词典随插件版本维护。
- 保留全部命名占位符。涉及数量时，可用 `.one`、`.few`、`.other` 等后缀提供对应的复数形式。缺译按条回退。
- 每个包最多 2 MiB，最多 10,000 个条目，单条译文最长 4,096 个 UTF-16 码元。禁止脚本、模块入口、依赖声明、嵌套对象、HTML 标签和控制字符。
- 提交词典时一并提供市场条目的语言、版本、下载地址和文件 SHA-256。维护者按最终发布字节核对摘要。使用内置语言和扩展语言分别验证缺译、长文本、读屏名称与离线回退。
