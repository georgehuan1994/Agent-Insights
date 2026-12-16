import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import test, { after } from "node:test";
import { ESLint } from "eslint";
import ts from "typescript";
import config from "../eslint.config.js";
import { entries, integration } from "./imports.js";

const directories = ["shared", "codex", "claude", "ued", "replay", "web"];
const rule = "import/no-restricted-paths";

// 解析器需要真实的目标文件。在独立目录补齐嵌套路径，保留项目中的文件布局
const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "insights-eslint-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const src = join(cwd, "src");
for (const file of [
	...readdirSync("src", { recursive: true }).filter(file => /\.(ts|mjs)$/.test(file)),
	...directories.map(dir => dir + "/nested/data.ts"),
	"shared/node/fixture.ts", "shared-extra/a.ts", "claude/deep/b.ts", "web/server/nested/data.ts",
]) {
	const path = join(src, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "export {};\n");
}

// 复用真实配置，仅将规则的基准目录指向测试样本
const eslint = new ESLint({
	cwd, overrideConfigFile: true,
	overrideConfig: config.map(item => {
		const setting = item.rules?.[rule];
		if (!setting) return item;
		return { ...item, rules: { ...item.rules, [rule]: ["error", { ...setting[1], basePath: src }] } };
	}),
});

async function verify(filePath, code, expected) {
	const [result] = await eslint.lintText(code, { filePath: "src/" + filePath });
	const errors = result.messages.filter(message => message.ruleId !== "@typescript-eslint/no-unused-vars");
	const detail = filePath + " " + code + "\n" + errors.map(message => message.ruleId + " " + message.message).join("\n");
	assert.ok(errors.every(message => message.ruleId && !message.fatal && !message.message.startsWith("Resolve error")), detail);
	if (!expected) assert.equal(errors.length, 0, detail);
	else assert.ok(errors.some(message => message.ruleId === expected && message.severity === 2), detail);
}

test("六个分区的普通文件和嵌套目录遵循相同的依赖方向", async () => {
	for (const from of directories) {
		for (const to of directories) {
			const permitted = from === to || to === "shared" || (from === "web" && to === "replay");
			await verify(from + "/nested/use.ts", 'import type { T } from "../../' + to + '/nested/data.js"', permitted ? undefined : rule);
		}
	}
});

test("公共模块不可反向引用，浏览器与 Node 依赖隔离", async () => {
	for (const [file, code, expected = rule] of [
		["shared/catalog.ts", 'import { readCatalog } from "../codex/catalog.js"'],
		["shared/provider.ts", 'import { providers } from "../web/client/providers.js"'],
		["shared/privacy.ts", 'import { readFileSync } from "node:fs"', "import/no-nodejs-modules"],
		["shared/node/errors.ts", 'import { readSnapshot } from "../../codex/rollout.js"'],
		["claude/source.ts", 'import { sourceStamp } from "../codex/source.js"'],
		["shared/replay.ts", 'export * from "../web/protocol.js"'],
		["claude/catalog.ts", 'import { readCatalog } from "../codex/catalog.js"'],
		["ued/catalog.ts", 'import { readCatalog } from "../codex/catalog.js"'],
		["claude/events.ts", 'import { buildReplay } from "../codex/replay.js"'],
		["shared/node/source.ts", 'import { scanClaude } from "../../claude/source.js"'],
		["shared/fields.ts", 'import "./node/errors.js"'],
		["shared/node/read.ts", 'import { value } from "./fixture.js"', "no-restricted-imports"],
		["shared/locator.ts", 'import type { Stats } from "node:fs"', "import/no-nodejs-modules"],
		["web/client/app.ts", 'import "./Library.js"', "import/no-unresolved"],
		["shared/fields.ts", 'process.getBuiltinModule("node:fs")', "no-restricted-globals"],
		["shared/deep/x.ts", 'import "../../shared-extra/a.js"'],
		["codex/deep/a.ts", 'import "../../claude/deep/b.js"'],
		["replay/view.ts", 'await import("node:fs/promises")', "import/no-nodejs-modules"],
		["replay/client.ts", 'import { buildReplay } from "../codex/replay.js"'],
		["codex/replay.ts", 'import { mount } from "../replay/client.js"'],
		["replay/stream.ts", 'import { mark } from "../web/client/library.js"'],
		["replay/format.ts", 'import "../shared/node/source.js"'],
		["web/server/assets.ts", 'import "../../ued/fixture.js"'],
		["codex/source.ts", 'import "./source.test.js"', "no-restricted-imports"],
	]) await verify(file, code, expected);
});

