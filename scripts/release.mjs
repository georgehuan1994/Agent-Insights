import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const repository = "georgehuan1994/Agent-Insights";
const registry = "https://registry.npmjs.org/";
const scope = "@agent-insights/";
const slugs = ["sdk", "testing", "plugin-codex", "plugin-claude-code", "plugin-copilot", "plugin-ued", "cli"];
const read = path => JSON.parse(readFileSync(path, "utf8"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

/**
 * 校验三个不带前导零的版本号字段，排除预发布版与构建后缀
 * @param version 工作区或 npm 声明的稳定版
 */
export function stable(version) {
	assert.equal(typeof version, "string");
	const parts = version.split(".");
	assert.ok(parts.length === 3 && parts.every(p => /^(0|[1-9]\d*)$/.test(p) && Number.isSafeInteger(Number(p))), "无效稳定版 " + version);
	return parts.map(Number);
}

/**
 * 按精确的稳定标签选择所有发行包或单个独立包
 * @param tag Git 标签，如 v0.1.1 或 plugin-codex-v1.0.1
 * @param packages 已按依赖顺序排列的包
 */
export function selectPackages(tag, packages) {
	const target = packages.find(pkg => {
		const slug = pkg.name.slice(scope.length);
		return (slug === "cli" ? "v" : slug + "-v") + pkg.version === tag;
	});
	assert.ok(target, "标签与待发布版本不符 " + tag);
	const selected = target.name === scope + "cli" ? packages : [target];
	for (const pkg of selected) stable(pkg.version);
	return selected;
}

/**
 * 跳过已上线的版本，拒绝降级、占用过的版本及不完整的注册表记录
 * @param pkg 本轮待发布的包名和版本
 * @param metadata npm 返回的完整包信息
 */
export function shouldPublish(pkg, metadata) {
	const latest = metadata?.["dist-tags"]?.latest;
	const current = metadata?.versions?.[latest];
	assert.ok(metadata?.name === pkg.name && current?.name === pkg.name && current.version === latest, "npm 元数据异常 " + pkg.name);
	const before = stable(latest);
	const after = stable(pkg.version);
	if (latest === pkg.version) return false;
	assert.ok(after.map((part, i) => part - before[i]).find(n => n !== 0) > 0, "禁止回退 latest " + pkg.name);
	assert.ok(!Object.hasOwn(metadata.versions, pkg.version), "版本已存在 " + pkg.name + "@" + pkg.version);
	return true;
}

/**
 * 在 npm 发布后的传播窗口内等待元数据和归档可下载
 * @param url npm 官方注册表资源
 * @param ready 判断响应是否已对应目标版本
 * @param attempts 允许的最大请求次数
 */
async function download(url, ready, attempts = 4) {
	for (let i = 0; i < attempts; i++) {
		try {
			const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20_000), cache: "no-store" });
			if (response.ok) {
				const data = Buffer.from(await response.arrayBuffer());
				if (ready(data)) return data;
			} else {
				await response.body?.cancel();
				if (![404, 408, 429].includes(response.status) && response.status < 500) throw new Error("npm HTTP " + response.status);
			}
		} catch (error) {
			if (!(error instanceof TypeError) && error.name !== "TimeoutError") throw error;
		}
		if (i + 1 < attempts) await delay(Math.min(10, 2 ** i) * 1000);
	}
	throw new Error("npm 资源未同步 " + url);
}

/** 按依赖顺序读取七个公开包，生成版本与正式发布共用同一份包名和路径映射 */
export function releasePackages() {
	return slugs.map(slug => {
		const dir = slug === "cli" ? "." : slug.startsWith("plugin-") ? "plugins/" + slug.slice(7) : "packages/" + slug;
		const path = dir === "." ? "package.json" : dir + "/package.json";
		const manifest = read(path);
		assert.equal(manifest.name, scope + slug);
		assert.equal(manifest.repository.url, "git+https://github.com/" + repository + ".git");
		stable(manifest.version);
		return { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies, slug, path };
	});
}

/**
 * 仅查询包的版本列表，避免提前请求尚未发布的归档导致缓存 404
 * @param pkg 待核验的公开包
 */
export async function metadata(pkg) {
	return JSON.parse(await download(registry + pkg.name.replace("/", "%2f"), () => true));
}

/**
 * 在发布前检查所有候选版本，防止到中途才发现后续包的版本冲突
 * @param tag 本次拟创建的正式标签
 * @param directory 已验收归档所在的目录，纯预检时可省略
 */
