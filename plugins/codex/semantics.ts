import type { IAction, ICorrelationKey, IDecodedEntity, IEntryPoint, ILink, IResourceTarget, IScope, IDecodedTraceBatch, TFact, TFactOf, TSemanticMapper } from "@agent-insights/sdk";
import { string } from "./catalog.js";

/** 在整段完成消歧后随其原始载体交付的产品语义 */
interface IRecord {
	/** 记录自己的流、段和轮次 */
	scope: IScope;

	/** 写入时点，区别于运行的起止时点 */
	time?: number;

	/** 是否为已确认子代理接收的输入 */
	delegated: boolean;

	/** 原始行独立证明的事实 */
	facts: TFact[];

	/** 仅包含能由协议核实的类型化关系 */
	links: ILink[];
}

// 父段分批交付后即可释放，不跨入口共享调用键或进程句柄
const records = new WeakMap<IDecodedEntity, IRecord>();

/**
 * 记录来源范围并保留执行条目自身的原始写入时间
 * @param entity 解码器已定位的本地实体
 * @param scope 当前记录的真实归属
 * @param time 记录时间，Unix 毫秒
 * @param delegated 是否位于已核验的子代理当前段
 */
export function register(entity: IDecodedEntity, scope: IScope, time?: number, delegated = false) {
	records.set(entity, { scope, time, delegated, facts: [], links: [] });
}

/**
 * 保留零时点，缺失时不从相邻事件补值
 * @param ms Unix 毫秒
 */
function clock(ms?: number) {
	return ms === undefined ? undefined : { clock: "unix", ms };
}

/**
 * 保留产品协议中的字符串，结构化输入和多块输出按 JSON 保留
 * @param value 原生载荷
 */
