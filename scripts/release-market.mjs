import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// 仅允许变更这四个官方身份，下载地址和插件标识均不接受发布回执指定
const official = new Map([
	["@agent-insights/plugin-codex", "codex"],
	["@agent-insights/plugin-claude-code", "claude"],
	["@agent-insights/plugin-copilot", "copilot"],
	["@agent-insights/plugin-ued", "ued"],
]);
const registry = "https://registry.npmjs.org/";

/**
 * 将规范的稳定版本拆为可按顺序比较的三个数字，不允许预发布版或构建后缀
 * @param value 市场或发布回执中的版本，如 1.2.3
 */
function stable(value) {
	if (typeof value === "string") {
		const parts = value.split(".");
		if (parts.length === 3 && parts.every(part => /^(0|[1-9]\d*)$/.test(part) && Number.isSafeInteger(Number(part)))) {
			return parts.map(Number);
		}
	}
	throw new Error("官方市场仅接受规范的稳定版本号");
}

/**
 * 仅读取指定的 npm 资源，限制传输时间和实际读取大小
 * @param url 由白名单包名和版本拼出的精确地址
 * @param limit 允许的最大字节数
 */
async function download(url, limit) {
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw Object.assign(new Error("npm 资源不可用，HTTP " + response.status), { status: response.status });
			}
			const chunks = [];
			let total = 0;
			for await (const chunk of response.body) {
				total += chunk.byteLength;
				if (total > limit) throw new Error("npm 资源超过大小限制");
				chunks.push(chunk);
			}
			return Buffer.concat(chunks);
		} catch (error) {
			// 新包在注册表中可能尚未同步，仅对短暂的网络或服务端故障退避重试
			const retry = error instanceof TypeError || error.name === "TimeoutError" ||
				[404, 408, 429].includes(error.status) || error.status >= 500;
			if (!retry || attempt === 3) throw error;
			await delay(1000 * 2 ** attempt);
		}
	}
}

/**
 * 核对注册表的插件身份、协议和归档内容，返回市场可使用的精确版本地址
 * @param receipt 本次发布生成的包名、版本和归档 SHA-256 摘要
 */
async function verify({ name, version, sha256 }) {
	const metadata = await download(registry + name.replace("/", "%2f") + "/" + version, 1024 * 1024);
	const pkg = JSON.parse(metadata.toString("utf8"));
	const url = registry + name + "/-/" + name.split("/")[1] + "-" + version + ".tgz";
	if (pkg?.name !== name || pkg.version !== version || pkg.agentInsights?.id !== official.get(name) ||
		pkg.agentInsights.apiVersion !== 2 || pkg.agentInsights.entry !== "dist/index.js" || pkg.dist?.tarball !== url) {
		throw new Error("npm 插件身份、版本、入口或下载地址不匹配 " + name);
	}

	// 使用原始归档字节同时核对注册表完整性和发布任务交付的摘要
	const archive = await download(url, 16 * 1024 * 1024);
	if (!archive.length || "sha512-" + createHash("sha512").update(archive).digest("base64") !== pkg.dist.integrity ||
		createHash("sha256").update(archive).digest("hex") !== sha256) {
		throw new Error("npm 归档与完整性记录或发布回执不匹配 " + name);
	}
	return url;
}

/**
 * 允许本次发布升级或首次补齐预装条目，拒绝同版本换包
 * @param items 当前主分支的市场清单
 * @param receipts 本次发布任务交付的官方插件回执
 */
function select(items, receipts) {
	if (!Array.isArray(items) || !Array.isArray(receipts)) throw new Error("市场清单和发布回执必须是数组");
	const seen = new Set();
	const selected = [];
	for (const receipt of receipts) {
		const id = official.get(receipt?.name);
		if (!id || seen.has(id) || typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
			throw new Error("官方插件回执无效或重复");
		}
		seen.add(id);

		const matches = items.filter(item => item.id === id || item.package === receipt.name);
		const item = matches[0];
		if (matches.length !== 1 || item.kind !== "official" || item.id !== id || item.package !== receipt.name || item.apiVersion !== 2) {
			throw new Error("市场中的官方插件标识、包名或协议不匹配 " + id);
		}
		const current = stable(item.version);
		const diffs = stable(receipt.version).map((part, i) => part - current[i]);
		const order = diffs.find(diff => diff !== 0) ?? 0;
		if (order === 0 && (item.url || item.sha256) && item.sha256 !== receipt.sha256) throw new Error("同版本的归档摘要发生变化 " + id);
		if (order > 0 || order === 0 && !item.sha256 && !item.url) selected.push({ item, receipt });
	}
	return selected;
}

/**
 * 在所有候选制品通过验证之后一次替换市场文件，保留其他条目和自定义字段
 * @param receiptsPath 仅含本轮官方插件发布结果的 JSON 文件
 * @param marketPath 待更新的主分支市场清单
 * @returns 实际变更的插件数量，重跑同一任务时为零
 */
export async function releaseMarket(receiptsPath, marketPath = "market.json") {
	const original = readFileSync(marketPath, "utf8");
	const items = JSON.parse(original);
	const changes = select(items, JSON.parse(readFileSync(receiptsPath, "utf8")));
	if (!changes.length) return 0;
	for (const { item, receipt } of changes) {
		const url = await verify(receipt);
		Object.assign(item, { apiVersion: 2, version: receipt.version, url, sha256: receipt.sha256 });
	}

	// 等待下载期间如有其他流程修改清单，保留对方结果并要求从新版重试
	const temporary = marketPath + "." + randomUUID() + ".tmp";
	try {
		writeFileSync(temporary, JSON.stringify(items, null, 2) + "\n", { flag: "wx" });
		if (readFileSync(marketPath, "utf8") !== original) throw new Error("市场已变化，请基于最新清单重试");
		renameSync(temporary, marketPath);
	} finally {
		rmSync(temporary, { force: true });
	}
	return changes.length;
}

if (import.meta.main) {
	if (process.argv.length < 3 || process.argv.length > 4) throw new Error("node scripts/release-market.mjs <receipts.json> [market.json]");
	const count = await releaseMarket(process.argv[2], process.argv[3]);
	console.log("市场已更新 " + count + " 个官方插件");
}
