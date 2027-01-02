import {
	ContractError, definePlugin, type IAction, type IEntity, type IEvidenceRef, type ILink, type IMessageRole, type ISourceProvider,
	type ITraceBatch, type TFact, type TOutcome,
} from "@agent-insights/sdk";

/** 发现入口后只读取选中的文件，绑定到该入口的根和证据版本 */
const source: ISourceProvider = {
	/**
	 * 从默认目录和已绑定的归档目录枚举会话
	 * @param ctx 插件上下文
	 */
	async *discover(ctx) {
		for (const root of [ctx, ctx.root("archive")]) {
			if (!root) continue;

			// 在已授权的根内枚举日志，仅用首批标题补充目录
			for await (const file of root.files.glob("*.log")) {
				for await (const { value } of root.jsonl(file.key)) {
					if (typeof value?.session === "string") {
						yield { ...root.session.fromFile(file), label: { raw: value.session }, workspace: "MapEditor", client: "My Agent CLI" };
					}
					break;
				}
			}
		}
	},

	/**
	 * 按任务交付完整活动，所有批次共同生成一个入口快照
	 * @param ctx 插件上下文
	 * @param entry 目录返回的入口及根别名
	 */
	async *open(ctx, entry) {
		const root = ctx.root(entry.root ?? "default");
		if (!root) throw new ContractError("root.unavailable");
		const path = await root.files.resolve(entry);
		yield { actors: [
			{ id: "main", name: "Engineering assistant", nameMessage: { key: "engineer" } },
			{ id: "review", name: "Code review", nameMessage: { key: "reviewer" }, role: "subagent" },
		] };

		// 一行可包含多个任务，行号从 1 开始，任务下标从 0 开始
		let sequence = 0;
		const files = new Set<string>();
		for await (const { value, ref } of root.jsonl(path)) {
			const tasks: unknown = value?.tasks;
			if (!Array.isArray(tasks)) throw formatError(ref, "tasks");
			for (const [index, task] of tasks.entries()) {
				ctx.signal.throwIfAborted();
				const proof = { ...ref, pointer: "/tasks/" + index };
				checkTask(task, proof);
				yield decode(task, entry.id, ++sequence, proof, files);
			}
		}
	},
};

/**
 * 把一个任务还原为一条活动，只附上原始字段能证明的事实
 * @param task 任务快照
 * @param stream 本次打开的入口 ID
 * @param sequence 从 1 开始的来源顺序
 * @param proof 当前任务在批次行内的物理证据
 * @param files 本次打开已经登记的文件路径
 */
