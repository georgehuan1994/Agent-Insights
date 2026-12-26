# 显示语言与翻译资源

工作台、命令行和随应用预装的四款官方插件内置简体中文（`zh-CN`）、英语（`en`）、日语（`ja`）和韩语（`ko`）。安装后可以离线切换，无需下载语言包。

工作台默认跟随浏览器。点击左下角齿轮，在「显示语言」中选择语言，或从「打开设置… → 语言」修改同一项偏好。选择「跟随浏览器」可恢复自动匹配。浏览器按站点保存选择，切换端口或设备后可能需要重新选择。

工作台只翻译界面和插件声明的展示文案。原始对话、命令、日志、文件内容与证据仍然使用原文。数字使用显示地区的格式，复数使用实际模板语言的规则。时间轴随工作台切换语言，改变语言会保留已打开的会话、筛选、选中活动和分析区间。

普通搜索和字段筛选沿用固定索引。输入 `visible:ファイルの読み取り` 可以查询当前语言下的活动标题、操作说明和回执摘要。冒号之后按一个短语处理，允许外层双引号。切换语言后会按原表达式重新匹配。大入口按需读取已发布的摘要页，首次检索可能需要一些时间。

## 命令行

命令行依次采用本次 `--lang`、已保存的语言、`LC_ALL`、`LC_MESSAGES`、`LANG` 和系统区域。用 `language use` 保存偏好，`language use auto` 恢复自动匹配。`--demo` 和 `plugin dev` 跳过已保存的命令行语言和已安装的外部包。

工作台和命令行的偏好相互独立。例如，命令行设为日语，韩语浏览器首次打开工作台时仍显示韩语。下面两次帮助输出依次为英语和日语。

```sh
ainsights language list
ainsights language use ja
ainsights --lang en --help
ainsights --help
ainsights language use auto
```

## 安装语言包

在正式工作区的「设置 → 语言」中点击「管理语言包」，或从「插件 → 管理插件与更新 → 语言」查看内置语言和已安装的外部包。点击「获取更多语言包」前往市场。安装后，点击「设置显示语言」返回设置页选择新语言。

旧版日语预览包 `ja:lang-ja` 仍可选装。启用时只覆盖其中提供的兼容译文。停用或卸载后，未被其他包覆盖的条目恢复内置日语，已选日语的工作台和命令行都保留原选择。也可在运行服务的机器上管理预览包。

```sh
ainsights language market
ainsights language install ja:lang-ja
ainsights language update ja:lang-ja
ainsights language remove ja:lang-ja
```

同一地区可以安装多个包。管理中心支持导入本机 JSON、查看冲突来源、调整优先级、启停和移除。地区下存在多个包时，操作命令使用 `locale:id`。数值越大越优先，同优先级按包 ID 升序。更新只替换同一地区的同一包。移除或停用上层后，下层译文重新生效。

```sh
ainsights language install ./my-ja.json
ainsights language priority ja:my-ja 10
ainsights language disable ja:my-ja
ainsights language enable ja:my-ja
ainsights language remove ja:my-ja
```

每个键按地区逐层查找。例如 `sr-Latn-RS → sr-Latn → sr → en`。同层先查启用且兼容的外部包，再查内置资源。每个来源按复数类别、`other`、通用模板依次查找。缺少命名参数只跳过该键。脚本、控制字符、越权目标或受保护确认文案会使整个包被拒绝。插件授权和原文件风险提示始终使用审核过的内置资源。

