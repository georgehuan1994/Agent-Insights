import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gt } from "semver";
import { activeLanguages, settings } from "./settings.js";
import { setLanguagePacks, setLocale, tr } from "../../packages/i18n/index.js";
import { appVersion, atomicWrite, claim, versionRoot } from "./releases.js";
import { saveUpdate, updateState, type IRunningApp, type IUpdateState } from "./updates.js";

const home = resolve(process.env.AGENT_INSIGHTS_HOME || join(homedir(), ".agent-insights"));
const bundled = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const args = process.argv.slice(2);
const configFiles = ["settings.json", "plugins.json", "languages.json"];
const backup = join(home, "update-recovery.json");
const runtime = join(home, "launcher.json");
const restart = join(home, "restart.json");

/** 服务成功监听后由应用进程发出的通知 */
interface IReady {
	/** 区分其他 IPC 消息的固定名称 */
	type: "ainsights.ready";

	/** 运行代码声明的实际版本 */
	version: string;

	/** 实际占用的端口，动态分配后也必须复用 */
	port: number;
}

/**
 * 解析应用入口，随包运行模式不会覆盖用户目录的版本选择
 * @param version 已通过校验的发行版本
 */
function executable(version: string) {
	// npm 可能在工作台运行期间替换启动器，回滚优先使用版本目录中的副本
	const managed = join(versionRoot(home, version), "dist", "cli.mjs");
	return version === appVersion && !existsSync(managed) ? bundled : managed;
}

/**
 * 对候选版可能迁移的配置留存恢复点，记录尚未创建的文件
 * @param id 需要恢复时必须匹配的任务编号
 */
function saveConfig(id: string) {
	const files = configFiles.map(name => {
		const path = join(home, name);
		return existsSync(path) ? readFileSync(path, "utf8") : null;
	});
	atomicWrite(backup, JSON.stringify({ id, files }));
}

/**
 * 在停掉工作台之前确认恢复点可写，磁盘不足时继续运行旧版
 * @param state 已准备完毕的候选记录
 */
function begin(state: IUpdateState) {
	saveConfig(state.job!.id);
	state.job!.phase = "restarting";
	saveUpdate(home, state);
}

/**
 * 候选版未完成就绪握手时恢复原配置，禁止下次启动反复尝试故障版本
 * @param state 切换前最后一次提交的版本记录
 */
function restore(state: IUpdateState) {
	const job = state.job!;
	const saved = JSON.parse(readFileSync(backup, "utf8"));
	if (saved.id !== job.id || !Array.isArray(saved.files) || saved.files.length !== configFiles.length ||
		saved.files.some((item: unknown) => item !== null && typeof item !== "string")) {
		throw new Error(tr("cli.update.invalidBackup", "恢复点无效，请检查 update-recovery.json", "Invalid recovery point. Check update-recovery.json"));
	}
	for (const [index, name] of configFiles.entries()) {
		const path = join(home, name);
		if (saved.files[index] === null) rmSync(path, { force: true });
		else atomicWrite(path, saved.files[index]);
	}
	state.failed = state.pending;
	state.pending = undefined;
	job.phase = "rolled-back";
	job.error = state.error = tr("cli.update.restored", "版本 {version} 启动失败，正在恢复 {active}", "Version {version} failed to start. Restoring {active}", {
		version: job.version, active: state.active
	});
	saveUpdate(home, state);
	rmSync(backup, { force: true });
	console.error(state.error);
}

/**
 * 只有端口、版本与当前候选匹配时才提交生效版本
 * @param state 含待切换目标和原生效版本的记录
 */
function commit(state: IUpdateState) {
	const active = state.pending!;
	saveUpdate(home, {
		...state, active, previous: state.active, pending: undefined, error: undefined,
		job: { ...state.job!, phase: "applied" },
		available: state.available && gt(state.available, active) ? state.available : undefined,

		// 主动回滚后不允许下一次自动检查把用户切回刚撤销的版本
		failed: gt(state.active, active) ? state.active : undefined
	});
	try {
		rmSync(backup, { force: true });
	} catch {
		// 新版已提交，遗留的旧恢复点可在下次切换前覆盖
	}
}

