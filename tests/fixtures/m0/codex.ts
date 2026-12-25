// 所有物理日志均由下列虚构记录生成，脚本和命令只作为文本传递给解析器
const source = "019b6000-2222-7000-8000-000000000001";
export const codexBranchId = "019b6000-2222-7000-8000-000000000002";
const day = "sessions/2026/01/02/";
const stem = "rollout-2026-01-02T03-04-05-";
const log = stem + source + ".jsonl";
const start = Date.UTC(2026, 0, 2, 3, 4, 5);

/**
 * 按逻辑序号生成带时点的 JSONL，跨文件前缀的偏移按此处写入的换行符计
 * @param rows 按物理位置排列的原生记录
 * @param first 本段第一条记录的序号，从 0 开始
 */
function encode(rows: object[], first = 0) {
	return rows.map((row, index) => {
		const ordinal = first + index;
		return JSON.stringify({ timestamp: new Date(start + ordinal * 1000).toISOString(), ordinal, ...row }) + "\n";
	}).join("");
}

/**
 * 包装通知，历史段可传入显式线程归属
 * @param type 通知类别
 * @param fields 原始通知的附加字段
 */
function event(type: string, fields: object = {}) {
	return { type: "event_msg", payload: { type, turn_id: "turn-main", ...fields } };
}

/**
 * 构造无线程归属的模型通道记录
 * @param payload 工具请求、回执或发言
 */
function response(payload: object) {
	return { type: "response_item", payload };
}

/**
 * 构造单轮完整日志，工具调用从第 3 行开始
 * @param items 轮次内的原生记录
 * @param archived 是否放在归档目录
 */
function rollout(items: object[], archived = false) {
	return { [(archived ? "archived_sessions/" : day) + log]: encode([
		{ type: "session_meta", payload: { id: source } }, event("task_started"), ...items, event("task_complete")
	]) };
}

/**
 * 命令执行项只提供自己的执行 ID，与提交请求不共享调用键
 * @param id 执行项的独立标识
 * @param cmd 原始 PowerShell 命令
 * @param ordinal 执行记录的写入序号，用于产生相同时间基准上的起止点
 * @param thread 所属线程，省略时使用主线程
 * @param turn 所属轮次，继承前缀使用独立的轮次 ID
 */
function command(id: string, cmd: string, ordinal: number, thread = source, turn = "turn-main") {
	const end = start + ordinal * 1000;
	return event("item_completed", {
		thread_id: thread, turn_id: turn, started_at_ms: end - 500, completed_at_ms: end,
		item: { type: "CommandExecution", id, command: ["pwsh", "-Command", cmd], exit_code: 0 }
	});
}

const read = "Get-Content -Raw src/demo.ts";

// X1 同一命令在请求与执行项中同文，权限说明不能当作 Agent 的用途
export const codexRead = rollout([
	response({ type: "function_call", name: "exec_command", call_id: "read", arguments: JSON.stringify({ cmd: read, justification: "Allow sample access?" }) }),
	command("cmd-read", read, 3),
	response({ type: "function_call_output", call_id: "read", output: "Process exited with code 0\nOutput:\nexample" })
]);

// X1 补丁的第 3 个目标没有对应修订，不能据此认定修改成功或失败
export const codexPatch = rollout([
	response({ type: "custom_tool_call", name: "apply_patch", call_id: "patch", input: [
		"*** Begin Patch", "*** Update File: src/a.ts", "@@", "-a", "+A",
		"*** Add File: src/b.ts", "+B", "*** Delete File: src/c.ts", "*** End Patch"
	].join("\n") }),
	event("item_completed", { item: { type: "FileChange", id: "change", status: "completed", changes: {
		"src/a.ts": { type: "update", unified_diff: "@@\n-a\n+A" }, "src/b.ts": { type: "add", content: "B" }
	} } }),
	response({ type: "custom_tool_call_output", call_id: "patch", output: "Updated sample files" })
]);

// X2 封装脚本只显示一次工具调用文本，独立命令数量不能从出现次数推导
export const codexScript = rollout([
	response({ type: "custom_tool_call", name: "exec", call_id: "wrap", input: 'for (const cmd of load("jobs")) await tools.exec_command({ cmd })' }),
	command("cmd-a", "git status", 3),
	command("cmd-b", "git diff", 4),
	response({ type: "custom_tool_call_output", call_id: "wrap", output: "Finished" })
]);

