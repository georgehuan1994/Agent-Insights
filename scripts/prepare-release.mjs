import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { renderChangelog } from "./changelog.mjs";
import { previewRelease, publishedTag, releasePage } from "./github-release.mjs";
import { metadata, plan as registryPlan, releasePackages, selectPackages, shouldPublish, stable } from "./release.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true }).trimEnd();
const levels = ["major", "minor", "patch"];
const help = "pnpm release [patch|minor|major] [--only sdk|testing|plugin-codex|plugin-claude-code|plugin-copilot|plugin-ued] [--dry-run]";

/**
 * 递增指定级别，低位归零
 * @param version 包的当前稳定版本
 * @param level 本次升级级别
 */
export function bump(version, level) {
	const parts = stable(version);
	const index = levels.indexOf(level);
	assert.ok(index >= 0, help);
	parts[index]++;
	const next = parts.fill(0, index + 1).join(".");
	stable(next);
	return next;
}

/**
 * 判断某个文件是否会进入指定包或影响其构建和运行依赖
 * @param slug 包名去除组织前缀后的部分
 * @param path Git 提供的仓库相对路径
 */
export function affects(slug, path) {
	if (/\.(test|browser)\.tsx?$/.test(path) || path === "plugins/ued/fixture.ts") return false;
	if (["LICENSE", "pnpm-lock.yaml", "pnpm-workspace.yaml", "scripts/build.mjs"].includes(path)) return true;

	// SDK 的运行依赖会被 pnpm 固定到精确版本，测试工具作为开发依赖无需传播到各插件
	if (path.startsWith("packages/sdk/")) return slug === "sdk" || slug === "cli" || !path.endsWith(".md");
	if (slug === "testing") return path.startsWith("packages/testing/") || /^packages\/engine\/(contract|evidence-pointer|identity|images|ingest|projection|resources|roots|staging)\.ts$/.test(path);
	if (slug.startsWith("plugin-")) return path.startsWith("plugins/" + slug.slice(7) + "/");
	if (slug !== "cli") return false;

	// 官网单独部署，只有两个入口共用的工作台构建逻辑影响 CLI 归档
	if (path.startsWith("apps/site/") || path.startsWith("apps/workbench/static/")) return false;
	if (path === "scripts/workbench.mjs") return true;

	// CLI 归档内含预装插件、工作台、源码示例和随包文档
	return /^(apps|docs|examples|market|screenshots|packages\/(engine|i18n|testing))\//.test(path) ||
		(path.startsWith("plugins/") && !path.endsWith(".md")) ||
		["README.md", "README.zh-CN.md", "CONTRIBUTING.md", "package.json", "market.json"].includes(path);
}

/**
 * 沿主线从新到旧收集稳定发行标签，兼容轻量标签和附注标签
 * @param remote 正式运行时远端已存在的标签与对象，预览只使用本地标签
 */
function history(remote) {
	const refs = new Map();
	for (const row of git("tag", "--merged", "HEAD", "--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)").split("\n")) {
		const [tag, object, commit] = row.split("\t");
		const match = /^(?:(sdk|testing|plugin-[a-z-]+)-)?v\d+\.\d+\.\d+$/.exec(publishedTag(tag));
		if (!match || (remote && remote.get("refs/tags/" + tag) !== object)) continue;
		const sha = commit || object;
		if (!refs.has(sha)) refs.set(sha, []);
		refs.get(sha).push({ tag, slug: match[1] ?? "cli" });
	}
	return git("rev-list", "--first-parent", "HEAD").split("\n").flatMap(sha => refs.get(sha) ?? []);
}

/**
 * 排除发布机器人回写的官方归档信息，保留市场身份和语言包的实际变化
 * @param revision 需要比对的 Git 修订
 */
function catalog(revision) {
	const entries = JSON.parse(git("show", revision + ":market.json"));
	return JSON.stringify(entries.map(item => item.kind === "official"
		? { ...item, version: undefined, url: undefined, sha256: undefined } : item));
}

