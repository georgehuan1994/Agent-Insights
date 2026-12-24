import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { list } from "tar";

test("离线打包七个独立版本的发行包，输出仅含已校验的归档，重复运行不覆盖原文件", t => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const cwd = mkdtempSync(join(tmpdir(), "ainsights-release-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));

	// 在仓库外运行，并用含空格的相对路径确认命令行参数不会被 shell 拆分
	const out = "候选 版本";
	const args = [join(root, "scripts/pack-release.mjs"), out];
	const options = {
		cwd, windowsHide: true, timeout: 90000, encoding: "utf8" as const,
		env: { ...process.env, npm_config_offline: "true", npm_config_registry: "http://127.0.0.1:1/", COREPACK_ENABLE_NETWORK: "0" },
	};
	const result = spawnSync(process.execPath, args, options);
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);

	// 从各包自己的清单确定预期文件名，允许插件和宿主使用不同的稳定版或预览版
	const dirs = [".", "packages/sdk", "packages/testing", "plugins/claude-code", "plugins/codex", "plugins/copilot", "plugins/ued"];
	const names = dirs.map(dir => {
		const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
		return manifest.name.slice(1).replace("/", "-") + "-" + manifest.version + ".tgz";
	});
	assert.deepEqual(readdirSync(join(cwd, out)).sort(), names.sort());
	const repeated = spawnSync(process.execPath, args, options);
	assert.notEqual(repeated.status, 0);
	assert.match(repeated.stderr, /空目录/);

	// 使用同一工作树第二次打包，避免发布阶段重算的摘要与预检阶段不同
	const second = "独立复验";
	const replay = spawnSync(process.execPath, [args[0]!, second], options);
	assert.equal(replay.status, 0, replay.error?.message ?? replay.stderr);
	assert.deepEqual(readdirSync(join(cwd, second)).sort(), names);

	// 直接读取最终交付目录，确认两轮字节一致且匹配脚本打印的摘要
	for (const name of names) {
		const file = join(cwd, out, name);
		const data = readFileSync(file);
		assert.ok(data.equals(readFileSync(join(cwd, second, name))), name + " 重复打包结果不同");
		const hash = createHash("sha256").update(data).digest("hex");
		assert.ok(result.stdout.split(/\r?\n/).includes(hash + "  " + name), name);
		const paths = new Set<string>();
		list({ file, sync: true, strict: true, onReadEntry: entry => paths.add(entry.path) });
		for (const path of ["package.json", "LICENSE", name.startsWith("agent-insights-cli-") ? "dist/launcher.mjs" : "dist/index.js"]) {
			assert.ok(paths.has("package/" + path), name + " 缺少 " + path);
		}

		// 从归档自身核对升级器要求的两个入口，防止上次构建的资源混入发行包
		if (name.startsWith("agent-insights-cli-")) {
			const prefix = "package/dist/web/flame/";
			assert.deepEqual([...paths].filter(path => path.startsWith(prefix)).sort(), [prefix + "frame.js", prefix + "index.html"]);
		}
	}
});
