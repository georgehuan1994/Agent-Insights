import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { valid } from "semver";
import { canonical, tr } from "../../packages/i18n/index.js";
import codex from "../../plugins/codex/package.json" with { type: "json" };
import claude from "../../plugins/claude-code/package.json" with { type: "json" };
import copilot from "../../plugins/copilot/package.json" with { type: "json" };
import ued from "../../plugins/ued/package.json" with { type: "json" };
import catalog from "../../market.json" with { type: "json" };

/** 由部署者选定的市场目录条目，语言包只提供翻译数据 */
export interface IMarketItem {
	/** 市场内稳定标识，如 `claude` */
	id: string;

	/** 展示名称 */
	name: string;

	/** 版本号，如 `1.0.0` */
	version: string;

	/** 官方预装插件、第三方插件或语言包 */
	kind: "official" | "plugin" | "language";

	/** 简短用途说明 */
	description: string;

	/** 完整 npm 包名，如 `@agent-insights/plugin-claude-code` */
	package?: string;

	/** 受信目录声明的下载位置，允许相对于目录文件定位 */
	url?: string;

	/** 下载资源的 SHA-256 十六进制摘要 */
	sha256?: string;

	/** 插件必须明确声明 API 2，语言包不声明插件协议 */
	apiVersion?: 2;

	/** 语言包覆盖的地区语言，如 `fr-FR` */
	locale?: string;
}

// 市场清单在 npm 发布成功后才会更新，离线版本始终跟随本次构建的预装插件
const bundled = new Map([codex, claude, copilot, ued].map(pkg => [pkg.name, pkg]));
const baseline: IMarketItem[] = (catalog as IMarketItem[]).map(item => {
	if (item.kind !== "official") return item;
	const pkg = bundled.get(item.package ?? "");
	if (!pkg || pkg.agentInsights.id !== item.id || pkg.agentInsights.apiVersion !== 2 || item.apiVersion !== 2) {
		throw new Error("plugin.apiVersion");
	}
	return { ...item, version: pkg.version, url: undefined, sha256: undefined };
});

/** 预装插件的固定身份，市场收录的第三方条目不能占用 */
export const official = new Map(baseline.filter(item => item.kind === "official").map(item => [item.id, item as IMarketItem]));

const endpoint = "https://raw.githubusercontent.com/georgehuan1994/Agent-Insights/main/market.json";

/** 将管理员选择的目录解析为远程地址或本机离线文件 */
function source() {
	const value = process.env.AGENT_INSIGHTS_MARKET || endpoint;
	return isAbsolute(value) || !/^[a-z]+:/i.test(value) ? pathToFileURL(resolve(value)) : new URL(value);
}

/**
 * 在读取过程中限制资源大小，不依赖远端返回的文件长度
 * @param url 目录或资源的实际地址
 * @param limit 资源上限，单位为字节
 */
async function read(url: URL, limit: number): Promise<Buffer> {
	const invalid = tr("cli.plugin.download", "无法读取市场资源，请检查目录和网络", "Could not read the marketplace resource. Check the catalog and your connection.");
	if (url.protocol === "file:" && source().protocol === "file:") {
		const file = fileURLToPath(url);
		const info = statSync(file);
		if (!info.isFile() || info.size > limit) throw new Error(invalid);
		return readFileSync(file);
	}

	// 线上源只能使用 HTTPS，本机临时镜像允许回环 HTTP
	if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) throw new Error(invalid);
	const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
	if (!response.ok || !response.body) throw new Error(invalid);
	const parts: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > limit) throw new Error(invalid);
		parts.push(chunk);
	}
	return Buffer.concat(parts);
}

/**
 * 判断 npm 包名能否安全地作为单个包标识使用
 * @param name 不带版本标签的包名，如 `@demo/reader`
 */
export function packageName(name: unknown): name is string {
	return typeof name === "string" && name.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name);
}

/** 向管理界面和命令行说明旧制品需要重新构建，保留机器可识别的错误码 */
export function apiUpgrade() {
	return "plugin.apiVersion · " + tr("cli.plugin.upgradeApi", "请升级到插件 API 2，使用新版 SDK 重新构建并安装插件",
		"Upgrade to plugin API 2. Rebuild with the current SDK and reinstall the plugin.");
}

