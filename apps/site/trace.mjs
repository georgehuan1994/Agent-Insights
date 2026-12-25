import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 从当前调用的请求与回执摘取两行证据，保留实际命令、文件内容和测试数值
 * @param action 教学请求的标准动作及合成输入
 * @param output 由已确认终回执交付的原文
 * @param workspace 合成会话的工作目录，用于缩短文件路径
 */
function excerpt(action, output, workspace) {
	const input = JSON.parse(action.input);
	const rows = output.split(/\r?\n/).map(row => row.trim().replace(/\s+/g, " ")).filter(Boolean);
	const label = action.nativeName;
	if (action.kind === "text.search") {
		// 分别摘取两个文件的命中行，展示着色器与渲染线程之间的联系
		const first = rows[0].split(":")[0];
		return { label, subject: input.pattern, lines: [rows[0], rows.find(row => !row.startsWith(first + ":"))] };
	}
	if (action.kind === "agent.delegate") {
		const lines = output.match(/[^。]+。/g);
		return { label: input.subagent_type, subject: input.description, lines: lines.slice(0, 2) };
	}

	// 抓帧数据按字段合并数组，源码保留采样、派发及历史分配相关的语句
	if (action.kind === "file.read" || action.kind === "file.edit") {
		const subject = input.file_path.replace(workspace + "/", "");
		if (action.kind === "file.edit") {
			const before = input.old_string.split("\n");
			const after = input.new_string.split("\n");
			const changed = before.findIndex((line, i) => line !== after[i]);
			return { label, subject, lines: ["- " + before[changed].trim(), "+ " + after[changed].trim()] };
		}
		if (subject.endsWith(".json")) {
			const frame = JSON.parse(output);
			const lines = ["viewSize", "prevViewSize"].map(key => key + ": [" + frame[key].join(", ") + "]");
			return { label, subject, lines };
		}
		const lines = rows.filter(row => /prevUV|DispatchResolve\(|state\.prevExtent =|AllocatePair\(|historyExtent =/.test(row));
		return { label, subject, lines };
	}

	// 两次测试都保留相同的降分辨率用例和各自的整体通过率，便于直接对照
	const command = action.command.raw;
	if (command.includes("ctest ")) {
		const subject = command.match(/-R (\S+)/)[1];
		const sample = rows.find(row => row.startsWith(subject + " ") && row.includes("expected"));
		return { label: "ctest", subject, lines: [sample.slice(subject.length + 1), rows.find(row => row.includes("tests passed"))] };
	}
	if (command.startsWith("git diff -- ")) {
		return { label: "git diff", subject: command.slice("git diff -- ".length), lines: rows.filter(row => /^[+-] /.test(row)) };
	}
	if (command.startsWith("python3 ")) {
		const subject = command.match(/open\("([^"]+)"\)/)[1];
		const expression = command.match(/print\(\[(.+?) for /)[1];
		return { label: "python3", subject, lines: [expression, output] };
	}
	if (command.includes("CaptureProbe ")) {
		// 从抓帧表中选取当前视口与上一帧尺寸不同的那一帧
		const [, scene, frames] = command.match(/--scene (\S+) --frames (\S+)/);
		const change = rows.slice(1).find(row => {
			const [, current, previous] = row.split(" ");
			return current !== previous;
		});
		return { label: "CaptureProbe", subject: scene + " · " + frames, lines: [rows[0], change] };
	}
	throw new Error("缺少首页工具摘录规则 " + action.nativeName);
}

/**
 * 从本次站点导出的 TAA 快照生成首页时间轴，时间均为相对会话起点的毫秒数
 * @param directory 含 manifest.json 和按摘要命名的公开库目录，如 apps/site/dist/demo/data
 */
export function readTrace(directory) {
	const { catalog, scenes, snapshots } = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
	const { entry } = scenes["taa-read"];
	const { title, workspace, plugin } = catalog.sessions.find(row => row.preferred === entry);
	const source = catalog.plugins.find(item => item.id === plugin);
	const { count, digest } = snapshots.find(row => row.entry === entry);
	assert.match(digest, /^[0-9a-f]{64}$/);

	// 子代理日志附在主会话之后，先按时间合并，同一时刻仍按原活动顺序排列
	const db = new DatabaseSync(join(directory, digest + ".sqlite"), { readOnly: true });
	let events, facts, readings;
	try {
		events = db.prepare("SELECT full FROM activity ORDER BY start, n").all().map(row => JSON.parse(row.full));
		facts = new Map(db.prepare("SELECT body FROM records_v2 WHERE collection='facts' ORDER BY n").all()
			.map(row => JSON.parse(row.body)).map(fact => [fact.id, fact]));
		readings = new Map(db.prepare("SELECT summary FROM usage ORDER BY rowid").all()
			.map(row => JSON.parse(row.summary)).filter(value => value.metric === "tokens.output" && value.mode === "delta")
			.map(value => [value.subject, value.value]));
	} finally {
		db.close();
	}
	assert.equal(events.length, count);
	const main = events.find(event => event.message?.stage === "input").actor;
	const origin = events.find(event => Number.isFinite(event.start)).start;
	const turns = [];
	const models = [];
	const tools = [];

	// 只使用规范请求与主通道唯一终回执，时间和正文分别取自对应端点
	const results = new Map();
	for (const event of events) for (const point of event.endpoints) {
		if (point.role !== "receipt" || !point.terminal) continue;
		assert.ok(point.respondsTo && !results.has(point.respondsTo), "首页终回执归属不唯一");
		results.set(point.respondsTo, { event, point });
	}

	// 首页按请求定位，组合搜索的教学场景单独指向回执，不能替换对应的命令入口
	const targets = new Map();
	for (const [scene, target] of Object.entries(scenes)) {
		if (target.entry !== entry) continue;
		const event = events.find(row => row.id === target.entity);
		if (event.endpoints.some(point => point.role === "invocation")) targets.set(event.id, scene);
	}

	// 主线轮次在用户发言时开启，在该轮最后一次助手发言处截止，保留等待用户的空隙
	for (const event of events) {
		if (!Number.isFinite(event.start)) continue;
		const child = event.actor !== main;
		const start = event.start - origin;
		if (!child && event.message?.speaker === "user") turns.push({ start, end: start, text: event.text });
		if (!child && event.message?.speaker === "assistant") turns.at(-1).end = start;
		if (readings.has(event.id)) models.push({ start, child, output: readings.get(event.id) });

		// 首页展示请求的完整响应区间，不能用执行时间或相邻记录推算回执
		for (const request of event.endpoints.filter(point => point.role === "invocation")) {
			const { id, sequence } = event;
			const { action } = facts.get(request.fact);
			const result = results.get(request.canonical);
			assert.ok(result && request.at?.clock === "unix" && result.point.at?.clock === "unix");
			assert.equal(request.at.ms + request.durationMs, result.point.at.ms);
			const evidence = excerpt(action, facts.get(result.point.fact).result.output, workspace);
			assert.ok(evidence.lines.length === 2 && evidence.lines.every(line => line?.trim()), "缺少两行工具证据 " + id);
			tools.push({
				start: request.at.ms - origin, end: result.point.at.ms - origin, id, sequence, action: action.kind,
				child, parent: event.delegatedBy, failed: request.outcome === "failed",
				result: { previewMessages: result.event.previewMessages },
				...(targets.has(id) && { scene: targets.get(id) }), ...evidence
			});
		}
	}

	// 只有明确派发并包含子请求整个区间的样本才能画入首页固定的嵌套泳道
	const dispatch = tools.find(tool => tool.action === "agent.delegate");
	assert.ok(dispatch && tools.filter(tool => tool.child).every(tool =>
		tool.parent === dispatch.id && tool.start >= dispatch.start && tool.end <= dispatch.end), "子代理缺少可内嵌的派发区间");
	assert.equal(tools.filter(tool => tool.scene).length, targets.size, "首页场景未匹配工具请求");
	return { title, entry, source, count, duration: turns.at(-1).end, turns, models, tools };
}
