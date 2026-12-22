import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build, context, type BuildOptions } from "esbuild";
import { run, type IInstallation } from "../../packages/engine/process.js";

const reserved = new Set(["codex", "claude", "copilot", "ued"]);
const sdk = fileURLToPath(new URL("./sdk.mjs", import.meta.url));

/** 启用状态绑定到编译产物，任何替换均需重新确认 */
interface IRecordEntry extends IInstallation {
	/** 安装清单中的固定标识 */
	id: string;

	/** 是否已显式信任 */
	enabled: boolean;

	/** 模块内容的 SHA-256 摘要 */
	digest: string;
}

/** 构建前只能静态读取包清单 */
interface IPackageInfo {
	/** 清单标识或去除 npm 作用域后的包名 */
	id: string;

	/** 实际源码入口 */
	entry: string;

	/** 数据来源根目录 */
	root: string;
}

/**
 * 排除内置标识和含路径成分的名称
 * @param id 插件标识，如 `my-agent`
 */
function checkId(id: string) {
	if (!/^[a-z][a-z0-9.-]{0,99}$/.test(id) || id.endsWith(".") || reserved.has(id)) throw new Error("插件标识无效或已被内置插件保留");
}

/**
 * 校验清单的路径与内容摘要，防止同一路径的替换代码继承信任
 * @param home 应用配置根目录
 * @param record 已安装插件
 */
function verified(home: string, record: IRecordEntry): boolean {
	try {
		checkId(record.id);
		const path = modulePath(home, record.id, record.digest);
		return /^[a-f0-9]{64}$/.test(record.digest) && path === record.module && isAbsolute(record.root)
			&& createHash("sha256").update(readFileSync(path)).digest("hex") === record.digest;
	} catch {
		return false;
	}
}

/**
 * 读取安装清单，拒绝用空清单覆盖已损坏的配置
 * @param home 应用配置根目录
 */
function registry(home: string): IRecordEntry[] {
	const file = join(home, "plugins.json");
	if (!existsSync(file)) return [];
	const records = JSON.parse(readFileSync(file, "utf8"));
	if (!Array.isArray(records) || records.some(item => !item || typeof item.id !== "string")) throw new Error("插件清单无效");
	return records;
}

/**
 * 从配置恢复经过信任且未发生变化的插件
 * @param home 应用配置根目录
 */
export function installed(home: string): IInstallation[] {
	return registry(home).filter(item => item.enabled === true && verified(home, item)).map(({ id, root, module }) => ({ id, root, module }));
}

/**
 * 使用应用管理的内容寻址文件名，避免使用配置中的任意路径执行清理
 * @param home 应用配置根目录
 * @param id 已校验标识
 * @param digest 模块摘要
 */
function modulePath(home: string, id: string, digest: string): string {
	return resolve(home, "plugins", id + "-" + digest + ".mjs");
}

/**
 * 在目标目录完成写入后再替换，开发重载期间不会读到半个模块
 * @param path 清单或本地构建产物
 * @param data 要保存的内容
 */
function publish(path: string, data: string | Uint8Array) {
	mkdirSync(dirname(path), { recursive: true });
	const temp = path + "." + randomUUID() + ".tmp";
	writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
	renameSync(temp, path);
}

/**
 * 创建独立的 TypeScript 插件及示例数据
 * @param id 新插件名称，同时用作项目目录
 */
function create(id: string) {
	checkId(id);
	const root = resolve(id);
	const source = readFileSync(new URL("./example/index.ts", import.meta.url), "utf8").replaceAll("my-agent", id);
	const fixture = readFileSync(new URL("./example/fixtures/demo.log", import.meta.url));
	mkdirSync(root);
	mkdirSync(join(root, "fixtures"));
	writeFileSync(join(root, "index.ts"), source);
	writeFileSync(join(root, "fixtures", "demo.log"), fixture);
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: id, version: "0.1.0", type: "module", main: "index.ts", agentInsights: { id, entry: "index.ts" },
		dependencies: { "@agent-insights/sdk": "^0.1.0" }
	}, null, 2) + "\n");
	console.log("已创建 " + root + "\nagent-insights plugin dev ./" + id);
}

/**
 * 下载编译好的 npm 插件，禁用生命周期脚本和项目级配置
 * @param spec 包名及可选版本，如 `@demo/agent@1.0.0`
 * @param directory 本次安装的临时目录
 */
