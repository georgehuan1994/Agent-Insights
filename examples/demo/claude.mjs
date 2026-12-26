import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureRows, investigation, measureTaa, regressionRows } from "./taa.mjs";

/**
 * 由同一份补丁生成编辑请求、原文和回执，保证读取结果与差异视图逐行对应
 * @param filePath 合成工作区中的文件绝对路径
 * @param lines 含上下文、删除和新增前缀的完整文件差异
 */
function edit(filePath, lines) {
	const before = lines.filter(line => !line.startsWith("+")).map(line => line.slice(1));
	const after = lines.filter(line => !line.startsWith("-")).map(line => line.slice(1));
	const originalFile = before.join("\n");
	const input = { file_path: filePath, old_string: originalFile, new_string: after.join("\n"), replace_all: false };
	const structuredPatch = [{ oldStart: 1, oldLines: before.length, newStart: 1, newLines: after.length, lines }];
	return { name: "Edit", input, output: "已更新 " + filePath, receipt: { type: "update", filePath, originalFile, structuredPatch, durationMs: 1210 } };
}

/**
 * 模拟读取短文件，保留请求上限和实际返回的行数
 * @param filePath 日志中的文件路径，不访问磁盘
 * @param content 合成的文件原文
 */
function read(filePath, content) {
	const numLines = content.split("\n").length;
	const file = { filePath, content, startLine: 1, numLines, totalLines: numLines };
	return { name: "Read", input: { file_path: filePath, offset: 1, limit: 80 }, output: content,
		receipt: { type: "text", file, durationMs: 350 + content.length } };
}

/**
 * 生成带路径和行号的搜索结果
 * @param pattern 搜索表达式
 * @param hits 每行一处匹配，格式为文件名、行号和原文
 */
function grep(pattern, hits) {
	const numFiles = new Set(hits.map(line => line.split(":")[0])).size;
	return { name: "Grep", input: { pattern, path: "src", output_mode: "content", "-n": true }, output: hits.join("\n"),
		receipt: { mode: "content", numFiles, numLines: hits.length, totalMatches: hits.length, truncated: false, durationMs: 1100 + hits.length * 75 } };
}

/**
 * 将示例命令与预设结果写入同一份调用记录，不实际执行命令
 * @param command 终端命令
 * @param stdout 预设的标准输出
 * @param durationMs 命令运行耗时，单位为毫秒
 * @param exitCode 进程退出码，零表示成功
 * @param stderr 预设的错误输出
 */
function bash(command, stdout, durationMs, exitCode = 0, stderr = "") {
	const output = stderr ? stdout + "\n" + stderr : stdout;
	return { name: "Bash", input: { command }, output, receipt: { stdout, stderr, exitCode, durationMs } };
}

/**
 * 按 Claude Code 主会话或子代理格式写入每轮对话、附件、工具调用和模型用量
 * @param save 将合成记录写入指定来源的函数
 * @param day 2026 年 6 月的日期，每个项目占用一天
 * @param project 合成工作区的项目名
 * @param title 会话列表中的标题
 * @param turns 依次包含提问、分组操作和答复的轮次，可在一组回执之后插入压缩
 * @param options 子代理身份与派发依据、可选的逐流计量方法
 * @returns 日志从首条输入到最终答复的毫秒数
 */
