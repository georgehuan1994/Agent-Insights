import { useEffect, useRef, useState } from "react";
import { pagesMode } from "./host.ts";
import { create } from "zustand";
import type { TManagement, ManagementService } from "../cli/management.ts";
import type { IMarketItem } from "../cli/market.ts";
import type { IPluginInfo } from "../cli/plugin-registry.ts";
import { Dialog, Summary } from "./display.tsx";
import { AgentLogo } from "./agent-logos.tsx";
import { Settings, Refresh } from "./icons.ts";
import { getLocale, refreshWebLanguages, tr, useLocale, type ILanguagePack } from "./i18n.ts";
import { api, discover, openSettings, update, useApp } from "./model.ts";
import { canToggleUpdate, type TUpdateKey } from "./settings-model.ts";
import "./management.css";

/** 是否提供实例管理服务，演示和插件开发模式不访问个人配置 */
export const managed = !pagesMode && document.documentElement.dataset.managed === "true";
let previous: ReturnType<ManagementService["pulse"]> | undefined;
let checking = false;

/**
 * 发送同源 JSON 或原始归档，失败信息仅以纯文本呈现
 * @param route 受控管理接口
 * @param content 指令对象或本机选中的压缩包
 */
async function post<T>(route: string, content: object): Promise<T> {
	const file = content instanceof File;
	const response = await fetch("/api/" + route, {
		method: "POST", headers: { "x-agent-insights": "1", "x-agent-insights-language": getLocale(), "Content-Type": file ? "application/octet-stream" : "application/json" },
		body: file ? content : JSON.stringify(content),
	});
	const result = await response.json();
	if (!response.ok) throw new Error(result.error);
	return result;
}

/** 前台标签页报告阅读状态，切回已重启的服务时保留原有地址及定位参数 */
async function pulse() {
	if (document.hidden || checking) return;
	checking = true;
	try {
		const next = await post<ReturnType<ManagementService["pulse"]>>("visible", {});
		if (previous && previous.instance !== next.instance) return window.location.reload();
		if (previous && previous.revision !== next.revision) void discover();
		if (previous && previous.languages !== next.languages) await refreshWebLanguages(() => api<ILanguagePack[]>("languages", {}));
		document.documentElement.toggleAttribute("data-updates", next.available);
		previous = next;
	} catch {
		// 启动器切换端口期间保留当前视图，等下次心跳恢复
	} finally {
		checking = false;
	}
}

if (managed) {
	void pulse();
	document.addEventListener("visibilitychange", pulse);
	window.setInterval(pulse, 15_000);
}

/** 管理中心和设置页共享的实例状态，切换入口时继续跟踪已提交的任务 */
interface IManagement {
	/** 服务最近确认的配置和安装清单，首次读取前为空 */
	state?: TManagement;

	/** 是否正在提交本页发起的管理任务 */
	working: boolean;

	/** 是否正在等候启动器切换应用版本 */
	restarting: boolean;

	/** 最近一次读取是否失败 */
	readFailed: boolean;

	/** 更新设置保存失败的原因，后台读取成功后仍保留到用户重试 */
	saveError: string;
}

const useManagementState = create<IManagement>(() => ({ working: false, restarting: false, readFailed: false, saveError: "" }));
const setManagement = useManagementState.setState;
let reading: AbortController | undefined;

/**
 * 读取实例状态，避免慢速轮询覆盖后续写入的确认结果
 * @param force 是否取消正在进行的轮询并立即重试
 */
async function refresh(force = false) {
	const { working, restarting } = useManagementState.getState();
	if (!managed || working || restarting || (reading && !force)) return;

	// 保存或手动重试时会取消旧读取，已收到响应的请求也需核对是否仍然有效
	reading?.abort();
	const current = new AbortController();
	reading = current;
	try {
		const state = await api<TManagement>("management", {}, current.signal);
		if (reading === current) setManagement({ state, readFailed: false });
	} catch {
		if (reading === current) setManagement({ readFailed: true });
	} finally {
		if (reading === current) reading = undefined;
	}
}

/**
 * 仅由前台的管理中心或设置页轮询，重新进入时同步 CLI 的修改
 * @param active 是否需要展示当前实例的状态
 */
