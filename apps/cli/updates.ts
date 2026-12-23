import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gt } from "semver";
import { tr } from "../../packages/i18n/index.js";
import { alive, appVersion, atomicWrite, claim, resolveRelease, stableVersion, stageRelease } from "./releases.js";

/** 网页和命令行共用的最近一次版本切换记录 */
interface IUpdateJob {
	/** 升级或回滚任务编号，跨进程重启保持不变 */
	id: string;

	/** 目标版本，尚未解析最新版本时为 latest */
	version: string;

	/** 当前阶段，ready 表示等待下一次启动 */
	phase: "preparing" | "ready" | "restarting" | "applied" | "failed" | "rolled-back";

	/** 失败或恢复到上一版的原因 */
	error?: string;
}

/** 用户目录中已提交的应用版本与候选记录 */
export interface IUpdateState {
	/** 最近一次已确认能正常启动的版本 */
	active: string;

	/** 可供手动回滚的版本 */
	previous?: string;

	/** 已完成安装但尚未启动的目标版本 */
	pending?: string;

	/** 最近一次检查到的较新稳定版 */
	available?: string;

	/** 最近一次启动失败或被用户撤回的版本，防止反复自动切换 */
	failed?: string;

	/** 最近一次检查的 Unix 时间戳，单位毫秒 */
	checkedAt?: number;

	/** 检查、准备或启动失败时的提示 */
	error?: string;

	/** 最近一次应用变更，检查更新不会替换它 */
	job?: IUpdateJob;
}

/** 当前命令或管理页面可观察到的应用版本 */
export interface IApplicationStatus extends IUpdateState {
	/** 启动器本身的 npm 版本 */
	launcher: string;

	/** 正在运行的服务版本，无服务时为当前 CLI 版本 */
	current: string;

	/** 是否有可以接收重启通知的运行中启动器 */
	managed: boolean;
}

/** 当前配置目录下唯一受管的工作台实例 */
export interface IRunningApp {
	/** 启动器的进程编号 */
	pid: number;

	/** 本次启动的实例标识，避免旧版请求重启新的进程 */
	id: string;

	/** 启动器版本 */
	launcher: string;

	/** 已就绪的工作台版本 */
	current: string;
}

/**
 * 获取已就绪的服务实例，忽略未正常退出的旧进程记录
 * @param home 用户配置目录
 */
export function runningApp(home: string): IRunningApp | undefined {
	const path = join(home, "launcher.json");
	try {
		const record: IRunningApp = JSON.parse(readFileSync(path, "utf8"));
		if (alive(record.pid) && stableVersion(record.current) && typeof record.id === "string") return record;
	} catch {
		// 尚未启动服务或刚好完成退出时仍允许离线管理
	}
}

/**
 * 读取最后一次成功提交的版本，不从临时安装目录推断生效状态
 * @param home 用户配置目录
 */
export function updateState(home: string): IUpdateState {
	const path = join(home, "updates.json");
	if (!existsSync(path)) return { active: runningApp(home)?.current ?? appVersion };
	const state: IUpdateState = JSON.parse(readFileSync(path, "utf8"));
	if (!stableVersion(state?.active) || [state.previous, state.pending, state.available].some(v => v !== undefined && !stableVersion(v))
		|| state.pending && (state.job?.version !== state.pending || !["ready", "restarting"].includes(state.job.phase))) {
		throw new Error(tr("cli.update.damaged", "应用版本记录损坏，请检查 updates.json", "Invalid version state. Check updates.json"));
	}
	return state;
}

/**
 * 提交同一事务内的版本与任务结果，调用方持有升级锁
 * @param home 用户配置目录
 * @param state 已更新的版本选择
 */
export function saveUpdate(home: string, state: IUpdateState) {
	atomicWrite(join(home, "updates.json"), JSON.stringify(state));
}

/**
 * 返回已安装、待生效和实际运行的版本，不触发联网检查
 * @param home 用户配置目录
 */
export function applicationStatus(home: string): IApplicationStatus {
	const running = runningApp(home);
	return {
		...updateState(home), current: running?.current ?? appVersion, managed: !!running,
		launcher: running?.launcher ?? process.env.AGENT_INSIGHTS_LAUNCHER_VERSION ?? appVersion,
	};
}

