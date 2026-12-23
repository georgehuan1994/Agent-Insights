import assert from "node:assert/strict";
import { test } from "node:test";

/** 发行标签和 npm 注册表共同校验的包身份 */
interface IReleasePackage {
	/** 含组织作用域的完整包名 */
	name: string;

	/** 工作区声明的稳定版本号 */
	version: string;
}

const script = new URL("../scripts/release.mjs", import.meta.url);
const release = await import(script.href);
const selectPackages: (tag: string, packages: IReleasePackage[]) => IReleasePackage[] = release.selectPackages;
const shouldPublish: (pkg: IReleasePackage, metadata: unknown) => boolean = release.shouldPublish;

test("整套发行按 CLI 版本保留依赖顺序，单包发行和重试只选择标签指定的范围", () => {
	// 各插件独立演进，防止按主程序版本筛选时遗漏插件或选错同版本的其他包
	const packages = [
		{ name: "@agent-insights/sdk", version: "0.1.1" },
		{ name: "@agent-insights/testing", version: "0.1.1" },
		{ name: "@agent-insights/plugin-codex", version: "1.0.1" },
		{ name: "@agent-insights/plugin-claude-code", version: "1.2.0" },
		{ name: "@agent-insights/plugin-copilot", version: "1.5.0" },
		{ name: "@agent-insights/plugin-ued", version: "1.0.9" },
		{ name: "@agent-insights/cli", version: "0.1.1" },
	];
	const expected = structuredClone(packages);
	for (const tag of ["v0.1.1", "v0.1.1-retry.1"]) {
		assert.deepEqual(selectPackages(tag, packages), expected, tag);
	}
	for (const pkg of expected.slice(0, -1)) {
		const tag = pkg.name.slice("@agent-insights/".length) + "-v" + pkg.version;
		assert.deepEqual(selectPackages(tag, packages), [pkg], tag);
		assert.deepEqual(selectPackages(tag + "-retry.2", packages), [pkg], tag);
	}

	// 重试编号仅用于区分执行次数，不得借重试绕过版本检查或将预发布版本当成稳定版本
	for (const tag of [
		"cli-v0.1.1", "unknown-v0.1.1", "plugin-other-v1.0.1", "0.1.1", "v0.1.1-beta.1", "sdk-v0.1.1+build",
		"v0.1.0", "sdk-v0.1.2", "testing-v0.1.0", "plugin-codex-v1.2.0-retry.1",
		"v0.1.1-retry.0", "v0.1.1-retry.-1", "plugin-codex-v1.0.1-retry.1.5", "v0.1.1-retry.",
	]) assert.throws(() => selectPackages(tag, packages), tag);
});

test("npm 仅发布尚未占用的新版本，跳过相同版本并拒绝倒退或不完整的注册表记录", () => {
	// 用跨十进制位数的补丁版本验证语义化版本顺序
	const name = "@agent-insights/cli";
	const latest = "0.1.9";
	const current = { name, version: latest };
	const next = { name, version: "0.1.10" };
	const metadata = { name, "dist-tags": { latest }, versions: { [latest]: current } };
	assert.equal(shouldPublish(next, metadata), true);
	assert.equal(shouldPublish(current, metadata), false);
	assert.throws(() => shouldPublish({ name, version: "0.1.8" }, metadata));

	// latest 未指向已发布的目标版本时也不能再次上传，包名和版本元数据必须可核对
	const other = "@agent-insights/sdk";
	for (const invalid of [
		{ ...metadata, versions: { ...metadata.versions, [next.version]: next } },
		undefined, null, {}, { ...metadata, "dist-tags": {} }, { ...metadata, versions: {} },
		{ ...metadata, name: other }, { ...metadata, versions: { [latest]: { ...current, name: other } } },
	]) assert.throws(() => shouldPublish(next, invalid));
});
