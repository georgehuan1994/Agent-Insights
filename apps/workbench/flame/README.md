# 工作台时间轴

工作台把同一时钟内的活动投影到轨道上，独立的同源页面用 Canvas 2D 绘制。图中的点、条带和柱子都可通过活动 ID 回到检查器。证据正文与文件内容留在工作台。

## 从活动到画布

- [timeline-data.ts](../timeline-data.ts) 计算时钟坐标，划分轨道，确认派发与调用的归属。只有同一时钟、已确认归属且位于派发区间内的子调用才能嵌入父条带。
- [timeline.tsx](../timeline.tsx) 管理轨道顺序、显示偏好、候选选择和工具栏。通过 [contract.ts](contract.ts) 分开传递轨道数据和交互状态，平移、缩放与选择复用同一份活动索引。
- [layout.ts](layout.ts) 计算重叠层、并行派发和用量分桶。柱图只展示一个指标，优先使用 `tokens.input`，只有输出增量时使用 `tokens.output`。只汇总按 [measurements.ts](../measurements.ts) 去重后可求和的 `delta` 读数，单位为 `token`。区间锚定时钟起点，左闭右开，最后一区间包含末端。主助手和子代理分别计数。
- [timeline-usage.tsx](../timeline-usage.tsx) 将同一时钟和参与者范围下的累计用量、独立上下文及压缩标记投影到用量区。序列来自时间轴接口的 `tokenView=series`。切换输入、输出或查看另一个线程时，累计口径保持不变。
- [usage.ts](usage.ts) 从视窗左侧基数开始累加。只有桶尾纳入整桶读数，桶内悬停通过 `tokenView=probe` 补读。缓存读取和创建是输入分项，窗口容量与压缩前后的变化分别展示。
- [usage-draw.ts](usage-draw.ts) 按执行流分行绘制占用，实测用实线，估算用虚线。连续采样共用一条阶梯路径，首尾标签避开曲线和容量参考线。密集标记按候选数显示，选择时通过 `tokenView=members` 读取真实活动。
- 工作台与网站通过 [compaction-geometry.ts](../compaction-geometry.ts) 共享压缩端点规则。只有起止明确的时段铺橙色底。前后均有实测值时，橙色虚线连接两端。单点和顺序轴以记录位置为落点，向左留出 18 个 CSS 像素示意变化，宽度不代表耗时。
- [usage-panel.ts](usage-panel.ts) 同步悬停、轻点和键盘读数。聚焦左侧标题后用方向键切换采样，按 Escape 收起明细。压缩标题可依次定位可见标记。
- [draw.ts](draw.ts) 绘制标尺、活动、用量和选中标记。输入和输出按各自的分桶峰值确定刻度。每帧只登记可见图形的命中区域，[hit-test.ts](hit-test.ts) 据此识别嵌套调用和密集候选。
- [frame.ts](frame.ts) 管理子页面生命周期、鼠标与键盘交互、滚动条和重绘。面板放大与时间缩放分别控制可见行数和时间范围，保持已框选的分析区间。

## 离线分发与验证

`pnpm build` 将脚本及其依赖打成 `dist/web/flame/frame.js`，从同目录的 `index.html` 相对加载。应用切换版本前会逐项核验这两个路径。CLI 仅允许访问这两个时间轴文件，静态演示复用同一目录。

1. 运行 `pnpm check` 和 `pnpm test`，检查轨道投影、布局、升级器与离线归档。
2. 运行 `pnpm test:web`，核对框选和活动定位，并在十万条混合活动上验证指针选择、缩放和平移。测量冷启动、键盘选择延迟和连续缩放、平移帧率时，单独运行[压力测试](../../../CONTRIBUTING.md#测试)。
3. 运行 `pnpm test:pages`，确认静态演示在子路径下可直接点击文件轨进入修改详情。
4. 验证发行包时，按 [release-check 工作流](../../../.github/workflows/release-check.yml) 将生成的 CLI 归档安装到独立目录。运行 `node scripts/verify-install.mjs <安装目录>`，验证离线演示的文件轨点击和个人服务器。
