import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync,
	writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { sourceStamp } from "../shared/node/source.js";
import { listChanges, readChanges } from "./changes.js";

/** 变更索引与清单共用的测试会话 ID */
const session = "11111111-1111-4111-8111-111111111111";

/** 含百分号编码的原始文件路径键 */
const key = "file:///C:/%E6%96%87%E4%BB%B6.ts";

/** 基线和变更批次采用不同版本的文件索引项 */
const file = { key, path: "C:\\文件.ts", origin: "agent", gen: "g7", baselineGen: "b2", baseline: "text",
	baselineSource: "git", batchCount: 1 };

/** 将一行旧文本替换为新文本的测试补丁 */
const patch = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] };

/** 包含单个补丁段的工具变更批次 */
const batch = { toolCallId: "tool-a", hunks: [patch] };

/** 文件变更测试所用的临时目录和各类索引文件路径 */
interface ISample {
	/** 当前用例独占的临时 UED 数据目录 */
	home: string;

	/** 工作区会话清单路径 */
	manifest: string;

	/** v2 分片索引路径，相对 `sessions` 目录如 `bd7662a5eeb41614e720d477abfcb227\index.json` */
	index: string;

	/** v3 单文件索引的预留路径，文件名如 `bd7662a5eeb41614e720d477abfcb227.json` */
	single: string;

	/** 批次分片路径，相对索引目录如 `files\452252502f7a4e033374e0277feabeec.g7.json` */
	entry: string;

	/** 版本独立于批次的基线分片路径，相对索引目录如 `baselines\452252502f7a4e033374e0277feabeec.b2.json` */
	baseline: string;
}

/**
 * 计算测试会话或文件分片的名称前缀
 * @param value 原始会话 ID 或保留百分号编码的文件 URI
 */
function prefix(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);
}

/**
 * 将模拟的宿主数据写入指定的临时 JSON 文件
 * @param path 文件绝对路径
 * @param data 模拟宿主负载
 */
function write(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ data }));
}

/**
 * 创建带工作区清单、分片索引和基线的测试环境
 * @param t 管理临时目录的测试上下文
 */
function sample(t: TestContext): ISample {
	const home = mkdtempSync(join(tmpdir(), "ued-changes-"));

	/** 清理当前用例创建的临时目录及其中的链接 */
	function cleanup(): void { rmSync(home, { recursive: true, force: true }); }
	t.after(cleanup);

	// 在同一会话摘要下预留两种布局的位置，分别指定批次和基线的版本
	const scope = join(home, "session-changes", "workspace");
	const root = join(scope, "sessions", prefix(session));
	const index = join(root, "index.json");
	const single = root + ".json";
	const entry = join(root, "files", prefix(key) + ".g7.json");
	const baseline = join(root, "baselines", prefix(key) + ".b2.json");
	const manifest = join(scope, "manifest.json");

	// 清单条目的版本与分片格式版本不同，用于检查读取器的版本来源
	write(index, { schemaVersion: 2, sessionId: session, files: [file] });
	writeFileSync(manifest, JSON.stringify({ manifest: { schemaVersion: 1, sessions: [{ sessionId: session, version: 19 }] } }));
	write(entry, { batches: [batch] });

	// 无法作为 JSON 解析的基线也能核对存在性，读取器不得依赖其正文
	mkdirSync(dirname(baseline));
	writeFileSync(baseline, "PRIVATE_BASELINE");
	return { home, index, entry, baseline, manifest, single };
}

/**
 * 验证分片索引的选择优先级和各来源文件的版本跟踪
 * @param t 测试上下文
 */
