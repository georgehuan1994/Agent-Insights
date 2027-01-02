import { localizePreview, localized, phrase, translations } from "./translations.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { redactSecrets, type IEntity, type IEvidenceRef, type IPluginContext } from "@agent-insights/sdk";
import { displayFields, type TTrace } from "./facts.js";
import { count, list, projected, record, type TRecordData, type Replay } from "./replay.js";
import { argumentsOf, visible } from "./sdk-display.js";

/**
 * 统一序列化 URI 和工作台对象形式，排除含控制字符、受保护信息或附件正文的地址
 * @param value 资源字符串，如 `file:///d%3A/books/a.ts`，也可传入工作台 URI 对象
 * @returns 统一后的资源地址，如 `file:///d:/books/a.ts`，缺少有效路径时返回 undefined
 */
export function resource(value: any): string | undefined {
	let raw: string;
	if (typeof value === "string") raw = value;
	else {
		if (typeof value?.path !== "string") return;
		const authority = value.authority || value.scheme === "file" ? "//" + (value.authority ?? "") : "";
		raw = (value.scheme ? value.scheme + ":" : "") + authority + value.path
			+ (value.query ? "?" + value.query : "") + (value.fragment ? "#" + value.fragment : "");
	}

	// 原始值与解码后任一形式包含受保护信息时均省略，避免把不同私密路径合并为同一占位文件
	let decoded = raw;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		// 裸路径可以含有百分号，格式错误的 URI 则无法安全解释
		if (/^[a-z][\w+.-]*:\/\//i.test(raw)) return;
	}
	if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(decoded)
		|| /^data:/i.test(decoded) || visible(raw) !== raw || visible(decoded) !== decoded) return;
	return typeof value === "string" ? decoded : raw;
}

/**
 * 按 VS Code 从 1 开始的行列坐标执行同一批修改，使用 UTF-16 码元并保留原始换行
 * @param source 此批次开始前的全文
 * @param edits 同一坐标系下的替换
 * @returns 修改后的完整文本，范围越界或互相重叠时返回 undefined
 */
export function applyText(source: string, edits: unknown): string | undefined {
	if (!Array.isArray(edits)) return;

	// 单独记录行首位置和不含换行符的行长，使 CRLF 只划分一次行界
	const offsets = [0];
	const lengths: number[] = [];
	for (const match of source.matchAll(/\r\n|\r|\n/g)) {
		lengths.push(match.index - offsets.at(-1)!);
		offsets.push(match.index + match[0].length);
	}
	lengths.push(source.length - offsets.at(-1)!);

	// 整文件替换可以延伸到较长文本的末行之后，普通局部编辑仍严格校验边界
	const { range, text } = record(edits[0]);
	if (range?.startLineNumber === 1 && range.startColumn === 1 && range.endColumn === 1 && typeof text === "string") {
		const lines = text.split(/\r\n|\r|\n/).length;
		if (edits.length === 1 && range.endLineNumber === Math.max(offsets.length, lines) + 1) return text;

		// 缩短文件时工作台可将覆盖和删除余行拆开，两段必须在新文本后的行首相接并覆盖原文件
		const tail = edits[1]?.range;
		if (edits.length === 2 && lines < offsets.length && range.endLineNumber === lines + 1
			&& tail?.startLineNumber === range.endLineNumber && tail.startColumn === 1
			&& tail.endLineNumber === offsets.length + 1 && tail.endColumn === 1 && edits[1].text === "") return text;
	}

	/**
	 * 把合法位置换算为绝对偏移，不把换行符当作可定位列
	 * @param line 从 1 开始的行号
	 * @param column 从 1 开始的列号，单位为 UTF-16 码元
	 * @returns 从 0 开始的码元偏移，非法位置返回 -1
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
interface IAction {
	/** 文件基线或操作 */
	data: TRecordData;

	/** 工作台时间线序号 */
	epoch: number;

	/** 是否为请求开始时的基线 */
	baseline: boolean;

	/** 在编辑状态中的 JSON Pointer，如 `/timeline/operations/0` */
	pointer: string;
}

/** 唯一对应工作台编辑操作的响应分组及其前置撤销边界 */
interface IEditMatch {
	/** 请求响应中保存的编辑组 */
	group: IEntity;

	/** 紧邻该组的撤销边界标识，缺失或隔有其他活动时不推断 */
	stop?: string;
}

/**
 * 对照请求、资源及原始编辑数组，只有双向唯一匹配时才关联响应和文件操作
 * @param trace 已投影的响应片段
 * @param log 保留原始替换数组的工作台快照
 * @param actions 编辑时间线的基线和操作
 * @returns 含编辑组的请求及按操作位置核对的匹配，多个响应争用同一操作时值为空
 */