function download(spec: string, directory: string) {
	const name = /^((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*)(?:@[a-zA-Z0-9._+-]+)?$/.exec(spec)?.[1];
	if (!name || name.split("/").some(part => part === "..")) throw new Error("请指定本地插件目录或 npm 包名及版本");
	const args = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--legacy-peer-deps", spec];
	writeFileSync(join(directory, "package.json"), '{"private":true}');

	// Windows 直接运行 npm 的 JS 入口，不经过命令解释器
	let executable = "npm";
	if (process.platform === "win32") {
		const cli = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
			.map(dir => join(dir, "node_modules", "npm", "bin", "npm-cli.js")).find(file => existsSync(file));
		if (!cli) throw new Error("找不到 npm，请使用本地插件目录");
		executable = process.execPath;
		args.unshift(cli);
	}
	const result = spawnSync(executable, args, { cwd: directory, stdio: "inherit", windowsHide: true });
	if (result.error || result.status !== 0) throw new Error("npm 插件下载失败");
	return join(directory, "node_modules", name);
}

/**
 * 解析本地模块入口，禁止清单声明包外源码
 * @param dir 插件目录
 * @param root 显式数据目录，缺省使用插件随附的 fixtures
 */
function inspect(dir: string, root?: string): IPackageInfo {
	const directory = realpathSync(dir);
	const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	const id = pkg.agentInsights?.id ?? pkg.name?.split("/").pop();
	if (typeof id !== "string") throw new Error("需要 package.json 中的插件名称");
	checkId(id);
	const entry = realpathSync(resolve(directory, pkg.agentInsights?.entry ?? pkg.main ?? "index.ts"));
	const rel = relative(directory, entry);
	if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !statSync(entry).isFile()) throw new Error("插件入口必须位于包内");
	return { id, entry, root: root ? resolve(root) : join(directory, "fixtures") };
}

/**
 * 将插件和依赖打包为单个模块，开发环境与安装环境共享宿主的 SDK
 * @param pkg 本地包的静态元数据
 */
function options(pkg: IPackageInfo): BuildOptions {
	return {
		entryPoints: [pkg.entry], bundle: true, platform: "node", target: "node22", format: "esm",
		write: false, logLevel: "warning", alias: { "@agent-insights/sdk": sdk }
	};
}

/**
 * 检查发现、解析、对象身份和取消行为，解析错误由独立 Worker 报告
 * @param config 临时运行的插件
 * @param dir 临时快照目录
 */
async function check(config: IInstallation, dir: string) {
	const start = performance.now();
	const first = await run(config);
	if (first.missing) throw new Error("缺少测试数据，请使用 --root 指定数据目录");
	const next = await run(config);
	const sessions = (data: typeof first) => JSON.stringify(data.sessions.map(row => [row.id, row.entries.map(entry => entry.id)]));
	if (sessions(first) !== sessions(next)) throw new Error("重复发现时会话或入口标识发生变化");
	const entries = first.sessions.flatMap(session => session.entries);
	if (first.meta.analyzer) entries.push({ id: "empty" });
	if (!entries.length) throw new Error("缺少可解析的示例入口");
	let count = 0;
	for (const entry of entries) {
		const configEntry = { ...config, entry };
		const a = await run({ ...configEntry, file: join(dir, "first.sqlite") });
		const b = await run({ ...configEntry, file: join(dir, "second.sqlite") });
		if (a.digest !== b.digest) throw new Error("重复解析时活动标识不稳定");
		count += a.count;
		rmSync(join(dir, "first.sqlite"));
		rmSync(join(dir, "second.sqlite"));
	}

	// 在工作进程返回之前取消，只接受取消路径产生的错误
	const controller = new AbortController();
	const pending = run(config, controller.signal);
	controller.abort();
	const cancelled = await pending.then(() => false, error => error.message === "已取消");
	if (!cancelled) throw new Error("插件取消校验失败");
	console.log("检查通过 " + config.id + " · " + entries.length + " 个入口 · " + count + " 个活动 · " + Math.round(performance.now() - start) + " ms");
}

/**
 * 监听 TypeScript 依赖图，成功加载后才替换工作台使用的模块
 * @param pkg 开发包
 * @param launch 启动工作台并返回目录刷新方法
 */