function fragments(t: TestContext): void {
	const { home, index, entry, baseline, single, manifest } = sample(t);

	// 让两种格式同时存在，确认目录只列出分片索引
	write(single, { schemaVersion: 3, sessionId: session, files: [] });
	const listed = listChanges(home);
	assert.equal(listed.length, 1);
	assert.equal(listed[0]?.path, index);
	assert.equal(listed[0]?.session, session);
	assert.ok(listed[0]!.updated > 0);

	// 核对批次与基线的实际路径，并确认基线正文未进入回放
	const stamps = new Map<string, string>();
	const [record] = readChanges(home, session, stamps);
	assert.ok(record?.available);
	assert.equal(record.schemaVersion, 2);
	assert.equal(record.indexPath, index);
	assert.equal(record.fileIndex, 0);
	assert.equal(record.batchPath, entry);
	assert.equal(record.baselinePath, baseline);
	assert.equal(record.origin, "agent");
	assert.equal(record.baselineSource, "git");
	assert.equal(record.warning, undefined);
	assert.deepEqual(record.batches, [{ ...batch, batchIndex: 0 }]);
	assert.doesNotMatch(JSON.stringify(record), /PRIVATE_/);

	// 旧单文件不参与刷新，索引和两种分片的修改都应改变各自的版本标记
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
 * 验证单文件索引对创建、监听和多文件工具调用的解析与遮盖
 * @param t 测试上下文
 */
function inline(t: TestContext): void {
	const { home, index, single } = sample(t);

	// 移除优先级更高的分片索引，让读取器选用单文件
	rmSync(index);

	// 分别模拟敏感提示和凭据赋值，检查补丁行及额外字段是否泄露
	const secret = { ...patch, lines: ["-old", "+<system-reminder>PRIVATE_LINE"], extra: "PRIVATE_EXTRA" };
	const literal = { ...patch, lines: ['+"password": "PRIVATE_FIELD"', "+PRIVATE_ADJACENT"] };
	const create = { toolCallId: "tool-a", created: true, hunks: [] };

	// 同一工具调用既创建空文件又更新另一文件，另加独立监听项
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
	assert.ok(files.every((file) => file.available && file.schemaVersion === 3));

	// 创建空文件允许补丁数组为空，另一文件仅保留已遮盖的批次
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

	// 缺失索引也应有版本标记，以便迁移到分片布局后触发刷新
	assert.equal(stamps.get(index), "");
	write(index, { schemaVersion: 2, sessionId: session, files: [file] });
	assert.notEqual(stamps.get(index), sourceStamp(index));
}

/**
 * 验证读取器如何报告不完整的分片并保留可用批次
 * @param t 测试上下文
 */
function gaps(t: TestContext): void {
	const { home, index, entry, baseline } = sample(t);

	// 移除两种分片，检查索引声明的数量与实际可读批次能否区分
	rmSync(baseline);
	rmSync(entry);
	const stamps = new Map<string, string>();
	const [missing] = readChanges(home, session, stamps);
	assert.ok(missing?.available);
	assert.equal(missing.batchCount, 1);
	assert.equal(missing?.batches.length, 0);
	assert.match(missing?.warning ?? "", /基线.*批次/);
	assert.equal(stamps.get(baseline), "");
	assert.equal(stamps.get(entry), "");

	// 模拟分片回补后数量不符、正文损坏和文件超限
	write(entry, { batches: [] });
	assert.notEqual(stamps.get(entry), sourceStamp(entry));
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /数量不符/);
	writeFileSync(entry, "INVALID_JSON");
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /损坏/);
	truncateSync(entry, 17 * 1024 * 1024);
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /超限/);

	// 混入无效文件、批次和补丁段，保留有效数据的原始下标
	write(entry, { batches: [null, { toolCallId: "ok", hunks: [{ bad: true }, patch] }] });
	write(index, { schemaVersion: 2, sessionId: session, files: [null, { ...file, batchCount: 2 }] });
	const files = readChanges(home, session, stamps);
	assert.ok(files.every((file) => file.available));
	assert.ok(files[0]?.warning);
	assert.equal(files[1]?.fileIndex, 1);
	assert.match(files[1]?.warning ?? "", /批次格式.*补丁格式/);
	assert.deepEqual(files[1]?.batches[0], { toolCallId: "ok", batchIndex: 1, hunks: [patch], masked: true });
}

/**
 * 验证读取器拒绝身份冲突的索引和无效的分片版本
 * @param t 测试上下文
 */