/**
 * 根据包各自最近一次发行后的净变化决定版本，单包发布不重置其他包的比较起点
 * @param level 版本增量类型
 * @param only 仅发行的独立包，省略时自动分析全部包
 * @param remote 已核实的远端标签与对象
 */
export function prepare(level, only, remote) {
	const packages = releasePackages();
	assert.ok(levels.includes(level) && (only === undefined || packages.some(pkg => pkg.slug === only && only !== "cli")), help);
	const tags = history(remote);
	const diffs = new Map();
	const pending = [];
	for (const pkg of packages) {
		const base = tags.find(ref => ref.slug === pkg.slug || ref.slug === "cli")?.tag;
		assert.ok(base, "未找到发行基线，请拉取完整历史和标签 " + pkg.name);
		const before = JSON.parse(git("show", base + ":" + pkg.path));
		assert.equal(pkg.version, before.version, "请先在 Actions 恢复未完成的 Release，或检查手工升版与缺失的标签 " + pkg.name);
		const expected = base.startsWith("v") ? "v" + packages.at(-1).version : pkg.slug + "-v" + before.version;
		assert.equal(publishedTag(base), expected, "基线标签与版本不符 " + base);
		if (!diffs.has(base)) {
			// 不合并重命名的路径，跨包移动时原目录和目标目录都需要发版
			const paths = git("diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--").split("\0").filter(Boolean);
			diffs.set(base, paths.filter(path => path !== "market.json" || catalog(base) !== catalog("HEAD")));
		}
		if (diffs.get(base).some(path => affects(pkg.slug, path))) pending.push({ ...pkg, base });
	}
	if (only && only !== "sdk") assert.ok(!pending.some(pkg => pkg.slug === "sdk"), "SDK 有未发布改动，请先发 SDK 或自动发行整套");
	const selected = pending.filter(pkg => !only || pkg.slug === only);
	if (!selected.length) return;
	// 多个包共同变更时使用主标签，单独一个库或插件可使用自身标签
	if (selected.length > 1 && !selected.some(pkg => pkg.slug === "cli")) {
		selected.push({ ...packages.at(-1), base: tags.find(ref => ref.slug === "cli").tag });
	}
	const changes = selected.map(pkg => ({ ...pkg, from: pkg.version, version: bump(pkg.version, level) }));
	const target = changes.at(-1);
	const tag = (target.slug === "cli" ? "v" : target.slug + "-v") + target.version;
	assert.ok(!git("tag", "--list", tag), "版本标签已存在 " + tag);

	// 独立发行的日志只收录与该包有关的提交，整套发行按主标签归集
	const paths = target.slug === "cli" ? [] : [...new Set(diffs.get(target.base)
		.filter(path => affects(target.slug, path))
		.map(path => path.startsWith("plugins/") || path.startsWith("packages/") ? path.split("/").slice(0, 2).join("/") : path))];
	const log = git("--literal-pathspecs", "log", "--no-merges", "--format=%H%x09%s", target.base + "..HEAD", "--", ...paths);
	const commits = log.split("\n").filter(Boolean).map(line => ({ hash: line.slice(0, line.indexOf("\t")), subject: line.slice(line.indexOf("\t") + 1) }));
	const existing = existsSync("CHANGELOG.md") ? readFileSync("CHANGELOG.md", "utf8") : "";
	const date = new Date().toISOString().slice(0, 10);
	const changelog = renderChangelog({ tag, date, previous: target.base, packages: changes, commits, existing });
	return { tag, changes, changelog, head: git("rev-parse", "HEAD") };
}

/** 阻止未提交改动、暂存内容和未跟踪文件意外进入发行提交 */
function clean() {
	assert.ok(!git("status", "--porcelain"), "请先提交或暂存到 stash，发版要求工作区干净");
}

