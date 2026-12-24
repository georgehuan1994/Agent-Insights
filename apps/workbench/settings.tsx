import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "./display.tsx";
import { changeLanguage, languagePreference, languages, tr, useLanguageVersion } from "./i18n.ts";
import { ExternalLink, Refresh, Search, X } from "./icons.ts";
import { managed, useUpdateSettings } from "./management.tsx";
import { quantity, w } from "./messages.ts";
import { update, useApp, type ISettingsTab } from "./model.ts";
import { canToggleUpdate, settingsGroups, type ISetting, type TCategory } from "./settings-model.ts";
import "./settings.css";

/** 设置页与快捷菜单共用的工作台偏好及操作 */
export interface IPreferences {
	/** 是否使用浅色主题 */
	light: boolean;

	/** 切换工作台和时间轴的明暗主题 */
	theme: () => void;

	/** 恢复默认布局并保留主题 */
	reset: () => void;
}

/** 异步定位前重新核对弹层状态，避免菜单、抽屉或管理中心丢失焦点 */
function canFocusSettings() {
	const { management, modal, drawer } = useApp.getState();
	return !management && !modal && !drawer && !document.querySelector('[role="menu"], [role="dialog"]');
}

/**
 * 在同一列展示可搜索的设置，切回会话时保留查询和阅读位置
 * @param props 工作区的定位请求和浏览器偏好
 */
