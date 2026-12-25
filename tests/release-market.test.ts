import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const script = new URL("../scripts/release-market.mjs", import.meta.url);
const releaseMarket: (receipts: string, market: string) => Promise<number> = (await import(script.href)).releaseMarket;

/**
 * 同时构造发布回执和模拟注册表的元数据，摘要按实际下载的压缩字节计算
 * @param slug 官方插件包名的后半段，如 claude-code
 * @param version 本轮准备上线的稳定版本
 */
function plugin(slug: string, version = "10.0.0") {
	const id = slug === "claude-code" ? "claude" : slug;
	const name = "@agent-insights/plugin-" + slug;
	const archive = gzipSync(name + "@" + version);
	const receipt = { name, version, sha256: createHash("sha256").update(archive).digest("hex") };
	const url = "https://registry.npmjs.org/@agent-insights%2fplugin-" + slug + "/" + version;
	const tarball = "https://registry.npmjs.org/" + name + "/-/plugin-" + slug + "-" + version + ".tgz";
	const metadata = {
		name, version, agentInsights: { id, apiVersion: 2, entry: "dist/index.js" },
		dist: { tarball, integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") },
	};
	const item = {
		kind: "official", id, name: slug, package: name, version: "2.0.0", apiVersion: 2,
		sha256: "0".repeat(64), url: "https://example.org/old.tgz", description: "保留原说明",
	};
	return { item, archive, receipt, url, metadata, tarball };
}

/**
 * 每个测试独立准备主分支清单和本轮回执，未声明的网络请求一律失败
 * @param t 当前测试的模拟与临时目录清理上下文
 */
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-release-market-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const market = join(root, "market.json");
	const receipts = join(root, "receipts.json");
	const releases = ["claude-code", "codex", "copilot", "ued"].map(slug => plugin(slug));
	const items = releases.map(release => release.item);
	const extras = [{ kind: "language", id: "lang-ja", locale: "ja" }, { kind: "plugin", id: "reader", package: "@sample/reader" }];
	const original = JSON.stringify([...items, ...extras]);
	writeFileSync(market, original);
	const calls: string[] = [];
	const routes = new Map<string, () => Response>();
	for (const release of releases) {
		routes.set(release.url, () => Response.json(release.metadata));
		routes.set(release.tarball, () => new Response(new Uint8Array(release.archive)));
	}
	t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
		assert.equal(options.redirect, "error");
		assert.ok(options.signal);
		calls.push(url);
		const respond = routes.get(url);
		assert.ok(respond, "出现未声明的网络请求 " + url);
		return respond();
	});

	/**
	 * 用合成回执模拟上游发布任务交付数据
	 * @param input 回执文件中的完整 JSON 值
	 */
	function run(input: unknown) {
		writeFileSync(receipts, JSON.stringify(input));
		return releaseMarket(receipts, market);
	}

	return { root, market, receipts, releases, original, extras, calls, routes, run };
}

test("发布四个官方插件后同步协议版本和下载信息，重跑不写文件或重新下载", async t => {
	const { releases, extras, run, calls, market } = fixture(t);
	const receipts = releases.map(release => release.receipt);
	assert.equal(await run(receipts), 4);
	const expected = releases.map(({ item, receipt, tarball }) => ({
		...item, apiVersion: 2, version: receipt.version, sha256: receipt.sha256, url: tarball,
	}));
	assert.deepEqual(JSON.parse(readFileSync(market, "utf8")), [...expected, ...extras]);
	assert.deepEqual(calls, releases.flatMap(release => [release.url, release.tarball]));
	assert.equal(await run(receipts), 0);
	assert.equal(calls.length, 8);
});

