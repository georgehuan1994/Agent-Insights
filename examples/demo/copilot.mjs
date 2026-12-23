import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 读取卡片和编辑基线使用同一份源码，确保 VS Code 可以按原始行列重放修改
const formatFile = "Source/Import/TextureFormat.cpp";
const formatLines = [
	"Format ChooseFormat(Usage usage)",
	"{",
	"    return usage == Usage::Normal ? RGBA8_UNorm : RGBA8_sRGB;",
	"}"
];

// 工具样本依次记录名称、原始参数和返回正文，命令与工作区路径只作为日志内容
const sessions = [
	{
		day: 15, project: "WorldEditor", model: "claude-sonnet-4.6", title: "关闭关卡预览窗口后崩溃",
		turns: [{
			prompt: "关卡编辑器里拖完灯光，马上关掉预览窗，偶尔会在下一帧崩溃。录制文件在 Captures/ClosePreview.wtrace。先帮我查清楚，哪个对象还在访问窗口？",
			plan: "我会按窗口编号对齐主线程的任务队列、析构记录和崩溃栈，再查是哪段代码把任务留到了下一帧。",
			tools: [
				["bash", { command: "./bin/TraceDump Captures/ClosePreview.wtrace --window 17 --stack" },
					"UI thread · window 17\nF812 +0.00 ms  LightMoved → enqueue task 93\nF812 +3.41 ms  CloseWindow → ~PreviewPanel\nF813 +0.08 ms  dispatch task 93 → invalid read\n\n#0 PreviewPanel::Refresh()  PreviewPanel.cpp:104\n#1 PreviewPanel::OnLightMoved()::<lambda()>  PreviewPanel.cpp:87\n#2 UiQueue::Drain()  UiQueue.cpp:51"],
				["view", { path: "Source/Editor/PreviewPanel.cpp", view_range: [85, 88] },
					"85  void PreviewPanel::OnLightMoved()\n86  {\n87      ui.Post([this] { Refresh(); });\n88  }"],
				["grep", { pattern: "enable_shared_from_this|make_shared<PreviewPanel>|panels.erase", path: "Source/Editor" },
					"PreviewPanel.h:19: class PreviewPanel : public std::enable_shared_from_this<PreviewPanel>\nWorldEditor.cpp:73: panels[id] = std::make_shared<PreviewPanel>(ui);\nWorldEditor.cpp:91: panels.erase(id);"]
			],
			reply: "悬挂的是 **UI 队列里的任务 93**。第 812 帧移动灯光时，回调捕获了裸指针 this。3.41 毫秒后，关闭窗口释放了面板。第 813 帧队列才调用 Refresh，栈顶正好是访问面板成员的第 104 行。\n\n面板由共享指针管理。可以让回调只持有弱引用，执行时再检查面板是否还在。",
			usage: [2850, 158, 1024]
		}, {
			prompt: "按弱引用改。顺便测一下关掉后立刻重开同一个窗口，旧的刷新任务不能跑到新面板上。",
			plan: "我会让任务绑定原面板实例，再分别回放关窗、复用窗口编号和保持打开这三种情况。",
			tools: [
				["edit", { path: "Source/Editor/PreviewPanel.cpp", old_str: "ui.Post([this] { Refresh(); });",
					new_str: "ui.Post([weak = weak_from_this()] {\n        if (auto panel = weak.lock()) panel->Refresh();\n    });" },
					"PreviewPanel.cpp:87–89\n+ ui.Post([weak = weak_from_this()] {\n+     if (auto panel = weak.lock()) panel->Refresh();\n+ });"],
				["bash", { command: "./tools/build EditorReplay && ./bin/EditorReplay Captures/ClosePreview.wtrace --headless --repeat 100" },
					"EditorReplay · PreviewPanel.cpp rebuilt\n100 runs · window 17 · task 93\nqueued 100 | expired 100 | refresh 0 | invalid reads 0"],
				["bash", { command: "./bin/EditorReplay --case ReopenSameId,KeepOpen --trace-refresh" },
					"ReopenSameId  window=17  old=A  new=B\n  task 93 → A expired    B.refreshCount=0\n  task 94 → B refreshed  B.refreshCount=1\nKeepOpen      window=17  task 93 → A refreshed  A.refreshCount=1"]
			],
			reply: "回调现在通过 **weak_from_this()** 绑定投递时的面板。相同录制回放 100 次，100 个已过期的任务都跳过了刷新。\n\n复用窗口编号 17 时，旧任务 93 执行后新面板的刷新次数仍为 0，直到新任务 94 才变成 1。保持窗口打开时，原任务仍正常刷新一次。",
			usage: [4126, 142, 2048]
		}]
	},
	{
		day: 14, project: "AssetTools", vscode: true, model: "gpt-5.2", title: "粗糙度贴图导入后偏暗",
		turns: [{
			prompt: "材质球换了导入管线以后看着像打了蜡。粗糙度贴图明明是 128 的中灰，着色器里却只读到 0.216。帮我查一下，别影响底色图。",
			plan: "我会用同一张纯灰图分别走粗糙度和底色导入，比较存储字节、资源格式和着色器采样值。",
			tools: [
				["bash", { command: "./bin/TextureProbe Fixtures/Gray128.png --usage Roughness,BaseColor --reimport" },
					"Usage        Byte   Format       Sample R\nRoughness    128    RGBA8_sRGB   0.21586\nBaseColor    128    RGBA8_sRGB   0.21586"],
				["view", { path: formatFile, view_range: [1, formatLines.length] }, formatLines.join("\n")],
				["edit", { path: formatFile, old_str: "usage == Usage::Normal",
					new_str: "(usage == Usage::Normal || usage == Usage::Roughness)" },
					"TextureFormat.cpp:3  return (usage == Usage::Normal || usage == Usage::Roughness) ? RGBA8_UNorm : RGBA8_sRGB;"],
				["bash", { command: "./tools/build TextureProbe && ./bin/TextureProbe Fixtures/Gray128.png --usage Roughness,BaseColor --reimport" },
					"Usage        Byte   Format       Sample R\nRoughness    128    RGBA8_UNorm  0.50196\nBaseColor    128    RGBA8_sRGB   0.21586"]
			],
			reply: "贴图里存的仍是 128。导入器把粗糙度标成了 sRGB，采样时又做了一次颜色转换。改用线性格式后，粗糙度读数回到 **128 / 255 ≈ 0.502**，底色图仍为 0.216。已导入的粗糙度资源需要重新导入才能更新格式。",
			usage: [1975, 132, 768]
		}]
	},
	{
		day: 13, project: "Renderer", vscode: true, model: "claude-sonnet-4.6", title: "量化爆炸烟雾的重复绘制",
		turns: [{
			prompt: "港口关卡里靠近爆炸点时帧率掉得厉害。能区分是烟雾粒子太多，还是大面积叠在一起导致的 overdraw 吗？先别改特效。",
			plan: "我会锁定相机、随机种子和粒子数，只缩小烟雾四边形，对比透明混合写入次数和 GPU 计时。",
			tools: [
				["view", { path: "Source/Render/SmokePass.cpp", view_range: [62, 65] },
					"62  GpuScope timer(cmd, \"Smoke\");\n63  cmd.SetBlend(Blend::Alpha);\n64  cmd.SetDepthWrite(false);\n65  cmd.DrawInstanced(6, liveCount);"],
				["bash", { command: "./bin/FrameReplay HarborBlast --camera 3 --seed 42 --frames 60 --smoke-scale 1.0,0.5 --stats Smoke" },
					"1920×1080 · frames 121–180 · 60 samples per run\nScale  Particles  Draws  Blend writes/frame  GPU median\n1.00       2,048      1           8,294,400     2.84 ms\n0.50       2,048      1           2,073,600     1.31 ms"]
			],
			reply: "粒子数固定为 2,048，两次都只提交一次绘制。把烟雾宽高各减半后，平均每个屏幕像素的混合写入从 **4 次降到 1 次**，烟雾阶段的 GPU 耗时中位数从 2.84 ms 降到 1.31 ms。\n\n这段镜头对覆盖面积很敏感。建议先检查贴图四周的透明留白，再验证裁紧四边形能省下多少时间。缩小烟雾会改变画面，这组数据只用来定位瓶颈。",
			usage: [1987, 164, 1024]
		}]
	},
	{
		day: 12, project: "Netcode", model: "gpt-5.2", title: "乱序快照让远端角色回跳",
		turns: [{
			prompt: "联机回放里，远端角色匀速向前跑，偶尔会往回跳半米。快照频率 20 Hz，插值延迟 100 ms。能从第 24 包附近查起吗？",
			plan: "我会把收包顺序、插值目标时间和角色位置排在一起，看看是哪一包让时间倒退。",
			tools: [
				["bash", { command: "./bin/NetReplay Fixtures/Sprint.net --actor 7 --packets 22,24,23 --trace-interpolation" },
					"Packet  Server ms  Target ms  X (m)\n22           1100       1000  10.00\n24           1200       1100  11.00\n23           1150       1050  10.50"],
				["view", { path: "Source/Net/SnapshotBuffer.cpp", view_range: [44, 47] },
					"44  // frames 按服务器时间升序排列\n45  frames[snapshot.serverMs] = snapshot;\n46  latestMs = snapshot.serverMs;\n47  SampleAt(latestMs - delayMs);"],
				["edit", { path: "Source/Net/SnapshotBuffer.cpp", old_str: "latestMs = snapshot.serverMs;",
					new_str: "latestMs = frames.rbegin()->first;" },
					"SnapshotBuffer.cpp:46  latestMs = frames.rbegin()->first;"],
				["bash", { command: "./tools/build NetReplay && ./bin/NetReplay Fixtures/Sprint.net --actor 7 --packets 22,24,23 --trace-interpolation" },
					"Packet  Server ms  Target ms  X (m)\n22           1100       1000  10.00\n24           1200       1100  11.00\n23           1150       1100  11.00"]
			],
			reply: "第 23 包比第 24 包晚到，原来它会把插值目标从 1,100 ms 拉回 1,050 ms。角色速度为 10 m/s，倒退 50 ms 正好对应 **0.5 米**。\n\n现在从有序缓冲区取最大的服务器时间。迟到的快照仍能补齐历史，同一段回放里角色保持在 11 米处，插值延迟仍为 100 ms。",
			usage: [2140, 146, 1024]
		}]
	}
];

