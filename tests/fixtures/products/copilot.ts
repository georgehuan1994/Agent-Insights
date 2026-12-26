/** 合成 VS Code 存储根，测试和浏览器回放共用同一批原生操作 */
const workspace = "workspaceStorage/demo";

/**
 * 分开保存聊天初始状态和后续请求，便于核对记录的物理行与 JSON Pointer
 * @param id 工作区内唯一的会话标识
 * @param response 工作台响应卡片，数组位置决定其证据下标
 * @param metadata 模型侧独立保存的轮次与工具结果
 */
function local(id: string, response: unknown[], metadata: Record<string, unknown> = {}): Record<string, string> {
	const initial = { kind: 0, v: { sessionId: id, version: 3, requests: [] } };
	const request = { requestId: "request-1", message: { text: "核对示例文件" }, response, result: { metadata } };
	const append = { kind: 2, k: ["requests"], v: [request] };
	return { [workspace + "/chatSessions/" + id + ".jsonl"]: JSON.stringify(initial) + "\n" + JSON.stringify(append) };
}

/**
 * 用不同数量的提议、模型结果和卡片验证三个分母互不替代
 * @param id 会话标识
 * @param proposed 模型生成的提议数
 * @param returned 有模型通道结果的提议数
 * @param observed 只带完成标志的工作台卡片数
 */
function reads(id: string, proposed: number, returned: number, observed: number) {
	// 模型结果必须按完整 ID 查找，卡片只保留无后缀的标识
	const toolCalls = Array.from({ length: proposed }, (_, i) => ({
		id: "read-" + i + "__vscode-0", name: "read_file",
		arguments: JSON.stringify({ filePath: i ? "src/example-" + i + ".ts" : "src/demo.ts" }),
	}));
	const toolCallResults = Object.fromEntries(toolCalls.slice(0, returned).map((call, i) =>
		[call.id, { content: [{ value: "example_output_" + i }] }]));
	const cards = Array.from({ length: observed }, (_, i) => ({
		kind: "toolInvocationSerialized", toolId: "copilot_readFile", toolCallId: "read-" + i, isComplete: true,
	}));
	return local(id, cards, { toolCallRounds: [{ id: "round-1", toolCalls }], toolCallResults });
}

/** 合成 19 条提议和 17 张卡片，另设 18 个合成模型结果以检验缺卡与缺结果的区别 */
export function copilotReads() {
	return reads("reads", 19, 18, 17);
}

/** 提议和模型结果有同一个 ID，卡片只有完成标记 */
export function copilotReadCard() {
	return reads("card", 1, 1, 1);
}

/** 两张无顶层时点的终端卡片先失败后成功，原命令相同但没有重试关系 */
export function copilotTerminal() {
	const command = "demo-check --verify";
	const cards = [1, 0].map((exitCode, i) => ({
		kind: "toolInvocationSerialized", toolId: "run_in_terminal", toolCallId: "check-" + i, isComplete: true,
		toolSpecificData: {
			kind: "terminal", commandLine: { original: command },
			terminalCommandState: { exitCode, timestamp: 1700000000000 + i * 500, duration: 300 + i },
		},
	}));

	// 用途仅在第一条提议中出现，后一次同文命令不能借用这份说明
	const call = { id: "check-0__vscode-1", name: "run_in_terminal",
		arguments: JSON.stringify({ command, goal: "检查示例", explanation: "确认示例文件符合约定" }) };
	return local("terminal", cards, { toolCallRounds: [{ toolCalls: [call] }] });
}

/** 一张带结构化路径的读取卡与一张仅有 URI 提示的子代理卡，另附无实际修改的编辑历史 */
export function copilotFiles() {
	const read = { kind: "toolInvocationSerialized", toolId: "copilot_readFile", isComplete: true };
	const resource = "file:///d%3A/demo/src/hint.ts";
	const files = local("files", [
		{ ...read, toolCallId: "main", resultDetails: { input: { filePath: "src/demo.ts" }, output: "demo" } },
		{ kind: "toolInvocationSerialized", toolId: "runSubagent", toolCallId: "delegate", toolSpecificData: { kind: "subagent" } },
		{ ...read, toolCallId: "child", subAgentInvocationId: "delegate", invocationMessage: "Reading [](" + resource + ")" },
	]);

	// 初始版本和最近快照引用同一份空文件，不能由此认定发生过写入
	const empty = "da39a3e";
	const state = { version: 2, initialFileContents: [[resource, empty]],
		recentSnapshot: { entries: [{ resource, originalHash: empty, currentHash: empty }] } };
	const root = workspace + "/chatEditingSessions/files/";
	files[root + "state.json"] = JSON.stringify(state);
	files[root + "contents/" + empty] = "";
	return files;
}

/** 合成 SDK 权限与内联结果，区分权限决定和执行状态 */
export function copilotSdk() {
	const sessionId = "sdk-demo";
	const events = [
		{ type: "session.start", data: { sessionId, producer: "copilot-cli", version: 1 } },
		{ type: "permission.requested", data: { requestId: "p1", toolCallId: "first", permissionRequest: { kind: "shell" } } },
		{ type: "permission.completed", data: { requestId: "p1", toolCallId: "first", result: { kind: "approved-once" } } },
		{ type: "tool.execution_start", data: { toolCallId: "first", toolName: "bash", arguments: { command: "demo-check" } } },
		{ type: "tool.execution_complete", data: { toolCallId: "first", success: false, shellExecution: { exitCode: 1 } } },
		{ type: "permission.requested", data: { requestId: "p2", toolCallId: "second", permissionRequest: { kind: "write" } } },
		{ type: "permission.completed", data: { requestId: "p2", toolCallId: "second", result: { kind: "denied-by-rules" } } },
		{ type: "tool.execution_start", data: { toolCallId: "search", toolName: "grep",
			arguments: { pattern: "DemoSymbol", path: "src", glob: "*.ts" } } },
		{ type: "tool.execution_complete", data: { toolCallId: "search", success: true, result: { content: "example_match" } } },
	];

	// 用固定时钟隔开权限决定和实际执行，保留前驱链用于证据定位
	const lines = events.map((event, i) => JSON.stringify({ ...event, id: "event-" + i, parentId: i ? "event-" + (i - 1) : null,
		timestamp: new Date(1700000000000 + i * 100).toISOString() }));
	return { ["session-state/" + sessionId + "/events.jsonl"]: lines.join("\n") };
}
