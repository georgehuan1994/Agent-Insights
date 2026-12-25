import {
	definePlugin, type IAction, type IEntity, type IEntityV2, type IEvidenceRef, type IEvidenceRefV2, type IFactBase,
	type IDiagnosticV2, type IKeyReference, type ILink, type IPluginContextV2, type IResourceTarget, type ITraceBatchV2, type TFact,
} from "@agent-insights/sdk";
import { count, hidden, string } from "./activity.js";
import { discover, open } from "./index.js";
import pluginPackage from "./package.json" with { type: "json" };

/**
 * 依据宿主本次授权和读取版本构造证据，保留原始行列和经插件裁剪的内容
 * @param ctx 当前入口读取服务
 * @param ref 解析器保留的物理位置
 */
function evidence(ctx: IPluginContextV2, ref: IEvidenceRef): IEvidenceRefV2 {
	const item = ctx.evidence(ref.path);
	if (ref.line !== undefined) item.line = ref.line;
	if (ref.offset !== undefined) item.offset = ref.offset;
	if (ref.block !== undefined) item.block = ref.block;
	if (ref.pointer !== undefined) item.pointer = ref.pointer;
	if (ref.projected !== undefined) item.projected = ref.projected;
	if (ref.masked !== undefined) item.masked = ref.masked;
	if (ref.raw !== undefined) item.raw = ref.raw;
	return item;
}

/**
 * 校验从 1 起的读取范围，分别用于请求上限与回执的实际行数
 * @param line 首行行号
 * @param size 行数，保留明确的零
 */
function range(line: unknown, size: unknown): Pick<IResourceTarget, "range"> {
	const firstLine = count(line);
	if (!firstLine) return {};
	const lineCount = count(size);
	return { range: lineCount === undefined ? { firstLine } : { firstLine, lineCount } };
}

/**
 * 仅使用工具声明的输入描述请求，不使用回填到旧版列表的输出、状态或时间
 * @param call 从 tool_use 解码的请求
 */
function action(call: IEntity): IAction {
	const raw = call.attributes?.input;
	const args = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	const result: IAction = { kind: "tool.call" };
	if (call.attributes?.sourceType !== "tool_use") result.nativeName = call.title;
	if (raw !== undefined) result.input = typeof raw === "string" ? raw : JSON.stringify(raw);
	if (typeof args.description === "string") result.purposes = [{ source: "agent", role: "description", text: args.description }];

	// 只有显式工具参数提供动作或目标，命令正文不证明其内部已发生文件访问
	if (call.title === "Bash") {
		result.kind = "command.run";
		if (typeof args.command === "string") result.command = { raw: args.command, shell: "bash" };
	} else if (call.title === "Read") {
		result.kind = "file.read";
		const path = string(args.file_path);
		if (path && path !== hidden) result.targets = [{ kind: "file", value: path, basis: "argument", ...range(args.offset, args.limit) }];
	} else if (call.title === "Agent" || call.title === "Task") result.kind = "agent.delegate";
	return result;
}

/**
 * 将工具自身的上报耗时绑定到回执，保留原始单位，交由引擎另算响应耗时
 * @param block 当前结果块的行级回执，多个结果共用一行时缺省
 */
function reported(block: unknown): Pick<IFactBase, "reported"> {
	if (!block || typeof block !== "object") return {};
	const fields = block as Record<string, unknown>;
	const reported: NonNullable<IFactBase["reported"]> = [];
	for (const name of ["durationMs", "totalDurationMs", "durationSeconds"]) {
		const value = fields[name];
		if (typeof value !== "number") continue;
		const seconds = name === "durationSeconds";
		const ms = seconds ? value * 1000 : value;
		reported.push({ source: "toolUseResult." + name, value, unit: seconds ? "s" : "ms", ...(Number.isFinite(ms) && { ms }) });
	}
	return reported.length ? { reported } : {};
}

