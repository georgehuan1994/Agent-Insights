import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ContractError, definePlugin, validateMessageRef, validatePluginV2, validateSerializable,
	type IMessageDefinition, type IPluginV2,
} from "./index.js";

const title = { key: "name" };
const name = { args: {}, defaultMessage: "Read log", context: "Source name" };
const count: IMessageDefinition = {
	args: { n: "integer", path: "raw" }, defaultMessage: "{n} items in {path}", context: "Read result", pluralBy: "n",
	translations: { ja: { other: "{path} に {n} 件" }, en: { one: "{n} item in {path}" } },
};

const analyzer = definePlugin({
	apiVersion: 2, id: "demo.tools", name: "Demo", version: "2.0.0-beta.1+local.5",
	messages: { name, count },
	contributes: {
		fields: [{ id: "kind", type: "string", label: title, searchable: true }],
		metrics: [{ id: "plugin.demo.tools.count", label: title, unit: "item", mode: "delta", aggregation: "sum" }],
		columns: [{ id: "detail", field: "kind", label: title }],
		tracks: [{ id: "usage", type: "counter", metric: "plugin.demo.tools.count", label: title }],
		inspectors: [{ id: "details", fields: ["kind"], type: "table", label: title }],
	},
	/**
	 * 按快照中的实体数量生成读数，不触碰原始文件
	 * @param view 只读快照
	 * @param signal 分析取消信号
	 */
	async *analyze(view, signal) {
		signal.throwIfAborted();
		const rows = await view.page("entities", 0, 100);
		if (rows[0]) yield { measurements: [{
			id: "one", metric: "plugin.demo.tools.count", subject: rows[0].id, mode: "delta", unit: "item", value: rows.length, scope: view.id,
		}] };
	},
});

/**
 * 根据规则码核对失败，避免通过翻译后的原始字符串判断契约
 * @param code 期待拒绝调用的具体规则
 */
function rejected(code: string) {
	return (error: unknown) => error instanceof ContractError && error.code === code && error.message === code;
}

test("API 2 对声明端与宿主提供同一版本、身份、入口和命名空间校验", () => {
	validatePluginV2(analyzer);
	assert.equal(definePlugin(analyzer), analyzer);
	const { analyze: _analyze, ...metadata } = analyzer;
	assert.throws(() => validatePluginV2(metadata), rejected("plugin.capability"));
	assert.throws(() => validatePluginV2({ ...metadata, source: {} }), rejected("plugin.source"));
	assert.throws(() => validatePluginV2({ ...metadata, analyze: [] }), rejected("plugin.analyze"));
	for (const apiVersion of [undefined, 1, 3, "2"]) {
		assert.throws(() => validatePluginV2({ ...analyzer, apiVersion }), rejected("plugin.apiVersion"));
	}
	for (const id of ["", "../demo", "A", "a..b", "a".repeat(101)]) {
		assert.throws(() => definePlugin({ ...analyzer, id }), rejected("plugin.id"));
	}
	for (const version of ["", "1", "01.2.3", "1.2.3-01", "1.2.3+.", "1.2.3-α"]) {
		assert.throws(() => validatePluginV2({ ...analyzer, version }), rejected("plugin.version"));
	}
	assert.throws(() => definePlugin({ ...analyzer, provides: ["demo.trace", "demo.trace"] }), rejected("plugin.namespace"));
	assert.throws(() => definePlugin({ ...analyzer, consumes: ["a*b"] }), rejected("plugin.namespace"));
	assert.throws(() => validatePluginV2({ ...analyzer, translations: {} }), rejected("plugin.manifest"));
	const hidden = Object.defineProperty({ ...analyzer }, "roots", { value: [] });
	assert.throws(() => validatePluginV2(hidden), rejected("plugin.manifest"));
	const dynamic = Object.defineProperty({ ...analyzer }, "apiVersion", { get: () => assert.fail("注册不能读取访问器") });
	assert.throws(() => definePlugin(dynamic), rejected("plugin.manifest"));
});

test("API 2 多根声明只传授权用途，拒绝同名根、保留名及未注册消息", () => {
	const root = { id: "history", required: false, purpose: title };
	const combined: IPluginV2 = {
		...analyzer, roots: [root], provides: ["demo.trace"], consumes: ["host.card"],
		source: {
			/** 注册阶段不允许提前访问目录 */
			async *discover() { throw new Error("unexpected discovery"); },

			/** 注册阶段不允许提前读取资源 */
			async *open() { throw new Error("unexpected open"); },
		},
	};
	definePlugin(combined);
	for (const roots of [[root, root], [{ ...root, id: "default" }], [{ ...root, path: "/sample" }]]) {
		assert.throws(() => definePlugin({ ...combined, roots }), rejected("plugin.root"));
	}
	assert.throws(() => definePlugin({ ...combined, roots: [{ ...root, purpose: { key: "unknown" } }] }), rejected("message.reference"));
});