/**
 * 在隔离工作树中生成升版提交并推送主线，正式标签由工作流验证发布结果后创建
 * @param plan 已通过预检的版本、日志和提交基线
 */
export function pushRelease({ tag, changes, changelog, head }) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-release-git-"));
	const tree = join(root, "release");
	git("worktree", "add", "--quiet", "--detach", tree, head);
	try {
		for (const { path, from, version } of changes) {
			const file = join(tree, path);
			const original = readFileSync(file, "utf8");
			const manifest = JSON.parse(original);
			assert.equal(manifest.version, from);
			const updated = original.replace(/^([ \t]*"version"\s*:\s*")[^"]+"/m, "$1" + version + '"');
			assert.deepEqual(JSON.parse(updated), { ...manifest, version });
			writeFileSync(file, updated);
		}
		writeFileSync(join(tree, "CHANGELOG.md"), changelog);
		git("-C", tree, "add", "--", "CHANGELOG.md", ...changes.map(pkg => pkg.path));
		git("-C", tree, "diff", "--cached", "--check");
		git("-C", tree, "commit", "-m", "chore(release): " + tag);
		const commit = git("-C", tree, "rev-parse", "HEAD");
		clean();
		assert.equal(git("rev-parse", "HEAD"), head);
		assert.equal(git("branch", "--show-current"), "main");
		assert.ok(!git("ls-remote", "--refs", "origin", "refs/tags/" + tag), "远端版本标签已存在 " + tag);
		git("push", "--no-follow-tags", "origin", commit + ":refs/heads/main");
		try {
			git("merge", "--ff-only", commit);
		} catch (error) {
			throw new Error(tag + " 的升版提交已推送，请同步本地主分支，勿重复发版\n" + error.message);
		}
	} finally {
		git("worktree", "remove", "--force", tree);
		rmdirSync(root);
	}
}

/** 限定正式发布的拉取与推送目标，避免在派生仓库误操作或只推送部分远端 */
function synchronize() {
	const official = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)georgehuan1994\/Agent-Insights(?:\.git)?\/?$/i;
	for (const options of [[], ["--push"]]) {
		assert.ok(official.test(git("remote", "get-url", ...options, "--all", "origin")), "请确认 origin 只指向正式的 Agent-Insights 仓库");
	}
	git("fetch", "--tags", "origin", "refs/heads/main:refs/remotes/origin/main");
	if (git("rev-list", "--count", "HEAD..origin/main") !== "0") git("merge", "--ff-only", "origin/main");
	return new Map(git("ls-remote", "--refs", "--tags", "origin").split("\n").map(row => row.split("\t").reverse()));
}

/**
 * 定位主线最近一次升版，手动恢复时允许测试修复进入同一版本
 * @param event 触发本次检查的主线推送或手动运行事件
 */
export function candidate(event) {
	const commit = git("log", "--first-parent", "-1", "--format=%H", "--grep=^chore(release): ", "HEAD");
	assert.ok(commit, "未找到升版提交");
	if (event === "push") assert.equal(commit, git("rev-parse", "HEAD"), "自动发布只接受升版提交");
	else assert.equal(event, "workflow_dispatch", "不支持的发布事件");

	// 标签只能来自升版提交的标题，不能由手动任务任意指定
	const tag = /^chore\(release\): (.+)$/.exec(git("show", "-s", "--format=%s", commit))?.[1];
	releasePage(tag, readFileSync("CHANGELOG.md", "utf8"));
	assert.ok(!git("tag", "--list", tag), "正式标签已存在，请在原发布任务中重跑失败步骤 " + tag);
	const selected = selectPackages(tag, releasePackages());
	const paths = git("diff", "--name-only", "--no-renames", "-z", commit, "HEAD", "--").split("\0").filter(Boolean);
	if (selected.length === 1 && selected[0].slug !== "sdk") {
		assert.ok(!paths.some(path => affects("sdk", path)), "独立发行不能引入尚未发布的 SDK 变更");
	}
	const upgraded = [];
	for (const pkg of selected) {
		const before = JSON.parse(git("show", commit + "^:" + pkg.path));
		const after = JSON.parse(git("show", commit + ":" + pkg.path));
		assert.equal(before.name, pkg.name);
		assert.equal(after.name, pkg.name);
		assert.equal(after.version, pkg.version, "恢复发布时版本发生变化 " + pkg.name);

		// 未升版的包不能借恢复任务带入新实现，否则下次发行可能漏掉这些变更
		if (before.version === pkg.version) {
			assert.ok(!paths.some(path => affects(pkg.slug, path)), "未升版的包有新增变更 " + pkg.name);
			continue;
		}
		assert.ok(levels.some(level => bump(before.version, level) === pkg.version), "版本增量不符 " + pkg.name);
		upgraded.push(pkg.slug);
	}
	assert.ok(upgraded.includes(selected.at(-1).slug), "发行目标没有升版 " + tag);
	return { tag, upgraded };
}