export async function plan(tag, directory) {
	const packages = releasePackages();
	const selected = selectPackages(tag, packages);
	const sdk = packages[0];

	if (!selected.includes(sdk) && selected.some(pkg => pkg.dependencies?.[sdk.name])) {
		const pinned = (await metadata(sdk)).versions?.[sdk.version];
		assert.ok(pinned?.name === sdk.name && pinned.version === sdk.version, "请先发布工作区引用的 SDK " + sdk.version);
	}
	const market = read("market.json");
	const jobs = await Promise.all(selected.map(async pkg => {
		const { name, slug, version } = pkg;
		const upload = shouldPublish(pkg, await metadata(pkg));
		const plugin = slug.startsWith("plugin-");
		const entry = market.find(item => item.kind === "official" && item.package === name);
		if (plugin) assert.ok(entry, "未在市场登记 " + name);
		const file = directory && resolve(directory, "agent-insights-" + slug + "-" + version + ".tgz");
		const sha256 = file && digest(readFileSync(file));
		return { name, slug, version, upload, file, sha256, entry };
	}));
	for (const job of jobs) console.log(job.upload ? "待发布" : "已发布", job.name + "@" + job.version);
	return jobs;
}

/**
 * 重新读取线上 latest 和实际归档，核对 npm 完整性与待发布制品的摘要
 * @param job 已完成发布或正在恢复市场更新的任务
 */
async function verify(job) {
	const { name, slug, version, sha256, upload, entry } = job;
	const endpoint = registry + name.replace("/", "%2f") + "/latest";
	const pkg = JSON.parse(await download(endpoint, bytes => JSON.parse(bytes).version === version, 60));
	const url = registry + name + "/-/" + slug + "-" + version + ".tgz";
	assert.equal(pkg.name, name);
	assert.equal(pkg.dist.tarball, url);
	if (entry) {
		// 市场按精确版本重新读取包信息，该端点可能比 latest 更晚可用
		const exact = JSON.parse(await download(registry + name.replace("/", "%2f") + "/" + version, () => true, 60));
		assert.equal(exact.dist.integrity, pkg.dist.integrity, name);
	}
	const archive = await download(url, () => true, 60);
	assert.equal("sha512-" + createHash("sha512").update(archive).digest("base64"), pkg.dist.integrity, name);

	// 已同步的插件沿用线上摘要，尚未写入市场的版本必须能匹配本次构建
	const actual = digest(archive);
	if (upload || entry) {
		const expected = !upload && entry?.version === version ? entry.sha256 : sha256;
		assert.equal(actual, expected, "npm 归档与待发布制品不一致 " + name);
	}
	console.log("已核验", name + "@" + version, actual);
	return { name, version, sha256: actual };
}

/**
 * 在上传新包前校验发布范围，返回本轮无需重复上传的归档回执
 * @param jobs 重新读取 npm 后得到的任务
 * @param upgraded 预检确认升版的包名，不含组织前缀
 */
export async function checkUploads(jobs, upgraded) {
	assert.ok(upgraded.includes(jobs.at(-1).slug), "预检缺少目标包");
	for (const job of jobs) assert.ok(!job.upload || upgraded.includes(job.slug), "不能上传未升版的包 " + job.name);

	// 部分上传后重跑时，所有已上线的本轮制品都要与测试过的归档逐字节一致
	return Promise.all(jobs.filter(job => !job.upload).map(async job => {
		const archive = await verify(job);
		if (upgraded.includes(job.slug)) assert.equal(archive.sha256, job.sha256, "已发布归档与本轮制品不符 " + job.name);
		return archive;
	}));
}

/**
 * 仅在正式仓库的主线发布任务中用 OIDC 发布已测试归档，完整核验后输出市场回执
 * @param tag 预检确认的正式标签
 * @param directory 测试任务交付的七个归档所在的目录
 * @param output 交给市场写入任务的回执文件
 */
async function publish(tag, directory, output) {
	const env = process.env;
	assert.ok(env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === repository && ["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) &&
		env.GITHUB_REF === "refs/heads/main" && env.RELEASE_TAG === tag && env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN &&
		!env.NPM_TOKEN && !env.NODE_AUTH_TOKEN, "仅允许正式仓库的 GitHub Actions 主线任务通过 OIDC 发布");
	const jobs = await plan(tag, directory);
	const receipts = await checkUploads(jobs, env.RELEASE_PACKAGES.split(","));
	const uploads = jobs.filter(job => job.upload);
	for (const job of uploads) {
		execFileSync("npm", [
			"publish", job.file, "--registry=" + registry, "--access=public", "--tag=latest", "--provenance", "--ignore-scripts", "--loglevel=warn",
		], { stdio: "inherit" });

		// 下游依赖会固定到 SDK 的精确版本，必须等到它已可下载再继续
		if (job.slug === "sdk") await verify(job);
	}

	// 合并已核验的线上包与本次新上传的插件，只向市场传递插件回执
	receipts.push(...await Promise.all(uploads.filter(job => job.slug !== "sdk").map(verify)));
	writeFileSync(output, JSON.stringify(receipts.filter(receipt => receipt.name.startsWith(scope + "plugin-"))), { flag: "wx" });
}

if (import.meta.main) {
	const [mode, tag = "v" + read("package.json").version, directory, output] = process.argv.slice(2);
	if (mode === "--check") await plan(tag, directory);
	else if (mode === "--publish" && tag && directory && output) await publish(tag, directory, output);
	else throw new Error("用法 node scripts/release.mjs --check [标签] [归档目录]");
}
