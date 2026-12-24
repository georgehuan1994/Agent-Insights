import { build as esbuild } from "esbuild";
import { buildWorkbench } from "./workbench.mjs";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import { unpackDevtools } from "./sync-devtools.mjs";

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

// 应用及子进程使用固定相对路径，使打包安装后的命令与源码仓库一致
await Promise.all([
	build({ ...options, entryPoints: ["apps/cli/launcher.ts"], outfile: "dist/launcher.mjs", banner: { js: "#!/usr/bin/env node" } }),
	build({ ...options, entryPoints: ["apps/cli/index.ts"], outfile: "dist/cli.mjs", banner: { js: "#!/usr/bin/env node" } }),
	build({ ...options, entryPoints: ["apps/cli/worker.ts"], outfile: "dist/worker.mjs" }),
	build({ ...options, entryPoints: ["examples/demo/index.mjs"], outfile: "dist/demo.mjs" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "dist/sdk.mjs" }),
	build({ ...options, entryPoints: ["packages/testing/index.ts"], outfile: "packages/testing/dist/index.js" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "packages/sdk/dist/index.js" }),
	...["codex", "claude-code", "copilot", "ued", "my-agent"].map(name => build({
		...options, entryPoints: [(name === "my-agent" ? "examples/" : "plugins/") + name + "/index.ts"],
		outfile: "dist/plugins/" + name + ".mjs",
	})),
]);

// 本地聊天已并入 copilot，增量构建时清除旧版独立插件产物
rmSync("dist/plugins/vscode-copilot.mjs", { force: true });
chmodSync("dist/cli.mjs", 0o755);
chmodSync("dist/launcher.mjs", 0o755);

// 预装入口与独立发行包复用相同的插件代码
for (const name of ["codex", "claude-code", "copilot", "ued"]) {
	mkdirSync("plugins/" + name + "/dist", { recursive: true });
	cpSync("dist/plugins/" + name + ".mjs", "plugins/" + name + "/dist/index.js");
}
mkdirSync("dist/example", { recursive: true });
cpSync("examples/my-agent/index.ts", "dist/example/index.ts");
cpSync("examples/my-agent/fixtures/demo.log", "dist/example/fixtures/demo.log");
cpSync("market/ja.json", "dist/market/ja.json");

// 只向发布目录写入声明及测试工具所需的私有类型，使用者无需引用仓库源码
const program = ts.createProgram(["packages/sdk/index.ts", "packages/testing/index.ts"], {
	target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, types: ["node"], skipLibCheck: true,
	strict: true, declaration: true, emitDeclarationOnly: true, rootDir: "packages", outDir: "packages/testing/dist",
});
const result = program.emit();
if (result.emitSkipped || result.diagnostics.length) throw new Error("公开接口的类型声明生成失败");
cpSync("packages/testing/dist/sdk/index.d.ts", "packages/sdk/dist/index.d.ts");
writeFileSync("packages/testing/dist/index.d.ts", 'export * from "./testing/index.js";\n');

await buildWorkbench(resolve("dist/web"));

// 火焰图在单独页面初始化 DevTools 环境，保留上游模块的相对导入
unpackDevtools("dist/web/flame");
cpSync("apps/workbench/flame/index.html", "dist/web/flame/index.html");
cpSync("apps/workbench/flame/upstream/LICENSE", "dist/web/flame/LICENSE");
cpSync("apps/workbench/flame/upstream/THIRD_PARTY_NOTICES", "dist/web/flame/THIRD_PARTY_NOTICES");
await build({ entryPoints: ["apps/workbench/flame/frame.ts"], outfile: "dist/web/flame/frame.js", format: "esm", target: "es2022", bundle: true });
