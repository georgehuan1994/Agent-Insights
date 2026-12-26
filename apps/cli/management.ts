import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "../../packages/engine/workspace.js";
import { packConflicts, setLanguagePacks, tr } from "../../packages/i18n/index.js";
import { checkPlugins, managePlugin, type IPluginRequest } from "./extensions.js";
import { installed, plugins, type IPluginInfo } from "./plugin-registry.js";
import { unsupportedPluginApi, market, type IMarketItem } from "./market.js";
import { activeLanguages, checkLanguages, installLanguage, languageProjection, languages, manageLanguage, settings } from "./settings.js";
import { applicationStatus, checkApplication, prepareApplication, restartApplication, rollbackApplication } from "./updates.js";

/** 浏览器提交的管理操作，二进制包单独走限长上传 */
interface IRequest {
	/** 操作名，如 disable */
	action: string;

	/** 插件标识、包名、应用版本或语言标签 */
	target?: string;

	/** 用户设置的语言包优先级，数值越高越优先 */
	priority?: number;

	/** 是否已明确接受此版本的第三方代码 */
	trust?: boolean;

	/** 浏览器确认页展示的模块摘要 */
	digest?: string;

	/** 单次设置变更，由配置模块校验 */
	settings?: unknown;
}

/**
 * 将管理任务的错误转换为纯文本，不返回调用栈
 * @param error 任务失败原因
 */
export function message(error: unknown) {
	if (error instanceof Error && error.message === "plugin.apiVersion") return unsupportedPluginApi();
	return error instanceof Error ? error.message : tr("cli.manage.failed", "操作失败，请重试", "Operation failed. Try again.");
}

/**
 * 仅在服务器持续无人阅读且所有任务都已结束时切换已准备版本
 * @param remote 是否为个人服务器
 * @param pending 待启动版本
 * @param idle 连续空闲时长，单位毫秒
 */
export function shouldRestart(remote: boolean, pending: string | undefined, idle: number) {
	return remote && !!pending && idle >= 120_000;
}

/** 同一工作台实例的管理操作、后台检查和跨终端状态同步 */
export class ManagementService {
	/** 启动标识，用于浏览器重连时识别服务已切换 */
	readonly instance = randomUUID();

	/** 最近一次前台阅读或业务活动的毫秒时间戳 */
	private lastUse = Date.now();

	/** 首次启动稍后检查，避免联网延迟阻塞离线首屏 */
	private nextCheck = Date.now() + 60_000;

	/** 是否已有正在提交的管理操作 */
	private busy = false;

	/** 最近一次检查到的插件版本 */
	private available: IPluginInfo[] = [];

	/** 尚待用户确认的语言包更新 */
	private dictionaries: IMarketItem[] = [];

	/** 独立更新源的最近失败信息 */
	private errors: string[] = [];

	/** 上次读取的插件配置标记 */
	private revision: string;

	/** 上次装入的语言包配置标记 */
	private languageStamp: string;

	/** 周期任务，随监听服务一起释放 */
	private readonly timer: NodeJS.Timeout;

	/**
	 * 在本机配置目录内同步工作区和更新状态
	 * @param home 配置目录
	 * @param workspace 当前的会话索引和发现任务
	 * @param remote 是否按个人服务器的空闲策略运行
	 */
	constructor(private readonly home: string, private readonly workspace: Workspace, readonly remote: boolean) {
		this.revision = this.stamp("plugins.json");
		this.languageStamp = this.stamp("languages.json");
		this.timer = setInterval(() => void this.tick().catch(error => { this.errors = [message(error)]; }), 3000);
		this.timer.unref();
	}

	/** 监听服务关闭后停止检查 */
	close() {
		clearInterval(this.timer);
	}

	/** 记录用户操作和可见标签页的心跳，普通更新轮询不调用 */
	touch() {
		this.lastUse = Date.now();
	}

	/**
	 * 识别另一个进程原子替换的配置文件
	 * @param file 配置文件名
	 */
	private stamp(file: string) {
		const info = statSync(join(this.home, file), { throwIfNoEntry: false, bigint: true });
		return info ? info.ino + "-" + info.mtimeNs : "";
	}

	/** 仅当清单确实发生变化时取消旧扫描并装入最新配置 */
	sync() {
		const next = this.stamp("plugins.json");
		const dictionary = this.stamp("languages.json");
		if (dictionary !== this.languageStamp || next !== this.revision) {
			setLanguagePacks(this.languages());
			this.languageStamp = dictionary;
			const packs = languages(this.home);
			this.dictionaries = this.dictionaries.filter(item => packs.some(pack =>
				pack.fromMarket && pack.locale === item.locale && pack.id === item.id && pack.version !== item.version));
		}
		if (this.revision !== next) {
			this.workspace.refresh(installed(this.home));
			const list = plugins(this.home);
			this.available = this.available.filter(item => list.some(current => item.id === current.id && item.version === current.version && !current.pending));
			this.revision = next;
		}
	}

