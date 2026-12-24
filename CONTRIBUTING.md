# 参与开发

在源码仓库使用 Node.js 22.23.2 或更高版本和 pnpm。先运行 `pnpm install --frozen-lockfile`。`pnpm dev --demo` 会构建应用并用合成数据启动工作台。

## 模块边界

- `packages/sdk` 声明插件接口。外部插件只依赖公开接口，测试使用 `@agent-insights/testing`。
- `packages/engine` 管理资源版本、契约校验、快照、关联和 SQLite 查询。插件只提交本地标识，浏览器按入口、快照和对象组合定位。
- `plugins` 存放四个可单独发行的预装插件。新增格式时先用最小样本描述原生事实，再给出可复验的归属、计量及证据位置。
- `apps/cli` 负责启动器、本机和个人服务器、管理接口和 CLI 命令。`apps/workbench` 统一解释展示声明，禁止插件注入脚本或外部资源。
- `packages/i18n` 负责语言选择、模板参数与回退规则。维护语言资源时参考[本地化说明](docs/localization.md)。
- `examples/demo` 生成游戏开发场景的合成日志。演示启动时按客户端的原生格式写入临时目录，由随包插件解析。请保持调用、回执、文件版本与时间戳一致，并核对 UED 和 Claude Code 的会话及工具标识。
- `examples/my-agent` 提供独立的 TypeScript 教学插件。运行 `pnpm dev plugin dev ./examples/my-agent` 调试负坐标拾取案例，接入流程见[插件开发教材](docs/architecture/plugin-development.md)。

四份产品教材按产品原生格式维护。有关 Agent Insights 本身的设计、协议和贡献说明放在 `docs/architecture` 或本指南。

## TypeScript 约定

接口、类型别名和枚举分别以 `I`、`T` 和 `E` 开头，后接 PascalCase 名称，例如 `IEntity`、`TTrace` 和 `EStatus`。相邻接口声明之间留一行空行，JSDoc 紧贴对应声明。

同一行内，逗号、分号和字段冒号后留空格，例如 `new Map<string, IGroup>()`。二元运算符和箭头两侧留空格，例如 `s => s.plugin !== host` 和 `Date.now() - period * 86400000`。

非空对象字面量和对象解构的大括号内侧留空格，例如 `const summary = { groups, count }` 和 `const { groups, count } = summary`。空对象写作 `{}`。运行 `pnpm exec eslint --fix <文件路径>` 可自动修复上述间距和接口间缺失的空行。

## 工作台组件

优先使用[工作台已有的组件和交互库](docs/architecture/design-v2.md#52-技术选型)。新增视图复用 `apps/workbench/display.tsx` 的按钮、页签、弹层和状态展示。调整事件行高时同步核对虚拟列表和窄屏布局。

按[图标用途与样式](docs/architecture/design-v2.md#视觉与图标)复用 `apps/workbench/icons.ts` 中的图标。新增图标在该模块按需引入 Phosphor 组件，继承主题颜色。纯图标按钮提供操作名称和提示。保留品牌标识和 DevTools 原生资源。

时间轴使用固定修订的 Chrome DevTools Frontend。日常构建从仓库中的归档校验并展开资源。更新时按[离线资源维护说明](apps/workbench/flame/README.md)复核依赖清单、上游接口、许可及浏览器测试。

## 产品主页、指南和在线演示

在仓库根目录运行 `pnpm build:pages`，再运行 `pnpm preview:pages`，按终端打印的地址访问 `/Agent-Insights/`。指南和完整演示分别在 `docs/` 和 `demo/`。修改源码或会话后重新构建。运行 `pnpm test:pages` 会重新构建站点，核对公开数据、SQLite 查询结果和浏览器交互。

- 主页在 `apps/site/home.html`。构建时，`apps/site/trace.mjs` 从公开的 TAA 数据库中提取工具、模型响应和用户指令，`apps/site/timeline.mjs` 按实际时间生成轨道。调整合成案例时同步检查调用摘录和工作台链接。逐项回放按调用发起顺序切换，每项展示 2.5 秒，时间轴上的位置和耗时保持原始记录。
- 主页和指南首次访问默认使用英文，切换后浏览器会记住选择。可以通过 `?lang=en` 或 `?lang=zh-CN` 指定语言。嵌入示例和完整演示沿用链接中的界面语言，原始会话记录保持不变。
- 中英文指南共用 README 的「快速开始」。中文在前，英文在后，标题用 ` · ` 分隔，正文用 `<br>` 后接换行分隔，命令块只写一次。保留标题前的 `<a name="…"></a>` 书签，构建时用它们定位章节并兼容旧链接。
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

更新 README 截图时，将环境变量 `INSIGHTS_SCREENSHOT` 设为 `screenshots/screenshot-001.png`，再运行 `pnpm test:web`。演示测试会用简体中文界面和两倍像素密度截取工作台。日常测试请移除该变量，避免覆盖截图。

`tests/performance.test.ts` 对十万条合成活动测量索引构建时间、文件大小和本机查询 P95。`tests/web.browser.ts` 在真实插件、HTTP 和浏览器链路中单独测量事件选择到详情显示的延迟，以及连续缩放时的动画帧回调频率。后者受无头模式和调度影响，不能代替显卡实际呈现帧率。报告性能变化时附上系统、Node.js 版本、数据规模和测量范围。

新增功能应带有覆盖失败和边界行为的测试。只使用合成日志、标识和路径。不要上传用户会话、私有工具参数、缓存数据库或真实工作台截图。发现敏感字段泄漏时，用虚构值说明受影响的输入、展示位置和检索方式。

## 本地打包

在仓库根目录运行以下命令。输出位置须为新目录或空目录。

```sh
pnpm build
node scripts/pack-release.mjs .local/packages
```

脚本按各自的 `package.json` 版本生成 CLI、SDK、测试工具和四个官方插件的七份 `.tgz`，并打印 SHA-256 摘要。它会核对工作区依赖解析结果、入口、MIT 许可证、插件与预装代码的一致性，以及工作台和时间轴所需的离线资源。

用仓库外的空目录验证安装。将下方路径和版本替换为本次产物。验证脚本从该目录的 `node_modules` 启动真实应用，隔离本机配置，检查命令、插件构建、演示会话、离线时间轴和四个预装来源。

```sh
npm install --ignore-scripts --no-fund --no-audit --prefix ../ainsights-test ./.local/packages/agent-insights-cli-0.1.1.tgz
node scripts/verify-install.mjs ../ainsights-test
```

普通提交、PR 和合并均不会触发发版工作流。可在 GitHub Actions 手动运行 `Validate release packages` 验证 Windows、macOS 和 Linux。维护者在干净的 `main` 上运行 `pnpm release --dry-run` 查看版本和更新日志，再用 `pnpm release` 发版。范围选择、npm 授权和市场同步见[发布指南](docs/release.md)。
