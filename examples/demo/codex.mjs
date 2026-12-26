import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 生成固定时间的独立 Codex 线程，工具命令及输出只作为日志内容写入
 * @param root 合成 Codex 配置目录
 * @param day 2026 年 6 月的日期，目录按当天 UTC 08:30 的结束时间排序
 * @param project 工作区目录名
 * @param title 会话列表中展示的名称
 * @param originator 发起会话的客户端标识
 * @param duration 从首条记录到最后一轮完成的秒数
 * @param compose 按时间顺序写入提问、模型回复与执行记录的回调
 */
function session(root, day, project, title, originator, duration, compose) {
	const id = "019ecafe-061" + (day - 10) + "-7000-8000-0000000000" + day;
	const cwd = "/workspace/" + project;
	const end = Date.UTC(2026, 5, day, 8, 30);
	const start = end - duration * 1000;
	const iso = new Date(start).toISOString();
	const model = "gpt-5.4";
	const rows = [];
	const total = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0 };
	let turn, turnStart, turnUsage;

	/**
	 * 保持日志序号连续，同一物理行的时间戳和原生时间字段使用同一个时钟
	 * @param ms 本次记录的 Unix 毫秒时间戳
	 * @param type 顶层协议类型
	 * @param payload 对应类型的原生字段
	 */
	function append(ms, type, payload) {
		rows.push(JSON.stringify({ timestamp: new Date(ms).toISOString(), ordinal: rows.length, type, payload }));
	}

	/**
	 * 构造轮次及输入上下文，用户消息在模型与客户端各记录一次
	 * @param at 轮次相对会话起点的秒数
	 * @param text 用户实际提交的文本
	 * @param rules 可选的工作区约定
	 */
	function ask(at, text, rules) {
		turn = "turn_" + day + "_" + at;
		turnStart = start + at * 1000;
		turnUsage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0 };
		append(turnStart, "event_msg", { type: "task_started", turn_id: turn, started_at: turnStart / 1000, model_context_window: 272000 });
		append(turnStart + 5, "turn_context", { turn_id: turn, cwd, model, approval_policy: "on-request",
			sandbox_policy: { type: "workspace-write", writable_roots: [cwd] }, effort: "medium" });
		if (at === 0) {
			append(turnStart + 8, "world_state", { full: true, state: { cwd, model: { model }, command_sessions: { sessions: {} } } });
			append(turnStart + 10, "response_item", { type: "additional_tools", role: "developer", tools: [
				{ type: "namespace", name: "functions", tools: ["exec_command", "write_stdin", "apply_patch"].map(name => ({ type: "function", name })) }
			] });
		}
		if (rules) {
			append(turnStart + 12, "response_item", { type: "message", role: "developer",
				content: [{ type: "input_text", text: "在当前 C++ 引擎模块内工作。优先用项目自带的回放工具复现问题，记录修复前后的同一组采样数据。" }],
				internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_kinds: ["generic.developer_instructions"] } });
			append(turnStart + 14, "response_item", { type: "message", role: "user", content: [
				{ type: "input_text", text: "# AGENTS.md instructions for " + cwd + "\n\n<INSTRUCTIONS>\n" + rules + "\n</INSTRUCTIONS>" }
			] });
		}

		// 相邻的两份输入采用不同标识，解析后应只显示一次发言并保留两条证据
		append(turnStart + 20, "response_item", { type: "message", role: "user", id: "msg_" + turn,
			content: [{ type: "input_text", text }], internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_kinds: ["user.text"] } });
		append(turnStart + 24, "event_msg", { type: "item_completed", turn_id: turn, thread_id: id,
			item: { type: "UserMessage", id: id.slice(0, -4) + String(at + 1).padStart(4, "0"), content: [{ type: "text", text }] } });
	}

	/**
	 * 给普通响应和压缩请求使用同一组线程与轮次计数器
	 * @param ms 模型响应的 Unix 毫秒时间戳
	 * @param response 响应标识
	 * @param input 输入 Token 数，包含缓存命中
	 * @param cached 缓存命中的输入 Token 数
	 * @param output 输出 Token 数
	 */
	function recordUsage(ms, response, input, cached, output) {
		const usage = { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output };
		for (const key of Object.keys(usage)) {
			total[key] += usage[key];
			turnUsage[key] += usage[key];
		}
		append(ms, "token_usage_record", { turn_id: turn, response_id: response, model, usage,
			thread_token_usage: total, turn_token_usage: turnUsage });
		return usage;
	}

	/**
	 * 写入一次模型响应，分别记录响应增量、线程累计和当前上下文读数
	 * @param at 发言相对会话起点的秒数
	 * @param text 进度消息或最终答复
	 * @param input 输入 Token 数，包含缓存命中
	 * @param cached 缓存命中的输入 Token 数
	 * @param output 输出 Token 数
	 * @param final 是否结束当前轮次
	 */
	function reply(at, text, input, cached, output, final = false) {
		const ms = start + at * 1000;
		const usage = recordUsage(ms - 12, "resp_" + day + "_" + at, input, cached, output);
		append(ms - 8, "event_msg", { type: "token_count", turn_id: turn,
			info: { last_token_usage: usage, total_token_usage: total, model_context_window: 272000 } });
		append(ms - 4, "response_item", { type: "message", role: "assistant", phase: final ? "final_answer" : "commentary",
			id: "msg_" + day + "_" + at, content: [{ type: "output_text", text }] });
		if (final) append(ms, "event_msg", { type: "task_complete", turn_id: turn, completed_at: ms / 1000, duration_ms: ms - turnStart });
	}

	/**
	 * 模拟手动压缩，原提问由同一消息标识关联，压缩响应与新窗口估值分别记录
	 * @param at 压缩开始的相对秒数
	 * @param until 压缩完成的相对秒数
	 * @param prompt 当前轮次保留的原提问
	 * @param message 写入压缩检查点的可读摘要
	 */
	function compact(at, until, prompt, message) {
		const item = { type: "ContextCompaction", id: "compact_" + turn, trigger: "manual" };
		const response = "resp_compact_" + turn;
		const finish = start + until * 1000;
		append(start + at * 1000, "event_msg", { type: "item_started", thread_id: id, turn_id: turn, item });
		recordUsage(finish - 30, response, 5699, 3968, 186);
		append(finish - 20, "compacted", { compaction_item_id: item.id, compaction_response_id: response, message,
			replacement_history: [{ type: "message", role: "user", id: "msg_" + turn,
				content: [{ type: "input_text", text: prompt }], internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] } }] });
		append(finish - 10, "event_msg", { type: "token_count", turn_id: turn, info: {
			last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 1860 },
			total_token_usage: total, model_context_window: 272000
		} });
		append(finish, "event_msg", { type: "item_completed", thread_id: id, turn_id: turn, item });
	}

	/**
	 * 写入终端调用、工具返回和客户端执行项，独立保留命令原文、工作目录及计时
	 * @param at 启动时刻相对会话起点的秒数
	 * @param elapsed 执行耗时，单位为毫秒
	 * @param command 日志中的命令文本
	 * @param output 合成的命令输出或访问限制提示
	 * @param status 执行结果，默认正常完成
	 * @param handle 需要展示占用状态变化时提供的命令会话编号
	 */
	function run(at, elapsed, command, output, status = "completed", handle) {
		const ms = start + at * 1000;
		const call = "call_" + day + "_" + at;
		append(ms, "response_item", { type: "function_call", name: "exec_command", call_id: call,
			arguments: JSON.stringify({ cmd: command, workdir: cwd, yield_time_ms: 10000 }) });
		if (handle) append(ms + 20, "world_state", { full: false,
			state: { command_sessions: { sessions: { [handle]: { status: "Running", in_use: true } } } } });
		append(ms + elapsed, "response_item", { type: "function_call_output", call_id: call, output });
		append(ms + elapsed + 1, "event_msg", { type: "item_completed", turn_id: turn, started_at_ms: ms, completed_at_ms: ms + elapsed,
			item: { id: "cmd_" + at, type: "CommandExecution", command, cwd, status, aggregated_output: output,
				exit_code: status === "completed" ? 0 : undefined } });
		if (handle) append(ms + elapsed + 3, "world_state", { full: false,
			state: { command_sessions: { sessions: { [handle]: { status: "Exited", in_use: false } } } } });
	}

	/**
	 * 用同一组代码生成原生补丁参数及文件历史中的统一差异
	 * @param at 修改相对会话起点的秒数
	 * @param path 工作区相对路径
	 * @param line 从 1 开始的变更行号
	 * @param before 修改前的代码片段
	 * @param after 修改后的代码片段
	 */
	function patch(at, path, line, before, after) {
		const ms = start + at * 1000;
		const call = "patch_" + day + "_" + at;
		const from = before.split("\n"), to = after.split("\n");
		const lines = [...from.map(s => "-" + s), ...to.map(s => "+" + s)].join("\n");
		const diff = "--- a/" + path + "\n+++ b/" + path + "\n@@ -" + line + "," + from.length + " +" + line + "," + to.length + " @@\n" + lines + "\n";
		append(ms, "response_item", { type: "custom_tool_call", name: "apply_patch", call_id: call,
			input: "*** Begin Patch\n*** Update File: " + path + "\n@@\n" + lines + "\n*** End Patch" });
		append(ms + 380, "response_item", { type: "custom_tool_call_output", call_id: call, output: "Updated " + path });
		append(ms + 382, "event_msg", { type: "item_completed", turn_id: turn, started_at_ms: ms, completed_at_ms: ms + 380,
			item: { type: "FileChange", id: "edit_" + at, status: "completed", changes: { [path]: { type: "update", unified_diff: diff } } } });
	}

	// 文件名、首条元数据与目录索引共用同一线程标识，目录时间独立于生成机器的时钟
	append(start, "session_meta", { id, cwd, originator, timestamp: iso, cli_version: "0.126.0", source: originator === "codex_cli_rs" ? "cli" : "vscode" });
	compose({ ask, reply, run, patch, compact });
	const folder = join(root, "sessions", "2026", "06", String(day));
	const file = join(folder, "rollout-" + iso.slice(0, 19).replaceAll(":", "-") + "-" + id + ".jsonl");
	mkdirSync(folder, { recursive: true });
	writeFileSync(file, rows.join("\n") + "\n");
	utimesSync(file, new Date(end), new Date(end));
	return JSON.stringify({ id, thread_name: title, updated_at: new Date(end).toISOString() });
}

