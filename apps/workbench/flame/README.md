# DevTools 时间轴

此目录使用 [Chrome DevTools Frontend](https://github.com/ChromeDevTools/devtools-frontend) 预编译的 `PerfUI.FlameChart`。上游负责绘图、刻度、命中和手势处理。工作台提供同一时钟的活动摘要，将图中的下标映射回快照内的活动标识。

时间轴和顺序轴都使用 DevTools 的 `modern` 导航模式。鼠标在图表或轨道名称上滚动时，轨道和名称一起上下移动。按住 Shift 滚动、触控板横滑、横向拖动画布或拖动底部滑块可以平移。按住 Ctrl 滚动会围绕图表中的指针位置缩放。子页在 macOS 上也将 Ctrl 映射到上游的缩放操作。

底部滑块与画布、工具栏和列表定位共用同一个可见区间。聚焦滑块后，用左右方向键微调，Page Up 和 Page Down 移动一屏，Home 和 End 移到两端。按住 Shift 拖动画布可以框选分析区间，平移、缩放和返回全局均保留框选。

DevTools 加载时会扩展 DOM 原型。独立的同源页面将这些扩展限制在子窗口中。父页面通过 `contract.ts` 声明的接口更新状态，证据正文和文件内容留在工作台。子页面只加载本机资源，使用内存中的设置和本地中英文词典。

## 离线资源

`upstream/manifest.json` 记录了官方修订、资源基址和每个文件的 SHA-256。`devtools.json.gz` 保存相对路径与原始 UTF-8 文本的映射。构建时逐项校验后展开，保留上游模块之间的相对路径。发行目录同时包含 Chromium 许可和引入的第三方许可。

## 更新上游版本

1. 在仓库根目录将 `scripts/sync-devtools.mjs` 中的 `revision` 改为目标提交的完整哈希。运行 `node scripts/sync-devtools.mjs`，只有这一步需要联网。
2. 检查清单差异及随附的许可。同步脚本跟踪静态模块依赖，另行收集动态加载的浏览器平台模块和中英文词典。上游新增动态依赖时应将实际使用的资源明确加入清单。
3. 对照目标版本的 `FlameChartDataProvider` 和 `FlameChartDelegate` 核对适配层。用合成样本检查深浅主题、末端点、重叠区间、顺序轴和快捷键。
4. 依次运行 `pnpm check`、`pnpm test` 和 `pnpm test:web`。浏览器测试覆盖静态资源限制、真实绘制、框选和十万条活动下的缩放。
