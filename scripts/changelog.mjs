import assert from "node:assert/strict";

const repository = "https://github.com/georgehuan1994/Agent-Insights";
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const label = /^(?:(?:sdk|testing|plugin-[a-z0-9-]+)-)?v(\d+\.\d+\.\d+)$/;

/**
 * 将 Git 提交说明限制在单行，可能被 GitHub 解析为链接、提醒或标记的内容按字面显示
 * @param value 已去除提交类型的说明和作用域
 */
function literal(value) {
	const text = value.replaceAll("@", "＠");
	if (!/[&<>\\`*_{}[\]()!#~|$.:]/.test(text)) return text;

	// 使用长于说明内所有反引号串的围栏，两端空格避免正文边界与围栏合并
	let width = 1;
	for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
	const fence = "`".repeat(width);
	return fence + " " + text + " " + fence;
}

/**
 * 按提交类型分组，组内保持 Git 提供的顺序
 * @param commits 带完整哈希与标题的提交列表
 */
function changes(commits) {
	const groups = { 破坏性变更: [], 新功能: [], 修复: [], 其他: [] };
	for (const { hash, subject } of commits) {
		const text = subject.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").trim();
		if (!text || /^(?:chore:\s*sync official plugins for\s|chore\(release\):|merge (?:pull request|branch|remote-tracking branch|tag|commit)\b)/i.test(text)) continue;
		assert.match(hash, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "提交哈希无效");

		// 破坏性标识优先于 feat 和 fix，未遵循约定的说明也保留原文
		const match = /^([a-z][a-z0-9-]*|breaking change)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i.exec(text);
		const type = match?.[1].toLowerCase();
		const category = match?.[3] || type === "breaking change" || type === "breaking-change" ? "破坏性变更"
			: type === "feat" ? "新功能" : type === "fix" ? "修复" : "其他";
		const description = match ? (match[2] ? match[2] + " · " : "") + match[4] : text;
		groups[category].push("- " + literal(description) + " ([" + hash.slice(0, 7) + "](" + repository + "/commit/" + hash + "))");
	}
	return groups;
}

/**
 * 在前言与历史版本之间插入本次发布记录，保留原文的换行风格
 * @param input 本次稳定标签、日期、上次同范围标签、升版清单、提交记录和已有日志
 */
export function renderChangelog({ tag, date, previous, packages, commits, existing = "" }) {
	assert.ok(stable.test(label.exec(tag)?.[1]), "发行标签无效");
	assert.match(date, /^\d{4}-\d{2}-\d{2}$/, "发行日期无效");
	const eol = existing.includes("\r\n") ? "\r\n" : "\n";
	const headings = [...existing.matchAll(/^##[ \t]+(\S+)/gm)];
	assert.ok(!headings.some(match => match[1] === tag), "更新日志已有该版本 " + tag);
	const start = headings[0]?.index ?? existing.length;
	const intro = existing.slice(0, start).replace(/[\r\n]+$/, "") || "# 更新日志";
	const lines = [intro, "", "## " + tag + " (" + date + ")", ""];

	// 版本链接固定指向 npm 的指定版本，防止后续升版改变记录含义
	for (const { name, from, version } of packages) {
		assert.match(name, /^@agent-insights\/[a-z][a-z0-9-]*$/, "发行包名无效");
		assert.ok(stable.test(from) && stable.test(version), "发行版本无效");
		lines.push("- [" + name + "](https://www.npmjs.com/package/" + name + "/v/" + version + ") " + from + " → " + version);
	}
	for (const [heading, entries] of Object.entries(changes(commits))) {
		if (entries.length) lines.push("", "### " + heading, "", ...entries);
	}
	if (previous) {
		assert.ok(stable.test(label.exec(previous.replace(/-retry\.[1-9]\d*$/, ""))?.[1]), "上次发行标签无效");
		lines.push("", "[查看全部变更](" + repository + "/compare/" + previous + "..." + tag + ")");
	}
	return lines.join(eol) + eol + (start < existing.length ? eol + existing.slice(start) : "");
}
