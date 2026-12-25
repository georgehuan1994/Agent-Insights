import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createZstdCompress } from "node:zlib";
import { build } from "esbuild";
import type { IEvidenceRef } from "@agent-insights/sdk";
import plugin, { actors, segments, type ILogLine } from "./stress-source.js";

const operations = 25_000;
const bytes = 100 * 1024 * 1024;
const blockSize = 4096;
const extra = new Map([[1, 1_048_576], [12_499, 1_048_576], [18_749, bytes - operations * blockSize - 2_097_152]]);

/**
 * 创建请求、运行首尾和回执共四行，按原始字节数控制长短输入比例
 * @param index 此次运行在入口内的序号，从 0 开始
 */
function block(index: number) {
	const n = index * 4;
	const at = Date.UTC(2026, 0, 1) + index * 12;
	const code = index % 43 === 0 ? 1 : 0;
	const job = "job-" + index;
	const history = index >= 12_000 && index < 12_100 ? "superseded" : "current";
	const common = { actor: actors[index % actors.length]!, job, history } as const;
	const command = index === operations - 1 ? "pnpm test m3-last-request" : "pnpm test " + job;
	const tail = index === 1 ? "m3-long-tail" : index === operations - 1 ? "m3-last-receipt" : "exit " + code;
	const rows: ILogLine[] = [
		{ ...common, n, phase: "submit", at, command },
		{ ...common, n: n + 1, phase: "start", at: at + 2 },
		{ ...common, n: n + 2, phase: "finish", at: at + 53, started: at + 2, code },
		{ ...common, n: n + 3, phase: "reply", at: at + 54, code, output: tail },
	];

	// 每组常规记录恰好 4096 字节，三份额外长输出使解压后的总量精确为 100 MiB
	const pack = () => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
	const fill = blockSize + (extra.get(index) ?? 0) - Buffer.byteLength(pack());
	const line = job + " check package workspace tests: result recorded | ";
	rows[3]!.output = line.repeat(Math.ceil(fill / line.length)).slice(0, fill) + tail;
	return pack();
}

/**
 * 生成固定数量的完整操作，按小批次传给文件流
 * @param from 当前物理段的首个操作下标
 * @param until 不含的结束下标
 */
function* records(from: number, until: number) {
	for (let start = from; start < until; start += 32) {
		let part = "";
		for (let i = start; i < Math.min(start + 32, until); i++) part += block(i);
		yield Buffer.from(part);
	}
}

/**
 * 在调用方的空临时目录创建可由 plugin dev 直接打开的独立插件及完整压力输入
 * @param root 本次实验的临时插件目录，资源均位于其 fixtures 子目录
 */
export async function stressFixture(root: string) {
	const folder = join(root, "fixtures");
	await mkdir(folder);
	const manifest = { name: plugin.id, version: plugin.version, agentInsights: { id: plugin.id, entry: "index.mjs", apiVersion: 2 } };
	await writeFile(join(root, "package.json"), JSON.stringify(manifest), { flag: "wx" });
	await build({ entryPoints: [fileURLToPath(new URL("./stress-source.ts", import.meta.url))],
		bundle: true, platform: "node", format: "esm", outfile: join(root, "index.mjs") });

	let storedBytes = 0;
	for (const [index, name] of segments.entries()) {
		const file = join(folder, name);
		const stream = Readable.from(records(index * operations / segments.length, (index + 1) * operations / segments.length));
		const target = createWriteStream(file, { flags: "wx" });
		if (name.endsWith(".zst")) await pipeline(stream, createZstdCompress(), target);
		else await pipeline(stream, target);
		storedBytes += (await stat(file)).size;
	}
	return { entities: operations * 4, facts: operations * 4, operations, relations: operations * 2 + actors.length - 1,
		bytes, storedBytes, files: segments.length };
}

/**
 * 用首屏 e7 行完整证据的字节摘要、原始行号及解压偏移校验长输出未被截断
 * @param ref 检查器或只读快照返回的 e7 的首条原始证据
 */
export function assertStressEvidence(ref: IEvidenceRef) {
	const lines = block(1).trimEnd().split("\n");
	const expected = lines[3]!;
	const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
	assert.equal(ref.path, segments[0]);
	assert.equal(ref.line, 8);
	assert.equal(ref.offset, blockSize + Buffer.byteLength(lines.slice(0, 3).join("\n") + "\n"));
	assert.ok(ref.raw && ref.raw.length > 1_048_576 && !ref.masked);
	assert.equal(digest(ref.raw), digest(expected));
	assert.ok(JSON.parse(ref.raw).output.endsWith("m3-long-tail"));
}
