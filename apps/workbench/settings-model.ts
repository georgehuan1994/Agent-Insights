import { tr } from "../../packages/i18n/index.ts";
import type { TManagement } from "../cli/management.ts";
import { w } from "./messages.ts";

/** 设置导航使用的固定分类，切换语言时不随标题改变 */
export type TCategory = "common" | "appearance" | "language" | "layout" | "updates";

/** 浏览器可修改的服务更新策略，命令行语言偏好独立保存 */
export type TUpdateKey = Exclude<keyof TManagement["settings"], "locale">;

/** 浏览器偏好、布局操作以及服务端允许网页修改的四个更新选项 */
type TSetting = "theme" | "display-language" | "reset" | TUpdateKey;

/**
 * 总开关关闭时仅允许重新开启自动检查，保留三个自动更新选项的原值
 * @param key 即将切换的选项
 * @param check 服务上次确认的自动检查状态
 */
export function canToggleUpdate(key: TUpdateKey, check: boolean) {
	return key === "check" || check;
}

/** 同一份文案用于控件展示、辅助说明和跨分类搜索 */
export interface ISetting {
	/** 设置标识，常用设置与原分类共用 */
	key: TSetting;

	/** 设置名称 */
	label: string;

	/** 操作效果或生效时间 */
	description: string;

	/** 关联按钮的文案，没有附加操作时省略 */
	action?: string;
}

/** 连续滚动列表中的一个分类及其匹配项 */
interface ISettingsGroup {
	/** 分类定位标识 */
	id: TCategory;

	/** 当前语言下的分类名称 */
	title: string;

	/** 按界面展示顺序排列的设置项 */
	items: ISetting[];
}

/**
 * 用当前显示语言生成分类，按分类名、设置名和说明跨组搜索
 * @param query 搜索框原文，空白内容恢复完整目录
 * @param managed 是否提供管理服务，演示和插件开发模式不展示更新选项
 * @param remote 是否运行在个人服务器，决定自动更新的生效提示
 */
export function settingsGroups(query: string, managed: boolean, remote: boolean): ISettingsGroup[] {
	// 常用设置复用原分类的标识与文案，两处控件始终指向同一项偏好
	const theme: ISetting = {
		key: "theme",
		label: tr("web.settings.theme", "颜色主题", "Color theme"),
		description: tr("web.settings.themeHint", "选择工作台和时间轴的深色或浅色主题。", "Use a dark or light theme for the workbench and timeline."),
	};
	const language: ISetting = {
		key: "display-language",
		label: tr("web.language", "显示语言", "Display language"),
		description: tr("web.settings.languageHint", "选择工作台使用的语言，或跟随浏览器。", "Choose the workbench language or follow the browser."),
		action: managed ? tr("web.settings.managePacks", "管理语言包", "Manage language packs") : undefined,
	};
	const common = tr("web.settings.common", "常用设置", "Commonly Used");
	const groups: ISettingsGroup[] = [
		{ id: "appearance", title: tr("web.settings.appearance", "外观", "Appearance"), items: [theme] },
		{ id: "language", title: tr("web.settings.language", "语言", "Language"), items: [language] },
		{ id: "layout", title: tr("web.settings.layout", "布局", "Layout"), items: [{
			key: "reset",
			label: tr("web.settings.workspaceLayout", "工作区布局", "Workspace layout"),
			description: tr("web.settings.layoutHint", "恢复面板的默认尺寸和显示状态，保留当前配色。", "Restore the default panel sizes and visibility without changing the current colors."),
			action: w("resetLayout"),
		}] },
	];

	// 沿用管理中心的翻译键，已安装的语言包仍能覆盖更新文案
	if (managed) groups.push({
		id: "updates",
		title: tr("web.manage.updates", "更新", "Updates"),
		items: [
			{
				key: "check",
				label: tr("web.manage.background", "自动检查更新", "Automatically check for updates"),
				description: tr("web.settings.checkHint", "定期检查应用、官方插件和语言包的新版本。", "Periodically check for new versions of the application, official plugins and language packs."),
			},
			{
				key: "app",
				label: tr("web.manage.app", "自动更新应用", "Automatically update the application"),
				description: remote
					? tr("web.manage.idle", "服务器在所有页面隐藏或关闭、任务结束且空闲两分钟后自动重启。", "Automatic updates restart the server after all tabs are hidden or closed and tasks have been idle for two minutes.")
					: tr("web.manage.local", "应用自动更新在下次启动时生效。", "Automatic application updates take effect on the next launch."),
			},
			{
				key: "plugins",
				label: tr("web.manage.autoPlugins", "自动更新官方插件", "Automatically update official plugins"),
				description: tr("web.settings.pluginsHint", "自动安装兼容的官方插件更新。第三方插件仍需逐版授权。", "Install compatible official plugin updates. Third-party plugins still require approval for each version."),
			},
			{
				key: "languages",
				label: tr("web.manage.autoLanguages", "自动更新语言包", "Automatically update language packs"),
				description: tr("web.settings.languagesHint", "自动更新已安装的语言包。", "Keep installed language packs up to date."),
			},
		],
	});

	// 搜索只返回原分类中的控件，输入常用设置的名称也能命中这两项
	const words = query.trim().toLowerCase();
	if (!words) return [{ id: "common", title: common, items: [theme, language] }, ...groups];
	const terms = words.split(/\s+/);
	return groups.map(group => ({
		...group,
		items: group.items.filter(item => {
			const text = [group.title, item.label, item.description, item.action, item === theme || item === language ? common : ""].join(" ").toLowerCase();
			return terms.every(term => text.includes(term));
		}),
	})).filter(group => group.items.length);
}
