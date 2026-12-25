import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, context } from "esbuild";
import { run, type IInstallation } from "../../packages/engine/process.js";
import { tr } from "../../packages/i18n/index.js";
import { apiUpgrade, market } from "./market.js";
import sdk from "../../packages/sdk/package.json" with { type: "json" };
import { checkPlugins, pluginAction, type IPluginRequest } from "./plugin-actions.js";
import { checkId, inspect, localArchive, options, type IPackageInfo } from "./plugin-package.js";
import { plugins, publish, type IPluginInfo } from "./plugin-registry.js";
export { installed, plugins, type IPluginInfo, type IPluginVersion } from "./plugin-registry.js";
export { checkPlugins, managePlugin, type IPluginRequest } from "./plugin-actions.js";

/**
 * 创建独立的 TypeScript 插件及示例数据
 * @param id 新插件名称，同时用作项目目录
 */
function create(id: string) {
	checkId(id);
	const root = resolve(id);
	// 同步替换扩展动作与补译包的命名空间，可选根保存在独立目录中，需显式绑定
	const files = ["index.ts", "fixtures/demo.log", "archive/batch.log", "ja.json"].map(name => ({
		name, source: readFileSync(new URL("./example/" + name, import.meta.url), "utf8").replaceAll("my-agent", id),
	}));
	mkdirSync(root);
	mkdirSync(join(root, "fixtures"));
	mkdirSync(join(root, "archive"));
	for (const { name, source } of files) writeFileSync(join(root, name), source);
	writeFileSync(join(root, "package.json"), JSON.stringify({
		name: id, version: "0.1.0", type: "module", main: "index.ts", agentInsights: { id, apiVersion: 2, entry: "index.ts" },
		dependencies: { "@agent-insights/sdk": sdk.version }
	}, null, 2) + "\n");
	console.log(tr("cli.plugin.created", "已创建 {root}", "Created {root}", { root }) + "\nainsights plugin dev ./" + id);
}

/**
 * 检查发现、解析、对象身份和取消行为，解析错误由独立 Worker 报告
 * @param config 临时运行的插件
 * @param dir 临时快照目录
 */
async function check(config: IInstallation, dir: string) {
	const start = performance.now();
	const first = await run(config);
	if (first.missing) throw new Error(tr("cli.plugin.data", "缺少测试数据，请使用 --root 指定数据目录", "Missing sample data. Set the data folder with --root."));
	const next = await run(config);
	const sessions = (data: typeof first) => JSON.stringify(data.sessions.map(row => [row.id, row.entries.map(entry => entry.id)]));
	if (sessions(first) !== sessions(next)) throw new Error(tr("cli.plugin.unstableSession", "重复发现时会话或入口标识发生变化", "Unstable session or entry IDs."));
	const entries = first.sessions.flatMap(session => session.entries);
	if (first.meta.analyzer) entries.push({ id: "empty" });
	if (!entries.length) throw new Error(tr("cli.plugin.noSamples", "缺少可解析的示例入口", "No sample entries found."));
	let count = 0;
	for (const entry of entries) {
		const configEntry = { ...config, entry };
		const a = await run({ ...configEntry, file: join(dir, "first.sqlite") });
		const b = await run({ ...configEntry, file: join(dir, "second.sqlite") });
		if (first.meta.analyzer || first.meta.analyzeOwn) {
			// 独立分析器校验空快照，附带分析器校验当前来源的已发布快照
			await run({ ...config, input: join(dir, "first.sqlite") });
		}
		if (a.digest !== b.digest) throw new Error(tr("cli.plugin.unstable", "重复解析时活动标识不稳定", "Unstable activity IDs."));
		count += a.count;
		rmSync(join(dir, "first.sqlite"));
		rmSync(join(dir, "second.sqlite"));
	}

	// 在工作进程返回之前取消，只接受取消路径产生的错误
	const controller = new AbortController();
	const pending = run(config, controller.signal);
	controller.abort();
	const cancelled = await pending.then(() => false, error => error.code === "worker.cancelled");
	if (!cancelled) throw new Error(tr("cli.plugin.cancelCheck", "插件取消校验失败", "Cancellation check failed."));
	console.log(tr("cli.plugin.passed", "检查通过 {id} · {entries} 个入口 · {count} 个活动 · {ms} ms",
		"Passed {id} · {entries} entries · {count} events · {ms} ms", { id: config.id!, entries: entries.length, count, ms: Math.round(performance.now() - start) }));
}

/**
 * 监听 TypeScript 依赖图，成功加载后才替换工作台使用的模块
 * @param pkg 开发包
 * @param launch 启动工作台并返回目录刷新方法
 * @param roots 仅本次开发进程可访问的附加根
 */
async function dev(pkg: IPackageInfo, launch: (config: IInstallation) => Promise<() => void>, roots?: Record<string, string>) {
	const dir = mkdtempSync(join(tmpdir(), "agent-insights-dev-"));
	const config = { id: pkg.id, apiVersion: pkg.apiVersion, packageVersion: pkg.version, root: pkg.root, roots, module: join(dir, "plugin.mjs") };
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
						if (report.missing) throw new Error(tr("cli.plugin.missingRoot", "缺少数据目录，请指定 --root", "Missing data directory. Specify --root."));
						renameSync(candidate, config.module);
						if (update) update();
						else update = await launch(config);
						console.log(tr("cli.plugin.loaded", "已加载 {id} · {count} 个会话 · {ms} ms", "Loaded {id} · {count} sessions · {ms} ms",
							{ id: pkg.id, count: report.sessions.length, ms: Math.round(performance.now() - start) }));
					} catch (error) {
						console.error(tr("cli.plugin.devError", "开发插件加载失败", "Plugin reload failed"), error);
					}
				});
			}
		}]
	});
	await watcher.watch();
}

