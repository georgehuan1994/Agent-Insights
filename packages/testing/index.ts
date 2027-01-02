import {
	ContractError, type IAnalysisBatch, type IEvidenceRef, type IPlugin, type IReadonlySnapshot,
	type ISessionDescriptor, type ITraceBatch, type IOperation, type IIdentityIssue, type IKeyReference,
} from "@agent-insights/sdk";
import { analyzeSnapshot, discoverSessions, ingest } from "../engine/ingest.js";
import { project } from "../engine/projection.js";

/** 控制来源测试的根授权、入口选择和取消条件 */
export interface IReadOptions {
	/** 附加的命名根，键为插件声明的别名，值为合成数据目录 */
	roots?: Record<string, string>;

	/** 限定入口所属会话，可用于区分不同会话中的同名入口 */
	sessionId?: string;

	/** 入口标识，省略时优先使用会话指定的默认入口 */
	entryId?: string;

	/** 同时约束会话发现与入口还原的取消信号 */
	signal?: AbortSignal;
}

/** 完成契约核验的目录及单入口暂存结果 */
export interface IReadResult {
	/** 发现的全部会话，包含没有可用入口的诊断项 */
	sessions: ISessionDescriptor[];

	/** 通过收尾校验的全部批次，未选择任何入口时缺省 */
	trace?: Required<ITraceBatch>;

	/** 使用宿主的归并与关联规则生成的操作，无可用入口时缺省 */
	operations?: IOperation[];

	/** 原生引用缺失、候选冲突等诊断，保留原始端点 ID */
	issues?: IIdentityIssue[];

	/** 仍需外部证据或存在歧义的原生引用 */
	unresolved?: IKeyReference[];

	/** 未获授权或不可用的可选根别名 */
	missing: string[];

	/** 入口还原期间发现的未完成末行 */
	partial: IEvidenceRef[];
}

/**
 * 使用与宿主相同的发现、读取和分批校验流程还原一个合成入口
 * @param plugin 待验证的可信来源插件
 * @param root 默认根的合成数据目录
 * @param options 额外授权、会话及入口选择和取消条件
 */
export async function readPlugin(plugin: IPlugin, root: string, options: IReadOptions = {}): Promise<IReadResult> {
	const { sessionId, entryId, roots, signal = new AbortController().signal } = options;
	const task = { root, roots, signal };
	const { sessions, missing } = await discoverSessions(plugin, task);

	// 同一入口名允许出现在多个会话，显式指定时不能依靠枚举顺序任意挑选
	const candidates = sessionId === undefined ? sessions : sessions.filter(session => session.id === sessionId);
	const first = candidates.find(session => session.entries.length);
	let entry = first?.entries.find(item => item.id === first.preferred) ?? first?.entries[0];
	if (entryId !== undefined) {
		const matches = candidates.flatMap(session => session.entries.filter(item => item.id === entryId));
		if (matches.length > 1) throw new ContractError("testing.ambiguousEntry");
		entry = matches[0];
	}
	if (!entry) {
		if (entryId !== undefined || sessionId !== undefined) throw new ContractError("testing.missingEntry");
		return { sessions, missing, partial: [] };
	}

	// 在测试中同样检查规范身份上的基数和环路，避免测试通过而发布快照失败
	const input = await ingest(plugin, entry, task);
	const { operations, graph } = project(input.trace);
	return { sessions, ...input, operations, issues: graph.diagnostics, unresolved: graph.unresolved };
}

/**
 * 在单独提供的只读合成快照上验证分析器的追加权限和跨批次引用
 * @param plugin 待验证的可信分析插件
 * @param view 支持分页读取的脱敏快照
 * @param signal 分析任务的取消信号
 */
export function readAnalysis(plugin: IPlugin, view: IReadonlySnapshot, signal = new AbortController().signal): Promise<Required<IAnalysisBatch>> {
	return analyzeSnapshot(plugin, view, signal);
}
