import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gt, valid } from "semver";
import { tr } from "../../packages/i18n/index.js";
import { run, type IManifest } from "../../packages/engine/process.js";
import { rootDirectory } from "../../packages/engine/roots.js";
import { apiUpgrade, market, marketBytes, official, type IMarketItem } from "./market.js";
import { checkId, compile, digest, inspect, npmPlugin, unpack } from "./plugin-package.js";
import { bundled, commit, installation, modulePath, plugins, records, verified, type IBuild, type IPluginInfo, type IRecordEntry } from "./plugin-registry.js";

/** 网页可以发起的管理操作，来源目录与市场地址由宿主控制 */
export interface IPluginRequest {
	/** 安装、检查更新后的切换、开关、移除、恢复或处理待确认版本 */
	action: "install" | "update" | "enable" | "disable" | "remove" | "restore" | "confirm" | "cancel";

	/** 已安装标识、市场引用如 `market:reader` 或 npm 包名，上传初次安装传空串 */
	target: string;

	/** 是否明确允许以当前账户运行待授权代码 */
	trust?: boolean;

	/** 用户确认时页面展示的模块摘要，防止确认期间被其他操作替换 */
	digest?: string;

	/** 从浏览器上传的 npm 归档原始字节 */
	archive?: Uint8Array;
}

/**
 * 按市场标识定位可安装的插件，语言包不走代码加载流程
 * @param id 市场中的稳定标识
 */
async function lookup(id: string) {
	const item = (await market()).find(item => item.id === id && item.kind !== "language");
	if (!item) throw new Error(tr("cli.plugin.notFound", "市场未收录此插件或版本不兼容", "Plugin unavailable or incompatible."));
	return item;
}

/**
 * 安装新版或新插件，未确认的第三方更新保留旧版本
 * @param home 用户配置根
 * @param request 管理输入，不能指定主机读取目录
 * @param directory 仅由 CLI 传入的开发目录
 * @param root 仅由 CLI 显式设置的数据根
 * @param listing 自动更新时已核验的同一版目录条目
 */
