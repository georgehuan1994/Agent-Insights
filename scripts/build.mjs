import { build } from "esbuild";
import { build as vite } from "vite";
import { chmodSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const options = { platform: "node", format: "esm", target: "node22", bundle: true, legalComments: "inline", external: ["esbuild"] };

// 应用及子进程使用固定相对路径，使打包安装后的命令与源码仓库一致
await Promise.all([
	build({ ...options, entryPoints: ["apps/cli/index.ts"], outfile: "dist/cli.mjs", banner: { js: "#!/usr/bin/env node" } }),
	build({ ...options, entryPoints: ["apps/cli/worker.ts"], outfile: "dist/worker.mjs" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "dist/sdk.mjs" }),
	build({ ...options, entryPoints: ["packages/testing/index.ts"], outfile: "packages/testing/dist/index.js" }),
	build({ ...options, entryPoints: ["packages/sdk/index.ts"], outfile: "packages/sdk/dist/index.js" }),
	...["codex", "claude-code", "vscode-copilot", "ued", "my-agent"].map(name => build({
		...options, entryPoints: [(name === "my-agent" ? "examples/" : "plugins/") + name + "/index.ts"],
		outfile: "dist/plugins/" + name + ".mjs",
	})),
]);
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
	build: { outDir: resolve("dist/web"), emptyOutDir: true, chunkSizeWarningLimit: 700 },
});
