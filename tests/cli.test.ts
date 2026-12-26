import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { digest } from "../apps/cli/plugin-package.js";
import { installed, modulePath, plugins, records } from "../apps/cli/plugin-registry.js";

/**
 * 构造只依赖公开 SDK 的本地包，三个根中的同名日志分别提供一条消息
 * @param t 当前用例，负责释放独立的安装清单和合成数据
 * @param required 是否要求用户显式绑定 logs，关闭后可验证撤销全部授权
 */
function fixture(t: TestContext, required = true) {
	// macOS 的临时目录可经符号链接访问，夹具与 CLI 子进程须从同一物理目录解析相对授权路径
	const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ainsights-cli-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 4 }));
	const home = join(cwd, "config");
	const market = join(cwd, "market.json");
	const folder = join(cwd, "reader");
	const loaded = join(cwd, "loaded");
	const discovery = join(cwd, "discover");
	const analyzed = join(cwd, "analyzed");
	writeFileSync(market, "[]");
	mkdirSync(folder);
	for (const root of ["primary", "logs", "archive"]) {
		mkdirSync(join(cwd, root));
		writeFileSync(join(cwd, root, "demo.jsonl"), JSON.stringify({ text: root }) + "\n");
	}

	/**
	 * 仅替换静态清单，让运行声明保持不变以验证加载前后的两次检查
	 * @param apiVersion 包声明的 API 版本
	 * @param version 包声明的发行版本
	 */
	function descriptor(apiVersion: number, version: string) {
		writeFileSync(join(folder, "package.json"), JSON.stringify({
			name: "reader", type: "module", version, agentInsights: { id: "reader", entry: "index.ts", apiVersion },
		}));
	}
	descriptor(2, "1.0.0");
	const declaration = {
		id: "reader", name: "Reader", apiVersion: 2, version: "1.0.0",
		messages: { history: { defaultMessage: "Read history", args: {}, context: "Root access" } },
		roots: [
			{ id: "logs", required, purpose: { key: "history" } },
			{ id: "archive", required: false, purpose: { key: "history" } },
		],
	};

	// 分开记录模块加载、数据发现和分析，防止只校验了静态清单却未经过实际 Worker
	writeFileSync(join(folder, "index.ts"), `
		import { writeFileSync } from "node:fs";
		import { definePlugin } from "@agent-insights/sdk";
		writeFileSync(${JSON.stringify(loaded)}, "ok");
		export default definePlugin({
			...${JSON.stringify(declaration)},
			source: {
				/**
				 * 仅从主根枚举入口
				 * @param ctx 宿主授权的只读服务
				 */
				async *discover(ctx) {
					writeFileSync(${JSON.stringify(discovery)}, "ok");
					for await (const file of ctx.files.glob("*.jsonl")) yield ctx.session.fromFile(file);
				},
				/**
				 * 汇总所有可用根的同名记录
				 * @param ctx 传递给回放任务的授权
				 * @param entry 已发现的入口
				 */
				async *open(ctx, entry) {
					const key = await ctx.files.resolve(entry);
					for (const root of [ctx, ctx.root("logs"), ctx.root("archive")]) {
						if (!root) continue;
						for await (const line of root.jsonl(key)) {
							yield ctx.events.message({ role: "user", text: line.value.text, evidence: line.ref });
						}
					}
				}
			},
			/**
			 * 记录从快照分页读出的活动数
			 * @param view 绑定已发布版本的只读视图
			 */
			async *analyze(view) {
				const rows = await view.page("entities", 0, 10);
				writeFileSync(${JSON.stringify(analyzed)}, String(rows.length));
				yield {};
			}
		});
	`);

	/**
	 * 通过构建产物运行真实插件子命令，不复用前一个进程的注册状态
	 * @param args 插件管理命令及参数
	 */
	function invoke(...args: string[]) {
		const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", resolve("dist/cli.mjs"), "plugin", ...args], {
			cwd, encoding: "utf8", windowsHide: true, timeout: 30_000,
			env: { ...process.env, LC_ALL: "en", AGENT_INSIGHTS_HOME: home, AGENT_INSIGHTS_MARKET: market },
		});
		assert.ifError(result.error);
		return result;
	}

	/**
	 * 要求 CLI 正常结束并返回标准输出
	 * @param args 插件管理命令及参数
	 */
	function pass(...args: string[]) {
		const result = invoke(...args);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	}

	/**
	 * 核对预期错误并防止失败时泄漏数据目录
	 * @param expected 稳定契约错误码或授权提示
	 * @param args 触发错误的参数
	 */
	function fail(expected: string | RegExp, ...args: string[]) {
		const result = invoke(...args);
		assert.equal(result.status, 1, result.stdout);
		if (typeof expected === "string") assert.equal(result.stderr.trim(), expected);
		else assert.match(result.stderr, expected);
		assert.equal(result.stderr.includes(cwd), false);
	}
	return { cwd, home, pass, fail, descriptor, declaration, loaded, discovery, analyzed };
}