function invalid(t: TestContext): void {
	const { home, index, entry, single, manifest } = sample(t);

	// 保留旧单文件，验证分片索引损坏时不会退回旧数据
	write(single, { schemaVersion: 3, sessionId: session, files: [{ path: "PRIVATE_OLD" }] });
	writeFileSync(manifest, "invalid");
	const stamps = new Map<string, string>();

	// 分别制造会话 ID 与格式版本冲突
	for (const data of [{ schemaVersion: 2, sessionId: "other", files: [file] },
		{ schemaVersion: 3, sessionId: session, files: [file] }]) {
		write(index, data);
		const [bad] = readChanges(home, session, stamps);
		assert.equal(bad?.available, false);
		assert.equal(bad.fileIndex, -1);
		assert.ok(bad?.warning);
		assert.equal(stamps.has(single), false);
	}

	// 会话标识与摘要不符时不列入目录，非法会话路径也应被拒绝
	write(index, { schemaVersion: 2, sessionId: "other", files: [file] });
	assert.equal(listChanges(home).length, 0);
	assert.deepEqual(readChanges(home, "../elsewhere", stamps), []);

	// 无效版本不能参与路径拼接，也不能触发对其他分片的读取
	write(index, { schemaVersion: 2, sessionId: session, files: [{ ...file, gen: "../../outside", baselineGen: "../bad" }] });
	const [bad] = readChanges(home, session, stamps);
	assert.match(bad?.warning ?? "", /基线代次.*批次代次/);
	assert.equal(stamps.has(entry), false);

	// 分片内声明的版本必须与索引指定的版本一致
	write(index, { schemaVersion: 2, sessionId: session, files: [file] });
	write(entry, { gen: "g6", batches: [batch] });
	assert.match(readChanges(home, session, stamps)[0]?.warning ?? "", /身份冲突/);
}

/**
 * 验证文件和上级目录的链接不能绕过变更来源检查
 * @param t 测试上下文
 */
function links(t: TestContext): void {
	const { home, index, entry } = sample(t);

	// 将批次分片替换为硬链接，确认读取器报告异常
	const other = join(home, "external.json");
	write(other, { batches: [batch] });
	rmSync(entry);
	linkSync(other, entry);
	assert.ok(readChanges(home, session, new Map())[0]?.warning);

	// 恢复普通文件，再将分片目录替换为指向其他位置的链接
	rmSync(entry);
	write(entry, { batches: [batch] });
	const dir = dirname(entry);
	const relocated = join(home, "elsewhere");
	renameSync(dir, relocated);
	const kind = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(relocated, dir, kind);
	const stamps = new Map<string, string>();
	const [blocked] = readChanges(home, session, stamps);
	assert.ok(blocked?.available);
	assert.ok(blocked.warning);
	assert.equal(blocked?.batches.length, 0);
	assert.equal(stamps.has(entry), false);

	// 将更上层的会话目录改为链接，验证枚举和读取都拒绝该来源
	const sessions = dirname(dirname(index));
	const outside = join(home, "outside");
	renameSync(sessions, outside);
	symlinkSync(outside, sessions, kind);
	assert.deepEqual(listChanges(home), []);
	assert.deepEqual(readChanges(home, session, new Map()), []);
}

/**
 * 验证同一会话在全局和工作区中的变更记录相互独立
 * @param t 测试上下文
 */
function scopes(t: TestContext): void {
	const { home, index, manifest } = sample(t);

	// 删除工作区索引并保留清单，再为同一会话创建有效的全局索引
	rmSync(index);
	const other = join(home, "session-changes", "global", "sessions", prefix(session) + ".json");
	write(other, { schemaVersion: 3, sessionId: session, files: [
		{ path: "found.ts", origin: "agent", baseline: null, batchCount: 1, batches: [batch] },
	] });

	// 目录同时保留清单引用和全局索引
	const found = new Set<string>();
	for (const entry of listChanges(home)) found.add(entry.path);
	assert.deepEqual(found, new Set([manifest, other]));
	const stamps = new Map<string, string>();
	const files = readChanges(home, session, stamps);
	assert.equal(files.length, 2);

	// 工作区的缺失告警与全局的有效批次不能相互覆盖
	for (const item of files) {
		if (item.indexPath === manifest) {
			assert.equal(item.available, false);
			assert.equal(item.fileIndex, -1);
			assert.ok(item.warning);
		} else {
			assert.equal(item.available, true);
			assert.equal(item.schemaVersion, 3);
			assert.equal(item.indexPath, other);
			assert.equal(item.warning, undefined);
			assert.equal(item.batches[0]?.toolCallId, batch.toolCallId);
		}
	}

	// 三个路径都需登记版本，缺失的工作区索引用空标记表示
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
