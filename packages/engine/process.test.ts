import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { run, type IReport } from "./process.js";

/**
 * 用可控的子进程事件顺序复现 IPC 消息延后送达，无需依赖机器负载或固定延时
 * @param t 负责恢复进程创建方法和计时器的测试上下文
 */
function start(t: TestContext) {
	// 使用虚拟时钟，避免遗漏退出兜底时测试等待真实的两分钟超时
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const worker = Object.assign(new EventEmitter(), { send: t.mock.fn(), kill: t.mock.fn() });
	t.mock.method(childProcess, "fork", () => worker);
	const controller = new AbortController();
	const result = run({ module: "/demo/plugin.mjs", root: "/demo/sessions" }, controller.signal);
	return { worker, result, controller };
}

test("插件进程退出后仍接收 IPC 通道中尚未送达的目录报告", async t => {
	const { worker, result } = start(t);
	const declaration = { id: "demo", name: "示例", apiVersion: 2, version: "1.0.0" } as const;
	const report: IReport = {
		meta: { ...declaration, declaration, analyzer: false },
		sessions: [], stamps: new Map(), count: 0, missing: false,
	};

	// 发送完成的插件可以先正常退出，父进程随后才收到完整报告
	worker.emit("exit", 0, null);
	worker.emit("message", { report });
	worker.emit("close", 0, null);
	assert.equal(await result, report);
});

test("插件退出后送达的具体错误优先于通道关闭时的通用错误", async t => {
	const { worker, result } = start(t);
	worker.emit("exit", 0, null);
	worker.emit("message", { error: "插件身份已变化" });
	worker.emit("close", 0, null);
	await assert.rejects(result, /插件身份已变化/);
});

test("插件没有返回消息时在通道关闭后立即报错", async t => {
	const { worker, result } = start(t);
	worker.emit("exit", 1, null);
	worker.emit("close", 1, null);

	// 若漏掉关闭事件，推进时钟后将收到超时错误，不能误判为正常兜底
	t.mock.timers.runAll();
	await assert.rejects(result, /插件进程异常退出/);
});

test("取消插件任务后忽略迟到的消息和关闭事件，只清理一次", async t => {
	const { worker, result, controller } = start(t);
	controller.abort();
	worker.emit("exit", null, "SIGTERM");
	worker.emit("message", { error: "插件身份已变化" });
	worker.emit("close", null, "SIGTERM");
	await assert.rejects(result, /已取消/);
	assert.equal(worker.kill.mock.callCount(), 1);
});
