import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ContractError, definePlugin,
	type IEntity, type IEvidenceRef, type ILink, type IMeasurement, type ITraceBatch, type TFact, type TRef,
} from "@agent-insights/sdk";
import { TraceStage, validateAnalysis, validateEntry, validateSessions } from "./staging.js";

// 只使用当前 SDK 的合成数据，不把应用或产品的内建 ID 作为通过校验的条件
const plugin = definePlugin({
	id: "sample", version: "2.0.0", name: "Sample", apiVersion: 2,
	provides: ["sample.request"], consumes: ["other.job"],
	messages: {
		source: { defaultMessage: "Read logs", context: "source", args: {} },
		count: { defaultMessage: "Read {count}", context: "activity", args: { count: "integer" } },
	},
	roots: [{ id: "logs", required: false, purpose: { key: "source" } }],
	analyze: async function* () {},
});

const evidence: IEvidenceRef = { root: "logs", path: "session/run.jsonl", resourceVersion: "v1", line: 1, offset: 0, block: 0, pointer: "/items/0" };
const key = { namespace: "sample.request", scope: "job-1", value: "source-1" };
const measurement: IMeasurement = {
	id: "r1", metric: "plugin.sample.count", unit: "token", value: 0, mode: "delta", subject: "row", scope: "job-1", sourceOrder: 0,
};

/**
 * 为多个事实复用同一原生证据位置，允许同一记录拥有不同角色
 * @param facts 按声明顺序附加的事实
 */
function entity(...facts: TFact[]): IEntity {
	return {
		id: "row", sequence: 0, type: "event", kind: "sample", scope: { stream: "main", segment: "part-1", history: "current" },
		evidence: [{ ...evidence }], facts,
	};
}

/**
 * 构造一次控制请求，可在关系验证中单独声明多次相同原生键
 * @param id 当前批次中待登记的本地事实 ID
 */
function request(id = "call"): TFact {
	return { id, role: "invocation", identity: key, mode: "poll", response: { channel: "tool", coverage: "observable" }, evidence: [0] };
}

/**
 * 创建分片或内联回执，明确结果由本通道交付
 * @param id 回执的本地 ID
 */
function receipt(id: string): TFact {
	return { id, role: "receipt", channel: "tool", stage: "completed", finalForRequest: true, evidence: [0],
		result: { outcome: "success", exitCode: 0, output: "", summaries: [{ primary: true, message: { key: "count", args: { count: 0 } } }] } };
}

/**
 * 构造本地端点，端点所属类型决定其身份查找范围
 * @param id 端点的局部 ID
 * @param type 端点类型
 */
function ref(id: string, type: TRef["type"] = "fact"): TRef {
	return { type, id };
}

/**
 * 生成可追溯的直接关系，端点可以在后续批次声明
 * @param kind 标准关系名
 * @param from 起点
 * @param to 终点
 */
function link(kind: ILink["kind"], from: TRef, to: TRef): ILink {
	return { kind, from, to, confidence: "confirmed", basis: "nativeReference", evidence: [evidence] };
}

/**
 * 同时检查错误码和失败后不可部分发布的约束
 * @param data 有意违约的合成批次
 * @param code 预期宿主规则码
 */
function reject(data: ITraceBatch, code: string) {
	const stage = new TraceStage(plugin, new AbortController().signal);
	stage.append({ entities: [{ ...entity(), id: "accepted" }] });
	assert.throws(() => {
		stage.append(data);
		stage.finish();
	}, { name: "ContractError", code });
	assert.throws(() => stage.finish(), { code: "stage.closed" });
}

