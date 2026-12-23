import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import files, { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { rcompare, satisfies, valid } from "semver";
import { tr } from "../../packages/i18n/index.js";

declare const __APP_VERSION__: string;

/** 当前进程的发行版本，源码测试从仓库清单读取 */
export const appVersion: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ :
	JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

/** 升级来源固定为正式 CLI，管理接口不接收其他包名或地址 */
const registry = "https://registry.npmjs.org/";
const product = "@agent-insights/cli";

/** 正式包或本地演练版本必须提供的发行信息 */
interface IRelease {
	/** npm 包名，固定为 `@agent-insights/cli` */
	name: string;

	/** 稳定版号，如 `1.2.3` */
	version: string;

	/** 运行环境要求 */
	engines?: {
		/** Node.js 版本范围，如 `>=22.23.2` */
		node?: string;
	};

	/** npm 发布记录，本地演练包不需要 */
	dist?: {
		/** 官方注册表提供的发行包地址 */
		tarball: string;

		/** npm 发行包的完整性摘要 */
		integrity: string;
	};
}

/**
 * 只允许规范稳定版本号作为目录名和 npm 查询条件
 * @param value 来自管理请求或磁盘的候选版本
 */
export function stableVersion(value: unknown): value is string {
	return typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value) && valid(value) === value;
}

/**
 * 在同一目录内替换状态文件，读取方始终拿到完整文档
 * @param path 目标记录的绝对路径
 * @param data 待提交的内容
 */