	/** 返回轻量的跨标签页刷新信号，避免定期读取所有插件模块 */
	pulse() {
		this.touch();
		this.sync();
		const app = applicationStatus(this.home);
		return {
			instance: this.instance, revision: this.revision, languages: this.languageStamp + "/" + this.revision,
			available: !!(app.pending || app.available || this.dictionaries.length || this.available.some(item => item.update)),
		};
	}

	/** 读取纯数据语言资源供工作台初始化 */
	languages() {
		return activeLanguages(this.home);
	}

	/** 返回管理中心所需的状态，不触发下载 */
	status() {
		this.sync();
		const list = plugins(this.home);
		for (const item of list) {
			const known = this.available.find(entry => entry.id === item.id && entry.version === item.version);
			if (known?.update && !item.pending) item.update = known.update;
		}
		// 冲突只在启用且通过组件版本检查的译文之间产生
		const installed = languages(this.home);
		const rows = languageProjection(this.home, installed);
		return {
			plugins: list, app: applicationStatus(this.home), settings: settings(this.home),
			packs: installed.map(({ locale, id, name, version, enabled, priority }, index) => {
				const { incompatible, rejected } = rows[index]!;
				return { locale, id, name, version, enabled, priority, incompatible, rejected };
			}),
			conflicts: packConflicts(rows.flatMap(row => row.active ?? [])),
			dictionaries: this.dictionaries, errors: this.errors,
			busy: this.busy, remote: this.remote, instance: this.instance,
		};
	}

	/** 仅在配置允许时联网，自动切换前重新检查工作区和用户活动 */
	private async tick() {
		this.sync();
		if (this.busy || this.workspace.busy()) return this.touch();
		const options = settings(this.home);
		if (Date.now() >= this.nextCheck && options.check) {
			this.busy = true;
			try {
				await this.check(true);
			} finally {
				this.busy = false;
				this.touch();
			}
		}
		const state = applicationStatus(this.home);
		if (options.app && state.managed && shouldRestart(this.remote, state.pending, Date.now() - this.lastUse)) {
			this.touch();
			await restartApplication(this.home);
		}
	}

	/**
	 * 分开处理各个更新源，单个源离线不阻断其他检查
	 * @param automatic 是否按后台自动更新设置执行，手动检查只返回候选
	 */
	private async check(automatic: boolean) {
		this.nextCheck = Date.now() + 12 * 60 * 60 * 1000;
		const options = settings(this.home);
		const checks = await Promise.allSettled([
			checkApplication(this.home).then(async result => {
				if (automatic && options.app && result.available && !result.pending && result.available !== result.failed) {
					await prepareApplication(this.home, result.available);
				}
			}),
			checkPlugins(this.home, automatic && options.plugins).then(items => { this.available = items; }),
			checkLanguages(this.home, automatic && options.languages).then(items => { this.dictionaries = items; }),
		]);
		this.errors = checks.flatMap(check => check.status === "rejected" ? [message(check.reason)] : []);
		this.sync();
	}

	/**
	 * 串行提交管理请求，客户端只能指定包名、市场标识或上传的字节
	 * @param route 管理接口名
	 * @param input 限长解析后的 JSON 或压缩包
	 */
	async execute(route: string, input: unknown) {
		if (this.busy) throw new Error(tr("cli.manage.busy", "已有任务正在运行，请稍后重试", "Another task is running. Retry shortly."));
		this.busy = true;
		this.touch();
		try {
			if (route === "upload" && input instanceof Uint8Array) {
				await managePlugin(this.home, { action: "install", target: "", archive: input });
				return;
			}
			if (route === "language-upload" && input instanceof Uint8Array) {
				installLanguage(this.home, input);
				return;
			}
			const invalid = tr("cli.manage.invalid", "管理请求无效", "Invalid management request.");
			const data = input as IRequest;
			if (!data || typeof data.action !== "string") throw new Error(invalid);
			const { action, target, digest, trust } = data;
			if (target !== undefined && typeof target !== "string") throw new Error(invalid);
			if (route === "plugin" && target && ["install", "update", "enable", "disable", "remove", "restore", "confirm", "cancel"].includes(action)) {
				if (digest !== undefined && typeof digest !== "string") throw new Error(invalid);
				await managePlugin(this.home, { action: action as IPluginRequest["action"], target, trust: trust === true, digest });
			} else if (route === "language" && target) {
				await manageLanguage(this.home, action, target, data.priority);
			} else if (route === "settings" && action === "save" && data.settings) {
				settings(this.home, data.settings);
			} else if (route === "update" && action === "check") {
				await this.check(false);
			} else if (route === "update" && ["install", "restart", "rollback"].includes(action)) {
				if (action === "install") await prepareApplication(this.home, target);
				if (action === "rollback") await rollbackApplication(this.home);
				await restartApplication(this.home);
			} else throw new Error(invalid);
		} finally {
			this.busy = false;
			this.touch();
			this.sync();
		}
	}

	/** 从实例固定的来源获取可安装项目 */
	async market() {
		return market();
	}
}

/** 网页端管理模型随服务端返回值同步演进 */
export type TManagement = ReturnType<ManagementService["status"]>;
