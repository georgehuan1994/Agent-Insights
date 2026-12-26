import { tr } from "./catalog.ts";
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
		label: tr("web.settings.theme"),
		description: tr("web.settings.themeHint"),
	};
	const language: ISetting = {
		key: "display-language",
		label: tr("web.language"),
		description: tr("web.settings.languageHint"),
		action: managed ? tr("web.settings.managePacks") : undefined,
	};
	const common = tr("web.settings.common");
	const groups: ISettingsGroup[] = [
		{ id: "appearance", title: tr("web.settings.appearance"), items: [theme] },
		{ id: "language", title: tr("web.settings.language"), items: [language] },
		{ id: "layout", title: tr("web.settings.layout"), items: [{
			key: "reset",
			label: tr("web.settings.workspaceLayout"),
			description: tr("web.settings.layoutHint"),
			action: w("resetLayout"),
		}] },
	];

	// 沿用管理中心的翻译键，已安装的语言包仍能覆盖更新文案
	if (managed) groups.push({
		id: "updates",
		title: tr("web.manage.updates"),
		items: [
			{
				key: "check",
				label: tr("web.manage.background"),
				description: tr("web.settings.checkHint"),
			},
			{
				key: "app",
				label: tr("web.manage.app"),
				description: remote
					? tr("web.manage.idle")
					: tr("web.manage.local"),
			},
			{
				key: "plugins",
				label: tr("web.manage.autoPlugins"),
				description: tr("web.settings.pluginsHint"),
			},
			{
				key: "languages",
				label: tr("web.manage.autoLanguages"),
				description: tr("web.settings.languagesHint"),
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