test("Web 客户端与服务端只能共用 HTTP 契约和公共纯模块", async () => {
	for (const [file, code, expected = rule] of [
		["web/client/app.ts", 'import { build } from "esbuild"', "no-restricted-imports"],
		["web/client/app.ts", 'import { ReplayCache } from "../server/cache.js"'],
		["web/client/library.ts", 'import "../../replay/build.js"'],
		["web/client/providers.ts", 'export { createApp } from "../server/index.js"'],
		["web/client/providers.ts", 'import { mark } from "./library.js"'],
		["web/client/ui/helpers.ts", 'import { resolve } from "path"', "import/no-nodejs-modules"],
		["web/client/ui/helpers.ts", 'import type { T } from "../../server/nested/data.js"'],
		["web/client/app.ts", 'import { ReadFailure } from "../../shared/node/errors.js"'],
		["web/server/index.ts", 'import { providers } from "../client/providers.js"'],
		["web/server/assets.ts", 'await import("../client/app.js")'],
		["web/server/nested/data.ts", 'import { mount } from "../../../replay/client.js"'],
		["web/protocol.ts", 'import { providers } from "./client/providers.js"'],
		["web/protocol.ts", 'import type { TQuery } from "./server/worker.js"'],
		["web/protocol.ts", 'import { ReadFailure } from "../shared/node/errors.js"'],
		["web/browser.test.ts", 'import { ReplayCache } from "./server/cache.js"'],
	]) await verify(file, code, expected);

	for (const [file, code] of [
		["web/client/app.ts", 'import type { TDirectory } from "../protocol.js"'],
		["web/server/codex.ts", 'import type { ICodexDirectory } from "../protocol.js"'],
		["web/protocol.ts", 'import type { TProvider } from "../shared/provider.js"'],
		["web/client/app.ts", 'import { providers } from "./providers.js"'],
		["web/browser.test.ts", 'import { createApp } from "./server/index.js"'],
		["web/contracts.test.ts", 'import type { TQuery } from "./server/worker.js"'],
	]) await verify(file, code);
});

test("服务入口组合三个产品，各分支只读取本产品的目录并复用快照查询", async () => {
	for (const [file, code, expected = rule] of [
		["web/server/index.ts", 'import { readCatalog } from "../../codex/catalog.js"'],
		["web/server/index.ts", 'import { createCodexApi, readCatalog } from "./codex.js"', "no-restricted-imports"],
		["web/server/claude.ts", 'import { readCatalog } from "../../codex/catalog.js"'],
		["web/server/codex.ts", 'import { createUedApi } from "./ued.js"'],
		["web/server/ued.ts", 'import { HostDirectory } from "../../ued/catalog.js"', "no-restricted-imports"],
		["web/server/codex.ts", 'import { ReplayCache } from "./cache.js"', "no-restricted-imports"],
		["web/server/claude.ts", 'import * as snapshot from "./snapshot.js"', "no-restricted-imports"],
		["web/server/ued.ts", 'export { querySnapshot } from "./snapshot.js"', "no-restricted-syntax"],
		["web/server/snapshot.ts", 'import { createClaudeApi } from "./claude.js"'],
	]) await verify(file, code, expected);

	for (const [file, code] of [
		["web/server/index.ts", 'import { createCodexApi } from "./codex.js"'],
		["web/server/index.ts", 'import { createClaudeApi } from "./claude.js"'],
		["web/server/index.ts", 'import { createUedApi } from "./ued.js"'],
		["web/server/index.ts", 'import { HostDirectory } from "../../ued/catalog.js"'],
		["web/server/codex.ts", 'import { readCatalog } from "../../codex/catalog.js"'],
		["web/server/claude.ts", 'import { readClaudeCatalog } from "../../claude/catalog.js"'],
		["web/server/ued.ts", 'import type { HostDirectory } from "../../ued/catalog.js"'],
		["web/server/snapshot.ts", 'import type { ReplayCache } from "./cache.js"'],
	]) await verify(file, code);

	for (const provider of ["codex", "claude", "ued"]) {
		await verify("web/server/" + provider + ".ts", 'import { querySnapshot } from "./snapshot.js"');
		await verify("web/server/" + provider + ".ts", 'import type { ReplayCache } from "./cache.js"');
	}
});

test("产品内部类型不能跨目录传播，受限入口只能由指定文件引用获准的符号", async () => {
	for (const [file, code, expected = rule] of [
		["claude/events.ts", 'import type { TEvidence as Raw } from "../codex/rollout.js"'],
		["claude/source.ts", 'import { ReadFailure, type TEvidence } from "../codex/rollout.js"'],
		["claude/source.ts", 'import type { TEvidence } from "../codex/./rollout.js"', "no-restricted-imports"],
		["claude/events.ts", 'await import("../codex/rollout.js")'],
		["ued/native.ts", 'import type { ISegment } from "../codex/reconstruct.js"'],
		["codex/relations.ts", 'import type { ISegment } from "../ued/protocol.js"'],
		["web/server/index.ts", 'import type { TEvidence } from "../../codex/rollout.js"'],
		["web/server/cache.ts", 'import type { ISnapshot } from "../../codex/rollout.js"'],
		["web/server/worker.ts", 'import { createApp } from "./index.js"'],
		["web/server/index.ts", 'import type { TWorkerLoaded } from "./worker.js"'],
		["ued/native.ts", 'import { buildReplay, type TEvidence } from "../codex/replay.js"', "no-restricted-imports"],
		["replay/build.ts", 'export { buildReplay } from "../codex/replay.js"', "no-restricted-syntax"],
		["ued/observations.ts", 'import * as ui from "../web/client/providers.js"'],
		["ued/replay.ts", 'import { providers } from "../web/client/providers.js"'],
		["ued/native.ts", 'import { loadSession } from "../codex/source.js"', "no-restricted-imports"],
		["claude/source.test.ts", 'import type { TEvidence } from "../codex/rollout.js"'],
	]) await verify(file, code, expected);
});

