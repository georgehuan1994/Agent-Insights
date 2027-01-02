# 参与开发

在源码仓库使用 Node.js 22.23.2 或更高版本和 pnpm。先运行 `pnpm install --frozen-lockfile`。`pnpm dev --demo` 会构建应用并用合成数据启动工作台。

## 模块边界

[架构说明](docs/architecture/README.md)用两次交错的工具请求说明如何还原操作、关联证据、查询和统计。插件协议号、包版本和快照格式分别维护。

- [`packages/sdk`](packages/sdk/README.md) 声明插件接口。外部插件只依赖公开接口，用 [`@agent-insights/testing`](packages/testing/README.md) 的 `readPlugin` 验证来源、`readAnalysis` 验证分析器。
- `packages/engine` 管理资源版本、契约校验、快照、关联和 SQLite 查询。插件只提交本地标识，浏览器按入口、快照和对象组合定位。
- `plugins` 存放四个可单独发行的预装插件。新增格式时先用最小样本描述原生事实，再给出可复验的归属、计量及证据位置。
- `apps/cli` 负责启动器、本机和个人服务器、管理接口和 CLI 命令。`apps/workbench` 统一解释展示声明，禁止插件注入脚本或外部资源。
- `packages/i18n` 负责语言选择、模板参数与回退规则。维护语言资源时参考[本地化说明](docs/localization.md)。
- `examples/demo` 生成游戏开发场景的合成日志。演示启动时按客户端的原生格式写入临时目录，由随包插件解析。请保持调用、回执、文件版本与时间戳一致，并核对 UED 和 Claude Code 的会话及工具标识。
- `examples/my-agent` 提供独立的 TypeScript 教学插件和配套日语词典。开发教材、脚手架、打包清单和离线安装测试应与该示例同步，接入流程见[插件开发教材](docs/architecture/plugin-development.md)。

四份产品教材按产品原生格式维护。有关 Agent Insights 本身的设计、协议和贡献说明放在 `docs/architecture` 或本指南。

## 验证插件和语言资源

所有来源按[活动与事实模型](docs/architecture/sdk-interface-refactoring.md)交付标准批次。先用一个真实协议的合成样本写出预期归属，再检查整批、逐项和前向引用的结果是否一致。比较时保留零值、空文本、证据顺序、诊断候选和未决关系。仓库的 `tests/fixtures` 只为测试提供合成材料和核验环境，插件运行时代码仍限于自己的目录、公开 SDK 和 Node 内置模块。

从仓库根目录执行下列命令。`--manifest` 运行可信插件入口并输出声明。普通检查以默认根读取负坐标拾取案例，绑定 `archive` 后再读取分批任务快照。检查输出应从一个入口和 16 个实体变成两个入口和 20 个实体。`plugin dev` 仅加载被调试的插件，请在检查完成后用 `Ctrl+C` 停止服务。

```sh
pnpm build
node dist/cli.mjs plugin check ./examples/my-agent --manifest
node dist/cli.mjs plugin check ./examples/my-agent
node dist/cli.mjs plugin check ./examples/my-agent --bind archive=./examples/my-agent/archive
node dist/cli.mjs language export
node dist/cli.mjs language check market/ja.json --preview
node dist/cli.mjs plugin dev ./examples/my-agent --bind archive=./examples/my-agent/archive --port 0
```