function decode(task: ITask, stream: string, sequence: number, proof: IEvidenceRef, files: Set<string>): ITraceBatch {
	const { id, title, kind, time, until, file, text, command, uri } = task;
	const facts: TFact[] = [];
	const relations: ILink[] = [];

	// 保留产品原文和原始角色，派生字段分别进入展示属性与结构查询
	const row: IEntity = {
		id, label: { raw: title }, kind, sequence, actor: task.actor ?? "main", facts, evidence: [proof],
		scope: { stream, segment: "tasks", history: "current" },
		start: time, type: until === undefined ? "event" : "span", ...(until !== undefined && { end: until, duration: until - time }),
		...(task.message && { message: task.message }), ...(text !== undefined && { text }), ...(task.outcome && { status: task.outcome }),
		attributes: { ...(task.stage && { stage: task.stage }), ...(file && { path: file }), ...(task.model && { model: task.model }) },
	};
	const batch: ITraceBatch = { entities: [row], relations };

	// 请求、执行与回执可以出现在同一条活动上，各自需要独立的原始依据
	const at = { clock: "unix", ms: time };
	const end = until === undefined ? at : { clock: "unix", ms: until };
	const link = { confidence: "confirmed", basis: "nativeReference" } as const;

	/**
	 * 指向本入口内的事实，目标可由另一批活动提供
	 * @param id 事实标识，如提交请求的 `call:B`
	 */
	const fact = (id: string) => ({ type: "fact", id } as const);

	// ID 指向明确的原生记录，允许一个批次引用后续批次才会出现的对象
	if (task.parent) relations.push({ ...link, kind: "contains",
		from: { type: "entity", id: task.parent }, to: { type: "entity", id } });

	// submit 证明本次提交，request 指向先前已经提交的请求
	const action: IAction | undefined = command ? { kind: "command.run", command: { raw: command } } :
		uri ? { kind: "plugin.my-agent.render", targets: [{ kind: "uri", value: uri, basis: "argument" }] } : undefined;
	const request = task.submit ?? task.request;
	if (task.submit) facts.push({
		id: "call:" + task.submit, role: "invocation", mode: "submit", response: { channel: "tool", coverage: "observable" },
		at, evidence: [0], ...(action && { action }),
	});

	// 只有独立运行编号才生成执行事实，缺少请求时仍保留命令的实际执行
	const result = { outcome: task.outcome ?? "unknown", ...(text !== undefined && { output: text }) } as const;
	if (task.run) {
		const attempt = "run:" + task.run;
		facts.push({ id: attempt, role: "execution", unit: command ? "command" : "task", evidence: [0],
			lifecycle: until === undefined ? "started" : "ended", start: at, ...(until !== undefined && { end, result }),
			...(!request && action && { action }) });
		if (request) relations.push({ ...link, kind: "executes", from: fact(attempt), to: fact("call:" + request) });
	}

	// 每个分片保留独立证据，只有原生终止标记能结束请求
	if (request && task.part !== undefined) {
		const receipt = "reply:" + id;
		const final = task.final === true;
		facts.push({ id: receipt, role: "receipt", channel: "tool", at: end, evidence: [0], part: task.part,
			stage: final ? "completed" : "partial", finalForRequest: final, result });
		relations.push({ ...link, kind: "respondsTo", from: fact(receipt), to: fact("call:" + request) });
	}

	// 仅完整的文件前后版本证明修改，远端 URI 不进入本机文件读取路径
	if (file && task.before !== undefined && task.after !== undefined) {
		// 同一文件在整个入口只登记一次，每次修改都有自己的修订
		if (!files.has(file)) {
			files.add(file);
			batch.artifacts = [{ id: file, path: file }];
		}

		const revision = id + "-revision";
		const effect = "edit:" + id;
		facts.push({ id: effect, role: "effect", change: "modify", at: end, artifact: file, evidence: [0],
			action: { kind: "file.edit", targets: [{ kind: "file", value: file, artifact: file, basis: "observed" }] } });
		batch.revisions = [{ id: revision, artifact: file, entity: id, kind: "change", active: true,
			before: task.before, after: task.after, evidence: [proof] }];
		relations.push({ ...link, kind: "materializes", from: fact(effect), to: { type: "revision", id: revision } });
	}

	// 显式记录的零用量也参与计量，缺少字段时保持未知
	if (task.tokens !== undefined) batch.measurements = [{
		id: "usage:" + id, subject: id, metric: "tokens.output", scope: stream, unit: "token", mode: "delta",
		value: task.tokens, at: end, evidence: [proof],
	}];

	return batch;
}

/**
 * 报告错误字段与原始位置，不把日志正文或本机绝对路径带入错误
 * @param ref 日志行或行内的任务定位
 * @param field 不符合协议的字段名
 */
function formatError(ref: IEvidenceRef, field: string) {
	return new ContractError("source.format", {
		root: ref.root, path: ref.path, field,
		...(ref.line !== undefined && { line: ref.line }), ...(ref.pointer && { pointer: ref.pointer }),
	});
}

/**
 * 检查单个任务的必填字段和时间范围，零时刻与零耗时均合法
 * @param value 日志行中的一项任务
 * @param proof 已定位到任务下标的证据
 */
