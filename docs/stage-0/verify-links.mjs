/**
 * 复核 Universe Editor、Claude Code 与 Codex 的本机关联
 * 使用 Node.js 22.23.2 的内置模块，只读默认目录，只打印计数
 */
import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { zstdDecompressSync } from "node:zlib";

const editor = join(process.env.APPDATA ?? "", "Universe Editor");
const claude = join(homedir(), ".claude", "projects");
const codex = join(homedir(), ".codex", "sessions");
const limit = 128 * 1024 * 1024;

/**
 * 限定单个文件和解压结果的大小，避免对异常大文件给出部分统计
 * @param file 预期目录内枚举出的文件
 */
function bytes(file) {
	if (statSync(file).size > limit) {
		throw new Error();
	}
	const data = readFileSync(file);
	return file.endsWith(".zst") ? zstdDecompressSync(data, { maxOutputLength: limit }) : data;
}

/**
 * 逐文件处理非空物理行，保留原有顺序
 * @param file 原生 JSONL 或编辑器日志
 */
function* lines(file) {
	for (const line of bytes(file).toString("utf8").split(/\r?\n/)) {
		if (line.trim()) yield line;
	}
}

/**
 * 仅在内存中构造关联键，不在报告里暴露会话和调用 ID
 * @param session 完整会话标识
 * @param call 工具调用标识
 */
function key(session, call) {
	if (!session || !call) throw new Error();
	return JSON.stringify([session, call]);
}

/** 将原生主流与子代理分开索引，重复键显式标记为歧义 */
function claudeCalls() {
	const index = new Map();
	for (const pattern of ["*/*.jsonl", "*/*/subagents/agent-*.jsonl"]) {
		for (const path of globSync(pattern, { cwd: claude })) {
			for (const line of lines(join(claude, path))) {
				const row = JSON.parse(line);
				if (row.type !== "assistant" || !Array.isArray(row.message?.content)) continue;
				for (const block of row.message.content) {
					if (block.type !== "tool_use") continue;
					const id = key(row.sessionId, block.id);
					const source = pattern.includes("subagents") ? "child" : "main";
					index.set(id, index.has(id) ? { source: "ambiguous" } : { source, path: block.input?.file_path });
				}
			}
		}
	}
	return index;
}

/** 按连接和 RPC 区间核对回放，方向异常、无结果、缺失端点的区间不参与交集统计 */
function protocolCalls() {
	const calls = { "claude-code": new Map(), codex: new Map() };
	const prompt = new Set();
	const load = new Set();
	const stats = { files: 0, updates: 0, elided: 0, claudeRows: 0, codexRows: 0 };
	const header = /^(?:\[[^\]]+\] ){3}\[(claude-code|codex)#([^\]]+)\] (→|←) (Request|Response|Notification) 'session\/(prompt|load|update)'(?: \((\d+)\))?/u;
	for (const path of globSync("logs/*/*/acpProtocol.log", { cwd: editor })) {
		stats.files++;
		const pending = new Map();
		for (const line of lines(join(editor, path))) {
			if (/<large frame \d+ bytes elided>$/.test(line)) stats.elided++;
			const match = header.exec(line);
			if (!match) continue;
			const [, backend, connection, direction, kind, method, rpc] = match;
			const channel = backend + "#" + connection;
			const request = channel + "/" + method + "/" + rpc;
			if (kind === "Response") {
				const slot = pending.get(request);
				pending.delete(request);
				if (!slot || direction !== "←" || !line.includes(" result=")) continue;
				const target = method === "load" ? load : prompt;
				for (const id of slot.observed) target.add(id);
				continue;
			}
			const offset = line.indexOf(" params=");
			if (offset < 0) throw new Error();
			const data = JSON.parse(line.slice(offset + 8));
			if (kind === "Request" && direction === "→") {
				if (pending.has(request)) throw new Error();
				pending.set(request, { channel, session: data.sessionId, observed: [] });
				continue;
			}
			if (method !== "update" || kind !== "Notification") continue;
			stats.updates++;
			if (data.update?.sessionUpdate !== "tool_call") continue;
			const id = key(data.sessionId, data.update.toolCallId);
			stats[backend === "codex" ? "codexRows" : "claudeRows"]++;
			calls[backend].set(id, data.sessionId);
			if (backend !== "claude-code") continue;
			for (const slot of pending.values()) {
				if (slot.channel === channel && slot.session === data.sessionId) slot.observed.push(id);
			}
		}
	}
	return { calls, stats, prompt, load };
}

/**
 * 通过索引键和代次定位 v2 片段，代次只允许作为单个文件名片段
 * @param item 宿主文件索引项
 * @param generation 片段或基线代次
 */
function fragment(item, generation) {
	if (!/^[a-zA-Z0-9_-]+$/.test(generation) || typeof generation !== "string") throw new Error();
	return createHash("sha256").update(item.key, "utf8").digest("hex").slice(0, 32) + "." + generation + ".json";
}

/**
 * 按索引验证两种布局和文件路径，不打开基线和工作区源文件
 * @param native 原生调用索引
 */
