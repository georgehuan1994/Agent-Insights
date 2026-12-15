import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sourceStamp } from "../codex/source.js";
import { agentMeta, scanClaude, type ClaudeFile } from "./source.js";

type Row = Record<string, unknown>;
type Counts = Record<string, number>;

interface Entry {
	/** 物理行号，从 1 开始 */
	line: number;
	/** 只在当前文件分析期间使用 */
	row: Row;
}

interface Tool extends Entry {
	/** 对应的调用或结果内容块 */
	block: Row;
}

interface Child {
	/** 对应子文件的行数，用于匿名定位 */
	size: number;
	/** 子文件的局部标识，仅用于核对父流回执 */
	id: string;
	/** 可解析的最后事件时间，毫秒 */
	last: number;
	/** 元数据是否明确标记用户中止 */
	stopped: boolean;
}

type Children = Map<string, Child[]>;

/**
 * 安全访问可选的对象字段
 * @param value 未经信任的 JSON 值
 */
function object(value: unknown): Row {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

/**
 * 仅接受字符串形式的引用
 * @param value 字段值
 */
function key(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/**
 * 只使用代码定义的标签，避免把记录中的动态值带入报告
 * @param counts 当前样本的指标
 * @param name 固定指标名
 * @param amount 数量或求和增量
 */
function add(counts: Counts, name: string, amount = 1): void {
	counts[name] = (counts[name] ?? 0) + amount;
}

/**
 * 保留同键多行，重复键不得静默覆盖
 * @param index 当前文件内的分组
 * @param id 分组键
 * @param value 新记录
 */
function group<T>(index: Map<string, T[]>, id: string, value: T): void {
	const values = index.get(id) ?? [];
	values.push(value);
	index.set(id, values);
}

/**
 * 返回有效的内容块，保留原始数组顺序
 * @param row 顶层事件
 */
function blocks(row: Row): Row[] {
	const content = object(row.message).content;
	return Array.isArray(content) ? content.map(object) : [];
}

/**
 * 将用户角色分成互斥类别，摘要、元消息和工具结果优先于来源
 * @param entry 待判断的用户角色记录
 * @param child 是否来自子文件
 */
function userKind({ line, row }: Entry, child: boolean): string {
	const content = blocks(row);
	for (const block of content) if (block.type === "tool_result") return "resultRows";
	if (row.isCompactSummary) return "summaryRows";
	if (row.isMeta) return "metaRows";
	const origin = object(row.origin).kind;
	if (origin === "human") return "humanRows";
	if (origin === "task-notification") return "notificationRows";
	if (child && line === 1 && row.parentUuid === null) return "delegations";
	if (content.length === 1 && content[0]?.text === "[Request interrupted by user for tool use]") return "interruptMarkers";
	return "otherUserRows";
}

/**
 * 检验同一消息内的用量快照，并对有明确配对的并发调用检查返回顺序
 * @param counts 累积的样本指标
 * @param entries 同一流内具有相同消息 ID 的行
 * @param paired 调用键到唯一结果的映射
 */
function inspectMessage(counts: Counts, entries: Entry[], paired: Map<string, Tool>): void {
	const first = object(entries[0]?.row.message);
	let same = true;
	let calls = 0;
	let previous = 0;
	let complete = true;
	let inverted = false;
	for (const { row } of entries) {
		const message = object(row.message);
		if (!isDeepStrictEqual(first.usage, message.usage)) same = false;
		const output = object(message.usage).output_tokens;
		if (typeof output === "number") add(counts, "outputByRow", output);
		for (const block of blocks(row)) {
			if (block.type !== "tool_use") continue;
			calls++;
			const line = paired.get(key(block.id))?.line;
			if (!line) complete = false;
			else if (line < previous) inverted = true;
			previous = line ?? previous;
		}
	}
	if (entries.length > 1) {
		add(counts, same ? "sameUsageGroups" : "changedUsageGroups");
		if (!same && first.stop_reason === null && object(entries.at(-1)?.row.message).stop_reason) add(counts, "changedWithStop");
	}
	// 不为字段冲突的消息选一个任意数值作为总量
	const output = object(first.usage).output_tokens;
	if (same && typeof output === "number") add(counts, "outputOnceIfStable", output);
	else add(counts, "excludedUsageGroups");
	if (calls > 1 && complete) {
		add(counts, "pairedMultiCallGroups");
		if (inverted) add(counts, "outOfOrderGroups");
	}
}

/**
 * 从压缩边界反查保留区间和摘要，不假设下一行一定是摘要
 * @param counts 累积的样本指标
 * @param boundary 边界记录
 * @param byUuid 完整文件的 UUID 索引
 */
function inspectBoundary(counts: Counts, boundary: Entry, byUuid: Map<string, Entry>): void {
	add(counts, "boundaries");
	const { row, line } = boundary;
	const metadata = object(row.compactMetadata);
	const segment = object(metadata.preservedSegment);
	const summary = byUuid.get(key(segment.anchorUuid));
	if (metadata.trigger === "auto") add(counts, "automatic");
	if (row.parentUuid === null && byUuid.has(key(row.logicalParentUuid))) add(counts, "logicalReconnect");
	if (byUuid.has(key(segment.headUuid)) && byUuid.has(key(segment.tailUuid)) && segment.tailUuid === row.logicalParentUuid) add(counts, "preserved");
	if (!summary?.row.isCompactSummary) return;
	add(counts, "summaryAnchors");
	if (summary.line > line + 1) add(counts, "nonAdjacentSummaries");
	if (Date.parse(key(summary.row.timestamp)) < Date.parse(key(row.timestamp))) add(counts, "earlierSummaryTime");
}

/**
 * 在主文件内对照派发、回执和已扫描的子文件
 * @param counts 累积的样本指标
 * @param children 按项目、主会话、派发 ID 分组的子文件
 * @param file 父文件
 * @param id 派发 ID
 * @param result 唯一匹配的回执
 */
function inspectAgent(counts: Counts, children: Children, file: ClaudeFile, id: string, result?: Tool): void {
	add(counts, "dispatches");
	const matches = children.get(JSON.stringify([file.project, file.session, id]));
	const child = matches?.[0];
	if (!child || matches?.length !== 1) return;
	add(counts, "dispatchMetaMatches");
	const receipt = object(result?.row.toolUseResult);
	if (receipt.agentId === child.id) add(counts, "agentIdMatches");
	if (child.stopped && result?.block.is_error) add(counts, "stoppedWithError");
	if (receipt.status === "completed") add(counts, "completed");
	if (receipt.status === "async_launched") {
		add(counts, "launched");
		if (child.last > Date.parse(key(result?.row.timestamp))) add(counts, "activityAfterLaunch");
	}
}

interface Selection {
	/** 以总行数匿名定位本次样本，若存在多个候选则拒绝选择 */
	size: number;
	/** 区间首行，包含 */
	first: number;
	/** 区间末行，包含 */
	last: number;
	/** 唯一候选文件的匿名关系视图 */
	projection?: Row[];
}

/**
 * 只接收三个正整数，不接受路径、会话 ID 或原文查询
 * @param args 脚本参数
 */
function selection(args: string[]): Selection | undefined {
	if (!args.length) return;
	const size = Number(args[1]);
	const first = Number(args[2]);
	const last = Number(args[3]);
	if (args.length !== 4 || args[0] !== "--lines" || ![size, first, last].every(Number.isSafeInteger)
		|| first < 1 || last < first || last > size) throw new Error();
	return { size, first, last };
}

/**
 * 将标识替换为同一文件中的行号，未知标签和任意正文都不进入输出
 * @param range 匿名样本区间
 * @param entries 当前文件内的全部事件
 * @param paired 工具块的唯一返回
 * @param file 文件归属
 * @param children 子文件索引
 */
function project(range: Selection, entries: Entry[], paired: Map<string, Tool>, file: ClaudeFile, children: Children): void {
	if (range.projection) throw new Error();
	const lines = new Map<string, number>();
	const firstMessage = new Map<string, number>();
	const firstPrompt = new Map<string, number>();
	for (const { row, line } of entries) {
		const uuid = key(row.uuid);
		if (uuid) lines.set(uuid, line);
		const message = key(object(row.message).id);
		if (message && !firstMessage.has(message)) firstMessage.set(message, line);
		const prompt = key(row.promptId);
		if (prompt && !firstPrompt.has(prompt)) firstPrompt.set(prompt, line);
	}
	range.projection = [];
	for (const entry of entries) {
		const { row, line } = entry;
		if (line < range.first || line > range.last) continue;
		const view: Row = { line, parent: lines.get(key(row.parentUuid)), promptFirst: firstPrompt.get(key(row.promptId)) };
		if (row.type === "user") {
			view.kind = userKind(entry, !!file.agentId);
			view.source = lines.get(key(row.sourceToolAssistantUUID));
			const { promptIndex, turnIndex } = object(row.turnPosition);
			if (Number.isInteger(promptIndex) && Number.isInteger(turnIndex)) view.position = [promptIndex, turnIndex];
		} else if (row.type === "assistant") {
			view.kind = "assistant";
			view.messageFirst = firstMessage.get(key(object(row.message).id));
			const calls: Row[] = [];
			for (const [index, block] of blocks(row).entries()) {
				if (block.type !== "tool_use") continue;
				const id = key(block.id);
				const result = paired.get(id);
				const call: Row = { index, result: result?.line ?? null };
				if (result?.block.is_error) call.error = true;
				if (block.name === "Agent") {
					const matched = children.get(JSON.stringify([file.project, file.session, id]));
					if (matched?.length === 1) call.childLines = matched[0]?.size;
					const status = object(result?.row.toolUseResult).status;
					if (status === "async_launched" || status === "completed") call.status = status;
				}
				calls.push(call);
			}
			if (calls.length) view.calls = calls;
		} else if (row.type === "system" && row.subtype === "compact_boundary") {
			view.kind = "boundary";
			view.logicalParent = lines.get(key(row.logicalParentUuid));
			const segment = object(object(row.compactMetadata).preservedSegment);
			view.head = lines.get(key(segment.headUuid));
			view.tail = lines.get(key(segment.tailUuid));
			view.summary = lines.get(key(segment.anchorUuid));
		} else if (row.type === "attachment" && object(row.attachment).type === "queued_command") {
			view.kind = object(row.attachment).humanTurn === true ? "queuedHuman" : "queued";
		} else view.kind = "other";
		range.projection.push(view);
	}
}

/**
 * 以工具块的 ID 为主键，UUID 仅作为独立的交叉验证信号
 * @param counts 累积的样本指标
 * @param file 当前文件
 * @param use 工具调用块
 * @param results 工具返回块
 * @param children 子文件索引
 */
function pairTools(counts: Counts, file: ClaudeFile, use: Map<string, Tool[]>, results: Map<string, Tool[]>, children: Children): Map<string, Tool> {
	const paired = new Map<string, Tool>();
	for (const id of new Set([...use.keys(), ...results.keys()])) {
		const calls = use.get(id) ?? [];
		const returns = results.get(id) ?? [];
		const call = calls[0];
		const result = returns[0];
		if (!id || calls.length > 1 || returns.length > 1) {
			add(counts, "ambiguousToolKeys");
			continue;
		}
		if (!call) {
			add(counts, "orphanResults");
			continue;
		}
		if (call.block.name === "Agent") inspectAgent(counts, children, file, id, result);
		if (!result) {
			add(counts, "missingResults");
			continue;
		}
		paired.set(id, result);
		if (call.row.uuid && call.row.uuid === result.row.sourceToolAssistantUUID) add(counts, "sourceMatches");
		if (call.row.uuid && call.row.uuid === result.row.parentUuid) add(counts, "parentMatches");
		if (call.line < result.line) add(counts, "resultAfterCall");
	}
	add(counts, "pairs", paired.size);
	return paired;
}

/**
 * 统计同一文件内的引用，只有 UUID 跨流复用一项需要跨文件对照
 * @param counts 累积的样本指标
 * @param entries 已解码事件
 * @param seen 先前文件的 UUID 集合
 */
function inspectLinks(counts: Counts, entries: Entry[], seen: Set<string>): void {
	const byUuid = new Map<string, Entry>();
	const successors = new Map<string, Entry[]>();
	const deliveries = new Set<string>();
	const snapshots = new Set<string>();
	for (const entry of entries) {
		const { row } = entry;
		const uuid = key(row.uuid);
		if (uuid) {
			if (byUuid.has(uuid)) add(counts, "duplicateUuid");
			if (seen.has(uuid)) add(counts, "reusedAcrossFiles");
			byUuid.set(uuid, entry);
		}
		if (row.type === "queue-operation" && row.operation === "remove" && row.commandUuid && row.deliveryId) {
			deliveries.add(JSON.stringify([row.commandUuid, row.deliveryId]));
		}
		if (row.type === "file-history-snapshot" && key(row.messageId)) snapshots.add(key(row.messageId));
	}
	for (const uuid of byUuid.keys()) seen.add(uuid);
	add(counts, "uniqueInFile", byUuid.size);
	for (const entry of entries) {
		const { row } = entry;
		const parent = key(row.parentUuid);
		if (parent) {
			group(successors, parent, entry);
			add(counts, byUuid.has(parent) ? "resolvedParents" : "missingParents");
		}
		if (row.type === "system" && row.subtype === "compact_boundary") inspectBoundary(counts, entry, byUuid);
		if (row.type === "file-history-delta") {
			add(counts, "deltas");
			const snapshot = key(row.snapshotMessageId);
			if (snapshots.has(snapshot) && byUuid.get(snapshot)?.row.type === "user"
				&& byUuid.get(key(row.messageId))?.row.type === "assistant") add(counts, "deltaLinks");
		}
		const attachment = object(row.attachment);
		if (row.type === "attachment" && attachment.type === "queued_command") {
			add(counts, "queued");
			const origin = object(attachment.origin).kind;
			if (origin === "human" && attachment.humanTurn === true) add(counts, "queuedHuman");
			if (origin === "peer") add(counts, "queuedPeer");
			if (origin === "task-notification") add(counts, "queuedTask");
			if (deliveries.has(JSON.stringify([attachment.source_uuid, attachment.delivery_id]))) add(counts, "queuedRemoveLinks");
		}
	}
	for (const list of successors.values()) if (list.length > 1) add(counts, "fanOutParents");
}

/**
 * 逐文件解码，在载入下一份正文前释放所有事件对象
 * @param file 已通过目录筛选的文件
 * @param counts 主流或子流的统计表
 * @param children 当前调查的子代理元数据
 * @param seen 同类文件中已出现的 UUID
 * @param range 可选的匿名样本区间
 */
function inspectFile(file: ClaudeFile, counts: Counts, children: Children, seen: Set<string>, range?: Selection): void {
	const stamp = sourceStamp(file.path);
	if (!stamp) throw new Error();
	const lines = readFileSync(file.path, "utf8").split(/\r?\n/);
	if (sourceStamp(file.path) !== stamp) throw new Error();
	if (lines.at(-1) === "") lines.pop();
	add(counts, "files");
	add(counts, "lines", lines.length);
	const entries: Entry[] = [];
	const messages = new Map<string, Entry[]>();
	const calls = new Map<string, Tool[]>();
	const results = new Map<string, Tool[]>();
	let last = 0;
	for (const [index, line] of lines.entries()) {
		let row: Row;
		try {
			row = object(JSON.parse(line));
		} catch {
			add(counts, "malformed");
			continue;
		}
		const entry = { row, line: index + 1 };
		entries.push(entry);
		const time = Date.parse(key(row.timestamp));
		if (Number.isFinite(time)) last = Math.max(last, time);
		if (row.version && row.version !== "2.1.287") add(counts, "otherVersion");
		if (!row.sessionId) add(counts, "noSessionId");
		else if (row.sessionId !== file.session) add(counts, "wrongSessionId");
		if (file.agentId && row.agentId !== file.agentId) add(counts, "wrongAgentId");
		if (row.type === "user") {
			add(counts, "user");
			add(counts, userKind(entry, !!file.agentId));
		} else if (row.type === "assistant") {
			add(counts, "assistant");
			const id = key(object(row.message).id);
			if (id) group(messages, id, entry);
			else add(counts, "noMessageId");
		} else continue;
		let uses = 0;
		for (const block of blocks(row)) {
			if (row.type === "assistant" && block.type === "tool_use") {
				uses++;
				add(counts, "calls");
				group(calls, key(block.id), { ...entry, block });
			}
			if (row.type === "user" && block.type === "tool_result") {
				add(counts, "results");
				if (block.is_error === true) add(counts, "errors");
				if (object(row.toolUseResult).contentNotInModelContext) add(counts, "outsideContext");
				group(results, key(block.tool_use_id), { ...entry, block });
			}
		}
		if (uses > 1) {
			add(counts, "multiCallRows");
			add(counts, "callsOnMultiCallRows", uses);
		}
	}
	inspectLinks(counts, entries, seen);
	const paired = pairTools(counts, file, calls, results, children);
	if (range?.size === lines.length) project(range, entries, paired, file, children);
	add(counts, "messageGroups", messages.size);
	for (const rows of messages.values()) inspectMessage(counts, rows, paired);
	if (file.agentId) {
		const meta = agentMeta(file);
		if (!meta) return;
		add(counts, "withMeta");
		const id = JSON.stringify([file.project, file.session, meta.toolUseId]);
		group(children, id, { id: file.agentId, size: lines.length, last, stopped: meta.stoppedByUser === true });
	}
}

/** 先建立子文件摘要，再用父文件独立检验回执及关联关系 */
function study(): void {
	const range = selection(process.argv.slice(2));
	const files = scanClaude(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
	if (!files.length) throw new Error();
	const children: Children = new Map();
	const main: Counts = {};
	const child: Counts = {};
	const childIds = new Set<string>();
	const mainIds = new Set<string>();
	for (const file of files) if (file.agentId) inspectFile(file, child, children, childIds, range);
	for (const file of files) if (!file.agentId) inspectFile(file, main, children, mainIds, range);
	if (range && !range.projection) throw new Error();
	console.log(JSON.stringify(range?.projection ?? { main, child }, null, 2));
}

try {
	study();
} catch {
	// 异常栈、JSON 错误和系统错误可能回显文件名或原文
	console.error("未完成统计，请检查样本可读且稳定，或核对 --lines 总行数 首行 末行 能否唯一定位");
	process.exitCode = 1;
}
