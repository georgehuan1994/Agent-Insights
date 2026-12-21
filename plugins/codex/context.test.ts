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

test("开发者消息按块区分基础指令、技能、权限、工具和代理协作，私密正文不进入摘要", () => {
	const kinds = [
		"model.base_instructions", "generic.developer_instructions", "host_skills.instructions",
		"permissions.instructions", "tools.deferred_namespaces", "multi_agent.role_instructions", "multi_agent.mode_instructions"
	];
	const parts = messageParts({
		content: kinds.map(() => ({ type: "input_text", text: "hidden-instruction" })),
		internal_chat_message_metadata_passthrough: { content_item_kinds: kinds }
	}, "developer");
	assert.equal(parts.body, "");
	assert.deepEqual(parts.contexts.map(row => row.title),
		["模型基础指令", "开发者指令", "宿主技能说明", "权限说明", "按需加载的工具", "代理角色说明", "多代理协作模式"]);
	assert.deepEqual(parts.contexts.map(row => row.fields?.contentKind), kinds);
	assert.equal(new Set(parts.contexts.map(row => row.preview)).size, kinds.length);
	assert.ok(parts.contexts.every((row, index) => row.masked && !row.text && row.index === index && row.explanation.includes("受保护")));
	assert.doesNotMatch(JSON.stringify(parts), /hidden-instruction/);

	// 角色相同的真实提问不受附带指令影响，未知开发者来源也不会回放原文
	const mixed = messageParts({
		content: [{ type: "input_text", text: "hidden-skill" }, { type: "input_text", text: "列出测试名称" }],
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["host_skills.instructions", "user.text"] }
	}, "user");
	assert.equal(mixed.body, "列出测试名称");
	assert.equal(mixed.contexts[0]?.title, "宿主技能说明");
	const fallback = messageParts({
		content: "hidden-unknown",
		internal_chat_message_metadata_passthrough: { content_item_kinds: ["ghp_" + "x".repeat(30)] }
	}, "developer");
	assert.equal(fallback.contexts[0]?.title, "开发者指令");
	assert.doesNotMatch(JSON.stringify([mixed, fallback]), /hidden-|ghp_/);
});