async function dev(pkg: IPackageInfo, launch: (config: IInstallation) => Promise<() => void>) {
	const dir = mkdtempSync(join(tmpdir(), "agent-insights-dev-"));
	const config = { id: pkg.id, root: pkg.root, module: join(dir, "plugin.mjs") };
	const clean = () => rmSync(dir, { recursive: true, force: true });
	process.once("exit", clean);
	let update: (() => void) | undefined;
	let start = performance.now();
	const watcher = await context({
		...options(pkg),
		plugins: [{
			name: "agent-insights-dev",
			/**
			 * 在构建结束后核对新的清单及入口
			 * @param builder esbuild 监听器
			 */
			setup(builder) {
				builder.onStart(() => { start = performance.now(); });
				builder.onEnd(async result => {
					if (result.errors.length || !result.outputFiles?.[0]) return;
					try {
						const candidate = join(dir, "next.mjs");
						publish(candidate, result.outputFiles[0].contents);
						const report = await run({ ...config, module: candidate });
						if (report.missing) throw new Error("缺少数据目录，请指定 --root");
						renameSync(candidate, config.module);
						if (update) update();
						else update = await launch(config);
						console.log("已加载 " + pkg.id + " · " + report.sessions.length + " 个会话 · " + Math.round(performance.now() - start) + " ms");
					} catch (error) {
						console.error("开发插件加载失败", error);
					}
				});
			}
		}]
	});
	await watcher.watch();
}

/**
 * 管理本机插件，不在安装、列表、禁用或删除阶段执行插件代码
 * @param home 应用配置根目录
 * @param args 去除 plugin 前缀后的命令行
 * @param launch 启动开发工作台并返回重载回调
 */
export async function extensions(home: string, args: string[], launch: (config: IInstallation) => Promise<() => void>): Promise<void> {
	const [action, target] = args;
	const index = args.indexOf("--root");
	const root = index < 0 ? args.find(value => value.startsWith("--root="))?.slice(7) : args[index + 1];
	if (index >= 0 && (!root || root.startsWith("--"))) throw new Error("--root 缺少数据路径");
	if (action === "list") {
		const entries = registry(home);
		if (!entries.length) console.log("尚未安装外部插件");
		for (const record of entries) console.log(record.id, !verified(home, record) ? "文件已变化" : record.enabled ? "已启用" : "已禁用", record.root);
		return;
	}
	if (!target || target.startsWith("-") || !["create", "dev", "check", "install", "enable", "disable", "remove"].includes(action!)) {
		throw new Error("用法 agent-insights plugin create|dev|check|install|list|enable|disable|remove <插件>");
	}
	if (action === "create") return create(target);
	if (action === "dev") return dev(inspect(target, root), launch);
	const entries = registry(home);
	const save = () => publish(join(home, "plugins.json"), JSON.stringify(entries, null, 2) + "\n");
	if (action === "install" || action === "check") {
		const dir = mkdtempSync(join(tmpdir(), "agent-insights-plugin-"));
		try {
			const remote = action === "install" && !existsSync(target);
			const pkg = inspect(remote ? download(target, dir) : target, root);
			const result = await build({ ...options(pkg), write: false });
			const code = result.outputFiles[0]!.contents;
			if (action === "check") {
				const module = join(dir, "plugin.mjs");
				publish(module, code);
				await check({ id: pkg.id, root: pkg.root, module }, dir);
				return;
			}
			if (entries.some(entry => entry.id === pkg.id)) throw new Error("插件已安装，请先移除旧版本");
			const digest = createHash("sha256").update(code).digest("hex");
			const module = modulePath(home, pkg.id, digest);
			publish(module, code);
			entries.push({ id: pkg.id, module, root: remote && !root ? resolve(home, "data", pkg.id) : pkg.root, digest, enabled: false });
			save();
			console.log("已安装 " + pkg.id + "，默认禁用。确认信任后运行 agent-insights plugin enable " + pkg.id + " --trust");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		return;
	}

	// 启用之前只读取内容摘要，显式信任后再执行清单校验
	checkId(target);
	const item = entries.find(entry => entry.id === target);
	if (!item) throw new Error("插件尚未安装");
	if (action === "enable") {
		if (!args.includes("--trust")) throw new Error("插件可使用本机账户权限运行代码，请确认来源并传入 --trust");
		if (!verified(home, item)) throw new Error("插件文件已变化，请重新安装");
		if (root) item.root = resolve(root);
		await run({ id: item.id, root: item.root, module: item.module, metadataOnly: true });
		item.enabled = true;
	} else if (action === "disable") {
		item.enabled = false;
	} else {
		entries.splice(entries.indexOf(item), 1);
	}
	save();
	if (action === "remove" && verified(home, item)) rmSync(item.module);
	console.log(target + (action === "remove" ? " 已移除" : item.enabled ? " 已启用" : " 已禁用"));
}
