import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { ContractError, type IEntryPoint, type IPlugin, type IPluginV2, type ISessionDescriptor, type ITraceBatch } from "@agent-insights/sdk";
import type { TStamps } from "./resources.js";

/** 一份显式启用的插件配置 */
export interface IInstallation {
	/** 已编译模块的绝对路径 */
	module: string;

	/** 读取数据的根目录 */
	root: string;

	/** 同一插件独立发现的其他数据根，如 VS Code 的 `Code/User` 目录 */
	additionalRoots?: string[];

	/** 用户逐项授权的附加根，键为声明中的逻辑名称 */
	roots?: Record<string, string>;

	/** 安装清单声明的协议，未安装的内置或测试模块可直接核验运行时声明 */
	apiVersion?: 1 | 2;

	/** 已核验发行包的版本，API 2 不允许包版本与运行声明分离 */
	packageVersion?: string;

	/** 注册时固定的插件标识 */
	id?: string;
}

/** 通过 IPC 传输的声明，排除可执行代码 */
export interface IManifest extends Omit<IPlugin, "source" | "analyze" | "apiVersion"> {
	/** 当前进程实际加载的插件协议 */
	apiVersion: 1 | 2;

	/** 仅含数据的 API 2 开发者清单，完整保留字段、根与消息声明 */
	declaration?: Omit<IPluginV2, "source" | "analyze">;

	/** 是否在本来源快照完成后运行附带的分析器 */
	analyzeOwn?: boolean;

	/** 是否提供独立的分析能力 */
	analyzer: boolean;
}

/** 单次进程执行参数 */
export interface IJob extends IInstallation {
	/** 需要还原的入口，省略时执行目录发现或独立分析 */
	entry?: IEntryPoint;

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
	/** 独立分析器生成的附加数据 */
	analysis?: Pick<ITraceBatch, "diagnostics" | "measurements">;

	/** 已校验的插件声明 */
	meta: IManifest;

	/** 私有目录 */
	sessions: ISessionDescriptor[];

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
	/** 供本地开发命令诊断的错误 */
	error?: string;

	/** 契约校验的稳定错误码 */
	code?: string;

	/** 经宿主遮盖的错误参数 */
	args?: Record<string, string | number>;

	/** 成功执行的摘要 */
	report?: IReport;
}

/**
 * 为单次插件调用创建独立进程，在取消、超时或进程崩溃时只结束对应请求
 * @param job 目录发现、快照构建、内容核对或独立分析任务
 * @param signal 启动方的取消信号
 * @param entry 构建脚本指定的已编译 Worker，随包运行时使用相邻入口
 */
export function run(job: IJob, signal?: AbortSignal, entry = new URL("./worker.mjs", import.meta.url)): Promise<IReport> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		// 子进程只持有候选路径，最终文件名由仍持有本次请求的父进程发布
		const pending = job.file && job.file + "." + randomUUID() + ".pending";
		const worker = childProcess.fork(entry, [], {
			serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: ["--max-old-space-size=1024", "--disable-warning=ExperimentalWarning"],
		});
		const timeout = setTimeout(() => finish({ error: "插件执行超时" }), 120_000);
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
				if (cancelled) throw new Error("已取消");
				if (result.code) throw new ContractError(result.code, result.args);
				if (!result.report) throw new Error(result.error ?? "插件未返回结果");
				if (pending && job.file && result.report.version) {
					try {
						renameSync(pending, job.file);
					} catch {
						throw new ContractError("snapshot.publish");
					}
				}
				resolve(result.report);
			} catch (error) {
				reject(error);
			}
		}
		worker.once("message", finish);
		worker.once("error", () => finish({ error: "插件进程启动失败" }));

		// exit 可能先于已发送的 IPC 消息到达，等 close 确认通道关闭后再判定插件没有返回结果
		worker.once("close", () => {
			finish({ error: "插件进程异常退出" });

			// 等待子进程释放句柄再清理被强制终止的 SQLite 候选
			if (pending) {
				try {
					rmSync(pending, { force: true });
				} catch {
					// 已结束的子任务不能令宿主退出，工作区关闭时还会清理整个临时目录
				}
			}
		});
		try {
			worker.send({ ...job, file: pending }, err => { if (err) finish({ error: "任务发送失败" }); });
		} catch {
			finish({ error: "任务发送失败" });
		}
	});
}