function useManagement(active: boolean) {
	const status = useManagementState();
	useEffect(() => {
		if (!managed || !active) return;
		// 重新进入时取最新值，避免沿用上次离开时仍在等待的请求
		void refresh(true);
		const timer = window.setInterval(() => {
			if (!document.hidden) void refresh();
		}, 5000);
		return () => window.clearInterval(timer);
	}, [active]);
	return status;
}

/**
 * 串行提交管理任务，使用服务返回的完整状态同步两个入口
 * @param route 受控管理接口
 * @param input 本次变更或上传的插件归档
 * @param restart 是否需要等候应用重新就绪
 */
async function submit(route: string, input: object, restart = false) {
	const { working, restarting, state } = useManagementState.getState();
	if (!managed || working || restarting || state?.busy) return;

	// 写入开始后停止旧轮询，直到服务确认操作结果才恢复读取
	reading?.abort();
	reading = undefined;
	setManagement({ working: true });
	try {
		const next = await post<TManagement>(route, input);
		setManagement({ state: next, readFailed: false, restarting: !!(restart && next.app.pending && next.app.managed) });

		// 仅在清单实际变动后同步会话或词典，修改更新开关不重新加载当前会话
		if (route === "plugin" || route === "upload") void discover();
		if (route === "language" || route === "language-upload") await refreshWebLanguages(() => api<ILanguagePack[]>("languages", {}));
		void pulse();
		return next;
	} finally {
		setManagement({ working: false });
	}
}

/**
 * 仅提交本次变动的开关，失败时保留提示并重新核对服务端实际值
 * @param key 更新选项的名称，如 `check`
 * @param value 是否开启该选项
 */
async function save(key: TUpdateKey, value: boolean) {
	const { state, readFailed } = useManagementState.getState();
	if (!state || readFailed || !canToggleUpdate(key, state.settings.check)) return;
	setManagement({ saveError: "" });
	try {
		await submit("settings", { action: "save", settings: { [key]: value } });
	} catch (reason) {
		// 服务返回的业务错误直接展示，网络中断等浏览器错误使用本地化提示
		const message = reason instanceof Error && reason.name === "Error" ? reason.message : "";
		setManagement({ saveError: message || tr("web.manage.saveFailed", "保存失败，请重试", "Unable to save. Try again.") });
		void refresh();
	}
}

/** 重新读取服务确认的值，避免在连接中断后重复提交可能已生效的修改 */
function retry() {
	setManagement({ saveError: "" });
	void refresh(true);
}

/**
 * 读取设置页可调整的更新策略，管理中心打开时由弹窗接管轮询
 * @param active 是否正在显示设置页
 */
export function useUpdateSettings(active: boolean) {
	const dialog = useApp(s => !!s.management);
	const { state, working, restarting, readFailed, saveError } = useManagement(active && !dialog);
	return {
		settings: state?.settings,
		readFailed,
		busy: working || restarting || (!readFailed && !!state?.busy),
		error: saveError || (readFailed ? tr("web.manage.failed", "读取失败，请稍后重试", "Unable to load. Try again.") : ""),
		remote: state?.remote ?? document.documentElement.dataset.server === "true",
		retry, save,
	};
}

/**
 * 明确展示待授权的代码来源、版本和摘要
 * @param item 已安装的插件及待确认更新
 * @param pending 是否为替换已有版本
 */
function approve(item: IPluginInfo, pending: boolean) {
	const version = pending ? item.pending! : item;
	return window.confirm([
		tr("web.manage.trustRisk", "此插件将以运行服务的账户权限执行代码。只允许你信任的版本。", "This code runs with the server account’s privileges. Only allow versions you trust."),
		item.source + " · " + item.name + "@" + version.version, "SHA-256 " + version.digest,
	].join("\n\n"));
}

/** 在状态侧栏打开管理中心，演示和开发工作区不读取个人清单 */
export function Management() {
	useLocale();
	if (!managed) return null;
	return <button className="manage-open" onClick={() => update({ management: "installed" })}>
		<Settings/>{tr("web.manage.open", "管理插件与更新", "Manage plugins & updates")}
	</button>;
}

