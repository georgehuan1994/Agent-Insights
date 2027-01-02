import { createHash } from "node:crypto";
import { redactSecrets, type IEntity, type ITraceBatch } from "@agent-insights/sdk";
import { string } from "./catalog.js";
import { messageParts } from "./context.js";
import { visibleSource } from "./images.js";
import { localized } from "./translations.js";

const redactionMarker = "〔内容已遮盖〕";

/** 当前物理历史内的一组压缩记录，通知按原生条目标识归组 */
interface IGroup {
	/** 当前执行流内的检查点、开始和完成记录 */
	rows: IEntity[];

	/** 能核实的轮次标识，缺少时仅使用明确的原生键关联 */
	turn?: string;

	/** 是否存在同键但时刻冲突的重复通知 */
	conflict?: boolean;
}

/** 明确来自旧消息的可展示片段，未匹配原活动时仅保留直接可见的文字 */
export interface IRetained {
	/** 原消息角色 */
	role: "user" | "assistant";

	/** 原消息标识，仅在本线程内用于比对 */
	key?: string;

	/** 保留消息上的可读文字，已经整体遮盖 */
	text: string;

	/** 是否只保留部分正文 */
	partial?: boolean;

	/** 是否已遮盖部分字段 */
	masked?: boolean;

	/** 仅供核对同键脱敏原文的临时指纹，不写入活动 */
	fingerprint?: string;

	/** 是否有明确的用户输入来源，允许缺失原活动时展示 */
	human: boolean;
}

/**
 * 仅保留替代历史中的可回放发言，不转交密文、内部指令、媒体或整份历史
 * @param entity 压缩检查点，正文与可用性由本次替换的直接证据决定
 * @param payload 原生 compacted 载荷
 * @returns 需要进一步核对原活动的候选，缺省表示没有保留清单
 */
export function checkpoint(entity: IEntity, payload: any): IRetained[] | undefined {
	const attrs = entity.attributes!;
	const history = payload.replacement_history;
	const raw = string(payload.message);
	const hidden = !visibleSource(payload) || !!payload.isMeta;
	const encrypted = Array.isArray(history) && history.some(item =>
		["compaction", "compaction_summary", "context_compaction"].includes(item?.type) && string(item.encrypted_content)?.trim());

	// 只将明确写入检查点的摘要作为原文，留空和明确加密需要区分
	if (!hidden && raw?.trim() && raw.trim() !== "(no summary available)") entity.text = redactSecrets(raw);
	attrs.summaryState = hidden || entity.text?.includes(redactionMarker) ? "masked" :
		entity.text ? payload.truncated ? "partial" : "available" : encrypted ? "encrypted" : "missing";
	if (hidden || !Array.isArray(history)) return;

	// 附加元数据与条目按原下标对齐，损坏的平行数组不能重新配对
	const metadata = payload.replacement_history_metadata;
	if (metadata != null && (!Array.isArray(metadata) || metadata.length !== history.length)) return;
	const candidates: IRetained[] = [];
	for (const [i, item] of history.entries()) {
		const meta = metadata?.[i];
		if (item?.type !== "message" || !["user", "assistant"].includes(item.role)
			|| !visibleSource(item) || !visibleSource(meta) || item.encrypted_content || item.isMeta || meta?.isMeta) continue;
		const blocks = item.content;
		if (!Array.isArray(blocks) || blocks.some(block => !visibleSource(block) || block?.isMeta || block?.encrypted_content)) continue;
		const passthrough = item.internal_chat_message_metadata_passthrough ?? meta?.internal_chat_message_metadata_passthrough;
		const kinds = passthrough?.content_item_kinds;
		if (!visibleSource(passthrough) || kinds && (!Array.isArray(kinds) || kinds.length !== blocks.length ||
			item.role === "assistant" && kinds.some(kind => kind !== "assistant.text" && kind !== "assistant.image"))) continue;
		const { body, human } = messageParts({ ...item, internal_chat_message_metadata_passthrough: passthrough }, item.role);
		if (!body.trim() || body.trim() === raw?.trim()) continue;
		const text = redactSecrets(body);
		const key = string(item.id);
		const partial = !!item.truncated || blocks.some(block => block?.truncated) || /…\d+ tokens truncated…/.test(text);
		candidates.push({ role: item.role, ...(key && { key }), text, human, ...(text.includes(redactionMarker) && { masked: true }),
			...(body !== text && { fingerprint: createHash("sha256").update(body).digest("hex") }),
			...(partial && { partial }) });
	}
	return candidates.length || !history.length ? candidates : undefined;
}

/**
 * 按同流的唯一原生消息键建立引用，保留片段不能借原活动补齐
 * @param trace 当前历史全部活动和关系
 * @param retained 检查点对应的保留项，按替代历史原序排列
 * @param originals 原活动遮盖前的临时指纹
 */
