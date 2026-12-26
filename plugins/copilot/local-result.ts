import { list, record, type TRecordData } from "./replay.js";
import { visible } from "./sdk-display.js";

/**
 * 按原始顺序读取工作台文本树的叶子，忽略不参与排版的属性和引用
 * @param root 结构化工具结果的 value.node
 */
function treeText(root: TRecordData): string {
	const pending = [root];
	const chunks: string[] = [];
	while (pending.length) {
		const node = pending.pop()!;
		if (node.type === 2 && typeof node.text === "string") {
			if (node.lineBreakBefore === true && chunks.length) chunks.push("\n");
			chunks.push(node.text);
		} else if (node.type === 1 && Array.isArray(node.children)) {
			// 由显式栈保留深层和大型文本树，不按构造器名称或附加元数据丢弃可读正文
			for (let i = node.children.length - 1; i >= 0; i--) pending.push(record(node.children[i]));
		}
	}
	return chunks.join("");
}

/**
 * 提取工作台保存的普通文本及结构化工具结果，先拼接再替换跨节点的凭据
 * @param result 按完整调用标识找到的 toolCallResults 条目
 * @returns 仅含二进制或无法解释的结构时返回空值
 */
export function toolOutput(result: unknown): string | undefined {
	const entry = record(result);
	if (entry.$mid !== undefined && entry.$mid !== 20) return;
	const chunks: string[] = [];
	for (const item of list(entry.content)) {
		// 保留旧版字符串和带额外字段的文本节点，媒体及密文不得作为文本拼入
		if (typeof item === "string") {
			chunks.push(item);
			continue;
		}
		const part = record(item);
		if (part.$mid === 24 || typeof part.mimeType === "string" && /^(?:image|audio)\//i.test(part.mimeType) || [part.type, part.kind].some(tag =>
			["image", "input_image", "output_image", "audio", "base64", "redacted_thinking"].includes(tag))) continue;
		if (part.$mid === 23 || part.value?.node) {
			const text = treeText(record(part.value?.node));
			if (text) chunks.push(text);
		} else {
			const text = typeof part.value === "string" ? part.value : part.text;
			if (typeof text === "string") chunks.push(text);
		}
	}

	// 部分工具将同一键拆在相邻分片中，只有去掉分片分隔后才识别出凭据时使用连续原文
	const text = chunks.join("\n");
	const output = visible(text);
	if (output === text && chunks.length > 1) {
		const joined = chunks.join("");
		const cleaned = visible(joined);
		if (cleaned !== joined) return cleaned;
	}
	return output;
}
