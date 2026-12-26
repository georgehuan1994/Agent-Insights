import assert from "node:assert/strict";
import { test } from "node:test";
import { WorldState } from "./world.js";

test("环境子项和命令会话详情声明动态消息，保留原生标识且不复制原始正文", () => {
	const world = new WorldState();
	const initial = world.read({ full: true, state: {
		environments: { filesystem: '<file_system type="workspace"><root>hidden-root</root></file_system>', subagents: "hidden-body" },
		command_sessions: { sessions: { "000000000000000123": { status: "Running" } } }
	} });

	// 属性值可按设备语言重排，协议访问类型和会话编号仍保留原值
	const rows = initial.fields?.stateDelta as Record<string, unknown>[];
	assert.deepEqual(rows.find(row => row.path === "environments.filesystem")?.afterMessage, {
		key: "fileSystemSummary", args: { access: "workspace", roots: { key: "workspaceRootCount", args: { count: 1 } } }
	});
	assert.deepEqual(rows.find(row => row.path === "environments.subagents")?.afterMessage, { key: "recorded" });
	assert.deepEqual(rows.find(row => row.labelKey === "sessionNumber")?.labelArgs, { id: "000000000000000123" });
	assert.doesNotMatch(JSON.stringify(initial), /hidden-/);

	// 未记录执行状态时仍需展示独立更新的占用标记
	world.read({ full: true, state: { command_sessions: { sessions: { 101: { in_use: false } } } } });
	const changed = world.read({ full: false, state: { command_sessions: { sessions: { 101: { in_use: true } } } } });
	assert.deepEqual(changed.previewMessages?.[0]?.args?.after, { key: "busy" });
});

test("命令会话的部分更新保留同级字段，批量变更汇总到一行", () => {
	const world = new WorldState();
	world.read({ full: true, state: { cwd: "D:\\demo" } });

	// 首次登记两个命令，后续补丁只更新其中一个字段
	const running = { status: "Running", in_use: false, command: "hidden-command" };
	const start = world.read({ full: false, state: { command_sessions: { sessions: { 101: running, 102: running } } } });
	assert.match(start.preview!, /新增 2 个命令会话 Running/);
	assert.doesNotMatch(JSON.stringify(start), /hidden-command/);

	const busy = world.read({ full: false, state: { command_sessions: { sessions: { 101: { in_use: true } } } } });
	assert.deepEqual(busy.fields?.stateDelta, [{
		action: "change", label: "命令会话 #101", path: "command_sessions.sessions.101", before: "未占用", after: "占用中",
		labelKey: "sessionNumber", labelArgs: { id: "101" },
		beforeMessage: { key: "idle" }, afterMessage: { key: "busy" }
	}]);

	// 每个命令的占用标记各自保留，状态变化无需重复展示这些未变的值
	const exit = { status: "Exited" };
	const patch = { full: false, state: { command_sessions: { sessions: { 101: exit, 102: exit } } } };
	const done = world.read(patch);
	assert.equal(done.preview, "2 个命令会话 Running → Exited");
	assert.deepEqual(done.fields?.stateDelta, [101, 102].map(id => ({
		action: "change", label: "命令会话 #" + id, path: "command_sessions.sessions." + id, before: "Running", after: "Exited",
		labelKey: "sessionNumber", labelArgs: { id: String(id) }
	})));
	assert.deepEqual(world.read(patch).fields?.stateDelta, []);

	// 省略兄弟字段不能视作删除，只有本次明确移除的会话出现在变化和原始投影中
	const remove = world.read({ full: false, state: { command_sessions: { sessions: { 101: null } } } });
	assert.deepEqual(remove.fields?.state, { "command_sessions.sessions.101": null });
	assert.deepEqual(remove.fields?.stateDelta, [{
		action: "remove", label: "命令会话 #101", path: "command_sessions.sessions.101", before: "Exited · 占用中", after: undefined,
		labelKey: "sessionNumber", labelArgs: { id: "101" },
		beforeMessage: { key: "sessionStatus", args: { status: "Exited", use: { key: "busy" } } }
	}]);
});