async function install(home: string, request: IPluginRequest, directory?: string, root?: string, listing?: IMarketItem) {
	const all = records(home);
	const updating = request.action === "update";
	const prior = updating ? all.find(item => item.id === request.target) : undefined;
	let spec = request.target;
	let archive = request.archive;
	const mismatch = tr("cli.plugin.mismatch", "插件来源或身份不一致，请检查安装包", "Plugin origin or identity mismatch. Check the package.");
	if (updating && !prior) throw new Error(tr("cli.plugin.missing", "插件尚未安装", "Plugin is not installed."));

	// 按原始来源查找更新，本地导入永远不按同名 npm 包替换
	if (prior) {
		if (prior.source === "local" && !archive && !directory) throw new Error(tr("cli.plugin.reimport", "请重新提供本地插件包或目录", "Supply an updated local package or directory."));
		if (prior.source !== "local" && (archive || directory)) throw new Error(mismatch);
		if (prior.source === "market" || prior.source === "official") listing ??= await lookup(prior.id);
		if (prior.source === "npm") spec = prior.name;
	} else if (!archive && !directory && (spec.startsWith("market:") || official.has(spec))) {
		listing = await lookup(spec.replace(/^market:/, ""));
	}
	if (listing) {
		if (listing.kind === "official" && !listing.url && listing.version === official.get(listing.id)?.version) {
			if (prior || all.some(item => item.id === listing!.id)) throw new Error(tr("cli.plugin.latest", "插件已安装，当前没有新版", "Plugin is installed and up to date."));
			commit(home, undefined, bundled(listing.id));
			return;
		}
		// 官方更新的代码可自动运行，只接受市场指定并已校验摘要的制品
		if (listing.kind === "official" && !listing.url) throw new Error(mismatch);
		if (listing.url) archive = await marketBytes(listing);
		else if (listing.package) spec = listing.package + "@" + listing.version;
		else throw new Error(mismatch);
	}

	// 在独立暂存目录完成静态检查、安装和编译，所有步骤都不加载插件模块
	const temp = mkdtempSync(join(tmpdir(), "agent-insights-plugin-"));
	try {
		const folder = directory ?? (archive ? unpack(archive, temp) : await npmPlugin(spec, temp));
		const pkg = inspect(folder, root, listing);
		const source = listing ? listing.kind === "official" ? "official" : "market" : directory || archive ? "local" : "npm";
		const current = prior ?? all.find(item => item.id === pkg.id);
		if (source === "npm" && spec !== pkg.name && !spec.startsWith(pkg.name + "@")) throw new Error(mismatch);
		if (current && (pkg.id !== current.id || current.source !== source || current.name !== pkg.name && current.version !== "0.0.0")) throw new Error(mismatch);
		if (current && source === "official" && !gt(pkg.version, current.version)) throw new Error(tr("cli.plugin.latest", "插件已安装，当前没有新版", "Plugin is installed and up to date."));

		const code = await compile(pkg, directory ? undefined : temp, archive && digest(archive));
		const hash = digest(code);
		const copy: IBuild = {
			id: pkg.id, version: pkg.version, apiVersion: pkg.apiVersion, name: pkg.name, source,
			module: modulePath(home, pkg.id, hash), digest: hash
		};
		if (current?.apiVersion === 2 && current.digest === hash && verified(home, current)) throw new Error(tr("cli.plugin.duplicate", "此版本和内容已安装", "Identical package already installed."));
		if (current && source !== "official" && (current.digest !== hash || current.apiVersion !== 2)) {
			commit(home, current, { ...current, name: pkg.name, pending: copy }, code);
			return;
		}

		// 官方插件允许独立更新并继承原来的禁用选择，第三方首次安装默认禁用
		const next: IRecordEntry = {
			...copy, enabled: current?.enabled ?? source === "official", roots: current?.roots,
			root: current?.root ?? (root ? resolve(root) : directory ? pkg.root : undefined)
		};
		if (next.enabled && source === "official") {
			// 已启用的官方更新先在独立进程中验证运行声明，失败时保留当前版本
			const module = join(temp, "candidate.mjs");
			writeFileSync(module, code, { flag: "wx", mode: 0o600 });
			const result = await run({ ...installation(home, copy, next.root), module, metadataOnly: true });
			if (result.meta.version !== pkg.version) throw new Error(mismatch);
			next.roots = grantsFor(result.meta, current?.roots);
		}
		commit(home, current, next, code);
	} finally {
		rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
	}
}

/**
 * 仅继承仍有声明的授权，在切换版本前核实每个必需目录
 * @param meta 已通过执行入口校验的实际声明
 * @param previous 旧版授权
 * @param requested 用户显式指定的全量替换授权
 */
function grantsFor(meta: IManifest, previous?: Record<string, string>, requested?: Record<string, string>) {
	const declared = meta.declaration.roots ?? [];
	const allowed = new Set(declared.map(binding => binding.id));
	if (requested && Object.keys(requested).some(id => !allowed.has(id))) throw new Error("root.undeclared");
	const grants = Object.fromEntries(Object.entries(requested ?? previous ?? {}).filter(([id]) => allowed.has(id)));
	if (declared.some(({ id, required }) => required && (!Object.hasOwn(grants, id) || !rootDirectory(grants[id])))) {
		throw new Error("root.required");
	}

	// 预装插件也允许主动撤销全部附加目录，空授权必须与从未配置区分开
	return requested || previous ? grants : undefined;
}

/**
 * 执行管理命令，只有 CLI 可以指定运行主机上的插件目录和数据根
 * @param home 用户配置根
 * @param request 要执行的操作
 * @param cli 是否来自本机命令行
 * @param directory 本机开发目录
 * @param root 本次指定的数据根
 * @param roots 本机用户本次显式授权的全部附加根，缺省时保留既有授权
 */
