import { win32 } from "node:path";
import type { TNativeEntry } from "../shared/replay.js";

/** 单份原生补丁文本的长度上限，单位为 UTF-16 码元 */
const maxText = 2 * 1024 * 1024;

/** 单份原生补丁可解析的最大行数 */
const maxLines = 50000;

/** 提取统一差异中新旧两侧行数的段头模式，段头中的行范围如 `-12,2 +12,3` */
const header = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+\d{1,9}(?:,(\d{1,9}))? @@(?: .*)?\r?$/;

/**
 * 提取目标文件在原生 FileChange 中唯一可比对的更新补丁
 * @param item 原生回放条目
 * @param path 宿主批次中的文件路径，仅供字符串比较
 * @returns 原生统一差异文本，证据不足或冲突时返回 undefined
 */
function nativeDiff(item: TNativeEntry, path: string): string | undefined {
	// 只处理路径有效且记录行数未超限的文件变更
	if (item.kind !== "FileChange" || !path || path.includes("\0") || path.length > 8192 || item.lines.length > 1024) return;

	// 按 Windows 路径规则忽略分隔符和大小写差异
	const target = win32.normalize(path).toLowerCase();
	let diff: string | undefined;
	let budget = 2 * maxText;
	for (const line of item.lines) {
		// 跳过后来附加的宿主记录，只解析原生行
		if (line.projected) continue;

		// 原生内容被遮盖或超出解析额度时放弃比对
		budget -= line.raw.length;
		if (line.masked || budget < 0) return;
		let record;
		try {
			record = JSON.parse(line.raw);
		} catch {
			return;
		}

		// 只采纳成功结束且具有文件变更表的完成事件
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
 * 判断宿主补丁是否完整匹配一对变更前后的文本
 * @param candidate 宿主保存的唯一片段
 * @param old 旧侧文本按换行符拆出的行
 * @param next 新侧文本按换行符拆出的行
 */
function matches(candidate: unknown, old: string[], next: string[]): boolean {
	if (!candidate || typeof candidate !== "object") return false;
	const { oldStart, newStart, oldLines, newLines, lines } = candidate as Record<string, unknown>;

	// 宿主以整段文本生成补丁，两侧均从第一行开始，行数包含末尾空行
	if (oldStart !== 1 || newStart !== 1 || !Array.isArray(lines)) return false;
	if (oldLines !== old.length || newLines !== next.length || lines.length !== old.length + next.length) return false;

	// 新旧文本完全相同不能证明发生了更新
	if (old.length === next.length && old.join("\n") === next.join("\n")) return false;

	// 按宿主生成顺序先核对全部删除行，再核对全部新增行
	let i = 0;
	for (const line of old) if (lines[i++] !== "-" + line) return false;
	for (const line of next) if (lines[i++] !== "+" + line) return false;
	return true;
}

/**
 * 计算宿主保存的批次对应原生补丁中的哪一段
 * @param item 已校验来源和标识的原生 FileChange
 * @param path 宿主文件路径，不访问文件系统，如 `D:\Projects\demo\app.ts`
 * @param hunks 宿主保留的补丁段数组，单段的 `lines` 按先删后增排列，如 `["-old","-","+new","+"]`
 * @returns 唯一匹配时的覆盖范围说明，无法确定时返回空字符串
 */
export function coverage(item: TNativeEntry, path: string, hunks: unknown[]): string {
	// 只有单段宿主补丁能与原生补丁逐段比对
	if (hunks.length !== 1) return "";
	const diff = nativeDiff(item, path);
	if (!diff) return "";

	// 混合换行中正文的 \r 是片段内容，不能统一替换成 LF
	const lines = diff.split("\n", maxLines + 2);
	if (lines.at(-1) === "") lines.pop();
	if (lines.length > maxLines) return "";

	// 跳过可选的文件头，从第一个补丁段开始计数
	let i = lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ") ? 2 : 0;
	let total = 0;
	let hit = 0;
	while (i < lines.length) {
		// 检查段头格式并限制单次解析的补丁段数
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

			// 拒绝未知行标记，以及已声明文件结束后又出现的同侧文本
			if (sign !== " " && sign !== "-" && sign !== "+") return "";
			if (oldClosed && sign !== "+" || newClosed && sign !== "-") return "";

			// 上下文行同时加入两侧，新增和删除行分别归入对应的一侧
			const text = line.slice(1);
			if (sign !== "+") old.push(text);
			if (sign !== "-") next.push(text);
			previous = sign;
		}

		// 核对段头行数，文件结束标记只能出现在最后一段
		if (old.length !== Number(range[1] ?? 1) || next.length !== Number(range[2] ?? 1)) return "";
		if ((oldClosed || newClosed) && i < lines.length) return "";

		// 更新分支的空文本同样拆成一行空字符串
		if (!oldClosed) old.push("");
		if (!newClosed) next.push("");

		// 多个原生段都能匹配时，无法确定宿主保存的是哪一段
		if (!matches(hunks[0], old, next)) continue;
		if (hit) return "";
		hit = total;
	}
	if (!hit) return "";

	// 仅报告唯一命中的段号和总段数，不据此推断工作区最终状态
	return "批次" + (total > 1 ? "仅" : "") + "匹配原生第 " + hit + "/" + total + " 段，不能据此还原整份文件。";
}