function session(save, day, project, title, turns, { branch, measure } = {}) {
	const cwd = "/workspace/" + project;
	const prefix = "202606" + day + "-0930-4000-8000-";
	const sessionId = prefix + "000000000001";
	const start = branch?.start ?? new Date("2026-06-" + day + "T09:30:00.000Z");
	const flow = branch?.agentId ?? day;
	const records = [];
	let time = start.getTime();
	let cached = 0;

	/**
	 * 以固定时间和行号生成稳定的消息链，方便按证据位置复现
	 * @param row 原生记录字段
	 * @param delay 距上一条记录的毫秒数
	 */
	function emit(row, delay) {
		time += delay;
		const uuid = prefix + String(records.length + (branch ? 1002 : 2)).padStart(12, "0");
		const parentUuid = records.at(-1)?.uuid ?? null;
		records.push({ sessionId, cwd, uuid, parentUuid, timestamp: new Date(time).toISOString(), entrypoint: "cli",
			agentId: branch?.agentId, isSidechain: !!branch, ...row });
		return uuid;
	}

	/**
	 * 将同一模型响应中的并行调用按声明顺序分块记录，再按完成时间写回各自的结果
	 * @param text 可选的用户可见发言
	 * @param actions 本次响应派发的工具，空数组表示终答
	 * @returns 终答所在记录的 UUID，派发工具时不返回
	 */
	function reply(text, actions = []) {
		const messageId = "msg_" + flow + "_" + records.length;
		const pending = [];
		let outputTokens = 0;
		for (const [index, action] of (actions.length ? actions : [undefined]).entries()) {
			// 进度只随首块出现，同一响应的后续块使用相同的消息 ID 和各自独立的行 UUID
			const content = text && !index ? [{ type: "text", text }] : [];
			const id = "toolu_" + flow + "_" + records.length;
			if (action) content.push({ type: "tool_use", id, name: action.name, input: action.input });
			const message = { id: messageId, role: "assistant", model: "claude-sonnet-4-6", type: "message", content };

			// 末块给出整次响应的用量和停止原因，分块不会增加模型请求数
			if (!measure) outputTokens += Math.ceil(JSON.stringify(content).length / 2);
			if (index + 1 >= actions.length) {
				message.stop_reason = action ? "tool_use" : "end_turn";

				// 短会话沿用简化用量，长会话待全流生成后按每次请求之前实际可见的内容计量
				if (!measure) {
					message.usage = { input_tokens: 36 + records.length, output_tokens: outputTokens,
						cache_creation_input_tokens: cached ? 240 : 4120, cache_read_input_tokens: cached };
					cached += message.usage.cache_creation_input_tokens;
				}
			}

			// 后续声明最多相隔 90 毫秒，极短调用的结果也不能早于本批最后一条声明
			const wait = measure ? (text ? 3850 : 3500) : (text ? 3200 : 1450);
			const delay = index ? Math.min(90, ...pending.map(item => item.end - time)) : wait;
			const sourceToolAssistantUUID = emit({ type: "assistant", message }, delay);
			if (!action) return sourceToolAssistantUUID;

			// 子代理使用独立时钟，主线在其执行期间仍能派发同一批工具
			const receipt = { ...action.receipt };
			if (action.name === "Agent") {
				const turn = { question: action.input.prompt, steps: [[undefined, ...action.checks]], answer: action.output };
				const elapsed = session(save, day, project, title, [turn], { measure, branch: {
					agentId: receipt.agentId, start: new Date(time + 320), agentType: action.input.subagent_type, toolUseId: id } });
				receipt.totalDurationMs = elapsed + 480;
				receipt.totalToolUseCount = action.checks.length;
			}

			// 结果按调用编号和声明行 UUID 双重关联，退出码同时决定原生结果和宿主状态
			const end = time + (receipt.durationMs ?? receipt.totalDurationMs);
			const result = { type: "tool_result", tool_use_id: id, content: action.output, is_error: !!receipt.exitCode };
			pending.push({ end, sourceToolAssistantUUID, result, receipt });
		}

		// 各项耗时从本项声明开始算，先返回的结果不会延长其余并行操作
		for (const { end, sourceToolAssistantUUID, result, receipt } of pending.sort((a, b) => a.end - b.end)) {
			emit({ type: "user", sourceToolAssistantUUID, toolUseResult: receipt,
				message: { role: "user", content: [result] } }, end - time);
		}
	}

	let previousAnswer, timing;
	for (const { question, steps, answer, pause = 7500 } of turns) {
		const promptUuid = emit({ type: "user", message: { role: "user", content: question } }, records.length ? pause : 0);
		for (const [progress, ...actions] of steps) {
			for (const [index, action] of actions.entries()) {
				// 进入本步时上一批回执已全部返回，独立计时和原生检查点以同一 UUID 关联
				if (action.compact) {
					if (!previousAnswer || timing || !measure) throw new Error("压缩需要上一轮的诊断答复和独立的合成计时");
					const { delayMs, durationMs, summary } = action.compact;
					const begin = time + delayMs;
					const compactMetadata = { trigger: "auto", durationMs, preservedMessages: { uuids: [previousAnswer, promptUuid] } };
					const boundaryUuid = emit({ type: "system", subtype: "compact_boundary", compactMetadata }, delayMs + durationMs);
					timing = { sessionId, stream: sessionId, boundaryUuid, start: begin, end: time };
					const anchorUuid = emit({ type: "user", isCompactSummary: true, message: { role: "user", content: summary } }, 0);
					compactMetadata.preservedSegment = { anchorUuid };
					continue;
				}

				// 目录记忆由客户端附加，不伪造为模型发起的文件读取
				if (action.attachment) {
					emit({ type: "attachment", attachment: action.attachment }, 85);
					continue;
				}

				// 仅显式并行的操作共用一次响应，其余步骤等待上一批结果
				reply(index === 0 ? progress : undefined, action.parallel ?? [action]);
			}
		}
		previousAnswer = reply(answer);
	}

	measure?.(records);
	save({ project, cwd, title, sessionId, start, end: new Date(time), branch, records, timing });
	return time - start.getTime();
}