export async function pluginAction(home: string, request: IPluginRequest, cli: boolean, directory?: string, root?: string, roots?: Record<string, string>) {
	const { action, target, trust } = request;
	if (roots && (!cli || action !== "enable" && action !== "confirm")) throw new Error("root.authorization");
	if (typeof target !== "string" || request.archive !== undefined && !(request.archive instanceof Uint8Array)) throw new Error("Invalid plugin request");
	if (action === "install" || action === "update") return install(home, request, directory, root);
	checkId(target, true);
	const current = records(home).find(item => item.id === target);
	if (action === "restore") {
		const base = bundled(target);
		base.enabled = current?.enabled ?? true;
		base.root = current?.root;
		// 恢复预装版本时只保留发行配置仍承认的授权，已撤销的根不能被默认值重新打开
		if (current?.roots !== undefined) {
			const declared = installation(home, base).roots ?? {};
			base.roots = Object.fromEntries(Object.entries(current.roots).filter(([id]) => Object.hasOwn(declared, id)));
		}
		return commit(home, current, base);
	}
	if (!current) throw new Error(tr("cli.plugin.missing", "插件尚未安装", "Plugin is not installed."));
	if (action === "remove") return commit(home, current, current.source === "official" ? { ...bundled(target), enabled: false, removed: true } : undefined);
	if (action === "disable") return commit(home, current, { ...current, enabled: false });
	if (action === "cancel") return commit(home, current, { ...current, pending: undefined });
	if (action !== "enable" && action !== "confirm") throw new Error("Invalid plugin action");

	// 确认版本只切换指定副本，不能因旧页面上的确认而运行新上传的代码
	const candidate = action === "confirm" ? current.pending : current;
	if (!candidate) throw new Error(tr("cli.plugin.notPending", "没有待确认的版本", "No pending version."));
	if (candidate.apiVersion !== 2) throw new Error(apiUpgrade());
	if (candidate.source !== "official" && (trust !== true || (!cli || request.digest !== undefined) && request.digest !== candidate.digest)) {
		throw new Error(tr("cli.plugin.trust", "插件可使用本机账户权限运行代码，请确认来源并传入 --trust 和对应摘要", "The plugin runs with your account privileges. Review the source and confirm with --trust and its digest."));
	}
	if (!verified(home, candidate)) throw new Error(tr("cli.plugin.changed", "插件文件已变化，请重新安装", "Plugin files changed. Reinstall the plugin."));
	const data = root ? resolve(root) : current.root;
	const result = await run({ ...installation(home, candidate, data), metadataOnly: true });
	if (candidate.source === "official" && result.meta.version !== candidate.version) {
		throw new Error(tr("cli.plugin.version", "插件声明与发布版本不匹配", "Plugin version mismatch."));
	}

	// 只随授权版本提交 Worker 核验过的纯数据目录，新版未声明消息时必须清除旧目录
	commit(home, current, { ...candidate, root: data, roots: grantsFor(result.meta, current.roots, roots),
		messages: result.meta.declaration.messages,
		enabled: action === "enable" || current.enabled });
}

/**
 * 网页管理入口，不解释用户输入为服务器上的文件路径
 * @param home 用户配置根
 * @param request 管理指令或上传包
 */
export function managePlugin(home: string, request: IPluginRequest) {
	return pluginAction(home, request, false);
}

/**
 * 仅按原始安装来源查询更高的兼容版本，只有经过官方身份核对的插件可以自动更新
 * @param home 用户配置根
 * @param auto 是否允许自动切换到新版官方插件
 */
export async function checkPlugins(home: string, auto = false): Promise<IPluginInfo[]> {
	const entries = plugins(home);
	const catalog = await market();
	const updates = new Map<string, string>();
	for (const entry of entries) {
		if (entry.source === "local") continue;
		const item = catalog.find(item => item.id === entry.id && item.apiVersion === 2);
		if (entry.source !== "npm" && (!item || item.kind === "language" || item.package && item.package !== entry.name)) continue;
		const version = entry.source === "npm" ? await npmPlugin(entry.name) : item!.version;
		if (!valid(version) || !gt(version, entry.version)) continue;
		if (auto && entry.source === "official" && item?.kind === "official") {
			await install(home, { action: "update", target: entry.id }, undefined, undefined, item);
		} else updates.set(entry.id, version);
	}
	return plugins(home).map(item => ({ ...item, update: updates.get(item.id) }));
}