function raw(value: unknown): string | undefined {
	return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * 仅在完整补丁边界内提取原生文件头，不解释差异正文或访问磁盘
 * @param input 原始 apply_patch 参数
 */
function patchTargets(input: string): IResourceTarget[] {
	const lines = input.trim().split(/\r?\n/);
	if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return [];
	const paths = new Set<string>();
	let update = false;
	for (const line of lines.slice(1, -1)) {
		if (!line.startsWith("*** ")) {
			update = false;
			continue;
		}
		if (line === "*** End of File") continue;
		const header = /^\*\*\* (Add File|Delete File|Update File|Move to): (.+)$/.exec(line);
		if (!header || !header[2]!.trim() || header[1] === "Move to" && !update) return [];
		paths.add(header[2]!);
		update = header[1] === "Update File";
	}
	return [...paths].map(value => ({ kind: "file", value, basis: "argument" }));
}

/**
 * 保留结构化命令、脚本、授权理由和静态请求目标，通用命令语法由共享分析器处理
 * @param entity 原始调用实体
 */
function invocation(entity: IDecodedEntity): TFactOf<"invocation"> {
	const fields = entity.attributes!;
	const input = fields.input as any;
	const name = string(fields.nativeName);
	const action: IAction = { kind: "tool.call", nativeName: name, input: raw(input) };
	let mode: TFactOf<"invocation">["mode"] = "submit";
	if (name === "exec" && typeof input === "string") {
		action.script = { raw: input, language: "javascript" };
	} else if (name === "apply_patch") {
		action.kind = "file.edit";
		action.targets = patchTargets(typeof input === "string" ? input : string(input?.patch) ?? "");
	} else if (name === "shell_command" || name === "exec_command" || name === "shell") {
		const text = name === "exec_command" ? input?.cmd : input?.command;
		const argv = Array.isArray(text) && text.every(arg => typeof arg === "string") ? text : undefined;
		if (typeof text === "string" || argv) {
			action.kind = "command.run";
			action.command = { raw: argv ? argv.join(" ") : text, argv, shell: string(input.shell), cwd: string(input.workdir) };
		}
	} else if (name === "write_stdin") {
		mode = input?.chars === "" ? "poll" : "input";
	} else if (name === "spawn_agent") {
		action.kind = "agent.delegate";
	} else if (name === "view_image" && string(input?.path)) {
		action.kind = "file.read";
		action.targets = [{ kind: "file", value: input.path, basis: "argument" }];
	}

	// 授权理由只标为 justification，不能提升为工具的用途说明
	for (const role of ["description", "goal", "justification"] as const) {
		const text = string(input?.[role]);
		if (text) (action.purposes ??= []).push({ role, text, source: "agent" });
	}
	return { ...base(entity), role: "invocation", mode, action,
		response: { channel: mode === "submit" ? "tool" : "control", coverage: "observable" } };
}

/**
 * 核验原生工具的完整头部，严格限定顺序、字段、换行和输出区边界
 * @param name 已确认配对的工具名
 * @param output 原始结果，结构化内容不参与文本头识别
 */
function envelope(name: string | undefined, output: unknown) {
	if (typeof output !== "string") return;
	if (name === "shell_command" || name === "apply_patch") {
		const match = /^Exit code: (-?\d+)\r?\nWall time: (\d+(?:\.\d+)?) seconds\r?\n(?:Total output lines: \d+\r?\n)?Output:(?:\r?\n|$)/.exec(output);
		if (match && Number.isSafeInteger(Number(match[1]))) return { code: Number(match[1]), seconds: Number(match[2]) };
	} else if (name === "exec_command" || name === "write_stdin") {
		const match = /^(?:Chunk ID: [\w-]+\r?\n)?(?:Wall time: (\d+(?:\.\d+)?) seconds\r?\n)?Process (?:exited with code (-?\d+)|running with session ID (\d+))\r?\n(?:Original token count: \d+\r?\n)?Output:(?:\r?\n|$)/.exec(output);
		if (match && (match[3] || Number.isSafeInteger(Number(match[2])))) return {
			code: match[2] === undefined ? undefined : Number(match[2]), handle: match[3], seconds: Number(match[1])
		};
	}
}

/**
 * 生成可跨副本识别的原始物理行身份，原生调用或执行键可覆盖单行身份
 * @param entity 来源实体
 */
function base(entity: IDecodedEntity) {
	const { scope, time } = records.get(entity)!;
	const identity: ICorrelationKey = { namespace: "codex.record", scope: scope.segment, value: String(entity.evidence[0]!.line) };
	return { id: entity.id, identity, evidence: [0], at: clock(time) };
}

/**
 * 按已核实的调用解码回执，轮询交付成功不代表所报告的进程成功
 * @param entity 结果记录
 * @param request 本轮同协议唯一的请求，未匹配时拒绝套用特定退出封套
 */
function receipt(entity: IDecodedEntity, request?: TFactOf<"invocation">) {
	const output = entity.attributes!.output;
	const header = envelope(request?.action?.nativeName, output);
	const exitCode = header?.code;
	const control = request?.response.channel === "control";
	const outcome = !header ? "unknown" : control ? "success" : exitCode === undefined ? "unknown" : exitCode === 0 ? "success" : "failed";
	const fact: TFactOf<"receipt"> = {
		...base(entity), role: "receipt", channel: control ? "control" : "tool",
		stage: header?.handle ? control ? "progress" : "accepted" : "completed", finalForRequest: true,
		result: { outcome, exitCode, output: raw(output) },
	};
	if (header && Number.isFinite(header.seconds * 1000)) {
		fact.reported = [{ source: "wall_time", unit: "s", value: header.seconds, ms: header.seconds * 1000 }];
	}
	return { fact, handle: header?.handle };
}

/**
 * 仅根据执行通道的信息构造尝试，独立保留原始参数和上报耗时
 * @param entity 命令或外部工具的执行阶段
 */
function execution(entity: IDecodedEntity): TFactOf<"execution"> {
	const fields = entity.attributes!;
	const command = entity.kind === "command";
	const action: IAction = { kind: command ? "command.run" : fields.nativeName === "CollabAgentToolCall" ? "agent.delegate" : "tool.call",
		nativeName: string(fields.nativeName), input: raw(fields.input) };
	const argv = Array.isArray(fields.argv) && fields.argv.every(value => typeof value === "string") ? fields.argv : undefined;
	if (command && typeof fields.command === "string") {
		action.command = { raw: fields.command, argv, cwd: string(fields.cwd) };
	}
	const ended = fields.lifecycle === "item_completed" && !["in_progress", "running"].includes(String(fields.status));
	const fact: TFactOf<"execution"> = { ...base(entity), role: "execution", unit: command ? "command" : "tool", action,
		lifecycle: ended ? "ended" : fields.lifecycle === "item_started" ? "started" : "running",
		start: clock(entity.start), end: ended ? clock(entity.end) : undefined };
	if (ended) fact.result = { outcome: !entity.outcome || entity.outcome === "pending" ? "unknown" : entity.outcome,
		exitCode: Number.isSafeInteger(fields.exitCode) ? Number(fields.exitCode) : undefined, output: raw(fields.output) };

	// 时钟跨度和产品上报的计时分开保存，未提供的值不从跨度补齐
	const duration = fields.duration as any;
	const ms = fields.durationMs;
	if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) fact.reported = [{ value: ms, ms, unit: "ms", source: "duration_ms" }];
	if (typeof duration?.secs === "number" && Number.isSafeInteger(duration.secs) && duration.secs >= 0
		&& Number.isInteger(duration.nanos ?? 0) && (duration.nanos ?? 0) >= 0 && (duration.nanos ?? 0) < 1e9) {
		const seconds = duration.secs + (duration.nanos ?? 0) / 1e9;
		(fact.reported ??= []).push({ value: seconds, ms: seconds * 1000, unit: "s", source: "duration" });
	}
	return fact;
}

