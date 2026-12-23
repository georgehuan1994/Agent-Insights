import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import ts from "typescript";

const revision = "f0b2c5af69ddbf766b95bef15bcce6feeb934352";
const base = "https://chrome-devtools-frontend.appspot.com/serve_rev/@" + revision + "/";
const source = "https://raw.githubusercontent.com/ChromeDevTools/devtools-frontend/" + revision + "/";
const archive = "apps/workbench/flame/upstream";
const asset = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|json)$/;
const digest = text => createHash("sha256").update(text).digest("hex");

/**
 * 下载固定版本的文本文件，忽略临时网络故障造成的不完整响应
 * @param url 上游资源地址
 */
async function download(url) {
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
			if (!response.ok) throw new Error(url + " " + response.status);
			return await response.text();
		} catch (error) {
			if (attempt >= 2) throw error;
		}
	}
}

/** 维护者显式更新时收集火焰图依赖，日常构建和运行均不访问上游 */
async function sync() {
	const sources = new Map();

	/**
	 * 仅跟踪模块的静态导入，保留上游目录和字节内容
	 * @param name 相对 front_end 目录的模块路径
	 */
	async function collect(name) {
		if (!asset.test(name)) throw new Error("无效的 DevTools 路径 " + name);
		if (sources.has(name)) return;
		sources.set(name, "");
		const body = await download(base + name);
		sources.set(name, body);
		if (!name.endsWith(".js")) return;

		const file = ts.createSourceFile(name, body, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
		const dependencies = [];
		for (const item of file.statements) {
			if (!ts.isImportDeclaration(item) && !ts.isExportDeclaration(item)) continue;
			if (!item.moduleSpecifier) continue;
			const url = new URL(item.moduleSpecifier.text, base + name);
			if (!url.href.startsWith(base)) throw new Error("非本地依赖 " + url.href);
			dependencies.push(url.href.slice(base.length));
		}
		await Promise.all(dependencies.map(collect));
	}

	// 浏览器平台模块和中英文词典由 DevTools 在运行时动态请求，需独立加入离线资源
	await Promise.all(["ui/legacy/components/perf_ui/perf_ui.js", "core/i18n/locales/zh.json", "core/i18n/locales/en-US.json",
		"core/platform/browser/browser.js", "core/common/common.js", "core/host/host.js", "core/i18n/i18n.js",
		"ui/legacy/legacy.js", "ui/legacy/theme_support/theme_support.js"].map(collect));
	const files = Object.fromEntries([...sources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
	const sha256 = Object.fromEntries(Object.entries(files).map(([name, body]) => [name, digest(body)]));
	const license = await download(source + "LICENSE");

	// 按实际引入的第三方模块收集同一修订下的许可文本，随离线产物分发
	const packages = new Set(Object.keys(files).filter(name => name.startsWith("third_party/")).map(name => name.split("/")[1]));
	const notices = await Promise.all([...packages].map(async name => {
		const path = source + "front_end/third_party/" + name + "/";
		const readme = await download(path + "README.chromium");
		const file = /^License File: ([^\r\n]+)$/m.exec(readme)?.[1];
		if (file !== "LICENSE") throw new Error("请检查上游许可文件 " + path);
		return name + "\n" + path + file + "\n\n" + await download(path + file);
	}));
	mkdirSync(archive, { recursive: true });
	writeFileSync(archive + "/devtools.json.gz", gzipSync(JSON.stringify(files), { level: 9 }));
	writeFileSync(archive + "/manifest.json", JSON.stringify({ revision, base, sha256 }, null, 2) + "\n");
	writeFileSync(archive + "/LICENSE", license);
	writeFileSync(archive + "/THIRD_PARTY_NOTICES", source + "\n\n" + notices.join("\n\n"));
}

/**
 * 逐项核验离线资源，将清单同时作为回环服务的静态资源白名单
 * @param target 工作台构建目录
 */
export function unpackDevtools(target) {
	const manifest = JSON.parse(readFileSync(archive + "/manifest.json", "utf8"));
	if (manifest.revision !== revision || manifest.base !== base) throw new Error("DevTools 版本与清单不一致");
	const files = JSON.parse(gunzipSync(readFileSync(archive + "/devtools.json.gz")).toString("utf8"));
	for (const [name, checksum] of Object.entries(manifest.sha256)) {
		if (!asset.test(name) || digest(files[name]) !== checksum) throw new Error("DevTools 校验失败 " + name);
		const path = resolve(target, "upstream", name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, files[name]);
	}
	writeFileSync(resolve(target, "manifest.json"), JSON.stringify(manifest));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await sync();
