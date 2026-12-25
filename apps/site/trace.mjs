import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 从当前调用的请求与回执摘取两行证据，保留实际命令、文件内容和测试数值
 * @param tool 已由解析器配对并补齐输出的工具请求
 * @param workspace 合成会话的工作目录，用于缩短文件路径
 */
function excerpt(tool, workspace) {
	const { input, output } = tool.attributes;
	const rows = output.split(/\r?\n/).map(row => row.trim().replace(/\s+/g, " ")).filter(Boolean);
	const label = tool.title;
	if (label === "Grep") {
		// 分别摘取两个文件的命中行，展示着色器与渲染线程之间的联系
		const first = rows[0].split(":")[0];
		return { label, subject: input.pattern, lines: [rows[0], rows.find(row => !row.startsWith(first + ":"))] };
	}
	if (label === "Agent") {
		const lines = output.match(/[^。]+。/g);
		return { label: input.subagent_type, subject: input.description, lines: lines.slice(0, 2) };
	}

	// 抓帧数据按字段合并数组，源码保留采样、派发及历史分配相关的语句
	if (label === "Read" || label === "Edit") {
		const subject = input.file_path.replace(workspace + "/", "");
		if (label === "Edit") {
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
	const { command } = input;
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
	throw new Error("缺少首页工具摘录规则 " + tool.id);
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
	let events;
	try {
		events = db.prepare("SELECT full FROM activity ORDER BY start, n").all().map(row => JSON.parse(row.full));
	} finally {
		db.close();
	}
	assert.equal(events.length, count);
	const main = events.find(event => event.kind === "session").actor;
	const origin = events.find(event => Number.isFinite(event.start)).start;
	const turns = [];
	const models = [];
	const tools = [];

	// 只按插件确认的请求标识配对，交错返回的读取不能依靠工具名或相邻位置推断
	const results = new Map(events.filter(row => row.kind === "tool.result" && row.attributes?.callEntity)
		.map(row => [row.attributes.callEntity, row]));

	// 首页按请求定位，组合搜索的教学场景单独指向回执，不能替换对应的命令入口
	const targets = new Map();
	for (const [scene, target] of Object.entries(scenes)) {
		if (target.entry !== entry) continue;
		const event = events.find(row => row.id === target.entity);
		if (event.kind === "tool") targets.set(event.id, scene);
	}

	// 主线轮次在用户发言时开启，在该轮最后一次助手发言处截止，保留等待用户的空隙
	for (const event of events) {
		if (!Number.isFinite(event.start)) continue;
		const child = event.actor !== main;
		const start = event.start - origin;
		if (!child && event.kind === "message.user") turns.push({ start, end: start, text: event.text });
		if (!child && event.kind === "message.assistant") turns.at(-1).end = start;
		if (event.kind === "model") models.push({ start, child, output: event.attributes.usage.output_tokens });
		if (event.kind !== "tool") continue;

		const { id, sequence, title, outcome } = event;
		const evidence = excerpt(event, workspace);
		const result = results.get(id);
		assert.ok(evidence.lines.length === 2 && evidence.lines.every(line => line?.trim()), "缺少两行工具证据 " + id);
		tools.push({
			start, end: event.end - origin, id, sequence, title, child, failed: outcome === "failed",
			result: result && result.start === event.end && !result.attributes.backgroundTask ?
				{ previewMessages: result.previewMessages } : undefined,
			...(targets.has(id) && { scene: targets.get(id) }), ...evidence
		});
	}
	assert.equal(tools.filter(tool => tool.scene).length, targets.size, "首页场景未匹配工具请求");
	return { title, entry, source, count, duration: turns.at(-1).end, turns, models, tools };
}
