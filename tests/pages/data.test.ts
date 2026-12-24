import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DemoReader } from "../../apps/workbench/static/reader.js";
import type { IDemoManifest } from "../../apps/workbench/static/protocol.js";
import { withDemo } from "../../scripts/export-demo.js";

const directory = "apps/site/dist/demo/data";

/**
 * 从已构建的网站读取对外发布的清单
 * @param folder 清单及各会话数据库所在目录
 */
function manifest(folder: string): IDemoManifest {
	return JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
}

test("公开数据仅包含合成会话，换目录后仍可复用教学链接", t => {
	// 在另一临时根内放置带标记的个人会话，检查配置路径、文件和索引均未被使用
	const root = mkdtempSync(join(tmpdir(), "pages-rebuild-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const marker = "PRIVATE_MARKER_DO_NOT_EXPORT";
	const home = join(root, marker);
	const project = join(home, "projects", "D--private");
	const id = "123e4567-e89b-42d3-a456-426614174002";
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, id + ".jsonl"), JSON.stringify({ sessionId: id, type: "user", uuid: "q", message: { content: marker } }) + "\n");
	const exported = join(root, "public");
	execFileSync(process.execPath, ["--import", "tsx", "scripts/export-demo.ts", exported], {
		env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root, CLAUDE_CONFIG_DIR: home, CODEX_HOME: home,
			AGENT_INSIGHTS_HOME: home, VSCODE_USER_HOME: home, COPILOT_HOME: home, UED_HOME: home }
	});

	// 同一教学链接在新目录中仍指向相同活动，隐藏的宿主记录可供双向跳转
	const first = manifest(directory);
	const second = manifest(exported);
	assert.deepEqual(first.scenes, second.scenes);
	assert.equal(first.catalog.sessions.filter(row => !row.diagnostic).length, 12);
	assert.equal(first.catalog.sessions.filter(row => row.plugin === "ued" && row.diagnostic === "session").length, 2);
	assert.deepEqual(first.snapshots.map(row => row.entry).sort(), second.snapshots.map(row => row.entry).sort());

	for (const folder of [directory, exported]) {
		const data = manifest(folder);
		const names = data.snapshots.map(snapshot => snapshot.digest + ".sqlite");
		assert.deepEqual(readdirSync(folder).sort(), ["manifest.json", ...names].sort());
		assert.ok(!JSON.stringify(data).includes(marker));
		for (const snapshot of data.snapshots) {
			// 请求地址必须由最终文件内容决定，关联变化后旧文件不能冒充新快照
			const path = join(folder, snapshot.digest + ".sqlite");
			const bytes = readFileSync(path);
			assert.equal(createHash("sha256").update(bytes).digest("hex"), snapshot.digest);
			assert.ok(!bytes.includes(marker) && !bytes.includes("agent-insights-demo-"));

			// 检查实际库表而非前端可见字段，禁止将原始临时缓存和查找键直接发布
			const db = new DatabaseSync(path, { readOnly: true });
			try {
				const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name);
				assert.deepEqual(names, ["activity", "file_state", "overview", "related", "revision", "usage"]);
				for (const scene of Object.values(first.scenes).filter(s => s.entry === snapshot.entry)) {
					assert.ok(db.prepare("SELECT 1 FROM activity WHERE id=?").get(scene.entity));
				}
			} finally {
				db.close();
			}
		}
	}
});

test("浏览器 WASM 查询与工作台正式解析的顺序、片段、文件、前后状态及关联一致", async () => {
	const published = manifest(directory);
	await withDemo(async (workspace, sources) => {
		const byEntry = new Map(sources.map(s => [s.cached.snap.entry, s.snapshot.entry]));
		for (const { cached, snapshot } of sources) {
			const snap = published.snapshots.find(row => row.entry === snapshot.entry);
			assert.ok(snap);
			const bytes = readFileSync(join(directory, snap.digest + ".sqlite"));
			const reader = await DemoReader.open(new Uint8Array(bytes));

			try {
				// 逐条核对 12 段会话及宿主记录，第二次解析的私有快照键按公开入口重新匹配
				const summary = workspace.summary(cached);
				assert.equal(summary.pending, false);
				assert.deepEqual(reader.summary(), summary);
				for (const version of summary.revisions) assert.deepEqual(reader.revision(version.id), cached.store.revision(version.id));
				const rows = await cached.store.page("", 0, snap.count);
				assert.deepEqual(await reader.page("", 0, snap.count), rows);
				assert.equal(rows.total, snap.count);
				for (const row of rows.items) {
					const local = workspace.inspect(cached, row.id, false)!;
					assert.equal(local.pending, false);
					local.related = local.related.map(peer => {
						const target = published.snapshots.find(item => item.entry === byEntry.get(peer.entry))!;
						return { ...peer, entry: target.entry, snapshot: target.id };
					});
					assert.deepEqual(reader.inspect(row.id, false), local, row.id);
					assert.deepEqual(reader.state(local.entity, true), cached.store.state(local.entity, true), row.id);
				}

				// 组合查询跨页时双方指向回执，其他调用的输入不能与该回执拼成一次命中
				if (snap.entry !== published.scenes["taa-read"]!.entry) continue;
				const pair = "command:python3 output:-320";
				for (const q of ["command:python3", "output:-320", pair, "command:ctest output:-320", "status:failed", 'output:"Errors while running CTest"',
					"status:success command:ctest", "duration:>2s", "input:TAAHistory.hlsli", "PrevViewSize", "Bash", "L4[0]"]) {
					for (const offset of [0, 1]) {
						assert.deepEqual(await reader.page(q, offset, 1), await cached.store.page(q, offset, 1), q);
					}
				}
				const found = await reader.page(pair, 0, 2);
				assert.equal(found.total, 2);
				assert.ok(found.items.every(r => r.match?.target === published.scenes["taa-search"]!.entity));
				assert.equal((await reader.page("command:ctest output:-320", 0, 10)).total, 0);
				const tail = await reader.page('output:"Errors while running CTest"', 0, 1);
				assert.match(tail.items[0]!.match!.text!, /Errors while running CTest/);
				const read = reader.inspect(published.scenes["taa-read"]!.entity, false)!;
				assert.ok(read.related.some(peer => peer.agent === "UED" && peer.confidence === "confirmed"));
			} finally {
				reader.close();
			}
		}
	});
});