/** 获取市场目录，默认源离线时仍提供随包发布的官方条目 */
export async function market(): Promise<IMarketItem[]> {
	let bytes: Buffer;
	try {
		bytes = await read(source(), 1024 * 1024);
	} catch (error) {
		if (process.env.AGENT_INSIGHTS_MARKET) throw error;
		return baseline;
	}

	// 目录只负责描述版本和来源，不允许通过条目替换宿主保留的官方身份
	const list: IMarketItem[] = JSON.parse(bytes.toString("utf8"));
	const invalid = tr("cli.plugin.invalid", "市场目录格式或插件身份无效", "Invalid marketplace catalog or plugin identity.");
	if (!Array.isArray(list)) throw new Error(invalid);
	const ids = new Set<string>();
	const locales = new Map<string, Set<string>>();
	for (const item of list) {
		if (!item || typeof item.id !== "string" || !/^[a-z][a-z0-9.-]{0,99}$/.test(item.id)
			|| ids.has(item.id) || !valid(item.version) || typeof item.name !== "string" || typeof item.description !== "string"
			|| !["plugin", "official", "language"].includes(item.kind)
			|| item.package !== undefined && !packageName(item.package)
			|| item.url !== undefined && (typeof item.url !== "string" || !/^[0-9a-f]{64}$/.test(item.sha256 ?? ""))) throw new Error(invalid);
		const fixed = official.get(item.id);
		if (item.kind === "official" ? !fixed || item.package !== fixed.package : fixed !== undefined) throw new Error(invalid);

		// 同名语言包可以分地区发布，仍与插件标识互斥
		if (item.kind === "language") {
			if (!item.url || typeof item.locale !== "string" || !/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/.test(item.locale)) throw new Error(invalid);
			item.locale = canonical(item.locale);
			const tags = locales.get(item.id) ?? new Set<string>();
			if (!item.locale || tags.has(item.locale)) throw new Error(invalid);
			tags.add(item.locale);
			locales.set(item.id, tags);
			continue;
		}
		// 默认在线目录可能尚未切换协议，仅使用本机完整基线，显式选择的旧市场应报告升级要求
		if (item.apiVersion !== 2) {
			if (!process.env.AGENT_INSIGHTS_MARKET && item.kind === "official") return baseline;
			throw new Error(apiUpgrade());
		}
		if (item.id.includes("..") || item.id.endsWith(".") || locales.has(item.id)) throw new Error(invalid);
		ids.add(item.id);
		if (item.kind === "plugin" && !item.url && !item.package) throw new Error(invalid);
	}
	return list.concat([...official.values()].filter(item => !ids.has(item.id)));
}

/**
 * 按已验证的市场清单读取并校验资源，网页不得直接提交条目
 * @param item 从 `market()` 取得的目录条目
 */
export async function marketBytes(item: IMarketItem): Promise<Buffer> {
	const invalid = tr("cli.plugin.integrity", "市场未提供安装包或内容校验失败", "Missing package or marketplace integrity check failed.");
	if (!item.url || !item.sha256) throw new Error(invalid);

	// 只按编译时内置的路径和摘要读取随附的离线语言包
	const bundled = baseline.find(entry => entry.kind === "language" && entry.locale === item.locale && entry.id === item.id && entry.sha256 === item.sha256);
	if (bundled?.url && !process.env.AGENT_INSIGHTS_MARKET) {
		const data = readFileSync(new URL("./" + bundled.url, import.meta.url));
		if (createHash("sha256").update(data).digest("hex") !== item.sha256) throw new Error(invalid);
		return data;
	}
	const url = new URL(item.url, source());
	if (source().protocol === "https:" && url.protocol !== "https:") throw new Error(invalid);
	const bytes = await read(url, item.kind === "language" ? 2 * 1024 * 1024 : 16 * 1024 * 1024);
	if (createHash("sha256").update(bytes).digest("hex") !== item.sha256) throw new Error(invalid);
	return bytes;
}
