/** 可供 UED 核验原生会话的后端 */
export type TBackend = "codex" | "claude";

/** 会话目录支持的原生产品与宿主产品 */
export type TProvider = TBackend | "ued";

/** 在线目录、服务接口和跨来源跳转共用的产品路由 */
export interface IProviderRoute {
	/** 哈希路由和 API 共用的路径前缀，Codex 如 `/sessions`，UED 如 `/ued/sessions` */
	readonly path: string;

	/** 记录视角，native 表示原生执行，host 表示宿主观察 */
	readonly role: "native" | "host";
}

/** 按产品标识索引的会话目录路由，不含界面文案 */
export const providerRoutes: Readonly<Record<TProvider, IProviderRoute>> = {
	codex: { path: "/sessions", role: "native" },
	claude: { path: "/claude/sessions", role: "native" },
	ued: { path: "/ued/sessions", role: "host" },
};

/**
 * 根据完整的目录路径段识别产品，避免前缀相似的地址匹配到同一产品
 * @param pathname 去除 `/api` 或 `#` 前缀的路径，如 `/ued/sessions/claude~demo01`
 * @returns 与目录或其子路径匹配的产品标识，未匹配时返回 undefined
 */
export function matchProvider(pathname: string): TProvider | undefined {
	for (const key of Object.keys(providerRoutes) as TProvider[]) {
		const path = providerRoutes[key].path;
		if (pathname === path || pathname.startsWith(path + "/")) return key;
	}
	return undefined;
}

/**
 * 选择导航要打开的产品，未匹配时回到 Codex 以兼容旧链接
 * @param pathname 从页面哈希中取得的路径，如 `/claude/sessions`
 */
export function providerFor(pathname: string): TProvider {
	return matchProvider(pathname) ?? "codex";
}

/**
 * 判断会话或分支标识能否作为单个路由参数，实际归属仍由目录核验
 * @param value 目录标识或分支 ID，如 `claude~demo01`
 */
export function isRouteId(value: string): boolean {
	return /^[\w~-]+$/.test(value);
}
