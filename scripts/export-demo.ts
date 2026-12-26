import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Workspace } from "../packages/engine/workspace.js";
import type { IInstallation } from "../packages/engine/process.js";
import { snapshotSchema, type IRelated, type ISessionRow } from "../packages/engine/protocol.js";
import { tokenIndexes } from "../packages/engine/token-index.js";
import { isTaaDemo, taaExcerpt } from "../apps/workbench/demo-scene.js";
import type { IDemoManifest, IPublicSnapshot } from "../apps/workbench/static/protocol.js";

/** 本次构建内已完成解析的私有工作区快照 */
type TCached = NonNullable<ReturnType<Workspace["get"]>>;

/** 公开入口与只存在于构建进程的来源快照 */
interface ISource {
	/** 去掉临时目录身份后的会话 */
	session: ISessionRow;

	/** 原始索引，仅用于读取经过宿主遮盖的列和核对关联 */
	cached: TCached;

	/** 导出完成后补齐文件摘要 */
	snapshot: IPublicSnapshot;
}

/**
 * 为公开入口和不可变快照生成与临时路径无关的标识
 * @param parts 能唯一识别会话或一版数据的合成字段
 */
function key(...parts: string[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

/**
 * 防止配置目录、临时路径和源码目录以原文或转义形式混入公开资源
 * @param bytes 内存中的公开数据库或清单
 */
function checkPaths(bytes: Buffer) {
	const text = bytes.toString("utf8").toLowerCase().replaceAll("\\", "/").replace(/\/{2,}/g, "/");
	for (const base of [homedir(), tmpdir(), process.cwd()]) {
		const path = base.toLowerCase().replaceAll("\\", "/").replace(/\/+$/, "");
		if (path) assert.ok(!text.includes(path + "/"), "公开演示包含本机目录");
	}
	assert.ok(!text.includes("agent-insights-demo-"), "公开演示包含临时数据根");
}

/**
 * 仅从构建产物提供的生成器创建工作区，不接受外部来源、用户配置或历史缓存
 * @param consume 对已完成发现和关联解析的工作区执行导出或一致性检查
 */
export async function withDemo<T>(consume: (workspace: Workspace, sources: ISource[]) => Promise<T>) {
	const base = new URL("../dist/", import.meta.url);
	const { demoSources } = await import(new URL("demo.mjs", base).href);
	const configs: IInstallation[] = demoSources(fileURLToPath(base));
	const workspace = new Workspace(configs, new URL("worker.mjs", base));
	try {
		// 所有来源就绪后保留可跳转的 UED 会话，窗口诊断没有对应的教学入口
		while (workspace.busy()) await setTimeout(10);
		const { sessions, plugins } = workspace.list();
		assert.ok(plugins.every(p => p.status === "ready" && !p.message), "演示来源未完整载入");
		assert.equal(sessions.filter(s => !s.diagnostic).length, 12, "演示主会话数量异常");
		const sources: ISource[] = [];
		for (const row of sessions) {
			if (row.diagnostic && row.diagnostic !== "session") continue;

			// 合成会话各有一个独立入口，增加新分支时须为分支指定稳定身份
			assert.equal(row.entries.length, 1, row.title + " 的入口不唯一");
			const item = row.entries[0]!;
			const snap = await workspace.open(item.id);
			const cached = workspace.get(snap.id)!;
			const entry = key(row.plugin, row.id);
			const session = { ...row, entries: [{ ...item, id: entry }], preferred: entry };
			// 构建机器上的资源采样不属于公开样本
			const snapshot = { ...snap, entry, id: key(String(snapshotSchema), entry, cached.version), digest: "", metrics: undefined };
			sources.push({ session, snapshot, cached });
		}

		// 先调度全部分析，再检查完成状态，避免只导出可见的一侧
		assert.equal(new Set(sources.map(s => s.snapshot.entry)).size, sources.length, "公开入口重复");
		for (const { cached } of sources) workspace.summary(cached);
		while (workspace.busy()) await setTimeout(10);
		for (const { cached } of sources) assert.ok(!workspace.summary(cached).pending, "会话分析尚未完成");
		return await consume(workspace, sources);
	} finally {
		workspace.close();
	}
}

/**
 * 以教学内容定位唯一的候选项，阻止有歧义的场景上线
 * @param scene 教程场景名，如 `taa-read`
 * @param items 已按业务条件过滤的候选项
 */
function unique<T>(scene: string, items: T[]): T {
	assert.equal(items.length, 1, scene + " 匹配了 " + items.length + " 项，预期唯一");
	return items[0]!;
}

/**
 * 用真实组合搜索和文件读取条件确定示例起点，行号变化后重新定位
 * @param sources 同批次所有入口
 */
async function scenes(sources: ISource[]) {
	const taa = unique("taa-search / taa-read", sources.filter(s => isTaaDemo(s.session)));
	const { store } = taa.cached;
	const entry = taa.snapshot.entry;
	// 默认视窗与本机演示同源，保留全会话参与搜索和原始活动定位
	const rows = (await store.page("", 0, taa.snapshot.count)).items;
	const excerpt = taaExcerpt(rows);
	assert.ok(excerpt, "TAA 演示缺少唯一的读取及完整的诊断、修复两轮");
	const [start, end] = excerpt.window;
	const target = { entry, window: excerpt.window };

	const result = await store.page("command:python3 output:-320", 0, 3);
	assert.equal(result.total, 2, "taa-search 应命中同一次调用的请求与结果");
	const hit = unique("taa-search", result.items.filter(r => r.kind === "tool.result" && r.hits?.some(h => h.role === "receipt")));
	const operation = hit.hits!.find(h => h.role === "receipt")!.operation;
	assert.ok(result.items.every(r => r.hits?.some(h => h.operation === operation)), "taa-search 请求与回执不匹配");

	// 教学入口依据同一个投影中的结构化动作和请求状态定位，按原始输入核对合成样本的行号与上限
	const projection = store.projection()!;
	const compaction = unique("taa-compaction", projection.trace.entities.filter(row => row.kind === "compaction"));
	const calls = projection.trace.entities.flatMap(row => row.facts?.flatMap(fact => {
		if (fact.role !== "invocation") return [];
		const request = projection.requests.get(projection.graph.canonical.get(fact.id)!);
		return [{ id: row.id, sequence: row.sequence, action: fact.action, outcome: request?.outcome }];
	}) ?? []);
	const read = unique("taa-read", calls.filter(r => {
		if (r.action?.kind !== "file.read" || r.outcome !== "success") return false;
		const input = JSON.parse(r.action.input!);
		return input.file_path === "/workspace/Renderer/src/TAAHistory.hlsli" && input.offset === 1 && input.limit === 80;
	}));
	assert.equal(read.id, excerpt.entity, "TAA 本机读取与静态教学起点不一致");

	// 分清同一命令的两次执行，主页链接分别落在修改前的失败与修改后的复测
	const edit = unique("taa-edit", calls.filter(r => r.action?.kind === "file.edit" && r.outcome === "success"));
	const tests = calls.filter(r => r.action?.kind === "command.run" && r.action.command?.raw.includes("ctest"));
	const failure = unique("taa-failure", tests.filter(r => r.outcome === "failed"));
	const success = unique("taa-success", tests.filter(r => r.outcome === "success"));
	assert.equal(failure.action?.command?.raw, success.action?.command?.raw, "taa-success 复测命令不一致");
	assert.ok(failure.sequence < compaction.sequence && compaction.sequence < edit.sequence && edit.sequence < success.sequence,
		"taa-compaction 应落在首次失败与编辑之间，随后才复测");
	const targets = {
		"taa-search": { ...target, entity: hit.id }, "taa-read": { ...target, entity: read.id },
		"taa-compaction": { ...target, entity: compaction.id },
		"taa-edit": { ...target, entity: edit.id }, "taa-failure": { ...target, entity: failure.id }, "taa-success": { ...target, entity: success.id }
	};
	for (const [scene, { entity }] of Object.entries(targets)) {
		const at = rows.find(row => row.id === entity)?.start;
		assert.ok(at !== undefined && at >= start && at <= end, scene + " 不在 TAA 默认视窗内");
	}
	return targets;
}

/**
 * 从白名单列新建公开库，私有查找表和未分配页不会从临时库复制
 * @param workspace 用于核对宿主观察与原生活动的工作区
 * @param source 要写入的单个入口
 * @param byEntry 从本机运行时入口到本次公开版本的映射
 */
export function publicDatabase(workspace: Workspace, source: ISource, byEntry: Map<string, ISource>) {
	const { cached } = source;
	const path = cached.file + ".public";
	const db = new DatabaseSync(path);
	try {
		db.prepare("ATTACH DATABASE ? AS source").run(cached.file);
		assert.equal(db.prepare("PRAGMA source.user_version").get()?.user_version, snapshotSchema, "不支持的演示索引版本");
		db.exec(`BEGIN;
			PRAGMA user_version=${snapshotSchema};
			CREATE TABLE activity AS SELECT n,id,json_remove(brief,'$.scope.origin') AS brief,json_remove(full,'$.scope.origin') AS full,
				search,actor,clock,kind,start,end FROM source.activity ORDER BY n;
			CREATE UNIQUE INDEX by_number ON activity(n);
			CREATE UNIQUE INDEX by_id ON activity(id);
			CREATE INDEX intervals ON activity(clock,end,start) WHERE end IS NOT NULL;
			CREATE INDEX states ON activity(clock,n) WHERE kind IN ('permission','model','context','compaction','file');
			CREATE TABLE revision AS SELECT id,body FROM source.revision;
			CREATE TABLE file_state AS SELECT artifact,n,summary FROM source.file_state ORDER BY rowid;
			CREATE UNIQUE INDEX by_artifact ON file_state(artifact,n);
			CREATE TABLE usage AS SELECT n,summary FROM source.usage ORDER BY rowid;
			CREATE INDEX usage_by_event ON usage(n);
			CREATE TABLE reading AS SELECT n,json_remove(body,'$.scope.origin') AS body FROM source.reading ORDER BY n;
			CREATE UNIQUE INDEX by_reading ON reading(n);
			CREATE TABLE points AS SELECT n,seq,clock,start,end,issue,failed,history,actor FROM source.points ORDER BY n;
			CREATE TABLE timeline_points AS SELECT n,clock,start,end FROM source.timeline_points ORDER BY rowid;
			CREATE TABLE token_ranges AS SELECT history,actor,clock,start,end,body FROM source.token_ranges ORDER BY rowid;
			CREATE TABLE token_usage AS SELECT history,actor,clock,at,n,total,input,output,cached,created,main,child,
				childInput,childOutput,restart,prefix FROM source.token_usage ORDER BY rowid;
			CREATE TABLE token_contexts AS SELECT history,actor,clock,stream,at,n,segment,value,body FROM source.token_contexts ORDER BY rowid;
			CREATE TABLE token_compactions AS SELECT history,actor,clock,start,end,n,body FROM source.token_compactions ORDER BY rowid;
			${tokenIndexes}
			CREATE TABLE edges AS SELECT n,src,dst,body FROM source.edges ORDER BY n;
			CREATE TABLE compact AS SELECT body FROM source.compact;
			CREATE TABLE overview(body TEXT);
			CREATE TABLE related(id TEXT PRIMARY KEY,body TEXT);`);

		// 从已验证的投影恢复统计与检索。保留规范事实、端点与原顺序，排除私有来源索引、原生身份和跨入口引用
		db.exec(`CREATE TABLE endpoints_v2 AS SELECT n,entity,op,body FROM source.endpoints_v2 ORDER BY n;
			CREATE INDEX by_entity ON endpoints_v2(entity,op);
			CREATE INDEX by_op ON endpoints_v2(op);
			CREATE TABLE snapshot_v2(id TEXT PRIMARY KEY, schema INTEGER, source TEXT);
			CREATE TABLE records_v2(collection TEXT, n INTEGER, body TEXT, PRIMARY KEY(collection,n)) WITHOUT ROWID;
			CREATE TABLE search_v2(n INTEGER PRIMARY KEY,body TEXT);`);
		const header = db.prepare("SELECT schema,source FROM source.snapshot_v2").get();
		assert.equal(header?.schema, snapshotSchema);
		db.prepare("INSERT INTO snapshot_v2 VALUES(?,?,?)").run(source.snapshot.id, snapshotSchema, String(header!.source));
		const add = db.prepare("INSERT INTO records_v2 VALUES(?,?,?)");
		const entries = db.prepare(`SELECT collection,n,body FROM source.records_v2 WHERE collection IN
			('actors','artifacts','carriers','facts','graph.revisions','graph.measurements','graph.diagnostics',
			'links','operations','identities','issues','unresolved') ORDER BY collection,n`);
		for (const row of entries.iterate()) {
			const record = JSON.parse(String(row.body));
			if (row.collection === "carriers") {
				delete record.keys;
				delete record.scope.origin;
				for (const fact of record.facts ?? []) delete fact.identity;
			}
			if (row.collection === "facts") delete record.identity;
			if (row.collection === "unresolved") delete record.key;
			add.run(String(row.collection), Number(row.n), JSON.stringify(record));
		}
		const addDocument = db.prepare("INSERT INTO search_v2 VALUES(?,?)");
		for (const row of db.prepare("SELECT n,body FROM source.search_v2 ORDER BY n").iterate()) {
			// 检索沿用发布时已证明的历史归属，原生身份与跨入口查找键不参与匹配
			const document = JSON.parse(String(row.body));
			for (const item of document.rows) {
				delete item.fact.identity;
				delete item.entity.scope.origin;
			}
			addDocument.run(Number(row.n), JSON.stringify(document));
		}

		db.prepare("INSERT INTO overview VALUES(?)").run(JSON.stringify(workspace.summary(cached)));

		// 预先核实双向跳转，目标正文随当前入口加载，只有实际跳转时才下载另一份库
		const insert = db.prepare("INSERT INTO related VALUES(?,?)");
		for (const row of db.prepare("SELECT id FROM activity ORDER BY n").iterate()) {
			const id = String(row.id);
			if (!cached.store.keys(id).length) continue;
			const detail = workspace.inspect(cached, id, false);
			assert.ok(detail && !detail.pending && !detail.notice, "关联目标尚未核实 " + id);
			if (!detail.related.length) continue;
			const related = detail.related.map((peer): IRelated => {
				const target = byEntry.get(peer.entry);
				assert.ok(target && target.cached.snap.id === peer.snapshot, "缺少关联入口 " + id);
				return { ...peer, entry: target.snapshot.entry, snapshot: target.snapshot.id };
			});
			insert.run(id, JSON.stringify(related));
		}
		db.exec("COMMIT");
	} finally {
		db.close();
	}
	return readFileSync(path);
}

/**
 * 为每段合成会话写入一个公开文件，最后写入引用这些文件的站点清单
 * @param directory 网站构建目录中的数据目录，如 `apps/site/dist/demo/data`
 */
export async function exportDemo(directory: string) {
	return withDemo(async (workspace, sources) => {
		const manifest: IDemoManifest = {
			schema: snapshotSchema,
			catalog: { sessions: sources.map(s => s.session), plugins: workspace.list().plugins },
			snapshots: sources.map(s => s.snapshot),
			scenes: await scenes(sources)
		};
		const byEntry = new Map(sources.map(s => [s.cached.snap.entry, s]));
		mkdirSync(directory, { recursive: true });
		for (const source of sources) {
			const bytes = publicDatabase(workspace, source, byEntry);
			checkPaths(bytes);

			// 最终字节决定缓存地址，双向关联使用预先分配的快照标识，避免双方摘要互相依赖
			source.snapshot.digest = createHash("sha256").update(bytes).digest("hex");
			writeFileSync(join(directory, source.snapshot.digest + ".sqlite"), bytes);
		}
		const content = Buffer.from(JSON.stringify(manifest));
		checkPaths(content);
		writeFileSync(join(directory, "manifest.json"), content);
		return manifest;
	});
}

if (import.meta.main) {
	assert.ok(process.argv[2], "缺少站点数据目录");
	await exportDemo(process.argv[2]);
}