/**
 * 只将经原始流和来源校验的请求与结果连接，拒绝不能生成访问影响
 * @param row 承载回执的实体
 * @param block 解码后的原始结果块
 * @param request 该块唯一匹配的请求
 * @param artifact 读取回执核实的资源
 * @param links 当前批次的已确认关系
 */
function response(row: IEntityV2, block: IEntity, request: IEntity | undefined, artifact: string | undefined, links: ILink[]) {
	const attrs = block.attributes!;
	const accepted = block.outcome === "pending";
	const receipt: TFact = {
		id: row.id + "/receipt", role: "receipt", evidence: [0], channel: "tool",
		stage: accepted ? "accepted" : "completed", finalForRequest: true,
		...(row.start !== undefined && { at: { clock: "unix", ms: row.start } }),
		...reported(attrs.receipt),
		result: {
			outcome: block.outcome === "pending" || !block.outcome ? "unknown" : block.outcome,
			...(typeof attrs.output === "string" && { output: attrs.output }),
			...(typeof attrs.exitCode === "number" && { exitCode: attrs.exitCode }),
			...(typeof attrs.denialKind === "string" && { reasonCode: attrs.denialKind }),
		},
	};
	row.facts = [receipt];
	row.label = { message: { key: "receipt" } };
	if (!request) return;
	const invocation = { type: "fact", id: request.id + "/invocation" } as const;
	links.push({ from: { type: "fact", id: receipt.id }, to: invocation, kind: "respondsTo", confidence: "confirmed",
		basis: "nativeReference", evidence: row.evidence });

	// 使用实际回执范围。工具成功但只有请求路径时，不能把这个路径提升为已观察访问
	if (artifact && attrs.readPath && block.outcome === "success") {
		const effect: TFact = {
			id: row.id + "/read", role: "effect", change: "read", evidence: [0], artifact,
			action: { kind: "file.read", targets: [{ kind: "file", basis: "observed", value: artifact, artifact,
				...range(attrs.readStartLine, attrs.readLineCount) }] },
		};
		row.facts.push(effect);
		links.push({ from: invocation, to: { type: "fact", id: effect.id }, kind: "produces",
			confidence: "confirmed", basis: "protocolBinding", evidence: row.evidence });
	}
}

