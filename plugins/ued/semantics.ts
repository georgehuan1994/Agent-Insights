import { analyzeCommand, type ITraceBatch, type IAction, type IEntity, type IEntryPoint, type IResourceTarget, type TFact } from "@agent-insights/sdk";
import { fields, hidden, identifier } from "./payload.js";

/** ACP 工具类别只描述宿主所见操作，不能证明后端已经完成 */
const kinds = new Map<string, IAction["kind"]>([
	["read", "file.read"], ["edit", "file.edit"], ["delete", "file.delete"], ["move", "file.move"],
	["search", "text.search"], ["execute", "command.run"], ["fetch", "web.fetch"],
]);

/** 宿主明确传递的工具原名可以补充或细化 ACP 类型 */
const tools = new Map<string, IAction["kind"]>([
	["Read", "file.read"], ["Write", "file.write"], ["Edit", "file.edit"], ["MultiEdit", "file.edit"],
	["Grep", "text.search"], ["Glob", "file.search"], ["Bash", "command.run"], ["PowerShell", "command.run"],
	["Agent", "agent.delegate"], ["Task", "agent.delegate"], ["WebSearch", "web.search"], ["WebFetch", "web.fetch"],
]);

/**
 * 取出宿主提供的非空原文，禁止将保护占位内容当作文件路径
 * @param value 已经过载荷保护的字段
 */
function visible(value: unknown) {
	if (typeof value === "string" && value.trim() && value !== hidden) return value;
}

/**
 * 依次保留工具输入和所有宿主定位线索，不能由卡片标题或完成状态推断文件效果
 * @param card 工具声明与同展示区间内的已确认更新
 */
function action(card: IEntity): IAction {
	const attrs = card.attributes!;
	const args = fields(attrs.input);
	const nativeName = visible(attrs.toolName);
	const kind = tools.get(nativeName ?? "") ?? kinds.get(String(attrs.toolKind)) ?? "tool.call";
	const result: IAction = { kind, ...(nativeName && { nativeName }) };
	if (attrs.input !== undefined) result.input = typeof attrs.input === "string" ? attrs.input : JSON.stringify(attrs.input);
	const title = visible(attrs.toolTitle);
	const description = visible(args.description);
	if (title) result.purposes = [{ source: "host", role: "display", text: title }];
	if (description) (result.purposes ??= []).push({ source: "agent", role: "description", text: description });

	// 宿主显示的命令可进入静态分析，缺失原文时不从本地化标题还原命令
	const command = visible(attrs.command ?? args.cmd);
	if (command) {
		const cwd = visible(args.cwd);
		const shell = visible(args.shell) ?? (nativeName === "Bash" ? "bash" : nativeName === "PowerShell" ? "powershell" : undefined);
		result.command = { raw: command, ...(cwd && { cwd }), ...(shell && { shell }) };
	}
	const path = visible(args.file_path);
	const targets: IResourceTarget[] = [];
	if (path) targets.push({ kind: "file", basis: "argument", value: path });
	for (const raw of Array.isArray(attrs.locations) ? attrs.locations : []) {
		const { path, line } = fields(raw);
		const value = visible(path);
		if (!value) continue;
		const range = typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? { firstLine: line } : undefined;
		targets.push({ kind: "file", basis: "hint", value, ...(range && { range }) });
	}
	// 命令只能补充静态目标，不能作为执行或文件生效的证据
	if (result.command) {
		const { raw, cwd, argv } = result.command;
		result.command.analysis = analyzeCommand(raw, cwd, argv);
		targets.push(...result.command.analysis.steps.flatMap(step => step.targets));
	}
	if (targets.length) result.targets = targets;
	if (visible(args.pattern)) result.pattern = visible(args.pattern);
	if (visible(args.glob)) result.glob = visible(args.glob);
	return result;
}

/**
 * 将多帧卡片归为一条观察，聚合后的状态仍能定位到原始帧
 * @param row 对应的宿主实体与已签证据
 */
function observation(row: IEntity): TFact {
	const attrs = row.attributes!;
	const status = attrs.status;
	const progress = status === "in_progress" ? "running" : status === "pending" ? "pending"
		: status === "completed" || status === "failed" ? "complete" : "unknown";
	const output = typeof attrs.output === "string" ? attrs.output : JSON.stringify(attrs.output);
	const result = row.status && row.status !== "pending" ? row.status : "unknown";
	return {
		id: row.id + "/observation", role: "observation", observer: row.actor!, progress,
		evidence: row.evidence.map((_, index) => index), action: action(row),
		...(row.start !== undefined && row.clock && { at: { clock: row.clock, ms: row.start } }),
		...(progress === "complete" || output !== undefined ? { result: { outcome: result, ...(output !== undefined && { output }) } } : {}),
	};
}

/**
 * 保留窗口、内外层会话及观察代际，跨入口只引用有明确协议依据的目标角色
 * @param batch 已按交互区间归并的窗口和追踪记录
 * @param entry 按外层会话过滤的入口、独立窗口或文件追踪入口
 */
export function describeObservations(batch: Required<ITraceBatch>, entry: IEntryPoint) {
	const byId = new Map(batch.entities.map(item => [item.id, item]));
	for (const row of batch.entities) {
		const attrs = row.attributes!;
		const path = row.evidence[0]?.path ?? entry.id;
		row.scope.segment = JSON.stringify([path, attrs.innerLine, attrs.phaseStart]);
		row.scope.stream = row.actor ? JSON.stringify([row.actor, attrs.session, attrs.inner]) : entry.id;
		if (row.phase === "live" && attrs.phaseStart && !attrs.candidate) row.scope.turn = path + "#" + attrs.phaseStart;

		// 辅助记录和发言保持独立，消息分片已在原连接的同一请求区间内拼接
		if (row.kind === "ued.history") row.auxiliary = "metadata";
		if (row.kind === "message.assistant") row.message = { speaker: "assistant", stage: "unknown" };
		if (row.kind === "message.user") row.message = { speaker: "user", stage: "input" };
		if (row.kind !== "tool" && row.kind !== "ued.tool_call_update") continue;
		const fact = observation(row);
		row.facts = [fact];

		// 子工具只能指向同一派发中的请求，不将派发 ID 当作实际子工具 ID
		const parent = identifier(attrs.parentToolUseId);
		if (attrs.parentConflict) {
			delete row.keys;
			continue;
		}
		if (parent) row.keys = row.keys?.map(key => key.namespace === "claude.tool"
			? { ...key, scope: JSON.stringify([key.scope, "dispatch", parent]) } : key);

		// Codex 命令报告使用执行项 ID，可能与同一命令的函数调用 ID 完全不同
		const key = row.keys?.find(key => key.namespace === "claude.tool"
			|| key.namespace === "codex.item" && attrs.toolKind === "execute");
		if (!key) continue;
		batch.references.push({ kind: "observes", from: { type: "fact", id: fact.id }, key,
			targetRole: key.namespace === "codex.item" ? "execution" : "invocation",
			confidence: "confirmed", basis: "nativeReference", evidence: row.evidence });
	}

	// 历史展示和恢复只说明宿主看到过差异，实际追踪批次的修订独立保留，不推定发起工具
	for (const revision of batch.revisions) {
		const owner = byId.get(revision.entity)!;
		if (owner.kind !== "file" || !revision.patch) revision.kind = "snapshot";
	}
}