test("暂存允许跨批次前向引用、同名异类 ID，保留未决原生引用与各自证据", () => {
	const inspected: IEvidenceRef[] = [];
	const stage = new TraceStage(plugin, new AbortController().signal, item => { inspected.push(item); });
	stage.append({
		relations: [
			link("executes", ref("job"), ref("row")), link("respondsTo", ref("reply"), ref("row")),
			link("reports", ref("reply"), ref("job")), link("produces", ref("job"), ref("change")),
			link("materializes", ref("change"), ref("row", "revision")),
		],
		references: [{
			kind: "observes", from: ref("card"), targetRole: "execution", key: { ...key, namespace: "other.job" },
			basis: "nativeReference", confidence: "inferred", evidence: [evidence],
		}],
		revisions: [{ id: "row", kind: "change", entity: "row", artifact: "row", before: "", after: "new", evidence: [evidence] }],
		measurements: [{ ...measurement, evidence: [evidence] }],
		diagnostics: [{ code: "sample.notice", message: { key: "source" }, entity: "row", evidence: [evidence] }],
	});

	// 同一载体附带内联结果与多个角色，不制造合并后的操作或新增的执行尝试
	const item = entity(request("row"), {
		id: "job", role: "execution", unit: "command", lifecycle: "ended", evidence: [0],
		start: { clock: "unix", ms: 0 }, end: { clock: "worker", ms: 1 },
		action: { kind: "command.run", command: { raw: "demo" }, targets: [
			{ kind: "file", value: "demo.ts", basis: "static", artifact: "row", range: { firstLine: 1, lineCount: 0 } },
		] },
	}, receipt("reply"), {
		id: "change", role: "effect", change: "modify", artifact: "row", evidence: [0],
	}, { id: "card", role: "observation", observer: "host", progress: "complete", evidence: [0] });
	item.actor = "row";
	stage.append({ entities: [item] });
	stage.append({ actors: [{ id: "row", name: "Worker" }], artifacts: [{ id: "row", path: "demo.ts" }] });

	// 插件可在交付后复用对象，已暂存的字段和原生键必须与交付时相同
	item.facts!.length = 0;
	item.scope.stream = "reused";
	const trace = stage.finish();
	assert.equal(inspected.length, 10);
	assert.equal(trace.entities[0]!.scope.stream, "main");
	assert.deepEqual(trace.entities[0]!.facts!.map(fact => fact.id), ["row", "job", "reply", "change", "card"]);
	assert.equal(trace.relations.length, 5);
	assert.equal(trace.references[0]?.confidence, "inferred");
	assert.equal(trace.revisions[0]?.before, "");
	assert.equal(trace.measurements[0]?.value, 0);
	assert.throws(() => stage.finish(), { code: "stage.closed" });
	assert.throws(() => stage.append({}), { code: "stage.closed" });
	stage.close();
});

test("迟到同名本地对象使整个尝试失效，原生键碰撞保留给后续关联", () => {
	const trace = new TraceStage(plugin, new AbortController().signal);
	trace.append({ entities: [entity(request(), request("copy"))] });
	assert.equal(trace.finish().entities[0]?.facts?.length, 2);

	reject({ entities: [{ ...entity(), id: "accepted" }] }, "stage.duplicateId");
	reject({ entities: [entity(request("same"), receipt("same"))] }, "stage.duplicateId");
	reject({ measurements: [measurement, measurement], entities: [entity()] }, "stage.duplicateId");
	reject({ entities: [entity(request())], relations: [link("contains", ref("call", "actor"), ref("call"))] }, "stage.danglingRef");
	reject({ entities: [{ ...entity(), actor: "unknown" }] }, "stage.danglingRef");
	reject({ revisions: [{ id: "r", kind: "baseline", entity: "row", artifact: "missing" }] }, "stage.danglingRef");
	reject({ entities: [entity({ id: "write", role: "effect", change: "modify", artifact: "missing", evidence: [0] })] }, "stage.danglingRef");
});

test("暂存检测真实边界和证据下标，拒绝未声明的根、过期版本与非法路径", () => {
	for (const invalid of [{ path: "../source" }, { path: "D:/demo" }, { root: "unbound" }, { line: 0 },
		{ offset: -1 }, { block: -1 }, { pointer: "/a~b" }, { resourceVersion: "" }, { unknown: "extra" }]) {
		reject({ entities: [{ ...entity(), evidence: [{ ...evidence, ...invalid }] }] }, "stage.invalidEvidence");
	}
	for (const indices of [[], [-1], [0, 1], [0.5]]) {
		reject({ entities: [entity({ ...request(), evidence: indices })] }, "stage.invalidEvidence");
	}
	const stage = new TraceStage(plugin, new AbortController().signal, item => {
		if (item.resourceVersion !== "v2") throw new ContractError("resource.changed");
	});
	assert.throws(() => stage.append({ entities: [entity()] }), { code: "resource.changed" });
	assert.throws(() => stage.finish(), { code: "stage.closed" });
});