/** M2 的独立来源入口，覆盖发言、委派、读取与命令回执，正式发行入口仍由 index.ts 提供 */
export default definePlugin({
	id: "claude", name: "Claude Code", apiVersion: 2, version: pluginPackage.version,
	provides: ["claude.session", "claude.tool"],
	messages: {
		receipt: { defaultMessage: "Tool response", args: {}, context: "A response delivered to the tool channel" },
		uncertain: { defaultMessage: "No unique matching request", args: {}, context: "A tool response with missing or disputed request evidence" },
	},
	source: {
		/**
		 * 与发行入口使用同一会话发现规则
		 * @param ctx 当前授权目录
		 */
		async *discover(ctx) {
			for await (const session of discover(ctx)) {
				const { title, client, workspace, ...fields } = session;
				yield { ...fields, label: { raw: title }, ...(client !== undefined && { client }), ...(workspace !== undefined && { workspace }) };
			}
		},

		/**
		 * 复用原生解析器对主流、子流、块、回执来源和拒绝的校验，分别提交各端事实
		 * @param ctx 本次只读服务
		 * @param entry 已选主会话
		 */
		async *open(ctx, entry) {
			for await (const trace of open(ctx, entry)) {
				const byId = new Map(trace.entities.map(row => [row.id, row]));
				const owner = new Map<string, IEntity>();
				const requests = new Map<string, IEntity>();
				const reads = new Map<string, string>();
				const relations: ILink[] = [];
				const references: IKeyReference[] = [];
				const diagnostics: IDiagnosticV2[] = [];
				const declared = new Set(trace.entities.filter(row => row.kind === "tool").map(row =>
					JSON.stringify([row.actor, row.attributes?.callId])));
				for (const link of trace.relations) {
					if (link.confidence !== "confirmed") continue;
					if (link.kind === "reads") reads.set(link.from, link.to);
					if (link.kind === "respondsTo") requests.set(link.from, byId.get(link.to)!);
					if (link.kind !== "contains") continue;
					const parent = byId.get(link.from)!;
					owner.set(link.to, parent);
					if (parent.kind === "tool" && byId.get(link.to)?.kind === "agent") {
						relations.push({ from: { type: "fact", id: parent.id + "/invocation" }, to: { type: "actor", id: link.to },
							kind: "delegates", confidence: "confirmed", basis: "protocolBinding" });
					}
				}

				// 请求不复制回执的证据或跨度，工具没有独立的运行身份时不构造执行
				const entities: IEntityV2[] = [];
				for (const block of trace.entities) {
					ctx.signal.throwIfAborted();
					const { id, kind, actor, sequence, start, text } = block;
					const stream = actor ?? entry.id;
					const parent = owner.get(id);
					const refs = kind === "tool" ? block.evidence.slice(0, 1) : block.evidence;
					const row: IEntityV2 = {
						id, kind, sequence, type: kind === "tool" ? "event" : block.type, scope: { stream, segment: entry.id, history: "current" },
						evidence: refs.map(ref => evidence(ctx, ref)), ...(actor && { actor }),
						...(start !== undefined && { start }), ...(text !== undefined && { text }),
					};
					let turn = parent;
					while (turn && turn.kind !== "turn" && turn.actor === stream) turn = owner.get(turn.id);
					if (turn?.kind === "turn") row.scope.turn = turn.id;
					if (kind === "tool") {
						const key = string(block.attributes?.callId);
						const invocation: TFact = {
							id: id + "/invocation", role: "invocation", evidence: [0], mode: "submit", action: action(block),
							response: { channel: "tool", coverage: "observable" },
							...(start !== undefined && { at: { clock: "unix", ms: start } }),
							...(key && { identity: { namespace: "claude.tool", scope: JSON.stringify([entry.id, stream]), value: key } }),
						};
						row.facts = [invocation];
						if (invocation.action?.nativeName) row.label = { raw: invocation.action.nativeName };
					} else if (kind === "tool.result") {
						const call = requests.get(id);
						response(row, block, call, call && reads.get(call.id), relations);
						if (!call) {
							// 仅缺失声明时保留原生引用，已有冲突或来源相斥时不能绕过插件核验再次配对
							const key = string(block.attributes?.callId);
							if (key && !declared.has(JSON.stringify([stream, key]))) {
								references.push({ from: { type: "fact", id: id + "/receipt" }, targetRole: "invocation",
									key: { namespace: "claude.tool", scope: JSON.stringify([entry.id, stream]), value: key },
									kind: "respondsTo", confidence: "confirmed", basis: "nativeReference", evidence: row.evidence });
							} else {
								diagnostics.push({ code: "source.ambiguousRequest", entity: id, severity: "warning",
									message: { key: "uncertain" }, evidence: row.evidence });
							}
						}
					} else if (kind === "message.user") {
						row.message = { speaker: "user", stage: stream === entry.id ? "input" : "delegatedInput" };
					} else if (kind === "message.assistant") {
						const stop = parent?.attributes?.stopReason;
						row.message = { speaker: "assistant", stage: stop === "tool_use" ? "progress" : stop === "end_turn" ? "turnEnd" : "unknown" };
					} else if (kind === "claude.record" && ["last-prompt", "atis-latch"].includes(String(block.attributes?.sourceType))) {
						row.auxiliary = "metadata";
					}
					entities.push(row);
				}
				yield { actors: trace.actors, artifacts: trace.artifacts, entities, relations, references, diagnostics } satisfies ITraceBatchV2;
			}
		},
	},
});
