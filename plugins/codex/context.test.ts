import { caption } from "../../tests/fixtures/source.js";
import plugin from "./index.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { messageParts, toolContext } from "./context.js";

test("附加工具按命名空间展示十四项用途，声明数仅包含四个顶层条目", () => {
	// 模拟带工具说明和参数结构的声明，任意原文都不能用作工具用途
	const groups = new Map([
		["functions", ["exec", "wait", "request_user_input_async", "send_message_to_user_async", "list_agent_models"]],
		["clock", ["sleep"]],
		["collaboration", ["followup_task", "interrupt_agent", "list_agents", "send_message", "spawn_agent", "wait_agent"]],
		["mcp__cua_repl", ["js", "js_reset"]]
	]);
	const declarations = Array.from(groups, ([name, children]) => ({
		type: "namespace", name, description: "hidden-namespace",
		tools: children.map(child => ({
			type: "function", name: child, description: "hidden-tool", parameters: { examples: ["hidden-example"] }
		}))
	}));
	const context = toolContext(declarations, false);
	assert.equal(context.fields?.toolCount, 4);
	assert.deepEqual(context.fields?.tools, [...groups.keys()]);
	assert.doesNotMatch(JSON.stringify(context), /hidden-|description|parameters/);

	// 名称和顺序来自声明，分组与工具的用途均来自本地中文说明
	const list = context.fields?.toolGroups;
	assert.ok(Array.isArray(list));
	assert.equal(list.length, 4);
	assert.equal(list.flatMap(group => group.tools).length, 14);
	for (const [index, group] of list.entries()) {
		const declaration = declarations[index]!;
		assert.equal(group.name, declaration.name);
		assert.match(group.purpose, /[\u4e00-\u9fff]/);
		assert.ok(Array.isArray(group.tools));
		assert.equal(group.tools.length, declaration.tools.length);
		for (const [position, tool] of declaration.tools.entries()) {
			assert.equal(group.tools[position].name, tool.name);
			assert.match(group.tools[position].purpose, /[\u4e00-\u9fff]/);
		}
	}
});

test("同名子工具不能借用其他分组的用途，空清单和未识别名称保留原位置", () => {
	// 分别覆盖未知分组、缺失分组名称、嵌套函数名、空分组及含凭据的伪造名称
	const context = toolContext([
		{ name: "custom", tools: [{ name: "exec" }, { function: { name: "other", description: "hidden" } }] },
		{ tools: [{ name: "sleep" }] },
		{ name: "empty", tools: [] },
		{ name: "ghp_" + "x".repeat(30) },
		{ name: "read_labels", description: "hidden", parameters: { token: "hidden" } }
	], false);
	assert.equal(context.fields?.toolCount, 5);
	assert.deepEqual(context.fields?.toolGroups, [
		{ name: "custom", tools: [{ name: "exec" }, { name: "other" }] },
		{ tools: [{ name: "sleep" }] },
		{ name: "empty", tools: [] },
		{},
		{ name: "read_labels" }
	]);
	assert.doesNotMatch(JSON.stringify(context), /hidden|ghp_/);
	assert.deepEqual(toolContext([], false).fields?.toolGroups, []);
	assert.equal(toolContext(undefined, false).fields?.toolGroups, undefined);
});

test("开发者消息按块保留指令正文，列表摘要仍按来源说明用途", () => {
	const kinds = [
		"model.base_instructions", "generic.developer_instructions", "host_skills.instructions",
		"permissions.instructions", "tools.deferred_namespaces", "multi_agent.role_instructions", "multi_agent.mode_instructions"
	];
	const parts = messageParts({
		content: kinds.map((_, index) => ({ type: "input_text", text: "第 " + index + " 块\n保留末尾换行\n" })),
		internal_chat_message_metadata_passthrough: { content_item_kinds: kinds }
	}, "developer");
	assert.equal(parts.body, "");
	assert.deepEqual(parts.contexts.map(row => caption(plugin, row.label)),
		["模型基础指令", "开发者指令", "宿主技能说明", "权限说明", "按需加载的工具", "代理角色说明", "多代理协作模式"]);
	assert.deepEqual(parts.contexts.map(row => row.fields?.contentKind), kinds);
	assert.equal(new Set(parts.contexts.map(row => row.preview)).size, kinds.length);
	for (const [index, row] of parts.contexts.entries()) {
		assert.equal(row.index, index);
		assert.equal(row.text, "第 " + index + " 块\n保留末尾换行\n");
		assert.equal(row.masked, false);
		assert.doesNotMatch(row.preview! + row.explanation, /第 \d 块|受保护/);
	}

	// 附带指令与真实提问各自保留，无法核实来源标记时仍按开发者角色识别正文
	const mixed = messageParts({
		content: [{ type: "input_text", text: "按需加载技能" }, { type: "input_text", text: "列出测试名称" }],
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["host_skills.instructions", "user.text"] }
	}, "user");
	assert.equal(mixed.body, "列出测试名称");
	assert.equal(caption(plugin, mixed.contexts[0]?.label), "宿主技能说明");
	assert.equal(mixed.contexts[0]?.text, "按需加载技能");
	const fallback = messageParts({
		content: "<developer_instructions>检查配置\nsecret=hidden-key\n汇总结果</developer_instructions>",
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["ghp_" + "x".repeat(30)] }
	}, "developer");
	assert.equal(caption(plugin, fallback.contexts[0]?.label), "开发者指令");
	assert.equal(fallback.contexts[0]?.text, "检查配置\nsecret=〔内容已遮盖〕\n汇总结果");
	assert.equal(fallback.contexts[0]?.masked, true);
	assert.doesNotMatch(JSON.stringify([mixed, fallback]), /hidden-|ghp_/);
});

test("指令缺少正文时区分空文本和非文本块，不把附件或推理内容当成开发者指令", () => {
	// 即使角色相同，附件和推理的明文也保留在独立上下文中
	const parts = messageParts({
		content: [
			{ type: "input_text", text: "" }, { type: "thinking", text: "hidden-reasoning" },
			{ type: "input_text", text: "hidden-attachment" }, { type: "text", text: "hidden-thinking" }
		],
		internal_chat_message_metadata_passthrough: {
			content_item_kinds: ["model.base_instructions", "generic.developer_instructions", "attachment", "reasoning"]
		}
	}, "developer");
	assert.equal(parts.contexts[0]?.preview, "未记录指令正文");
	assert.deepEqual(parts.contexts.slice(1).map(row => row.text), ["hidden-reasoning", "hidden-attachment", "hidden-thinking"]);
	assert.ok(parts.contexts.slice(1).every(row => caption(plugin, row.label) === "非指令上下文" && !row.masked));
	assert.equal(parts.body, "");
});
