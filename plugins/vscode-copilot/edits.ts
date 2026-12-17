import { createHash } from "node:crypto";
import type { Entity, EvidenceRef, PluginContext } from "@agent-insights/sdk";
import type { Trace } from "./conversation.js";
import { count, list, record, type RecordData } from "./replay.js";

/**
 * 统一序列化 URI 和工作台对象形式，保留远程主机、查询和片段
 * @param value 资源字符串或带有 scheme、authority、path 的 URI
 */
export function resource(value: any): string | undefined {
	if (typeof value === "string") {
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	if (typeof value?.path !== "string") return;
	const authority = value.authority || value.scheme === "file" ? "//" + (value.authority ?? "") : "";
	return (value.scheme ? value.scheme + ":" : "") + authority + value.path
		+ (value.query ? "?" + value.query : "") + (value.fragment ? "#" + value.fragment : "");
}

/**
 * 根据 VS Code 的一基行列坐标执行同一批修改，使用 UTF-16 码元并保留原始换行
 * @param source 此批次开始前的全文
 * @param edits 同一坐标系下的替换
 * @returns 有范围越界或互相重叠时不生成新版本
 */
export function applyText(source: string, edits: unknown): string | undefined {
	if (!Array.isArray(edits)) return;
	const offsets = [0];
	const lengths: number[] = [];
	for (const match of source.matchAll(/\r\n|\r|\n/g)) {
		lengths.push(match.index - offsets.at(-1)!);
		offsets.push(match.index + match[0].length);
	}
	lengths.push(source.length - offsets.at(-1)!);

	/**
	 * 把合法位置换算为绝对偏移，不把换行符当作可定位列
	 * @param line 从 1 开始的行号
	 * @param column 从 1 开始的列号
	 */
	function offset(line: number, column: number): number {
		if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || line > offsets.length
			|| column < 1 || column > lengths[line - 1]! + 1) return -1;
		return offsets[line - 1]! + column - 1;
	}

	// 统一从后向前应用，多个同位置的插入遵循原始数组顺序
	const replacements = edits.map((item, index) => ({
		from: offset(item?.range?.startLineNumber, item?.range?.startColumn),
		to: offset(item?.range?.endLineNumber, item?.range?.endColumn), text: item?.text, index,
	})).sort((a, b) => b.from - a.from || b.to - a.to || b.index - a.index);
	let next = source.length;
	const chunks: string[] = [];
	for (const { from, to, text } of replacements) {
		if (from < 0 || to < from || to > next || typeof text !== "string") return;
		chunks.push(source.slice(to, next), text);
		next = from;
	}
	return source.slice(0, next) + chunks.reverse().join("");
}

/** 按工作台 epoch 排序的操作及其来源 */
interface Action {
	/** 文件基线或操作 */
	data: RecordData;

	/** 工作台时间线序号 */
	epoch: number;

	/** 是否为请求开始时的基线 */
	baseline: boolean;

	/** 在编辑状态中的位置 */
	pointer: string;
}

/** 恢复操作时可验证的最新文件状态 */
interface Version {
	/** 当前位置可知的完整文本，缺省表示未知或已删除 */
	text?: string;

	/** 对应文件身份 */
	artifact: string;

	/** 用于核对当前文本的记录 */
	ref: EvidenceRef;
}

/**
 * 从编辑会话内容库读取文件，按原始字节核验 SHA-1 七位前缀
 * @param ctx 只读服务
 * @param path 编辑状态路径
 * @param hash 工作台内容标识，如 `642e51f`
 * @param trace 追踪数据
 * @param entity 对应的文件观察
 */
async function content(ctx: PluginContext, path: string, hash: unknown, trace: Trace, entity: Entity): Promise<string | undefined> {
	if (hash === undefined) return;
	try {
		if (typeof hash !== "string" || !/^[0-9a-f]{7}$/.test(hash)) throw new Error();
		const file = path.slice(0, -"state.json".length) + "contents/" + hash;
		const bytes = await ctx.files.bytes(file);
		if (!createHash("sha1").update(bytes).digest("hex").startsWith(hash)) throw new Error();
		entity.evidence.push({ path: file, label: "已核验摘要 " + hash });
		return Buffer.from(bytes).toString("utf8");
	} catch {
		ctx.signal.throwIfAborted();
		trace.diagnostics.push({ entity: entity.id, message: "内容文件缺失或摘要不符" });
		return;
	}
}

