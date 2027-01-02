import { describe } from "./sdk-display.js";
import type { IEntity } from "@agent-insights/sdk";
import { action } from "./actions.js";
import { displayFields, attach, connect, fileEffect, identity, instant, result, type TTrace } from "./facts.js";
import { toolName } from "./local-tools.js";
import { list, record } from "./replay.js";

/** 同一执行流、轮次、恢复分段内按完整调用键核对的候选 */
interface ICall {
	/** 一个模型响应或多个独立响应中出现的同键提议 */
	proposals: string[];

	/** 已开始执行或在启动前被明确拒绝的请求 */
	invocations: string[];

	/** 权限决定自身的回执，不能替代工具通道结果 */
	controls: string[];
}

/**
 * 为有独立文件目标且确实返回正文的读取工具登记效果，通用 view 也可列目录，不能仅凭成功确认读取
 * @param batch 当前批次
 * @param artifacts 已登记的文件标识，含写入事件中声明的文件
 * @param row 含起止证据的 SDK 工具实体
 * @param call 原生工具及其参数
 * @param execution 执行事实的本地键
 */
function confirmRead(batch: TTrace, artifacts: Set<string>, row: IEntity, call: ReturnType<typeof action>, execution: string) {
	if (toolName(call.nativeName) !== "readfile" || call.targets?.length !== 1 || !row.text) return;
	const target = call.targets[0]!;
	if (target.kind !== "file" || target.basis !== "argument") return;
	const artifact = target.value;
	if (!artifacts.has(artifact)) {
		batch.artifacts.push({ id: artifact, path: artifact });
		artifacts.add(artifact);
	}

	// 请求行号是上限，不能代替返回内容实际覆盖的范围
	const effect = attach(row, { role: "effect", change: "read", artifact, evidence: [0, 1],
		action: { kind: "file.read", targets: [{ kind: "file", basis: "observed", value: artifact, artifact }] } });
	connect(batch, "produces", execution, effect, "read_file+result.content");
}

/**
 * 从 SDK 执行生命周期提取调用、执行和独立完成回执，拒绝、取消和孤立结果不补造起点
 * @param batch 待发布的事实
 * @param artifacts 入口内已有的文件标识
 * @param row 与该记录同序的标准化实体
 * @param group 同一原生调用键下的关联候选
 */
function executionFacts(batch: TTrace, artifacts: Set<string>, row: IEntity, group?: ICall) {
	const attrs = row.attributes!;
	const started = attrs.sourceType === "tool.execution_start";
	const completed = !started || attrs.endSourceType === "tool.execution_complete";
	const at = instant(row.start);
	const end = started ? instant(row.end) : at;
	const key = identity(row, "copilot.sdk.event", attrs.eventId);
	const evidence = row.evidence.map((_, i) => i);
	const call = action(attrs);
	const status = result(row, row.text);
	let invocation: string | undefined;
	let execution: string | undefined;
	if (started) {
		// 同键可以再次提交，身份取原生开始事件，不按同文命令或工具参数消重
		invocation = attach(row, { role: "invocation", mode: "submit", ...(at && { at }), action: call, ...(key && { identity: key }),
			response: { channel: "tool", coverage: "observable" }, evidence: [0] });
		group?.invocations.push(invocation);
		const { output: _output, ...outcome } = status;
		execution = attach(row, { role: "execution", unit: call.kind === "command.run" ? "command" : "tool", ...(key && { identity: key }),
			lifecycle: completed ? "ended" : "started", ...(at && { start: at }), ...(end && { end }), evidence,
			...(completed && { result: outcome }) });
		connect(batch, "executes", execution, invocation, "tool.execution_start");
		if (completed && status.outcome === "success") confirmRead(batch, artifacts, row, call, execution);
	}
	if (completed) {
		const source = identity(row, "copilot.sdk.event", attrs.endEventId ?? attrs.eventId);
		const receipt = attach(row, { role: "receipt", channel: "tool", stage: "completed", finalForRequest: true,
			...(end && { at: end }), ...(source && { identity: source }),
			evidence: [evidence.length - 1], result: status });
		if (invocation) connect(batch, "respondsTo", receipt, invocation, "toolCallId+actor");
		if (execution) connect(batch, "reports", receipt, execution, "tool.execution_complete");
	}
}

/**
 * 关联权限回执和被阻止的工具提交。没有工具标识的权限提示不计入工具请求
 * @param batch 当前事实批次
 * @param row 保留原始请求和决定证据的实体
 * @param group 可供关联的完整工具调用键分组
 */