export function atomicWrite(path: string, data: string) {
	const temp = path + "." + randomUUID() + ".tmp";
	try {
		writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/**
 * 核对锁的拥有者是否仍在运行，无权查询时保留原锁
 * @param pid 受管进程的系统编号
 */
export function alive(pid: number) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * 独占配置目录中的应用启动、升级或插件写入权，异常结束后可回收死进程留下的锁
 * @param home 应用配置目录
 * @param kind 受保护的操作
 * @returns 仅用于释放本次持有的锁，其他进程占用时返回空值
 */
export function claim(home: string, kind: "launcher" | "update" | "plugins" | "settings" | "languages") {
	mkdirSync(home, { recursive: true, mode: 0o700 });
	const file = join(home, kind + ".lock");
	const owner = process.pid + ":" + randomUUID();
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(file, owner, { flag: "wx", mode: 0o600 });
			return () => {
				if (existsSync(file) && readFileSync(file, "utf8") === owner) rmSync(file);
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}

		// 其他进程可能刚创建文件尚未写完编号，不能抢占空文件
		try {
			const old = readFileSync(file, "utf8");
			if (alive(Number(old.split(":")[0])) || !old && Date.now() - statSync(file).mtimeMs < 5000) return;
			if (readFileSync(file, "utf8") === old) rmSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

/**
 * 判断版本是否可在当前服务所用的 Node.js 上运行
 * @param pkg 发行信息
 * @param expected 用户指定的确切版本，查询最新版本时可省略
 */
function verify(pkg: IRelease, expected?: string): IRelease {
	if (!pkg || pkg.name !== product || !stableVersion(pkg.version) || expected && pkg.version !== expected) {
		throw new Error(tr("cli.update.invalid", "应用包名或版本无效", "Invalid application package or version"));
	}
	if (pkg.engines?.node && !satisfies(process.versions.node, pkg.engines.node)) {
		throw new Error(tr("cli.update.engine", "新版需要 Node.js {range}", "This release requires Node.js {range}", { range: pkg.engines.node }));
	}
	return pkg;
}

/**
 * 读取 CLI 发行包自身的清单，避免误用上层安装目录的元数据
 * @param path 应用包目录
 * @param version 预期版本号
 */
function manifest(path: string, version: string) {
	return verify(JSON.parse(readFileSync(join(path, "package.json"), "utf8")), version);
}

/**
 * 从官方 npm 注册表查询版本，本地验收时只允许启动环境选择离线源
 * @param version 指定的稳定版本，省略时读取最新稳定版
 */
export async function resolveRelease(version?: string): Promise<IRelease> {
	if (version !== undefined && !stableVersion(version)) throw new Error(tr("cli.update.version", "请指定稳定版号，如 1.2.3", "Specify a stable version such as 1.2.3"));
	const source = process.env.AGENT_INSIGHTS_RELEASES;
	if (source) {
		const selected = version ?? readdirSync(source).filter(stableVersion).sort(rcompare)[0];
		if (selected) return manifest(join(source, selected), selected);
	} else {
		const res = await fetch(registry + "@agent-insights%2fcli/" + (version ?? "latest"), { signal: AbortSignal.timeout(12000), redirect: "error" });
		if (res.ok) return verify(await res.json() as IRelease, version);
	}
	throw new Error(tr("cli.update.unavailable", "找不到可用的应用发布版本", "No application release is available"));
}

/**
 * 在空的独立目录安装已核验发行包，禁止 npm 生命周期脚本及全局安装
 * @param dir 临时安装目录
 * @param pkg npm 返回的发行元数据
 */
async function download(dir: string, pkg: IRelease) {
	const dist = pkg.dist;
	if (!dist || !dist.tarball.startsWith(registry) || !dist.integrity.startsWith("sha512-")) {
		throw new Error(tr("cli.update.source", "发行包来源或摘要无效", "Invalid release source or integrity metadata"));
	}
	const response = await fetch(dist.tarball, { signal: AbortSignal.timeout(60_000), redirect: "error" });
	if (!response.ok) throw new Error(tr("cli.update.download", "应用包下载失败", "Failed to download the application package"));
	const data = Buffer.from(await response.arrayBuffer());
	if ("sha512-" + createHash("sha512").update(data).digest("base64") !== dist.integrity) {
		throw new Error(tr("cli.update.integrity", "应用包完整性校验失败", "Application package integrity check failed"));
	}
	await writeFile(join(dir, "release.tgz"), data);
	await writeFile(join(dir, "package.json"), '{"private":true}');

	// Windows 使用 Node 直接启动 npm，避免依赖交互式终端和命令解释器
	const args = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--package-lock=false",
		"--global=false", "--registry=" + registry, "--prefix", dir, "./release.tgz"];
	let exe = "npm";
	if (process.platform === "win32") {
		const cli = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
			.map(folder => join(folder, "node_modules", "npm", "bin", "npm-cli.js")).find(path => existsSync(path));
		if (!cli) throw new Error(tr("cli.update.npm", "应用升级需要 npm", "npm is required to upgrade the application"));
		exe = process.execPath;
		args.unshift(cli);
	}
	try {
		await promisify(execFile)(exe, args, { cwd: dir, windowsHide: true, timeout: 120_000 });
	} catch {
		throw new Error(tr("cli.update.dependencies", "安装应用依赖失败，请检查 npm 和磁盘空间", "Failed to install dependencies. Check npm and free disk space"));
	}
	await rm(join(dir, "release.tgz"));
}

/**
 * 在用户目录中按版本定位 CLI 包及其独立的生产依赖
 * @param home 应用配置目录
 * @param version 规范稳定版号
 */
export function versionRoot(home: string, version: string) {
	if (!stableVersion(version)) throw new Error(tr("cli.update.invalid", "应用包名或版本无效", "Invalid application package or version"));
	return join(home, "versions", version, "node_modules", product);
}

/**
 * 在发布候选版之前核对工作台与 Worker，避免只更新了一部分文件
 * @param root 待核验的应用包路径
 * @param version 预期的发行版本
 */
function validateFiles(root: string, version: string) {
	manifest(root, version);
	for (const file of [
		"cli.mjs", "worker.mjs", "sdk.mjs", "web/index.html", "web/flame/index.html", "web/flame/frame.js",
		"plugins/codex.mjs", "plugins/claude-code.mjs", "plugins/copilot.mjs", "plugins/ued.mjs"
	]) {
		if (!statSync(join(root, "dist", file), { throwIfNoEntry: false })?.isFile()) {
			throw new Error(tr("cli.update.incomplete", "应用发行包缺少运行文件", "The application release is missing required files"));
		}
	}
}

/**
 * 留存随 npm 启动器安装的完整应用，之后替换启动器仍可离线回滚
 * @param target 独立版本目录中的应用包绝对路径
 */
export async function copyBundled(target: string) {
	const root = fileURLToPath(new URL(typeof __APP_VERSION__ === "string" ? "../" : "../../", import.meta.url));
	manifest(root, appVersion);

	/**
	 * 仅复制当前包的普通文件，不跟随包内链接或递归复制其他安装包
	 * @param path 正在枚举的绝对路径
	 */
	function filter(path: string) {
		const entry = lstatSync(path);
		return basename(path) !== "node_modules" && (entry.isFile() || entry.isDirectory());
	}

	/**
	 * 从每个依赖自身解析其生产依赖，兼容 npm 提升和 pnpm 的独立依赖树
	 * @param file 本次已核实的包清单
	 * @param dest 此包对应的快照位置
	 * @param chain 上级依赖的真实清单路径，避免环路
	 */
	async function dependencies(file: string, dest: string, chain: string[]) {
		const pkg = JSON.parse(readFileSync(file, "utf8"));
		const require = createRequire(file);
		const invalid = tr("cli.update.snapshot", "无法保留旧版运行依赖，请检查 npm 安装", "Cannot preserve runtime dependencies. Check the npm installation");
		for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
			if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(invalid);
			let source;
			try {
				source = require.resolve(name + "/package.json");
			} catch (error) {
				// esbuild 将不同平台的二进制声明为可选依赖，只保留本机已安装的副本
				if (Object.hasOwn(pkg.optionalDependencies ?? {}, name) && (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") continue;
				throw error;
			}
			if (chain.includes(source)) continue;
			if (!source.endsWith(sep + join("node_modules", name, "package.json"))) throw new Error(invalid);
			const path = join(dest, "node_modules", name);
			await files.cp(dirname(source), path, { recursive: true, filter });
			await dependencies(source, path, [...chain, source]);
		}
	}
	await files.cp(join(root, "dist"), join(target, "dist"), { recursive: true, filter });
	await files.copyFile(join(root, "package.json"), join(target, "package.json"));
	await dependencies(join(root, "package.json"), target, []);
}

/**
 * 在目标磁盘暂存独立发行版，核验完成后才移入可启动目录
 * @param home 应用配置目录
 * @param version 需要保留的版本
 * @param install 在独立临时目录构建可运行副本的操作
 */
async function publish(home: string, version: string, install: (path: string, dir: string) => Promise<void>) {
	const root = versionRoot(home, version);
	if (existsSync(root)) return validateFiles(root, version);
	const versions = join(home, "versions");
	mkdirSync(versions, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(versions, ".staging-"));
	try {
		const path = join(dir, "node_modules", product);
		await install(path, dir);
		validateFiles(path, version);
		await rename(dir, join(versions, version));
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 3 });
	}
}

/**
 * 首次升级时保留随包版本，候选版准备失败也不会影响当前服务
 * @param home 应用配置目录
 * @param pkg 已核实身份及运行环境要求的版本
 * @param active 当前提交的版本
 */
export async function stageRelease(home: string, pkg: IRelease, active: string) {
	if (active === appVersion) await publish(home, active, copyBundled);
	await publish(home, pkg.version, async (path, dir) => {
		const source = process.env.AGENT_INSIGHTS_RELEASES;
		if (source) await files.cp(join(source, pkg.version), path, { recursive: true, mode: constants.COPYFILE_EXCL });
		else await download(dir, pkg);
	});
}