test("CLI 清单只加载声明，检查命令回放多根日志并校验附带分析器", t => {
	const { pass, fail, declaration, loaded, discovery, analyzed } = fixture(t);
	const check = ["check", "./reader", "--root", "./primary"];
	assert.deepEqual(JSON.parse(pass(...check, "--manifest")), { ...declaration, capabilities: { source: true, analyze: true } });
	assert.equal(existsSync(loaded), true);
	assert.equal(existsSync(discovery), false);
	assert.equal(existsSync(analyzed), false);

	// 必需根在发现前核验，缺失的可选根只影响可还原的记录数量
	fail('root.required {"root":"logs"}', ...check);
	fail('root.required {"root":"logs"}', ...check, "--bind", "logs=./missing");
	fail("root.undeclared", ...check, "--bind", "other=./logs");
	assert.equal(existsSync(discovery), false);
	assert.match(pass(...check, "--bind", "logs=./logs", "--bind=archive=./missing"), /Passed reader · Entries: 1 · Events: 2/);
	assert.equal(readFileSync(analyzed, "utf8"), "2");
	assert.match(pass(...check, "--bind=logs=./logs", "--bind", "archive=./archive"), /Passed reader · Entries: 1 · Events: 3/);
	assert.equal(readFileSync(analyzed, "utf8"), "3");
});

test("CLI 注册不执行模块，信任后才能保存命名根，授权失败保留上一份配置", t => {
	const { cwd, home, pass, fail, loaded, discovery } = fixture(t);
	const install = ["install", "./reader", "--root", "./primary"];
	const enable = ["enable", "reader", "--trust"];
	const record = () => records(home).find(item => item.id === "reader")!;
	fail("root.authorization", ...install, "--bind", "logs=./logs");
	pass(...install);
	assert.equal(record().apiVersion, 2);
	assert.equal(record().enabled, false);
	fail(/--trust/, "enable", "reader", "--bind", "logs=./logs");
	assert.equal(existsSync(loaded), false);

	// 绑定到缺失目录或普通文件都不能满足必需根授权
	fail("root.required", ...enable);
	fail("root.required", ...enable, "--bind", "logs=./missing");
	fail("root.required", ...enable, "--bind", "logs=./logs/demo.jsonl");
	fail("root.undeclared", ...enable, "--bind", "other=./logs");
	assert.equal(existsSync(loaded), true);
	assert.equal(existsSync(discovery), false);
	assert.equal(record().enabled, false);
	assert.equal(record().roots, undefined);

	// 授权写入私有注册表，后续运行能恢复配置，网页插件列表不携带这些目录
	pass(...enable, "--bind", "logs=./logs", "--bind", "archive=./archive");
	const roots = { logs: join(cwd, "logs"), archive: join(cwd, "archive") };
	const active = installed(home).find(item => item.id === "reader")!;
	assert.equal(active.root, join(cwd, "primary"));
	assert.deepEqual(active.roots, roots);
	assert.equal("roots" in plugins(home).find(item => item.id === "reader")!, false);
	fail("root.required", ...enable, "--clear-bindings");
	assert.deepEqual(record().roots, roots);
	pass("disable", "reader");
	pass(...enable);
	assert.deepEqual(record().roots, roots);
	pass(...enable, "--bind", "logs=./logs");
	assert.deepEqual(record().roots, { logs: roots.logs });
});

