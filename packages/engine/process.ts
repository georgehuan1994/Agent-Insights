import childProcess from "node:child_process";
import type { IEntryPoint, IPlugin, ISessionDescriptor, ITraceBatch } from "@agent-insights/sdk";
import type { TStamps } from "./resources.js";

/** 一份显式启用的插件配置 */
export interface IInstallation {
	/** 已编译模块的绝对路径 */
	module: string;

	/** 读取数据的根目录 */
	root: string;

	/** 同一插件独立发现的其他数据根，如 VS Code 的 `Code/User` 目录 */
	additionalRoots?: string[];

	/** 注册时固定的插件标识 */
	id?: string;
}

/** 通过 IPC 传输的声明，排除可执行代码 */
export interface IManifest extends Omit<IPlugin, "source" | "analyze"> {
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
		const worker = childProcess.fork(entry, [], {
			serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: ["--max-old-space-size=1024", "--disable-warning=ExperimentalWarning"],
		});
		const timeout = setTimeout(() => finish({ error: "插件执行超时" }), 120_000);
		const abort = () => finish({ error: "已取消" });
		signal?.addEventListener("abort", abort, { once: true });
		let done = false;

		/**
		 * 只接受首个结果，结束插件可能遗留的定时器
		 * @param result 插件响应或退出原因
		 */
		function finish(result: IResult) {
			if (done) return;
			done = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", abort);
			worker.kill();
			if (result.report) resolve(result.report);
			else reject(new Error(result.error ?? "插件未返回结果"));
		}
		worker.once("message", finish);
		worker.once("error", () => finish({ error: "插件进程启动失败" }));

		// exit 可能先于已发送的 IPC 消息到达，等 close 确认通道关闭后再判定插件没有返回结果
		worker.once("close", () => finish({ error: "插件进程异常退出" }));
		worker.send(job, err => { if (err) finish({ error: "任务发送失败" }); });
	});
}