function checkTask(value: unknown, proof: IEvidenceRef): asserts value is ITask {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw formatError(proof, "task");

	// 先验证标识与展示文本，再用毫秒时点计算持续时间
	const task: Partial<ITask> = value;
	for (const field of ["id", "kind", "title"] as const) {
		const text = task[field];
		if (typeof text !== "string" || !text.trim()) throw formatError(proof, field);
	}
	if (typeof task.time !== "number" || !Number.isSafeInteger(task.time)) throw formatError(proof, "time");
	if (task.until !== undefined && (!Number.isSafeInteger(task.until) || task.until < task.time)) throw formatError(proof, "until");
}

/** 一条任务快照，来自日志行的 tasks 数组，如归档首行的第二项 */
interface ITask {
	/** 快照内的记录 ID，入口内唯一 */
	id: string;

	/** 记录类别，如 `command` */
	kind: string;

	/** 来源提供的标题 */
	title: string;

	/** 参与者 ID */
	actor?: string;

	/** 来源提供的父记录 ID */
	parent?: string;

	/** 任务时点，Unix 毫秒 */
	time: number;

	/** 来源确认的结束时点，Unix 毫秒 */
	until?: number;

	/** 记录的状态 */
	outcome?: TOutcome;

	/** 原文或输出 */
	text?: string;

	/** 业务阶段 */
	stage?: string;

	/** 发言的角色和阶段 */
	message?: IMessageRole;

	/** 模型标识 */
	model?: string;

	/** 本次生成的输出 Token 增量 */
	tokens?: number;

	/** 本批确认修改的资源路径 */
	file?: string;

	/** 修改前的原文 */
	before?: string;

	/** 修改后的原文 */
	after?: string;

	/** 命令原文，不能从标题反推 */
	command?: string;

	/** 远端任务 URI，仅用于展示和检索 */
	uri?: string;

	/** 本记录提交的请求 ID */
	submit?: string;

	/** 本记录运行或回复的请求 ID */
	request?: string;

	/** 独立运行实例 ID */
	run?: string;

	/** 回执的零基分段号 */
	part?: number;

	/** 是否为终回执 */
	final?: boolean;
}

export default definePlugin({
	id: "my-agent", name: "My Agent", version: "0.1.0", apiVersion: 2, source,
	messages: {
		archive: { defaultMessage: "Read archived task snapshots", args: {}, context: "Optional folder", translations: { zh: "读取归档任务快照" } },
		stage: { defaultMessage: "Stage", args: {}, context: "Business stage", translations: { zh: "阶段" } },
		taskStage: { defaultMessage: "Task stage", args: {}, context: "Inspector", translations: { zh: "任务阶段" } },
		tests: { defaultMessage: "Test commands", args: {}, context: "Timeline track", translations: { zh: "测试命令" } },
		outputTokens: { defaultMessage: "Output tokens", args: {}, context: "Usage", translations: { zh: "输出 Token" } },
		engineer: { defaultMessage: "Engineering assistant", args: {}, context: "Participant", translations: { zh: "工程助手" } },
		reviewer: { defaultMessage: "Code review", args: {}, context: "Participant", translations: { zh: "代码审查" } },
	},
	roots: [{ id: "archive", required: false, purpose: { key: "archive" } }],
	contributes: {
		fields: [{ id: "stage", type: "string", label: { key: "stage" }, searchable: true, sortable: true }],
		columns: [{ id: "stage", field: "stage", label: { key: "stage" } }],
		inspectors: [{ id: "details", type: "properties", label: { key: "taskStage" }, fields: ["stage"] }],
		tracks: [{ id: "tests", type: "span", kind: "command", label: { key: "tests" } }],
		metrics: [{ id: "tokens.output", label: { key: "outputTokens" }, mode: "delta", unit: "token", aggregation: "sum" }],
	},
});