/** 提示另一个更新正在占用同一配置目录 */
export function updateBusy() {
	return new Error(tr("cli.update.busy", "另一项应用更新正在进行，请稍后重试", "Another application update is in progress. Retry shortly"));
}

/**
 * 检查官方稳定版，网络异常时保留上一次可用版本
 * @param home 用户配置目录
 */
export async function checkApplication(home: string): Promise<IApplicationStatus> {
	const release = claim(home, "update");
	if (!release) throw updateBusy();
	try {
		const state = updateState(home);
		state.checkedAt = Date.now();
		try {
			const { version } = await resolveRelease();
			state.available = gt(version, state.active) ? version : undefined;
			state.error = state.job?.error;
		} catch {
			state.error = tr("cli.update.checkFailed", "无法检查应用更新，请核对网络和发布状态", "Cannot check for updates. Check connectivity and release availability");
			saveUpdate(home, state);
			throw new Error(state.error);
		}
		saveUpdate(home, state);
		return applicationStatus(home);
	} finally {
		release();
	}
}

/**
 * 同一版本的并发请求等待已有任务，冲突或超时交由调用方决定何时重试
 * @param home 用户配置目录
 * @param version 用户要求的确切版本，未指定时复用最新版本请求
 */
async function waitForPreparation(home: string, version?: string) {
	const deadline = Date.now() + 200_000;
	while (Date.now() < deadline) {
		await delay(150);
		const state = applicationStatus(home);
		if (state.job && version && state.job.version !== version) throw updateBusy();
		if (state.job?.phase === "ready" || state.job?.phase === "applied" || state.job?.phase === "restarting") return state;
		if (state.job?.phase !== "preparing" || !existsSync(join(home, "update.lock"))) break;
	}
	throw updateBusy();
}

/**
 * 安装兼容的候选版本，运行中的服务继续读取原有文件
 * @param home 用户配置目录
 * @param version 目标稳定版本，省略时采用最新版本
 */
export async function prepareApplication(home: string, version?: string): Promise<IApplicationStatus> {
	if (version !== undefined && !stableVersion(version)) throw new Error(tr("cli.update.version", "请指定稳定版号，如 1.2.3", "Specify a stable version such as 1.2.3"));
	const release = claim(home, "update");
	if (!release) return waitForPreparation(home, version);
	try {
		const state = updateState(home);
		if (state.pending) {
			if (!version || version === state.pending) return applicationStatus(home);
			throw updateBusy();
		}
		if (version === state.active) return applicationStatus(home);

		// 先记录意图，断电后不会把只写入一部分的文件当成已生效版本
		const job: IUpdateJob = { id: randomUUID(), version: version ?? "latest", phase: "preparing" };
		state.job = job;
		state.error = undefined;
		saveUpdate(home, state);
		try {
			const pkg = await resolveRelease(version);
			job.version = pkg.version;
			if (gt(pkg.version, state.active)) {
				await stageRelease(home, pkg, state.active);
				state.pending = pkg.version;
				job.phase = "ready";
			} else {
				if (version && pkg.version !== state.active) {
					throw new Error(tr("cli.update.older", "如需恢复旧版，请使用回滚", "Use rollback to restore an earlier version"));
				}
				state.available = undefined;
				job.phase = "applied";
			}
		} catch (error) {
			job.phase = "failed";
			state.error = job.error = error instanceof Error && !("code" in error) && !(error instanceof TypeError) ? error.message :
				tr("cli.update.stageFailed", "应用更新失败，请检查发行包、磁盘和网络", "Update failed. Check the release, disk space and network");
			saveUpdate(home, state);
			throw new Error(state.error);
		}
		saveUpdate(home, state);
		return applicationStatus(home);
	} finally {
		release();
	}
}

/**
 * 取消待生效版本，或安排下次启动时恢复上一可用版本
 * @param home 用户配置目录
 */
