/** 是否构建静态工作台，由站点构建入口注入 */
declare const __PAGES__: boolean;

/** 生成站点的 main 提交短标识，本地预览可为 `local` */
declare const __PAGES_REV__: string;

// 仅静态站点识别文档参数，避免链接改变本机工作台的能力
export const pagesMode = typeof __PAGES__ !== "undefined" && __PAGES__;
export const previewRevision = pagesMode ? __PAGES_REV__ : "";
const params = pagesMode ? new URLSearchParams(location.search) : undefined;

// 显式语言参数优先于中文静态分享页，普通入口沿用工作台自身的选择
const language = params?.get("lang") ?? (pagesMode && location.pathname.endsWith("/zh-CN.html") ? "zh-CN" : undefined);
export const requestedLanguage = language === "en" || language === "zh-CN" ? language : undefined;

/**
 * 只为有独立组件的场景提供文档嵌入入口
 * @param name 场景名称，如 `taa-search`
 */
function scenario(name?: string | null) {
	return name === "taa-search" || name === "taa-read" ? name : undefined;
}

// 独立组件和完整工作台可从同一教学起点进入，完整工作台保留浏览器历史
export const embedded = pagesMode ? scenario(params?.get("embed")) : undefined;
export const scene = embedded ?? params?.get("scene");