语言包保存在[应用配置目录](deployment.md#配置与数据)下的 `languages.json`。宿主在每条安装记录中保存包标识、版本、启用状态、优先级和来源。若清单缺少必填字段或已损坏，请停止服务并修复清单，或将文件移出配置目录后重新安装所需语言包。

开启 `ainsights settings languages on` 后，自动检查时可更新已安装的市场语言包。使用 `ainsights settings languages off` 关闭自动安装。语言包不会替用户授权第三方插件。

## 维护内置译文

每个组件的 `locales` 目录包含 `en.json`、`zh-CN.json`、`ja.json` 和 `ko.json`。英语提供默认模板和键清单。应用使用完整键，官方插件使用局部键，随插件版本分发。

| 组件 | 资源目录 | 文件中的键示例 |
| --- | --- | --- |
| 工作台与时间轴 | [apps/workbench/locales](../apps/workbench/locales/) | `web.auxiliaryCount` |
| 命令行与启动器 | [apps/cli/locales](../apps/cli/locales/) | `cli.help.title` |
| 共享消息与语言包校验 | [packages/i18n/locales](../packages/i18n/locales/) | `core.message.unavailable` |
| Claude Code | [plugins/claude-code/locales](../plugins/claude-code/locales/) | `readFile` |
| Codex | [plugins/codex/locales](../plugins/codex/locales/) | `subagent` |
| GitHub Copilot | [plugins/copilot/locales](../plugins/copilot/locales/) | `readRange` |
| Universe Editor | [plugins/ued/locales](../plugins/ued/locales/) | `trackedSession` |

例如，修改日语的辅助记录计数，只需编辑[工作台日语词典](../apps/workbench/locales/ja.json)中的 `"web.auxiliaryCount": "補助記録 {count} 件"`。保留键名和所有命名参数，按目标语言调整词序。外部包和导出目录使用带插件 ID 的完整键，例如 Claude Code 的 `readFile` 对应 `plugin.claude.readFile`。

新增文案时，同步在四份文件中添加稳定键。工作台通过 `tr("web.auxiliaryCount", { count })` 引用带参模板，静态标签可用 `w("settings")`。英语需要区分单复数的应用文案使用 `one` 和 `other` 分支，简中、日语和韩语可用一个字符串。官方插件的内置词典使用字符串。

在仓库根目录运行 `pnpm i18n:check`，无需先构建。检查会按文件和键报告缺译、多余键、重复键、空译、占位符及复数分支错误。用 `pnpm dev --demo` 在合成会话里核对文案、换行和读屏名称。提交前运行 `git diff --check`、`pnpm check`、`pnpm test` 和 `pnpm test:web`。

## 导出目录和检查覆盖

在仓库开发环境先执行 `pnpm build`，下面的 `ainsights` 可以换成 `node dist/cli.mjs`。发行目录只包含组件声明和合成参数示例，无需打开会话。默认导出应用和随发行版提供的插件。指定输出文件时不会覆盖已有文件，省略路径则打印 JSON。

```sh
ainsights language export catalog.json
ainsights language check market/ja.json
ainsights language check market/ja.json --preview
ainsights language export local.json --installed
ainsights language check ./my-ja.json --installed
ainsights language export extended.json --plugin ./declaration.json
ainsights language check ./my-ja.json --plugin ./declaration.json
```

`--installed` 在发行目录上合并本机已授权并启用的第三方 API 2 插件声明。`--plugin` 读取作者提供的纯数据声明，二者选其一。检查与导出均不执行第三方插件。

`language check` 检查外部语言包，按组件列出必需项、已译项、保护项与版本状态，`--preview` 另列缺译键。预览包允许缺译。`complete: true` 需要覆盖所有目标的普通键，复数可以提供通用模板，按分支提供时要覆盖该地区全部必需类别。

## 为插件提供译文

API 2 以 `messages` 声明组件局部键。下面是一份可直接交给 `--plugin` 的示例声明。插件本身在活动中仅引用 `{ key: "matches", args: { count: 3 } }`，外部日语包写入 `"plugin.example.reader.matches.other": "{count} 件一致"`。带点的 ID 作为一个整体匹配。私有词典不能以 `web.`、`core.`、`cli.` 或 `plugin.` 开头。

```json
{
  "id": "example.reader",
  "version": "1.0.0",
  "messages": {
    "matches": {
      "defaultMessage": "{count} matches",
      "args": { "count": "integer" },
      "pluralBy": "count",
      "context": "Search result count",
      "translations": { "en": { "one": "{count} match", "other": "{count} matches" } }
    }
  }
}
```

`raw` 原样插值。`integer`、`number`、`durationMs`、`bytes`、`instantMs` 和 `list` 分别交给区域格式器，类型化绝对时间默认使用 UTC。`message` 允许同组件内的嵌套短语，循环、未声明或不合法的参数会得到通用提示。不要把用户给的路径、代码、品牌名和协议 ID 当成本地化键。

### 从声明引用动态文案

`IEntity.label` 可以是 `{ raw: text }`（原文）或 `{ message: { key, args } }`（可翻译短语）。`IDiagnostic.code` 作为稳定的原因码，`message` 引用局部词典。业务逻辑按事实、结果及原因码判断，不能用译文判定状态。模板只读取命名参数，插入值不会再次作为模板执行。

例如，插件 `example.reader` 的检索回执可引用上面的 `matches` 键。下面的 `output` 来自原始工具，切换语言只改变摘要。

```ts
import type { IResult } from "@agent-insights/sdk";

const result: IResult = {
    outcome: "success",
    output: "3 matches",
    summaries: [
        { message: { key: "matches", args: { count: 3 } }, primary: true }
    ]
};
```

把 `result` 放在对应的执行、观察或交付事实上。`IEntity.annotations` 用于进度、归档等没有操作结果的记录附注。两处共用消息引用结构，展示短语不改变证据、关联或统计。

### 验证独立日语包

用支持 API 2 的 CLI 在空目录创建示例。在测试用的 `AGENT_INSIGHTS_HOME` 下执行，避免改变日常配置。安装和启用前先检查生成的源码及 CLI 列出的制品摘要。

```sh
ainsights plugin create map-agent
ainsights plugin install ./map-agent
ainsights plugin list
ainsights plugin enable map-agent --trust --bind archive=./map-agent/archive
ainsights language check ./map-agent/ja.json --installed --preview
ainsights language install ./map-agent/ja.json
ainsights language priority ja:map-agent-ja 10
ainsights language use ja
ainsights
```

检查结果应显示 `plugin.map-agent` 的 7 个键已全部覆盖，`missingCount` 为 0。启动普通工作台后，在浏览器中单独选择日语，检查「工程」「開発アシスタント」等插件文案及原始记录。示例日语包只面向该插件，其他组件仍按各自的回退规则显示。演示和 `plugin dev` 隔离日常配置，验证本地安装的词典请使用普通工作台。

只想提供离线声明时，可对可信插件运行 `ainsights plugin check ./map-agent --manifest`，取输出中的 `id`、`version` 和 `messages` 保存为 `declaration.json`。`--plugin` 只接受这三个字段。完整清单还包含能力和其他声明，不能直接传给 `language check`。获取清单会执行插件模块，翻译者只需接收纯 JSON 声明。

## 命令语义

对话与事件使用同一套 `web.command.*` 模板。给已有命令补充译文时，只需在 JSON 语言包的 `messages` 中增加条目。工作台在切换语言时用原有步骤和参数重新生成摘要，无需修改 Engine 或重新建立索引。命令原文、路径、搜索词和 Agent 自述保留原样。

例如，下面这组日语译文覆盖 `git diff --stat && pnpm test`。工作台先把 `unstaged` 的译文填入 `gitDiffStat` 的 `{scope}`，再用 `onSuccess` 连接前后两个步骤。`{task}` 的值取自命令中的 `test`。

```json
{
  "id": "my-ja",
  "version": "1.0.0",
  "targets": { "app": "*" },
  "locale": "ja",
  "name": "日本語",
  "messages": {
    "web.command.unstaged": "未ステージの変更",
    "web.command.gitDiffStat": "{scope}のファイル統計を表示",
    "web.command.script": "スクリプト {task} を実行",
    "web.command.onSuccess": "{before}、成功したら{after}"
  }
}
```

在[工作台英语词典](../apps/workbench/locales/en.json)中搜索 `web.command.` 可查阅命令模板和占位符。连接符 `&&`、`||`、`|`、`;` 分别使用 `onSuccess`、`onFailure`、`pipe`、`next`。译文可按目标语言调整参数位置。若外部包缺少某个键或占位符与模板不符，只有该条继续向下查找。

查询 Git 远程仓库地址（`git remote -v`）使用 `web.command.gitRemote`。`rg` 的多个 `-g` 参数按包含和排除条件分别使用 `web.command.includeGlobs` 与 `web.command.excludeGlobs`。路径、搜索词和通配模式保留原文。

能确认单条命令的主要用途时，摘要略过无法确定的参数。组合命令中未解析的步骤数明确时，用 `web.command.unknownSteps` 标明数量。无法可靠计数时，用 `web.command.unparsed` 提示剩余内容未完整解析。

当 `exec` 脚本直接调用 `tools.exec_command` 且 `cmd` 是可识别的固定命令字符串时，`web.command.scriptCall` 复用对应命令的本地化摘要。无法确定命令时保留原生工具名和脚本原文。

命令旁的「Agent 说明」「提议」「命令不完整」分别使用 `web.agentDescription`、`web.commandProposal`、`web.commandIncomplete`。展开和收起命令的按钮提示和无障碍名称使用 `web.expandCommand` 和 `web.collapseCommand`，脚本使用 `web.expandScript` 和 `web.collapseScript`。

## 翻译事件与工具回执

翻译者只需在语言包的 `messages` 中补充所需的键。下列片段涵盖会话置顶、项目展开、事件视图、工具名称、读取范围和匹配统计。模板中的参数名保持原样，顺序可随语言调整。

```json
{
  "web.pinned": "ピン留め",
  "web.pinnedSessions": "ピン留め済み",
  "web.pinSession": "ピン留めする",
  "web.unpinSession": "ピン留めを解除",
  "web.showMoreSessions": "さらに表示",
  "web.operationList": "操作一覧",
  "web.eventSequence": "時系列",
  "web.operationTarget": "操作と対象",
  "web.count.operations": "{count} 件の操作",
  "web.activityTarget": "{action}（{target}）",
  "web.toolResultTitle": "{tool}の結果",
  "web.auxiliaryCount": "補助記録 {count} 件",
  "plugin.claude.readFile": "ファイルを読む",
  "plugin.claude.readRange": "{start}～{end} 行目",
  "plugin.claude.fileTotalLines": "全 {count} 行",
  "plugin.claude.matchedFiles": "{count} ファイル",
  "plugin.claude.matchedItems": "{count} 件一致",
  "plugin.claude.returnedLineCount": "{count} 行を返却",
  "plugin.claude.inProgress": "進行中",
  "plugin.claude.completed": "完了"
}
```

其他界面键与插件参数见[各组件词典](#维护内置译文)。同一键用于操作清单、逐条时序、对话和详情。未翻译的键单独回退，原始输出和错误文本保留原文。

每份 `IResult.summaries` 最多给一个短语标记 `primary: true`。例如 Claude Code 的搜索回执中同时记录匹配数和文件数时，插件可将 `plugin.claude.matchedItems` 设为主摘要，保留 `plugin.claude.matchedFiles` 作为补充信息。详见[插件开发教材](architecture/plugin-development.md)。

翻译执行列表及统计时，分别核对 `web.flatAttempts`、`web.statRequestSuccess`、`web.statParticipants` 和 `web.readingScope`。成功率的分子、分母由 `web.statNumerator` 和 `web.statDenominator` 命名，数值来自同一份统计结果。端点定位使用 `web.endpointPosition`，保留 `{current}` 与 `{total}` 两个参数。

## 投稿纯翻译资源

以 UTF-8 保存独立的 JSON 文件。下例给法语用户提供工作台、命令行和示例插件的部分文案。

```json
{
  "id": "demo-fr",
  "locale": "fr",
  "name": "Français",
  "version": "1.0.0",
  "targets": {
    "app": "*",
    "plugin.my-agent": "^0.1.0"
  },
  "messages": {
    "web.settings": "Paramètres",
    "web.count.activities.one": "{count} activité",
    "web.count.activities.many": "{count} activités",
    "web.count.activities.other": "{count} activités",
    "cli.help.title": "Consulter les sessions locales ou démarrer un serveur personnel",
    "plugin.my-agent.stage": "Étape"
  }
}
```

- 本地导入和市场安装都要求语言包声明 `id` 和 `version`。市场包的标识、版本和地区须与市场条目一致。`locale` 使用标准语言标签。`name` 用本语言书写。仅预览译文时可省略包标识和版本。
- `targets` 可省略。指定后仅加载列出的兼容组件。`app` 同时约束网页与命令行，`plugin.<插件 ID>` 单独约束该插件。示例中插件升级至 0.2 后，它的法语译文就会停用，符合版本条件的工作台和命令行译文仍可使用。省略该字段时沿用不限制组件版本的通用译文。
- `messages` 是一层文本映射。应用界面以 `web.` 开头，命令行以 `cli.` 开头，核心提示以 `core.` 开头，插件以 `plugin.<插件 ID>.` 开头。
- 保留全部命名占位符。涉及数量时，可用 `.one`、`.few`、`.other` 等后缀提供对应的复数形式。缺译按条回退。
- 每个包最多 2 MiB，最多 10,000 个条目，单条译文最长 4,096 个 UTF-16 码元。禁止脚本、模块入口、依赖声明、嵌套对象、HTML 标签和控制字符。
- 提交词典时一并提供市场条目的语言、版本、下载地址和文件 SHA-256。维护者按最终发布字节核对摘要。使用内置语言和扩展语言分别验证缺译、长文本、读屏名称与离线回退。