/**
 * 还原工作台编辑操作、游标和快照，只在同请求内关联撤销边界
 * @param trace 已生成交互的追踪
 * @param ctx 只读资源服务
 * @param path 同一工作区、同一会话的编辑状态文件
 */
export async function edits(trace: Trace, ctx: PluginContext, path: string): Promise<void> {
	const state = await ctx.json(path);
	if (state?.version !== 2) {
		trace.diagnostics.push({ message: "未知的编辑状态版本", evidence: [{ path }] });
		return;
	}
	const timeline = record(state.timeline);
	const cursor = count(timeline.currentEpoch);
	const turns = trace.entities.filter(entity => entity.kind === "turn");
	const stops = trace.entities.filter(entity => entity.kind === "copilot.undoStop");
	const checkpoints: Entity[] = [];
	const versions = new Map<string, Version>();
	const artifacts = new Map<string, string>();

	/**
	 * 获取同一资源的稳定标识，改名时沿用原文件身份
	 * @param uri 规范化的资源地址
	 */
	function artifact(uri: string): string {
		let id = artifacts.get(uri);
		if (!id) {
			id = "artifact/" + uri;
			artifacts.set(uri, id);
			trace.artifacts.push({ id, path: uri });
		}
		return id;
	}

	/**
	 * 创建以结构化位置为证据的编辑观察
	 * @param pointer 在 state.json 内的位置
	 * @param title 展示名称
	 * @param attributes 可展示字段
	 * @param kind 观察类型
	 */
	function add(pointer: string, title: string, attributes: RecordData, kind = "file"): Entity {
		const entity: Entity = { id: "edit" + pointer, title, attributes, kind, type: "observation", sequence: trace.entities.length,
			evidence: [{ path, pointer, projected: true, raw: JSON.stringify(attributes) }] };
		trace.entities.push(entity);
		if (attributes.requestId) {
			const matches = turns.filter(turn => turn.attributes?.requestId === attributes.requestId);
			if (matches.length === 1) trace.relations.push({ from: matches[0]!.id, to: entity.id, kind: "contains", confidence: "confirmed" });
			else trace.diagnostics.push({ entity: entity.id, message: "编辑请求缺失或不唯一", candidates: matches.map(item => item.id) });
		}
		return entity;
	}

	// 初始内容与最近快照的 originalHash 覆盖范围不同，分别保留
	for (const [i, pair] of list(state.initialFileContents).entries()) {
		const uri = resource(pair?.[0]);
		if (!uri) continue;
		const entity = add("/initialFileContents/" + i, "初始内容 · " + uri, { path: uri, hash: pair[1] });
		const text = await content(ctx, path, pair[1], trace, entity);
		const file = artifact(uri);
		versions.set(uri, { text, artifact: file, ref: entity.evidence[0]! });
		trace.revisions.push({ entity: entity.id, id: entity.id, artifact: file, after: text, evidence: entity.evidence });
	}

	for (const [i, raw] of list(timeline.checkpoints).entries()) {
		const { requestId, undoStopId, checkpointId, epoch, label } = record(raw);
		const checkpoint = add("/timeline/checkpoints/" + i, typeof label === "string" ? label : "检查点 " + i,
			{ requestId, undoStopId, checkpointId, epoch, currentEpoch: cursor }, "copilot.checkpoint");
		checkpoints.push(checkpoint);
		if (!undoStopId || !requestId) continue;
		const matches = stops.filter(item => item.attributes?.requestId === requestId && item.attributes?.undoStopId === undoStopId);
		if (matches.length === 1) trace.relations.push({ from: matches[0]!.id, to: checkpoint.id, kind: "references", confidence: "confirmed" });
		else trace.diagnostics.push({ entity: checkpoint.id, message: "撤销边界缺失或不唯一", candidates: matches.map(item => item.id) });
	}
	checkpoints.sort((a, b) => Number(a.attributes?.epoch) - Number(b.attributes?.epoch));

	const actions: Action[] = [];
	for (const field of ["fileBaselines", "operations"]) {
		const baseline = field === "fileBaselines";
		for (const [i, raw] of list(timeline[field]).entries()) {
			const data = record(baseline ? raw?.[1] : raw);
			const epoch = count(data.epoch);
			const pointer = "/timeline/" + field + "/" + i + (baseline ? "/1" : "");
			if (epoch === undefined || !Number.isSafeInteger(epoch)) {
				trace.diagnostics.push({ message: "缺少有效编辑序号", evidence: [{ path, pointer }] });
				continue;
			}
			actions.push({ data, epoch, baseline, pointer });
		}
	}

	// 保留游标后的记录供前后比较，不能将这些记录当成当前生效的修改
	for (const { data, epoch, baseline, pointer } of actions.sort((a, b) => a.epoch - b.epoch)) {
		const uri = resource(data.uri ?? data.oldUri);
		if (!uri) {
			trace.diagnostics.push({ message: "编辑操作缺少资源地址", evidence: [{ path, pointer }] });
			continue;
		}
		const version = versions.get(uri);
		const file = version?.artifact ?? artifact(uri);
		if (baseline) {
			versions.set(uri, { text: typeof data.content === "string" ? data.content : undefined, artifact: file, ref: { path, pointer } });
			continue;
		}

		const { requestId, type } = data;
		const active = cursor === undefined ? undefined : epoch < cursor;
		const next = type === "rename" ? resource(data.newUri) : uri;
		const entity = add(pointer, String(type) + " · " + uri, { type, path: uri, requestId, epoch, active,
			newUri: type === "rename" ? next : undefined, edits: type === "textEdit" || type === "notebookEdit" ? data.edits : undefined });
		let before = version?.text;
		let after: string | undefined;
		if (type === "create") {
			before = undefined;
			after = typeof data.initialContent === "string" ? data.initialContent : undefined;
		} else if (type === "delete") {
			if (typeof data.finalContent === "string") before = data.finalContent;
		} else if (type === "textEdit" && before !== undefined) {
			after = applyText(before, data.edits);
		} else if (type === "rename" && next) {
			after = before;
			artifacts.set(next, file);
		}
		if (type !== "delete" && after === undefined) {
			trace.diagnostics.push({ entity: entity.id, message: type === "notebookEdit" ? "笔记本修改保留为结构化操作" : "缺少基线或无法还原编辑范围" });
		}
		versions.delete(uri);
		if (next && type !== "delete") versions.set(next, { text: after, artifact: file, ref: entity.evidence[0]! });
		if (version && type !== "create") entity.evidence.push(version.ref);
		const checkpoint = checkpoints.find(item => item.attributes?.requestId === requestId && Number(item.attributes?.epoch) > epoch);
		if (checkpoint) trace.relations.push({ from: entity.id, to: checkpoint.id, kind: "precedes", confidence: "confirmed" });
		trace.revisions.push({ id: entity.id, entity: entity.id, artifact: file, before, after, epoch, active,
			checkpoint: checkpoint?.attributes?.checkpointId as string | undefined, evidence: entity.evidence });
	}

	for (const [i, raw] of list(state.recentSnapshot?.entries).entries()) {
		const { originalHash, currentHash, state: review, isDeleted } = record(raw);
		const uri = resource(raw?.resource);
		if (!uri) continue;
		const entity = add("/recentSnapshot/entries/" + i, "最近快照 · " + uri, { path: uri, originalHash, currentHash, review, isDeleted });
		const before = await content(ctx, path, originalHash, trace, entity);
		const after = isDeleted ? undefined : await content(ctx, path, currentHash, trace, entity);
		trace.revisions.push({ id: entity.id, entity: entity.id, artifact: artifact(uri), before, after, evidence: entity.evidence });
	}
}
