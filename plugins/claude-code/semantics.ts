import { analyzeCommand, type ITraceBatch, type IAction, type IEntity, type IEntryPoint, type IFactBase, type ILink, type IResourceTarget, type IRevision, type TFact } from "@agent-insights/sdk";
import { toolName, count, hidden, string } from "./activity.js";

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
 * 排除缺失、空白或已经遮盖的目标，保留原始路径和命令中的空格
 * @param value 工具参数或回执字段
 */
function visible(value: unknown) {
	const text = string(value);
	if (text?.trim() && text !== hidden) return text;
}

/**
 * 按工具原名读取显式输入，结果、时间和实际文件访问分别由对应端点交付
 * @param call 从 tool_use 解码的请求
 */
function action(call: IEntity): IAction {
	const raw = call.attributes?.input;
	const args = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	const result: IAction = { kind: "tool.call" };
	if (call.attributes?.sourceType !== "tool_use") result.nativeName = toolName(call);
	if (raw !== undefined) result.input = typeof raw === "string" ? raw : JSON.stringify(raw);
	const description = visible(args.description);
	if (description) result.purposes = [{ source: "agent", role: "description", text: description }];

	// 仅使用显式工作目录，相对路径不按查看者的文件系统解析
	const cwd = visible(args.cwd) ?? visible(call.attributes?.cwd);
	const path = visible(args.file_path);
	const directory = visible(args.path);
	const command = visible(args.command);
	const url = visible(args.url);
	const base = cwd ? { base: cwd } : {};
	switch (result.nativeName) {
		case "Bash": case "PowerShell":
			result.kind = "command.run";
			if (command) {
				const analysis = analyzeCommand(command, cwd);
				result.command = { raw: command, shell: toolName(call) === "Bash" ? "bash" : "powershell", ...(cwd && { cwd }) };
				result.command.analysis = analysis;
				const targets = analysis.steps.flatMap(step => step.targets);
				if (targets.length) result.targets = targets;
			}
			break;
		case "Read": case "Write": case "Edit": case "MultiEdit":
			result.kind = toolName(call) === "Read" ? "file.read" : toolName(call) === "Write" ? "file.write" : "file.edit";
			if (path) result.targets = [{ kind: "file", value: path, basis: "argument", ...base,
				...(toolName(call) === "Read" && range(args.offset, args.limit)) }];
			break;
		case "Grep": case "Glob":
			result.kind = toolName(call) === "Grep" ? "text.search" : "file.search";
			if (directory) result.targets = [{ kind: toolName(call) === "Glob" ? "directory" : "other", value: directory, basis: "argument", ...base }];
			if (visible(args.pattern)) result.pattern = string(args.pattern);
			if (visible(args.glob)) result.glob = string(args.glob);
			break;
		case "WebFetch":
			result.kind = "web.fetch";
			if (url) result.targets = [{ kind: "uri", value: url, basis: "argument" }];
			break;
		case "WebSearch":
			result.kind = "web.search";
			if (visible(args.query)) result.pattern = string(args.query);
			break;
		case "Agent": case "Task":
			result.kind = "agent.delegate";
			break;
	}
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
 * 建立请求或回执的独立时点，时间戳缺失时不借用同轮其他记录
 * @param row 当前内容块
 */
function time(row: IEntity): Pick<IFactBase, "at"> {
	return row.start === undefined ? {} : { at: { clock: "unix", ms: row.start } };
}

/**
 * 只向已核实的请求归属真实影响，读取的实际行数与请求上限分别保留
 * @param row 收到文件回执的实体
 * @param request 该回执对应的请求事实 ID
 * @param artifact 已核对原生路径的资源 ID
 * @param links 同批事实和修订的关系
 * @param revision 确认写入的修订，读取时省略
 */
function effect(row: IEntity, request: string, artifact: string, links: ILink[], revision?: IRevision) {
	const attrs = row.attributes!;
	const change = !revision ? "read" : attrs.fileOperation === "create" ? "create" : "modify";
	const fact: TFact = {
		id: row.id + (revision ? "/change/" + revision.id : "/read"), role: "effect", change, artifact, evidence: [0],
		action: {
			kind: change === "read" ? "file.read" : change === "create" ? "file.write" : "file.edit",
			targets: [{ kind: "file", value: revision ? artifact : string(attrs.readPath)!, basis: "observed", artifact,
				...(!revision && range(attrs.readStartLine, attrs.readLineCount)) }],
		},
	};
	row.facts!.push(fact);
	const target = { type: "fact", id: fact.id } as const;
	links.push({ kind: "produces", from: { type: "fact", id: request }, to: target,
		confidence: "confirmed", basis: "protocolBinding", evidence: [row.evidence[0]!] });
	if (revision) links.push({ kind: "materializes", from: target, to: { type: "revision", id: revision.id },
		confidence: "confirmed", basis: "protocolBinding", evidence: revision.evidence });
}

/**
 * 将异步任务的启动和可选终态通知放在一条尝试上，通知时刻不能代替进程结束时刻
 * @param row 后台启动回执及其已核验的后续通知证据
 * @param call 独立工具声明
 * @param request 声明对应的请求事实 ID
 * @param links 当前批次的确认关系
 */
function background(row: IEntity, call: IEntity, request: string, links: ILink[]) {
	const taskId = visible(call.attributes?.backgroundTaskId ?? call.attributes?.agentId);
	const launch = call.keys?.[0];
	if (!taskId || !launch) return;

	// 任务号可能在同一执行流复用，同号的两次独立启动必须保留各自的请求归属
	const scope = JSON.stringify([launch.scope, launch.value]);
	const ended = !!call.attributes?.notificationEntity && row.evidence.length > 1;
	const task: TFact = {
		id: row.id + "/task", role: "execution", unit: "task", lifecycle: ended ? "ended" : "started",
		identity: { namespace: "claude.task", scope, value: taskId }, evidence: ended ? [0, row.evidence.length - 1] : [0],
		...(ended && call.status && call.status !== "pending" && { result: { outcome: call.status } }),
	};
	row.facts!.push(task);
	links.push({ kind: "executes", from: { type: "fact", id: task.id }, to: { type: "fact", id: request },
		confidence: "confirmed", basis: "protocolBinding", evidence: [row.evidence[0]!] });
}

/**
 * 以来源校验通过的请求为锚点，将回执、实际文件访问与异步任务分开交付
 * @param row 回执实体
 * @param call 同一流内唯一、顺序及助手 UUID 均匹配的请求
 * @param links 当前批次的确认关系
 * @param read 经读取回执与资源目录核对的文件 ID
 * @param revisions 同一请求明确报告的写入与编辑版本
 */
function response(row: IEntity, call: IEntity | undefined, links: ILink[], read?: string, revisions?: IRevision[]) {
	const attrs = row.attributes!;
	const accepted = attrs.backgroundTask === true;
	const receipt: TFact = {
		id: row.id + "/receipt", role: "receipt", evidence: [0], channel: "tool",
		stage: accepted ? "accepted" : "completed", finalForRequest: true,
		...time(row), ...reported(attrs.receipt),
		result: {
			outcome: accepted ? "success" : row.status === "pending" || !row.status ? "unknown" : row.status,
			...(typeof attrs.output === "string" && { output: attrs.output }),
			...(typeof attrs.exitCode === "number" && { exitCode: attrs.exitCode }),
			...(typeof attrs.denialKind === "string" && { reasonCode: attrs.denialKind }),
		},
	};
	row.facts = [receipt];
	if (!call) return;
	const request = call.id + "/invocation";
	links.push({ kind: "respondsTo", from: { type: "fact", id: receipt.id }, to: { type: "fact", id: request },
		confidence: "confirmed", basis: "nativeReference", evidence: [row.evidence[0]!] });

	// 不将授权、仅有路径参数的成功回执、缓存未变化或搜索命中算作确认访问
	if (accepted) return background(row, call, request, links);
	if (row.status !== "success") return;
	if (read && visible(attrs.readPath) && attrs.fileOperation !== "file_unchanged") effect(row, request, read, links);
	for (const revision of revisions ?? []) effect(row, request, revision.artifact, links, revision);
}

/**
 * 对主会话及其全部子流执行同一套原生关联规则，不按时间邻近或数组顺序配对
 * @param batch 单个会话中已确认流归属的标准活动
 * @param plugin 当前来源 ID，作为扩展关系前缀
 * @param entry 已通过文件名与主流 ID 双重校验的入口
 */
export function complete(batch: Required<ITraceBatch>, entry: IEntryPoint, plugin: string) {
	const byId = new Map(batch.entities.map(row => [row.id, row]));
	const owners = new Map<string, IEntity>();
	const reads = new Map<string, string>();
	const responses = new Map<string, IEntity>();
	const writes = new Map<string, IRevision[]>();
	const declarations = new Map<string, number>();
	const dispatches = new Map<string, number>();
	const scopes = new Map<string, string>();
	for (const item of batch.entities) {
		if (item.kind === "tool.result" && typeof item.attributes?.callEntity === "string") responses.set(item.attributes.callEntity, item);
		if (item.kind !== "tool") continue;
		const id = JSON.stringify([item.actor, item.attributes?.callId]);
		declarations.set(id, (declarations.get(id) ?? 0) + 1);
		const key = item.keys?.[0]?.value;
		if (key && (toolName(item) === "Task" || toolName(item) === "Agent")) dispatches.set(key, (dispatches.get(key) ?? 0) + 1);
	}

	// 只采纳原生协议已核验的包含、委派、回执和停止引用
	for (const link of batch.relations) {
		if (link.confidence !== "confirmed") continue;
		const parent = byId.get(link.from.id)!;
		if (link.kind === "plugin.claude.record.reads") reads.set(link.from.id, link.to.id);
		if (link.kind === "plugin.claude.record.references" && parent.kind === "tool" && toolName(parent) === "TaskStop" && parent.attributes?.status === "stopped") {
			batch.relations.push({ from: { type: "fact", id: parent.id + "/invocation" }, to: { type: "fact", id: link.to.id + "/invocation" },
				kind: "continues", confidence: "confirmed", basis: "nativeReference" });
		}
		if (link.kind !== "contains") continue;
		owners.set(link.to.id, parent);
		if (parent.kind === "tool" && byId.get(link.to.id)?.kind === "agent") {
			// ACP 宿主能核验父派发 ID，只有入口内唯一的派发才可作为跨来源的子流范围
			const key = parent.keys?.[0]?.value;
			if (key && dispatches.get(key) === 1) scopes.set(link.to.id, JSON.stringify([entry.id, "dispatch", key]));
			batch.relations.push({ from: { type: "fact", id: parent.id + "/invocation" }, to: { type: "actor", id: link.to.id },
				kind: "delegates", confidence: "confirmed", basis: "protocolBinding" });
		}
	}

	batch.revisions = batch.revisions.filter(revision => {
		const owner = byId.get(revision.entity)!;
		if (owner.kind === "file") {
			revision.kind = owner.attributes?.sourceType === "file-history-snapshot" ? "snapshot" : "baseline";
			return true;
		}
		const result = responses.get(owner.id);
		const receipt = result?.attributes?.receipt as Record<string, unknown> | undefined;
		if (!receipt || result?.status !== "success") return false;
		if (toolName(owner) !== "Bash") {
			if (!visible(receipt.changedPath) || !receipt.fileOperation && !revision.patch) return false;
			if (typeof receipt.written !== "string") delete revision.after;
		}
		const list = writes.get(owner.id) ?? [];
		list.push(revision);
		writes.set(owner.id, list);
		return true;
	});

	for (const row of batch.entities) {
		const { id, kind, actor, attributes } = row;
		const scope = actor && actor !== entry.id ? scopes.get(actor) ?? JSON.stringify([entry.id, actor]) : entry.id;
		if (row.keys) row.keys = row.keys.map(key => ({ ...key, scope }));
		let turn: IEntity | undefined = row;
		while (turn && turn.kind !== "turn" && turn.actor === actor) turn = owners.get(turn.id);
		if (turn?.kind === "turn" && turn.actor === actor) row.scope.turn = turn.id;

		// 调用和回执是两个独立时点，拒绝证据由响应关系指向的原始回执提供
		if (kind === "tool") {
			const declared = declarations.get(JSON.stringify([actor, attributes?.callId]));
			const identity = declared === 1 ? row.keys?.[0] : undefined;
			row.type = "event";
			delete row.end;
			delete row.duration;
			row.evidence = row.evidence.slice(0, 1);
			row.facts = [{
				id: id + "/invocation", role: "invocation", mode: toolName(row) === "TaskStop" ? "cancel" : "submit",
				evidence: [0], action: action(row), response: { channel: "tool", coverage: "observable" },
				...(identity && { identity }), ...time(row),
			}];
		} else if (kind === "tool.result") {
			const call = byId.get(string(attributes?.callEntity) ?? "");
			response(row, call, batch.relations, call && reads.get(call.id), call && writes.get(call.id));

			// 仅缺失声明时保留原生目标引用，冲突、倒序和来源相斥时不能绕过流内校验
			const value = visible(attributes?.callId);
			if (!call && value && !declarations.has(JSON.stringify([actor, value]))) {
				batch.references.push({ from: { type: "fact", id: id + "/receipt" }, targetRole: "invocation",
					key: { namespace: "claude.tool", scope, value }, kind: "respondsTo", confidence: "confirmed",
					basis: "nativeReference", evidence: row.evidence });
			}
		} else if (kind === "claude.record" && ["last-prompt", "atis-latch"].includes(String(attributes?.sourceType))) {
			row.auxiliary = "metadata";
		} else if (kind === "claude.attachment" && ["total_tokens_reminder", "task_reminder"].includes(String(attributes?.sourceType))) {
			row.auxiliary = "reminder";
		} else if (kind === "context" && attributes?.sourceType === "isCompactSummary") row.auxiliary = "boundary";
	}

	// 后续通知决定后台任务的结果，请求本身不声明完成状态
	for (const row of batch.entities) {
		if (row.kind === "tool") delete row.status;
		if (!row.annotations?.length || !row.facts) continue;
		const results = row.facts.flatMap(f => "result" in f && f.result ? [f.result] : []);
		if (results.length === 1 && !row.facts.some(f => f.role === "invocation" || f.role === "proposal")) {
			results[0]!.summaries ??= row.annotations;
			delete row.annotations;
		}
	}
	for (const link of batch.relations) {
		if (link.kind.startsWith("plugin.claude.record.")) link.kind = link.kind.replace("plugin.claude.", "plugin." + plugin + ".");
	}
}