test("已确认关系校验方向和无环归属，直接目标的唯一性留待身份归并", () => {
	const entities = [entity(request("a"), request("b"), receipt("r"))];
	const response = link("respondsTo", ref("r"), ref("a"));
	const alternative = link("respondsTo", ref("r"), ref("b"));
	const forward = link("contains", ref("a"), ref("b"));
	const backward = link("contains", ref("b"), ref("a"));
	reject({ entities, relations: [link("respondsTo", ref("a"), ref("r"))] }, "stage.invalidRelation");
	reject({ entities, relations: [link("sameAs", ref("a"), ref("r"))] }, "stage.invalidRelation");
	const aliases = new TraceStage(plugin, new AbortController().signal);
	aliases.append({ entities, relations: [response, alternative] });
	assert.equal(aliases.finish().relations.length, 2);
	reject({ entities, relations: [forward, backward] }, "stage.cycle");
	reject({ entities, relations: [forward, backward].map(edge => ({ ...edge, kind: "continues" })) }, "stage.cycle");
	reject({ entities, references: [{
		from: ref("r"), kind: "respondsTo", basis: "raw", targetRole: "invocation",
		key: { ...key, namespace: "unregistered" }, confidence: "confirmed",
	}] }, "stage.undeclaredNamespace");

	// 推断候选可保留多个，不能据此拒绝唯一的确认响应或制造确认循环
	const stage = new TraceStage(plugin, new AbortController().signal);
	stage.append({ entities, relations: [forward, response, { ...alternative, confidence: "inferred" }, { ...backward, confidence: "inferred" }] });
	assert.equal(stage.finish().relations.length, 4);
});

test("插件批次严格保留纯数据、角色边界、动作路径范围与唯一主结果", () => {
	const cycle: Record<string, unknown> = {};
	cycle.parent = cycle;
	reject({ entities: [{ ...entity(), attributes: cycle }] }, "serialization.cycle");
	for (const value of [new Date(0), () => 1, Infinity, undefined]) {
		reject({ entities: [{ ...entity(), attributes: { value } }] }, "serialization.value");
	}
	reject({ hidden: [] } as ITraceBatch, "stage.invalidBatch");
	reject({ entities: [entity({ ...request(), role: "proposal" } as TFact)] }, "stage.invalidFact");
	reject({ entities: [entity({ ...request(), action: { kind: "plugin.other.action" } })] }, "stage.invalidAction");
	reject({ entities: [entity({ ...request(), action: { kind: "file.read", targets: [
		{ kind: "file", value: "file.ts", basis: "hint", range: { firstLine: 0 } },
	] } })] }, "stage.invalidRange");
	const phrase = { primary: true, message: { key: "source" } };
	reject({ entities: [entity({
		role: "receipt", id: "result", evidence: [0], channel: "control", stage: "completed",
		result: { outcome: "denied", summaries: [phrase, phrase] },
	})] }, "stage.duplicatePrimary");
});

test("目录先核对入口作用域和可译参数，拒绝选择未知根或不存在的入口", () => {
	const row = {
		id: "s", label: { raw: "demo" }, preferred: "entry", entries: [{ id: "entry", resource: "run.jsonl", root: "logs" }],
		notice: { message: { key: "count", args: { count: 0 } } },
	};
	validateSessions(plugin, [row, { ...row, id: "two" }]);
	validateEntry(plugin, row.entries[0]!);
	assert.throws(() => validateEntry(plugin, { id: "entry", resource: "../log.jsonl" }), { code: "stage.invalidEntry" });
	assert.throws(() => validateEntry(plugin, { id: "entry", data: { hidden: () => null } }), { code: "serialization.value" });
	assert.throws(() => validateSessions(plugin, [row, row]), { code: "stage.duplicateId" });
	assert.throws(() => validateSessions(plugin, [{ ...row, preferred: "elsewhere" }]), { code: "stage.invalidEntry" });
	assert.throws(() => validateSessions(plugin, [{ ...row, entries: [{ id: "entry", root: "unknown" }] }]), { code: "stage.invalidEntry" });
	assert.throws(() => validateSessions(plugin, [{ ...row, label: { message: { key: "count" } } }]), { code: "message.arguments" });
});

test("独立分析器不能修改核心追踪、借用命名空间、重复读数或引用其他入口", () => {
	const subjects = new Set(["row"]);
	const issue = { code: "plugin.sample.notice", message: { key: "source" }, entity: "row" };
	validateAnalysis(plugin, { measurements: [measurement], diagnostics: [issue] }, subjects);

	// 仅在宿主持有完整证据并执行核对时允许借用来源的根和消息目录
	const external = { ...evidence, root: "external", label: { message: { key: "external" } } };
	const attached = { diagnostics: [{ ...issue, evidence: [external] }] };
	assert.throws(() => validateAnalysis(plugin, attached, subjects), { code: "stage.invalidEvidence" });
	const verified: IEvidenceRef[] = [];
	validateAnalysis(plugin, attached, subjects, ref => { verified.push(ref); });
	assert.deepEqual(verified, [external]);

	// 附加读数或诊断不允许夹带新的来源对象和未声明的扩展字段
	const invalid: ITraceBatch = { entities: [entity()], measurements: [measurement] };
	assert.throws(() => validateAnalysis(plugin, invalid, subjects), { code: "stage.invalidBatch" });
	const injected = { ...measurement, entities: [entity()] };
	const undeclared = { ...issue, messageRef: "unregistered" };
	assert.throws(() => validateAnalysis(plugin, { measurements: [injected] }, subjects), { code: "stage.invalidMeasurement" });
	assert.throws(() => validateAnalysis(plugin, { diagnostics: [undeclared] }, subjects), { code: "stage.invalidDiagnostic" });
	assert.throws(() => validateAnalysis(plugin, { measurements: [measurement, measurement] }, subjects), { code: "stage.duplicateId" });
	assert.throws(() => validateAnalysis(plugin, { measurements: [measurement] }, new Set()), { code: "stage.danglingRef" });
	assert.throws(() => validateAnalysis(plugin, { diagnostics: [{ ...issue, code: "plugin.other.notice" }] }, subjects), { code: "stage.analysisScope" });
	assert.throws(() => validateAnalysis(plugin, { measurements: [{ ...measurement, metric: "core.count" }] }, subjects), { code: "stage.analysisScope" });
});

