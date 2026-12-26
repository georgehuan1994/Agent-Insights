/**
 * 构建码头回放使用的跨分辨率验收点表，每个点对应一块 80×60 的目标区域
 */
function probeMap() {
	const rows = ["probe  region  uv_x  uv_y  pixel_2560x1440  pixel_1920x1080  pixel_1280x720  max_error_px"];
	for (let row = 0; row < 24; row++) {
		for (let col = 0; col < 32; col++) {
			const u = (col + .5) / 32, v = (row + .5) / 24;
			const region = row < 6 ? "sky" : row < 11 ? "crane" : row < 15 ? "rail" : row < 19 ? "pier" : "water";
			const points = [2560, 1920, 1280].map(width => "(" + u * width + "," + (v * width * 9 / 16).toFixed(1) + ")");
			rows.push([row * 32 + col, region, u.toFixed(6), v.toFixed(6), ...points, region === "water" ? .7 : .35].join("  "));
		}
	}
	return rows.join("\n");
}

// 项目根目录中的常驻说明对主助手和 Explore 都可见。前史记录正文，压缩后无需重复生成附件
const projectNotes = [
	"# Renderer 回放约定",
	"测试使用随项目归档的 Dock 离线回放，抓帧号从场景载入后第一帧开始，不能与录像的时间码混用。每次运行保留相机、场景版本、随机种子与动态分辨率轨迹。先确认输入可重复，再比较渲染结果。",
	"## 读取与定位",
	"源码从 src 目录开始查找。先用 Grep 查定义和引用，再用 Read 核对调用顺序。片段需要保留文件名与原始行号。派发 Explore 时指定只读范围，主助手负责核对场景和回放记录。",
	"captures/Dock 中每个 JSON 文件对应一个帧号。viewSize 是有效渲染区域，historySize 是分配大小。运动矢量是归一化的视口位移。采样探针使用像素边界坐标，不要在复算时再加半个像素。",
	"## 复现",
	"ReplayInspect 可导出帧耗时、相机变换和探针速度。RenderReplay 可在相同镜头下重放多条分辨率轨迹。检查相机锁定时关闭镜头平移，保持投影抖动序列相同。输出中 frame 是实际重放的帧，history 是上一帧写入的资源。",
	"FrameGraphDump 记录读写资源和栅栏。抓帧时一并保留有效区域、纹理尺寸、调度范围与历史是否失效。确认首帧、切换帧、下一帧的差异，分别测试降档、升档和固定尺寸。",
	"## 变更与核验",
	"只在用户许可的范围内编辑。通过 Bash 记录基线，保留命令、退出状态和失败样本的预期值、实际值。修改后使用相同的构建目标和过滤条件，核对输出与工作区差异。",
	"CPU 侧探针验证的是坐标关系。构建成功或单元测试通过不能替代目标机回放。提交报告时列出仍需检查的场景、帧号和可见伪影。",
	"## Dock 回放验收点（由探针导出器生成）",
	"回放报告的探针索引按屏幕位置从左到右、从上到下排列。跨档位比较时使用同一探针号和对应档位的像素坐标。按区域统计边缘误差，另在中心点复核运动矢量。",
	probeMap()
].join("\n");

/**
 * 统一用 UTF-8 每三字节约一个 Token 估计演示消息，结构化内容使用紧凑 JSON
 * @param value 传入模型的字符串或内容块，不含时间戳、证据副本和缓存字段
 */
function size(value) {
	return Math.ceil(Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value)) / 3);
}

/**
 * 按独立执行流重放合成日志，为每个响应末块和压缩边界写入模拟读数
 * @param records 一份主助手或子代理的原生记录，子代理内部工具不会出现在主流中
 */
export function measureTaa(records) {
	const fixed = size(projectNotes);
	const messages = new Map();
	let used = fixed, fresh = 0, cached = 0, output = 0;
	let boundary;
	for (const row of records) {
		// 失败命令的回执在这里已经到达，压缩前的占用与发起命令时的输入不同
		if (row.subtype === "compact_boundary") {
			boundary = row.compactMetadata;
			boundary.preTokens = used;
			continue;
		}

		// 项目说明常驻，后续目录中的局部说明只在实际载入时入账
		if (row.attachment?.type === "nested_memory" && row.attachment.content.content !== projectNotes) {
			used += size(row.attachment.content.content);
		}
		const message = row.message;
		if (!message) continue;
		const amount = size(message.content);
		if (row.isCompactSummary) {
			if (!boundary || row.uuid !== boundary.preservedSegment.anchorUuid) throw new Error("TAA 压缩摘要未匹配检查点");
			const [diagnosis, permission] = boundary.preservedMessages.uuids.map(id => messages.get(id));
			if (!diagnosis || !permission) throw new Error("TAA 诊断答复或授权缺失");

			// 重建后的窗口不再携带旧工具结果，保留消息也不产生新请求
			used = boundary.postTokens = fixed + amount + diagnosis + permission;
			cached = 0;
			fresh = amount;
			boundary = undefined;
			continue;
		}
		messages.set(row.uuid, amount);
		if (row.type === "user") {
			used += amount;
			fresh += amount;
			continue;
		}

		// 同一响应内的多个并行请求共用一笔输入，整个响应结束后才将其输出并入下次输入
		output += amount;
		if (!message.stop_reason) continue;
		const created = used - cached - fresh;
		message.usage = {
			input_tokens: fresh, cache_read_input_tokens: cached, cache_creation_input_tokens: created, output_tokens: output
		};
		cached += created;
		used += output;
		output = fresh = 0;
	}
}