test("嵌套路径、动态导入、类型查询与 Worker 入口使用同一依赖规则", async () => {
	for (const [file, code, expected = rule] of [
		["codex/nested/a.ts", 'import "../../ued/../claude/source.js"'],
		["claude/events.ts", 'type T = import("../codex/rollout.js").TEvidence', "@typescript-eslint/consistent-type-imports"],
		["claude/events.ts", 'import raw = require("../codex/rollout.js")', "@typescript-eslint/no-require-imports"],
		["claude/events.ts", 'require("../codex/rollout.js")', "@typescript-eslint/no-require-imports"],
		["ued/observations.ts", 'await import("../web/client/providers.js")'],
		["ued/indexer.mjs", 'await tsImport("../web/server/index.ts", import.meta.url)', "no-restricted-syntax"],
		["web/server/worker-entry.mjs", 'await tsImport("../../replay/build.ts", import.meta.url)', "no-restricted-syntax"],
		["ued/catalog.ts", 'new Worker(new URL("../web/server/worker-entry.mjs", import.meta.url))', "no-restricted-syntax"],
		["web/server/index.ts", 'import "./worker-entry.mjs"'],
		["ued/catalog.ts", 'import "./indexer.mjs"'],
		["ued/catalog.ts", 'import { Worker as Thread } from "node:worker_threads"', "no-restricted-syntax"],
		["ued/indexer.mjs", 'import { tsImport as load } from "tsx/esm/api"', "no-restricted-syntax"],
		["web/server/cache.ts", 'import * as threads from "node:worker_threads"', "no-restricted-imports"],
	]) await verify(file, code, expected);
	await verify("shared/fields.ts", "await import(path)", "no-restricted-syntax");
	await verify("ued/catalog.ts", 'new Worker("./src/web/server/worker-entry.mjs")', "no-restricted-syntax");
});

test("允许同模块引用、共享数据、原生核验、离线构建和集成测试", async () => {
	for (const [file, code] of [
		["codex/relations.ts", 'import type { TEvidence } from "./rollout.js"'],
		["ued/protocol.ts", 'interface ISegment { active: boolean }'],
		["shared/catalog.ts", 'import type { TProvider } from "./provider.js"'],
		["ued/observations.ts", 'import { providerRoutes } from "../shared/provider.js"'],
		["replay/view.ts", 'import { matchProvider } from "../shared/provider.js"'],
		["web/server/index.ts", 'import { ReadFailure } from "../../shared/node/errors.js"'],
		["shared/node/source.ts", 'import { lstatSync } from "node:fs"'],
		["claude/source.ts", 'import { ReadFailure } from "../shared/node/errors.js"'],
		["ued/native.ts", 'import { scanRollouts, type ISourceFile } from "../codex/source.js"'],
		["codex/replay.ts", 'import type { TEvidence } from "./rollout.js"'],
		["ued/native.ts", 'import { buildReplay } from "../codex/replay.js"'],
		["web/server/worker.ts", 'import { buildReplay } from "../../codex/replay.js"'],
		["replay/build.ts", 'import { buildReplay } from "../codex/replay.js"'],
		["web/server/cache.ts", 'new Worker(new URL("./worker-entry.mjs", import.meta.url))'],
		["web/server/worker-entry.mjs", 'await tsImport("./worker.ts", import.meta.url)'],
		["ued/indexer.mjs", 'await tsImport("./catalog.ts", import.meta.url)'],
		["replay/build.ts", 'import { loadSession } from "../codex/source.js"'],
		["web/client/app.ts", 'import { mount } from "../../replay/client.js"'],
		["web/server/cache.ts", 'import type { TQuery } from "./worker.js"'],
		["claude/server.test.ts", 'import { createApp } from "../web/server/index.js"'],
		["web/browser.test.ts", 'import { sampleHost } from "../ued/fixture.js"'],
	]) await verify(file, code);
});

test("业务和集成测试入口清单只授权实际使用的导入", () => {
	for (const [callers, target, ...names] of [...entries, ...integration]) {
		for (const from of callers) {
			const file = new URL("../src/" + from + ".ts", import.meta.url);
			const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
			const used = new Set();
			for (const node of source.statements) {
				if (!ts.isImportDeclaration(node)) continue;
				if (posix.join(posix.dirname(from), node.moduleSpecifier.text) !== target + ".js") continue;
				const bindings = node.importClause?.namedBindings;
				if (!bindings || !ts.isNamedImports(bindings)) continue;
				for (const item of bindings.elements) {
					const type = node.importClause.isTypeOnly || item.isTypeOnly;
					used.add((type ? "type " : "") + (item.propertyName ?? item.name).text);
				}
			}
			for (const name of names) assert.ok(used.has(name), "请删除失效的入口授权 " + from + " -> " + target + " " + name);
		}
	}
});