/** 在工作区保留管理中心的市场搜索和未提交包名，允许设置页直接打开指定页签 */
export function ManagementDialog() {
	const locale = useLocale();
	const tab = useApp(s => s.management);
	const { state, working, restarting, readFailed } = useManagement(!!tab);
	const [items, setItems] = useState<IMarketItem[]>();
	const [spec, setSpec] = useState("");
	const [query, setQuery] = useState("");
	const [error, setError] = useState("");
	const upload = useRef<HTMLInputElement>(null);
	const languageUpload = useRef<HTMLInputElement>(null);
	const app = state?.app;
	const busy = working || state?.busy;
	const names = {
		installed: tr("web.manage.installed", "已安装", "Installed"),
		market: tr("web.manage.market", "插件市场", "Marketplace"),
		updates: tr("web.manage.updates", "更新", "Updates"),
		languages: tr("web.manage.languages", "语言", "Languages"),
	};
	const install = tr("web.manage.install", "安装", "Install");
	const remove = tr("web.manage.remove", "卸载", "Uninstall");
	const upgrade = tr("web.manage.update", "更新至", "Update to");
	const loading = tr("web.manage.loading", "正在读取…", "Loading…");
	const failed = tr("web.manage.failed", "读取失败，请稍后重试", "Unable to load. Try again.");
	const restore = tr("web.manage.restore", "恢复预装版", "Restore bundled version");

	useEffect(() => {
		if (!restarting) return;

		// 切换前若创建恢复点失败，旧实例会继续运行，允许用户检查失败原因并重试
		const timer = window.setInterval(pulse, 1000);
		const timeout = window.setTimeout(() => {
			setManagement({ restarting: false });
			setError(tr("web.manage.timeout", "重连超时，请检查运行版本后重试", "Reconnect timed out. Check the running version and retry."));
		}, 60_000);
		return () => {
			window.clearInterval(timer);
			window.clearTimeout(timeout);
		};
	}, [restarting]);

	/** 仅在用户打开市场时联网，离线时由服务返回随附的基线目录 */
	async function browse() {
		setItems(undefined);
		setError("");
		try {
			setItems(await api<IMarketItem[]>("market", {}));
		} catch {
			setError(failed);
			setItems([]);
		}
	}

	/**
	 * 执行管理操作并将安装结果展示在仍然打开的管理中心
	 * @param route 受控的管理路径
	 * @param input 操作参数或上传包
	 * @param restart 是否等候应用重新就绪
	 * @returns 服务是否确认完成操作，未提交或失败时保留表单输入
	 */
	async function run(route: string, input: object, restart = false) {
		setError("");
		try {
			const next = await submit(route, input, restart);

			// 任务结束前用户可能已关闭管理中心，避免重新弹出窗口
			if (next && useApp.getState().management && (route === "plugin" || route === "upload")) {
				update({ management: "installed" });
			}
			return !!next;
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : failed);
			return false;
		}
	}

	/**
	 * 提交插件操作，授权与当前显示的具体摘要绑定
	 * @param item 当前清单项
	 * @param action 指定操作
	 */
	function plugin(item: IPluginInfo, action: string) {
		if (action === "remove" && !window.confirm(remove + " " + item.name + "?")) return;
		const trust = item.source !== "official" && (action === "enable" || action === "confirm");
		if (trust && !approve(item, action === "confirm")) return;
		void run("plugin", { action, target: item.id, trust, digest: action === "confirm" ? item.pending?.digest : item.digest });
	}

	/**
	 * 切换运行版本前提示页面会短暂断开连接
	 * @param action 安装、重启或回滚
	 */
	function switchVersion(action: string) {
		if (!window.confirm(tr("web.manage.changeVersion", "确认更改应用版本？应用可能重启，浏览器会在原地址重新连接。", "Change the application version? The app may restart. This page will reconnect at the same address."))) return;
		void run("update", { action, target: action === "install" ? app?.available : undefined }, true);
	}

	if (!managed || !tab) return null;
	const list = new Intl.ListFormat(locale);
	return <Dialog title={tr("web.manage.title", "管理中心", "Management")} onClose={() => {
		setError("");
		update({ management: undefined });
	}}>
		<div className="manage">
			<nav>{(Object.keys(names) as (keyof typeof names)[]).map(id => <button key={id} aria-pressed={tab === id} onClick={() => {
				update({ management: id });
				setError("");
				if (id === "market" && !items) void browse();
			}}>{names[id]}</button>)}</nav>
			{(error || readFailed) && <p role="alert" className="failed">{error || failed}</p>}
			{(busy || restarting) && <p role="status">{restarting ? tr("web.manage.restarting", "正在重连工作台…", "Reconnecting…")
				: tr("web.manage.working", "正在处理…", "Working…")}</p>}
			<div className="scroll" key={tab}>
				{!state || !app ? <p>{loading}</p> : <fieldset disabled={busy || restarting}>
					{tab === "installed" && <>
						<form onSubmit={async event => {
							event.preventDefault();
							if (spec.trim() && await run("plugin", { action: "install", target: spec.trim() })) setSpec("");
						}}>
							<input aria-label={tr("web.manage.npm", "npm 包名", "npm package")} placeholder="@scope/plugin@1.0.0" value={spec} onChange={event => setSpec(event.target.value)}/>
							<button type="submit" disabled={!spec.trim()}>{tr("web.manage.npmInstall", "从 npm 安装", "Install from npm")}</button>
							<button type="button" onClick={() => upload.current?.click()}>{tr("web.manage.upload", "上传 .tgz", "Upload .tgz")}</button>
							<input ref={upload} type="file" hidden accept=".tgz" onChange={event => {
								const file = event.target.files?.[0];
								event.target.value = "";
								if (!file) return;
								if (file.size > 16 * 1024 * 1024 || !file.name.toLowerCase().endsWith(".tgz")) return setError(tr("web.manage.size", "请上传不超过 16 MiB 的 .tgz 文件", "Choose a .tgz file up to 16 MiB."));
								void run("upload", file);
							}}/>
						</form>
						<p>{tr("web.manage.trustHelp", "第三方插件按版本授权。只有确认信任后，插件才能用服务账户的权限运行。", "Third-party plugins run with the server account’s privileges. Each version requires your approval.")}</p>
						{!state.plugins.length && <p>{tr("web.manage.empty", "还没有插件。前往插件市场恢复预装插件。", "No plugins installed. Visit the marketplace to restore bundled plugins.")}</p>}
						{state.plugins.map(item => <article key={item.id} data-id={item.id}>
							<div className="manage-identity">
								<AgentLogo plugin={item.id}/>
								<div>
									<strong>{item.product ?? item.name}</strong> <code>{item.version}</code>
									<small>{item.source === "official" ? tr("web.manage.official", "官方", "Official") : item.source === "local" ?
										tr("web.manage.file", "本地", "Local") : item.source === "market" ? tr("web.manage.thirdParty", "第三方", "Third-party") : "npm"}
										{" · "}<span className={item.incompatible || item.broken ? "failed" : item.enabled ? "ready" : ""}>
											{item.incompatible ? tr("web.manage.oldApi", "请重新安装 API 2 版本的插件", "Reinstall a plugin built for API 2") : item.broken ? tr("web.manage.broken", "文件异常", "Invalid files") :
											item.enabled ? tr("web.manage.enabled", "已启用", "Enabled") : tr("web.manage.disabled", "已禁用", "Disabled")}</span></small>
									<details><Summary>{tr("web.manage.info", "安装详情", "Installation details")}</Summary>
										<small>{item.id} · {item.name}</small>
										<small>{item.root}</small>
										{item.digest && <small>SHA-256 · <code>{item.digest}</code></small>}
									</details>
								</div>
							</div>
							{item.update && <button onClick={() => plugin(item, "update")}>{upgrade} {item.update}</button>}
							{item.source === "official" && (item.incompatible || item.broken || item.digest) && <button onClick={() => plugin(item, "restore")}>{restore}</button>}
							<button disabled={(item.incompatible || item.broken) && !item.enabled} onClick={() => plugin(item, item.enabled ? "disable" : "enable")}>
								{item.enabled ? tr("web.manage.disable", "禁用", "Disable") : item.source === "official"
									? tr("web.manage.enable", "启用", "Enable") : tr("web.manage.trustEnable", "启用", "Enable")}</button>
							<button className="remove" onClick={() => plugin(item, "remove")}>{remove}</button>
							{item.pending && <aside><code>{item.pending.version} · {item.pending.digest}</code>
								{item.pending.incompatible ? tr("web.manage.oldApi", "请重新安装 API 2 版本的插件", "Reinstall a plugin built for API 2") :
									<button onClick={() => plugin(item, "confirm")}>{tr("web.manage.reviewTrust", "审阅并确认", "Review & confirm")}</button>}
								<button onClick={() => plugin(item, "cancel")}>{tr("web.manage.cancel", "取消更新", "Cancel update")}</button></aside>}
						</article>)}
					</>}
					{tab === "market" && <>
						<div className="row"><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={tr("web.manage.search", "搜索插件和语言包", "Search plugins and languages")}/>
							<button onClick={() => void browse()}><Refresh/>{tr("web.manage.refresh", "刷新", "Refresh")}</button></div>
						{!items && <p>{loading}</p>}
						{items?.filter(item => [item.id, item.locale, item.name, item.description, item.package].join(" ").toLowerCase().includes(query.toLowerCase())).map(item => {
							const language = item.kind === "language";
							const id = language ? item.locale + ":" + item.id : item.id;
							const current = language ? state.packs.find(pack => pack.locale === item.locale && pack.id === item.id) : state.plugins.find(plugin => plugin.id === item.id);
							return <article key={id}><div><strong>{item.name}</strong> <code>{item.version}</code>
								<small>{language ? names.languages : item.kind === "official" ? tr("web.manage.official", "官方", "Official") : tr("web.manage.thirdParty", "第三方", "Third-party")} · {language ? id : item.package}</small>
								<small>{item.description}</small></div>
								{current ? <small>{names.installed} · {current.version}</small> : <>
									{item.kind === "official" && <button onClick={() => void run("plugin", { action: "restore", target: item.id })}>{restore}</button>}
									<button onClick={() => void run(language ? "language" : "plugin", { action: "install", target: language ? id : "market:" + id })}>{install}</button>
								</>}
							</article>;
						})}
					</>}
					{tab === "updates" && <>
						<article><div><strong>Agent Insights</strong> <code>{app.current}</code>
							<small>{tr("web.manage.launcher", "启动器", "Launcher")} {app.launcher} · {app.checkedAt ? new Date(app.checkedAt).toLocaleString(locale) : tr("web.manage.unchecked", "尚未检查", "Not checked yet")}</small>
							{app.job && <small>{app.job.version} · {{
								preparing: tr("web.manage.preparing", "准备中", "Preparing"),
								ready: tr("web.manage.ready", "等待重启", "Ready to restart"),
								restarting: tr("web.manage.switching", "正在重启", "Restarting"),
								applied: tr("web.manage.applied", "已生效", "Applied"),
								failed: tr("web.manage.failedUpdate", "更新失败", "Update failed"),
								"rolled-back": tr("web.manage.rolledBack", "已回滚", "Rolled back"),
							}[app.job.phase]}</small>}
							{app.error && <small className="failed">{app.error}</small>}
						</div><button onClick={() => void run("update", { action: "check" })}><Refresh/>{tr("web.manage.check", "检查更新", "Check for updates")}</button></article>
						<div className="manage-buttons">
							{app.available && !app.pending && <button onClick={() => switchVersion("install")}>{upgrade} {app.available}</button>}
							{app.pending && app.managed && <button onClick={() => switchVersion("restart")}>{tr("web.manage.restart", "立即重启", "Restart now")} · {app.pending}</button>}
							{(app.pending || app.previous) && <button onClick={() => switchVersion("rollback")}>{app.pending ? tr("web.manage.cancel", "取消更新", "Cancel update") : tr("web.manage.rollback", "回滚至", "Roll back to") + " " + app.previous}</button>}
						</div>
						{state.errors.filter(e => e !== app.error).map((e, i) => <p key={i} className="failed">{e}</p>)}
						{state.plugins.filter(item => item.update).map(item => <article key={item.id}><div>{item.name}</div><button onClick={() => plugin(item, "update")}>{upgrade} {item.update}</button></article>)}
						{state.dictionaries.map(item => <article key={item.locale + ":" + item.id}><div>{item.name}<small>{item.locale}:{item.id}</small></div><button onClick={() => void run("language", { action: "update", target: item.locale + ":" + item.id })}>{upgrade} {item.version}</button></article>)}
						<button className="manage-settings" onClick={() => openSettings("updates")}>
							<Settings/>{tr("web.manage.configureUpdates", "配置自动更新", "Configure automatic updates")}
						</button>
					</>}
					{tab === "languages" && <>
						<button className="manage-settings" onClick={() => openSettings("language")}>
							<Settings/>{tr("web.manage.configureLanguage", "设置显示语言", "Set display language")}
						</button>
						<button onClick={() => languageUpload.current?.click()}>{tr("web.manage.importLanguage", "导入 JSON 语言包", "Import language pack (.json)")}</button>
						<input ref={languageUpload} type="file" accept=".json" hidden onChange={event => {
							const file = event.target.files?.[0];
							event.target.value = "";
							if (!file) return;
							if (file.size > 2 * 1024 * 1024 || !file.name.toLowerCase().endsWith(".json")) {
								return setError(tr("web.manage.languageSize", "请选择不超过 2 MiB 的 JSON 文件", "Choose a JSON file up to 2 MiB."));
							}
							void run("language-upload", file);
						}}/>
						{[["en", "English"], ["zh-CN", "简体中文"]].map(([id, name]) =>
							<article key={id}><div><strong>{name}</strong> <code>{id}</code>
								<small>{tr("web.manage.bundled", "内置", "Built-in")}</small></div></article>)}
						{state.packs.map(pack => {
							const target = pack.locale + ":" + pack.id;
							return <article key={target} data-pack={target}>
								<div><strong>{pack.name}</strong> <code dir="ltr">{target}</code>
									<small>{pack.version} · {pack.enabled ? tr("web.manage.enabled", "已启用", "Enabled") : tr("web.manage.disabled", "已禁用", "Disabled")}</small>
									{pack.incompatible.length > 0 && <small className="failed">
										{tr("web.manage.incompatible", "未匹配版本的组件 {components}", "Incompatible components {components}", { components: list.format(pack.incompatible) })}
									</small>}
									{pack.rejected.length > 0 && <small className="failed">
										{tr("web.manage.rejected", "已跳过无效译文 {keys}", "Skipped invalid translations {keys}", { keys: list.format(pack.rejected) })}
									</small>}
								</div>
								<form key={pack.priority} className="manage-priority" onSubmit={event => {
									event.preventDefault();
									const priority = Number(new FormData(event.currentTarget).get("priority"));
									if (priority !== pack.priority) void run("language", { action: "priority", target, priority });
								}}>
									<label>{tr("web.manage.priority", "优先级", "Priority")}
										<input type="number" name="priority" step="1" min={Number.MIN_SAFE_INTEGER} max={Number.MAX_SAFE_INTEGER} required defaultValue={pack.priority}/>
									</label>
									<button type="submit">{tr("web.manage.applyPriority", "应用", "Apply")}</button>
								</form>
								<button onClick={() => void run("language", { action: pack.enabled ? "disable" : "enable", target })}>
									{pack.enabled ? tr("web.manage.disable", "禁用", "Disable") : tr("web.manage.enable", "启用", "Enable")}</button>
								<button className="remove" onClick={() => void run("language", { action: "remove", target })}>{remove}</button>
							</article>;
						})}
						{state.packs.length > 0 && <p>{tr("web.manage.priorityHint", "优先使用较高优先级的译文。同级按包标识升序选择。", "Higher priority wins. Ties use ascending pack ID.")}</p>}
						{state.conflicts.length > 0 && <details className="manage-conflicts">
							<Summary>{tr("web.manage.conflicts", "查看冲突译文", "Translation conflicts")}</Summary>
							{state.conflicts.map(item => <article key={item.locale + ":" + item.key} data-conflict={item.key}>
								<div><code dir="ltr">{item.locale} · {item.key}</code>
									<small>{tr("web.manage.winner", "生效来源 {id}", "Active source {id}", { id: item.winner })}</small>
									<small>{tr("web.manage.overridden", "被覆盖 {ids}", "Overridden {ids}", { ids: list.format(item.overridden) })}</small>
								</div>
							</article>)}
						</details>}
						<button onClick={() => { update({ management: "market" }); void browse(); }}>{tr("web.manage.more", "获取更多语言包", "Get more languages")}</button>
					</>}
				</fieldset>}
			</div>
		</div>
	</Dialog>;
}
