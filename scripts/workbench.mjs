import { resolve } from "node:path";
import { build as vite } from "vite";

/**
 * 从同一套工作台源码分别构建本地服务和静态演示的浏览器入口
 * @param outDir 工作台静态资源的独立输出目录
 * @param revision 官网预览对应的提交短标识，省略时只保留本地服务的代码
 */
export async function buildWorkbench(outDir, revision) {
	// 两个入口共用分包策略，静态站使用相对路径以便部署到项目子目录
	await vite({
		root: resolve("apps/workbench"), configFile: false, esbuild: { jsx: "automatic" },
		base: revision ? "./" : "/",
		define: { __PAGES__: Boolean(revision), __PAGES_REV__: JSON.stringify(revision ?? "") },
		worker: { format: "es" },
		build: {
			outDir, emptyOutDir: true, chunkSizeWarningLimit: 700,
			license: { fileName: "THIRD_PARTY_LICENSES.md" },
			rollupOptions: {
				output: {
					/**
					 * 将 React 和交互组件分别打包，文件差异模块继续由视图按需加载
					 * @param id Rollup 解析后的模块标识
					 */
					manualChunks(id) {
						// 将四语词典和 React 从入口拆出，避免超过 esbuild 临时文件阈值后触发 Windows 删除权限错误
						if (/\/workbench\/locales\/[^/]+\.json$/.test(id)) return "locales";
						if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react";
						if (/\/node_modules\/(?:@radix-ui|radix-ui|@tanstack|cmdk|react-resizable-panels)\//.test(id)) return "controls";
					},
				},
				// 工作台仅在浏览器运行，React 服务端组件边界指令在本构建中没有作用
				onwarn(warning, report) {
					if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.message.includes('"use client"')) return;
					report(warning);
				},
			},
		},
	});
}