function permissionFacts(batch: TTrace, row: IEntity, group?: ICall) {
	const attrs = row.attributes!;
	const requested = attrs.sourceType === "permission.requested";
	if (requested && attrs.endSourceType !== "permission.completed") return;
	const stopped = row.status === "denied" || row.status === "cancelled";
	let blocked: string | undefined;

	// 只有协议明确给出调用键并已阻止提交时，才以权限请求作为该工具的请求证据
	if (requested && stopped && group) {
		const permission = record(attrs.permissionRequest);
		const path = permission.path ?? permission.fileName;
		const kind = permission.kind === "write" ? "file.write" : permission.kind === "read" ? "file.read"
			: permission.kind === "shell" ? "command.run" : "tool.call";
		const at = instant(row.start), key = identity(row, "copilot.sdk.event", attrs.eventId);
		blocked = attach(row, { role: "invocation", mode: "submit", evidence: [0, 1], ...(at && { at }),
			...(key && { identity: key }), response: { channel: "control", coverage: "observable" },
			decision: row.status === "denied" ? "denied" : "cancelled",
			action: { kind, ...(path && !path.includes("〔内容已遮盖〕") && { targets: [{ kind: "file", value: path, basis: "argument" }] }),
				...(typeof attrs.commandSummary === "string" && { purposes: [{ source: "host", role: "display", text: attrs.commandSummary }] }) } });
		group.invocations.push(blocked);
	}
	const at = instant(requested ? row.end : row.start);
	const source = identity(row, "copilot.sdk.event", attrs.endEventId ?? attrs.eventId);
	const receipt = attach(row, { role: "receipt", channel: "control", stage: "completed", finalForRequest: stopped,
		evidence: [requested ? 1 : 0], ...(at && { at }), result: result(row),
		...(source && { identity: source }) });

	// 权限请求本身已按 requestId 成对核实，后续重用工具键不能撤销这份拒绝决定
	if (blocked) connect(batch, "respondsTo", receipt, blocked, "permission.requestId+actor");
	else if (!stopped) group?.controls.push(receipt);
}

/**
 * 按执行流处理 CLI 和 SDK，包括模型提议、工具生命周期、权限和派发
 * @param batch 保留作用域和原始证据的事实批次
 */
export function sdkFacts(batch: TTrace) {
	const calls = new Map<string, ICall>();
	const artifacts = new Set(batch.artifacts.map(artifact => artifact.id));

	/**
	 * 获取完整原生调用键的候选集合，任意一段缺失时禁止跨记录猜测
	 * @param row 拥有该标识的实体
	 * @param value 来自工具、模型或权限协议的调用标识
	 */
	function group(row: IEntity, value: unknown) {
		const key = identity(row, "copilot.sdk.call", value);
		if (!key) return;
		const token = JSON.stringify(key);
		const bucket: ICall = calls.get(token) ?? { proposals: [], invocations: [], controls: [] };
		calls.set(token, bucket);
		return bucket;
	}

	for (const row of batch.entities) {
		const summary = describe(row);
		const attrs = displayFields(row.attributes!);
		const type = attrs.sourceType;
		if (type === "assistant.message") {
			for (const raw of list(attrs.toolRequests)) {
				const tool = record(raw);
				const at = instant(row.start), key = identity(row, "copilot.sdk.call", tool.toolCallId);
				const proposal = attach(row, { role: "proposal", modelResponse: "unavailable", evidence: [0], ...(at && { at }),
					...(key && { identity: key }),
					action: action({ toolName: tool.name, arguments: tool.arguments }) });
				group(row, tool.toolCallId)?.proposals.push(proposal);
			}
		} else if (type === "tool.execution_start" || type === "tool.execution_complete") {
			executionFacts(batch, artifacts, row, group(row, attrs.toolCallId));
		} else if (type === "permission.requested" || type === "permission.completed") {
			permissionFacts(batch, row, group(row, attrs.toolCallId));
		} else if (type === "subagent.started") {
			// 派发任务与普通工具执行的单位不同，不因子代理结束再制造一份工具回执
			const start = instant(row.start), end = instant(row.end);
			const key = identity(row, "copilot.sdk.event", attrs.eventId);
			attach(row, { role: "execution", unit: "task", lifecycle: attrs.endSourceType ? "ended" : "started",
				...(start && { start }), ...(end && { end }), action: { kind: "agent.delegate" },
				...(key && { identity: key }), evidence: row.evidence.map((_, index) => index),
				...(!!attrs.endSourceType && { result: result(row, row.text) }) });
			if (row.actor && row.actor !== "copilot") batch.relations.push({ kind: "delegates", confidence: "confirmed",
				basis: "subagent.started", from: { type: "entity", id: row.id }, to: { type: "actor", id: row.actor } });
		}

		// 只有单一回执能独占完成摘要，权限阻止提交时请求与决定共用活动
		if (summary) {
			const fact = row.facts?.length === 1 && row.facts[0];
			if (fact && fact.role === "receipt" && fact.result) fact.result.summaries ??= [{ message: summary }];
			else (row.annotations ??= []).push({ message: summary });
		}
	}

	// 先收完同键记录再核对唯一性，授权批准只作为控制回执，不能成为工具请求的终回执
	for (const { invocations, proposals, controls } of calls.values()) {
		if (invocations.length !== 1) continue;
		const target = invocations[0]!;
		if (proposals.length === 1) connect(batch, "submittedAs", proposals[0]!, target, "toolRequests.toolCallId+actor");
		for (const receipt of controls) connect(batch, "respondsTo", receipt, target, "permission.toolCallId+actor");
	}

	// 只按完成事件中的原始数组下标识别文件操作，空位不参与重排
	const rows = new Map(batch.entities.map(row => [row.id, row]));
	for (const revision of batch.revisions) {
		const row = rows.get(revision.entity)!;
		const index = Number(revision.evidence?.[0]?.pointer?.split("/").at(-1));
		const edit = list(row.attributes?.fileEdits)[index];
		fileEffect(batch, row, revision, edit?.kind ?? edit?.type, row.evidence.length - 1, "data.fileEdits");
	}
}
