import { copyBatch, type TBindings } from "../sdk/validation/serializable.js";
import {
	ContractError, validateMessageRef, validatePlugin, validateSerializable,
	type IAction, type IAnalysisBatch, type ICorrelationKey, type IEntity, type IEntryPoint, type IEvidenceRef,
	type IKeyReference, type ILink, type IPlugin, type IResult, type ISessionDescriptor, type ITime,
	type ITraceBatch, type TDisplayText, type TFact, type TRef,
} from "@agent-insights/sdk";

/** 仅在入口收尾校验全部通过后才能交给发布器的完整追踪 */
export type TStagedTrace = Required<ITraceBatch>;

/** 宿主根据实际打开的根、资源版本及读取边界再次核验证据 */
type TVerifyEvidence = (ref: IEvidenceRef) => void;

const collections = ["actors", "entities", "relations", "references", "artifacts", "revisions", "measurements", "diagnostics"] as const;
const analysisCollections = ["measurements", "diagnostics"] as const;
const sessionFields = ["id", "label", "entries", "preferred", "workspace", "client", "updatedAt", "archived", "parent", "diagnostic",
	"keys", "origin", "originKeys", "notice"];
const entryFields = ["id", "label", "root", "resource", "data"];
const entityFields = ["id", "type", "kind", "sequence", "actor", "start", "end", "clock", "duration", "phase", "text", "attributes",
	"keys", "scope", "label", "message", "auxiliary", "facts", "evidence", "annotations", "status"];
const evidenceFields = ["root", "path", "resourceVersion", "line", "offset", "block", "pointer", "logicalPointer", "label", "raw", "projected", "masked"];
const measurementFields = ["id", "metric", "subject", "value", "unit", "mode", "scope", "deduplicationKey", "sourceOrder", "at", "evidence"];
const diagnosticFields = ["code", "message", "entity", "severity", "candidates", "evidence"];
const roles = ["proposal", "invocation", "execution", "observation", "receipt", "effect"] as const;
const coverage = ["observable", "unavailable", "unknown"];
const actions = ["file.read", "file.write", "file.edit", "file.delete", "file.move", "file.list", "file.search", "text.search",
	"command.run", "agent.delegate", "web.search", "web.fetch", "tool.call"];

/**
 * 将校验失败限定为稳定规则码，错误参数中不包含插件给出的路径、ID 或原文
 * @param valid 当前约束是否成立
 * @param rule 失败时使用的规则名
 */
function check(valid: unknown, rule: string): asserts valid {
	if (!valid) throw new ContractError("stage." + rule);
}

/**
 * 给当前集合的契约错误附加可复核的零基位置
 * @param name 宿主指定的集合名
 * @param rows 当前集合，未提供时不校验
 * @param validate 每条记录的校验步骤
 */
function inspect<T>(name: string, rows: readonly T[] | undefined, validate: (value: T) => void) {
	if (!rows) return;
	for (const [index, row] of rows.entries()) {
		try {
			check(record(row), "invalidRecord");
			validate(row);
		} catch (error) {
			if (!(error instanceof ContractError)) throw error;
			throw new ContractError(error.code, { ...error.args, collection: name, index });
		}
	}
}

/**
 * 检查值是否是对象记录，避免把空值、字符串或数组误当成插件字段集合
 * @param value 待检查的数据
 */
