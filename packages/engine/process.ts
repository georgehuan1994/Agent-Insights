import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IBuildMetrics, IBuildStatus, TBuildStage } from "./protocol.js";
import { ContractError, type IDecodedEntryPoint, type IDecodedContributions, type IPlugin, type IDecodedSessionDescriptor, type IDecodedTraceBatch } from "@agent-insights/sdk";
import type { TStamps } from "./resources.js";

/** 一份显式启用的插件配置 */
export interface IInstallation {
	/** 已编译模块的绝对路径 */
	module: string;

	/** 读取数据的根目录 */
	root: string;

	/** 用户逐项授权的附加根，键为声明中的逻辑名称 */
	roots?: Record<string, string>;

	/** 主目录缺失时可作为独立来源打开的已授权命名根 */
	fallbackRoot?: string;

	/** 安装清单声明的协议，未安装的内置或测试模块可直接核验运行时声明 */
	apiVersion?: number;

	/** 已核验发行包的版本，不允许包版本与运行声明分离 */
	packageVersion?: string;

	/** 注册时固定的插件标识 */
	id?: string;
}

/** 通过 IPC 传输的声明，排除可执行代码 */
export interface IManifest extends Pick<IPlugin, "id" | "name" | "version" | "apiVersion" | "diagnostic" | "provides" | "consumes"> {
	/** 附有目录消息的工作台展示声明 */
	contributes?: IDecodedContributions;

	/** 仅含数据的插件清单，完整保留字段、根与消息声明 */
	declaration: Omit<IPlugin, "source" | "analyze">;

	/** 是否在本来源快照完成后运行附带的分析器 */
	analyzeOwn?: boolean;

	/** 是否提供独立的分析能力 */
	analyzer: boolean;
}

/** 单次进程执行参数 */
export interface IJob extends IInstallation {
	/** 由父进程签发的私有暂存路径，插件配置不能指定 */
	spool?: string;

	/** 需要还原的入口，省略时执行目录发现或独立分析 */
	entry?: IDecodedEntryPoint;

	/** 索引发布路径，检查入口内容时省略以跳过分析和发布 */
	file?: string;

	/** 独立分析器只读的已发布快照 */
	input?: string;

	/** 本次读写的不可变快照标识，分析器按此版本读取 */
	snapshotId?: string;

	/** 是否只加载声明 */
	metadataOnly?: boolean;
}

/** 子进程返回的受限摘要 */
export interface IReport {
	/** 是否存在参与主对话的发言，仅打开来源时填充 */
	hasMessages?: boolean;

	/** 单次执行的阶段用时和峰值 */
	metrics?: IBuildMetrics;

	/** 独立分析器生成的附加数据 */
	analysis?: Pick<IDecodedTraceBatch, "diagnostics" | "measurements">;

	/** 已校验的插件声明 */
	meta: IManifest;

	/** 私有目录 */
	sessions: IDecodedSessionDescriptor[];

	/** 是否缺少数据根目录 */
	missing: boolean;

	/** 未绑定或不可用的可选根别名，不携带主机路径 */
	unavailable?: string[];

	/** 资源版本集合 */
	stamps: TStamps;

	/** 已发布的对象数量 */
	count: number;

	/** 身份序列校验值 */
	digest?: string;

	/** 入口还原结果的内容摘要，排除分析器的附加读数和诊断 */
	version?: string;
}

/** 子进程通信结果 */
export interface IResult {
	/** 非终态的阶段通知 */
	progress?: IBuildStatus;

	/** 终态错误所属阶段 */
	stage?: TBuildStage;

	/** 供本地开发命令诊断的错误 */
	error?: string;

	/** 契约校验的稳定错误码 */
	code?: string;

	/** 经宿主遮盖的错误参数 */
	args?: Record<string, string | number>;

	/** 成功执行的摘要 */
	report?: IReport;
}

/** 任务发起方可收紧默认预算，不能通过插件元数据放宽 */
export interface IRunOptions {
	/** 老生代上限，单位 MiB，最高 1024 */
	heapMiB?: number;

	/** 执行期限，单位毫秒，最长 120000 */
	timeoutMs?: number;

	/** 仅转发当前任务的阶段及安全的计量数据 */
	progress?: (status: IBuildStatus) => void;
}

/** 任务的稳定错误边界，标准错误流中的路径和异常正文不进入界面 */
export class BuildError extends ContractError {
	/** 故障所处阶段及重试提示 */
	readonly status: IBuildStatus;

