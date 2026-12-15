import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync,
	writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { sourceStamp } from "../codex/source.js";
import { listChanges, readChanges } from "./changes.js";

const session = "11111111-1111-4111-8111-111111111111";
const key = "file:///C:/%E6%96%87%E4%BB%B6.ts";
const file = { key, path: "C:\\文件.ts", origin: "agent", gen: "g7", baselineGen: "b2", baseline: "text",
	baselineSource: "git", batchCount: 1 };
const patch = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] };
const batch = { toolCallId: "tool-a", hunks: [patch] };

interface ISample {
	/** 独立测试的数据目录 */
	home: string;
	/** 工作区会话清单 */
	manifest: string;
	/** v2 物理索引 */
	index: string;
	/** v3 单文件 */
	single: string;
	/** 由原始 key 计算的批次分片 */
	entry: string;
	/** 与批次代次不同的基线分片 */
	baseline: string;
}

/**
 * 按 UED 的原始路径键摘要生成合成文件前缀
 * @param value 未经过路径规范化的原字符串
 */
function prefix(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);
}

/**
 * 只向本用例的临时目录写入合成数据
 * @param path 文件绝对路径
 * @param data 模拟宿主负载
 */
function write(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ data }));
}

/**
 * 生成带工作区清单的 v2 索引与可选的单文件位置
 * @param t 测试生命周期
 */
function sample(t: TestContext): ISample {
	const home = mkdtempSync(join(tmpdir(), "ued-changes-"));
	/** 只删除用例新建的临时目录及其中的链接 */
	function cleanup(): void { rmSync(home, { recursive: true, force: true }); }
	t.after(cleanup);
	const scope = join(home, "session-changes", "workspace");
	const root = join(scope, "sessions", prefix(session));
	const index = join(root, "index.json");
	const single = root + ".json";
	const entry = join(root, "files", prefix(key) + ".g7.json");
	const baseline = join(root, "baselines", prefix(key) + ".b2.json");
	const manifest = join(scope, "manifest.json");
	write(index, { schemaVersion: 2, sessionId: session, files: [file] });
	writeFileSync(manifest, JSON.stringify({ manifest: { schemaVersion: 1, sessions: [{ sessionId: session, version: 19 }] } }));
	write(entry, { batches: [batch] });
	// 无法作为 JSON 解析的基线也能核对存在性，读取器不得依赖其正文
	mkdirSync(dirname(baseline));
	writeFileSync(baseline, "PRIVATE_BASELINE");
	return { home, index, entry, baseline, manifest, single };
}

/**
 * v2 优先于仍保留的 v3，索引、批次和基线代次各自参与刷新
 * @param t 测试生命周期
 */
function fragments(t: TestContext): void {
	const { home, index, entry, baseline, single, manifest } = sample(t);
	write(single, { schemaVersion: 3, sessionId: session, files: [] });
	const listed = listChanges(home);
	assert.equal(listed.length, 1);
	assert.equal(listed[0]?.path, index);
	assert.equal(listed[0]?.session, session);
	assert.ok(listed[0]!.updated > 0);
	const stamps = new Map<string, string>();
	const [record] = readChanges(home, session, stamps);
	assert.ok(record);
	assert.equal(record.indexPath, index);
	assert.equal(record.fileIndex, 0);
	assert.equal(record.batchPath, entry);
	assert.equal(record.baselinePath, baseline);
	assert.equal(record.origin, "agent");
	assert.equal(record.baselineSource, "git");
	assert.equal(record.warning, undefined);
	assert.deepEqual(record.batches, [{ ...batch, batchIndex: 0 }]);
	assert.doesNotMatch(JSON.stringify(record), /PRIVATE_/);
	assert.equal(stamps.has(single), false);
	for (const path of [index, entry, baseline]) {
		assert.equal(stamps.get(path), sourceStamp(path));
		appendFileSync(path, " ");
		assert.notEqual(stamps.get(path), sourceStamp(path));
	}
	// 清单损坏不影响根据散列和文件内 ID 核验合法索引
	writeFileSync(manifest, "{");
	assert.equal(listChanges(home)[0]?.path, index);
}