预览包允许缺译，`complete: true` 的独立翻译包必须覆盖所有目标组件必需键。验证第三方词典时按[独立日语包示例](docs/localization.md#验证独立日语包)使用隔离配置和普通工作台。修改插件加载流程时，验证[授权与版本切换](docs/plugins.md#审阅和切换版本)，确保协议不匹配或未经授权的插件无法运行。

## TypeScript 约定

接口、类型别名和枚举分别以 `I`、`T` 和 `E` 开头，后接 PascalCase 名称，例如 `IEntity`、`TFact` 和 `EStatus`。同一概念在不同处理阶段有不同结构时，用职责区分，例如来源交付的 `IEntity` 和引擎投影的 `IActivityView`。相邻接口声明之间留一行空行，JSDoc 紧贴对应声明。

同一行内，逗号、分号和字段冒号后留空格，例如 `new Map<string, IGroup>()`。二元运算符和箭头两侧留空格，例如 `s => s.plugin !== host` 和 `Date.now() - period * 86400000`。

非空对象字面量和对象解构的大括号内侧留空格，例如 `const summary = { groups, count }` 和 `const { groups, count } = summary`。空对象写作 `{}`。运行 `pnpm exec eslint --fix <文件路径>` 可自动修复上述间距和接口间缺失的空行。

## 工作台组件

工作台使用 React 和 Zustand。新增视图优先复用 [display.tsx](apps/workbench/display.tsx) 的按钮、页签、弹层和状态展示。

- 交互控件使用 Radix UI，命令面板使用 cmdk，面板尺寸交给 react-resizable-panels 管理。事件表格使用 TanStack Table 和 TanStack Virtual。调整行高时同步核对虚拟列表和窄屏布局。
- 颜色复用 [style.css](apps/workbench/style.css) 的深浅主题变量。焦点和选中用强调色，失败与拒绝用红色，等待和提醒用琥珀色。状态保留文字，路径和代码使用等宽字体。
- 图标通过 [icons.ts](apps/workbench/icons.ts) 按需引入 Phosphor 组件，随应用打包。常规按钮使用 16 px 线条图标，活动类别、已置顶和已加书签的状态用实心图标。纯图标按钮提供操作名称和提示。保留原有品牌标识。
- 时间轴在同源子页面中使用 Canvas 2D 绘制。调整轨道、交互或构建时，按[时间轴维护说明](apps/workbench/flame/README.md)核对活动定位、密集数据表现和离线资源。

## 产品主页、指南和在线演示

在仓库根目录运行 `pnpm build:pages`，再运行 `pnpm preview:pages`，按终端打印的地址访问 `/Agent-Insights/`。指南和完整演示分别在 `docs/` 和 `demo/`。修改源码或会话后重新构建。运行 `pnpm test:pages` 会重新构建站点，核对公开数据、SQLite 查询结果和浏览器交互。

- 主页在 `apps/site/home.html`。构建时，`apps/site/trace.mjs` 从公开的 TAA 数据库中提取工具、模型响应和用户指令，`apps/site/timeline.mjs` 按实际时间生成轨道。调整合成案例时同步检查调用摘录和工作台链接。逐项回放按调用发起顺序切换，每项展示 2.5 秒，时间轴上的位置和耗时保持原始记录。
- 主页和指南首次访问默认使用英文，切换后浏览器会记住选择。演示未指定语言时优先使用已保存的偏好，否则跟随浏览器。旧链接中的 `?lang=en` 和 `?lang=zh-CN` 仍可指定界面语言，原始会话记录保持不变。
- 分享主页、指南或演示时，英文使用对应的目录地址，中文使用同目录的 `zh-CN.html`，例如 `demo/zh-CN.html?scene=taa-edit`。分享平台无需运行脚本就能读取对应语言的标题和摘要。文案与站点地图在 `apps/site/metadata.mjs` 中维护，三处入口共用 `screenshots/social-preview.png`。修改分享图尺寸时同步更新图片元数据和站点测试。
- 英文指南从 [README.md](README.md) 提取「快速开始」，中文指南从 [README.zh-CN.md](README.zh-CN.md) 提取对应章节。标题和正文各用一种语言，段落可独立组织。保留标记章节范围的“快速开始”和“复盘一次任务”书签。修改命令时同步更新两份文档，构建时会核对命令块和标题层级。
- 其余章节在[中文指南](docs/workbench.md)和[英文指南](apps/site/guide.en.md)中同步维护。两种语言按相同顺序共用 `apps/site/build.mjs` 的章节锚点，构建时检查标题数量和层级。命令块复用工作台的语法高亮。独占一段的场景链接在 Markdown 中打开完整演示，构建时替换为可操作的工作台组件。保留文字说明，方便离线阅读。
- 新增教学场景时，在 `scripts/export-demo.ts` 中按活动内容定位唯一目标。要在指南中嵌入它，还需在 `apps/site/build.mjs` 注册标题，并在 `apps/workbench/host.ts` 和 `example.tsx` 中指定组件及初始状态。用 `demo/?scene=taa-search` 核对完整演示，用 `demo/?embed=taa-search` 单独调试搜索示例。
- 站点只发布 `apps/site/dist`。生成器在独立临时目录中写入原生合成会话，正式插件解析后导出公开字段。浏览器按需下载单个 SQLite 文件，在独立线程中查询。不要向网站目录放入本机日志或工作区缓存。

首次启用时，在仓库的 Settings → Pages → Build and deployment 中将 Source 设为 GitHub Actions。PR 只验证，推送到 `main` 后由 [Pages 工作流](.github/workflows/pages.yml) 部署通过测试的同一份产物。线上显示提交短标识，更新与 npm 发版相互独立。需要回退时，将站点改动还原到最近验证通过的版本，经 PR 合入 `main` 后重新验证和部署。

## 测试

提交前执行以下命令。各项测试都会构建 `dist`，请按顺序运行。浏览器测试使用本机 Chrome、Chromium 或 Edge，也可通过 `CHROME_PATH` 指定可执行文件。

```sh
git diff --check
pnpm check
pnpm test
pnpm test:web
pnpm test:pages
```

连续验证时，CI 在 `pnpm test` 后依次运行 `pnpm run test:web:built` 和 `pnpm run test:pages:built`，共用本次构建的 CLI、工作台和插件。`test:web:built` 先以两路并发运行常规浏览器测试，再单独运行 `tests/scale/` 的时间轴测试，避免十万项索引构建与其他会话的首屏加载争用资源。源码未变时，本地也可以这样运行。

更新 README 截图时，将环境变量 `INSIGHTS_SCREENSHOT` 设为 `screenshots/screenshot-001.png`，再运行 `pnpm test:web`。演示测试会用简体中文界面和两倍像素密度截取工作台。日常测试请移除该变量，避免覆盖截图。

浏览器测试与性能测量按用途分开运行。

- `pnpm test:web` 检查工作台交互，包括在十万条混合活动上用指针选择、缩放和平移。最多并行运行 4 个测试文件，同一文件复用 Chromium，独立的浏览器上下文隔离各用例。纯数据转换、查询和边界条件优先用 `pnpm test` 验证。其中 `tests/performance.test.ts` 测量十万条合成活动的索引构建时间、文件大小和本机查询 P95。
- 构建后单独执行 `node --import tsx --test tests/stress.ts`，默认运行三轮。每轮测量冷启动、键盘选择事件到检查器显示详情的 P95 延迟，以及时间轴连续缩放和平移的帧率。调试时可设置环境变量 `STRESS_TRIALS=1` 只运行一轮。

浏览器帧率反映动画帧回调期间的视窗变化，受无头模式和调度影响。报告性能变化时附上系统、Node.js 版本、数据规模和测量范围。

新增功能应带有覆盖失败和边界行为的测试。只使用合成日志、标识和路径。不要上传用户会话、私有工具参数、缓存数据库或真实工作台截图。发现敏感字段泄漏时，用虚构值说明受影响的输入、展示位置和检索方式。

## 本地打包

在仓库根目录运行以下命令。输出位置须为新目录或空目录。

```sh
pnpm build
node scripts/pack-release.mjs .local/packages
```

脚本按各自的 `package.json` 版本生成 CLI、SDK、测试工具和四个官方插件的七份 `.tgz`，并打印 SHA-256 摘要。它会核对工作区依赖解析结果、入口、MIT 许可证、插件与预装代码的一致性，以及工作台和时间轴所需的离线资源。

用仓库外的空目录验证安装。下例使用 PowerShell。验证脚本从该目录的 `node_modules` 启动应用，隔离本机配置，检查命令、插件构建、演示会话、离线时间轴和四个预装来源。

```powershell
$cli = Get-Item ./.local/packages/agent-insights-cli-*.tgz
npm install --ignore-scripts --no-fund --no-audit --prefix ../ainsights-test $cli.FullName
node scripts/verify-install.mjs ../ainsights-test
$env:AGENT_INSIGHTS_PACK_DIR = (Resolve-Path ./.local/packages).Path
node --import tsx --test tests/installation/install.test.ts
```

最后一项测试在独立临时目录安装本次打包的 CLI、SDK 和测试工具，装入脚手架插件与日语包并在浏览器中检查实际回放。它依赖上一步构建的归档，需在 `pnpm test` 之外单独执行。上述本地命令不发布任何包。

普通提交和 PR 不会发布。可在 GitHub Actions 手动运行 `Validate release packages`，仅验证 Windows、macOS 和 Linux。维护者在干净的 `main` 上用 `pnpm release --dry-run` 预览版本和日志，再用 `pnpm release` 推送升版提交。Release 工作流发布并核验 npm 归档后创建正式标签。范围选择、权限和失败恢复见[发布指南](docs/release.md)。
