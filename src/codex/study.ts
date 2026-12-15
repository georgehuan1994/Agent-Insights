import { globSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { inspect, isC1, summarize, timeline } from "./report.js";
import { readRollout, ReadFailure } from "./rollout.js";

/**
 * 固定本次调查截止点，避免把当前正在写入的会话带入统计
 * @param mode 明文、压缩或两者合并
 */
function sample(mode: string): string[] {
	const root = join(homedir(), ".codex");
	const masks: string[] = [];
	if (mode !== "--compressed") masks.push("sessions/*/*/*/rollout-*.jsonl");
	if (mode === "--compressed" || mode === "--all") {
		masks.push("sessions/*/*/*/rollout-*.jsonl.zst", "archived_sessions/rollout-*.jsonl.zst");
	}
	const paths: string[] = [];
	const cutoff = Date.parse("2026-12-14T00:00:00+08:00");
	for (const name of globSync(masks, { cwd: root })) {
		const path = join(root, name);
		if (statSync(path).mtimeMs < cutoff) paths.push(path);
	}
	if (!paths.length) throw new ReadFailure("empty-sample");
	return paths.sort();
}

/**
 * 只把固定结构的投影写到 stdout，不提供写盘或回放操作
 * @param args 本地研究入口和选项
 */
function main(args: string[]): void {
	const [mode, path] = args;
	if (mode === "--timeline" && path && args.length === 2) {
		console.log(JSON.stringify(timeline(readRollout(path)), null, 2));
		return;
	}
	if (!mode || mode === "--help") {
		console.log("pnpm codex:study --sample | --compressed | --all | --c1 | --timeline <rollout>");
		return;
	}
	if (args.length !== 1 || !["--sample", "--compressed", "--all", "--c1"].includes(mode)) {
		throw new ReadFailure("arguments");
	}
	const data = inspect(sample(mode));
	if (mode === "--c1") {
		const cases = data.files.filter(isC1);
		if (cases.length !== 1 || !cases[0]) throw new ReadFailure("case-not-unique");
		console.log(JSON.stringify(timeline(cases[0]), null, 2));
		return;
	}
	console.log(JSON.stringify(summarize(data), null, 2));
}

try {
	main(process.argv.slice(2));
} catch (error) {
	// 异常栈和 JSON 解析消息可能含本机路径或会话正文
	console.error(error instanceof ReadFailure ? { reason: error.message, line: error.line } : { reason: "read" });
	process.exitCode = 1;
}
