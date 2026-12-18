import { build } from "esbuild";
import { build as vite } from "vite";
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { unpackDevtools } from "./sync-devtools.mjs";

const options = { platform: "node", format: "esm", target: "node22", bundle: true, legalComments: "inline", external: ["esbuild"] };

// 应用及子进程使用固定相对路径，使打包安装后的命令与源码仓库一致
await Promise.all([
	build({ ...options, entryPoints: ["apps/cli/index.ts"], outfile: "dist/cli.mjs", banner: { js: "#!/usr/bin/env node" } }),
	build({ ...options, entryPoints: ["apps/cli/worker.ts"], outfile: "dist/worker.mjs" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "dist/sdk.mjs" }),
	build({ ...options, entryPoints: ["packages/testing/index.ts"], outfile: "packages/testing/dist/index.js" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "packages/sdk/dist/index.js" }),
	...["codex", "claude-code", "copilot", "ued", "my-agent"].map(name => build({
		...options, entryPoints: [(name === "my-agent" ? "examples/" : "plugins/") + name + "/index.ts"],
		outfile: "dist/plugins/" + name + ".mjs",
	})),
]);

// 发布包包含整个 dist，增量构建时移除已停用的 Local 解析器产物
rmSync("dist/plugins/vscode-copilot.mjs", { force: true });
chmodSync("dist/cli.mjs",0o755);
mkdirSync("dist/example", { recursive: true });
cpSync("examples/my-agent/index.ts", "dist/example/index.ts");
cpSync("examples/my-agent/fixtures/demo.log", "dist/example/fixtures/demo.log");

// 只向发布目录写入声明及测试工具所需的私有类型，使用者无需引用仓库源码
const program = ts.createProgram(["packages/sdk/index.ts", "packages/testing/index.ts"], {
	target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, types: ["node"], skipLibCheck: true,
	strict: true, declaration: true, emitDeclarationOnly: true, rootDir: "packages", outDir: "packages/testing/dist",
});
const result = program.emit();
if (result.emitSkipped || result.diagnostics.length) throw new Error("公开接口的类型声明生成失败");
cpSync("packages/testing/dist/sdk/index.d.ts","packages/sdk/dist/index.d.ts");
writeFileSync("packages/testing/dist/index.d.ts",'export * from "./testing/index.js";\n');

await vite({
	root: resolve("apps/workbench"), configFile: false, esbuild: { jsx: "automatic" },
	build: {
		outDir: resolve("dist/web"), emptyOutDir: true, chunkSizeWarningLimit: 700,
		rollupOptions: {
			// 分离依赖版本稳定的交互组件，文件差异模块继续由视图按需加载
			output: {
				manualChunks(id) {
					if (/\/node_modules\/(?:@radix-ui|radix-ui|@tanstack|cmdk|react-resizable-panels)\//.test(id)) return "controls";
				},
			},
			// 工作台仅在浏览器运行，React 服务端组件边界指令在本构建中没有作用
			onwarn(warning,report) {
				if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.message.includes('"use client"')) return;
				report(warning);
			},
		},
	},
});

// 火焰图在单独页面初始化 DevTools 环境，保留上游模块的相对导入
unpackDevtools("dist/web/flame");
cpSync("apps/workbench/flame/index.html", "dist/web/flame/index.html");
cpSync("apps/workbench/flame/upstream/LICENSE", "dist/web/flame/LICENSE");
cpSync("apps/workbench/flame/upstream/THIRD_PARTY_NOTICES", "dist/web/flame/THIRD_PARTY_NOTICES");
await build({ entryPoints: ["apps/workbench/flame/frame.ts"], outfile: "dist/web/flame/frame.js", format: "esm", target: "es2022" });
