import { providerRoutes, type IProviderRoute, type TProvider } from "../../shared/provider.js";

/** 单个产品的目录路由和界面配置 */
interface IProviderInfo extends IProviderRoute {
	/** 产品名称 */
	name: string;

	/** 本机会话目录为空时的提示文案 */
	empty: string;
}

/** 按导航顺序组合公共路由与本地化文案 */
export const providers: Record<TProvider, IProviderInfo> = {
	codex: { ...providerRoutes.codex, name: "Codex", empty: "未找到本机 Codex 会话，请检查 CODEX_HOME 后刷新" },
	claude: { ...providerRoutes.claude, name: "Claude Code", empty: "未找到 Claude Code 会话，请检查 CLAUDE_CONFIG_DIR 下的 projects 目录" },
	ued: { ...providerRoutes.ued, name: "UED", empty: "未找到 Universe Editor 会话或窗口，请检查 UED_HOME 后刷新" },
};
