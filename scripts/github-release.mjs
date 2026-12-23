import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const repository = "georgehuan1994/Agent-Insights";
const retry = /-retry\.[1-9]\d*$/;
const stable = /^(?:(?:sdk|testing|plugin-(?:codex|claude-code|copilot|ued))-)?v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

/**
 * 从唯一的带日期二级标题下提取发行说明，重试沿用原版本的正文
 * @param tag 本次推送的完整标签，如 plugin-codex-v1.0.2-retry.1
 * @param changelog 当前提交的更新日志
 */
export function releaseNotes(tag, changelog) {
	const name = tag.replace(retry, "");
	assert.ok(stable.test(name), "不支持的发行标签 " + tag);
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
 * 在正式标签推送后创建 GitHub Release，任何已有同版本发布均不改写
 * @param env GitHub Actions 当前任务提供的运行环境
 * @param changelog 标签指向的更新日志
 */
export async function githubRelease(env, changelog) {
	const { GITHUB_REF_NAME: tag, GITHUB_SHA: sha, GH_TOKEN: token } = env;
	assert.ok(env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === "push" &&
		tag && env.GITHUB_REF === "refs/tags/" + tag && /^[0-9a-f]{40}$/.test(sha) && token, "仅允许正式仓库的 GitHub Actions 标签推送创建发行说明");
	const { name, body } = releaseNotes(tag, changelog);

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

	// 同一版本可能已通过另一个重试标签发布，保留手工编辑过的说明和草稿
	for (let page = 1; ; page++) {
		const releases = await request("/releases?per_page=100&page=" + page);
		assert.ok(Array.isArray(releases), "无法读取 GitHub 发行列表");
		if (releases.some(item => item.tag_name?.replace(retry, "") === name)) {
			console.log("已有 GitHub Release，保留现有内容 " + name);
			return;
		}
		if (releases.length < 100) break;
	}

	// 已有标签会使 GitHub 忽略 target_commitish，先核对本次标签实际解析到的提交
	const commit = await request("/commits/" + encodeURIComponent(env.GITHUB_REF));
	assert.equal(commit.sha, sha, "Git 标签与本次发行提交不匹配");
	await request("/releases", {
		tag_name: tag, target_commitish: sha, name, body, make_latest: name.startsWith("v") ? "true" : "false",
	});
	console.log("已创建 GitHub Release " + tag);
}

if (import.meta.main) {
	const changelog = readFileSync("CHANGELOG.md", "utf8");
	if (process.argv.length === 4 && process.argv[2] === "--check") releaseNotes(process.argv[3], changelog);
	else if (process.argv.length === 2) await githubRelease(process.env, changelog);
	else throw new Error("用法 node scripts/github-release.mjs [--check <标签>]");
}