function matchEdits(trace: TTrace, log: Replay, actions: IAction[]) {
	// 同一请求标识被多次使用时，响应下标不能区分不同来源
	const requests = new Map<string, TRecordData | undefined>();
	for (const request of list(log.state?.requests)) {
		const id = request?.requestId;
		if (typeof id === "string" && id) requests.set(id, requests.has(id) ? undefined : request);
	}

	// 先按请求和资源缩小候选范围，避免对整份会话反复比较修改内容
	const candidates = new Map<string, IAction[]>();
	for (const action of actions) {
		const { type, requestId, uri } = action.data;
		if (action.baseline || !requests.get(requestId) || type !== "textEdit" && type !== "notebookEdit") continue;
		const path = resource(uri);
		if (!path) continue;
		const key = JSON.stringify([requestId, path, type]);
		const items = candidates.get(key) ?? [];
		items.push(action);
		candidates.set(key, items);
	}

	const matches = new Map<string, IEditMatch | null>();
	const groupedRequests = new Set<string>();
	for (const group of trace.entities) {
		const type = group.kind === "copilot.textEditGroup" ? "textEdit" : group.kind === "copilot.notebookEditGroup" ? "notebookEdit" : undefined;
		if (!type) continue;
		const { requestId, responseIndex } = group.attributes ?? {};
		if (typeof requestId !== "string" || typeof responseIndex !== "number" || !Number.isSafeInteger(responseIndex)) continue;
		groupedRequests.add(requestId);
		const parts = list(requests.get(requestId)?.response);
		const part = parts[responseIndex];
		const path = resource(part?.uri);
		if (!path || part.kind !== type + "Group") continue;

		// 末尾可能有空的结束批次，多个非空批次的坐标系无法安全合并
		const batches = list(part.edits);
		if (!batches.every(Array.isArray)) continue;
		const changes = batches.filter(batch => batch.length);
		if (changes.length !== 1) continue;
		const key = JSON.stringify([requestId, path, type]);
		const found = candidates.get(key)?.filter(action => isDeepStrictEqual(action.data.edits, changes[0]));
		if (found?.length !== 1) continue;

		// 只有本次编辑的地址标记可以隔在撤销边界和编辑组之间
		let previous = parts[responseIndex - 1];
		if (previous?.kind === "codeblockUri" && previous.isEdit === true && resource(previous.uri) === path) previous = parts[responseIndex - 2];
		const stop = previous?.kind === "undoStop" && typeof previous.id === "string" ? previous.id : undefined;
		const pointer = found[0]!.pointer;
		matches.set(pointer, matches.has(pointer) ? null : { group, stop });
	}
	return { groupedRequests, matches };
}

/** 恢复操作时可验证的最新文件状态 */
interface IVersion {
	/** 当前位置可知的完整文本，缺省表示未知或已删除 */
	text?: string;

	/** 对应的文件标识，如 `artifact/file:///d:/books/a.ts` */
	artifact: string;

	/** 用于核对当前文本的记录 */
	ref: IEvidenceRef;
}

/** 文件时间线中可验证的操作，未知类别沿用原名 */
const operationNames = new Map<string, keyof typeof translations>([
	["textEdit", "editText"], ["notebookEdit", "editNotebook"], ["rename", "renameFile"],
	["create", "createFile"], ["delete", "deleteFile"],
]);

/**
 * 从编辑会话内容库读取文件，按原始字节核验 SHA-1 七位前缀
 * @param ctx 只读服务
 * @param path 编辑状态路径，如 `workspaceStorage/bookshop/chatEditingSessions/demo/state.json`
 * @param hash 工作台内容标识，如 `642e51f`
 * @param trace 追踪数据
 * @param entity 对应的文件观察
 * @returns 核验通过的文本，内容缺失或摘要不符时返回 undefined
 */
async function content(ctx: IPluginContext, path: string, hash: unknown, trace: TTrace, entity: IEntity): Promise<string | undefined> {
	if (hash === undefined) return;
	try {
		// 只允许工作台使用的七位十六进制标识作为文件名
		if (typeof hash !== "string" || !/^[0-9a-f]{7}$/.test(hash)) throw new Error();
		const file = path.slice(0, -"state.json".length) + "contents/" + hash;
		const bytes = await ctx.files.bytes(file);
		if (!createHash("sha1").update(bytes).digest("hex").startsWith(hash)) throw new Error();
		entity.evidence.push({ ...ctx.evidence(file), label: { message: phrase("verifiedHash", { hash }) } });
		return Buffer.from(bytes).toString("utf8");
	} catch {
		ctx.signal.throwIfAborted();
		trace.diagnostics.push({ evidence: [], entity: entity.id, ...localized("message", "missingFileOrDigestMismatch") });
		return;
	}
}