	/**
	 * 组合错误代码、定位阶段与允许公开的安全参数
	 * @param stage 最后收到的阶段
	 * @param code 稳定错误码
	 * @param args 已校验的契约参数或资源限额
	 * @param message 本机 CLI 使用的固定提示
	 */
	constructor(stage: TBuildStage, code: string, args: Record<string, string | number> = {}, message?: string) {
		super(code, args);
		if (message) this.message = message;
		this.status = { stage, code, args, retryable: /^(resource\.|worker\.|source\.changed|snapshot\.publish)/.test(code) };
	}
}

/**
 * 为单次插件调用创建独立进程，在取消、超时或进程崩溃时只结束对应请求
 * @param job 目录发现、快照构建、内容核对或独立分析任务
 * @param signal 启动方的取消信号
 * @param entry 构建脚本指定的已编译 Worker，随包运行时使用相邻入口
 * @param options 更严格的资源限制和阶段回调
 */
export function run(job: IJob, signal?: AbortSignal, entry = new URL("./worker.mjs", import.meta.url), options: IRunOptions = {}): Promise<IReport> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		// 子进程只持有候选路径，最终文件名由仍持有本次请求的父进程发布
		const pending = job.file && job.file + "." + randomUUID() + ".pending";
		const spool = (pending ?? join(tmpdir(), "agent-insights-" + randomUUID())) + ".stage";
		const heap = Math.min(1024, Math.max(16, Math.trunc(options.heapMiB || 1024)));
		const deadline = Math.min(120_000, Math.max(1, Math.trunc(options.timeoutMs || 120_000)));
		let stage: TBuildStage = "load";
		const worker = childProcess.fork(entry, [], {
			serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"],
			execArgv: ["--max-old-space-size=" + heap, "--disable-warning=ExperimentalWarning"],
		});
		// 只保留跨块匹配所需的短尾巴，退出码或信号本身不足以证明内存耗尽
		let oom = false, tail = "";
		worker.stderr?.on("data", (chunk: Buffer) => {
			const line = tail + chunk.toString("utf8");
			if (/FATAL ERROR:[^\r\n]*heap out of memory/i.test(line)) oom = true;
			tail = line.slice(-192);
		});
		const timeout = setTimeout(() => finish({ code: "resource.timeout", args: { timeoutMs: deadline }, error: "插件执行超时" }), deadline);
		let done = false;
		let cancelled = false;
		let grace: NodeJS.Timeout | undefined;

		// 有正常 IPC 时给生成器释放读事务的机会，忽略插件在取消之后返回的成功结果
		const abort = () => {
			if (done || cancelled) return;
			cancelled = true;
			if (!worker.connected) return finish({});
			grace = setTimeout(() => finish({}), 500);
			worker.send({ cancel: true }, error => { if (error) finish({}); });
		};
		signal?.addEventListener("abort", abort, { once: true });

		/**
		 * 只接受首个结果，结束插件可能遗留的定时器
		 * @param result 插件响应或退出原因
		 */
		function finish(result: IResult) {
			if (done) return;
			done = true;
			clearTimeout(timeout);
			clearTimeout(grace);
			signal?.removeEventListener("abort", abort);
			worker.kill();
			try {
				if (cancelled) throw new BuildError(stage, "worker.cancelled", {}, "已取消");
				if (result.code) throw new BuildError(result.stage ?? stage, result.code, result.args, result.error);
				if (!result.report) throw new BuildError(stage, "worker.unknown", {}, result.error ?? "插件未返回结果");
				if (pending && job.file && result.report.version) {
					try {
						renameSync(pending, job.file);
					} catch {
						throw new BuildError("publish", "snapshot.publish");
					}
				}
				resolve(result.report);
			} catch (error) {
				reject(error);
			}
		}
		worker.on("message", (result: IResult) => {
			if (done) return;
			if (!result.progress) return finish(result);
			if (cancelled) return;
			stage = result.progress.stage;
			options.progress?.(result.progress);
		});
		worker.once("error", () => finish({ error: "插件进程启动失败" }));

		// exit 可能先于已发送的 IPC 消息到达，等 close 确认通道关闭后再判定插件没有返回结果
		worker.once("close", () => {
			finish(oom ? { code: "resource.memory", args: { heapMiB: heap } } : { code: "worker.unknown", error: "插件进程异常退出" });

			// 等待子进程释放句柄再清理被强制终止的 SQLite 候选
			for (const file of pending ? [pending, pending + "-journal", pending + "-wal", pending + "-shm", spool] : [spool]) {
				try {
					rmSync(file, { force: true });
				} catch {
					// 已结束的子任务不能令宿主退出，工作区关闭时还会清理整个临时目录
				}
			}
		});
		try {
			worker.send({ ...job, file: pending, spool }, err => { if (err) finish({ error: "任务发送失败" }); });
		} catch {
			finish({ error: "任务发送失败" });
		}
	});
}