/**
 * 生成确认边，修订与事实即使同名也属于不同端点
 * @param from 来源事实 ID
 * @param to 目标事实或修订 ID
 * @param kind 已核实的业务关系
 * @param basis 原协议提供的依据
 */
function link(from: string, to: string, kind: string, basis: string): ILink {
	return { from: { type: "fact", id: from }, to: { type: kind === "materializes" ? "revision" : "fact", id: to }, confidence: "confirmed", kind, basis };
}

/**
 * 生成具有实际路径和修订指针的文件影响，不把补丁头或失败的变更项作为写入证明
 * @param entity 成功的 FileChange 项
 * @param record 写入事实与关联的本地容器
 * @param request 由直接调用键确认的提交
 */
function effects(entity: IDecodedEntity, record: IRecord, request?: string) {
	if (entity.outcome !== "success" || entity.attributes?.lifecycle !== "item_completed") return;
	for (const [path, change] of Object.entries<any>(entity.attributes.changes ?? {})) {
		if (!path || !["add", "delete", "update"].includes(change?.type)) continue;
		const move = change.type === "update" ? string(change.move_path) : undefined;
		const artifact = move ?? path;
		const id = entity.id + ":" + path;
		const operation = move ? "move" : change.type === "add" ? "create" : change.type === "delete" ? "delete" : "modify";
		const kind = move ? "file.move" : change.type === "add" ? "file.write" : change.type === "delete" ? "file.delete" : "file.edit";
		const targets: IResourceTarget[] = [{ kind: "file", value: artifact, artifact, basis: "observed" }];
		if (move) targets.unshift({ kind: "file", value: path, artifact: path, basis: "observed" });

		// 多文件更改各自保留块级证据，与修订表使用同一 JSON Pointer
		const pointer = "/payload/item/changes/" + path.replace(/~/g, "~0").replace(/\//g, "~1");
		const { raw: _raw, ...location } = entity.evidence[0]!;
		const index = entity.evidence.push({ ...location, pointer }) - 1;
		const key = entity.keys?.[0];
		record.facts.push({ id, role: "effect", artifact, change: operation, previousArtifact: move ? path : undefined,
			evidence: [index], at: clock(entity.end ?? record.time), action: { kind, targets, nativeName: "FileChange" },
			identity: { namespace: "codex.record", scope: key?.scope ?? record.scope.segment, value: JSON.stringify([key?.value ?? location.line, path]) } });
		record.links.push(link(id, id, "materializes", "item.changes"));
		if (request) record.links.push(link(request, id, "produces", "item.call_id"));
	}
}

/** 同一作用域和原生键对应的全部声明，存在两个独立记录时不能选取第一个 */
type TIndex = Map<string, IDecodedEntity | null>;

/**
 * 收齐候选并保留冲突，重复执行阶段允许使用同一执行 ID
 * @param index 当前类别的候选表
 * @param key 作用域内的关联键
 * @param entity 原始记录
 */
function unique(index: TIndex, key: string, entity: IDecodedEntity) {
	const prior = index.get(key);
	if (prior === undefined) index.set(key, entity);
	else if (prior?.kind !== "command" || !prior.keys?.[0] || prior.keys[0].value !== entity.keys?.[0]?.value) index.set(key, null);
}

/**
 * 句柄可用十进制文本或数字表示，拒绝不可精确表示的数值
 * @param value 协议字段 session_id 或 process_id
 */
function handle(value: unknown) {
	return typeof value === "string" && /^\d+$/.test(value) || typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined;
}

/**
 * 在整条线程交付前核对直接引用和进程代际，避免批次边界改变配对
 * @param trace 线程的两遍解析结果
 * @param owners 通过同协议、同轮且唯一的调用键确认的结果归属
 * @param signal 入口的取消信号
 */
export function prepare(trace: Required<IDecodedTraceBatch>, owners: Map<IDecodedEntity, IDecodedEntity>, signal: AbortSignal) {
	const calls: TIndex = new Map();
	const native: TIndex = new Map();
	const itemTurns = new Map<string, string | null>();
	const launches: TIndex = new Map();
	const runs: TIndex = new Map();
	const byCall: TIndex = new Map();
	const requests = new Map<IDecodedEntity, TFactOf<"invocation">>();
	const responses = new Map<IDecodedEntity, IDecodedEntity[]>();

	// 调用键按原始线程与轮次核验，命令项的独立 ID 永不替代调用键
	for (const row of trace.entities) {
		signal.throwIfAborted();
		const record = records.get(row)!;
		const { scope } = record;
		const fields = row.attributes;
		const call = string(fields?.callId);
		const key = JSON.stringify([scope.stream, scope.turn, call]);
		if (row.kind === "tool") {
			if (call && scope.turn) {
				unique(calls, key, row);
				unique(native, JSON.stringify([scope.stream, call]), row);
			}
			const fact = invocation(row);
			requests.set(row, fact);
			record.facts.push(fact);
		} else if (row.kind === "command" || row.kind === "codex.execution") {
			// 已拒绝且没有实际进程退出证据的条目只表明授权决定，不能据此新增运行尝试
			if (row.outcome === "denied" && !Number.isSafeInteger(fields?.exitCode)) continue;
			const fact = execution(row);
			fact.identity = row.keys?.[0] ?? fact.identity;
			if (row.keys?.[0] && scope.turn) {
				const item = JSON.stringify([scope.stream, row.keys[0].value]);
				const turn = itemTurns.get(item);
				itemTurns.set(item, turn === undefined || turn === scope.turn ? scope.turn : null);
			}
			record.facts.push(fact);
			if (row.kind !== "command") continue;
			if (call && scope.turn) unique(byCall, key, row);
			const process = handle(fields?.handle);
			if (process) unique(runs, JSON.stringify([scope.stream, process]), row);
		} else if (row.kind === "tool.result") {
			const owner = owners.get(row)!;
			const request = requests.get(owner);
			const result = receipt(row, request);
			record.facts.push(result.fact);
			if (!request) continue;
			record.links.push(link(row.id, owner.id, "respondsTo", "response_item.call_id"));
			const replies = responses.get(owner) ?? [];
			replies.push(row);
			responses.set(owner, replies);
			if (request.mode === "submit" && result.handle) unique(launches, JSON.stringify([scope.stream, result.handle]), owner);
		}
	}

	// 一个句柄在完整流内只能对应一个启动和至多一个进程身份，已关闭或重复的句柄不再归组
	const active = new Map<string, IDecodedEntity>();
	const pending = new Map<IDecodedEntity, string>();
	for (const row of trace.entities) {
		signal.throwIfAborted();
		const record = records.get(row)!;
		const { scope } = record;
		const fields = row.attributes;
		const call = string(fields?.callId);
		const key = JSON.stringify([scope.stream, scope.turn, call]);
		const declared = calls.get(key);
		const direct = declared && declared.sequence < row.sequence && owners.get(declared) === owners.get(row) ? declared : undefined;
		if (["file", "command", "codex.execution"].includes(row.kind) && row.outcome === "denied" && !record.facts.length) {
			if (direct) requests.get(direct)!.decision = "denied";
		} else if (row.kind === "file") {
			effects(row, record, direct?.id);
		} else if (row.kind === "command" || row.kind === "codex.execution") {
			// 执行条目标识在多轮复用时，仅在该原始轮次内合并开始和完成阶段
			const item = row.keys?.[0];
			if (item && itemTurns.get(JSON.stringify([scope.stream, item.value])) === null) {
				record.facts[0]!.identity = { ...item, scope: JSON.stringify([scope.stream, scope.turn]) };
			}
			if (direct) record.links.push(link(row.id, direct.id, "executes", "item.call_id"));
		} else if (row.kind === "tool.result") {
			const owner = owners.get(row)!;
			const fact = record.facts[0] as TFactOf<"receipt">;
			const request = requests.get(owner);
			if (!request || !call || declared !== owner || responses.get(owner)?.length !== 1) continue;

			// 仅为同流、同轮、同协议、单请求单交付的回执建立原始身份
			// 复制前缀据此指回原交付，多回执或重复键仍保留各物理行
			fact.identity = { namespace: "codex.receipt", scope: JSON.stringify([scope.stream, scope.turn, fields?.protocol]), value: call };
			const controlled = pending.get(owner);
			if (controlled && fact.result?.exitCode !== undefined) {
				const run = runs.get(controlled);
				if (run) record.links.push(link(row.id, run.id, "reports", "process_id"));
				active.delete(controlled);
			}
			if (request.action?.nativeName !== "exec_command") continue;
			const process = envelope("exec_command", fields?.output)?.handle;
			const processKey = JSON.stringify([scope.stream, process]);
			const run = process ? runs.get(processKey) : byCall.get(key);
			if (process && (launches.get(processKey) !== owner || run === null)) continue;
			if (run && (run.attributes?.callId && run.attributes.callId !== call || run.sequence <= owner.sequence)) continue;
			if (process) active.set(processKey, owner);
			if (!run) continue;
			if (!run.attributes?.callId) record.links.push(link(run.id, owner.id, "executes", "process_id"));
			if (fact.result?.exitCode !== undefined) record.links.push(link(row.id, run.id, "reports", "item.call_id"));
		} else if (row.kind === "tool") {
			const request = requests.get(row)!;
			if (declared === row && row.keys?.[0]) {
				const uniqueInStream = native.get(JSON.stringify([scope.stream, call])) === row;
				request.identity = uniqueInStream ? row.keys[0] : { ...row.keys[0], scope: JSON.stringify([scope.stream, scope.turn]) };
			}
			const retry = string(fields?.retryOf);
			const prior = retry && calls.get(JSON.stringify([scope.stream, scope.turn, retry]));
			if (prior && prior.sequence < row.sequence) record.links.push(link(row.id, prior.id, "retries", "retry_of"));
			if (request.mode === "submit") continue;
			const process = handle((fields?.input as any)?.session_id);
			const processKey = JSON.stringify([scope.stream, process]);
			const launch = active.get(processKey);
			if (!launch || declared !== row) continue;
			const run = runs.get(processKey);
			const replies = responses.get(row) ?? [];
			if (replies.some(reply => {
				const current = envelope("write_stdin", reply.attributes?.output)?.handle;
				return current && current !== process;
			})) continue;
			record.links.push(link(row.id, run?.id ?? launch.id, "continues", "session_id"));
			pending.set(row, processKey);
		}
	}
}

/**
 * 按真实原始流交付结构化事实，消息与辅助记录保持独立的语义类别
 * @param _entry 所选物理日志入口，记录归属已在核验各物理段时确定
 */
export function semantics(_entry: IEntryPoint): TSemanticMapper {
	return (source, batch) => {
		for (const [i, entity] of source.entities.entries()) {
			const row = batch.entities[i]!;
			const record = records.get(entity)!;
			row.scope = record.scope;
			if (record.scope.history === "inherited") {
				row.scope.origin = record.facts[0]?.identity ?? entity.keys?.[0] ?? base(entity).identity;
			}
			if (record.scope.history === "superseded") {
				/**
				 * 隔离回退后可能复用的轮次和原生键，保留原值及其原始生效范围
				 * @param key 旧物理段中的调用、执行、回执或文件身份
				 */
				const retired = (key: ICorrelationKey) => ({ ...key, scope: JSON.stringify(["superseded", record.scope.segment, key.scope]) });
				if (row.keys) row.keys = row.keys.map(retired);
				for (const fact of record.facts) if (fact.identity) fact.identity = retired(fact.identity);
			}
			if (record.facts.length) row.facts = record.facts;
			batch.relations.push(...record.links);

			// 请求端不携带回执内容，原输出只在回执端参与语义搜索
			if (row.kind === "tool" && row.attributes) {
				const { output: _output, ...rest } = row.attributes;
				row.attributes = rest;
				row.evidence = row.evidence.slice(0, 1);
			}
			if (row.kind === "message.user") row.message = { speaker: "user", stage: record.delegated ? "delegatedInput" : "input" };
			if (row.kind === "message.assistant") {
				const phase = row.attributes?.phase;
				row.message = { speaker: "assistant", stage: phase === "final_answer" ? "final"
					: phase === "commentary" || phase === "partial_answer" ? "progress" : "unknown" };
			}

			// 仅收拢已核实的计量、配置和重复边界，工具声明、项目说明、状态更新与未知记录均可直接检查
			const sourceType = row.attributes?.sourceType;
			if (row.kind === "codex.record" && sourceType === "session_meta" || row.kind === "codex.compactionNotice") row.auxiliary = "boundary";
			else if (row.kind === "context" && (sourceType === "token_count" || sourceType === "turn_context")
				|| row.kind === "model") row.auxiliary = "metadata";
		}
	};
}
