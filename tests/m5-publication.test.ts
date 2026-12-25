import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readPluginV2 } from "@agent-insights/testing";
import { compactLines } from "../apps/workbench/chat-lines.js";
import { publishV2 } from "../packages/engine/snapshot-v2.js";
import { IndexStore } from "../packages/engine/index-store.js";
import claude from "../plugins/claude-code/index.js";
import codex from "../plugins/codex/index.js";
import copilot from "../plugins/copilot/index.js";
import { claudeReadFiles } from "./fixtures/m0/claude.js";
import { codexMessages, codexRead } from "./fixtures/m0/codex.js";
import { copilotFiles } from "./fixtures/m0/copilot.js";

// 给同一会话补充明确的配置记录，普通发言和思考本身都不是辅助标志
const settings = Object.fromEntries(Object.entries(codexMessages).map(([key, body]) => [key, body +
	JSON.stringify({ type: "turn_context", payload: { model: "sample" }, ordinal: body.trimEnd().split("\n").length }) + "\n"]));

for (const [source, files] of [[claude, claudeReadFiles()], [codex, settings], [copilot, copilotFiles()]] as const) {
	test("M5 " + source.id + " 正式入口的辅助记录经快照发布后可折叠、展开、按 ID 揭示", async t => {
		const root = mkdtempSync(join(tmpdir(), "ainsights-m5-aux-"));
		t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
		for (const [path, data] of Object.entries(files)) {
			const file = join(root, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, data);
		}
		const { trace } = await readPluginV2(source, root);
		assert.ok(trace);
		const path = join(root, "published.sqlite");
		publishV2(path, "v3", source, trace, []);
		const index = new IndexStore(path);
		try {
			const rows = (await index.page("", 0, 100)).items;
			const { items } = compactLines(rows, new Set(), new Set());
			const group = items.find(item => "auxiliary" in item);
			assert.ok(group && "auxiliary" in group && !group.open);
			const target = group.auxiliary[0]!;
			assert.ok(trace.entities.some(item => item.id === target.id && item.auxiliary === target.auxiliaryKind));
			assert.ok(!items.includes(target));
			assert.ok(compactLines(rows, new Set([group.id]), new Set()).items.includes(target));
			assert.ok(compactLines(rows, new Set(), new Set(), undefined, target.id).items.includes(target));
			assert.ok(compactLines(rows, new Set(), new Set([target.id])).items.includes(target));
		} finally {
			index.close();
		}
	});
}

test("M5 G15 结构检索保留静态步骤、过滤模式与作用端，回查不到虚构的执行或效果", async t => {
	const root = mkdtempSync(join(tmpdir(), "ainsights-m5-query-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
	for (const [path, data] of Object.entries(codexRead)) {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, data.replaceAll("Get-Content -Raw src/demo.ts", "rg -n token src && pnpm test"));
	}
	const { trace } = await readPluginV2(codex, root);
	assert.ok(trace);
	const path = join(root, "published.sqlite");
	publishV2(path, "v3", codex, trace, []);
	const index = new IndexStore(path);
	try {
		const page = await index.page("step:test pattern:token file:src role:invocation", 0, 10);
		assert.equal(page.total, 1);
		assert.equal(page.items[0]?.hits?.[0]?.matches.find(m => m.field === "file")?.basis, "static");
		assert.equal((await index.page("step:test role:execution", 0, 10)).total, 1);
		assert.equal((await index.page("effect:read", 0, 10)).total, 0);
	} finally {
		index.close();
	}
});