/**
 * 输出已安装与待确认的版本，不读取插件运行时声明
 * @param entries 当前插件及可能的市场更新
 */
function list(entries: IPluginInfo[]) {
	if (!entries.length) console.log(tr("cli.plugin.empty", "尚未安装插件", "No plugins installed."));
	for (const item of entries) {
		const status = item.incompatible ? apiUpgrade() : item.broken ? tr("cli.plugin.tampered", "文件已变化", "Modified")
			: item.enabled ? tr("cli.plugin.enabled", "已启用", "Enabled") : tr("cli.plugin.disabled", "已禁用", "Disabled");
		console.log(item.id, status, item.name, item.version, item.source, item.root, item.digest);
		if (item.pending) console.log("  " + tr("cli.plugin.pending", "待确认", "Awaiting confirmation"), item.pending.version, item.pending.digest,
			item.pending.incompatible ? apiUpgrade() : "");
		if (item.update) console.log("  " + tr("cli.plugin.available", "可更新", "Update available"), item.update);
	}
}

/**
 * 解析明确授权的命名根，每次指定时整体替换，允许单独清空已有授权
 * @param args 插件命令参数，命名根如 `--bind logs=./sample-logs`
 */
function bindings(args: string[]) {
	const grants = new Map<string, string>();
	for (const [index, flag] of args.entries()) {
		if (flag !== "--bind" && !flag.startsWith("--bind=")) continue;
		const pair = flag === "--bind" ? args[index + 1] : flag.slice(7);
		const match = /^([a-zA-Z][\w-]*(?:\.[a-zA-Z0-9][\w-]*)*)=(.+)$/.exec(pair ?? "");
		if (!match || match[1] === "default" || grants.has(match[1]!)) throw new Error("root.binding");
		grants.set(match[1]!, resolve(match[2]!));
	}
	if (args.includes("--clear-bindings")) {
		if (grants.size) throw new Error("root.binding");
		return {};
	}
	return grants.size ? Object.fromEntries(grants) : undefined;
}

/**
 * 管理本机插件，只有显式信任、开发或主动检查时才执行外部代码
 * @param home 应用配置根目录
 * @param args 去除 plugin 前缀后的命令行
 * @param launch 启动开发工作台并返回重载回调
 */
export async function extensions(home: string, args: string[], launch: (config: IInstallation) => Promise<() => void>): Promise<void> {
	const [action, target] = args;
	const roots = bindings(args);
	const index = args.indexOf("--root");
	const root = index < 0 ? args.find(value => value.startsWith("--root="))?.slice(7) : args[index + 1];
	if (index >= 0 && (!root || root.startsWith("--"))) throw new Error(tr("cli.plugin.root", "--root 缺少数据路径", "--root requires a data directory."));
	if (action === "list") return list(plugins(home));
	if (action === "updates") return list(await checkPlugins(home));
	if (action === "search") {
		const query = args.slice(1).join(" ").toLowerCase();
		for (const item of await market()) {
			if ([item.name, item.description, item.id, item.package].join(" ").toLowerCase().includes(query)) {
				console.log(item.id, item.name, item.kind, item.version, item.description, item.kind === "language" ? "" : "market:" + item.id);
			}
		}
		return;
	}
	if (!target || target.startsWith("-") || !["create", "dev", "check", "install", "update", "enable", "disable", "remove", "restore", "confirm", "cancel"].includes(action!)) {
		throw new Error("ainsights plugin create|dev|check|install|list|search|updates|update|enable|disable|remove|restore|confirm|cancel");
	}
	if (action === "create") return create(target);
	if (action === "dev") return dev(inspect(target, root), launch, roots);
	if (action === "check") {
		const dir = mkdtempSync(join(tmpdir(), "agent-insights-check-"));
		try {
			const pkg = inspect(target, root);
			const result = await build(options(pkg));
			const module = join(dir, "plugin.mjs");
			publish(module, result.outputFiles![0]!.contents);
			const config = { id: pkg.id, apiVersion: pkg.apiVersion, packageVersion: pkg.version, root: pkg.root, roots, module };
			if (args.includes("--manifest")) {
				// 只装载和校验插件声明，不枚举用户会话或输出本机目录
				const { meta } = await run({ ...config, metadataOnly: true });
				const manifest = {
					...meta.declaration, capabilities: { source: !meta.analyzer, analyze: meta.analyzer || meta.analyzeOwn },
				};
				console.log(JSON.stringify(manifest, null, 2));
			} else await check(config, dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		return;
	}

	// 仅 CLI 解释本机目录参数，网页管理不能通过同名 npm 包触发目录安装
	const path = action === "install" && existsSync(target) ? target : action === "update" && !args[2]?.startsWith("-") ? args[2] : undefined;
	const directory = path && statSync(path).isDirectory() ? path : undefined;
	const hash = args.indexOf("--digest");
	if (hash >= 0 && !args[hash + 1]) throw new Error(tr("cli.plugin.hash", "插件摘要无效", "Invalid plugin digest."));
	await pluginAction(home, {
		action: action as IPluginRequest["action"], target, trust: args.includes("--trust"),
		digest: hash < 0 ? undefined : args[hash + 1], archive: path && !directory ? localArchive(path) : undefined
	}, true, directory, root, roots);
	list(plugins(home));
	if (action === "install" || action === "update") {
		console.log(tr("cli.plugin.review", "核对来源与摘要后，可用 enable <id> --trust 启用，或 confirm <id> --trust 确认新版",
			"Verify the source and digest before running enable <id> --trust or confirm <id> --trust."));
	}
}
