/** 用于路由和区分快照的内置产品标识 */
export type TProvider = "codex" | "claude" | "ued";

/** 单个产品的目录路由和界面配置 */
interface IProviderInfo {
	/** 产品名称 */
	name: string;

	/** 哈希路由和 API 共用的路径前缀，Codex 如 `/sessions`，UED 如 `/ued/sessions` */
	path: string;

	/** 记录视角，native 表示原生执行，host 表示宿主观察 */
	role: "native" | "host";

	/** 本机会话目录为空时的提示文案 */
	empty: string;
}

/** 按产品标识索引的内置目录配置 */
export const providers: Record<TProvider, IProviderInfo> = {
	codex: { name: "Codex", path: "/sessions", role: "native", empty: "未找到本机 Codex 会话，请检查 CODEX_HOME 后刷新" },
	claude: { name: "Claude Code", path: "/claude/sessions", role: "native", empty: "未找到 Claude Code 会话，请检查 CLAUDE_CONFIG_DIR 下的 projects 目录" },
	ued: { name: "UED", path: "/ued/sessions", role: "host", empty: "未找到 Universe Editor 会话或窗口，请检查 UED_HOME 后刷新" },
};

/**
 * 根据会话路径确定所属产品
 * @param pathname 去除 `/api` 或 `#` 前缀的路径，如 `/ued/sessions/claude~demo01`
 * @returns 匹配的产品标识，未匹配时返回 codex
 */
export function providerFor(pathname: string): TProvider {
	// 按完整路径段匹配，避免把前缀相似的地址归入同一产品
	for (const key of Object.keys(providers) as TProvider[]) {
		const path = providers[key].path;
		if (pathname === path || pathname.startsWith(path + "/")) return key;
	}

	// 兼容旧版 Codex 链接，服务端仍需核验实际路径
	return "codex";
}
