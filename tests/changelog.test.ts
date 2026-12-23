import assert from "node:assert/strict";
import { test } from "node:test";

const script = new URL("../scripts/changelog.mjs", import.meta.url);
const cli = { name: "@agent-insights/cli", from: "0.1.1", version: "0.1.2" };
const codex = { name: "@agent-insights/plugin-codex", from: "1.0.1", version: "1.0.2" };
const base = { tag: "v0.1.2", date: "2026-12-23", packages: [cli, codex] };

/** 由发布任务提取的版本说明与 Git 历史 */
interface IChangelog {
	/** 稳定版本标签 */
	tag: string;

	/** 发行日期，格式为 YYYY-MM-DD */
	date: string;

	/** 上一个同范围标签，首次发布可省略 */
	previous?: string;

	/** 本次升级的包，按依赖顺序排列 */
	packages: (typeof cli)[];

	/** 已按展示顺序排列的 Git 提交 */
	commits: ReturnType<typeof commit>[];

	/** 写入前的更新日志 */
	existing?: string;
}

const renderChangelog: (input: IChangelog) => string = (await import(script.href)).renderChangelog;

/**
 * 生成容易核对链接及排序的合成提交
 * @param subject 提交标题
 * @param digit 用于区分提交的十六进制字符
 */
function commit(subject: string, digit = "a") {
	return { subject, hash: digit.repeat(40) };
}

test("整套发布保留前言、历史和 CRLF，按类型与组内顺序展示有效提交", () => {
	const intro = "# 更新日志\r\n\r\n按发行时间倒序排列。\r\n\r\n";
	const history = "## v0.1.1 (2026-12-20)\r\n\r\n旧版说明\r\n";
	const result = renderChangelog({ ...base, existing: intro + history, previous: "v0.1.1", commits: [
		commit("fix(cli): 修复启动", "a"), commit("feat: 插件市场", "b"), commit("refactor(sdk)!: 修改接口", "c"),
		commit("fix: 修复路径", "d"), commit("补充说明", "e"), commit("docs: 更新教程", "f"),
		commit("chore: sync official plugins for v0.1.1"), commit("chore(release): v0.1.2"), commit("Merge branch 'main'"),
	] });
	assert.ok(result.startsWith(intro + "## v0.1.2 (2026-12-23)\r\n"));
	assert.ok(result.endsWith("\r\n\r\n" + history));
	assert.doesNotMatch(result, /(?<!\r)\n|sync official|chore\(release\)|Merge branch/);
	assert.match(result, /### 破坏性变更.*修改接口.*### 新功能.*插件市场.*### 修复.*修复启动.*修复路径.*### 其他.*补充说明.*更新教程/s);
	assert.equal(result.match(/\/commit\//g)?.length, 6);
	assert.ok(result.includes("https://github.com/georgehuan1994/Agent-Insights/commit/" + "a".repeat(40)));
	assert.ok(result.includes("https://github.com/georgehuan1994/Agent-Insights/compare/v0.1.1...v0.1.2"));
	for (const pkg of base.packages) {
		assert.ok(result.includes("https://www.npmjs.com/package/" + pkg.name + "/v/" + pkg.version));
		assert.ok(result.includes(pkg.from + " → " + pkg.version));
	}
});

test("单独升版无有效提交仍有包说明，同一标签换日期也不能重复插入", () => {
	const input = { ...base, tag: "plugin-codex-v1.0.2", packages: [codex], commits: [commit("chore(release): v0.1.2")] };
	const result = renderChangelog(input);
	assert.ok(result.startsWith("# 更新日志\n\n## plugin-codex-v1.0.2 (2026-12-23)\n"));
	assert.match(result, /1\.0\.1 → 1\.0\.2/);
	assert.doesNotMatch(result, /###|\/compare\/|\/commit\/|@agent-insights\/cli/);
	assert.throws(() => renderChangelog({ ...input, date: "2026-12-24", existing: result }), /已有该版本/);
});

test("提交说明不能插入新标题、链接、HTML 或提醒，链接参数须符合发行格式", () => {
	// 说明内同时构造反引号、原始链接、提醒和双向控制符，核对 Markdown 围栏无法提前闭合
	const subject = "fix: ``[说明](https://example.org) @team <img>\r\n## 插入\u202e";
	const input = { ...base, commits: [commit(subject)] };
	const result = renderChangelog(input);
	assert.ok(result.includes("``` ``[说明](https://example.org) ＠team <img> ## 插入 ```"));
	assert.doesNotMatch(result, /@team|\n## 插入|\u202e/);
	assert.throws(() => renderChangelog({ ...input, commits: [commit("fix: 说明", ")")] }));
	assert.throws(() => renderChangelog({ ...input, previous: "v0.1.1)\n注入" }));
	assert.throws(() => renderChangelog({ ...input, packages: [{ ...cli, name: "@agent-insights/cli](other)" }] }));
});
