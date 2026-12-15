import assert from "node:assert/strict";
import { test } from "node:test";
import type { TNativeEntry } from "../shared/replay.js";
import { coverage } from "./coverage.js";

/** 原生变更事件中的文件路径 */
const path = "C:/sample/file.ts";

/** 仅大小写和路径分隔符不同的宿主文件路径 */
const alias = "c:\\SAMPLE\\file.ts";

/** 原生记录中的单段文本更新 */
const diff = "@@ -10 +10 @@\n-old\n+new\n";

/** 宿主按完整文本生成的对应补丁，包含末尾空行 */
const patch = { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ["-old", "-", "+new", "+"] };

/**
 * 构造一条包含指定补丁的原生文件变更完成事件
 * @param text 原生事件中的统一差异文本
 * @param extra 同一事件中其他路径下的变更
 */
function entry(text: string, extra: Record<string, unknown> = {}): TNativeEntry {
	const changes = { [path]: { type: "update", move_path: null, unified_diff: text }, ...extra };
	const item = { type: "FileChange", id: "example", status: "completed", changes };
	const raw = JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item } });
	return { origin: "native", key: "event", title: "文件变更", kind: "FileChange", text: "", lines: [
		{ sourceKind: "codex", label: "事件", line: 1, offset: 0, masked: false, raw },
	] };
}

/** 验证多文件事件中的单段补丁按规范化路径和原始文本匹配 */
function single(): void {
	// 混用两种换行符，确保正文中的回车和末尾空行都参与比较
	const text = "@@ -9,3 +10,3 @@ section\n keep\r\n-old\n+new\n end\r\n";
	const block = { ...patch, oldLines: 4, newLines: 4,
		lines: ["-keep\r", "-old", "-end\r", "-", "+keep\r", "+new", "+end\r", "+"] };
	const item = entry(text, { "C:/other.ts": { type: "update", unified_diff: diff } });

	// 附加的宿主记录即使被遮盖，也不应影响原生行的比对
	item.lines.push({ sourceKind: "window", projected: true, masked: true, label: "窗口", line: 1, offset: 0, raw: item.lines[0]!.raw });
	assert.equal(coverage(item, alias, [block]), "批次匹配原生第 1/1 段，不能据此还原整份文件。");

	// 路径一致时仍须核对内容、起始行和换行形式
	assert.equal(coverage(item, alias, [patch]), "");
	assert.equal(coverage(item, path, [{ ...block, oldStart: 9 }]), "");
	assert.equal(coverage(entry(text.replaceAll("\r", "")), path, [block]), "");
}

/** 验证多段补丁只报告唯一匹配的位置 */
function several(): void {
	const head = "@@ -1 +1 @@\n-a\n+b\n";
	const tail = "@@ -20 +20 @@\n-x\n+y\n";

	// 同一补丁出现在末段或中段时都应报告准确段号
	assert.match(coverage(entry(head + diff), path, [patch]), /仅匹配原生第 2\/2 段/);
	assert.match(coverage(entry(head + diff + tail), path, [patch]), /仅匹配原生第 2\/3 段/);

	// 重复命中或其他段缺行时无法确认唯一覆盖范围
	assert.equal(coverage(entry(diff + tail.replace("-x\n+y", "-old\n+new")), path, [patch]), "");
	assert.equal(coverage(entry(diff + tail.replace("-20", "-20,3")), path, [patch]), "");
}

/** 验证缺少末尾换行时新旧两侧的文本还原结果 */
function endings(): void {
	const marker = "\\ No newline at end of file\n";

	// 删除行和新增行的无换行标记分别只影响对应的一侧
	const before = diff.replace("+new", marker + "+new");
	assert.match(coverage(entry(before), path, [{ ...patch, oldLines: 1, lines: ["-old", "+new", "+"] }]), /1\/1/);
	assert.match(coverage(entry(diff + marker), path, [{ ...patch, newLines: 1, lines: ["-old", "-", "+new"] }]), /1\/1/);

	// 上下文行由两侧共享，无换行标记同时作用于两侧
	const both = "@@ -7,2 +7,2 @@\n-old\n+new\n end\n" + marker;
	assert.match(coverage(entry(both), path, [{ ...patch, lines: ["-old", "-end", "+new", "+end"] }]), /1\/1/);
	assert.equal(coverage(entry(before), path, [patch]), "");

	// 纯新增操作仍需把空的旧文本表示为一行空字符串
	const added = "@@ -0,0 +1 @@\n+new\n";
	assert.match(coverage(entry(added), path, [{ ...patch, oldLines: 1, lines: ["-", "+new", "+"] }]), /1\/1/);
}

/** 验证输入有歧义、损坏或被遮盖时不报告覆盖范围 */
function uncertain(): void {
	// 同一规范化路径对应多个原生键时不能反推文件身份
	const duplicate = entry(diff, { [alias]: { type: "update", unified_diff: diff } });
	assert.equal(coverage(duplicate, path, [patch]), "");
	assert.equal(coverage(entry(diff), "C:/other.ts", [patch]), "");

	// 宿主批次必须只有一个有效补丁段，原生文本也不能超限
	assert.equal(coverage(entry(diff), path, [patch, patch]), "");
	assert.equal(coverage(entry(diff), path, [null]), "");
	assert.equal(coverage(entry("x".repeat(2 * 1024 * 1024) + diff), path, [patch]), "");
	const item = entry(diff);
	const line = item.lines[0]!;

	// 损坏的 JSON、执行失败、创建和移动都不能按普通更新比对
	for (const raw of ["{", line.raw.replace('"completed"', '"failed"'), line.raw.replace("update", "add"),
		line.raw.replace("null", "\"C:/other.ts\"")]) {
		assert.equal(coverage({ ...item, lines: [{ ...line, raw }] }, path, [patch]), "");
	}

	// 原生行一旦被遮盖，即使文本相同也无法确认覆盖范围
	line.masked = true;
	assert.equal(coverage(item, path, [patch]), "");
}

void test("FileChange 按路径比对单段文本，保留 CR 与末尾空行", single);
void test("coverage 逐段验证 unified_diff，重复命中或缺行时返回空串", several);
void test("coverage 按 No newline 标记所在侧处理末行和空文本", endings);
void test("coverage 遇到路径冲突、遮盖或损坏的 JSON 时不给出覆盖结论", uncertain);
