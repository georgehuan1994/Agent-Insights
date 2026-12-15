/** 内置来源的稳定路由键，同时用于快照隔离 */
export type TProvider = "codex" | "claude" | "ued";

interface IProviderInfo {
	/** 产品名称 */
	name: string;
	/** 浏览器和接口共享的会话前缀 */
	path: string;
	/** 执行来源和记录同次执行的宿主有不同的解释范围 */
	role: "native" | "host";
	/** 本机目录为空时的诊断 */
	empty: string;
}

/** 注册随应用发布的可信来源，配置中不接受脚本和入口路径 */
export const providers: Record<TProvider, IProviderInfo> = {
	codex: { name: "Codex", path: "/sessions", role: "native", empty: "未找到本机 Codex 会话，请检查 CODEX_HOME 后刷新" },
	claude: { name: "Claude Code", path: "/claude/sessions", role: "native", empty: "未找到 Claude Code 会话，请检查 CLAUDE_CONFIG_DIR 下的 projects 目录" },
	ued: { name: "UED", path: "/ued/sessions", role: "host", empty: "未找到 Universe Editor 会话或窗口，请检查 UED_HOME 后刷新" },
};

/**
 * 未指定来源的页面沿用原有 Codex 深链，服务端还需逐段核验路径
 * @param pathname 去除 API 或哈希前缀的路径
 */
export function providerFor(pathname: string): TProvider {
	for (const key of Object.keys(providers) as TProvider[]) {
		const path = providers[key].path;
		if (pathname === path || pathname.startsWith(path + "/")) return key;
	}
	return "codex";
}