/**
 * 在演示专用目录生成四份独立的 Codex 日志及名称索引
 * @param root 演示环境分配的 Codex 配置目录
 */
export function writeCodex(root) {
	const sessions = [
		session(root, 15, "Netcode", "回滚后角色位置跳变", "codex_desktop", 120, ({ ask, reply, run, patch }) => {
			const replay = "./out/NetReplay Replays/Strafe.rpl --actor 17 --tick 1843 --dump";
			const build = "cmake --build out --target NetReplay NetcodeTests";
			const step = "        Simulate(state, inputs.At(tick));";
			const loop = "    for (uint32_t tick = auth.tick + 1u; tick <= head; ++tick)";
			ask(0, "训练场里一直按住右移，收到服务器快照时角色偶尔往前蹿一下。录制在 Strafe.rpl，角色 17。先查预测回滚，别动镜头平滑。",
				"移动模拟固定为 60 Hz，位置以毫米存储。\n权威快照记录该 tick 模拟结束时的状态。\n改动预测逻辑后保留同一段输入，逐帧对照回放。");
			reply(4, "我先固定到收到快照的那一帧，分别记下校正前的位置、权威位置和重演用到的输入编号。", 4210, 2048, 89);
			run(7, 428, replay, [
				"Strafe  actor=17  rate=60 Hz  vx=6000 mm/s",
				"head=1843  predicted.x=12600 mm",
				"restore tick=1840  x=12300 mm",
				"replay  1840    1841    1842    1843",
				"x (mm) 12400   12500   12600   12700",
				"after.x=12700 mm  correction=+100 mm",
			].join("\n"));
			run(12, 95, "sed -n '81,86p' Source/Prediction.cpp", [
				"void Prediction::Reconcile(const Snapshot& auth, uint32_t head) {",
				"    if (!inputs.CoversAfter(auth.tick, head)) { RequestSnapshot(); return; }",
				"    state = auth.state;",
				"    for (uint32_t tick = auth.tick; tick <= head; ++tick)",
				step,
				"}",
			].join("\n"));
			run(16, 52, 'rg -n "WriteSnapshot|lastSimulatedTick" ../GameServer/Source', "Permission denied: ../GameServer/Source is outside the Netcode workspace.", "denied");
			reply(20, "服务端源码不在当前工作区。我会用录制文件里的采样标记核对项目约定，确认 1840 号输入是否已经算进快照。", 5532, 4096, 121);
			run(24, 106, "./out/NetReplay Replays/Strafe.rpl --snapshot 1840 --actor 17", "phase=PostSimulate  lastAppliedInput=1840\nposition.x=12300 mm  moveX=1.0\npendingInputs=[1841, 1842, 1843]");
			patch(30, "Source/Prediction.cpp", 84, "    for (uint32_t tick = auth.tick; tick <= head; ++tick)", loop);
			run(35, 4460, build, "[1/3] Building Source/Prediction.cpp.o\n[2/3] Linking NetReplay\n[3/3] Linking NetcodeTests", "completed", "4102");
			run(43, 403, replay, [
				"Strafe  actor=17  rate=60 Hz  vx=6000 mm/s",
				"head=1843  predicted.x=12600 mm",
				"restore tick=1840  x=12300 mm",
				"replay  1841    1842    1843",
				"x (mm) 12400   12500   12600",
				"after.x=12600 mm  correction=0 mm",
			].join("\n"));
			reply(55, "快照已包含第 1840 次输入，客户端回滚时又执行了一次。按 6 米/秒、60 Hz 计算，多走一步正好是 **10 厘米**。改从 1841 开始重演后，角色在 1843 的位置保持在 12.6 米。镜头平滑未改动。", 6831, 5248, 155, true);
			ask(64, "这里的 tick 是 uint32_t。跨过最大值时循环还对吗？把没有待重演输入的情况也补进测试。");
			reply(68, "当前循环直接比较 tick 大小，跨零后会提前结束。我先核对输入历史能覆盖的跨度，再用距快照的步数控制循环。", 7255, 6528, 87);
			run(71, 205, "rg -n 'CoversAfter|Capacity|ContainsRange' Source/InputHistory.h",
				"12:    static constexpr uint32_t Capacity = 128;\n26:    bool CoversAfter(uint32_t ack, uint32_t head) const {\n28:        return count <= Capacity && ContainsRange(ack + 1u, count);");
			run(74, 248, "./out/NetReplay Replays/Wrap.rpl --dump", "ack=4294967294  head=1  pending=[4294967295, 0, 1]\nrestore.x=900 mm  replayed=0  after.x=900 mm  expected.x=1200 mm");
			patch(79, "Source/Prediction.cpp", 84, loop + "\n" + step, [
				"    const uint32_t count = head - auth.tick;",
				"    for (uint32_t i = 0; i < count; ++i) {",
				"        const uint32_t tick = auth.tick + 1u + i;",
				step,
				"    }",
			].join("\n"));
			patch(88, "Tests/PredictionTests.cpp", 53, "} // namespace NetTests", [
				"NET_TEST(ReplayTickBoundary) {",
				"    CHECK(ReplayTicks(1840u, 1840u).empty());",
				"    const auto ticks = ReplayTicks(UINT32_MAX - 1u, 1u);",
				"    CHECK(ticks == TickList({UINT32_MAX, 0u, 1u}));",
				"}",
				"} // namespace NetTests",
			].join("\n"));
			run(96, 5390, build, "[1/4] Building Source/Prediction.cpp.o\n[2/4] Building Tests/PredictionTests.cpp.o\n[3/4] Linking NetReplay\n[4/4] Linking NetcodeTests", "completed", "4103");
			run(105, 387, "./out/NetReplay Replays/Wrap.rpl --dump", "ack=4294967294  head=1  pending=[4294967295, 0, 1]\nreplay=[4294967295, 0, 1]  replayed=3\nrestore.x=900 mm  after.x=1200 mm  expected.x=1200 mm");
			run(111, 980, "./out/NetcodeTests --suite Prediction", "PASS ReplayTickBoundary  empty=0  wrap=3\nPASS StrafeReplay  actor=17  correction=0 mm\nPASS HistoryExpired  age=129  action=RequestSnapshot\n3 cases, 0 failures");
			reply(120, "跨零样本原来漏掉了三步。改用无符号差值计算步数后，依次重演 4294967295、0、1，位置从 900 mm 到 1200 mm。快照与当前 tick 相同时执行零步。历史只保留 128 步，超过范围仍请求新快照。这次验证覆盖了录制回放，尚未做双机丢包测试。", 9088, 7040, 181, true);
		}),
		session(root, 14, "WorldEditor", "撤销删除后恢复选择集", "codex_vscode", 60, ({ ask, reply, run, patch }) => {
			ask(0, "关卡里多选两盏路灯，删除后按 Ctrl+Z，模型都回来了，属性面板却是空的。能连最后点选的主对象一起恢复吗？");
			reply(4, "我会在撤销命令前后分别记录对象的持久 ID 和运行时句柄，再看选择集保存了哪一种。", 3178, 1536, 73);
			run(8, 736, "./out/EditorReplay Alley.scene --case DeletePair --trace-selection",
				"before   Lamp_A=312:4  Lamp_B=318:2  active=Lamp_B\nundo     Lamp_A=312:5  Lamp_B=318:3\nrestore  stale handles=[312:4,318:2]  selected=0  active=none");
			run(15, 87, "rg -n 'selection|Restore' Source/DeleteActors.cpp",
				"22:    saved = selection.Handles();\n44:    world.Restore(archive);\n45:    selection.Set(saved);");
			reply(20, "两盏灯重建后沿用了原来的槽位，代数各加了一。旧句柄因此都已失效。我会保存对象 GUID 和主选项，在对象重建后重新查找。", 4018, 3072, 104);
			patch(24, "Source/DeleteActors.h", 31, "    Array<ActorHandle> saved;", "    Array<Guid> saved;\n    Guid primary;");
			patch(28, "Source/DeleteActors.cpp", 22, "    saved = selection.Handles();",
				"    saved = selection.OrderedGuids();\n    primary = selection.ActiveGuid();");
			patch(34, "Source/DeleteActors.cpp", 46, "    selection.Set(saved);", [
				"    selection.Clear();",
				"    for (const Guid& id : saved)",
				"        if (auto actor = world.FindByGuid(id)) selection.Add(actor);",
				"    if (auto actor = world.FindByGuid(primary)) selection.SetActive(actor);",
			].join("\n"));
			run(40, 4860, "cmake --build out --target EditorReplay && ./out/EditorReplay Alley.scene --case DeletePair --repeat 3",
				"DeleteActors.cpp compiled\ncycle 1  selected=2  active=Lamp_B\ncycle 2  selected=2  active=Lamp_B\ncycle 3  selected=2  active=Lamp_B\nInspector.target=Lamp_B");
			reply(60, "连续删除、撤销三次后，两盏路灯都重新选中，属性面板仍指向最后点击的 Lamp_B。当前改动覆盖整对象删除，预制体内部节点有独立的撤销路径。", 5492, 3968, 147, true);
		}),
		session(root, 13, "AssetTools", "增量烘焙漏算间接依赖", "codex_cli_rs", 60, ({ ask, reply, run, patch }) => {
			ask(0, "改了岩石材质共用的噪声函数，增量烘焙显示全命中，清缓存才看得到变化。想保留缓存，只重烘受影响的材质。");
			reply(3, "我会对照编译器实际读取的文件和烘焙缓存键，查找依赖链在哪一级断开。", 2540, 1024, 91);
			run(8, 641, "./out/AssetCook --fixture Cliff --trace-key RockWet",
				"read: RockWet.mat -> Rock.graph -> Noise.inc\nkey inputs: RockWet.mat, Rock.graph\nNoise.inc changed  512 hits  0 rebuilt");
			run(14, 174, "rg -n 'DirectInputs|ResolvedInputs|HashFile' Source/CookKey.cpp Source/GraphScan.h",
				"Source/CookKey.cpp:37:    for (const auto& path : graph.DirectInputs())\nSource/CookKey.cpp:38:        key.Add(HashFile(path));\nSource/GraphScan.h:28:    std::vector<AssetPath> ResolvedInputs() const;");
			patch(23, "Source/CookKey.cpp", 37, "    for (const auto& path : graph.DirectInputs())\n        key.Add(HashFile(path));", [
				"    auto paths = graph.ResolvedInputs();",
				"    std::sort(paths.begin(), paths.end());",
				"    paths.erase(std::unique(paths.begin(), paths.end()), paths.end());",
				"    for (const auto& path : paths) {",
				"        key.Add(path.RelativeName());",
				"        key.Add(HashFile(path));",
				"    }",
			].join("\n"));
			run(30, 3980, "cmake --build out --target AssetCook && ./out/AssetCook --fixture Cliff --warm-cache", "CookKey.cpp compiled\ncache seeded  512 materials");
			run(39, 1890, "./out/AssetCook --fixture Cliff --change Noise.inc --compare-clean",
				"dirty: RockDry.mat, RockWet.mat\n510 hits  2 rebuilt  512 total\nclean comparison: 0 content mismatches");
			run(47, 364, "./out/AssetCook --fixture Cliff --incremental", "512 hits  0 rebuilt  0 missing inputs");
			reply(60, "旧缓存键只包含材质和直接引用的图，漏了图内的 Noise.inc。改用去重、排序后的完整依赖列表后，修改噪声函数只重烘了干湿两种岩石材质，另外 510 份命中缓存。新键首次使用需要预热，随后无改动的构建全部命中。", 4807, 2432, 169, true);
		}),
		session(root, 12, "Renderer", "消除阴影级联切换亮边", "codex_desktop", 60, ({ ask, reply, run, patch, compact }) => {
			const prompt = "相机沿栈桥往前推，栏杆阴影在离镜头 28 米左右突然变亮。帮我查一下级联切换，先保持阴影贴图尺寸不变。";
			ask(0, prompt);
			reply(4, "我会锁定太阳方向，沿原相机轨迹逐帧采样同一根栏杆，记录级联索引和阴影可见度。", 3652, 2048, 81);
			const probe = "./out/RenderProbe Pier.scene --path Dolly --sample Rail07";
			run(9, 1340, probe, "CSM 4 x 2048²  split[0]=28 m  overlap=[26,28] m\ndepth (m)   27.9    28.0    28.1\ncascade        0       1       1\nvisibility  0.18    0.46    0.46");
			run(17, 118, "sed -n '68,71p' Source/ShadowResolve.cpp", "float ResolveShadow(float depth, Vec3 p) {\n    const int i = SelectCascade(depth);\n    return SampleShadow(i, p);\n}");
			reply(22, "两级贴图在 26 到 28 米已有重叠，但采样只读其中一级。边界两侧的可见度差了 0.28，可以在这两米内混合两级结果。", 4124, 3456, 128);
			patch(29, "Source/ShadowResolve.cpp", 70, "    return SampleShadow(i, p);", [
				"    const float nearVis = SampleShadow(i, p);",
				"    if (i + 1 == cascadeCount) return nearVis;",
				"    const float begin = overlapStart[i];",
				"    if (depth <= begin) return nearVis;",
				"    const float w = (depth - begin) / (splitDepth[i] - begin);",
				"    return Lerp(nearVis, SampleShadow(i + 1, p), w);",
			].join("\n"));
			run(37, 5450, "cmake --build out --target RenderProbe", "[1/2] Compiling ShadowResolve.cpp\n[2/2] Linking RenderProbe");
			run(47, 1410, probe, "CSM 4 x 2048²  split[0]=28 m  overlap=[26,28] m\ndepth (m)   27.9    28.0    28.1\nfar weight  0.95    1.00    1.00\nvisibility 0.446   0.460   0.460");
			compact(49, 55, prompt, "已在 ShadowResolve.cpp 的 26 至 28 米重叠区混合两级采样，保留原贴图尺寸。\n构建通过。栈桥镜头复测时可见度从 0.446 变到 0.460，还需说明低角度日光场景尚未复测。");
			reply(60, "固定采样点从 27.9 米移到 28 米，可见度变化从 0.28 降到 0.014。贴图仍是四级 2048²，只有重叠区多一次采样。当前只复测了栈桥镜头，低角度日光下的远级联还需要复核。", 1906, 1536, 159, true);
		}),
	];
	writeFileSync(join(root, "session_index.jsonl"), sessions.join("\n") + "\n");
}