test("预装基线仅凭经核验的 API 2 回执补齐同版归档，不接受旧协议清单", async t => {
	const { releases, run, calls, market } = fixture(t);
	const { receipt, item, tarball } = releases[0]!;
	const pending: Partial<typeof item> = { ...item, version: receipt.version };
	delete pending.url;
	delete pending.sha256;

	// 禁止直接重标旧协议条目，正式迁移后的预装条目才允许核对远端制品
	writeFileSync(market, JSON.stringify([{ ...pending, apiVersion: 1 }]));
	await assert.rejects(run([receipt]), /协议不匹配/);
	assert.deepEqual(calls, []);
	writeFileSync(market, JSON.stringify([pending]));
	assert.equal(await run([receipt]), 1);
	assert.deepEqual(JSON.parse(readFileSync(market, "utf8")), [{ ...pending, url: tarball, sha256: receipt.sha256 }]);
	assert.equal(await run([receipt]), 0);
	assert.equal(calls.length, 2);
});

test("当前主分支已更高时跳过旧回执，未纳入本轮的条目保持原样", async t => {
	const { releases, run, calls, market, extras } = fixture(t);
	const target = releases[0]!;
	assert.equal(await run([target.receipt, plugin("codex", "1.99.99").receipt]), 1);
	assert.deepEqual(calls, [target.url, target.tarball]);
	assert.deepEqual(JSON.parse(readFileSync(market, "utf8")).slice(1), [...releases.slice(1).map(release => release.item), ...extras]);
});

test("空回执可直接通过工作流命令行执行，默认路径使用当前工作目录", t => {
	const { root, receipts, market, original } = fixture(t);
	writeFileSync(receipts, "[]");
	const result = execFileSync(process.execPath, [fileURLToPath(script), receipts], { cwd: root, encoding: "utf8" });
	assert.match(result, /更新 0 个/);
	assert.equal(readFileSync(market, "utf8"), original);
});

test("非官方、未规范化版本、重复回执和同版本换包在联网前失败", async t => {
	const { releases, run, calls, market, original } = fixture(t);
	const { receipt } = releases[0]!;
	for (const input of [
		[receipt, receipt], [{ ...receipt, name: "@agent-insights/cli" }], [{ ...receipt, sha256: "missing" }],
		...["2.0.0", "3.0.0-beta.2", "3.0.0+dev", "03.0.0", "latest", "3.0.0/extra"].map(version => [{ ...receipt, version }]),
	]) await assert.rejects(run(input));
	assert.deepEqual(calls, []);
	assert.equal(readFileSync(market, "utf8"), original);
});

test("拒绝 npm 身份、地址和摘要不匹配的制品，后一项失败不提交前一项", async t => {
	const { releases, run, routes, calls, market, original } = fixture(t);
	const first = releases[0]!;
	const second = releases[1]!;
	const { metadata, url } = second;
	for (const forged of [
		{ ...metadata, name: first.receipt.name },
		{ ...metadata, version: "9.0.0" },
		{ ...metadata, agentInsights: { ...metadata.agentInsights, id: "other" } },
		{ ...metadata, agentInsights: { ...metadata.agentInsights, apiVersion: 1 } },
		{ ...metadata, dist: { ...metadata.dist, tarball: "https://example.org/plugin.tgz" } },
	]) {
		routes.set(url, () => Response.json(forged));
		await assert.rejects(run([second.receipt]), /不匹配/);
		assert.equal(calls.at(-1), url);
	}
	routes.set(url, () => Response.json(metadata));
	await assert.rejects(run([first.receipt, { ...second.receipt, sha256: "1".repeat(64) }]), /不匹配/);
	metadata.dist.integrity = first.metadata.dist.integrity;
	await assert.rejects(run([first.receipt, second.receipt]), /不匹配/);
	assert.equal(readFileSync(market, "utf8"), original);
});

test("网络暂时失败后重试，验证期间发生并发修改时不覆盖新清单", async t => {
	const { releases, run, routes, calls, market, root } = fixture(t);
	const { receipt, url, metadata } = releases[0]!;
	routes.set(url, () => {
		if (calls.length === 1) return new Response(null, { status: 503 });
		writeFileSync(market, "[]");
		return Response.json(metadata);
	});
	await assert.rejects(run([receipt]), /市场已变化/);
	assert.equal(calls.length, 3);
	assert.equal(readFileSync(market, "utf8"), "[]");
	assert.deepEqual(readdirSync(root).sort(), ["market.json", "receipts.json"]);
});