test("API 2 贡献校验覆盖指标聚合、轨道和字段引用、渲染组件及脚本边界", () => {
	const field = analyzer.contributes!.fields![0]!;
	assert.throws(() => definePlugin({ ...analyzer, contributes: { fields: [field, field] } }), rejected("plugin.duplicateContribution"));
	assert.throws(() => validatePluginV2({ ...analyzer, contributes: { columns: analyzer.contributes!.columns } }), rejected("plugin.contribution"));
	assert.throws(() => validatePluginV2({ ...analyzer, contributes: { tracks: analyzer.contributes!.tracks } }), rejected("plugin.contribution"));
	const metric = analyzer.contributes!.metrics![0]!;
	assert.throws(() => definePlugin({ ...analyzer, contributes: { metrics: [{ ...metric, mode: "gauge" }] } }), rejected("plugin.contribution"));
	assert.throws(() => definePlugin({ ...analyzer, contributes: { metrics: [{ ...metric, id: "plugin.other.field" }] } }), rejected("plugin.contributionId"));
	const panel = { ...analyzer.contributes!.inspectors![0]!, type: "html" };
	assert.throws(() => validatePluginV2({ ...analyzer, contributes: { ...analyzer.contributes, inspectors: [panel] } }), rejected("plugin.contribution"));
	assert.throws(() => validatePluginV2({ ...analyzer, contributes: { view: () => "code" } }), rejected("serialization.value"));
});

test("API 2 目录拒绝漏参、错参、非法地区、越权键和复数规则", () => {
	/**
	 * 替换一条消息定义来验证非 TypeScript 插件提交的非法目录
	 * @param definition 待验证的消息定义
	 */
	const invalid = (definition: unknown) => validatePluginV2({ ...analyzer, messages: { count: definition, name } });
	assert.throws(() => invalid({ ...count, defaultMessage: "{n}" }), rejected("message.placeholder"));
	assert.throws(() => invalid({ ...count, translations: { ja: "{count} {path}" } }), rejected("message.placeholder"));
	assert.throws(() => invalid({ ...count, translations: { ja: { unknown: count.defaultMessage } } }), rejected("message.plural"));
	assert.throws(() => invalid({ ...count, pluralBy: "path" }), rejected("message.pluralBy"));
	assert.throws(() => invalid({ ...count, translations: { "en_UK": count.defaultMessage } }), rejected("message.locale"));
	assert.throws(() => invalid({ ...count, translations: { "en-GB": count.defaultMessage, "en-gb": count.defaultMessage } }), rejected("message.locale"));
	assert.throws(() => invalid({ ...name, defaultMessage: "<b>demo</b>" }), rejected("message.template"));
	assert.throws(() => definePlugin({ ...analyzer, messages: { "plugin.other.key": name } }), rejected("message.namespace"));
});

test("API 2 消息参数可嵌套，数字、列表和原文的类型必须严格匹配", () => {
	const plugin = definePlugin({ ...analyzer, messages: {
		...analyzer.messages,
		summary: { defaultMessage: "{part} {targets} {ms}", args: { part: "message", targets: "list", ms: "durationMs" }, context: "Tools" },
	} });
	const part = { key: "count", args: { n: 0, path: "{n}" } };
	const args = { part, targets: ["a", "b"], ms: 0 };
	validateMessageRef(plugin, { key: "summary", args });
	assert.throws(() => validateMessageRef(plugin, { key: "summary", args: { ...args, targets: [1] } }), rejected("message.list"));
	assert.throws(() => validateMessageRef(plugin, { key: "summary", args: { ...args, ms: -1 } }), rejected("message.number"));
	assert.throws(() => validateMessageRef(plugin, { key: "summary", args: { ...args, part: { key: "missing" } } }), rejected("message.reference"));
	assert.throws(() => validateMessageRef(plugin, { key: "count", args: { n: "0", path: "" } }), rejected("message.integer"));
	assert.throws(() => validateMessageRef(plugin, { key: "count", args: { n: 1, title: "" } }), rejected("message.arguments"));
	assert.throws(() => validateMessageRef(plugin, { key: "toString" }), rejected("message.reference"));
});

test("API 2 时间参数可被日期格式化器读取，大小参数必须保留非负字节数", () => {
	const plugin = definePlugin({ ...analyzer, messages: {
		...analyzer.messages,
		size: { defaultMessage: "{count} at {at}", args: { count: "bytes", at: "instantMs" }, context: "File size" },
	} });
	validateMessageRef(plugin, { key: "size", args: { count: 0, at: -1000 } });
	assert.throws(() => validateMessageRef(plugin, { key: "size", args: { count: -1, at: 0 } }), rejected("message.bytes"));
	assert.throws(() => validateMessageRef(plugin, { key: "size", args: { count: 0, at: 1e100 } }), rejected("message.instant"));
});

test("API 2 序列化拒绝循环、访问器、隐式日期、非有限值和会被静默丢弃的字段", () => {
	validateSerializable({ a: title, b: title, empty: "", values: [0, null, false] });
	for (const value of [undefined, NaN, Infinity, 1n, new Date(0), new Map(), Symbol("item"), () => 0]) {
		assert.throws(() => validateSerializable({ value }), rejected("serialization.value"));
	}
	const cyclic: unknown[] = [];
	cyclic.push(cyclic);
	assert.throws(() => validateSerializable(cyclic), rejected("serialization.cycle"));
	assert.throws(() => validateSerializable(new Array(3)), rejected("serialization.array"));
	assert.throws(() => validateSerializable({ [Symbol("item")]: "text" }), rejected("serialization.key"));
	const hidden = Object.defineProperty({}, "item", { get: () => assert.fail("访问器不应运行"), enumerable: true });
	assert.throws(() => validateSerializable(hidden), rejected("serialization.property"));
});