function linkMessages(trace: Required<ITraceBatch>, retained: Map<IEntity, IRetained[]>, originals: WeakMap<IEntity, string>) {
	if (!retained.size) return;
	const messages = new Map<string, IEntity | null>();
	for (const row of trace.entities) {
		const items = retained.get(row);
		if (!items) {
			if (row.kind !== "message.user" && row.kind !== "message.assistant") continue;
			for (const key of row.keys ?? []) {
				if (key.namespace !== "codex.message") continue;
				const id = JSON.stringify([row.actor, row.kind, key.value]);
				messages.set(id, messages.has(id) ? null : row);
			}
			continue;
		}

		// 消息标识缺失时不按文本、相邻位置或截短前缀猜测原活动
		const confirmed = [];
		const linked = new Set<string>();
		for (const item of items) {
			const target = item.key ? messages.get(JSON.stringify([row.actor, "message." + item.role, item.key])) : undefined;
			if (target === null || !target && !item.human) continue;
			if (target) {
				if (linked.has(target.id) || originals.get(target) !== item.fingerprint) continue;
				if (target.text !== item.text && !(item.partial && !item.masked && target.text?.includes(item.text))) continue;
				linked.add(target.id);
				trace.relations.push({ from: { type: "entity", id: row.id }, to: { type: "entity", id: target.id },
					kind: "plugin.codex.record.retains", confidence: "confirmed", basis: "source.record", evidence: [] });
			}
			confirmed.push({ role: item.role, ...(target && { entity: target.id }), ...(item.partial && { partial: true }),
				...(item.masked && { masked: true }), ...((!target || item.partial || item.masked) && { text: item.text }) });
		}
		row.attributes!.retainedUnresolved = items.length - confirmed.length;
		if (confirmed.length || !items.length) Object.assign(row.attributes!, { retainedMessages: confirmed, retainedCount: confirmed.length });
	}
}

/**
 * 只使用两侧唯一且有序的明示时刻建立区间，其余情况保留真实的单点或顺序
 * @param trace 当前执行流的完整活动及关系
 * @param group 已通过原生键或明确检查点序列核实的同一次压缩
 */