/**
 * 生成四个仅使用合成内容的 Claude Code 项目
 * @param root 演示专用的 Claude 配置目录
 */
export function writeClaude(root) {
	forEachSession(({ project, title, sessionId, start, end, branch, records, timing }) => {
		// 目录按文件修改时间排序，重新启动演示时保留原有次序
		const base = join(root, "projects", "-workspace-" + project);
		const directory = branch ? join(base, sessionId, "subagents") : base;
		mkdirSync(directory, { recursive: true });
		const stem = join(directory, branch ? "agent-" + branch.agentId : sessionId);
		if (branch) {
			const meta = { agentType: branch.agentType, toolUseId: branch.toolUseId, spawnDepth: 1 };
			writeFileSync(stem + ".meta.json", JSON.stringify(meta));
			utimesSync(stem + ".meta.json", start, start);
		} else records.push({ type: "custom-title", sessionId, customTitle: title });
		const path = stem + ".jsonl";
		writeFileSync(path, records.map(row => JSON.stringify(row)).join("\n") + "\n");
		if (timing) writeFileSync(path + ".timing.json", JSON.stringify(timing));
		utimesSync(path, end, end);
	});
}

/**
 * 生成编辑器创建的两个 Claude 会话的 ACP 窗口日志，以完整会话标识和工具调用标识关联原生记录
 * @param root 演示专用的 UED 数据目录，独立于 Claude 配置目录
 */