function changes(native) {
	const ids = new Set();
	const stats = { indexes: 0, files: 0, fragments: 0, baselines: 0, batches: 0, hunks: 0, exactPaths: 0, normalizedPaths: 0 };
	for (const pattern of ["session-changes/*/sessions/*/index.json", "session-changes/*/sessions/*.json"]) {
		for (const path of globSync(pattern, { cwd: editor })) {
			const index = JSON.parse(bytes(join(editor, path))).data;
			stats.indexes++;
			stats.files += index.files.length;
			if (![2, 3].includes(index.schemaVersion)) throw new Error();
			const folder = dirname(join(editor, path));
			for (const item of index.files) {
				let batches = item.batches;
				if (index.schemaVersion === 2) {
					const file = join(folder, "files", fragment(item, item.gen));
					batches = JSON.parse(bytes(file)).data.batches;
					stats.fragments++;
					if (item.baselineGen && existsSync(join(folder, "baselines", fragment(item, item.baselineGen)))) {
						stats.baselines++;
					}
				}
				if (batches.length !== item.batchCount) throw new Error();
				for (const batch of batches) {
					const id = key(index.sessionId, batch.toolCallId);
					ids.add(id);
					const target = native.get(id)?.path;
					if (target && item.path === target) stats.exactPaths++;
					if (target && win32.normalize(item.path).toLowerCase() === win32.normalize(target).toLowerCase()) {
						stats.normalizedPaths++;
					}
					stats.batches++;
					stats.hunks += batch.hunks.length;
				}
			}
		}
	}
	return { ids, stats };
}

/**
 * 检查会话名与首行元数据，冲突文件不参与工具关联
 * @param observed 从 Codex 的 ACP 通知得到的调用索引
 */
function codexLinks(observed) {
	const files = new Map();
	for (const path of globSync("*/*/*/rollout-*.jsonl{,.zst}", { cwd: codex })) {
		files.set(basename(path, ".zst"), join(codex, path));
	}
	const stats = { pointers: 0, plain: 0, compressed: 0, valid: 0, conflict: 0, identicalOther: 0 };
	const matched = new Set();
	const sessions = new Set();
	for (const path of ["state.json", ...globSync("workspaces/*.json", { cwd: editor })]) {
		const history = JSON.parse(bytes(join(editor, path)))["acp.sessionHistory"];
		for (const entry of history?.entries ?? []) {
			if (entry.agentId !== "codex" || !entry.transcriptPath) continue;
			stats.pointers++;
			// 仅使用文件名索引本机已枚举的文件，绝不按日志提供的路径任意读取
			const name = basename(entry.transcriptPath, ".zst");
			const file = files.get(name);
			if (!file) continue;
			stats[file.endsWith(".zst") ? "compressed" : "plain"]++;
			const data = bytes(file);
			const first = data.indexOf(10);
			const meta = JSON.parse(data.toString("utf8", 0, first < 0 ? data.length : first));
			if (meta.type !== "session_meta" || !meta.payload.id) throw new Error();
			const sid = entry.sessionIdOnAgent;
			if (meta.payload.id !== sid) {
				stats.conflict++;
				for (const [other, peer] of files) {
					if (peer !== file && other.includes(meta.payload.id) && data.equals(bytes(peer))) {
						stats.identicalOther++;
						break;
					}
				}
				continue;
			}
			stats.valid++;
			sessions.add(sid);
			for (const line of data.toString("utf8").split(/\r?\n/)) {
				if (!line.trim()) continue;
				const row = JSON.parse(line);
				if (row.type !== "response_item" || !["function_call", "custom_tool_call"].includes(row.payload.type)) continue;
				const id = key(sid, row.payload.call_id);
				if (observed.has(id)) matched.add(id);
			}
		}
	}
	let unverified = 0;
	for (const sid of observed.values()) {
		if (!sessions.has(sid)) unverified++;
	}
	return { ...stats, calls: observed.size, matched: matched.size, unverified };
}

/** 复核跨来源计数，任何未处理的读取异常都阻止输出不完整的结论 */
function verify() {
	if (!process.env.APPDATA || ![editor, claude, codex].every(existsSync)) throw new Error();
	const { calls, stats, prompt, load } = protocolCalls();
	const native = claudeCalls();
	const acp = calls["claude-code"];
	const linked = { main: 0, child: 0, unknown: 0, ambiguous: 0, promptAndLoad: 0 };
	for (const id of acp.keys()) {
		const source = native.get(id)?.source ?? "unknown";
		linked[source]++;
		if (["main", "child"].includes(source) && prompt.has(id) && load.has(id)) linked.promptAndLoad++;
	}
	const edits = changes(native);
	const overlap = { nativeAndAcp: 0, nativeOnly: 0, acpOnly: 0, neither: 0 };
	for (const id of edits.ids) {
		const bucket = native.has(id) ? (acp.has(id) ? "nativeAndAcp" : "nativeOnly") : (acp.has(id) ? "acpOnly" : "neither");
		overlap[bucket]++;
	}
	console.log(JSON.stringify({
		protocol: stats,
		claude: { native: native.size, calls: acp.size, ...linked },
		codex: codexLinks(calls.codex),
		changes: { ...edits.stats, keys: edits.ids.size, ...overlap },
	}, null, 2));
}

try {
	verify();
} catch {
	// 默认异常可能携带本地路径或原始 JSON 片段
	console.error("复核未完成，请检查 Node 版本、目录、文件大小与记录格式");
	process.exitCode = 1;
}