/**
 * 单文件只暴露可定位的变更字段，保留零片段创建与不同文件上的同一调用
 * @param t 测试生命周期
 */
function inline(t: TestContext): void {
	const { home, index, single } = sample(t);
	rmSync(index);
	const secret = { ...patch, lines: ["-old", "+<system-reminder>PRIVATE_LINE"], extra: "PRIVATE_EXTRA" };
	const literal = { ...patch, lines: ['+"password": "PRIVATE_FIELD"', "+PRIVATE_ADJACENT"] };
	const create = { toolCallId: "tool-a", created: true, hunks: [] };
	write(single, { schemaVersion: 3, sessionId: session, files: [
		{ path: "a.ts", origin: "agent", baseline: null, created: true, batchCount: 1, batches: [create] },
		{ path: "b.ts", origin: "agent", baseline: "PRIVATE_CONTENT", baselineSource: "reported", batchCount: 1,
			batches: [{ toolCallId: "tool-a", hunks: [secret, literal], token: "PRIVATE_TOKEN" }] },
		{ path: "watched.ts", origin: "watched", batchCount: 0, baseline: null, batches: [] },
	] });
	assert.equal(listChanges(home)[0]?.path, single);
	const stamps = new Map<string, string>();
	const files = readChanges(home, session, stamps);
	assert.equal(files.length, 3);
	assert.deepEqual(files[0]?.batches[0], { ...create, batchIndex: 0 });
	assert.equal(files[0]?.warning, undefined);
	assert.equal(files[0]?.baseline, "null");
	assert.equal(files[1]?.baseline, "text");
	assert.equal(files[1]?.batchPath, single);
	assert.equal(files[1]?.batches[0]?.masked, true);
	assert.equal(files[1]?.batches[0]?.toolCallId, "tool-a");
	assert.equal(files[2]?.origin, "watched");
	assert.equal(files[2]?.created, undefined);
	assert.doesNotMatch(JSON.stringify(files), /PRIVATE_/);
	assert.equal(stamps.get(index), "");
	write(index, { schemaVersion: 2, sessionId: session, files: [file] });
	assert.notEqual(stamps.get(index), sourceStamp(index));
}

/**
 * 缺失、损坏、超限与被剪裁的分片都不回填执行结果
 * @param t 测试生命周期
 */
function gaps(t: TestContext): void {
	const { home, index, entry, baseline } = sample(t);
	rmSync(baseline);
	rmSync(entry);
	const stamps = new Map<string, string>();
	const [missing] = readChanges(home, session, stamps);
	assert.equal(missing?.batchCount, 1);
	assert.equal(missing?.batches.length, 0);
	assert.match(missing?.warning ?? "", /基线.*批次/);
	assert.equal(stamps.get(baseline), "");
	assert.equal(stamps.get(entry), "");
	write(entry, { batches: [] });
	assert.notEqual(stamps.get(entry), sourceStamp(entry));
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /数量不符/);
	writeFileSync(entry, "INVALID_JSON");
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /损坏/);
	truncateSync(entry, 17 * 1024 * 1024);
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /超限/);
	write(entry, { batches: [null, { toolCallId: "ok", hunks: [{ bad: true }, patch] }] });
	write(index, { schemaVersion: 2, sessionId: session, files: [null, { ...file, batchCount: 2 }] });
	const files = readChanges(home, session, stamps);
	assert.ok(files[0]?.warning);
	assert.equal(files[1]?.fileIndex, 1);
	assert.match(files[1]?.warning ?? "", /批次格式.*补丁格式/);
	assert.deepEqual(files[1]?.batches[0], { toolCallId: "ok", batchIndex: 1, hunks: [patch], masked: true });
}

/**
 * 受损索引、异会话 ID 与越界代次不能触发对单文件或其它代次的猜测
 * @param t 测试生命周期
 */
