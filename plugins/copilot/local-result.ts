import { list, record, type TRecordData } from "./replay.js";
import { visible } from "./sdk-display.js";

/** 工作台工具返回值中已核实的纯文本容器，生产构建还会写入压缩后的短类名 */
const containers = new Set(["TextChunk", "Fragment", "CodeBlock", "ToolResult", "List"]);

/** 仅接受文本叶子和排版容器的已知字段，references 只允许存在，不读取其内容 */
const leafKeys = new Set(["type", "text", "lineBreakBefore", "priority", "references"]);
const containerKeys = new Set(["type", "ctor", "ctorName", "props", "children", "references", "keepWithId"]);
const contentKeys = new Set(["$mid", "kind", "type", "value", "text"]);

/**
 * 只接受工具结果中已知的文本树节点，不展开元数据、引用或其他角色的消息
 * @param node 工作台保存的文本容器或叶子
 */
function textNode(node: TRecordData): boolean {
	if (node.type === 2) return typeof node.text === "string" && Object.keys(node).every(key => leafKeys.has(key));
	if (node.type !== 1 || node.ctor !== 2 || !Array.isArray(node.children)) return false;
	if (!Object.keys(node).every(key => containerKeys.has(key)) || node.props != null && node.props !== record(node.props)) return false;

	// 只允许排版属性和已知构造器，隐藏思考、环境、图片等节点不能把内部文字带到结果中
	const name = node.ctorName;
	if (typeof name !== "string" || /^(?:env|sys)$/i.test(name)
		|| !containers.has(name) && !/^[a-zA-Z0-9_$]{0,3}$/.test(name)) return false;
	return Object.entries(record(node.props)).every(([key, value]) => (key === "priority" || key === "flexGrow") && typeof value === "number");
}

/**
 * 仅沿工作台文本树的 children 读取叶子，保留换行和空白片段
 * @param root 结构化工具结果的 value.node
 * @returns 拼接后的文本，结构超出限额时整段遮盖，未知根节点不产生输出
 */
function treeText(root: TRecordData): string | undefined {
	if (!textNode(root)) return;
	const chunks: string[] = [];
	let remaining = 50_000;

	/**
	 * 按子节点顺序读取，不访问 props、references 或其他字段的载荷
	 * @param node 当前节点
	 * @param depth 从 0 开始的嵌套深度
	 * @returns 是否在节点总数和深度限额内完成遍历
	 */
	function visit(node: TRecordData, depth: number): boolean {
		if (--remaining < 0 || depth > 32) return false;
		if (!textNode(node)) return true;
		if (node.type === 2) {
			if (node.lineBreakBefore === true && chunks.length) chunks.push("\n");
			chunks.push(node.text);
		} else {
			for (const child of node.children) {
				if (!visit(record(child), depth + 1)) return false;
			}
		}
		return true;
	}

	return visit(root, 0) ? chunks.join("") : "〔内容已遮盖〕";
}

/**
 * 提取工作台保存的普通文本及结构化工具结果，整段拼接后再检查跨节点的受保护内容
 * @param result 按完整调用标识找到的 toolCallResults 条目
 * @returns 受保护的可见正文，图片、附件和无法解释的结构不产生正文
 */
export function toolOutput(result: unknown): string | undefined {
	const entry = record(result);
	if (entry.$mid !== undefined && entry.$mid !== 20 || entry.role != null || entry.kind != null || entry.type != null
		|| entry.hidden || entry.isHidden || entry.isPrivate || entry.isThinking) return;
	const chunks: string[] = [];
	for (const item of list(entry.content)) {
		// 旧版文本可以直接是字符串，带类型标记的工作台数据只接受文本和文本树
		if (typeof item === "string") {
			chunks.push(item);
			continue;
		}
		const part = record(item);
		if (!Object.keys(part).every(key => contentKeys.has(key))
			|| part.kind != null && part.kind !== "text" || part.type != null && part.type !== "text") continue;
		if (part.$mid === 23 || part.$mid === undefined && part.value?.node) {
			const value = record(part.value);
			if (Object.keys(value).length !== 1) continue;
			const text = treeText(record(value.node));
			if (text) chunks.push(text);
		} else if (part.$mid === 21 || part.$mid === undefined) {
			const text = typeof part.value === "string" ? part.value : part.text;
			if (typeof text === "string") chunks.push(text);
		}
	}

	// 结果可能把同一个凭据拆在多个叶子间，不能逐片遮盖或从原始树截取预览
	const text = chunks.join("\n");
	if (/<(?:env(?:ironment)?|system|developer|thinking|reasoning|attachment|input_image)\b/i.test(text)) return "〔内容已遮盖〕";
	const output = visible(text);

	// 工具分片和 lineBreakBefore 都会引入换行，合并后才识别出的凭据无法安全映射回单独一行
	if (output === text && /[\r\n]/.test(text)) {
		const joined = text.replace(/[\r\n]+/g, "");
		if (visible(joined) !== joined) return "〔内容已遮盖〕";
	}
	return output;
}