export function writeUed(root) {
	forEachSession(({ project, cwd, title, sessionId, start, end, branch, records }) => {
		// 子代理在主会话中只有派发与回执，不能另建宿主会话或借用主会话的调用范围
		if (branch || !["Renderer", "AssetTools"].includes(project)) return;
		const lines = [];
		let request = 1;

		/**
		 * 按同一连接和固定本地时钟记录一帧，正文中的换行保留为 JSON 转义
		 * @param timestamp 合成消息的时间戳
		 * @param header 带方向、方法和正文类型的帧头
		 * @param body 请求参数、响应结果或通知
		 */
		function frame(timestamp, header, body) {
			lines.push("[" + timestamp.slice(11, 23) + "] [info] [renderer:1] [claude-code#demo] " + header + JSON.stringify(body));
		}

		// 配对的新建响应提供会话来源，原生记录继续保留 Claude 的命令行入口
		frame(new Date(start.getTime() - 500).toISOString(), "→ Request 'session/new' (1) params=", { cwd, mcpServers: [] });
		frame(new Date(start.getTime() - 100).toISOString(), "← Response 'session/new' (1) result=", { sessionId });

		// 压缩摘要由客户端写回原生上下文，不产生新的 ACP 用户请求
		for (const { timestamp, message, isCompactSummary } of records) {
			if (!message || isCompactSummary) continue;
			if (typeof message.content === "string") {
				frame(timestamp, "→ Request 'session/prompt' (" + ++request + ") params=",
					{ sessionId, prompt: [{ type: "text", text: message.content }] });
				continue;
			}

			// 通知共享原生日志的消息与调用编号，结果通知与声明合并为同一项宿主观察
			for (const block of message.content) {
				let update;
				if (block.type === "text") {
					update = { sessionUpdate: "agent_message_chunk", messageId: message.id, content: block };
				} else if (block.type === "tool_use") {
					const target = block.input.file_path ?? block.input.pattern ?? block.input.description ?? block.input.command;
					update = { sessionUpdate: "tool_call", toolCallId: block.id, status: "in_progress",
						title: block.name + " " + target, rawInput: block.input, _meta: { claudeCode: { toolName: block.name } } };
				} else if (block.type === "tool_result") {
					update = { sessionUpdate: "tool_call_update", toolCallId: block.tool_use_id,
						status: block.is_error ? "failed" : "completed", rawOutput: block.content };
				} else continue;
				frame(timestamp, "← Notification 'session/update' params=", { sessionId, update });
			}
			if (message.stop_reason === "end_turn") {
				frame(timestamp, "← Response 'session/prompt' (" + request + ") result=", { stopReason: "end_turn" });
			}
		}

		// 工作区历史与协议日志指向相同会话，诊断目录沿用原生标题和工作目录
		const folder = join(root, "logs", start.toISOString().slice(0, 19).replace(/[-:]/g, ""), "window-1");
		const history = join(root, "workspaces", project + ".json");
		const log = join(folder, "acpProtocol.log");
		const entry = { sessionIdOnAgent: sessionId, agentId: "claude-code", title, cwd, lastUsedAt: end.getTime() };
		mkdirSync(folder, { recursive: true });
		mkdirSync(join(root, "workspaces"), { recursive: true });
		writeFileSync(history, JSON.stringify({ "acp.sessionHistory": { entries: [entry] } }));
		writeFileSync(log, lines.join("\n") + "\n");
		utimesSync(history, end, end);
		utimesSync(log, end, end);
	});
}

/**
 * 为原生日志和宿主日志提供一致的演示事件
 * @param save 主会话或子代理记录的写入函数
 */