/** 执行只读预览或正式发版，实际写入前确认前一版已在 npm 上线 */
async function main() {
	// 仅工作流的只读预检产生发布参数，恢复使用原版本，不生成新提交
	if (process.argv.length === 3 && process.argv[2] === "--candidate") {
		const { tag, upgraded } = candidate(process.env.GITHUB_EVENT_NAME);
		// 新任务不得接续其他提交的部分上传，原任务重建时仍会在上传前对照归档摘要
		const rerun = Number(process.env.GITHUB_RUN_ATTEMPT) > 1;
		for (const job of await registryPlan(tag)) {
			if (job.upload) assert.ok(upgraded.includes(job.slug), "不能上传未升版的包 " + job.name);
			else assert.ok(!upgraded.includes(job.slug) || rerun, "版本已上线，请重跑原发布任务 " + job.name);
		}
		appendFileSync(process.env.GITHUB_OUTPUT, "tag=" + tag + "\nupgraded=" + upgraded.join(",") + "\n");
		return;
	}
	const { values, positionals } = parseArgs({ allowPositionals: true, options: {
		only: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" },
	} });
	if (values.help) return console.log(help);
	const level = positionals[0] ?? "patch";
	assert.ok(positionals.length <= 1 && levels.includes(level), help);
	assert.equal(git("rev-parse", "--is-shallow-repository"), "false", "请使用完整的 Git 历史");
	let remote;
	if (values["dry-run"]) {
		if (git("status", "--porcelain")) console.log("版本和日志只计算已提交到 HEAD 的改动，介绍预览包含工作区编辑，发版前请提交");
	} else {
		clean();
		assert.equal(git("branch", "--show-current"), "main", "请在 main 分支执行正式发版");
		remote = synchronize();
	}
	const plan = prepare(level, values.only, remote);
	if (!plan) return console.log("没有需要发版的改动");
	if (values["dry-run"]) {
		console.log(plan.changelog.match(/^## (.+)$/m)[1]);
		console.log(previewRelease(plan.tag, plan.changelog));
		return console.log("仅预览，未写入或推送");
	}
	console.log(plan.changelog.split(/^## /m)[1].trimEnd());
	const packages = releasePackages();
	await Promise.all(packages.map(async pkg => {
		const current = await metadata(pkg);
		assert.ok(!shouldPublish(pkg, current), "上次发行尚未同步到 npm，请先恢复原任务 " + pkg.name);
		const next = plan.changes.find(item => item.name === pkg.name);
		if (next) assert.ok(shouldPublish(next, current));
	}));
	pushRelease(plan);
	console.log("已提交 " + plan.tag + " 的发布任务，请查看 https://github.com/georgehuan1994/Agent-Insights/actions/workflows/release.yml");
}

if (import.meta.main) main().catch(error => {
	console.error(error.message);
	process.exitCode = 1;
});