function record(value: unknown): boolean {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 验证标识、命名空间和枚举之外的必填非空文本
 * @param value 未经信任的输入
 */
function identifier(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * 检查可选字符串，允许空文件、空输出和空输入
 * @param fields 同一条记录中可缺省的字符串
 */
function strings(...fields: unknown[]) {
	return fields.every(value => value === undefined || typeof value === "string");
}

/**
 * 仅接受独立的安全整数，不允许对字符串或小数隐式取整
 * @param value 原始位置或序号
 * @param minimum 最小合法值
 */
function position(value: number, minimum = 0) {
	return Number.isSafeInteger(value) && value >= minimum;
}

/**
 * 登记某一类对象的入口内身份，不合并同名的不同类型端点
 * @param ids 当前类型已登记的身份
 * @param id 本地 ID
 */
function register(ids: Set<string>, id: string) {
	check(identifier(id), "invalidId");
	check(!ids.has(id), "duplicateId");
	ids.add(id);
}

/**
 * 检查已验证纯数据的集合白名单，禁止分析器夹带来源数据
 * @param batch 来自数据源或分析器的原始批次
 * @param allowed 当前阶段允许提交的集合
 */
function envelope(batch: ITraceBatch, allowed: readonly string[]) {
	check(record(batch), "invalidBatch");
	for (const [key, rows] of Object.entries(batch)) {
		check(allowed.includes(key) && Array.isArray(rows), "invalidBatch");
	}
}

/**
 * 检查原生键的语法和声明范围，身份只能由声明提供者发出
 * @param plugin 当前插件的清单
 * @param key 原生四元组
 * @param own 是否用作本插件事实的身份
 */
function nativeKey(plugin: IPlugin, key: ICorrelationKey, own = false) {
	check(record(key) && identifier(key.namespace) && typeof key.scope === "string" && identifier(key.value)
		&& (key.version === undefined || position(key.version, 1)), "invalidKey");
	check(plugin.provides?.includes(key.namespace) || !own && plugin.consumes?.includes(key.namespace), "undeclaredNamespace");
}

/**
 * 校验原文与应用生成文本的互斥表示
 * @param plugin 当前插件的清单
 * @param label 待展示的原文或消息引用
 */
function display(plugin: IPlugin, label: TDisplayText) {
	check(record(label) && Object.keys(label).length === 1, "invalidLabel");
	if ("raw" in label) check(typeof label.raw === "string", "invalidLabel");
	else validateMessageRef(plugin, label.message);
}

/**
 * 仅接受正斜线分隔的授权根内资源，不允许空路径段或越级读取
 * @param path 数据根内的资源相对路径
 */
function relativePath(path: string) {
	return identifier(path) && !/[\\:\0]/.test(path) && path.split("/").every(part => part && part !== "." && part !== "..");
}

/**
 * 检查证据与入口是否使用声明过的逻辑根，实际授权由读取服务核验
 * @param plugin 当前插件的清单
 * @param root 逻辑根别名，单根来源为 `default`
 */
function knownRoot(plugin: IPlugin, root: string) {
	return root === "default" || plugin.roots?.some(item => item.id === root);
}

/**
 * 校验定位格式后交由宿主核验版本和真实文件边界
 * @param plugin 当前插件的清单
 * @param refs 某一实体、关系、修订、计量或诊断声明的证据
 * @param verify 宿主提供的只读边界检查
 * @param published 是否只允许引用已发布快照中的证据，根别名由原始来源声明
 */
function evidence(plugin: IPlugin, refs: IEvidenceRef[] | undefined, verify?: TVerifyEvidence, published = false) {
	if (refs === undefined) return;
	check(Array.isArray(refs), "invalidEvidence");
	const fromSnapshot = published && verify !== undefined;
	for (const ref of refs) {
		check(record(ref) && Object.keys(ref).every(key => evidenceFields.includes(key))
			&& identifier(ref.root) && (fromSnapshot || knownRoot(plugin, ref.root))
			&& identifier(ref.resourceVersion) && relativePath(ref.path)
			&& (ref.line === undefined || position(ref.line, 1)) && (ref.offset === undefined || position(ref.offset))
			&& (ref.block === undefined || position(ref.block)) && strings(ref.raw, ref.pointer, ref.logicalPointer)
			&& (ref.label === undefined || record(ref.label))
			&& (!ref.pointer || ref.pointer.startsWith("/") && !/~(?![01])/.test(ref.pointer))
			&& (ref.masked === undefined || typeof ref.masked === "boolean")
			&& (ref.projected === undefined || typeof ref.projected === "boolean"), "invalidEvidence");

		// 已发布的证据名由原始来源定义，宿主会核对完整证据，不能改用分析器的消息目录
		if (ref.label !== undefined && !fromSnapshot) display(plugin, ref.label);
		verify?.(ref);
	}
}

/**
 * 在发现或打开时核对入口的私有数据、命名根、相对路径和可译名称
 * @param plugin 当前来源的清单
 * @param entry 插件交付或宿主从目录取出的入口
 */
export function validateEntry(plugin: IPlugin, entry: IEntryPoint) {
	validateSerializable(entry);
	check(record(entry) && Object.keys(entry).every(key => entryFields.includes(key)) && identifier(entry.id)
		&& (entry.root === undefined || knownRoot(plugin, entry.root))
		&& (entry.resource === undefined || relativePath(entry.resource))
		&& (entry.data === undefined || record(entry.data)), "invalidEntry");
	if (entry.label !== undefined) display(plugin, entry.label);
}

/**
 * 在目录可供选择前验证会话、首选入口、资源位置和消息参数
 * @param plugin 当前插件的清单
 * @param sessions 一次发现操作返回的完整目录
 */
export function validateSessions(plugin: IPlugin, sessions: ISessionDescriptor[]) {
	check(Array.isArray(sessions), "invalidSession");
	validateSerializable(sessions);
	const ids = new Set<string>();
	inspect("sessions", sessions, session => {
		register(ids, session.id);
		display(plugin, session.label);
		if (session.notice !== undefined) display(plugin, session.notice);
		check(Object.keys(session).every(key => sessionFields.includes(key))
			&& Array.isArray(session.entries) && strings(session.workspace, session.client, session.parent, session.origin)
			&& (session.archived === undefined || typeof session.archived === "boolean")
			&& (session.updatedAt === undefined || Number.isFinite(session.updatedAt))
			&& (session.diagnostic === undefined || ["session", "window", "files"].includes(session.diagnostic)), "invalidSession");
		for (const keys of [session.keys, session.originKeys]) {
			if (keys === undefined) continue;
			check(Array.isArray(keys), "invalidKey");
			for (const key of keys) nativeKey(plugin, key);
		}

		// 入口标识只要求在本会话唯一，目录诊断可以没有可打开入口
		const entries = new Set<string>();
		inspect("entries", session.entries, entry => {
			validateEntry(plugin, entry);
			register(entries, entry.id);
		});
		check(session.preferred === undefined || entries.has(session.preferred), "invalidEntry");
	});
}

/**
 * 校验保留时钟域的原始时点，禁止用另一时钟的时间戳进行隐式换算
 * @param point 可缺省的时点
 */
function time(point?: ITime) {
	if (point !== undefined) check(record(point) && Object.keys(point).every(key => key === "clock" || key === "ms")
		&& identifier(point.clock) && Number.isFinite(point.ms), "invalidTime");
}

/**
 * 判断扩展是否在当前插件自己的命名空间内
 * @param plugin 当前插件
 * @param name 声明的扩展 ID，如 `plugin.demo.lookup`
 */
function extension(plugin: IPlugin, name: string) {
	const prefix = "plugin." + plugin.id + ".";
	return identifier(name) && name.startsWith(prefix) && identifier(name.slice(prefix.length));
}

/**
 * 校验动作、原始命令、资源提示和用途归属，目标资源 ID 留待收齐所有批次核对
 * @param plugin 当前插件
 * @param action 该事实自己拥有的动作
 */
function validateAction(plugin: IPlugin, action: IAction) {
	check(record(action) && (actions.includes(action.kind) || extension(plugin, action.kind))
		&& strings(action.nativeName, action.pattern, action.glob, action.input), "invalidAction");
	const { command, script, targets, purposes } = action;
	if (command !== undefined) {
		check(record(command) && typeof command.raw === "string" && strings(command.cwd, command.shell)
			&& (command.truncated === undefined || typeof command.truncated === "boolean")
			&& (command.argv === undefined || Array.isArray(command.argv) && command.argv.every(arg => typeof arg === "string")), "invalidCommand");
		const parsed = command.analysis;
		if (parsed !== undefined) {
			check(record(parsed) && ["complete", "partial", "opaque"].includes(parsed.coverage)
				&& Array.isArray(parsed.steps) && parsed.steps.length > 0, "invalidCommand");
			let previous = 0;
			for (const [index, step] of parsed.steps.entries()) {
				check(record(step) && (index ? [";", "&&", "||", "|"].includes(step.operator) : step.operator === "")
					&& position(step.start, previous) && position(step.end, step.start) && step.end <= command.raw.length
					&& strings(step.operation, step.pattern, step.glob)
					&& (step.limit === undefined || position(step.limit))
					&& (step.rawText === undefined || typeof step.rawText === "boolean")
					&& (step.recursive === undefined || typeof step.recursive === "boolean")
					&& (step.unresolved === undefined || ["unsupported", "dynamicValue", "syntax", "size"].includes(step.unresolved))
					&& (step.kind !== undefined || step.unresolved !== undefined)
					&& Array.isArray(step.targets) && step.targets.every(target => record(target) && target.basis === "static"
						&& target.artifact === undefined), "invalidCommand");
				validateAction(plugin, { kind: step.kind ?? "command.run", targets: step.targets });
				previous = step.end;
			}
			const coverage = parsed.steps.every(step => !step.unresolved) ? "complete" : parsed.steps.some(step => step.kind) ? "partial" : "opaque";
			check(parsed.coverage === coverage, "invalidCommand");
		}
	}
	if (script !== undefined) check(record(script) && typeof script.raw === "string" && strings(script.language), "invalidScript");
	if (targets !== undefined) {
		check(Array.isArray(targets), "invalidTarget");
		for (const target of targets) {
			check(record(target) && ["file", "directory", "uri", "pattern", "other"].includes(target.kind)
				&& ["argument", "static", "hint", "observed"].includes(target.basis)
				&& identifier(target.value) && strings(target.base, target.artifact), "invalidTarget");
			const range = target.range;
			if (range !== undefined) check(record(range) && position(range.firstLine, 1)
				&& (range.lineCount === undefined || position(range.lineCount)), "invalidRange");
		}
	}
	if (purposes !== undefined) {
		check(Array.isArray(purposes) && purposes.every(item => record(item)
			&& ["agent", "user", "host", "runtime"].includes(item.source)
			&& ["description", "goal", "justification", "display"].includes(item.role)
			&& typeof item.text === "string"), "invalidPurpose");
	}
}

/**
 * 检查结果与可译汇总，主结果最多一个且不能替代明确的终态
 * @param plugin 当前插件
 * @param result 尝试、观察或回执自己的结果
 */
function validateResult(plugin: IPlugin, result: IResult) {
	check(record(result) && ["success", "failed", "cancelled", "denied", "unknown"].includes(result.outcome)
		&& (result.exitCode === undefined || Number.isSafeInteger(result.exitCode))
		&& strings(result.output, result.reasonCode, result.meaning), "invalidResult");
	if (result.summaries === undefined) return;
	check(Array.isArray(result.summaries), "invalidResult");
	let primary = false;
	for (const phrase of result.summaries) {
		check(record(phrase) && (phrase.primary === undefined || typeof phrase.primary === "boolean"), "invalidResult");
		validateMessageRef(plugin, phrase.message);
		if (!phrase.primary) continue;
		check(!primary, "duplicatePrimary");
		primary = true;
	}
}

const factFields = ["id", "identity", "evidence", "action", "at", "reported", "role"];
const roleFields: Record<TFact["role"], string[]> = {
	proposal: ["modelResponse"],
	invocation: ["mode", "response", "decision"],
	execution: ["unit", "lifecycle", "start", "end", "result"],
	observation: ["observer", "progress", "result"],
	receipt: ["channel", "stage", "finalForRequest", "part", "result"],
	effect: ["change", "artifact", "previousArtifact"],
};

/**
 * 限定各角色可声明的数据，拒绝越过实体边界的证据引用
 * @param plugin 当前插件
 * @param fact 尚未关联的单个事实
 * @param size 所属实体的证据数量
 */
function validateFact(plugin: IPlugin, fact: TFact, size: number) {
	check(record(fact) && identifier(fact.id) && roles.includes(fact.role)
		&& Object.keys(fact).every(key => factFields.includes(key) || roleFields[fact.role].includes(key)), "invalidFact");
	check(Array.isArray(fact.evidence) && fact.evidence.length > 0 && fact.evidence.every(i => position(i) && i < size), "invalidEvidence");
	if (fact.identity !== undefined) nativeKey(plugin, fact.identity, true);
	time(fact.at);
	if (fact.reported !== undefined) {
		check(Array.isArray(fact.reported) && fact.reported.every(item => record(item) && identifier(item.source)
			&& identifier(item.unit) && Number.isFinite(item.value) && item.value >= 0
			&& (item.ms === undefined || Number.isFinite(item.ms) && item.ms >= 0)), "invalidDuration");
	}
	if (fact.action !== undefined) validateAction(plugin, fact.action);
	if ("result" in fact && fact.result !== undefined) validateResult(plugin, fact.result);
	switch (fact.role) {
		case "proposal":
			check(fact.modelResponse === undefined || coverage.includes(fact.modelResponse), "invalidProposal");
			break;
		case "invocation":
			check(["submit", "poll", "input", "cancel"].includes(fact.mode) && record(fact.response)
				&& ["tool", "control"].includes(fact.response.channel) && coverage.includes(fact.response.coverage)
				&& (fact.decision === undefined || ["denied", "cancelled"].includes(fact.decision)), "invalidInvocation");
			break;
		case "execution":
			check(["command", "tool", "task", "other"].includes(fact.unit)
				&& ["started", "running", "ended", "unknown"].includes(fact.lifecycle), "invalidExecution");
			time(fact.start);
			time(fact.end);
			break;
		case "observation":
			check(identifier(fact.observer) && ["pending", "running", "complete", "unknown"].includes(fact.progress), "invalidObservation");
			break;
		case "receipt":
			check(["tool", "model", "control"].includes(fact.channel)
				&& ["accepted", "progress", "partial", "completed", "unknown"].includes(fact.stage)
				&& (fact.part === undefined || position(fact.part))
				&& (fact.finalForRequest === undefined || typeof fact.finalForRequest === "boolean"), "invalidReceipt");
			break;
		case "effect":
			check(["read", "create", "modify", "delete", "move"].includes(fact.change) && identifier(fact.artifact)
				&& (fact.previousArtifact === undefined || fact.change === "move" && identifier(fact.previousArtifact)), "invalidEffect");
	}
}

/**
 * 校验事件、跨度或观察载体，发言阶段与观察阶段分别验证
 * @param plugin 当前插件
 * @param row 一条来源活动
 * @param verify 宿主提供的证据核验
 */
function validateEntity(plugin: IPlugin, row: IEntity, verify?: TVerifyEvidence) {
	const { scope, message } = row;
	check(["event", "span", "observation"].includes(row.type) && identifier(row.kind)
		&& Number.isSafeInteger(row.sequence) && Array.isArray(row.evidence)
		&& strings(row.text, row.actor) && (row.attributes === undefined || record(row.attributes))
		&& (row.phase === undefined || ["live", "replay", "restore", "unknown"].includes(row.phase))
		&& (row.auxiliary === undefined || ["mirror", "fragment", "reminder", "boundary", "metadata"].includes(row.auxiliary))
		&& Object.keys(row).every(key => entityFields.includes(key)), "invalidEntity");
	check(record(scope) && identifier(scope.stream) && identifier(scope.segment) && strings(scope.turn)
		&& ["current", "inherited", "superseded", "unknown"].includes(scope.history), "invalidScope");
	if (scope.origin !== undefined) nativeKey(plugin, scope.origin);
	if (row.keys !== undefined) {
		check(Array.isArray(row.keys), "invalidKey");
		for (const key of row.keys) nativeKey(plugin, key);
	}
	check((row.clock === undefined || identifier(row.clock)) && [row.start, row.end, row.duration].every(n => n === undefined || Number.isFinite(n))
		&& (row.duration === undefined || row.duration >= 0), "invalidTime");
	if (row.label !== undefined) display(plugin, row.label);
	if (row.annotations !== undefined) validateResult(plugin, { outcome: "unknown", summaries: row.annotations });
	check(row.status === undefined || ["success", "failed", "cancelled", "denied", "pending", "unknown"].includes(row.status), "invalidEntity");
	if (message !== undefined) {
		check(record(message) && ["user", "assistant", "system", "other"].includes(message.speaker)
			&& ["input", "followUp", "delegatedInput", "progress", "turnEnd", "final", "unknown"].includes(message.stage), "invalidMessage");
	}
	evidence(plugin, row.evidence, verify);
	if (row.facts !== undefined) {
		check(Array.isArray(row.facts), "invalidFact");
		for (const fact of row.facts) validateFact(plugin, fact, row.evidence.length);
	}
}

/**
 * 复核计量、诊断及其归属，独立分析器仅可追加自身命名空间内的结果
 * @param plugin 报告这些读数的插件
 * @param data 来源追踪或已隔离的分析结果
 * @param entityIds 完成发布的主体 ID 集合
 * @param analyzer 是否为分析器的附加输出
 * @param verify 宿主提供的证据核验
 */
function validateReadings(plugin: IPlugin, data: IAnalysisBatch, entityIds: ReadonlySet<string>, analyzer: boolean, verify?: TVerifyEvidence) {
	const ids = new Set<string>();
	inspect("measurements", data.measurements, reading => {
		// 分析结果可能独立保存，连同单条读数中的非契约字段一起拒绝
		check(Object.keys(reading).every(key => measurementFields.includes(key)), "invalidMeasurement");
		register(ids, reading.id);
		check(entityIds.has(reading.subject), "danglingRef");
		check(identifier(reading.scope) && identifier(reading.metric) && identifier(reading.unit)
			&& Number.isFinite(reading.value) && ["delta", "gauge", "cumulative", "estimate"].includes(reading.mode)
			&& (reading.deduplicationKey === undefined || identifier(reading.deduplicationKey))
			&& (reading.sourceOrder === undefined || position(reading.sourceOrder)), "invalidMeasurement");
		if (analyzer) check(extension(plugin, reading.metric), "analysisScope");
		const metric = plugin.contributes?.metrics?.find(item => item.id === reading.metric);
		check(!metric || metric.mode === reading.mode && metric.unit === reading.unit, "invalidMeasurement");
		time(reading.at);
		evidence(plugin, reading.evidence, verify, analyzer);
	});
	inspect("diagnostics", data.diagnostics, issue => {
		check(Object.keys(issue).every(key => diagnosticFields.includes(key)), "invalidDiagnostic");
		check(issue.entity === undefined || entityIds.has(issue.entity), "danglingRef");
		check(identifier(issue.code) && (issue.severity === undefined || ["info", "warning", "error"].includes(issue.severity))
			&& (issue.candidates === undefined || Array.isArray(issue.candidates) && issue.candidates.every(identifier)), "invalidDiagnostic");
		if (analyzer) check(extension(plugin, issue.code), "analysisScope");
		validateMessageRef(plugin, issue.message);
		evidence(plugin, issue.evidence, verify, analyzer);
	});
}

/**
 * 校验分析器的增量批次或合并结果，逐批拒绝越权输出，合并后再拒绝跨批重复 ID
 * @param plugin 分析器声明
 * @param batch 只允许读数和诊断的输出
 * @param entityIds 目标快照的实体集合
 * @param verify 宿主对分析证据的额外约束
 */
export function validateAnalysis(plugin: IPlugin, batch: IAnalysisBatch, entityIds: ReadonlySet<string>, verify?: TVerifyEvidence) {
	validateSerializable(batch);
	envelope(batch, analysisCollections);
	validateReadings(plugin, batch, entityIds, true, verify);
}

/** 标准端点经本地符号表解析后的类别，事实端点细分到角色 */
type TEndpoint = Exclude<TRef["type"], "fact"> | TFact["role"];

/**
 * 校验标准关系方向及角色，外部原生键只检查声明的目标角色
 * @param plugin 当前插件
 * @param kind 标准关系或插件扩展关系
 * @param source 起点类型或事实角色
 * @param target 终点类型或事实角色
 * @param fact 起点对应的事实，用于核对响应通道与控制请求
 */
function allowed(plugin: IPlugin, kind: string, source: TEndpoint, target: TEndpoint, fact?: TFact) {
	switch (kind) {
		case "submittedAs": return source === "proposal" && target === "invocation";
		case "executes": return source === "execution" && target === "invocation";
		case "respondsTo": return fact?.role === "receipt" && (target === "invocation" || fact.channel === "model" && target === "proposal");
		case "reports": return source === "receipt" && target === "execution";
		case "observes": return source === "observation" && ["proposal", "invocation", "execution", "receipt"].includes(target);
		case "produces": return (source === "invocation" || source === "execution") && target === "effect";
		case "materializes": return source === "effect" && target === "revision";
		case "delegates": return ["entity", "invocation", "execution"].includes(source) && ["entity", "actor", "invocation", "execution"].includes(target);
		case "contains": return true;
		case "continues": return fact?.role === "invocation" && fact.mode !== "submit" && ["invocation", "execution"].includes(target);
		case "retries": return source === target && (source === "invocation" || source === "execution");
		case "sameAs": return source === target && !["actor", "artifact", "revision"].includes(source);
		default: return extension(plugin, kind);
	}
}

/**
 * 为跨类型可同名的端点生成内部图键
 * @param ref 经过格式校验的本地引用
 */
function graphId(ref: TRef) {
	return ref.type + ":" + ref.id;
}

/**
 * 用入度遍历确认边，长调用链不依赖递归栈，推断边不参与判定
 * @param links 属于同一类有向无环图的已确认关系
 */
function acyclic(links: ILink[]) {
	const children = new Map<string, string[]>();
	const degrees = new Map<string, number>();
	for (const edge of links) {
		const from = graphId(edge.from);
		const to = graphId(edge.to);
		const list = children.get(from) ?? [];
		list.push(to);
		children.set(from, list);
		if (!degrees.has(from)) degrees.set(from, 0);
		degrees.set(to, (degrees.get(to) ?? 0) + 1);
	}
	const roots = [...degrees.keys()].filter(id => degrees.get(id) === 0);
	for (const root of roots) {
		for (const child of children.get(root) ?? []) {
			const count = degrees.get(child)! - 1;
			degrees.set(child, count);
			if (count === 0) roots.push(child);
		}
	}
	check(roots.length === degrees.size, "cycle");
}

/**
 * 分别校验已确认的归属和控制延续，暂存后及身份归并后均须检查
 * @param relations 完整的本地关系或已替换为规范端点的关系
 */
export function validateRelationCycles(relations: ILink[]) {
	// 正常轮询可以同时存在相反方向的归属与延续，不把两类边混入同一张图
	const confirmed = relations.filter(edge => edge.confidence === "confirmed");
	acyclic(confirmed.filter(edge => edge.kind === "contains" || edge.kind === "delegates"));
	acyclic(confirmed.filter(edge => edge.kind === "continues"));
}

/**
 * 在所有分批对象登记后核对显式端点与角色，不按原生键猜测唯一关系
 * @param plugin 当前来源清单
 * @param trace 尚未公开的完整暂存数据
 * @param ids 各类型独立的身份集合
 * @param facts 事实 ID 到角色声明的索引
 */
function validateLinks(plugin: IPlugin, trace: TStagedTrace, ids: Record<TRef["type"], Set<string>>, facts: Map<string, TFact>) {
	const messages = new Set(trace.entities.filter(row => row.message).map(row => row.id));

	/**
	 * 先验证端点类型，再查各自作用域的本地 ID
	 * @param ref 插件明确指定的端点
	 */
	function endpoint(ref: TRef): TEndpoint {
		check(record(ref) && identifier(ref.type) && Object.hasOwn(ids, ref.type) && identifier(ref.id), "invalidRef");
		check(ids[ref.type].has(ref.id), "danglingRef");
		return ref.type === "fact" ? facts.get(ref.id)!.role : ref.type;
	}

	/**
	 * 仅为本地目标解析身份，原生目标保留声明的角色和四元组
	 * @param edge 直接关系或待核对的键引用
	 * @param target 已核实的目标类型或声明的目标角色
	 */
	function direction(edge: ILink | IKeyReference, target: TEndpoint) {
		const source = endpoint(edge.from);
		const fact = edge.from.type === "fact" ? facts.get(edge.from.id) : undefined;
		check(identifier(edge.basis) && ["confirmed", "inferred"].includes(edge.confidence)
			&& allowed(plugin, edge.kind, source, target, fact), "invalidRelation");
	}

	inspect("references", trace.references, ref => {
		check(roles.includes(ref.targetRole) && !Object.hasOwn(ref, "to"), "invalidRef");
		nativeKey(plugin, ref.key);
		direction(ref, ref.targetRole);
	});
	inspect("relations", trace.relations, edge => {
		check(!Object.hasOwn(edge, "key") && !Object.hasOwn(edge, "targetRole"), "invalidRef");
		direction(edge, endpoint(edge.to));
		if (edge.kind === "sameAs" && edge.from.type === "entity") {
			check(messages.has(edge.from.id) && messages.has(edge.to.id), "invalidRelation");
		}
	});

	// 两个本地目标可能是同一请求的不同副本，直接请求的唯一性留到身份归并后判定
	validateRelationCycles(trace.relations);
}

/** 一个入口的一次性内存暂存区，返回前不向查询端暴露任何集合 */
export class TraceStage {
	/** 通过契约校验的来源插件 */
	private readonly plugin: IPlugin;

	/** 当前还原任务的取消信号 */
	private readonly signal: AbortSignal;

	/** 宿主对证据来源的额外校验 */
	private readonly verify?: TVerifyEvidence;

	/** 入口中已经复制的各批内容，关闭或移交后清空 */
	private trace?: TStagedTrace = {
		actors: [], entities: [], relations: [], references: [], artifacts: [], revisions: [], measurements: [], diagnostics: [],
	};

	/** 各类端点独立登记，后续批次不能占用同类已有 ID */
	private readonly ids: Record<TRef["type"], Set<string>> = {
		entity: new Set(), actor: new Set(), fact: new Set(), artifact: new Set(), revision: new Set(),
	};

	/** 收尾校验角色及通道时使用的事实索引，不对原生键作去重 */
	private readonly facts = new Map<string, TFact>();

	/**
	 * 为一个入口创建全新的暂存区
	 * @param plugin 来源清单
	 * @param signal 当前任务取消信号
	 * @param verify 基于实际授权与资源版本核验证据的回调
	 */
	constructor(plugin: IPlugin, signal: AbortSignal, verify?: TVerifyEvidence) {
		validatePlugin(plugin);
		this.plugin = plugin;
		this.signal = signal;
		this.verify = verify;
	}

	/**
	 * 逐批拒绝非法结构并复制数据，允许引用尚未到达的活动、参与者和修订
	 * @param batch 插件本次交出的追踪数据，返回后允许插件复用输入对象
	 * @param retain 仅由宿主在校验后迁出副本中的长字段，不改动插件的对象
	 * @param bindings 当前解析尝试登记的长字段，普通插件测试沿用严格的纯数据校验
	 */
	append(batch: ITraceBatch, retain?: (batch: ITraceBatch) => void, bindings?: TBindings) {
		try {
			this.signal.throwIfAborted();
			check(this.trace, "closed");
			if (!bindings) validateSerializable(batch);
			const snapshot = bindings ? copyBatch(batch, bindings) : structuredClone(batch);
			envelope(snapshot, collections);

			// 先校验本批内能确定的字段和证据，出错后直接废弃整个暂存区
			inspect("actors", snapshot.actors, actor => {
				register(this.ids.actor, actor.id);
				check(identifier(actor.name) && strings(actor.role), "invalidActor");
			});
			inspect("artifacts", snapshot.artifacts, artifact => {
				register(this.ids.artifact, artifact.id);
				check(identifier(artifact.path), "invalidArtifact");
			});
			inspect("revisions", snapshot.revisions, revision => {
				register(this.ids.revision, revision.id);
				check(["baseline", "snapshot", "change"].includes(revision.kind)
					&& strings(revision.before, revision.after, revision.patch, revision.checkpoint)
					&& (revision.active === undefined || typeof revision.active === "boolean")
					&& (revision.epoch === undefined || position(revision.epoch)), "invalidRevision");
				evidence(this.plugin, revision.evidence, this.verify);
			});
			inspect("entities", snapshot.entities, row => {
				this.signal.throwIfAborted();
				register(this.ids.entity, row.id);
				validateEntity(this.plugin, row, this.verify);
				for (const fact of row.facts ?? []) {
					register(this.ids.fact, fact.id);
					this.facts.set(fact.id, fact);
				}
			});
			for (const key of ["relations", "references"] as const) {
				inspect<ILink | IKeyReference>(key, snapshot[key], row => evidence(this.plugin, row.evidence, this.verify));
			}

			retain?.(snapshot);

			// 逐项转移，避免大量记录以展开参数传入时超过调用栈限制
			for (const name of collections) {
				const destination: unknown[] = this.trace[name];
				for (const item of snapshot[name] ?? []) destination.push(item);
			}
			this.signal.throwIfAborted();
		} catch (error) {
			this.close();
			throw error;
		}
	}

	/** 核验全量对象与前向引用，只在成功时将完整数据移交发布器，重复收尾或追加均禁止 */
	finish(): TStagedTrace {
		try {
			this.signal.throwIfAborted();
			const trace = this.trace;
			check(trace, "closed");
			const { actor, artifact, entity } = this.ids;
			inspect("entities", trace.entities, row => {
				this.signal.throwIfAborted();
				check(row.actor === undefined || actor.has(row.actor), "danglingRef");
				for (const fact of row.facts ?? []) {
					if (fact.role === "effect") check(artifact.has(fact.artifact)
						&& (fact.previousArtifact === undefined || artifact.has(fact.previousArtifact)), "danglingRef");
					for (const target of fact.action?.targets ?? []) {
						check(target.artifact === undefined || artifact.has(target.artifact), "danglingRef");
					}
				}
			});
			inspect("revisions", trace.revisions, item => {
				check(artifact.has(item.artifact) && entity.has(item.entity), "danglingRef");
			});
			validateReadings(this.plugin, trace, entity, false, this.verify);
			validateLinks(this.plugin, trace, this.ids, this.facts);
			this.signal.throwIfAborted();
			return trace;
		} finally {
			this.close();
		}
	}

	/** 释放对暂存记录和本地索引的引用，允许消费方在清理路径重复调用 */
	close() {
		this.trace = undefined;
		this.facts.clear();
		for (const group of Object.values(this.ids)) group.clear();
	}
}
