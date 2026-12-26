import { evidenceAt } from "./evidence-pointer.js";
import type { IDecodedEntity, IDecodedEvidenceRef, IRelation } from "@agent-insights/sdk";
import type { IRowMatch } from "./protocol.js";

/** 活动筛选中的单个关键词、字段条件或证据定位表达式 */
export interface ISearchTerm {
	/** 去除外围引号并转换为小写的匹配值 */
	value: string;

	/** 字段名，普通关键词不指定 */
	field?: string;

	/** 证据的物理行号，从 1 开始 */
	line?: number;

	/** 证据在行内的块下标，从 0 开始 */
	block?: number;

	/** 是否匹配活动正文或输入输出，可提供命中片段 */
	content: boolean;
}

const contentFields = new Set(["input", "command", "output", "stdout", "stderr"]);

/**
 * 按相同规则区分正文关键词、字段筛选和证据位置，保留双引号包围的短语
 * @param query 活动筛选框中的文本
 */
export function searchTerms(query: string): ISearchTerm[] {
	const terms: ISearchTerm[] = [];
	for (const token of query.trim().toLowerCase().match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
		const term = token.replaceAll('"', "");
		if (!term) continue;
		const field = /^([a-z][a-z0-9_.-]*):(.+)$/.exec(term);
		const location = /^(?:(.*)[:：])?l?(\d+)(?:\[(\d+)\])?$/.exec(term);

		// 字段值可以恰好为数字，只有路径、行标记或块下标给出定位依据时才按证据查找
		if (location && (!field || location[3] || /[./\\]/.test(location[1] ?? "")) && (location[1] || location[3] || term.startsWith("l"))) {
			terms.push({ value: location[1] ?? "", line: Number(location[2]), block: location[3] ? Number(location[3]) : undefined, content: false });
		} else if (field) {
			terms.push({ value: field[2]!, field: field[1]!, content: contentFields.has(field[1]!) });
		} else {
			terms.push({ value: term, content: true });
		}
	}
	return terms;
}

/**
 * 判断筛选条件能否提供正文匹配位置，纯结构化条件沿用原有活动预览
 * @param query 活动筛选框中的文本
 */
export function hasSearchText(query: string): boolean {
	return searchTerms(query).some(term => term.content);
}

/**
 * 让全文索引和片段使用同一份证据，避免展示同一行其他块的内容
 * @param ref 已脱敏的单条证据
 */
export function searchable(ref: IDecodedEvidenceRef): string {
	// 已裁剪的片段直接使用插件交付的内容，块序号本身不能确定原生 JSON 结构
	if (!ref.raw || ref.projected) return ref.raw ?? "";
	if (!ref.pointer) return ref.block === undefined ? ref.raw : "";
	try {
		const value = evidenceAt(JSON.parse(ref.raw), ref.pointer);
		return value === undefined ? "" : JSON.stringify(value);
	} catch {
		// 无法定位块时只搜索活动自身已经确认的内容
	}
	return "";
}

/**
 * 定位可显示原始请求参数的直接响应，归属边与原始参数均不能证明响应
 * @param rows 快照中的活动，数组下标与索引主键一致
 * @param relations 插件核验后的显式关系
 * @returns 相互唯一的请求和回执下标，多次投递同一条边不产生新端点
 */
export function toolPeers(rows: IDecodedEntity[], relations: IRelation[]) {
	const positions = new Map<string, number>();
	for (const [n, row] of rows.entries()) {
		if (row.kind === "tool" || row.kind === "tool.result") positions.set(row.id, n);
	}

	// 一个请求有多份回执或一份回执指向多个请求时，单一端点导航无法完整表达
	const targets = new Map<number, number | undefined>();

	/**
	 * 记下单个端点的唯一目标，出现不同目标后保持歧义
	 * @param from 本端行号
	 * @param to 对端行号
	 */
	const register = (from: number, to: number) => {
		if (!targets.has(from)) targets.set(from, to);
		else if (targets.get(from) !== to) targets.set(from, undefined);
	};
	for (const edge of relations) {
		if (edge.kind !== "respondsTo" || edge.confidence !== "confirmed") continue;
		const request = positions.get(edge.to);
		const result = positions.get(edge.from);
		if (request === undefined || result === undefined) continue;
		const call = rows[request]!;
		const receipt = rows[result]!;
		if (call.kind !== "tool" || receipt.kind !== "tool.result" || call.actor !== receipt.actor) continue;
		register(request, result);
		register(result, request);
	}
	const peers = new Map<number, number>();
	for (const [from, to] of targets) {
		if (to !== undefined && targets.get(to) === from) peers.set(from, to);
	}
	return peers;
}

/** 用于关键词匹配的可见字段，值已经过宿主遮盖 */
type TSearchValue = [field: string, text: string];

