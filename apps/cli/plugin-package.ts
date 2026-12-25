import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { build, type BuildOptions } from "esbuild";
import { Header, Pax } from "tar";
import { valid } from "semver";
import { tr } from "../../packages/i18n/index.js";
import { official, packageName, type IMarketItem } from "./market.js";

const sdk = fileURLToPath(new URL("./sdk.mjs", import.meta.url));
const maximum = 16 * 1024 * 1024;

/** 安装、检查及开发调试共用的静态清单 */
export interface IPackageInfo {
	/** 静态声明的 SDK 协议，加载时再次与插件入口核对 */
	apiVersion: 1 | 2;

	/** 稳定插件标识，如 `reader` */
	id: string;

	/** 发布包名，如 `@demo/reader` */
	name: string;

	/** 安装时解析出的版本 */
	version: string;

	/** 已核对的模块入口绝对路径 */
	entry: string;

	/** 用户指定的会话目录或开发样本目录 */
	root: string;
}

/**
 * 核对插件名与官方保留身份
 * @param id 插件标识
 * @param trusted 是否来自宿主核验的官方发行目录
 */
export function checkId(id: string, trusted = false) {
	if (typeof id !== "string" || !/^[a-z][a-z0-9.-]{0,99}$/.test(id) || id.endsWith(".") || (!trusted && official.has(id))) {
		throw new Error(tr("cli.plugin.id", "插件标识无效或已由官方插件保留", "Invalid or reserved plugin ID."));
	}
}

/**
 * 计算原始安装包或构建模块的内容标识
 * @param data 待校验的完整字节
 */
export function digest(data: Uint8Array) {
	return createHash("sha256").update(data).digest("hex");
}

/**
 * 限制命令行本机归档大小，避免将超大文件整体读入内存
 * @param path 用户指定的 npm 归档路径
 */
export function localArchive(path: string) {
	if (!path.endsWith(".tgz") || statSync(path).size > maximum) {
		throw new Error(tr("cli.plugin.tgz", "请选择不超过 16 MiB 的 .tgz 插件包", "Choose a .tgz plugin package of at most 16 MiB."));
	}
	return readFileSync(path);
}

/**
 * 解包 npm 格式的普通文件，不恢复归档携带的链接、权限及设备
 * @param archive CLI 或网页提供的压缩包
 * @param dir 本次安装独占的空暂存目录
 */
export function unpack(archive: Uint8Array, dir: string): string {
	const invalid = tr("cli.plugin.archive", "安装包格式、文件路径或解压大小无效", "Invalid package format, path, or extracted size.");
	if (!archive.byteLength || archive.byteLength > maximum) throw new Error(invalid);
	const data = gunzipSync(archive, { maxOutputLength: 64 * 1024 * 1024 });
	const destination = join(dir, "package");
	let pax: Pax | undefined;
	let count = 0;

	// 只处理常规 npm pack 生成的 USTAR 和单文件 PAX 头，每个文件头占 512 字节
	for (let offset = 0; offset + 512 <= data.length;) {
		const header = new Header(data, offset, pax);
		pax = undefined;
		if (header.nullBlock) break;
		const size = header.size ?? 0;
		offset += 512;
		if (++count > 4096 || !header.cksumValid || !Number.isSafeInteger(size) || size < 0 || offset + size > data.length) throw new Error(invalid);
		const body = data.subarray(offset, offset + size);
		offset += Math.ceil(size / 512) * 512;
		if (header.type === "ExtendedHeader") {
			if (size > 64 * 1024) throw new Error(invalid);
			pax = Pax.parse(body.toString("utf8"));
			continue;
		}

		// 同时拒绝反斜杠、驱动器、设备名和可在 Windows 上被截断的路径段
		const directory = header.type === "Directory";
		if (!directory && header.type !== "File" && header.type !== "OldFile") throw new Error(invalid);
		const parts = (header.path ?? "").replace(/\/$/, "").split("/");
		if (parts.shift() !== "package" || parts.length > 64 || parts.some(name => !name || /[\\:\0-\x1f]|[. ]$/.test(name)
			|| /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))) throw new Error(invalid);
		if (directory) continue;
		const target = resolve(destination, ...parts);
		if (!target.startsWith(destination + sep)) throw new Error(invalid);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, body, { flag: "wx", mode: 0o600 });
	}
	if (!existsSync(join(destination, "package.json"))) throw new Error(invalid);
	return destination;
}

/**
 * 获取明确指定的 npm 包或其最新版本，禁止安装脚本与可执行入口链接
 * @param spec 包名和可选版本，如 `@demo/reader@1.2.0`
 * @param dir 安装暂存目录，省略时仅查询最新版本
 */
