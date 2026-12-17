import { providerRoutes, type IProviderRoute, type TProvider } from "../../shared/provider.js";

/** 原生会话或宿主诊断的目录路由和界面配置 */
interface IProviderInfo extends IProviderRoute {
	/** 顶栏或侧栏中的入口名称 */
	name: string;

	/** 本机会话目录为空时的提示文案 */
	empty: string;
}

/** 注册全部目录路由，只有原生会话入口进入顶栏 */
export const providers: Record<TProvider, IProviderInfo> = {
	codex: { ...providerRoutes.codex, name: "Codex", empty: "未找到本机 Codex 会话，请检查 CODEX_HOME 后刷新" },
	claude: { ...providerRoutes.claude, name: "Claude Code", empty: "未找到 Claude Code 会话，请检查 CLAUDE_CONFIG_DIR 下的 projects 目录" },
	ued: { ...providerRoutes.ued, name: "UED 诊断", empty: "未找到窗口日志、宿主会话或文件追踪记录。请检查 UED_HOME 指向的 Universe Editor 数据目录。" },
};
