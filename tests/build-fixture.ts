import { writeFileSync } from "node:fs";
import { buildSync } from "esbuild";

/**
 * 将文件入口或内联模块编译为独立的测试插件，与发行构建一样由 Node 写入临时文件
 * @param outfile 测试专用目录下的插件路径
 * @param entry 仓库内的 TypeScript 入口，或以内联模块形式提供的导出声明
 */
export function buildFixture(outfile: string, entry: string | {
	/** 在仓库根目录解析依赖的模块源码 */
	contents: string;
}) {
	// 部分 Windows 环境拒绝 esbuild 子进程直接创建模块文件
	const input = typeof entry === "string" ? { entryPoints: [entry] } : { stdin: { ...entry, resolveDir: process.cwd() } };
	const result = buildSync({ ...input, platform: "node", bundle: true, format: "esm", outfile, write: false });
	for (const file of result.outputFiles) writeFileSync(file.path, file.contents);
}
