import { writeSync } from "node:fs";
import { basename } from "node:path";
import { after } from "node:test";

/**
 * 在共享浏览器关闭后检查是否有资源阻止进程退出，关闭失败也要启动诊断
 * @param close 释放本文件共用浏览器的限时操作
 * @param graceMs 允许异步资源自然释放的时间，单位为毫秒
 */
export function watchBrowserExit(close: () => Promise<void>, graceMs = 5_000) {
	after(async () => {
		// 关闭期间 Chromium 仍持有管道，只有清理结束后的残留资源才应触发诊断
		try {
			await close();
		} finally {
			setTimeout(() => {
				// 仅记录文件名和资源类型计数，避免将路径和子进程参数写入 CI 日志
				const file = basename(process.argv[1]!);
				const resources: Record<string, number> = {};
				for (const type of process.getActiveResourcesInfo()) resources[type] = (resources[type] ?? 0) + 1;

				// 同步写出诊断后让当前文件以失败结束，避免长期占用测试进程
				writeSync(2, `浏览器测试进程未按时退出 ${file} PID ${process.pid} 活跃资源 ${JSON.stringify(resources)}\n`);
				process.exit(1);
			}, graceMs).unref();
		}
	});
}
