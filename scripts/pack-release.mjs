import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { valid } from "semver";
import { list } from "tar";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const plugins = new Map([["codex", "codex"], ["claude-code", "claude"], ["copilot", "copilot"], ["ued", "ued"]]);
const directories = ["packages/sdk", "packages/testing", ...[...plugins.keys()].map(name => "plugins/" + name), "."];
const license = readFileSync(join(root, "LICENSE"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

// 包名与插件标识固定，版本由各自的清单决定，允许应用、SDK 和插件独立发布预览版
const packages = directories.map(dir => {
	const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
	const name = "@agent-insights/" + (dir === "." ? "cli" : dir.replace(/^packages\//, "").replace(/^plugins\//, "plugin-"));
	assert.equal(manifest.name, name);
	assert.ok(valid(manifest.version), name + " 版本无效");
	const filename = name.slice(1).replace("/", "-") + "-" + manifest.version + ".tgz";
	return { dir, manifest, filename };
});

/**
 * 每次只打包一个目录，禁止下载依赖或执行生命周期脚本
 * @param dir 相对仓库根目录的包路径
 * @param stage 七个归档共用的临时目录
 */
function pack(dir, stage) {
	const env = { ...process.env, npm_config_offline: "true", npm_config_ignore_scripts: "true", COREPACK_ENABLE_NETWORK: "0" };
	const options = { cwd: join(root, dir), env, windowsHide: true, timeout: 120000 };
	if (process.platform === "win32") {
		// Windows 上 pnpm 通常为命令脚本，固定命令只从环境读取临时目录，用户指定的输出路径不交给解释器
		env.AINSIGHTS_PACK_DEST = stage;
		execFileSync("cmd.exe", ["/d", "/s", "/c", 'pnpm pack --pack-destination "%AINSIGHTS_PACK_DEST%"'], { ...options, windowsVerbatimArguments: true });
	} else {
		execFileSync("pnpm", ["pack", "--pack-destination", stage], options);
	}
}

/**
 * 只读取归档内的普通文件，禁止链接、重复路径及越界条目
 * @param path 已打包的本地 tgz
 * @param dir 该归档对应的源码包目录
 * @returns 以包根目录为起点的文件读取器，文件缺失或为空时报告所在归档
 */
function archive(path, dir) {
	const files = new Map();
	list({
		file: path, sync: true, strict: true,
		onReadEntry(entry) {
			assert.equal(entry.type, "File", entry.path);
			assert.ok(entry.path.startsWith("package/") && !entry.path.includes("\\") && posix.normalize(entry.path) === entry.path, entry.path);
			const name = entry.path.slice("package/".length);
			assert.doesNotMatch(name, /\.(?:sqlite|sqlite-wal|sqlite-shm|map|jsonl|zst)$/i, "归档不得包含本地缓存、源映射或会话文件 " + name);
			assert.ok(!files.has(name), "重复归档路径 " + name);
			const chunks = [];
			entry.on("data", chunk => chunks.push(chunk));
			entry.on("end", () => files.set(name, Buffer.concat(chunks)));
		},
	});
	return name => {
		const data = files.get(name);
		assert.ok(data?.length, path + " 缺少文件或文件为空 " + name);
		if (name.startsWith("dist/")) assert.ok(data.equals(readFileSync(join(root, dir, name))), path + " 与构建结果不同 " + name);
		return data;
	};
}

/**
 * 检查发布清单及许可证，并核对本地工作区引用已转换为真实发行版本
 * @param read 当前 npm 归档读取器
 * @param source 当前包源码清单
 */
function verifyManifest(read, source) {
	const json = read("package.json").toString();
	assert.ok(!json.includes("workspace:"), source.name + " 仍依赖本地工作区");
	const manifest = JSON.parse(json);
	assert.equal(manifest.name, source.name);
	assert.equal(manifest.version, source.version);
	assert.equal(manifest.type, "module");
	assert.notEqual(manifest.private, true);
	assert.equal(manifest.publishConfig?.access, "public");
	assert.equal(manifest.license, "MIT");
	assert.ok(read("LICENSE").equals(license), manifest.name + " 未收录仓库 MIT 许可证");
	for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
		for (const [name, range] of Object.entries(source[field] ?? {})) {
			if (range !== "workspace:*") continue;
			const dependency = packages.find(p => p.manifest.name === name);
			assert.ok(dependency, name);
			assert.equal(manifest[field]?.[name], dependency.manifest.version, source.name + " 依赖版本不匹配 " + name);
		}
	}
	return manifest;
}

/**
 * 沿类型导入和重导出核对归档中的模块，防止工作区文件掩盖漏打包的依赖
 * @param read 当前 npm 归档读取器
 * @param directory 归档内的模块根目录
 * @param extension 对应源码或声明文件的后缀
 */
function verifyModules(read, directory, extension) {
	const files = new Set([directory + "/index" + extension]);
	for (const path of files) {
		const text = read(path).toString();
		for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
			if (!fileName.startsWith(".")) continue;
			const file = posix.join(posix.dirname(path), fileName.replace(/\.js$/, extension));
			assert.ok(file.startsWith(directory + "/"), "模块引用包外源码 " + file);
			files.add(file);
		}
	}
}

/** 从已核对过归档内容的 SDK 声明入口解析公开符号，允许声明与导出位于不同文件 */
function verifySdkExports() {
	const entry = join(root, "packages/sdk/dist/index.d.ts");
	const program = ts.createProgram([entry], {
		module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, types: [], strict: true, noEmit: true,
	});
	const checker = program.getTypeChecker();
	const source = program.getSourceFile(entry);
	const api = checker.getExportsOfModule(checker.getSymbolAtLocation(source));
	const plugin = api.find(item => item.name === "IPlugin");
	const define = api.find(item => item.name === "definePlugin");
	assert.ok(plugin && define, "SDK 入口缺少 IPlugin 或 definePlugin");

	// 参数和返回值都必须指向公开的插件契约
	const type = checker.getDeclaredTypeOfSymbol(plugin);
	const [signature] = checker.getTypeOfSymbolAtLocation(define, source).getCallSignatures();
	assert.ok(type.isClassOrInterface() && signature?.parameters.length === 1
		&& checker.getTypeOfSymbolAtLocation(signature.parameters[0], source) === type
		&& signature.getReturnType() === type, "definePlugin 应接收并返回 IPlugin");
}

/**
 * 核对 SDK 和测试工具的运行入口、类型入口及声明文件间的相对引用
 * @param read 当前 npm 归档读取器
 * @param manifest 发布时生效的包清单
 */
function verifyLibrary(read, manifest) {
	assert.deepEqual(manifest.exports, { types: "./dist/index.d.ts", default: "./dist/index.js" });
	read("dist/index.js");
	verifyModules(read, "dist", ".d.ts");
	if (manifest.name === "@agent-insights/sdk") verifySdkExports();
	else assert.match(read("dist/testing/index.d.ts").toString(), /function readPlugin\(/);
}

/**
 * 核对应用可执行文件、开发样例、工作台动态资源及时间轴入口
 * @param read 命令行 npm 归档读取器
 * @param manifest 命令行发布清单
 * @param stage 隔离用户设置的临时目录
 */
function verifyCli(read, manifest, stage) {
	assert.deepEqual(manifest.bin, { ainsights: "dist/launcher.mjs" });
	verifyModules(read, "packages/sdk", ".ts");
	for (const file of ["README.md", "README.zh-CN.md"]) {
		assert.ok(read(file).equals(readFileSync(join(root, file))), "随包说明与仓库版本不一致 " + file);
	}
	assert.ok(read("CHANGELOG.md").equals(readFileSync(join(root, "CHANGELOG.md"))), "随包更新日志与当前发行记录不一致");
	assert.match(read(manifest.bin.ainsights).toString(), /^#!\/usr\/bin\/env node\r?\n/);
	for (const path of [
		"cli.mjs", "worker.mjs", "sdk.mjs", "demo.mjs", "demo-claude.mjs", "language-catalog.json", "plugins/my-agent.mjs", "example/index.ts", "example/fixtures/demo.log",
		"example/archive/batch.log", "example/ja.json",
		"web/THIRD_PARTY_LICENSES.md", "web/LOBE-ICONS-LICENSE.txt", "web/flame/index.html", "web/flame/frame.js",
	]) read("dist/" + path);

	// 除 HTML 引用的首屏脚本外，文件差异视图还会按需加载独立资源
	const html = read("dist/web/index.html").toString();
	const assets = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map(match => match[1]);
	assert.ok(assets.some(path => path.endsWith(".js")) && assets.some(path => path.endsWith(".css")), "工作台入口缺少脚本或样式");
	for (const path of assets) {
		const data = read("dist/web/" + path);
		if (!path.endsWith(".js")) continue;
		for (const [, lazy] of data.toString().matchAll(/["'](assets\/[\w.-]+\.(?:js|css))["']/g)) read("dist/web/" + lazy);
	}
	for (const file of readdirSync(join(root, "dist/web/assets"))) read("dist/web/assets/" + file);

	// 工作台时间轴独立打包，静态站点也需从子目录加载相对脚本
	assert.deepEqual(readdirSync(join(root, "dist/web/flame")).sort(), ["frame.js", "index.html"]);
	assert.match(read("dist/web/flame/index.html").toString(), /<script\b[^>]*src="\.\/frame\.js"/);

	const catalog = JSON.parse(read("market.json"));
	const official = catalog.filter(item => item.kind === "official");
	assert.deepEqual(official.map(item => item.id).sort(), [...plugins.values()].sort());
	for (const item of official) {
		assert.equal(item.apiVersion, 2);
		assert.equal(Boolean(item.sha256), Boolean(item.url), "市场归档必须同时记录位置和摘要");
	}
	const language = catalog.find(item => item.kind === "language" && item.locale === "ja");
	assert.equal(digest(read("market/ja.json")), language?.sha256);
	assert.ok(read("dist/market/ja.json").equals(read("market/ja.json")));

	// 使用本次打包的启动器和内置应用检查版本，跳过用户已安装的更新
	const version = execFileSync(process.execPath, [join(root, manifest.bin.ainsights), "--bundled", "--lang", "en", "--version"], {
		env: { ...process.env, AGENT_INSIGHTS_HOME: join(stage, "home") }, encoding: "utf8", windowsHide: true, timeout: 15000,
	});
	assert.deepEqual(version.trim().match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/g), [manifest.version, manifest.version], version);
}

/**
 * 核对四个官方插件的归档入口、运行时身份和 CLI 随包代码
 * @param name 插件目录名，如 claude-code
 * @param manifest 插件归档的清单
 * @param read 插件归档读取器
 * @param cli 命令行归档读取器
 */
async function verifyPlugin(name, manifest, read, cli) {
	const id = plugins.get(name);
	assert.equal(manifest.main, "dist/index.js");
	assert.deepEqual(manifest.agentInsights, { id, apiVersion: 2, entry: manifest.main });
	const entry = join(root, "plugins", name, manifest.main);
	const code = read(manifest.main);
	assert.ok(code.equals(cli("dist/plugins/" + name + ".mjs")), name + " 独立插件与预装代码不同");
	const plugin = (await import(pathToFileURL(entry).href)).default;
	assert.equal(plugin.id, id);
	assert.equal(plugin.apiVersion, manifest.agentInsights.apiVersion);
	assert.equal(plugin.version, manifest.version);
	assert.equal(typeof plugin.source?.discover, "function");
	assert.equal(typeof plugin.source?.open, "function");

	// 预装和独立包可能同时沿用旧构建，直接比对当前四份源文件，排除 SDK 生成的原文透传模板
	const messages = Object.entries(plugin.messages).filter(([key]) => key !== "verbatim");
	for (const locale of ["en", "zh-CN", "ja", "ko"]) {
		const path = join(root, "plugins", name, "locales", locale + ".json");
		const tag = locale === "zh-CN" ? "zh" : locale;
		const bundled = Object.fromEntries(messages.map(([key, message]) => [key, message.translations?.[tag]]));
		assert.deepEqual(bundled, JSON.parse(readFileSync(path, "utf8")), name + " 归档译文与源文件不一致 " + locale);
	}
}

assert.equal(process.argv.length, 3, "用法 node scripts/pack-release.mjs <输出目录>");
const output = resolve(process.argv[2]);
assert.ok(!existsSync(output) || !readdirSync(output).length, "请指定空目录，避免覆盖已有文件");
assert.match(license.toString(), /^MIT License\r?\n/);
const stage = mkdtempSync(join(tmpdir(), "ainsights-pack-"));
try {
	// 全部归档通过检查后才写入输出目录，避免后续步骤使用不完整的候选版本
	for (const { dir } of packages) pack(dir, stage);
	const cli = archive(join(stage, packages.at(-1).filename), ".");
	for (const { dir, manifest: source, filename } of packages) {
		const read = dir === "." ? cli : archive(join(stage, filename), dir);
		const manifest = verifyManifest(read, source);
		if (dir === ".") verifyCli(read, manifest, stage);
		else if (dir.startsWith("plugins/")) await verifyPlugin(posix.basename(dir), manifest, read, cli);
		else verifyLibrary(read, manifest);
	}
	mkdirSync(output, { recursive: true });
	for (const { filename } of packages) {
		const file = join(stage, filename);
		copyFileSync(file, join(output, filename), constants.COPYFILE_EXCL);
		console.log(digest(readFileSync(file)), " " + filename);
	}
} finally {
	rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
}