export function SettingsPage({ active, target, light, theme, reset }: ISettingsTab & IPreferences) {
	const version = useLanguageVersion();
	const { settings, busy, readFailed, remote, error, retry, save } = useUpdateSettings(active);
	const [query, setQuery] = useState("");
	const [category, setCategory] = useState("common");
	const scroll = useRef<HTMLDivElement>(null);
	const search = useRef<HTMLInputElement>(null);
	const handled = useRef<ISettingsTab["target"]>(undefined);
	const position = useRef({ id: "common", offset: 0 });
	const saved = useRef(position.current);
	const term = query.trim();
	const groups = useMemo(() => settingsGroups(term, managed, remote), [term, version, remote]);
	const count = groups.reduce((sum, group) => sum + group.items.length, 0);
	const searchLabel = tr("web.settings.search", "搜索设置", "Search settings");
	const clearLabel = tr("web.settings.clear", "清除搜索", "Clear search");

	/**
	 * 记录开始搜索前的滚动位置，清空查询后从原处继续阅读
	 * @param value 用户输入或清除后的搜索词
	 */
	function filter(value: string) {
		if (!term && value.trim()) saved.current = position.current;
		setQuery(value);
	}

	/** 清空查询并将键盘焦点交回搜索框 */
	function clear() {
		filter("");
		search.current?.focus();
	}

	/** 以越过列表顶端的最后一组为当前分类，容许缩放产生的亚像素误差 */
	function syncCategory() {
		const list = scroll.current!;
		const sections = list.querySelectorAll<HTMLElement>("[data-section]");
		const current = Array.from(sections).findLast(section => section.offsetTop <= list.scrollTop + 1);
		const id = current?.dataset.section ?? "";
		position.current = { id, offset: current ? Math.max(0, list.scrollTop - current.offsetTop) : 0 };
		setCategory(id);
	}

	/**
	 * 以分类为锚点滚动设置列表，避免窄屏换行或翻译变长时退回上一分类
	 * @param id 目标分类的稳定标识，空串表示列表开头
	 * @param offset 自分类顶部向下偏移的像素数
	 */
	function jump(id: string, offset = 0) {
		const list = scroll.current!;
		const group = list.querySelector<HTMLElement>("#settings-" + id);
		list.scrollTop = group ? group.offsetTop + Math.min(offset, group.offsetHeight - 2) : 0;
		syncCategory();
	}

	// 搜索结果从头阅读，清空时恢复搜索前的分类与偏移
	useLayoutEffect(() => {
		if (term) jump("");
		else jump(saved.current.id, saved.current.offset);
	}, [term]);

	// 观察各组高度，用户主动滚动时只更新锚点，不主动跳转
	useLayoutEffect(() => {
		const list = scroll.current!;
		const observer = new ResizeObserver(() => jump(position.current.id, position.current.offset));
		observer.observe(list);
		for (const section of list.querySelectorAll("[data-section]")) observer.observe(section);
		jump(position.current.id, position.current.offset);
		return () => observer.disconnect();
	}, [groups]);

	// 从管理中心直达原分类，只有当前搜索挡住目标时才清除筛选
	useLayoutEffect(() => {
		if (!active || !target || target === handled.current) return;
		const id = target.item;
		if (term && id !== "search" && !groups.some(group => group.id === id &&
			group.items.some(item => item.key === (id === "updates" ? "check" : "display-language")))) {
			setQuery("");
			return;
		}

		// 等菜单和弹窗归还焦点后再定位，更新配置未加载时先聚焦分组
		const frame = requestAnimationFrame(() => {
			handled.current = target;
			if (!canFocusSettings()) return;
			if (id === "search") return search.current?.focus();
			jump(id);
			const list = scroll.current!;
			const control = list.querySelector<HTMLElement>(id === "updates" ? "#settings-check:enabled" : "#settings-display-language");
			(control ?? list.querySelector<HTMLElement>("#settings-" + id))?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [active, target, term, groups]);

	// 异步读取结束后仅在用户仍停留于更新分组时接续聚焦
	useLayoutEffect(() => {
		if (active && target?.item === "updates" && settings && !busy && !readFailed && document.activeElement?.id === "settings-updates" && canFocusSettings()) {
			scroll.current?.querySelector<HTMLInputElement>("#settings-check")?.focus({ preventScroll: true });
		}
	}, [active, target, settings, busy, readFailed]);

	/**
	 * 为常用项和原分类分别关联标签与控件，实际偏好只保留一份
	 * @param item 当前设置的标识和本地化文案
	 * @param group 控件所在的分类
	 */
	function row(item: ISetting, group: TCategory) {
		const { key, label, description, action } = item;
		const id = (group === "common" ? "settings-common-" : "settings-") + key;
		const hint = id + "-hint";
		if (key === "theme" || key === "display-language") return <div key={key} className="setting-row">
			<label htmlFor={id}>{label}</label>
			<p id={hint}>{description}</p>
			<div className="setting-controls">
				{key === "theme" ? <select id={id} aria-describedby={hint} value={light ? "light" : "dark"} onChange={theme}>
					<option value="dark">{tr("web.settings.dark", "深色", "Dark")}</option>
					<option value="light">{tr("web.settings.light", "浅色", "Light")}</option>
				</select> : <select id={id} aria-describedby={hint} value={languagePreference()} onChange={event => changeLanguage(event.target.value)}>
					<option value="auto">{w("followBrowser")}</option>
					{languages().map(([locale, name]) => <option key={locale} value={locale}>{name}</option>)}
				</select>}
				{action && group === "language" && <button className="settings-link" onClick={() => update({ management: "languages" })}>
					{action}<ExternalLink/>
				</button>}
			</div>
		</div>;
		if (key === "reset") return <div key={key} className="setting-row">
			<strong>{label}</strong>
			<p id={hint}>{description}</p>
			<button id={id} className="settings-action" aria-describedby={hint} onClick={reset}><Refresh/>{action}</button>
		</div>;

		// 关闭自动检查时保留服务返回的各项偏好，重新启用后恢复原状态
		if (!settings) return null;
		return <div key={key} className="setting-row setting-check">
			<label><input type="checkbox" id={id} aria-describedby={hint} checked={settings[key]}
				disabled={busy || readFailed || !canToggleUpdate(key, settings.check)}
				onChange={event => save(key, event.target.checked)}/>{label}</label>
			<p id={hint}>{description}</p>
		</div>;
	}

	return <div className="settings-page">
		<div className="settings-body">
			<div className="input settings-search">
				<Search/>
				<input type="search" ref={search} id="settings-search" aria-label={searchLabel} placeholder={searchLabel} value={query}
					onChange={event => filter(event.target.value)}
					onKeyDown={event => {
						if (event.key !== "Escape" || event.nativeEvent.isComposing || !query) return;
						event.preventDefault();
						clear();
					}}/>
				<small role="status">{term && quantity("items", count)}</small>
				{query && count > 0 && <IconButton label={clearLabel} icon={X} onClick={clear}/>}
			</div>
			<nav className="settings-nav" aria-label={tr("web.settings.categories", "设置分类", "Settings categories")}>
				{groups.map(({ id, title }) => <button key={id} data-category={id} aria-current={category === id} aria-controls={"settings-" + id}
					onClick={() => jump(id)}>{title}</button>)}
			</nav>
			<div className="settings-scroll scroll" ref={scroll} onScroll={syncCategory}>
				{!groups.length && <div className="empty">
					{tr("web.settings.empty", "没有匹配的设置", "No matching settings")}
					<button className="settings-link" onClick={clear}>{clearLabel}</button>
				</div>}
				{groups.map(({ id, title, items }) => <section key={id} data-section={id} id={"settings-" + id}
					tabIndex={-1} aria-labelledby={"settings-heading-" + id}>
					<h2 id={"settings-heading-" + id}>{title}</h2>
					{id === "updates" && <>
						<p className="settings-scope">{tr("web.settings.scope", "更改会影响当前服务的所有用户", "Changes apply to all users of this service.")}</p>
						{error && <div role="alert" className="failed">
							{error}<button className="settings-link" onClick={retry} disabled={busy}><Refresh/>{tr("web.settings.retry", "重试", "Retry")}</button>
						</div>}
						{!error && !settings && <p role="status">{w("loading")}</p>}
					</>}
					{items.map(item => row(item, id))}
				</section>)}
			</div>
		</div>
	</div>;
}