test("取消、提前关闭和收尾时的错误都不能返回已暂存的部分记录", () => {
	for (const cancel of ["before", "during", "finish"]) {
		const controller = new AbortController();
		const stage = new TraceStage(plugin, controller.signal, () => {
			if (cancel === "during") controller.abort();
		});
		assert.throws(() => {
			if (cancel === "before") controller.abort();
			stage.append({ entities: [entity()] });
			if (cancel === "finish") controller.abort();
			stage.finish();
		}, { name: "AbortError" });
	}
	const stage = new TraceStage(plugin, new AbortController().signal);
	stage.append({ entities: [entity()] });
	stage.close();
	assert.throws(() => stage.finish(), { code: "stage.closed" });
});

test("拒绝夹带公开目录和实体协议以外的字段", () => {
	const withOperations = { ...entity(), operations: [] };
	reject({ entities: [withOperations] }, "stage.invalidEntity");
	const extra = { id: "s", label: { raw: "demo" }, entries: [], path: "private" };
	assert.throws(() => validateSessions(plugin, [extra]), { code: "stage.invalidSession" });
});

test("标准关系逐项核对端点方向、回执通道与插件命名空间", () => {
	const facts: TFact[] = [
		request("request"), request("prior"), receipt("reply"),
		{ id: "model", role: "receipt", channel: "model", stage: "completed", finalForRequest: true, evidence: [0] },
		{ id: "proposal", role: "proposal", modelResponse: "observable", evidence: [0] },
		{ id: "job", role: "execution", unit: "command", lifecycle: "started", evidence: [0] },
		{ id: "card", role: "observation", observer: "host", progress: "pending", evidence: [0] },
		{ id: "edit", role: "effect", change: "modify", artifact: "file", evidence: [0] },
	];
	const data: ITraceBatch = { entities: [entity(...facts)], artifacts: [{ id: "file", path: "demo.ts" }],
		revisions: [{ id: "version", kind: "change", entity: "row", artifact: "file", evidence: [evidence] }] };

	// 每次只验证一条边，避免重试、续接与同一身份的判定互相影响
	for (const edge of [
		link("submittedAs", ref("proposal"), ref("request")), link("executes", ref("job"), ref("request")),
		link("respondsTo", ref("reply"), ref("request")), link("respondsTo", ref("model"), ref("proposal")),
		link("reports", ref("reply"), ref("job")), link("observes", ref("card"), ref("job")),
		link("produces", ref("request"), ref("edit")), link("materializes", ref("edit"), ref("version", "revision")),
		link("delegates", ref("request"), ref("job")), link("contains", ref("row", "entity"), ref("job")),
		link("continues", ref("request"), ref("prior")), link("retries", ref("request"), ref("prior")),
		link("sameAs", ref("request"), ref("prior")), link("plugin.sample.detail", ref("card"), ref("job")),
	]) {
		const stage = new TraceStage(plugin, new AbortController().signal);
		stage.append({ ...data, relations: [edge] });
		assert.equal(stage.finish().relations[0]?.kind, edge.kind);
	}

	for (const edge of [link("respondsTo", ref("reply"), ref("proposal")), link("submittedAs", ref("request"), ref("proposal")),
		link("executes", ref("request"), ref("job")), link("reports", ref("job"), ref("reply")),
		link("observes", ref("job"), ref("card")), link("produces", ref("edit"), ref("request")),
		link("materializes", ref("version", "revision"), ref("edit")), link("plugin.other.detail", ref("card"), ref("job"))]) {
		reject({ ...data, relations: [edge] }, "stage.invalidRelation");
	}
});