test("缺少完整快照时分别标明写入与请求删除，独立线程和无效记录不沿用旧值", () => {
	const parent = new WorldState(), child = new WorldState();
	const table = { "demo.ask": "hidden-digest" };
	const initial = parent.read({ full: true, state: { top_level_tools: { tools: table }, cwd: "D:\\demo" } });
	assert.match(initial.preview!, /已注册的工具及命名空间 1 项/);

	// 子线程从局部更新开始，既不能使用父线程里的工具，也不能把删除请求计为声明数
	const patch = { full: false, state: {
		top_level_tools: { tools: { "demo.ask": null, "demo.wait": null, "secret=hidden-key": null } },
		multi_agent_usage_hint: "核对工具"
	} };
	const partial = child.read(patch);
	assert.match(partial.explanation, /缺少完整基线/);
	assert.match(partial.preview!, /请求删除 demo\.ask.*请求删除 demo\.wait/);
	assert.deepEqual(partial.fields?.state, {
		"top_level_tools.tools.demo.ask": null, "top_level_tools.tools.demo.wait": null, multi_agent_usage_hint: "4 字符"
	});
	assert.equal(partial.text, "核对工具");
	assert.doesNotMatch(JSON.stringify([initial, partial]), /hidden-|已登记/);

	// 有快照时只报告已存在的工具被移除，未知完整性标记清空基线
	const change = parent.read(patch);
	assert.match(change.preview!, /移除 demo\.ask/);
	assert.doesNotMatch(JSON.stringify(change.fields?.stateDelta), /demo.wait|hidden-/);
	parent.read({ full: "true", state: {} });
	assert.deepEqual(parent.read(patch).fields?.stateDelta, partial.fields?.stateDelta);
	parent.read({ full: true, state: { model: "demo" } });
	const added = parent.read({ full: false, state: { cwd: "D:\\demo" } });
	assert.deepEqual(added.fields?.stateDelta, [{ path: "cwd", label: "工作目录", labelKey: "workingDirectory", before: undefined, after: "D:\\demo", action: "add" }]);
});

test("多代理使用提示仅在写入时展示脱敏正文，摘要保留等长变化和删除记录", () => {
	const world = new WorldState();
	const initial = world.read({ full: true, state: { multi_agent_usage_hint: "核对工具" } });
	assert.equal(initial.text, "核对工具");
	assert.equal(initial.masked, false);
	assert.match(initial.preview!, /多代理使用提示 4 字符/);

	// 其他字段的更新不能带出上次提示，后续等长替换仍能检出
	const unrelated = world.read({ full: false, state: { shell: "pwsh" } });
	assert.equal(unrelated.text, undefined);
	assert.doesNotMatch(JSON.stringify(unrelated), /多代理使用提示|核对工具/);
	const updated = world.read({ full: false, state: { multi_agent_usage_hint: "核对权限" } });
	assert.equal(updated.text, "核对权限");
	assert.match(updated.preview!, /内容已变更/);
	assert.doesNotMatch(JSON.stringify(updated.fields), /核对工具|核对权限/);

	// 含凭据的行仅遮盖对应值，删除时只展示旧摘要
	const sensitive = world.read({ full: false, state: { multi_agent_usage_hint: "先分工\nsecret=hidden-value\n再汇总" } });
	assert.equal(sensitive.text, "先分工\nsecret=〔内容已遮盖〕\n再汇总");
	assert.equal(sensitive.masked, true);
	const removed = world.read({ full: false, state: { multi_agent_usage_hint: null } });
	assert.equal(removed.text, undefined);
	assert.match(removed.preview!, /移除 多代理使用提示/);
	assert.deepEqual(removed.fields?.state, { multi_agent_usage_hint: null });
	assert.doesNotMatch(JSON.stringify([sensitive, removed]), /hidden-value/);
});

test("项目指令等长变更和环境更新可识别，变化摘要不复制指令或未知字段", () => {
	const world = new WorldState();
	const initial = world.read({ full: true, state: {
		agents_md: { directory: "D:\\demo", text: "hidden-instruction-A" },
		environments: {
			environments: { local: { cwd: "D:\\demo", status: "available", shell: "pwsh", env: { key: "hidden-value" } } },
			filesystem: '<file_system type="workspace"><root>hidden-root</root></file_system>',
			subagents: '<agent name="/root/demo">hidden-prompt</agent>'
		},
		additional_context: { codex_apps_open_page: { page_id: "hidden-page" } },
		permissions: { approved_command_prefixes: [["hidden-prefix"]] },
		model: { model: "demo-model", instructions: "hidden-model" }
	} });
	assert.match(JSON.stringify(initial.fields?.state), /workspace · 1 个工作区根目录/);
	assert.match(JSON.stringify(initial.fields?.state), /\/root\/demo/);

	// 同长度文本也需要标记内容变更，保留旧摘要，同时不把推导值混入本行证据
	const next = world.read({ full: false, state: {
		agents_md: { text: "hidden-instruction-B" }, environments: { environments: { local: { shell: "bash" } } },
		additional_context: null, timezone: "password=hidden-password"
	} });
	assert.match(next.preview!, /内容已变更.*pwsh → bash/);
	assert.match(JSON.stringify(next.fields?.stateDelta), /"remove".*已附加页面/);
	assert.doesNotMatch(JSON.stringify(next.fields?.state), /pwsh|directory|approved_command_prefixes/);
	assert.doesNotMatch(JSON.stringify([initial, next]), /hidden-/);
});