/** 摘要和详情共用的命中来源，证据仅按需从完整活动读取 */
type TSearchRow = Pick<IDecodedEntity, "kind" | "title" | "text" | "attributes"> & Partial<Pick<IDecodedEntity, "evidence">>;

/**
 * 遍历已脱敏的实际值，保留路径分隔符和命令中的引号
 * @param field 详情中的顶层字段名
 * @param value 单个可见值或嵌套数据
 */
function* visibleValues(field: string, value: unknown): Generator<TSearchValue> {
	if (value == null) return;
	if (typeof value !== "object") {
		yield [field, String(value)];
		return;
	}
	for (const item of Object.values(value)) yield* visibleValues(field, item);
}

/**
 * 按内容归属生成配对两侧各自可搜索的正文，避免展示用的回填字段改变命中范围
 * @param row 单条已经遮盖的活动
 * @param toolName 结果引用的工具原名，调用本身使用标题
 */
export function* toolValues(row: TSearchRow, toolName?: string): Generator<TSearchValue> {
	const attrs = row.attributes ?? {};
	if (row.kind === "tool") {
		// 调用详情带有回执、实际读取范围和追加证据，输入只取请求自身保存的参数
		yield* visibleValues("command", attrs.command);
		yield* visibleValues("input", attrs.input);
	} else {
		// 摘要可能只有统计值，完整输出和行级回执独立检索
		yield* visibleValues("output", attrs.output);
		const receipt = attrs.receipt;
		if (receipt && typeof receipt === "object") {
			for (const [key, value] of Object.entries(receipt)) yield* visibleValues(key === "stdout" || key === "stderr" ? key : "receipt", value);
		}
		yield* visibleValues("toolName", toolName);
		yield* visibleValues("preview", attrs.preview);
	}
	yield* visibleValues("text", row.text);
	yield ["title", row.title];
	for (const key of ["displayName", "sourceType", "callId", "uuid", "assistant", "track", "explanation"]) yield* visibleValues(key, attrs[key]);
	yield ["kind", row.kind];
}

/**
 * 按正文、工具参数、普通属性、标题的顺序寻找其他活动可展示的命中内容
 * @param row 已经过宿主遮盖的完整活动
 */
function* activityValues(row: TSearchRow): Generator<TSearchValue> {
	yield* visibleValues("text", row.text);
	const attrs = row.attributes ?? {};
	const primary = ["command", "input", "output", "stdout", "stderr"];
	for (const key of primary) yield* visibleValues(key, attrs[key]);
	for (const [key, value] of Object.entries(attrs)) {
		if (!primary.includes(key)) yield* visibleValues(key, value);
	}
	yield ["title", row.title];
	yield ["kind", row.kind];
	for (const ref of row.evidence ?? []) yield ["evidence", searchable(ref)];
}

/**
 * 截取包含关键词的单行片段，避免在代理对中间截断
 * @param source 已脱敏的完整字段
 * @param words 本字段参与匹配的关键词
 */
function excerpt(source: string, words: string[]) {
	const lower = source.toLowerCase();
	const word = words.find(value => lower.includes(value));
	if (!word) return;

	// 先定位再清理窗口中的空白，长输出无需整体复制为多份单行文本
	const at = lower.indexOf(word);
	const width = Math.max(160, word.length);
	let start = Math.max(0, Math.min(at - Math.min(52, width - word.length), source.length - width));
	let end = Math.min(source.length, start + width);
	if (start && /[\udc00-\udfff]/.test(source[start]!)) start--;
	if (end < source.length && /[\ud800-\udbff]/.test(source[end - 1]!)) end++;
	const value = source.slice(start, end).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
	if (!value) return;
	const text = (start ? "…" : "") + value + (end < source.length ? "…" : "");
	const normalized = value.toLowerCase();
	const terms = [...new Set(words.map(term => term.replace(/\s+/g, " ")).filter(term => normalized.includes(term)))];
	return { text, terms };
}

/**
 * 选择当前行独立命中的一段可见内容，跨端查询不得把对方的正文带入摘要
 * @param row 当前页的脱敏摘要或完整活动
 * @param terms 本次查询的内容条件
 * @param paired 是否属于已确认的工具配对
 * @param toolName 结果对应的原始工具名
 */
export function searchMatch(row: TSearchRow, terms: ISearchTerm[], paired: boolean, toolName?: string): IRowMatch | undefined {
	const values = paired ? toolValues(row, toolName) : activityValues(row);
	for (const [field, value] of values) {
		// 仅在摘要中生成的预览没有原字段身份，回到完整记录后再标注输入或输出
		if (field === "preview" && !row.evidence) continue;
		const words = terms.filter(term => !term.field || term.field === field).map(term => term.value);
		if (!words.length) continue;
		const match = excerpt(value, words);
		if (match) return { field, ...match };
	}
}