/**
 * 等待服务实际监听，提前退出、端口不符、超时均不视为成功
 * @param child 正在启动的应用进程
 * @param version 预期版本
 * @param port 重启前使用的实际端口
 */
function waitReady(child: ChildProcess, version: string, port?: number): Promise<number | undefined> {
	// 演练源可单独缩短超时，正式启动留足磁盘扫描与系统调度时间
	const timeout = process.env.AGENT_INSIGHTS_RELEASES && Number(process.env.AGENT_INSIGHTS_READY_TIMEOUT_MS) || 30_000;
	return new Promise(resolveReady => {
		const timer = setTimeout(() => finish(), timeout);

		/**
		 * 结束本次就绪等待，释放未触发的事件监听
		 * @param actual 已验证的实际端口，未就绪时省略
		 */
		function finish(actual?: number) {
			clearTimeout(timer);
			child.off("message", receive);
			child.off("exit", failed);
			child.off("error", failed);
			resolveReady(actual);
		}

		/** 子进程未完成握手即退出 */
		function failed() {
			finish();
		}

		/**
		 * 核对启动通知，不能把其他 IPC 消息当作切换成功
		 * @param msg 子进程发来的通知
		 */
		function receive(msg: IReady) {
			if (msg?.type !== "ainsights.ready") return;
			finish(msg.version === version && Number.isInteger(msg.port) && msg.port > 0 && msg.port < 65536 &&
				(!port || port === msg.port) ? msg.port : undefined);
		}
		child.on("message", receive);
		child.once("exit", failed);
		child.once("error", failed);
	});
}

/**
 * 通过 IPC 请求工作台退出，进程失去响应才由启动器强制回收
 * @param child 当前应用进程
 */
function stop(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	if (child.connected) child.send("ainsights.stop", () => {});
	else child.kill();
	setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}, 5000).unref();
}

/**
 * 启动一个工作台并保持子进程的终端输出，返回退出状态和就绪端口
 * @param version 即将启动的应用版本
 * @param port 重启时保留的端口，首次监听时由应用解析命令行
 */
function start(version: string, port?: number) {
	const child = fork(executable(version), args, {
		execArgv: [], stdio: "inherit", windowsHide: true, env: {
			...process.env,
			AGENT_INSIGHTS_MANAGED: "1",
			AGENT_INSIGHTS_LAUNCHER_VERSION: appVersion,
			AGENT_INSIGHTS_RESTART: port ? "1" : undefined,
			AGENT_INSIGHTS_RESTART_PORT: port?.toString()
		}
	});
	const ready = waitReady(child, version, port);
	const exited = new Promise<number>(finish => {
		child.once("error", () => finish(1));
		child.once("exit", code => finish(code ?? 1));
	});
	return { child, ready, exited };
}

/**
 * 仅处理由当前实例和当前候选任务共同签发的切换请求
 * @param instance 已启动服务的唯一编号
 * @returns 切换完成后需要释放的锁，未请求切换时不占锁
 */
function requested(instance: string) {
	if (!existsSync(restart)) return false;
	const request = JSON.parse(readFileSync(restart, "utf8"));
	if (Date.now() < request.notBefore) return;
	const release = claim(home, "update");
	if (!release) return;
	let activated = false;
	try {
		rmSync(restart, { force: true });
		const state = updateState(home);
		if (request.instance !== instance || request.job !== state.job?.id || state.job?.phase !== "ready" || !state.pending) return;
		begin(state);
		activated = true;
		return release;
	} finally {
		if (!activated) release();
	}
}