/**
 * 固定相机连续回放，锁定前后分别保留运动与帧时间数据
 */
function cameraTrace() {
	const rows = ["frame  gpu_ms  locked  camera_x  yaw_deg  motion_uv_x  motion_uv_y  jitter_x  jitter_y"];
	for (let frame = 1058; frame <= 1857; frame++) {
		const i = frame - 1058;
		const locked = frame >= 1810;
		const gpu = 14.2 + 0.8 * Math.sin(i / 4) + (frame >= 1836 && frame <= 1841 ? 4.3 : 0);
		const position = Math.min(i, 751);
		rows.push([frame, gpu.toFixed(3), locked ? "yes" : "no", (15 + position * .025).toFixed(3), (42 + position * .2).toFixed(1),
			locked ? "0.00000" : "0.00125", locked ? "0.00000" : "-0.00002",
			((i * 5 % 8 - 3.5) / 8).toFixed(4), ((i * 2 % 9 - 4) / 9).toFixed(4)].join("  "));
	}
	return rows.join("\n");
}

/**
 * 以相同相机与历史内容重放三组比例切换，对照固定尺寸下的边缘误差
 */
function scaleTrace() {
	const rows = ["track  frame  scale  viewport  history_extent  rail_error_px  water_error_px  reset"];
	for (const [track, before, after] of [["down", 100, 75], ["up", 75, 100], ["fixed", 75, 75]]) {
		for (let frame = 1602; frame <= 1851; frame++) {
			const scale = frame < 1842 ? before : after;
			const peak = frame === 1842 && before !== after;
			const rail = peak ? (track === "up" ? 2.83 : 2.48) : .05 + (frame % 7) * .012;
			const water = .23 + (frame % 11) * .018;
			rows.push([track, frame, scale + "%", scale === 100 ? "2560x1440" : "1920x1080", "2560x1440",
				rail.toFixed(3), water.toFixed(3), "no"].join("  "));
		}
	}
	return rows.join("\n");
}

/**
 * 展开历史资源的读写与栅栏，连续帧交替使用两张纹理
 */
function graphTrace() {
	const rows = ["frame  pass  read  write  dispatch  wait_fence  signal_fence  allocation"];
	for (let frame = 1536; frame <= 1847; frame++) {
		const inverse = frame % 2;
		const fence = 3 * frame;
		const groups = frame < 1842 ? "320x180" : "240x135";
		rows.push(
			[frame, "Velocity", "Depth", "Vectors", groups, fence - 1, fence, "existing"].join("  "),
			[frame, "TAA.Resolve", "History" + inverse, "History" + (1 - inverse), groups, fence, fence + 1, "existing"].join("  "),
			[frame, "ToneMap", "History" + (1 - inverse), "Display", groups, fence + 1, fence + 2, "existing"].join("  ")
		);
	}
	return rows.join("\n");
}

/**
 * 在聚焦故障帧之前，依次核对相机、动态分辨率和资源生命周期
 * @param read 合成源码读取请求和回执
 * @param bash 合成回放命令和回执
 */
