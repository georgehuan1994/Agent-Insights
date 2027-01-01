import { analyzeCommand } from "../commands.js";
import type { IPluginRoot } from "../context.js";
import type { IField } from "../contribution.js";
import type { IEvidenceRef } from "../evidence.js";
import type { ILocalizedMessage, IMessageDefinition, IMessageRef, TDisplayText } from "../localization.js";
import { definePlugin, type IPlugin, type IRootDeclaration } from "../plugin.js";
import type { IEntryPoint } from "../session.js";
import type { ITraceBatch } from "../trace.js";
import { ContractError } from "../validation/contract.js";
import type { IDecoderContext } from "./context.js";
import type { ISourceDecoder } from "./source.js";
import type { IDecodedEvidenceRef, IDecodedTraceBatch } from "./trace.js";

/** 产品在同一批原始记录上补全标准事实、作用域与显式关系的映射函数 */
export type TSemanticMapper = (source: Required<IDecodedTraceBatch>, batch: Required<ITraceBatch>) => void;

/**
 * 将解码器产生的可选值规范化为普通数据，保留布尔值、零和空字符串
 * @param value 尚未提交给宿主的解码结果
 */
function compact<T>(value: T): T {
	if (Array.isArray(value)) return value.map(compact) as T;
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
			.map(([key, item]) => [key, compact(item)])) as T;
	}
	return value;
}

/**
 * 由词典与产品声明的嵌套消息参数生成可独立分发的消息定义
 * @param decoder 产品声明与默认词典
 * @param nested 每个消息中可引用其他消息的参数名
 */
function catalog(decoder: ISourceDecoder, nested: Record<string, string[]>) {
	const messages: Record<string, IMessageDefinition> = {};
	for (const [key, translations] of Object.entries({ ...decoder.translations, verbatim: { en: "{text}", zh: "{text}" } })) {
		const defaultMessage = translations.en!;
		const args: IMessageDefinition["args"] = {};
		for (const match of defaultMessage.matchAll(/\{(\w+)\}/g)) {
			const name = match[1]!;
			args[name] = nested[key]?.includes(name) ? "message"
				: /^(count|index|start|end|line|ms)$/.test(name) ? "integer" : "raw";
		}
		messages[key] = { defaultMessage, translations, args, context: "plugin." + decoder.id + " / " + key,
			...(args.count === "integer" && { pluralBy: "count" }) };
	}
	return messages;
}

/**
 * 将产品解码器的文件服务限定在本次授权的根内，证据版本由发布时的实际读取决定
 * @param root 已绑定的只读根
 * @param signal 本次任务的取消信号
 */
function reader(root: IPluginRoot, signal: AbortSignal): IDecoderContext {
	return {
		files: { ...root.files, resolve: entry => root.files.resolve({ id: entry.id, resource: entry.resource }) },
		sqlite: root.sqlite, json: root.json, signal,

		/**
		 * 按物理行交付原始位置，产品标签由解码器另行提供
		 * @param key 当前已授权根内的文件键
		 */
		async *jsonl(key) {
			for await (const { ref, ...row } of root.jsonl(key)) {
				const { label, ...location } = ref;
				yield { ...row, ref: location };
			}
		},
		session: { fromFile: file => ({ id: file.key, title: file.name, entries: [{ id: file.key, resource: file.key }] }) },
		events: { message: input => ({ entities: [{ id: JSON.stringify([input.evidence.path, input.evidence.line, input.evidence.block]),
			sequence: input.evidence.line ?? 0, type: "event", kind: "message", title: input.role, text: input.text,
			start: input.time, evidence: [input.evidence] }] }) },
	};
}

/**
 * 为每次打开创建独立的产品映射器，保留同批记录的对象身份供协议解码器查表
 * @param decoder 产品内部的记录解码器
 * @param semantics 按入口构造的业务语义映射器
 * @param nested 各消息允许嵌套消息的参数
 * @param roots 可选的独立数据根
 */
