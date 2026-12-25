import { writeSync } from "node:fs";
import { basename } from "node:path";
import { after } from "node:test";

/**
 * 在当前文件的浏览器测试结束后检查是否有资源阻止进程退出
 * @param graceMs 允许异步资源自然释放的时间，单位为毫秒
 */
export function watchBrowserExit(graceMs = 5_000) {
	// 不保活的计时器仅在其他资源持续占用事件循环时触发
	after(() => {
		setTimeout(() => {
			// 仅记录文件名和资源类型计数，避免将路径和子进程参数写入 CI 日志
			const file = basename(process.argv[1]!);
			const resources: Record<string, number> = {};
			for (const type of process.getActiveResourcesInfo()) resources[type] = (resources[type] ?? 0) + 1;

			// 同步写出诊断后让当前文件以失败结束，避免串行执行时后续文件一直等待
			writeSync(2, `浏览器测试进程未按时退出 ${file} PID ${process.pid} 活跃资源 ${JSON.stringify(resources)}\n`);
			process.exit(1);
		}, graceMs).unref();
	});
}