// X3 历史段保留不同线程的三种记录，来源请求无显式线程，命令和变更有显式线程
const inherited = [
	{ type: "session_meta", payload: { id: source } },
	event("task_started", { turn_id: "turn-base" }),
	response({ type: "function_call", call_id: "before", name: "exec_command", arguments: '{"cmd":"git status"}' }),
	command("base-command", "git status", 3, source, "turn-base"),
	event("item_completed", { turn_id: "turn-base", thread_id: source, item: { type: "FileChange", id: "base-edit", status: "completed",
		changes: { "base.ts": { type: "add", content: "initial" } } } }),
	response({ type: "function_call_output", call_id: "before", output: "历史" }),
	event("task_complete", { turn_id: "turn-base" })
];
const prefix = encode(inherited);
const base = { thread_id: source, end_ordinal_exclusive: inherited.length, end_byte_offset: Buffer.byteLength(prefix) };
export const codexBranch = {
	[day + log]: prefix + encode([response({ type: "function_call", call_id: "tail", name: "discarded", arguments: "{}" })], inherited.length),
	[day + stem + codexBranchId + ".jsonl"]: encode([
		{ type: "session_meta", payload: { id: codexBranchId, forked_from_id: source, history_base: base } },
		event("task_started"),
		response({ type: "function_call", call_id: "current", name: "exec_command", arguments: '{"cmd":"git diff"}' }),
		command("current-command", "git diff", inherited.length + 3, codexBranchId),
		response({ type: "function_call_output", call_id: "current", output: "current" }),
		event("task_complete")
	], inherited.length)
};

// X4 同一轮包含可靠双写、一侧无 ID 的疑似双写及两次独立的同文输入
export const codexMessages = rollout([
	response({ type: "message", id: "user-1", role: "user", content: "Repeat" }),
	response({ type: "message", id: "user-2", role: "user", content: "Repeat" }),
	event("item_completed", { item: { type: "AgentMessage", id: "step", content: "Working", phase: "commentary" } }),
	response({ type: "message", role: "assistant", id: "step", content: "Working", phase: "commentary" }),
	event("item_completed", { item: { type: "AgentMessage", id: "end", content: "Done", phase: "final_answer" } }),
	response({ type: "message", role: "assistant", content: "Done", phase: "final_answer" })
], true);

// X4 成败只存在于标准回执头，输出正文中也能出现同样的字样
// X1 进程仍运行时使用独立的后台会话句柄，不能从工具回执推算终态
export const codexShell = rollout([
	"Exit code: 0\nWall time: 0.1 seconds\nOutput:\nExit code: 9",
	"Exit code: 2\nWall time: 0.1 seconds\nOutput:\ninvalid input",
	"Output:\nExit code: 2",
	"Process running with session ID 42\nOutput:\nworking"
].flatMap((output, index) => {
	const call_id = "shell-" + index;
	const args = index === 3 ? { name: "exec_command", arguments: '{"cmd":"pnpm test"}' }
		: { name: "shell_command", arguments: '{"command":"pnpm test"}' };
	return [response({ type: "function_call", call_id, ...args }), response({ type: "function_call_output", call_id, output })];
}), true);

// G06 从 X1 后台句柄扩展的合成时序，三个空轮询分别取得片段、运行状态和退出报告
// 进程执行项没有 call_id，只能核对进程本身的退出值，不能把轮询的调用键当作执行身份
export const codexPolling = rollout([
	response({ type: "function_call", name: "exec_command", call_id: "start", arguments: '{"cmd":"pnpm test"}' }),
	response({ type: "function_call_output", call_id: "start", output: "Process running with session ID 42\nOutput:\n" }),
	...["first", "second", "final"].flatMap((call_id, index) => {
		const query = response({ type: "function_call", name: "write_stdin", call_id, arguments: '{"session_id":42,"chars":""}' });
		if (index < 2) return [query, response({ type: "function_call_output", call_id,
			output: "Process running with session ID 42\nOutput:\n" + (index === 0 ? "progress" : "") })];

		return [query,
			event("item_completed", { started_at_ms: start + 2500, completed_at_ms: start + 9000,
				item: { type: "CommandExecution", id: "job", command: ["pnpm", "test"], exit_code: 2 } }),
			response({ type: "function_call_output", call_id, output: "Process exited with code 2\nOutput:\nfailed" })
		];
	})
]);
