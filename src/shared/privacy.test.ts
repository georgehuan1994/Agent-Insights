import assert from "node:assert/strict";
import { test } from "node:test";
import { protectLine } from "./privacy.js";

/** 验证无须遮盖的记录保留原始 UTF-8 字节 */
function unchanged(): void {
	// 重新序列化会改变空白和转义写法，还会舍入超出安全整数范围的数字
	const raw = ' { "text": "中文\\u0021", "id": 9007199254740993 } ';
	const line = protectLine(raw);
	assert.equal(line.masked, false);
	assert.deepEqual(Buffer.from(line.raw), Buffer.from(raw));
}

/**
 * 确认合成记录触发了遮盖并解析展示内容
 * @param record 含受限内容的单行记录
 */
function masked(record: unknown): unknown {
	const line = protectLine(JSON.stringify(record));
	assert.equal(line.masked, true);
	return JSON.parse(line.raw);
}

/** 验证整块遮盖后仍能按原下标定位公开内容 */
function blocks(): void {
	// 在公开文本两侧各放一个受限块，核对块类型、位置以及额外字段的移除
	const visible = { type: "text", text: "公开内容" };
	const content = [{ type: "thinking", thinking: "内部过程", signature: "签名" }, visible,
		{ type: "image", source: { data: "图片原文" } }];
	assert.deepEqual(masked({ content }), { content: [
		{ type: "thinking", masked: true }, visible, { type: "image", masked: true },
	] });
}

/** 验证两种原生压缩格式遮盖正文后仍保留关联依据 */
function compaction(): void {
	// Codex 只保留窗口编号和响应标识，额外的载荷字段也不能带出上下文
	const hidden = "〔内容已遮盖〕";
	const ids = { window_number: 3, compaction_response_id: "resp_demo01" };
	const payload = { ...ids, replacement_history: ["历史"], extra: "上下文" };
	assert.deepEqual(masked({ type: "compacted", payload }), {
		type: "compacted", payload: { ...ids, replacement_history: hidden },
	});

	// Claude Code 的压缩边界和摘要分别保存正文，遮盖后仍能用锚点 UUID 配对
	const uuid = "123e4567-e89b-12d3-a456-426614174000";
	const boundary = { type: "system", subtype: "compact_boundary", compactMetadata: { preservedSegment: { anchorUuid: uuid } } };
	const summary = { type: "user", isCompactSummary: true, uuid };
	assert.deepEqual(masked({ ...boundary, content: "上下文" }), { ...boundary, content: hidden });
	assert.deepEqual(masked({ ...summary, message: { content: "摘要" } }), { ...summary, message: { content: hidden } });
}

test("protectLine 逐字节保留未遮盖的 JSON", unchanged);
test("protectLine 保留受限块的类型和数组位置", blocks);
test("protectLine 遮盖 Codex 和 Claude Code 压缩正文并保留关联标识", compaction);
