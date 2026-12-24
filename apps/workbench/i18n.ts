import { useSyncExternalStore } from "react";
import { embedded, pagesMode, requestedLanguage } from "./host.ts";
import { getLocale, matchLocale, setLanguagePacks, setLocale, type ILanguagePack } from "../../packages/i18n/index.ts";
export { getLocale, number, tr, t, type ILanguagePack } from "../../packages/i18n/index.ts";

const listeners = new Set<() => void>();
let generation = 0;
let choice = "auto";
let packs: ILanguagePack[] = [];
let linkedLanguage = requestedLanguage;

/** 仅传递站点指定的语言参数，保留未指定语言时的原始链接 */
export function languageQuery() {
	return linkedLanguage ? "?lang=" + linkedLanguage : "";
}

/** 让当前和前进后退恢复的页面沿用最新语言，保留场景、活动定位与浏览历史键 */
function syncLanguageUrl() {
	const url = new URL(location.href);
	if ((url.searchParams.get("lang") ?? undefined) === linkedLanguage) return;
	if (linkedLanguage) url.searchParams.set("lang", linkedLanguage);
	else url.searchParams.delete("lang");
	history.replaceState(history.state, "", url);
}

/**
 * 注册 React 订阅，词典升级但语言不变时也要刷新译文
 * @param notify 通知组件重新读取语言设置
 */
function subscribe(notify: () => void) {
	listeners.add(notify);
	return () => { listeners.delete(notify); };
}

/** 返回当前显示语言，并在资源或浏览器偏好变化时触发重绘 */
export function useLocale(): string {
	useSyncExternalStore(subscribe, () => generation);
	return getLocale();
}

/** 返回词典版本号，供缓存标签和时间轴在资源更新后重新计算 */
export function useLanguageVersion() {
	return useSyncExternalStore(subscribe, () => generation);
}

/** 获取设置菜单当前选项，自动模式始终跟随浏览器偏好 */
export function languagePreference() {
	return choice;
}

/** 枚举内置语言和本机已安装的语言包，按语言标签去重 */
export function languages() {
	const entries = new Map([["en", "English"], ["zh-CN", "简体中文"]]);
	for (const { locale, name } of packs) entries.set(locale, name);
	return [...entries];
}

/** 更新当前文档语言，其他浏览器和 CLI 继续使用各自偏好 */
function refresh() {
	setLocale(choice === "auto" ? matchLocale(navigator.languages) : choice);
	document.documentElement.lang = getLocale();
	generation++;
	for (const notify of listeners) notify();
}

/**
 * 切换工作台和时间轴的语言，布局、筛选与读取位置保持原状
 * @param value 菜单选择的语言标记，如 `zh-CN`，`auto` 表示跟随浏览器
 */
export function changeLanguage(value: string) {
	choice = value;

	// 主动切换时同步完整演示的分享地址，跟随浏览器时解除链接中的固定选择
	if (pagesMode && !embedded) {
		linkedLanguage = value === "en" || value === "zh-CN" ? value : undefined;
		syncLanguageUrl();
	}
	try {
		if (!embedded) localStorage.setItem("ai.language", choice);
	} catch {
		// 禁用浏览器存储时，本页仍可切换语言
	}
	refresh();
}

/**
 * 替换可用语言资源，已卸载的语言恢复自动匹配
 * @param installed 服务返回的纯数据词典
 */
export function setWebLanguagePacks(installed: ILanguagePack[]) {
	setLanguagePacks(installed);
	packs = installed;
	if (choice !== "auto" && !languages().some(([id]) => id === choice)) changeLanguage("auto");
	else refresh();
}

/** 初始化浏览器语言，安装目录暂时不可用时仍可离线使用内置文案 */
export function initializeLanguage() {
	// 站点指定的初始语言不写入偏好，嵌入示例也不读取其他页面保存的语言
	choice = requestedLanguage ?? (pagesMode ? "zh-CN" : "auto");
	try {
		if (!embedded && !requestedLanguage) choice = localStorage.getItem("ai.language") || choice;
	} catch {
		// 隐私窗口或受限来源可能无法访问存储
	}
	refresh();
	if (pagesMode && !embedded) window.addEventListener("popstate", syncLanguageUrl);
	window.addEventListener("languagechange", () => { if (choice === "auto") refresh(); });
}