function forEachSession(save) {
	// 历史纹理按最大分辨率分配，左上角为有效视口原点，运动矢量使用归一化的视口坐标
	const history = edit("/workspace/Renderer/src/TAAHistory.hlsli", [
		" cbuffer TAAView : register(b2)",
		" {",
		"     float2 ViewSize;",
		"     float2 PrevViewSize;",
		"     float2 InvHistorySize;",
		" };",
		" ",
		" float2 HistoryUV(float2 uv, float2 motionUV)",
		" {",
		"     float2 prevUV = uv - motionUV;",
		"-    return prevUV * ViewSize * InvHistorySize;",
		"+    return prevUV * PrevViewSize * InvHistorySize;",
		" }"
	]);

	// 从同一份抓帧参数推导两条采样路径，避免日志中的 UV 和像素偏移互相矛盾
	const frame = {
		frame: 1842, pass: "TAA.Resolve", viewSize: [1920, 1080], prevViewSize: [2560, 1440],
		historySize: [2560, 1440], probeUV: [0.5, 0.5], motionUV: [0, 0]
	};
	const prevUV = frame.probeUV.map((v, i) => v - frame.motionUV[i]);
	const current = prevUV.map((v, i) => v * frame.viewSize[i]);
	const expected = prevUV.map((v, i) => v * frame.prevViewSize[i]);
	const delta = current.map((v, i) => v - expected[i]);

	// 并行读取单帧和检查相邻帧，子代理从渲染线程的源码核对常量是否提前更新
	const captureProbe = bash("./build/CaptureProbe --scene Dock --frames 1841:1843 --sample center --radius 6", [
		"frame  view       previous   history    motionUV  reset",
		"1841   2560x1440  2560x1440  2560x1440  (0,0)     no",
		"1842   1920x1080  2560x1440  2560x1440  (0,0)     no",
		"1843   1920x1080  1920x1080  2560x1440  (0,0)     no",
		...captureRows()
	].join("\n"), 7160);
	const binding = {
		name: "Agent",
		input: { subagent_type: "Explore", description: "核对 TAA 常量绑定和历史交换顺序",
			prompt: "只看渲染线程。PrevViewSize 在派发之前还是之后被覆盖？历史纹理和视口是否等大？" },
		checks: [
			grep("prevExtent|historyExtent", [
				"src/TAA.cpp:4:    cb.PrevViewSize = state.prevExtent;",
				"src/TAA.cpp:5:    cb.InvHistorySize = 1.0f / state.historyExtent;",
				"src/TAA.cpp:9:    state.prevExtent = view.extent;",
				"src/ViewState.cpp:3:    historyExtent = maxExtent;"
			]),
			read("/workspace/Renderer/src/TAA.cpp", [
				"void TAA::Resolve(ViewState& state, const View& view) {",
				"    TAAView cb{};",
				"    cb.ViewSize = view.extent;",
				"    cb.PrevViewSize = state.prevExtent;",
				"    cb.InvHistorySize = 1.0f / state.historyExtent;",
				"    BindConstants(2, cb);",
				"    DispatchResolve(view.extent, state.history);",
				"    state.history.Swap();",
				"    state.prevExtent = view.extent;",
				"}"
			].join("\n")),
			read("/workspace/Renderer/src/ViewState.cpp", [
				"void ViewState::InitHistory(uint2 maxExtent) {",
				"    history.AllocatePair(maxExtent, Format::RGBA16F);",
				"    historyExtent = maxExtent;",
				"}"
			].join("\n"))
		],
		output: "b2 绑定时仍是上一帧的尺寸。DispatchResolve 之后才交换历史纹理并写回本帧尺寸。"
			+ "TAA.cpp 第 3 至 6 行把 ViewSize、PrevViewSize 和 InvHistorySize 写入 b2，更新 state.prevExtent 在第 9 行。"
			+ "ViewState.cpp 第 2 至 3 行表明两张纹理都按最大尺寸分配。有效区域发生变化时，历史纹理与当前视口不一定等大。",
		receipt: { agentId: "a0615093000000001", status: "completed" }
	};

	// 两次测试共享命令和探针，只有切换尺寸时本帧与上一帧的坐标才不同
	const regression = "cmake --build build --target TAAResolve && ctest --test-dir build -R TAA.HistoryUV -V";
	const beforeFix = bash(regression, [
		"ninja: no work to do.",
		"TAA.HistoryUV  100% -> 75%   expected (1280, 720)  actual (960, 540)",
		"TAA.HistoryUV   75% -> 100%  expected (960, 540)   actual (1280, 720)",
		"TAA.HistoryUV   75% -> 75%   expected (960, 540)   actual (960, 540)",
		...regressionRows(false),
		"1/1 Test #42: TAA.HistoryUV ... ***Failed",
		"0% tests passed, 1 tests failed out of 1"
	].join("\n"), 4280, 8, "Errors while running CTest");
	const afterFix = bash(regression, [
		"[1/1] Compiling Resolve.hlsl · CSMain",
		"TAA.HistoryUV  100% -> 75%   expected (1280, 720)  actual (1280, 720)",
		"TAA.HistoryUV   75% -> 100%  expected (960, 540)   actual (960, 540)",
		"TAA.HistoryUV   75% -> 75%   expected (960, 540)   actual (960, 540)",
		...regressionRows(true),
		"1/1 Test #42: TAA.HistoryUV ... Passed",
		"100% tests passed, 0 tests failed out of 1"
	].join("\n"), 5480);

	// 关键片段从定位第 1842 帧开始，保留前三轮完整记录和用户明确授权后的唯一编辑
	session(save, 15, "Renderer", "动态分辨率切换时的 TAA 拖影", [...investigation(read, bash), {
		question: "码头场景第 1842 帧，渲染比例从 100% 降到 75%，栏杆重影了一帧。锁住相机也能复现。先查原因，别改代码。",
		pause: 24500,
		steps: [
			["我先查 TAA 怎么从运动矢量算出上一帧的采样坐标，再对照第 1842 帧的常量。",
				grep("HistoryUV|PrevViewSize", [
					"src/TAAHistory.hlsli:4:    float2 PrevViewSize;",
					"src/TAAHistory.hlsli:8:float2 HistoryUV(float2 uv, float2 motionUV)",
					"src/TAA.cpp:4:    cb.PrevViewSize = state.prevExtent;",
					"src/Resolve.hlsl:82:    float2 historyUV = HistoryUV(uv, motionUV);"
				]),
				read(history.input.file_path, history.receipt.originalFile),
				{ attachment: { type: "nested_memory", path: "/workspace/Renderer/src/CLAUDE.md",
					content: { type: "Project", content: "历史纹理始终按最大渲染尺寸分配。有效区域从左上角开始。", contentDiffersFromDisk: false } } }],
			["`HistoryUV` 用的是本帧的 `ViewSize`。项目笔记说历史纹理按最大尺寸分配，我会核对抓帧里的有效区域，并让子代理检查常量的更新顺序。",
				{ parallel: [binding, captureProbe, read("/workspace/Renderer/captures/Dock/1842.json", JSON.stringify(frame, null, 2))] }],
			["子代理确认派发后才交换历史纹理。前后三帧的中心点运动矢量都为零，只有第 1842 帧的两组视口尺寸不同。我用这个探针算一下偏移量。",
				bash("python3 -c 'import json; f=json.load(open(\"captures/Dock/1842.json\")); print([round((a-b)*u) for a,b,u in zip(f[\"viewSize\"],f[\"prevViewSize\"],f[\"probeUV\"])])'",
					"[" + delta.join(", ") + "]", 174)]
		],
		answer: "第 1842 帧的中心点应当读取历史纹理的 **(" + expected.join(", ") + ")**，着色器却读了 **(" + current.join(", ") + ")**，向左偏了 320 像素、向上偏了 180 像素。下一帧两次渲染尺寸相同，偏差就消失了。建议把历史采样换算改用 `PrevViewSize`。还没改代码。"
	}, {
		question: "只改这处坐标换算，别在切分辨率时清空历史。升回 100% 的情况也验一下。",
		steps: [
			["我先在原版本上跑一次历史采样测试，核对升降分辨率时的偏移方向，再用固定分辨率做对照。", beforeFix],
			[undefined, { compact: {
				delayMs: 620, durationMs: 6400,
				summary: "第 1842 帧的历史采样向左偏了 320 像素，向上偏了 180 像素。原版测试在降低和恢复渲染比例时都失败，固定尺寸通过。"
					+ "用户只允许修改坐标换算，要求保留历史缓冲并验证升回 100% 的情况。"
					+ "尚未修改代码。下一步将 HistoryUV 中的 ViewSize 换为 PrevViewSize，再运行相同测试。"
			} }],
			["降到 75% 时采样偏向左上，升回 100% 时偏向右下，固定尺寸的用例通过了。我只改历史坐标的换算，保留原来的缓冲交换逻辑。", history],
			["换算已经改成上一帧的有效尺寸。我会重新编译着色器，用相同命令复测三组坐标。", afterFix],
			["复测通过。我再核对一下最终差异，确认没有引入历史重置。", bash("git diff -- src/TAAHistory.hlsli",
				["diff --git a/src/TAAHistory.hlsli b/src/TAAHistory.hlsli", "--- a/src/TAAHistory.hlsli", "+++ b/src/TAAHistory.hlsli",
					"@@ -8,5 +8,5 @@", ...history.receipt.structuredPatch[0].lines.slice(7)].join("\n"), 168)]
		],
		answer: "只改了 `TAAHistory.hlsli` 的一行。三组采样坐标都符合预期，历史缓冲继续复用。还需要在目标机回放码头场景，确认栏杆边缘的重影是否消失。"
	}], { measure: measureTaa });

	// 同一局内连续重连两次，区分重复下发的生成消息与重复创建的客户端实体
	const spawn = edit("/workspace/Netcode/src/ApplySpawn.cpp", [
		' #include "ClientWorld.h"',
		" ",
		" void ClientWorld::ApplySpawn(const SpawnMessage& msg) {",
		"+    if (auto* replica = world_.Resolve(replicas_[msg.key])) {",
		"+        replica->Apply(msg.state);",
		"+        return;",
		"+    }",
		"     auto& replica = world_.Spawn(msg.prefab);",
		"     replica.Apply(msg.state);",
		"     replicas_[msg.key] = replica.Handle();",
		" }"
	]);
	const replay = "./build/ReplicaReplay --capture fixtures/outpost.net --entity 241";
	session(save, 14, "Netcode", "重连后哨戒炮重复生成", [{
		question: "断线重连两次，前哨站门口叠了三座哨戒炮。服务端只有一座。用抓包回放查一下客户端，别动协议。",
		steps: [
			["我先按网络实体编号 241 回放两次重连，逐次对照客户端的实体句柄。",
				bash(replay, "key=241:7  prefab=Turret\njoin       spawn=E81  live=1\nrejoin #1  spawn=E93  live=2\nrejoin #2  spawn=E97  live=3", 2860),
				read(spawn.input.file_path, spawn.receipt.originalFile)],
			["每次收到全量快照，客户端都会新建一座炮，再覆盖索引里的旧句柄。我先确认实体编号复用时如何区分新旧对象。",
				read("/workspace/Netcode/src/ReplicaKey.h", [
					"#pragma once", "#include <cstdint>", "", "struct ReplicaKey {",
					"    std::uint32_t id;", "    std::uint32_t generation;",
					"    bool operator==(const ReplicaKey&) const = default;", "};"
				].join("\n"))],
			["索引键包含实体代次。我会复用同一代仍存活的实体，更新它的状态，再跑原来的抓包。",
				spawn, bash("cmake --build build --target ReplicaReplay && " + replay,
					"key=241:7  prefab=Turret\njoin       spawn=E81   live=1\nrejoin #1  update=E81  live=1\nrejoin #2  update=E81  live=1", 5910)]
		],
		answer: "两次重连都更新了原来的 **E81**，场上始终只有一座哨戒炮。修改只涉及客户端的生成逻辑，协议保持原样。"
	}, {
		question: "旧炮被摧毁，下一座炮又分到 241 号，会不会沿用旧状态？",
		steps: [["我会回放一次销毁和编号复用，核对新旧代次和句柄。",
			bash("./build/ReplicaReplay --capture fixtures/reuse-id.net --entity 241",
				"241:7  spawn=E81    health=24\n241:7  destroy=E81  live=0\n241:8  spawn=E97    health=100  live=1", 1650)]],
		answer: "这次回放中，旧炮 241:7 被销毁，新炮 241:8 拿到新句柄 E97，初始生命值为 100。"
	}]);

	// 以列向量约定复核重挂前后的世界矩阵，旋转过的父节点可以暴露乘法顺序错误
	const reparent = edit("/workspace/WorldEditor/src/Reparent.cpp", [
		' #include "Hierarchy.h"',
		" ",
		" bool Hierarchy::ReparentKeepWorld(Node& child, Node& parent) {",
		"+    const Mat4 world = child.WorldMatrix();",
		"+    Mat4 inverseParent;",
		"+    if (!parent.WorldMatrix().TryInverse(inverseParent)) return false;",
		"     if (!child.AttachTo(parent)) return false;",
		"+    child.SetLocalMatrix(inverseParent * world);",
		"     return true;",
		" }"
	]);
	const probe = "./build/SceneProbe --level fixtures/Harbor.level --reparent Lamp_03 Crane";
	session(save, 13, "WorldEditor", "路灯换父节点后偏离码头", [{
		question: "关卡编辑器里把 Lamp_03 从场景根拖到吊车下面，灯就飞到码头外面了。重挂时帮我保留世界位置和朝向。",
		steps: [
			["我先记录路灯和吊车的世界变换，再核对重挂时保存的是哪套坐标。",
				bash(probe, "Column vectors · metres · Z up\nCrane    world=(10, 0, 0)  yaw=90°\nLamp_03  before=(12, 3, 2) yaw=15°\nLamp_03  after=(7, 12, 2)  yaw=105°", 2180),
				read(reparent.input.file_path, reparent.receipt.originalFile)],
			["重挂后沿用了旧的局部矩阵，吊车的旋转又作用了一次。我会先保存路灯的世界矩阵，再用新父节点的逆矩阵算出局部变换。",
				reparent, bash("cmake --build build --target SceneProbe && " + probe,
					"Lamp_03  local=(3, -2, 2)  yaw=-75°\nLamp_03  world=(12, 3, 2)  yaw=15°\nΔ position=0.000 m  Δ yaw=0.000°", 4860)]
		],
		answer: "路灯现在挂在吊车下，世界位置仍为 **(12, 3, 2)** 米，朝向仍是 **15°**。若父节点矩阵不可逆，编辑器会在改变层级前停止操作。"
	}]);

	// 固定接地帧和采样率，只改变左大腿的旋转压缩阈值，不改动项目默认参数
	const measure = "./build/AnimProbe --clip fixtures/Walk.anim --joint foot_l --frames 18:30 --fps 60";
	session(save, 12, "AssetTools", "走路动画压缩后左脚打滑", [{
		question: "走路循环压缩后，左脚踩实了还会往前滑。先查第 18 到 30 帧，别急着把全身的压缩精度都调高。",
		steps: [
			["我会在同一段接地帧里比较原始和压缩后的脚底位移，同时检查根骨轨迹。",
				bash(measure, "foot_l · frames 18–30 · 60 Hz\n原始水平位移  1.8 mm\n压缩水平位移  32.4 mm\n根骨最大位置误差  0.08 mm", 2470),
				read("/workspace/AssetTools/src/ReduceRotation.cpp", [
					'#include "RotationTrack.h"', "", "bool CanRemove(const Key& a, const Key& b, const Key& c, float limitDeg) {",
					"    const float t = (b.time - a.time) / (c.time - a.time);",
					"    const Quat q = Slerp(a.rotation, c.rotation, t);",
					"    return AngleDegrees(q, b.rotation) <= limitDeg;", "}"
				].join("\n"))],
			["删帧时只比较单根骨骼的局部旋转。我会沿左腿逐级查看误差，再单独收紧大腿轨道的阈值做对照。",
				bash(measure + " --trace-chain", "峰值帧 24 · 局部旋转误差\nthigh_l  2.05°  key removed  limit=2.25°\ncalf_l   0.06°\nfoot_l   0.03°", 1980),
				bash(measure + " --rotation-limit-deg thigh_l=0.1", "thigh_l  frame=24  key retained\n压缩水平位移  2.1 mm\n根骨最大位置误差  0.08 mm\n动画大小  18,240 → 18,304 bytes", 2820)]
		],
		answer: "这段动画里，左大腿第 24 帧的旋转键被删掉了。只把这条轨道的阈值调到 0.1°，脚底位移就从 **32.4 毫米**降到 **2.1 毫米**，接近原始的 1.8 毫米。样本增加 64 字节，项目默认参数未改动。"
	}]);
}