export function defineProduct(decoder: ISourceDecoder, semantics: (entry: IEntryPoint) => TSemanticMapper,
	nested: Record<string, string[]> = {}, roots: IRootDeclaration[] = []): IPlugin {
	const { source, translations, contributes, ...manifest } = decoder;
	const messages = catalog(decoder, nested);

	/**
	 * 只携带已声明的消息数据，混合原文和翻译的参数用原文消息保留语义边界
	 * @param ref 产品生成的本地化描述
	 */
	function message(ref: ILocalizedMessage): IMessageRef {
		const args: NonNullable<IMessageRef["args"]> = {};
		for (const [name, value] of Object.entries(ref.args ?? {})) {
			const kind = messages[ref.key]?.args[name];
			if (kind === "message") args[name] = typeof value === "object" && !Array.isArray(value)
				? message(value) : { key: "verbatim", args: { text: String(value) } };
			else args[name] = kind === "raw" && typeof value === "number" ? String(value) : value;
		}
		return ref.args ? { key: ref.key, args } : { key: ref.key };
	}

	/**
	 * 将产品原文与本地化模板分开存储
	 * @param raw 原始标题或标签
	 * @param ref 插件生成的标题引用
	 */
	function label(raw: string, ref?: ILocalizedMessage): TDisplayText {
		return ref ? { message: message(ref) } : { raw };
	}

	// 所有可见贡献项都须具备可独立翻译的标签
	const declarations = Object.fromEntries(Object.entries(contributes ?? {}).map(([name, list]) => [
		name, list.map(({ title, titleMessage, ...rest }: Pick<IField, "title" | "titleMessage">) => {
			if (!titleMessage) throw new ContractError("message.reference");
			return { ...rest, label: message(titleMessage) };
		}),
	]));
	return definePlugin({
		...manifest, apiVersion: 2, messages, roots, contributes: declarations,
		source: {
			/**
			 * 分根发现入口并保留授权别名，入口资源仍是根内相对路径
			 * @param ctx 当前目录扫描的只读上下文
			 */
			async *discover(ctx) {
				for (const id of ["default", ...roots.map(item => item.id)]) {
					const root = ctx.root(id);
					if (!root) continue;
					for await (const row of source.discover(reader(root, ctx.signal))) {
						const { title, titleMessage, notice, noticeMessage, entries, ...fields } = row;
						yield compact({ ...fields, label: label(title, titleMessage), notice: notice === undefined ? undefined : label(notice, noticeMessage),
							entries: entries.map(({ title, titleMessage, ...entry }) => ({
								...entry, root: id, label: title === undefined ? undefined : label(title, titleMessage),
							})) });
					}
				}
			},

			/**
			 * 绑定指定根并按批次映射协议记录，不在两次打开之间共享事实或计量序号
			 * @param ctx 本次还原所用的只读服务
			 * @param entry 已通过宿主校验的来源入口
			 */
			async *open(ctx, entry) {
				const root = ctx.root(entry.root ?? "default");
				if (!root) throw new ContractError("root.unavailable");
				const map = semantics(entry);
				let order = 0;

				/**
				 * 将位置绑定到实际读取过的资源，禁止解码结果覆盖宿主签发的版本
				 * @param refs 产品记录上的证据位置
				 */
				function evidence(refs: IDecodedEvidenceRef[] = []): IEvidenceRef[] {
					return refs.map(({ label: caption, labelMessage, ...ref }) => ({ ...ref, ...root!.evidence(ref.path),
						label: caption === undefined ? undefined : label(caption, labelMessage) }));
				}

				const input = reader(root, ctx.signal);
				input.stage = ctx.stage;
				input.image = root.image;
				for await (const part of source.open(input, { id: entry.id, resource: entry.resource, data: entry.data })) {
					ctx.signal.throwIfAborted();
					const records: Required<IDecodedTraceBatch> = { actors: [], entities: [], artifacts: [], revisions: [], measurements: [],
						relations: [], diagnostics: [], ...part };
					const batch: Required<ITraceBatch> = {
						actors: records.actors, artifacts: records.artifacts, references: [],
						entities: records.entities.map(({ title, titleMessage, outcome, previewMessages, evidence: refs, ...row }) => ({
							...row, scope: { stream: row.actor ?? entry.id, segment: entry.id, history: "current" },
							label: label(title, titleMessage), status: outcome, evidence: evidence(refs),
						})),
						relations: records.relations.map(({ from, to, confidence, kind, evidence: refs }) => ({
							from: { type: "entity", id: from }, to: { type: "entity", id: to }, confidence,
							kind: ["contains", "delegates"].includes(kind) ? kind : "plugin." + decoder.id + ".record." + kind,
							basis: "source.record", evidence: evidence(refs),
						})),
						revisions: records.revisions.map(({ evidence: refs, ...row }) => ({ ...row, kind: "change", evidence: evidence(refs) })),
						measurements: records.measurements.map(({ evidence: refs, deduplicationKey, ...row }) => ({
							...row, id: "reading:" + ++order, sourceOrder: order, deduplicationKey: deduplicationKey || undefined,
							evidence: evidence(refs),
						})),
						diagnostics: records.diagnostics.map(({ message: text, messageRef, code, evidence: refs, ...row }) => ({
							...row, code: code ?? messageRef?.key ?? "source.diagnostic", evidence: evidence(refs),
							message: message(messageRef ?? { key: "verbatim", args: { text } }),
						})),
					};

					// 只有产品知道事实归属，多个不同的结果不能共用一份记录级摘要
					map(records, batch);
					batch.relations = batch.relations.filter(edge => edge.kind !== "plugin." + decoder.id + ".record.respondsTo");
					for (const [i, row] of batch.entities.entries()) {
						// 解释各端自己的命令，静态目标不提升为文件效果，也不覆盖产品明确报告的参数
						for (const { action } of row.facts ?? []) {
							const command = action?.command;
							if (!action || !command) continue;
							command.analysis = analyzeCommand(command.raw, command.cwd, command.argv);
							const paths = command.analysis.steps.flatMap(step => step.targets);
							if (paths.length) action.targets = [...action.targets ?? [], ...paths];
						}

						const summaries = records.entities[i]?.previewMessages?.map(ref => ({ message: message(ref), primary: ref.primary }));
						if (!summaries?.length) continue;
						const results = row.facts?.flatMap(f => "result" in f && f.result ? [f.result] : []) ?? [];
						if (results.length === 1 && !row.facts?.some(f => f.role === "proposal" || f.role === "invocation")) results[0]!.summaries ??= summaries;
						else row.annotations = summaries;
					}
					yield compact(batch);
				}
			},
		},
	});
}
