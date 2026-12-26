import { build as esbuild } from "esbuild";
import { buildWorkbench } from "./workbench.mjs";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve, relative, sep } from "node:path";
import ts from "typescript";
import { isBuiltin } from "node:module";
import { buildCatalog } from "./language-catalog.mjs";
import { readBundles } from "./check-locales.mjs";

const options = {
	platform: "node", format: "esm", target: "node22", bundle: true, legalComments: "inline",
	external: ["esbuild", "tar", "semver"],
	define: { __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")).version) },
};

/**
 * 编译入口并由 Node 创建目录和写入产物，避免部分 Windows 环境拒绝 esbuild 子进程写入
 * @param config 包含入口和输出路径的 esbuild 配置
 */
async function build(config) {
	const { outputFiles } = await esbuild({ ...config, write: false });
	for (const file of outputFiles) {
		mkdirSync(dirname(file.path), { recursive: true });
		writeFileSync(file.path, file.contents);
	}
}

/**
 * 检查插件的源码依赖，包括打包时会被擦除的类型导入
 * @param directory 插件自有源码根目录
 */
function verifyImports(directory) {
	const queue = new Set([resolve(directory, "index.ts")]);
	for (const file of queue) {
		const code = readFileSync(file, "utf8");
		for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
			if (fileName === "@agent-insights/sdk" || isBuiltin(fileName)) continue;
			const dependency = resolve(dirname(file), fileName.replace(/\.js$/, ".ts"));
			const path = relative(directory, dependency);
			if (!fileName.startsWith(".") || path === ".." || path.startsWith(".." + sep) || resolve(directory, path) !== dependency) {
				throw new Error(directory + " 插件依赖未公开的模块 " + fileName);
			}
			if (!path.endsWith(".json")) queue.add(dependency);
		}
	}
}

for (const directory of ["plugins/codex", "plugins/claude-code", "plugins/copilot", "plugins/ued", "examples/my-agent"]) verifyImports(directory);

// 在清理旧产物前定位缺译、重复键和无效模板
const bundles = readBundles();

// 增量构建不得把旧版声明、模板和插件入口带入发行包
for (const directory of ["packages/sdk/dist", "packages/testing/dist", "dist/plugins", "dist/example"]) {
	rmSync(directory, { recursive: true, force: true });
}

// 应用及子进程使用固定相对路径，使打包安装后的命令与源码仓库一致
await Promise.all([
	build({ ...options, entryPoints: ["apps/cli/launcher.ts"], outfile: "dist/launcher.mjs", banner: { js: "#!/usr/bin/env node" } }),
	build({ ...options, entryPoints: ["apps/cli/index.ts"], outfile: "dist/cli.mjs", banner: { js: "#!/usr/bin/env node" } }),
	build({ ...options, entryPoints: ["apps/cli/worker.ts"], outfile: "dist/worker.mjs" }),
	build({ ...options, entryPoints: ["examples/demo/index.mjs"], outfile: "dist/demo.mjs" }),
	build({ ...options, entryPoints: ["examples/demo/demo-claude.mjs"], outfile: "dist/demo-claude.mjs" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "dist/sdk.mjs" }),
	build({ ...options, entryPoints: ["packages/testing/index.ts"], outfile: "packages/testing/dist/index.js" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "packages/sdk/dist/index.js" }),
	...["codex", "claude-code", "copilot", "ued", "my-agent"].map(name => build({
		...options, entryPoints: [(name === "my-agent" ? "examples/" : "plugins/") + name + "/index.ts"],
		outfile: "dist/plugins/" + name + ".mjs",
	})),
]);

// 使用与本次发行完全相同的插件声明生成离线翻译目录
await buildCatalog(bundles);

chmodSync("dist/cli.mjs", 0o755);
chmodSync("dist/launcher.mjs", 0o755);

// 预装入口与独立发行包复用相同的插件代码
for (const name of ["codex", "claude-code", "copilot", "ued"]) {
	mkdirSync("plugins/" + name + "/dist", { recursive: true });
	cpSync("dist/plugins/" + name + ".mjs", "plugins/" + name + "/dist/index.js");
}
mkdirSync("dist/example", { recursive: true });
for (const path of ["index.ts", "fixtures/demo.log", "archive/batch.log", "ja.json"]) cpSync("examples/my-agent/" + path, "dist/example/" + path);
cpSync("market/ja.json", "dist/market/ja.json");

// 只向发布目录写入声明及测试工具所需的私有类型，使用者无需引用仓库源码
const program = ts.createProgram(["packages/sdk/index.ts", "packages/testing/index.ts"], {
	target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, types: ["node"], skipLibCheck: true,
	strict: true, declaration: true, emitDeclarationOnly: true, rootDir: "packages", outDir: "packages/testing/dist",
});
const result = program.emit();
if (result.emitSkipped || result.diagnostics.length) throw new Error("公开接口的类型声明生成失败");
cpSync("packages/testing/dist/sdk", "packages/sdk/dist", { recursive: true });
writeFileSync("packages/testing/dist/index.d.ts", 'export * from "./testing/index.js";\n');

await buildWorkbench(resolve("dist/web"));

// 独立时间轴框架由本地服务和静态演示以相同的相对地址加载
mkdirSync("dist/web/flame", { recursive: true });
await build({ entryPoints: ["apps/workbench/flame/frame.ts"], outfile: "dist/web/flame/frame.js", format: "esm", target: "es2022", bundle: true });
cpSync("apps/workbench/flame/index.html", "dist/web/flame/index.html");