export function investigation(read, bash) {
	return [{
		question: "先看码头回放的帧时间。切换镜头时栏杆像有重影，帮我把相机运动的影响分开。",
		steps: [
			[undefined, { attachment: { type: "nested_memory", path: "/workspace/Renderer/CLAUDE.md",
				content: { type: "Project", content: projectNotes, contentDiffersFromDisk: false } } }],
			["我先核对回放的锁定逻辑，看锁定后哪些输入还会变化。", read("/workspace/Renderer/src/ReplayCamera.cpp", [
				"void ReplayCamera::Apply(const Frame& input, View& view) {",
				"    if (!frozen) {",
				"        world = input.cameraWorld;",
				"        projection = input.projection;",
				"    }",
				"    view.world = world;",
				"    view.viewProjection = projection * inverse(world);",
				"    view.jitter = jitterSequence[input.index % jitterSequence.size()];",
				"    view.cameraCut = input.cut && !frozen;",
				"}"
			].join("\n"))],
			["相机锁定不影响投影抖动。我会对比同一段回放锁定前后的中心点速度和 GPU 耗时。",
				bash("./build/ReplayInspect --scene Dock --frames 1058:1857 --freeze-camera-at 1810", cameraTrace(), 15740)]
		],
		answer: "从第 1810 帧开始相机姿态固定，中心点速度归零。第 1836 至 1841 帧 GPU 耗时仍然升高，下一步可以在锁定镜头下比较不同渲染比例。"
	}, {
		pause: 35000,
		question: "按同一条回放做降档、恢复和固定比例三组对照。看一下栏杆和水面的变化是不是同步的。",
		steps: [
			["我先看控制器积累几帧超时后会调整分辨率。", read("/workspace/Renderer/src/ResolutionController.cpp", [
				"float ResolutionController::Next(float gpuMs) {",
				"    if (mode == ReplayMode::Forced) return forcedScale;",
				"    consecutiveSlow = gpuMs > budgetMs ? consecutiveSlow + 1 : 0;",
				"    if (consecutiveSlow >= 6) {",
				"        consecutiveSlow = 0;",
				"        scale = max(0.75f, scale - 0.25f);",
				"    }",
				"    return scale;",
				"}"
			].join("\n"))],
			["我会固定切换帧和抖动序列，把三条轨迹的边缘误差逐帧排在一起。",
				bash("./build/RenderReplay --scene Dock --frames 1602:1851 --tracks down,up,fixed --switch 1842", scaleTrace(), 23730)]
		],
		answer: "降档和恢复的栏杆误差只在切换帧跳高。固定比例没有同样的峰值，水面误差在三条轨迹中都接近。建议继续查历史缓冲有没有失效。"
	}, {
		pause: 18500,
		question: "先确认两张历史纹理有没有重建，分析一下 TAA 和色调映射之间的读写顺序。",
		steps: [
			["先从渲染图入口查清楚资源依赖和失效条件。", read("/workspace/Renderer/src/TemporalPass.cpp", [
				"void TemporalPass::Schedule(Graph& graph, ViewState& state, const View& view) {",
				"    if (view.cameraCut || !state.history.Ready()) {",
				"        state.InitHistory(view.maxExtent);",
				"        state.history.Invalidate();",
				"    }",
				"    const auto previous = state.history.Read();",
				"    const auto target = state.history.Write();",
				"    graph.AddPass(\"TAA.Resolve\", {previous, view.velocity, view.depth}, target,",
				"        [&] { taa.Resolve(state, view); });",
				"    graph.AddPass(\"ToneMap\", {target}, view.display);",
				"}"
			].join("\n"))],
			["我会交叉检查连续帧的读写资源和栅栏，看看切换尺寸有没有打断双缓冲。",
				bash("./build/FrameGraphDump --scene Dock --frames 1536:1847 --resources --fences", graphTrace(), 12180)]
		],
		answer: "切换时没有重建资源，两张纹理逐帧交换。TAA 写入完成后色调映射才读取结果。下一步可以检查同一帧里历史位置的计算。"
	}];
}

/**
 * 在中心点周围逐像素回看相邻三帧的采样范围，视口发生切换时保留运动和深度证据
 */
export function captureRows() {
	const rows = ["frame  offset_px  pixel_xy  previous_uv  motion_uv  depth_m  history_valid"];
	for (let frame = 1841; frame <= 1843; frame++) {
		const width = frame === 1841 ? 2560 : 1920;
		const height = width * 9 / 16;
		for (let y = -6; y <= 6; y++) {
			for (let x = -6; x <= 6; x++) {
				const px = width / 2 + x, py = height / 2 + y;
				const depth = Math.abs(y) < 2 || x === -4 ? 2.4 + x * .005 : 15.5 + y * .02;
				rows.push([frame, "(" + x + "," + y + ")", "(" + px + "," + py + ")",
					"(" + (px / width).toFixed(6) + "," + (py / height).toFixed(6) + ")", "(0,0)", depth.toFixed(3), "yes"].join("  "));
			}
		}
	}
	return rows;
}

/**
 * 用相同探针复核三种轨迹，详细记录切换前后不同像素位置的采样
 * @param fixed 是否用上一帧的有效尺寸换算坐标
 */
export function regressionRows(fixed) {
	const rows = ["track  frame  probe_uv  prev_extent  curr_extent  expected_px  actual_px"];
	for (const [track, from, to] of [["down", 100, 75], ["up", 75, 100], ["fixed", 75, 75]]) {
		for (const frame of [1841, 1842, 1843]) {
			const before = frame <= 1842 ? from : to;
			const after = frame < 1842 ? from : to;
			const extent = scale => (2560 * scale / 100) + "x" + (1440 * scale / 100);

			// 九个横向位置与五个纵向位置覆盖四角、边缘和中心，包含上方摘要中的中心用例
			for (let x = 0; x <= 8; x++) {
				for (let y = 0; y <= 4; y++) {
					const u = x / 8, v = y / 4;
					const point = scale => "(" + u * 2560 * scale / 100 + "," + v * 1440 * scale / 100 + ")";
					rows.push([track, frame, "(" + u + "," + v + ")", extent(before), extent(after), point(before),
						point(fixed ? before : after)].join("  "));
				}
			}
		}
	}
	return rows;
}
