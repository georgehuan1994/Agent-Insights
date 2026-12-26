import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";

/** 单个测试资源的释放动作 */
type TCleanup = () => void | Promise<void>;

const cleanups = new WeakMap<TestContext, TCleanup[]>();

/**
 * 按获取资源的逆序清理，即使关闭浏览器失败也继续停止服务并删除样本目录
 * @param t 当前测试的上下文
 * @param release 释放本次获取的资源
 */
export function onCleanup(t: TestContext, release: TCleanup) {
	const stack = cleanups.get(t);
	if (stack) {
		stack.push(release);
		return;
	}

	// Node 按注册顺序运行 after，某个钩子抛错时会跳过后续钩子
	const actions = [release];
	cleanups.set(t, actions);
	t.after(async () => {
		const errors = [];
		for (const action of actions.reverse()) {
			try {
				await action();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length) throw new AggregateError(errors, errors.map(String).join("\n"));
	});
}

/**
 * 断开 IPC 让 CLI 正常退出，超时则终止该子进程并报告失败
 * @param child 当前测试启动的工作台服务
 */
async function stopServer(child: ChildProcess) {
	try {
		if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;

		// 先监听退出事件，避免遗漏断连后立即退出的进程
		const stopped = once(child, "exit", { signal: AbortSignal.timeout(8_000) });
		if (child.connected) child.disconnect();
		const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
		try {
			const [code, signal] = await stopped;
			if (code !== 0) throw new Error(`工作台服务 PID ${child.pid} 异常退出 ${signal ?? code}`);
		} finally {
			clearTimeout(timer);
		}
	} finally {
		// 插件构建进程可能仍持有继承的管道，释放测试端的句柄，无需等待后代进程关闭管道
		child.stdout?.destroy();
		child.stderr?.destroy();
		child.unref();
	}
}

/**
 * 启动打包后的 CLI，按行读取监听地址并持续排空服务输出
 * @param t 当前测试的上下文
 * @param args 工作台启动参数，端口和浏览器由测试统一管理
 * @param root 测试结束后要删除的临时样本目录，省略时保留原目录
 * @param env 隔离会话来源的子进程环境，默认继承测试环境
 * @param entry 工作台入口，外部安装验收时指定已安装包内的启动器
 * @param cwd 工作台运行目录，默认使用当前目录
 */
export async function startCliServer(t: TestContext, args: string[], root?: string, env = process.env,
	entry = "dist/cli.mjs", cwd = process.cwd()) {
	if (root) onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	t.signal.throwIfAborted();
	// 指定公开地址时，控制台只打印代理域名，从启动器的就绪消息取回实际测试端口
	const proxy = args.includes("--public-url");
	const child = fork(entry, [...args, "--port", "0", "--no-open"], {
		cwd, env: proxy ? { ...env, AGENT_INSIGHTS_MANAGED: "1" } : env, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"],
	});
	onCleanup(t, () => stopServer(child));

	// 服务地址可能跨越多个数据块，启动失败或超时时结束等待
	const signal = AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]);
	const output = createInterface({ input: child.stdout!, signal });
	let failure = "";
	let local: string | undefined;
	if (proxy) child.on("message", data => {
		if (data && typeof data === "object" && "type" in data && data.type === "ainsights.ready" && "port" in data) {
			local = "http://127.0.0.1:" + data.port + "/";
			output.close();
		}
	});
	child.stderr!.setEncoding("utf8").on("data", chunk => { failure = (failure + chunk).slice(-1024); });
	child.once("error", error => {
		failure = error.message;
		output.close();
	});
	child.once("exit", () => output.close());
	try {
		for await (const line of output) {
			const url = /^Agent Insights\s+(https?:\/\/[^/]+\/)/.exec(line)?.[1];
			if (url && !proxy) return url;
		}
		if (local) return local;
		t.signal.throwIfAborted();
		throw new Error(`工作台服务${signal.aborted ? "启动超时" : "启动失败"} ${failure}`);
	} finally {
		output.close();
		child.stdout!.resume();
	}
}

/**
 * 启动打包后的工作台，返回本次测试的回环地址
 * @param t 负责在测试结束后关闭子进程的上下文
 * @param source 内置插件的合成目录根或独立模式的启动参数，默认调试 SDK 示例插件
 */
export async function startWorkbench(t: TestContext, source: string | string[] = ["plugin", "dev", "examples/my-agent"]) {
	// 内置来源、VS Code 附加目录和外部插件清单均与本机配置隔离
	const root = typeof source === "string" ? source : undefined;
	const env = root ? {
		...process.env, AGENT_INSIGHTS_HOME: join(root, "insights"), VSCODE_USER_HOME: join(root, "Code", "User"),
		CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
		COPILOT_HOME: join(root, "copilot"), UED_HOME: join(root, "ued")
	} : process.env;
	return startCliServer(t, Array.isArray(source) ? source : [], root, env);
}