/**
 * 在 VS Code 工作区保存聊天请求和工具卡片，按同一调用 ID 关联模型提议
 * @param root 演示专用的 Code/User 目录
 * @param session 含项目、模型和请求内容的合成会话
 * @param sessionId 聊天正文和编辑时间线共用的会话标识
 * @param start 会话起始时间
 */
function writeChat(root, session, sessionId, start) {
	const { project, model, title, turns } = session;
	const cwd = "/workspace/" + project;
	const scope = join(root, "workspaceStorage", project);
	const directory = join(scope, "chatSessions");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(scope, "workspace.json"), JSON.stringify({ folder: cwd }));

	// 初始快照不含请求，后续操作逐轮追加，工具证据保留所在行及响应下标
	const rows = [{ kind: 0, v: { version: 3, sessionId, customTitle: title, requests: [] } }];
	let time = start.getTime();
	for (const [index, turn] of turns.entries()) {
		const requestId = "request-" + index;
		const timestamp = time;
		const response = [{ value: turn.plan }];
		const toolCallRounds = [];
		for (const [step, [name, args, output]] of turn.tools.entries()) {
			const toolCallId = requestId + "-" + step;
			const startedAt = time + 1050;
			time = startedAt + (name === "bash" ? 4800 : 340);
			const filePath = args.path && cwd + "/" + args.path;
			const toolId = { bash: "run_in_terminal", view: "copilot_readFile", edit: "copilot_replaceStringInFile" }[name];
			const input = name === "bash" ? { command: args.command } : name === "view"
				? { filePath, startLine: args.view_range[0], endLine: args.view_range[1] }
				: { filePath, oldString: args.old_str, newString: args.new_str };
			toolCallRounds.push({ id: "round-" + toolCallId, timestamp: startedAt - 50, modelId: model,
				toolCalls: [{ id: toolCallId + "__vscode-0", name: toolId, arguments: JSON.stringify(input) }] });
			response.push({ kind: "toolInvocationSerialized", toolId, toolCallId, startedAt, completedAt: time,
				isComplete: true, isConfirmed: { type: name === "edit" ? 4 : 1 },
				toolSpecificData: name === "bash" ? { kind: "terminal", cwd, commandLine: { original: args.command },
					terminalCommandState: { exitCode: 0 }, terminalCommandOutput: { text: output, truncated: false } } : undefined,
				resultDetails: name === "bash" ? undefined : { input, output, isError: false } });

			// 贴图导入案例同时保留聊天中的编辑组和实际生效的文本修改，行列从 1 开始
			if (name === "edit") {
				const uri = "file://" + filePath;
				const startColumn = formatLines[2].indexOf(args.old_str) + 1;
				const range = { startLineNumber: 3, startColumn, endLineNumber: 3, endColumn: startColumn + args.old_str.length };
				const edits = [{ range, text: args.new_str }];
				response.push({ kind: "textEditGroup", uri, edits: [edits], done: true });
				const edit = join(scope, "chatEditingSessions", sessionId);
				mkdirSync(edit, { recursive: true });
				const baseline = { uri, requestId, epoch: 1, content: formatLines.join("\n") };
				const timeline = { currentEpoch: 3, fileBaselines: [[uri + "::" + requestId, baseline]],
					operations: [{ type: "textEdit", uri, requestId, epoch: 2, edits }] };
				writeFileSync(join(edit, "state.json"), JSON.stringify({ version: 2, timeline }));
			}
		}
		time += 1700;
		response.push({ value: turn.reply });
		const [promptTokens, completionTokens, cachedTokens] = turn.usage;
		rows.push({ kind: 2, k: ["requests"], v: [{ requestId, timestamp, modelId: model, agent: { id: "github.copilot.editsAgent" },
			message: { text: turn.prompt }, response, result: { metadata: { toolCallRounds } },
			promptTokens, completionTokens, cachedTokens, elapsedMs: time - timestamp, modelState: { value: 1, completedAt: time } }] });
	}
	const path = join(directory, sessionId + ".jsonl");
	writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
	utimesSync(path, start, start);
}