function merge(trace: Required<ITraceBatch>, group: IGroup) {
	const rows = group.rows;
	const checkpoint = rows.find(row => row.attributes?.compactionStage === "checkpoint");
	const begun = rows.find(row => row.attributes?.compactionStage === "started");
	const done = rows.find(row => row.attributes?.compactionStage === "completed");
	const owner = (checkpoint ?? begun ?? done)!;
	const fields = owner.attributes!;
	const explicit = done?.attributes?.startedAt;
	const start = typeof explicit === "number" ? explicit : begun?.start;
	const end = done?.start;
	const sameItem = begun?.attributes?.itemId && begun.attributes.itemId === done?.attributes?.itemId;
	const paired = explicit !== undefined || sameItem && begun!.sequence < done!.sequence;
	if (!group.conflict && paired && start !== undefined && end !== undefined && start <= end) {
		fields.compactionStage = "interval";
		Object.assign(owner, { type: "span", start, end, duration: done?.duration ?? end - start });
	} else if (end !== undefined) {
		fields.compactionStage = "completed";
		owner.start = end;
	} else if (start !== undefined) {
		fields.compactionStage = "started";
		owner.start = start;
	} else if (done && !checkpoint) {
		fields.compactionStage = "completed";
	}
	if (done?.duration !== undefined) owner.duration ??= done.duration;
	if (owner.start === undefined && owner.duration !== undefined && checkpoint) fields.compactionStage = "duration";
	if (done?.status) owner.status = done.status;
	for (const key of ["trigger", "itemId"]) {
		const value = begun?.attributes?.[key] ?? done?.attributes?.[key];
		if (value !== undefined) fields[key] ??= value;
	}
	if (rows.length > 1) Object.assign(owner, localized("title", "contextCompaction"));

	// 原始记录仍可按原 ID 和证据打开，只有主活动进入压缩轨道
	for (const row of rows) {
		if (row === owner) continue;
		row.kind = "codex.compactionNotice";
		delete row.status;
		row.attributes!.compactionEntity = owner.id;
		owner.evidence.push(...row.evidence);
		trace.relations.push({ from: { type: "entity", id: owner.id }, to: { type: "entity", id: row.id },
			kind: "plugin.codex.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
	}
}

/**
 * 排除条目、响应或窗口不符的通知，已存在的独立检查点不能被下一次压缩覆盖
 * @param group 按原生标识找到的候选组
 * @param row 当前通知或检查点
 */
function compatible(group: IGroup, row: IEntity) {
	const attrs = row.attributes!;
	return group.rows.every(entry => {
		const prior = entry.attributes!;
		if (prior.compactionStage === "checkpoint" && attrs.compactionStage === "checkpoint") return false;
		return ["itemId", "responseId", "window"].every(key => !attrs[key] || !prior[key] || attrs[key] === prior[key]);
	});
}

/**
 * 在同一执行流和轮次中区分压缩通知、替代历史、最近响应和压缩后的窗口估值
 * @param trace 当前物理历史的有序事件
 * @param retained 可核实保留消息的检查点与其候选
 * @param originals 原活动遮盖前的临时指纹，核实后随本次解析释放
 * @param excludedEstimates 已确认或无法排除是压缩调用的模型活动
 */
export function resolveCompactions(trace: Required<ITraceBatch>, retained: Map<IEntity, IRetained[]>, originals: WeakMap<IEntity, string>,
	excludedEstimates: Set<IEntity>) {
	linkMessages(trace, retained, originals);
	const groups = new Set<IGroup>();
	const byItem = new Map<string, IGroup>();
	const byResponse = new Map<string, IGroup>();
	const latest = new Map<string, IEntity>();
	const pending = new Map<string, IGroup>();
	const open = new Map<string, Set<IGroup>>();
	for (const row of trace.entities) {
		const stream = row.actor!;
		const attrs = row.attributes ?? {};
		const previous = pending.get(stream);
		if (row.kind === "context" && attrs.sourceType === "token_count") {
			const last = attrs.last as Record<string, unknown> | undefined;
			if (typeof last?.total_tokens !== "number" || !attrs.contextQuality) {
				latest.delete(stream);
				pending.delete(stream);
				continue;
			}
			latest.set(stream, row);
			const boundary = previous?.rows.find(entry => entry.attributes?.compactionStage === "checkpoint");
			if (boundary && previous?.turn === attrs.turnId && attrs.contextQuality === "estimated" && boundary.attributes!.contextAfter === undefined) {
				Object.assign(boundary.attributes!, { contextAfter: last.total_tokens, contextAfterQuality: attrs.contextQuality });
				if (attrs.contextLimit !== undefined) boundary.attributes!.contextLimit = attrs.contextLimit;
				boundary.evidence.push(...row.evidence);
			} else pending.delete(stream);
			continue;
		}
		if (row.kind !== "compaction") {
			// 检查点连续写入环境、轮次设置和用量快照，遇到真实交互后不再借用后续完成通知
			if (row.kind !== "context" || !["world_state", "turn_context", "thread_settings_applied"].includes(String(attrs.sourceType))) {
				pending.delete(stream);
			}
			if (row.kind === "turn" || row.kind === "message.user" || row.kind === "model" && !excludedEstimates.has(row)) latest.delete(stream);
			continue;
		}

		// 原生条目键和响应键都限定在同一执行流，不能只按时间接近归并
		const turn = string(attrs.compactionTurn);
		const key = attrs.itemId && JSON.stringify([stream, turn, attrs.itemId]);
		const response = attrs.responseId && JSON.stringify([stream, turn, attrs.responseId]);
		const itemGroup = typeof key === "string" ? byItem.get(key) : undefined;
		const responseGroup = typeof response === "string" ? byResponse.get(response) : undefined;
		const phase = attrs.compactionStage;
		let group = itemGroup && compatible(itemGroup, row) ? itemGroup :
			responseGroup && compatible(responseGroup, row) ? responseGroup : undefined;
		const duplicate = group?.rows.find(entry => entry.attributes?.compactionStage === phase);
		if (duplicate && group && (duplicate.start !== row.start || duplicate.status !== row.status)) {
			// 相同条目标识却给出多个时刻时保留独立记录，之后不能任取一条组成区间
			group.conflict = true;
			group = { rows: [], ...(turn !== undefined && { turn }), conflict: true };
		}

		// 无共同原生键的旧格式只接受完整写入序列，已打开的开始通知必须唯一且与完成属于同一条目
		const flow = JSON.stringify([stream, turn]);
		const active = open.get(flow) ?? new Set<IGroup>();
		if (phase === "completed" && key && previous && previous !== group && previous.turn === turn && turn && compatible(previous, row)
			&& previous.rows.length === 1 && previous.rows[0]!.attributes?.compactionStage === "checkpoint") {
			const boundary = previous.rows[0]!;
			if (group && active.size === 1 && active.has(group) && group === itemGroup && !group.conflict
				&& group.rows.every(entry => entry.attributes?.compactionStage === "started") && compatible(group, boundary)) {
				group.rows.push(...previous.rows);
				groups.delete(previous);
				if (boundary.attributes?.responseId) byResponse.set(JSON.stringify([stream, turn, boundary.attributes.responseId]), group);
			} else if (!group && !active.size && boundary.attributes?.contextAfterQuality === "estimated") group = previous;
		}
		group ??= { rows: [], ...(turn !== undefined && { turn }) };
		group.rows.push(row);
		groups.add(group);
		if (phase === "started") {
			active.add(group);
			open.set(flow, active);
		} else if (phase === "completed") active.delete(group);
		if (typeof key === "string") byItem.set(key, group);
		if (typeof response === "string") byResponse.set(response, group);
		if (phase !== "checkpoint") {
			pending.delete(stream);
			continue;
		}
		const prior = latest.get(stream);
		if (prior && prior.attributes?.turnId === turn) {
			const last = prior.attributes?.last as Record<string, unknown>;
			Object.assign(attrs, { contextBefore: last.total_tokens, contextBeforeQuality: prior.attributes?.contextQuality });
			if (prior.attributes?.contextLimit !== undefined) attrs.contextLimit = prior.attributes.contextLimit;
			row.evidence.push(...prior.evidence);
			latest.delete(stream);
		}
		pending.set(stream, group);
	}
	for (const group of groups) merge(trace, group);
}