test("CLI 可选授权可全部撤销，保留名、重复名与矛盾参数均不落盘", t => {
	const { home, cwd, pass, fail } = fixture(t, false);
	const enable = ["enable", "reader", "--trust"];
	const active = () => installed(home).find(item => item.id === "reader")!;
	pass("install", "./reader", "--root", "./primary");
	pass(...enable, "--bind", "archive=./archive");
	fail("root.binding", ...enable, "--bind", "default=./logs");
	fail("root.binding", ...enable, "--bind=logs=./logs", "--bind", "logs=./archive");
	fail("root.binding", ...enable, "--bind", "logs=./logs", "--clear-bindings");
	assert.deepEqual(active().roots, { archive: join(cwd, "archive") });
	pass(...enable, "--clear-bindings");
	assert.equal(active().roots, undefined);
});

test("CLI · 确认更新时重新核对摘要，只继承新声明仍接受的目录授权", t => {
	const { cwd, home, pass, fail, loaded, discovery } = fixture(t);
	const root = join(cwd, "primary");
	const grants = { logs: join(cwd, "logs"), retired: join(cwd, "archive") };

	// 模拟已启用的同源插件，更新期间仅列举安装信息，不应加载任一模块
	const code = Buffer.from("throw Error('unexpected plugin load')");
	const hash = digest(code);
	const module = modulePath(home, "reader", hash);
	mkdirSync(join(home, "plugins"), { recursive: true });
	writeFileSync(module, code);
	const current = { id: "reader", name: "reader", version: "0.9.0", apiVersion: 2, source: "local", module, digest: hash };
	writeFileSync(join(home, "plugins.json"), JSON.stringify([{ ...current, root, roots: grants, enabled: true }]));
	const active = () => installed(home).find(item => item.id === "reader");

	// 确认前继续使用当前模块，未授权或摘要不匹配时不得执行候选
	pass("update", "reader", "./reader");
	const pending = records(home).find(item => item.id === "reader")!.pending!;
	assert.notEqual(pending.digest, hash);
	fail(/--trust/, "confirm", "reader");
	fail(/--trust/, "confirm", "reader", "--trust", "--digest", hash);
	assert.equal(existsSync(loaded), false);
	assert.equal(active()?.module, module);

	// 即使 retired 和 archive 指向同一目录，也不能把授权转给新名称
	pass("confirm", "reader", "--trust", "--digest", pending.digest);
	assert.equal(active()?.module, pending.module);
	assert.equal(active()?.root, root);
	assert.deepEqual(active()?.roots, { logs: grants.logs });
	assert.equal(existsSync(loaded), true);
	assert.equal(existsSync(discovery), false);
	assert.equal(existsSync(module), false);
	assert.equal(readFileSync(join(root, "demo.jsonl"), "utf8"), '{"text":"primary"}\n');
});

test("CLI 静态清单与模块的 API 或包版本不一致时阻止检查和启用", t => {
	const { pass, fail, descriptor, home, loaded, discovery } = fixture(t);
	descriptor(3, "1.0.0");
	fail(/plugin\.apiVersion .*Unsupported plugin API/, "install", "./reader");
	assert.equal(existsSync(loaded), false);
	descriptor(1, "1.0.0");
	fail(/plugin\.apiVersion .*Unsupported plugin API/, "check", "./reader", "--manifest");
	descriptor(2, "1.0.1");
	fail("plugin.packageVersion", "check", "./reader", "--manifest");
	pass("install", "./reader", "--root", "./primary");
	fail("plugin.packageVersion", "enable", "reader", "--trust", "--bind", "logs=./logs");
	assert.equal(records(home).find(item => item.id === "reader")?.enabled, false);
	assert.equal(existsSync(discovery), false);
});
