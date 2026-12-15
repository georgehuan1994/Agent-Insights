import assert from "node:assert/strict";
import { test } from "node:test";
import type { IEntry } from "../replay/model.js";
import { coverage } from "./coverage.js";

const path = "C:/sample/file.ts";
const alias = "c:\\SAMPLE\\file.ts";
const diff = "@@ -10 +10 @@\n-old\n+new\n";
const patch = { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ["-old", "-", "+new", "+"] };

/**
 * 只模拟原生完成事件，不创建工作区文件
 * @param text 原生 unified_diff
 * @param extra 同一事件中其他路径下的变更
 */
function entry(text: string, extra: Record<string, unknown> = {}): IEntry {
	const changes = { [path]: { type: "update", move_path: null, unified_diff: text }, ...extra };
	const item = { type: "FileChange", id: "example", status: "completed", changes };
	const raw = JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item } });
	return { key: "event", title: "文件变更", kind: "FileChange", text: "", lines: [
		{ label: "事件", line: 1, offset: 0, masked: false, raw },
	] };
}

/** 多文件事件按规范化路径选择，忽略已经附加的宿主投影 */
function single(): void {
	const text = "@@ -9,3 +10,3 @@ section\n keep\r\n-old\n+new\n end\r\n";
	const block = { ...patch, oldLines: 4, newLines: 4,
		lines: ["-keep\r", "-old", "-end\r", "-", "+keep\r", "+new", "+end\r", "+"] };
	const item = entry(text, { "C:/other.ts": { type: "update", unified_diff: diff } });
	item.lines.push({ ...item.lines[0]!, projected: true, masked: true });
	assert.equal(coverage(item, alias, [block]), "批次匹配原生第 1/1 段，不能据此还原整份文件。");
	assert.equal(coverage(item, alias, [patch]), "");
	assert.equal(coverage(item, path, [{ ...block, oldStart: 9 }]), "");
	assert.equal(coverage(entry(text.replaceAll("\r", "")), path, [block]), "");
}

/** 不预先挑选首段或末段，相同内容多次出现时拒绝猜测 */
function several(): void {
	const head = "@@ -1 +1 @@\n-a\n+b\n";
	const tail = "@@ -20 +20 @@\n-x\n+y\n";
	assert.match(coverage(entry(head + diff), path, [patch]), /仅匹配原生第 2\/2 段/);
	assert.match(coverage(entry(head + diff + tail), path, [patch]), /仅匹配原生第 2\/3 段/);
	assert.equal(coverage(entry(diff + tail.replace("-x\n+y", "-old\n+new")), path, [patch]), "");
	assert.equal(coverage(entry(diff + tail.replace("-20", "-20,3")), path, [patch]), "");
}

/** 无换行标记指向前一行所在侧，上下文行同时作用于两侧 */
function endings(): void {
	const marker = "\\ No newline at end of file\n";
	const before = diff.replace("+new", marker + "+new");
	assert.match(coverage(entry(before), path, [{ ...patch, oldLines: 1, lines: ["-old", "+new", "+"] }]), /1\/1/);
	assert.match(coverage(entry(diff + marker), path, [{ ...patch, newLines: 1, lines: ["-old", "-", "+new"] }]), /1\/1/);
	const both = "@@ -7,2 +7,2 @@\n-old\n+new\n end\n" + marker;
	assert.match(coverage(entry(both), path, [{ ...patch, lines: ["-old", "-end", "+new", "+end"] }]), /1\/1/);
	assert.equal(coverage(entry(before), path, [patch]), "");
	const added = "@@ -0,0 +1 @@\n+new\n";
	assert.match(coverage(entry(added), path, [{ ...patch, oldLines: 1, lines: ["-", "+new", "+"] }]), /1\/1/);
}

/** 遮盖、非法输入、歧义路径和超大记录都不产生肯定结论 */
function uncertain(): void {
	const duplicate = entry(diff, { [alias]: { type: "update", unified_diff: diff } });
	assert.equal(coverage(duplicate, path, [patch]), "");
	assert.equal(coverage(entry(diff), "C:/other.ts", [patch]), "");
	assert.equal(coverage(entry(diff), path, [patch, patch]), "");
	assert.equal(coverage(entry(diff), path, [null]), "");
	assert.equal(coverage(entry("x".repeat(2 * 1024 * 1024) + diff), path, [patch]), "");
	const item = entry(diff);
	const line = item.lines[0]!;
	for (const raw of ["{", line.raw.replace('"completed"', '"failed"'), line.raw.replace("update", "add"),
		line.raw.replace("null", "\"C:/other.ts\"")]) {
		assert.equal(coverage({ ...item, lines: [{ ...line, raw }] }, path, [patch]), "");
	}
	line.masked = true;
	assert.equal(coverage(item, path, [patch]), "");
}

void test("FileChange 按路径比对单段文本，保留 CR 与末尾空行", single);
void test("coverage 逐段验证 unified_diff，重复命中或缺行时返回空串", several);
void test("coverage 按 No newline 标记所在侧处理末行和空文本", endings);
void test("coverage 遇到路径冲突、遮盖或损坏的 JSON 时不给出覆盖结论", uncertain);