/**
 * 还原工作台编辑操作、游标和快照，只在同请求内关联撤销边界
 * @param trace 已生成交互的追踪
 * @param ctx 只读资源服务
 * @param path 同一工作区、同一会话的编辑状态文件，如 `workspaceStorage/bookshop/chatEditingSessions/demo/state.json`
 * @param log 已还原的会话，缺省时不推断编辑组和操作的对应关系
 */
export async function edits(trace: TTrace, ctx: IPluginContext, path: string, log?: Replay): Promise<void> {
	// 只有已知格式才能用游标推断文件修改的生效范围
	const state = await ctx.json(path);
	if (state?.version !== 2) {
		trace.diagnostics.push({ ...localized("message", "unknownEditStateVersion"), evidence: [ctx.evidence(path)] });
		return;
	}
	const timeline = record(state.timeline);
	const cursor = count(timeline.currentEpoch);
	const turns = trace.entities.filter(entity => entity.kind === "turn");
	const stops = trace.entities.filter(entity => entity.kind === "copilot.undoStop");
	const checkpoints: IEntity[] = [];
	const boundaries = new Map<string, IEntity | undefined>();
	const versions = new Map<string, IVersion>();
	const artifacts = new Map<string, string>();

	/**
	 * 按地址获取资源标识，改名后保留两端的独立身份
	 * @param uri 规范化的资源地址，如 `file:///d:/books/a.ts`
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
	 * @param pointer 在 state.json 内的位置，如 `/timeline/operations/0`
	 * @param title 原始协议名称或已明确声明引用的标题
	 * @param attributes 可展示字段
	 * @param kind 观察类型
	 */
	function add(pointer: string, title: string | Pick<IEntity, "label">, attributes: TRecordData, kind = "file"): IEntity {
		const entity: IEntity = { scope: { stream: "copilot", segment: path, history: "current" }, id: "edit" + pointer, ...(typeof title === "string" ? { label: { raw: title } } : title),
			attributes: displayFields({ track: "file", ...attributes }), kind, type: "observation", sequence: trace.entities.length,
			evidence: [{ ...ctx.evidence(path), pointer, projected: true, raw: JSON.stringify(projected(attributes)) }] };
		trace.entities.push(entity);

		// 编辑状态可能残留已删除的请求，仅在原会话能唯一匹配时建立归属
		if (attributes.requestId) {
			const matches = turns.filter(turn => turn.attributes?.requestId === attributes.requestId);
			if (matches.length === 1) trace.relations.push({ from: { type: "entity", id: matches[0]!.id }, to: { type: "entity", id: entity.id },
				kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
			else trace.diagnostics.push({ evidence: [], entity: entity.id, ...localized("message", "missingOrAmbiguousEditRequest"), candidates: matches.map(item => item.id) });
		}
		return entity;
	}

	// 初始内容与最近快照的 originalHash 覆盖范围不同，分别保留
	for (const [i, pair] of list(state.initialFileContents).entries()) {
		const uri = resource(pair?.[0]);
		if (!uri) continue;
		const entity = add("/initialFileContents/" + i, {
			label: { message: phrase("initialContentsFor", { path: uri }) },
		}, {
			path: uri, hash: pair[1], ...localized("displayName", "initialFileVersion"), sourceType: "initialFileContents",
			...localized("explanation", "versionSavedWhenTheFileWas"),
		});
		const text = await content(ctx, path, pair[1], trace, entity);
		const file = artifact(uri);
		versions.set(uri, { ...(text !== undefined && { text }), artifact: file, ref: entity.evidence[0]! });
		trace.revisions.push({ kind: "change", entity: entity.id, id: entity.id, artifact: file, ...(text !== undefined && { after: text }), evidence: entity.evidence });
	}

	// 同一撤销标识可能出现在不同请求，必须同时核对请求标识
	for (const [i, raw] of list(timeline.checkpoints).entries()) {
		const { requestId, undoStopId, checkpointId, epoch, label } = record(raw);
		const checkpoint = add("/timeline/checkpoints/" + i, typeof label === "string" ? label : {
			label: { message: phrase("checkpointNumber", { index: i }) },
		},
			{ requestId, undoStopId, checkpointId, epoch, currentEpoch: cursor,
				sourceType: "checkpoints", ...localized("displayName", "editCheckpoint"), preview: typeof label === "string" ? label : checkpointId,
				...localized("explanation", "restorablePositionInEditHistoryBoth") }, "copilot.checkpoint");
		checkpoints.push(checkpoint);
		if (typeof requestId !== "string" || !requestId || typeof undoStopId !== "string" || !undoStopId) continue;
		const key = JSON.stringify([requestId, undoStopId]);
		boundaries.set(key, boundaries.has(key) ? undefined : checkpoint);
	}

	// 两端都唯一才能建立撤销关系，重复检查点不能靠出现次序消除歧义
	for (const checkpoint of checkpoints) {
		const { requestId, undoStopId } = checkpoint.attributes!;
		if (typeof requestId !== "string" || !requestId || typeof undoStopId !== "string" || !undoStopId) continue;
		const key = JSON.stringify([requestId, undoStopId]);
		const matches = stops.filter(item => item.attributes?.requestId === requestId && item.attributes?.undoStopId === undoStopId);
		if (matches.length === 1 && boundaries.get(key) === checkpoint) {
			trace.relations.push({ from: { type: "entity", id: matches[0]!.id }, to: { type: "entity", id: checkpoint.id },
				kind: "plugin.copilot.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
		} else {
			boundaries.delete(key);
			trace.diagnostics.push({ evidence: [], entity: checkpoint.id, ...localized("message", "missingOrAmbiguousUndoBoundaryOr"), candidates: matches.map(item => item.id) });
		}
	}
	checkpoints.sort((a, b) => Number(a.attributes?.epoch) - Number(b.attributes?.epoch));

	// 基线以键值对存储，操作直接存储对象，两者按同一套时间线序号合并
	const actions: IAction[] = [];
	for (const field of ["fileBaselines", "operations"]) {
		const baseline = field === "fileBaselines";
		for (const [i, raw] of list(timeline[field]).entries()) {
			const data = record(baseline ? raw?.[1] : raw);
			const epoch = count(data.epoch);
			const pointer = "/timeline/" + field + "/" + i + (baseline ? "/1" : "");
			if (epoch === undefined || !Number.isSafeInteger(epoch)) {
				trace.diagnostics.push({ ...localized("message", "invalidEditNumber"), evidence: [{ ...ctx.evidence(path), pointer }] });
				continue;
			}
			actions.push({ data, epoch, baseline, pointer });
		}
	}

	// 响应内的撤销边界可以早于实际修改，须独立于操作后的检查点核对
	const groups = log && matchEdits(trace, log, actions);

	// 保留游标后的记录供前后比较，不能将这些记录当成当前生效的修改
	for (const { data, epoch, baseline, pointer } of actions.sort((a, b) => a.epoch - b.epoch)) {
		const uri = resource(data.uri ?? data.oldUri);
		if (!uri) {
			trace.diagnostics.push({ ...localized("message", "missingResourceAddressForEdit"), evidence: [{ ...ctx.evidence(path), pointer }] });
			continue;
		}

		// 请求基线只重置后续修改的起点，不额外计为一次文件修改
		const version = versions.get(uri);
		const file = version?.artifact ?? artifact(uri);
		if (baseline) {
			const entity = add(pointer, localized("title", "requestFileBaseline"), { sourceType: "fileBaselines", requestId: data.requestId, path: uri, epoch,
				...localized("explanation", "stateBeforeEditsInThisRequest") }, "copilot.fileBaseline");
			const text = typeof data.content === "string" ? data.content : undefined;
			versions.set(uri, { ...(text !== undefined && { text }), artifact: file, ref: { ...ctx.evidence(path), pointer } });
			trace.revisions.push({ kind: "change", id: entity.id, entity: entity.id, artifact: file, ...(text !== undefined && { after: text }), epoch, evidence: entity.evidence });
			continue;
		}

		const { requestId, type } = data;
		const active = cursor === undefined ? undefined : epoch < cursor;
		const next = type === "rename" ? resource(data.newUri) : uri;
		const target = next && type === "rename" ? artifact(next) : file;
		const entity = add(pointer, String(type) + " · " + uri, { type, path: uri, requestId, epoch, active, currentEpoch: cursor,
			sourceType: type, ...(operationNames.has(type) ? localized("displayName", operationNames.get(type)!) : {}), preview: next && type === "rename" ? uri + " → " + next : uri,
			...localized("explanation", "onlyEditsBeforeTheCurrentCursor"),
			newUri: type === "rename" ? next : undefined, edits: type === "textEdit" || type === "notebookEdit" ? argumentsOf(data.edits) : undefined });

		// 只根据已保存的内容和操作恢复版本，缺失正文时保留未知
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
			entity.attributes!.previousArtifact = file;
		}
		if (type !== "delete" && after === undefined) {
			trace.diagnostics.push({ evidence: [], entity: entity.id, ...localized("message", type === "notebookEdit" ? "notebookEditsRetainedAsStructuredOperations" : "missingBaselineOrInvalidEditRange") });
		}

		// 改名沿用原文件正文并切换到新地址，删除后清空该地址的可用版本
		versions.delete(uri);
		if (next && type !== "delete") versions.set(next, { ...(after !== undefined && { text: after }), artifact: target, ref: entity.evidence[0]! });
		if (version && type !== "create") entity.evidence.push(version.ref);

		// 由响应组核对撤销点，编辑数组没有原生关联标识，关系保留为推断
		const match = groups?.matches.get(pointer);
		const boundary = match?.stop ? boundaries.get(JSON.stringify([requestId, match.stop])) : undefined;
		if (match) {
			trace.relations.push({ from: { type: "entity", id: match.group.id }, to: { type: "entity", id: entity.id },
				kind: "plugin.copilot.record.observes", confidence: "inferred", basis: "source.record", evidence: [] });
			if (boundary) {
				const fields = { undoStopId: match.stop, undoCheckpointId: boundary.attributes?.checkpointId };
				Object.assign(entity.attributes!, fields);
				Object.assign(match.group.attributes!, fields);
				trace.relations.push({ from: { type: "entity", id: entity.id }, to: { type: "entity", id: boundary.id },
					kind: "plugin.copilot.record.references", confidence: "inferred", basis: "source.record", evidence: [] });
			}
		}

		// 后续点只能说明时序，缺少编辑组的旧日志仍可从版本跳转到后续点
		const following = requestId ? checkpoints.find(item => item.attributes?.requestId === requestId && Number(item.attributes?.epoch) > epoch) : undefined;
		if (following) {
			entity.attributes!.nextCheckpointId = following.attributes?.checkpointId;
			trace.relations.push({ from: { type: "entity", id: entity.id }, to: { type: "entity", id: following.id },
				kind: "plugin.copilot.record.precedes", confidence: "confirmed", basis: "source.record", evidence: [] });
		}
		const checkpoint = groups?.groupedRequests.has(requestId) ? boundary : following;
		trace.revisions.push({ kind: "change", id: entity.id, entity: entity.id, artifact: target, epoch, ...(active !== undefined && { active }),
			...(before !== undefined && { before }), ...(after !== undefined && { after }),
			...(typeof checkpoint?.attributes?.checkpointId === "string" && { checkpoint: checkpoint.attributes.checkpointId }), evidence: entity.evidence });
	}

	// 最近快照单独核验原文和当前文本，已删除文件不读取当前内容
	for (const [i, raw] of list(state.recentSnapshot?.entries).entries()) {
		const { originalHash, currentHash, state: review, isDeleted } = record(raw);
		const uri = resource(raw?.resource);
		if (!uri) continue;
		const status = Number.isInteger(review) ? (["modifiedPendingReview", "accepted", "rejected"] as const)[review] : undefined;
		const entity = add("/recentSnapshot/entries/" + i, {
			label: { message: phrase("recentSnapshotFor", { path: uri }) },
		}, {
			path: uri, originalHash, currentHash, review, ...(status && localized("reviewStatus", status)), isDeleted,
			sourceType: "recentSnapshot", ...localized("displayName", "fileReviewSnapshot"),
			preview: [uri, isDeleted === true && translations.deleted.zh, status && translations[status].zh].filter(Boolean).join(" · "),
			...localized("explanation", "latestSavedBaselineAndReviewOutcome"),
		});
		localizePreview(entity, uri, isDeleted === true ? phrase("deleted") : undefined, status && phrase(status));
		const before = await content(ctx, path, originalHash, trace, entity);
		const after = isDeleted ? undefined : await content(ctx, path, currentHash, trace, entity);
		trace.revisions.push({ kind: "change", id: entity.id, entity: entity.id, artifact: artifact(uri),
			...(before !== undefined && { before }), ...(after !== undefined && { after }), evidence: entity.evidence });
	}

	// 必须先用原始字节和列号完成所有编辑，替换后的字符串长度不能影响后续位置
	for (const revision of trace.revisions) {
		if (revision.before !== undefined) revision.before = redactSecrets(revision.before);
		if (revision.after !== undefined) revision.after = redactSecrets(revision.after);
	}
}