/** 管理工作台生命周期，正常退出不会被误认为升级重启 */
async function supervise() {
	const unlock = claim(home, "launcher");
	if (!unlock) throw new Error(tr("cli.update.running", "此配置目录已有工作台正在运行", "A workbench is already running for this configuration directory"));
	let child: ChildProcess | undefined;
	let port: number | undefined;
	let quitting = false;
	let handoff: (() => void) | undefined;

	/** 将终端中断和父进程断开转发给当前工作台 */
	function shutdown() {
		quitting = true;
		if (child) stop(child);
	}
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	if (process.send) process.once("disconnect", shutdown);
	try {
		rmSync(runtime, { force: true });
		while (!quitting) {
			const release = handoff ?? claim(home, "update");
			let service;
			const id = randomUUID();
			try {
				const state = updateState(home);

				// 先恢复上次未提交的切换，再决定是否启动新的候选版本
				if (release && !handoff && state.job?.phase === "restarting") restore(state);
				if (release && state.job?.phase === "preparing") {
					state.job.phase = "failed";
					state.job.error = state.error = tr("cli.update.interrupted", "上次准备更新时中断，请重新检查", "The last update was interrupted. Check again");
					saveUpdate(home, state);
				}
				if (!existsSync(executable(state.active))) {
					state.active = appVersion;
					if (release) saveUpdate(home, state);
				}
				if (release && !handoff && state.pending) begin(state);
				handoff = undefined;

				// 另一终端尚在准备版本时，本次启动只能选择最近的已提交版本
				const trying = !!release && !!state.pending;
				const version = trying ? state.pending! : state.active;
				service = start(version, port);
				child = service.child;
				const bound = await service.ready;
				if (!bound) {
					stop(child);
					const code = await service.exited;
					if (!trying) return quitting ? 0 : code || 1;
					restore(state);
					continue;
				}
				port = bound;
				if (trying) commit(state);
				const info: IRunningApp = { id, pid: process.pid, launcher: appVersion, current: version };
				atomicWrite(runtime, JSON.stringify(info));
			} finally {
				release?.();
			}

			// 重启请求由网页和独立 CLI 共用，留出时间完成触发请求的 HTTP 响应
			const watcher = setInterval(() => {
				if (!child || quitting || handoff) return;
				try {
					const switching = requested(id);
					if (switching) {
						handoff = switching;
						stop(child);
					}
				} catch (error) {
					console.error(error instanceof Error ? error.message : error);
				}
			}, 350);
			const code = await service.exited;
			clearInterval(watcher);
			child = undefined;
			rmSync(runtime, { force: true });
			if (quitting || !handoff) return quitting ? 0 : code;
		}
		return 0;
	} finally {
		if (child) stop(child);
		handoff?.();
		rmSync(runtime, { force: true });
		unlock();
	}
}

/** 仅普通工作台和个人服务器参与版本切换，一次性命令不会消费待生效版本 */
async function launch() {
	const language = args.indexOf("--lang");
	const command = args[language === 0 ? 2 : 0];
	const temporary = args.includes("--bundled");
	const oneShot = temporary || args.some(v => ["--version", "-v", "--help", "-h", "--demo"].includes(v))
		|| ["plugin", "language", "settings", "update"].includes(command ?? "");

	// 正常启动与 CLI 共用已启用的纯文本资源，一次性命令由所选版本在子进程内处理
	if (!oneShot) {
		// 安装或回滚中断后，旧配置可能暂时不可读，不能阻止监督进程恢复备份
		let preferred = "auto";
		try {
			preferred = settings(home).locale;
			setLanguagePacks(activeLanguages(home));
		} catch {
			setLanguagePacks([]);
		}
		const environment = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
		setLocale((language >= 0 && args[language + 1]) || (preferred === "auto" ? environment : preferred));
		return supervise();
	}

	const version = temporary ? appVersion : updateState(home).active;
	const path = temporary ? bundled : executable(version);
	return new Promise<number>((finish, reject) => {
		const child = fork(existsSync(path) ? path : bundled, args.filter(v => v !== "--bundled"), {
			execArgv: [], stdio: "inherit", windowsHide: true, env: { ...process.env, AGENT_INSIGHTS_LAUNCHER_VERSION: appVersion }
		});

		/** 演示和插件开发也可能长期运行，父进程退出时同步关停 */
		const disconnect = () => { if (child.connected) child.disconnect(); };
		process.once("SIGTERM", disconnect);
		process.once("SIGINT", disconnect);
		if (process.send) process.once("disconnect", disconnect);
		child.once("error", reject);
		child.once("exit", code => finish(code ?? 1));
	});
}

launch().then(code => { process.exitCode = code; }).catch(error => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}).finally(() => {
	// 被其他 Node 进程托管时，即使监听失败也不应因 IPC 等待而挂住
	if (process.connected) process.disconnect?.();
});
