import { win32 } from "node:path";
import type { IEntry } from "../replay/model.js";

const maxText = 2 * 1024 * 1024;
const maxLines = 50000;
const header = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+\d{1,9}(?:,(\d{1,9}))? @@(?: .*)?\r?$/;

/**
 * 仅解析已通过会话和 FileChange 身份校验的原生行，不解析后来附加的宿主页签
 * @param item 原生回放条目
 * @param path 宿主批次的文件名，仅供字符串比较
 */
function nativeDiff(item: IEntry, path: string): string | undefined {
	if (item.kind !== "FileChange" || !path || path.includes("\0") || path.length > 8192 || item.lines.length > 1024) return;
	const target = win32.normalize(path).toLowerCase();
	let diff: string | undefined;
	let budget = 2 * maxText;
	for (const line of item.lines) {
		if (line.projected) continue;
		budget -= line.raw.length;
		if (line.masked || budget < 0) return;
		let record;
		try {
			record = JSON.parse(line.raw);
		} catch {
			return;
		}
		const event = record?.payload?.item;
		if (record?.type !== "event_msg" || record.payload?.type !== "item_completed" || event?.type !== "FileChange") continue;
		if (event.status !== "completed" || !event.changes || typeof event.changes !== "object" || Array.isArray(event.changes)) return;
		for (const name of Object.keys(event.changes)) {
			if (!name || name.length > 8192 || win32.normalize(name).toLowerCase() !== target) continue;
			const change = event.changes[name];
			// 两个原生键规范化为同一路径时，不根据补丁内容反选身份
			if (diff !== undefined || change?.type !== "update" || change.move_path != null
				|| typeof change.unified_diff !== "string" || change.unified_diff.length > maxText) return;
			diff = change.unified_diff;
		}
	}
	return diff;
}

/**
 * 按宿主 wholeFileDiffHunks 的更新分支比对文本对，末尾换行产生的空行也需要匹配
 * @param candidate 宿主保存的唯一片段
 * @param old 旧侧文本按换行符拆出的行
 * @param next 新侧文本按换行符拆出的行
 */
function matches(candidate: unknown, old: string[], next: string[]): boolean {
	if (!candidate || typeof candidate !== "object") return false;
	const { oldStart, newStart, oldLines, newLines, lines } = candidate as Record<string, unknown>;
	if (oldStart !== 1 || newStart !== 1 || !Array.isArray(lines)) return false;
	if (oldLines !== old.length || newLines !== next.length || lines.length !== old.length + next.length) return false;
	if (old.length === next.length && old.join("\n") === next.join("\n")) return false;
	let i = 0;
	for (const line of old) if (lines[i++] !== "-" + line) return false;
	for (const line of next) if (lines[i++] !== "+" + line) return false;
	return true;
}

/**
 * 逐段复算 Codex 文本对能否解释一个保存批次，只返回覆盖范围，不推断工作区最终状态
 * @param item 已校验来源和标识的原生 FileChange
 * @param path 宿主文件路径，不访问文件系统
 * @param hunks 已投影的宿主补丁数组
 */
export function coverage(item: IEntry, path: string, hunks: unknown[]): string {
	if (hunks.length !== 1) return "";
	const diff = nativeDiff(item, path);
	if (!diff) return "";
	// 混合换行中正文的 \r 是片段内容，不能统一替换成 LF
	const lines = diff.split("\n", maxLines + 2);
	if (lines.at(-1) === "") lines.pop();
	if (lines.length > maxLines) return "";
	let i = lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ") ? 2 : 0;
	let total = 0;
	let hit = 0;
	while (i < lines.length) {
		const range = header.exec(lines[i++]!);
		total++;
		if (!range || total > 4096) return "";
		const old: string[] = [];
		const next: string[] = [];
		let previous = "";
		let oldClosed = false;
		let newClosed = false;
		while (i < lines.length && !lines[i]!.startsWith("@@")) {
			const line = lines[i++]!;
			const sign = line[0];
			// 无换行标记只移除前一行所在侧的换行，共享上下文行则同时处理两侧
			if (/^\\ No newline at end of file\r?$/.test(line) && previous) {
				if (previous !== "+") oldClosed = true;
				if (previous !== "-") newClosed = true;
				previous = "";
				continue;
			}
			if (sign !== " " && sign !== "-" && sign !== "+") return "";
			if (oldClosed && sign !== "+" || newClosed && sign !== "-") return "";
			const text = line.slice(1);
			if (sign !== "+") old.push(text);
			if (sign !== "-") next.push(text);
			previous = sign;
		}
		if (old.length !== Number(range[1] ?? 1) || next.length !== Number(range[2] ?? 1)) return "";
		if ((oldClosed || newClosed) && i < lines.length) return "";
		// 更新分支的空文本同样拆成一行空字符串
		if (!oldClosed) old.push("");
		if (!newClosed) next.push("");
		if (!matches(hunks[0], old, next)) continue;
		if (hit) return "";
		hit = total;
	}
	if (!hit) return "";
	return "批次" + (total > 1 ? "仅" : "") + "匹配原生第 " + hit + "/" + total + " 段，不能据此还原整份文件。";
}
