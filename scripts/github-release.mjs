import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const repository = "georgehuan1994/Agent-Insights";
const stable = /^(?:(?:sdk|testing|plugin-(?:codex|claude-code|copilot|ued))-)?v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

/**
 * 从与正式标签完全匹配的唯一日期标题下提取发行说明
 * @param name 本次发行的稳定标签，如 `plugin-codex-v1.0.2`
 * @param changelog 当前提交的更新日志
 */
export function releaseNotes(name, changelog) {
	assert.ok(typeof name === "string" && stable.test(name), "不支持的发行标签 " + name);

	// 只按二级标题划分版本，保留正文内的分类标题
	const text = changelog.replace(/\r\n?/g, "\n");
	const headings = [...text.matchAll(/^##(?:[ \t].*)?$/gm)];
	const matches = headings.filter(([line]) => line.startsWith("## " + name + " "));
	assert.equal(matches.length, 1, "CHANGELOG.md 缺少唯一的版本标题 " + name);
	const heading = matches[0];
	const date = /^## \S+ \((\d{4}-\d{2}-\d{2})\)$/.exec(heading[0])?.[1];
	assert.ok(date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date), "版本标题日期无效 " + name);
	const next = headings[headings.indexOf(heading) + 1];
	const body = text.slice(heading.index + heading[0].length, next?.index).trim();
	assert.ok(body, "CHANGELOG.md 缺少发行说明 " + name);
	return { name, body };
}

/**
 * 核对主线发行提交与正式标签，保留同标签的已有发布或草稿
 * @param env GitHub Actions 当前任务提供的运行环境
 * @param changelog 本次通过验证的主线提交中的更新日志
 */
export async function githubRelease(env, changelog) {
	// 推送和手动运行均以主线为工作流来源，正式标签由前序任务单独提供
	const { GITHUB_SHA: sha, GH_TOKEN: token } = env;
	assert.ok(env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_REF === "refs/heads/main" && ["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) &&
		typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) && typeof token === "string" && /^\S+$/.test(token),
		"仅允许正式仓库的主线发行工作流创建发行说明");
	const { name, body } = releaseNotes(env.RELEASE_TAG, changelog);

	/**
	 * 只向当前仓库的 GitHub API 发送运行时令牌，不跟随重定向
	 * @param path 仓库范围内的 API 路径
	 * @param payload 创建发布的请求体，省略时使用只读查询
	 */
	async function request(path, payload) {
		const response = await fetch("https://api.github.com/repos/" + repository + path, {
			method: payload ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
			headers: {
				Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
				"Content-Type": "application/json", "X-GitHub-Api-Version": "2026-03-10",
			},
			body: payload && JSON.stringify(payload),
		});
		assert.equal(response.status, payload ? 201 : 200, "GitHub API 请求失败 " + path + " HTTP " + response.status);
		return response.json();
	}

	// 逐页查找精确标签，草稿与已发布的版本均保留手工编辑内容
	let existing = false;
	let latest = name.startsWith("v");
	for (let page = 1; ; page++) {
		const releases = await request("/releases?per_page=100&page=" + page);
		assert.ok(Array.isArray(releases), "无法读取 GitHub 发行列表");
		existing = releases.some(item => item.tag_name === name);

		// 较早的任务补发说明时，保留已上线的更高版本为最新应用
		if (latest && releases.some(item => !item.draft && !item.prerelease && stable.test(item.name) &&
			item.name.startsWith("v") && item.name.localeCompare(name, "en", { numeric: true }) > 0)) latest = false;
		if (existing || releases.length < 100) break;
	}

	// 已有标签会使 GitHub 忽略 target_commitish，重跑时即使已有发布也须核对实际提交
	const commit = await request("/commits/" + encodeURIComponent("refs/tags/" + name));
	assert.equal(commit.sha, sha, "Git 标签与本次发行提交不匹配");
	if (existing) {
		console.log("已有 GitHub Release，保留现有内容 " + name);
		return;
	}

	// 只有整套发行更新最新应用标记
	await request("/releases", {
		tag_name: name, target_commitish: sha, name, body, make_latest: String(latest),
	});
	console.log("已创建 GitHub Release " + name);
}

if (import.meta.main) {
	const changelog = readFileSync("CHANGELOG.md", "utf8");
	if (process.argv.length === 4 && process.argv[2] === "--check") releaseNotes(process.argv[3], changelog);
	else if (process.argv.length === 2) await githubRelease(process.env, changelog);
	else throw new Error("用法 node scripts/github-release.mjs [--check <标签>]");
}