export async function npmPlugin(spec: string, dir?: string): Promise<string> {
	const name = /^((?:@[^@/]+\/)?[^@/]+)(?:@[a-zA-Z0-9._+-]+)?$/.exec(spec)?.[1];
	if (!packageName(name)) throw new Error(tr("cli.plugin.package", "请指定有效的 npm 包名和版本", "Specify a valid npm name and version."));
	const args = dir ? ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--no-bin-links", "--legacy-peer-deps", spec]
		: ["view", name + "@latest", "version", "--json"];
	if (dir) writeFileSync(join(dir, "package.json"), '{"private":true}');

	// 不经命令解释器，Windows 使用 npm 的 JS 入口
	let executable = "npm";
	if (process.platform === "win32") {
		const cli = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
			.map(base => join(base, "node_modules", "npm", "bin", "npm-cli.js")).find(file => existsSync(file));
		if (!cli) throw new Error(tr("cli.plugin.noNpm", "找不到 npm，请使用本地插件包", "npm not found. Use a local plugin package."));
		executable = process.execPath;
		args.unshift(cli);
	}

	// 异步等待，避免影响同一服务正在进行的会话阅读
	const result = await promisify(execFile)(executable, args, { cwd: dir, windowsHide: true, timeout: 60_000 })
		.catch(() => { throw new Error(tr("cli.plugin.npm", "无法从 npm 获取插件", "Could not retrieve the plugin from npm.")); });
	return dir ? join(dir, "node_modules", name) : JSON.parse(result.stdout);
}

/**
 * 静态解析清单并检查声明入口和发行身份
 * @param dir 插件包所在目录
 * @param root 数据根目录，开发时缺省使用样本目录
 * @param listing 由可信市场提供的发布信息
 */
export function inspect(dir: string, root?: string, listing?: IMarketItem): IPackageInfo {
	const directory = realpathSync(dir);
	const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	const id = pkg.agentInsights?.id ?? pkg.name?.split("/").pop();
	checkId(id, listing?.kind === "official");
	const name = pkg.name ?? id;
	const version = pkg.version ?? "0.0.0";
	const apiVersion = pkg.agentInsights?.apiVersion === undefined ? 1 : pkg.agentInsights.apiVersion;
	if (apiVersion === 2 && id.includes("..")) throw new Error("plugin.id");
	if (apiVersion === 2 && !pkg.version) throw new Error("plugin.packageVersion");
	if (apiVersion !== 1 && apiVersion !== 2 || listing && (listing.apiVersion ?? 1) !== apiVersion) {
		throw new Error("plugin.apiVersion");
	}
	if (!packageName(name) || !valid(version)
		|| listing?.kind !== "official" && [...official.values()].some(item => item.package === name)
		|| listing && (listing.id !== id || listing.version !== version || listing.package && listing.package !== name)) {
		throw new Error(tr("cli.plugin.identity", "插件身份、版本或协议不匹配", "Plugin identity, version or API mismatch."));
	}
	const entry = realpathSync(resolve(directory, pkg.agentInsights?.entry ?? pkg.main ?? "index.ts"));
	const rel = relative(directory, entry);
	if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !statSync(entry).isFile()) {
		throw new Error(tr("cli.plugin.entry", "插件入口必须位于包内", "The plugin entry point must be inside its package."));
	}
	return { id, name, version, apiVersion, entry, root: root ? resolve(root) : join(directory, "fixtures") };
}

/**
 * 开发环境和正式安装统一使用宿主配套 SDK
 * @param pkg 静态插件清单
 */
export function options(pkg: IPackageInfo): BuildOptions {
	return {
		entryPoints: [pkg.entry], bundle: true, platform: "node", target: "node22", format: "esm",
		write: false, logLevel: "warning", alias: { "@agent-insights/sdk": sdk }
	};
}

/**
 * 将插件及依赖静态打包，下载和上传的代码只能从独立暂存目录或宿主 SDK 加载
 * @param pkg 发行清单
 * @param dir 安装暂存目录，CLI 直接安装开发目录时省略
 * @param archiveDigest 上传或市场下载的原包摘要
 */
export async function compile(pkg: IPackageInfo, dir?: string, archiveDigest?: string) {
	const config = options(pkg);
	if (dir) {
		const boundary = realpathSync(dir) + sep;

		// 固定构建基准，避免每次重新解包时临时目录名混入代码造成摘要误变
		config.absWorkingDir = dir;
		config.tsconfigRaw = {};
		config.logLevel = "silent";
		config.plugins = [{
			name: "managed-package",
			/**
			 * 禁止未授权的编译输入引用服务器其他目录
			 * @param builder esbuild 构建器
			 */
			setup(builder) {
				builder.onLoad({ filter: /.*/ }, file => {
					const path = realpathSync(file.path);
					if (!path.startsWith(boundary) && path !== realpathSync(sdk)) throw new Error("Invalid build input");
					return undefined;
				});
			}
		}];
	}

	// 将包身份和原始归档摘要绑定到产物，防止版本或归档变化后继承旧授权
	config.banner = { js: "// " + pkg.name + "@" + pkg.version + " " + (archiveDigest ?? "") };
	const result = await build(config).catch(() => {
		throw new Error(tr("cli.plugin.build", "插件编译失败，请核对入口和依赖是否已打包", "Cannot build the plugin. Check its entry point and bundled dependencies."));
	});
	return result.outputFiles![0]!.contents;
}