/**
 * 分别生成 Copilot CLI 事件流和 VS Code 本地聊天，同一会话只写入一个来源
 * @param root 演示专用的 Copilot CLI 配置目录
 * @param vscode 独立的 VS Code 用户目录
 */
export function writeCopilot(root, vscode) {
	for (const session of sessions) {
		const { day, project, model, title, turns } = session;
		const start = new Date(Date.UTC(2026, 5, day, 7, 30));
		const cwd = "/workspace/" + project;
		const sessionId = "c0de2026-0615-4a10-8090-202606" + day + "0730";
		if (session.vscode) {
			writeChat(vscode, session, sessionId, start);
			continue;
		}

		const events = [];
		let time = start.getTime();

		/**
		 * 按写入顺序连接事件前驱，工具与轮次另用调用标识配对
		 * @param type Copilot SDK 事件类型
		 * @param data 当前事件的原生字段
		 * @param delay 距上一条事件的毫秒数
		 */
		function append(type, data, delay = 100) {
			time += delay;
			const id = sessionId.slice(0, -4) + String(events.length + 1).padStart(4, "0");
			events.push({ id, type, data, timestamp: new Date(time).toISOString(), parentId: events.at(-1)?.id ?? null });
		}

		// 会话目录、首行标识和显式标题共同决定插件发现到的入口
		append("session.start", { sessionId, producer: "copilot-cli", version: 1, copilotVersion: "1.0.18",
			startTime: start.toISOString(), selectedModel: model, context: { cwd } }, 0);
		for (const [index, turn] of turns.entries()) {
			const turnId = String(index);
			append("user.message", { content: turn.prompt, messageId: "user-" + turnId }, index ? 8500 : 400);
			if (!index) append("session.title_changed", { title });
			append("assistant.turn_start", { turnId, model });
			append("assistant.message", { content: turn.plan, messageId: "plan-" + turnId }, 1250);

			// 仅记录模拟执行结果，写入操作额外保留授权、工具参数和文件变化证据
			for (const [step, [toolName, args, content]] of turn.tools.entries()) {
				const toolCallId = "call_" + turnId + "_" + step;
				const input = args.path ? { ...args, path: cwd + "/" + args.path } : { ...args, cwd };
				if (toolName === "edit") {
					const requestId = "approve_" + toolCallId;
					append("permission.requested", { requestId, toolCallId, permissionRequest: { kind: "write" }, commandSummary: input.path });
					append("permission.completed", { requestId, toolCallId, result: { kind: "approved" } }, 2400);
				}
				append("tool.execution_start", { turnId, toolName, toolCallId, arguments: input }, 650);
				append("tool.execution_complete", { toolCallId, success: true, result: { content },
					shellExecution: toolName === "bash" ? { exitCode: 0 } : undefined,
					fileEdits: toolName === "edit" ? [{ kind: "edit", path: input.path }] : undefined
				}, toolName === "bash" ? 4800 : 340);
			}

			// 区分助手消息的上下文增量与模型接口报告的用量
			const [inputTokens, outputTokens, cacheReadTokens] = turn.usage;
			const apiCallId = "response-" + turnId;
			append("assistant.message", { content: turn.reply, messageId: "reply-" + turnId, apiCallId, outputTokens }, 2100);
			append("assistant.usage", { apiCallId, model, inputTokens, outputTokens, cacheReadTokens });
			append("assistant.turn_end", { turnId });
		}

		// 列表按文件修改时间排序，固定在演示日期，避免随生成时间漂移
		const directory = join(root, "session-state", sessionId);
		const path = join(directory, "events.jsonl");
		mkdirSync(directory, { recursive: true });
		writeFileSync(path, events.map(event => JSON.stringify(event)).join("\n") + "\n");
		utimesSync(path, start, start);
	}
}
