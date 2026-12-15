import assert from "node:assert/strict";
import { test } from "node:test";
import { isRouteId, matchProvider, providerFor, providerRoutes } from "./provider.js";

/** 核对三种产品沿用的目录地址、记录视角和详情匹配规则 */
function routes(): void {
	assert.deepEqual(providerRoutes, {
		codex: { path: "/sessions", role: "native" },
		claude: { path: "/claude/sessions", role: "native" },
		ued: { path: "/ued/sessions", role: "host" },
	});

	// 目录、会话详情与快照查询必须命中同一产品
	for (const [provider, route] of Object.entries(providerRoutes)) {
		const id = provider === "ued" ? "claude~demo01" : "123e4567-e89b-12d3-a456-426614174000";
		assert.equal(matchProvider(route.path), provider);
		assert.equal(providerFor(route.path + "/" + id), provider);
		assert.equal(matchProvider(route.path + "/" + id + "/records/A/12"), provider);
	}
}

/** 只有导航可将旧链接回退到 Codex，严格匹配不能误认相似前缀 */
function fallback(): void {
	for (const path of ["", "/", "/sessions-extra", "/claude/sessions2", "/ued/sessions-old/claude~demo01"]) {
		assert.equal(matchProvider(path), undefined, path);
		assert.equal(providerFor(path), "codex", path);
	}
}

/** 会话标识可以包含组合分隔符，不能跨越路径段或附带查询参数 */
function identifiers(): void {
	assert.ok(isRouteId("123e4567-e89b-12d3-a456-426614174000~demo_01"));
	assert.ok(isRouteId("window~20260102T030405~window-3"));
	for (const id of ["", "..", "a/b", "a%2Fb", "a?at=A:12", "a#b", "a b"]) assert.equal(isRouteId(id), false, id);
}

test("会话目录与详情共享产品路由和视角", routes);
test("仅导航兼容未匹配的旧链接", fallback);
test("会话和分支标识限于单个路径段", identifiers);