export async function rollbackApplication(home: string): Promise<IApplicationStatus> {
	const release = claim(home, "update");
	if (!release) throw updateBusy();
	try {
		const state = updateState(home);
		if (state.job?.phase === "restarting") throw updateBusy();
		if (!state.previous && !state.pending) throw new Error(tr("cli.update.noPrevious", "没有可回滚的版本", "No previous version available"));
		if (state.pending) {
			state.failed = state.pending;
			state.pending = undefined;
			state.job = { id: randomUUID(), version: state.active, phase: "rolled-back" };
		} else {
			state.pending = state.previous!;
			state.job = { id: randomUUID(), version: state.pending, phase: "ready" };
		}
		state.error = undefined;
		saveUpdate(home, state);
		return applicationStatus(home);
	} finally {
		release();
	}
}

/**
 * 向当前配置目录的启动器提交重启请求，未运行服务时留待下次启动
 * @param home 用户配置目录
 */
export async function restartApplication(home: string): Promise<IApplicationStatus> {
	const state = applicationStatus(home);
	const running = runningApp(home);
	if (running && state.pending && state.job?.phase === "ready") {
		atomicWrite(join(home, "restart.json"), JSON.stringify({ instance: running.id, job: state.job.id, notBefore: Date.now() + 250 }));
	}
	return state;
}

/**
 * 在服务监听成功且配置已加载后向启动器报告实际端口和应用版本
 * @param port 工作台实际监听的端口，包括系统动态分配的结果
 */
export function applicationReady(port: number) {
	if (process.env.AGENT_INSIGHTS_MANAGED === "1" && process.connected) {
		process.send?.({ type: "ainsights.ready", version: appVersion, port });
	}
}

/**
 * 接收启动器的跨平台退出通知，普通命令不安装常驻监听器
 * @param shutdown 工作台停止监听并关闭工作区的操作
 */
export function onApplicationRestart(shutdown: () => void) {
	if (process.env.AGENT_INSIGHTS_MANAGED === "1" && process.send) {
		process.on("message", message => { if (message === "ainsights.stop") shutdown(); });
	}
}

/**
 * 以当前终端语言展示应用状态，明确区分 npm 启动器和实际运行版本
 * @param state 当前应用状态
 */
function report(state: IApplicationStatus) {
	console.log(tr("cli.update.versionLine", "应用 {current}，启动器 {launcher}", "Application {current}, launcher {launcher}", {
		current: state.current, launcher: state.launcher
	}));
	if (state.pending) console.log(tr("cli.update.staged", "下次启动生效 {version}", "Ready for the next start {version}", { version: state.pending }));
	else if (state.available) console.log(tr("cli.update.available", "可用更新 {version}", "Available update {version}", { version: state.available }));
	else if (state.checkedAt && !state.error) console.log(tr("cli.update.latest", "当前已是最新版本", "Up to date"));
	if (state.previous) console.log(tr("cli.update.previous", "上一版本 {version}", "Previous version {version}", { version: state.previous }));
	if (state.error) console.error(state.error);
}

/**
 * 处理更新与版本子命令，显式安装或回滚时通知同一用户的工作台重启
 * @param home 用户配置目录
 * @param args 已去除公共语言选项的 CLI 参数，如 `["update", "install", "1.2.3"]`
 * @returns 是否已处理当前命令
 */
export async function applicationCommand(home: string, args: string[]): Promise<boolean> {
	if (!["update", "--version", "-v"].includes(args[0] ?? "")) return false;
	const [, action = "check", target, ...extra] = args.filter(v => v !== "--json");
	let state: IApplicationStatus;
	if (args[0] !== "update" || action === "status") state = applicationStatus(home);
	else if (action === "check" && !target) state = await checkApplication(home);
	else if (action === "restart" && !target) state = await restartApplication(home);
	else if (action === "install" && !extra.length || action === "rollback" && !target) {
		if (action === "install") await prepareApplication(home, target);
		else await rollbackApplication(home);
		state = await restartApplication(home);
	} else throw new Error("ainsights update check|status|install [version]|restart|rollback [--json]");
	if (args.includes("--json")) console.log(JSON.stringify(state));
	else report(state);
	return true;
}
