import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	ContractError, type IAnalysisBatch, type IEvidenceRef, type IDecoderContext, type ISourceDecoder, type IPlugin, type IReadonlySnapshot,
	type IDecodedSessionDescriptor, type ISessionDescriptor, type ITraceBatch, type IOperation, type IIdentityIssue, type IKeyReference,
} from "@agent-insights/sdk";
import { context as resources } from "../engine/resources.js";
import { emptyTrace, merge, validateDecodedSessions, validateTrace } from "../engine/contract.js";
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

/**
 * 为尚未迁移的协议测试补上旧版工具
 * @param root 测试根目录
 */
function context(root: string): IDecoderContext {
	let sequence = 0;
	return {
		...resources(root),
		session: { fromFile: file => ({
			id: file.key, title: file.name, updatedAt: file.mtime, entries: [{ id: file.key, resource: file.key }],
		}) },
		events: { message: m => ({ entities: [{
			type: "event", id: JSON.stringify([m.evidence.path, m.evidence.line, m.evidence.block, m.evidence.pointer]),
			sequence: sequence++, title: m.role, kind: "message." + m.role, start: m.time, text: m.text, evidence: [m.evidence],
		}] }) },
	};
}

/**
 * 隔离验证产品解码器的目录与原始记录，正式插件验收使用 readPlugin
 * @param plugin 正式语义映射前的产品解码器
 * @param root 合成测试材料的目录
 * @param entryId 指定入口键，省略时取第一个可用入口
 */
export async function readDecoder(plugin: ISourceDecoder, root: string, entryId?: string) {
	const sessions: IDecodedSessionDescriptor[] = [];
	const trace = emptyTrace();
	if (plugin.source) {
		for await (const s of plugin.source.discover(context(root))) sessions.push(s);
		validateDecodedSessions(sessions);
		const entry = sessions.flatMap(s => s.entries).find(e => !entryId || e.id === entryId);
		if (!entry && entryId) throw new Error("未找到入口");
		if (entry) for await (const batch of plugin.source.open(context(root), entry)) merge(trace, batch);
	}
	validateTrace(trace);
	return { sessions, trace };
}

/**
 * 用独立临时根重放一组内存中的合成文件，解析失败时也释放原始材料
 * @param plugin 待验证的产品解码器
 * @param files 以正斜线相对路径为键的 UTF-8 文本，如 `sessions/demo.jsonl`
 * @param entryId 合成材料中要打开的入口，省略时取首个可用入口
 */
export async function readDecoderFiles(plugin: ISourceDecoder, files: Readonly<Record<string, string>>, entryId?: string) {
	const root = mkdtempSync(join(tmpdir(), "ainsights-fixture-"));
	try {
		// 只接受根内的普通相对路径，禁止绝对路径、父目录、驱动器和同名文件覆盖
		for (const [key, text] of Object.entries(files)) {
			if (/[\\:\0]/.test(key) || key.split("/").some(part => !part || part === "." || part === "..")) {
				throw new Error("合成文件需要根内相对路径");
			}
			const file = join(root, key);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text, { flag: "wx" });
		}

		// 保持真实的目录发现和证据定位，禁止用预制 trace 绕开来源解析
		return await readDecoder(plugin, root, entryId);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

export { validateTrace, validateDecodedSessions, emptyTrace, merge, context };