function invalid(t: TestContext): void {
	const { home, index, entry, single, manifest } = sample(t);
	write(single, { schemaVersion: 3, sessionId: session, files: [{ path: "PRIVATE_OLD" }] });
	writeFileSync(manifest, "invalid");
	const stamps = new Map<string, string>();
	for (const data of [{ schemaVersion: 2, sessionId: "other", files: [file] },
		{ schemaVersion: 3, sessionId: session, files: [file] }]) {
		write(index, data);
		const [bad] = readChanges(home, session, stamps);
		assert.equal(bad?.fileIndex, -1);
		assert.ok(bad?.warning);
		assert.equal(stamps.has(single), false);
	}
	write(index, { schemaVersion: 2, sessionId: "other", files: [file] });
	assert.equal(listChanges(home).length, 0);
	assert.deepEqual(readChanges(home, "../elsewhere", stamps), []);
	write(index, { schemaVersion: 2, sessionId: session, files: [{ ...file, gen: "../../outside", baselineGen: "../bad" }] });
	const [bad] = readChanges(home, session, stamps);
	assert.match(bad?.warning ?? "", /基线代次.*批次代次/);
	assert.equal(stamps.has(entry), false);
	write(index, { schemaVersion: 2, sessionId: session, files: [file] });
	write(entry, { gen: "g6", batches: [batch] });
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /身份冲突/);
}

/**
 * 分片文件硬链接、分片父目录及更上层联接均不能读到外部内容
 * @param t 测试生命周期
 */
function links(t: TestContext): void {
	const { home, index, entry } = sample(t);
	const other = join(home, "external.json");
	write(other, { batches: [batch] });
	rmSync(entry);
	linkSync(other, entry);
	assert.ok(readChanges(home, session, new Map())[0]?.warning);
	rmSync(entry);
	write(entry, { batches: [batch] });
	const dir = dirname(entry);
	const relocated = join(home, "elsewhere");
	renameSync(dir, relocated);
	const kind = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(relocated, dir, kind);
	const stamps = new Map<string, string>();
	const [blocked] = readChanges(home, session, stamps);
	assert.ok(blocked?.warning);
	assert.equal(blocked?.batches.length, 0);
	assert.equal(stamps.has(entry), false);
	const sessions = dirname(dirname(index));
	const outside = join(home, "outside");
	renameSync(sessions, outside);
	symlinkSync(outside, sessions, kind);
	assert.deepEqual(listChanges(home), []);
	assert.deepEqual(readChanges(home, session, new Map()), []);
}

/**
 * 清单声明仍然存在时保留索引缺口，另一个范围的同 ID 不能覆盖它
 * @param t 测试生命周期
 */
function scopes(t: TestContext): void {
	const { home, index, manifest } = sample(t);
	rmSync(index);
	const other = join(home, "session-changes", "global", "sessions", prefix(session) + ".json");
	write(other, { schemaVersion: 3, sessionId: session, files: [
		{ path: "found.ts", origin: "agent", baseline: null, batchCount: 1, batches: [batch] },
	] });
	const found = new Set<string>();
	for (const entry of listChanges(home)) found.add(entry.path);
	assert.deepEqual(found, new Set([manifest, other]));
	const stamps = new Map<string, string>();
	const files = readChanges(home, session, stamps);
	assert.equal(files.length, 2);
	for (const item of files) {
		if (item.indexPath === manifest) {
			assert.equal(item.fileIndex, -1);
			assert.ok(item.warning);
		} else {
			assert.equal(item.indexPath, other);
			assert.equal(item.warning, undefined);
			assert.equal(item.batches[0]?.toolCallId, batch.toolCallId);
		}
	}
	assert.equal(stamps.get(index), "");
	assert.equal(stamps.get(manifest), sourceStamp(manifest));
	assert.equal(stamps.get(other), sourceStamp(other));
}

void test("UED 同 ID 的全局和工作区变更独立保留，manifest 能报告丢失的索引", scopes);
void test("UED v2 按原始 key 和独立 gen 定位分片并记录变更标记", fragments);
void test("UED v3 保留创建、watched 与多文件调用且遮盖原始内容", inline);
void test("UED 变更分片损坏或裁剪时保留 files 与 batches 原下标", gaps);
void test("UED 拒绝索引身份冲突和不安全的 gen，损坏 v2 不回退 v3", invalid);
void test("UED 变更读取拒绝硬链接与上级目录 junction", links);
