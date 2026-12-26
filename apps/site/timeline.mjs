import { getLocale, setLocale } from "../../packages/i18n/index.ts";
import { compactionGeometry, COMPACTION_STYLE } from "../workbench/compaction-geometry.ts";
import { compactionReadings } from "../workbench/compaction-readings.ts";
import { selectPlugin } from "../workbench/messages.ts";
import { receiptText } from "../workbench/receipt-text.ts";
import { formatTokens } from "../workbench/flame/format.ts";
import { entry as siteEntry } from "./metadata.mjs";

/**
 * 将合成日志中的文本转义后放入 HTML 正文或双引号属性
 * @param value 工具名、活动标识、命令输出或文件内容
 */
function escape(value) {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/**
 * 保留毫秒精度，省略没有意义的尾零
 * @param elapsed 从会话开始算起的时间或调用耗时，单位为毫秒
 */
function seconds(elapsed) {
	return elapsed / 1000 + " s";
}

/**
 * 从调用回执或压缩记录生成详情，固定教学场景优先使用跨版本链接
 * @param step 当前活动的标识、摘要和两行证据
 * @param entry 公开会话入口
 * @param lang 完整工作台打开后使用的语言
 * @param t 按站点语言选择标签
 */
function detail(step, entry, lang, t) {
	const location = new URLSearchParams({ entry, entity: step.id, tab: "events", inspect: "details" });
	const href = "./demo/" + (step.scene ? siteEntry(lang, { scene: step.scene }) : siteEntry(lang) + "#" + location);
	const lines = step.lines.map(line => {
		const kind = line.startsWith("+ ") ? "plus" : line.startsWith("- ") ? "minus" : step.failed ? "error" : "";
		return '<code class="' + kind + '">' + escape(line) + "</code>";
	}).join("");
	return `<div class="activity">
		<div><b>${escape(step.label)}</b><span>#${step.sequence}</span><span>${seconds(step.duration ?? step.end - step.start)}</span>${step.summary ? `<span class="result">${escape(step.summary)}</span>` : ""}</div>
		<samp>${escape(step.subject)}</samp>
	</div>
	<div class="excerpt">${lines}</div>
	<a href="${escape(href)}">${t("Open in workbench", "在工作台查看")} <span>↗</span></a>`;
}

/**
 * 构建时复用工作台的单行结果、压缩读数和插件词典，主页无需在浏览器中加载快照或解析工具输出
 * @param trace 含已配对回执和来源插件的演示时间轴
 * @param lang 站点语言标签
 */
function localizeTrace(trace, lang) {
	const previous = getLocale();
	try {
		setLocale(lang);
		selectPlugin(trace.source);
		const tools = trace.tools.map(tool => {
			// 英文首页翻译合成的子代理说明，工作台保留原文
			if (tool.action === "agent.delegate" && lang === "en") return {
				...tool, subject: "Check TAA bindings and the history swap",
				lines: ["Slot b2 still holds the previous frame’s dimensions.", "The swap and size update follow DispatchResolve."]
			};
			const summary = !tool.failed && tool.result && receiptText(tool.result, "primary");
			return { ...tool, summary };
		});
		const mark = trace.compaction;
		const readings = compactionReadings({ attributes: {
			contextBefore: mark.before, contextAfter: mark.after,
			contextBeforeQuality: mark.beforeQuality, contextAfterQuality: mark.afterQuality
		} });
		return { tools, readings };
	} finally {
		selectPlugin();
		setLocale(previous);
	}
}

/**
 * 仅给根据输入量估算的上下文读数添加近似标记
 * @param point 主助手在当前时刻的读数
 * @param t 按站点语言选择标签
 */
function reading(point, t) {
	return (point.quality === "estimated" ? t("≈ ", "约 ") : "") + formatTokens(point.value);
}

/**
 * 按工作台的时间刻度绘制主助手上下文，压缩时断开，实测与估算分别描边
 * @param trace 节选数据，时间沿用完整会话的原点
 * @param bridge 工作台与首页共用的压缩区间及可比读数
 * @param position 将会话时间换算为节选内的百分比
 * @param t 按站点语言选择标签
 */
function contextChart(trace, bridge, position, t) {
	const [from] = trace.window;
	const points = trace.contexts;
	const peak = Math.max(1, ...points.map(point => point.value), bridge?.before ?? 0, bridge?.after ?? 0);
	const y = value => (43 - 36 * value / peak).toFixed(2);
	const paths = [];
	for (let i = 0; i < points.length; i++) {
		const first = points[i];
		let path = "M" + first.start + " " + y(first.value);
		while (points[i + 1] && !points[i + 1].breakBefore) {
			const next = points[i + 1];
			path += "H" + next.start;
			if (next.quality !== first.quality) break;
			path += "V" + y(next.value);
			i++;
		}

		// 失败回执可能增加输入柱尚未包含的内容，只在压缩起点接入这一读数
		if (points[i + 1]?.breakBefore && bridge?.interval && points[i].start <= bridge.start && points[i + 1].start === bridge.end) {
			path += "H" + bridge.start;
			if (bridge.before !== undefined) path += "V" + y(bridge.before);
		}
		paths.push(`<path class="area" d="${path}V48H${first.start}Z"/>
			<path class="${first.quality}" d="${path}" vector-effect="non-scaling-stroke"/>`);
	}

	// 独立的 SVG 让单点落差保持固定像素宽度，只有明确计时的区间随时间轴伸缩
	const style = COMPACTION_STYLE;
	const width = bridge?.interval ? "var(--span)" : style.pointWidth + "px";
	const line = bridge?.change ? `<svg class="bridge" aria-hidden="true" style="left:${position(bridge.end)};width:${width}"
		viewBox="0 0 1 48" preserveAspectRatio="none"><line x1="0" y1="${y(bridge.before)}" x2="1" y2="${y(bridge.after)}"
		vector-effect="non-scaling-stroke" stroke="${style.heat}" stroke-width="${style.lineWidth}" stroke-dasharray="${style.dash.join(" ")}"/></svg>` : "";

	// 窗口前的最后一笔占用仅延续到左边界，不修改原始采样时间
	const ends = [{ ...points[0], start: Math.max(from, points[0].start), left: true }];
	if (bridge?.before !== undefined) ends.push({ start: bridge.start, value: bridge.before });
	if (bridge?.after !== undefined) ends.push({ start: bridge.end, value: bridge.after, left: true });
	ends.push(points.at(-1));
	const labels = ends.map(point => {
		const edge = point.left ? "left:" + position(point.start) : "right:calc(100% - " + position(point.start) + ")";
		return `<small class="${point.value < peak / 2 ? "above" : ""}" style="${edge}">${reading(point, t)}</small>`;
	});
	const label = t("Main agent context. Dashed green lines show estimates, solid green lines show measurements.",
		"主助手上下文占用，绿色虚线为估算，绿色实线为实测") +
		(line ? t(" Orange dashes connect compaction readings.", "，橙色虚线连接压缩前后读数") : "");
	return `<div class="context-plot" role="img" aria-label="${label} · ${ends.map(point => reading(point, t)).join(" → ")}" title="${label}">
		<svg aria-hidden="true" viewBox="${from} 0 ${trace.duration} 48" preserveAspectRatio="none">
			${paths.join("")}
		</svg>
		${line}
		${labels.join("")}
	</div>`;
}

/**
 * 按真实时间生成可选中的会话轨道，图中的位置和宽度都用同一把秒尺计算
 * @param trace 从本次演示快照提取的 TAA 时间轴
 * @param lang 当前页面的语言
 * @param t 按站点语言选择标签
 */
export function renderTrace(trace, lang, t) {
	const { tools, readings } = localizeTrace(trace, lang);
	const mark = trace.compaction;
	const bridge = compactionGeometry(mark);
	const drop = bridge?.change && bridge.before > bridge.after ? readings.percent : undefined;
	const change = readings.values ? readings.values + t(" tokens", " Token") : readings.response;
	const compaction = {
		...mark, label: t("Auto-compaction", "自动压缩"),
		subject: change ? change + (drop ? " (−" + drop + ")" : "") : t("No context readings", "无上下文读数"),
		summary: t(mark.retained + " messages kept", "保留 " + mark.retained + " 条消息"),
		// 摘要摘录保留失败证据和授权边界，英文站点沿用工具证据的翻译约定
		lines: t(["Both scale changes failed. Fixed resolution passed.", "Only change the conversion. Keep history and retest at 100%."], mark.text.match(/[^。]+。/g).slice(1, 3))
	};
	const steps = [...tools, compaction].sort((a, b) => a.start - b.start);

	// 图元共享工作台的节选窗口，只有位置要扣除前史，宽度直接按持续时间计算
	const [from, to] = trace.window;
	const length = ms => (ms / trace.duration * 100).toFixed(4) + "%";
	const position = ms => length(ms - from);
	const range = event => "--at:" + position(event.start) + ";--span:" + length(event.end - event.start);
	const current = tools.find(tool => tool.scene === "taa-edit");
	const agent = tools.find(tool => tool.action === "agent.delegate");
	const children = tools.filter(tool => tool.child);
	const maxInput = Math.max(...trace.models.map(item => item.input));
	const maxOutput = Math.max(...trace.models.map(item => item.output));
	const tick = [1000, 2000, 5000, 10000, 15000, 30000, 60000].find(ms => ms * 14 >= trace.duration) ?? 120000;
	const first = Math.ceil(from / tick) * tick;
	const marks = Array.from({ length: 1 + Math.floor((to - first) / tick) }, (_, index) => {
		const at = first + index * tick;
		return `<span style="left:${position(at)}">${at / 1000}s</span>`;
	}).join("");

	// 背景定位的百分比以容器减去单格宽度为基准，主刻度和小刻度都对齐原会话
	const offset = width => ((first - from) / (trace.duration - width) * 100).toFixed(5) + "%";
	const grid = "--tick:" + length(tick) + ";--major:" + offset(tick) + ";--minor:" + offset(tick / 5);
	const style = COMPACTION_STYLE;
	const band = bridge?.interval ?
		`<i class="compaction-band" aria-hidden="true" style="--heat:${style.heat};--opacity:${style.opacity};--edge:${style.edge};--dash:${style.edgeDash[0]}px;--period:${style.edgeDash[0] + style.edgeDash[1]}px"></i>` : "";

	// 首轮授权边界位于末句，第二轮位于首句，悬停可查阅完整请求
	const requests = trace.turns.map((turn, index) => {
		const sentences = turn.text.match(/[^。]+。?/g);
		const instruction = index === 0 ? t("Diagnose it first. Don’t edit the code.", sentences.at(-1)) :
			t("Fix only the coordinate conversion.", sentences[0]);
		const prompt = t(index === 0 ? "On frame 1842, the railing ghosts as the scale drops from 100% to 75%, even with the camera locked. Diagnose it first. Don’t edit the code." :
			"Fix only the coordinate conversion. Keep the history buffer and test the switch back to 100%.", turn.text);
		return `<div class="turn" style="${range(turn)}" title="${escape(prompt)}">
			<span>${String(turn.number).padStart(2, "0")}</span>${escape(instruction)}</div>`;
	}).join("");

	// 两种指标共用采样位置和参与者颜色，切换时各用自己的峰值定标
	const models = trace.models.map(model => {
		const text = [model.child ? t("Subagent", "子代理") : t("Main agent", "主助手"), seconds(model.start),
			t(model.input + " input tokens", "输入 " + model.input + " Token"), t(model.output + " output tokens", "输出 " + model.output + " Token")].join(" · ");
		return `<span class="reading${model.child ? " child" : ""}" role="img" title="${text}" aria-label="${text}"
			style="left:${position(model.start)};--input:${model.input / maxInput * 100}%;--output:${model.output / maxOutput * 100}%">
			<small class="input">${formatTokens(model.input)}</small><small class="output">${formatTokens(model.output)}</small></span>`;
	}).join("");

	/**
	 * 读取游标时刻已上报的主助手占用，子代理调用不改变主助手的窗口
	 * @param step 当前选中的活动
	 */
	function contextAt(step) {
		const time = step === compaction ? step.end : step.start;
		const point = trace.contexts.findLast(item => item.start <= time);
		return point ? reading(point, t) : "—";
	}

	/**
	 * 让短调用也有可以点击的名称，子代理的三个调用嵌在派发区间内
	 * @param tool 时间轴上的工具请求
	 */
	function button(tool) {
		const duration = seconds(tool.end - tool.start);
		const returned = tool.result && t("Response at ", "返回于 ") + seconds(tool.end);
		const label = [tool.label, tool.subject, duration, returned, tool.summary].filter(Boolean).join(" · ");
		const scene = tool.scene ? 'data-scene="' + tool.scene + '"' : "";
		const status = tool.failed ? " ×" : tool.scene === "taa-success" ? " ✓" : "";
		const cls = tool.child ? "nested" : tool === agent ? "dispatch" : tool.failed ? "failed" : "";
		const extra = tool === agent ? `<em> · ${children.length} ${t("calls", "次调用")} · ${duration}</em>` : "";
		return `<button type="button" class="call ${cls}" data-tool="${escape(tool.id)}" data-index="${steps.indexOf(tool)}"
			style="${range(tool)}" data-child="${tool.child}" ${scene} data-time="${seconds(tool.start)}" data-context="${contextAt(tool)}"
			aria-pressed="${tool === current}" aria-controls="trace-detail" aria-label="${escape(label)}" title="${escape(label)}">
			<i${tool.result ? ' class="has-result"' : ""}></i><span>${escape(tool.label + status)}${extra}</span></button>`;
	}
	const commands = tools.filter(tool => !tool.child && tool.action === "command.run").map(button).join("");
	const files = tools.filter(tool => !tool.child && tool.action !== "command.run" && tool !== agent).map(button).join("");
	const records = steps.map(step => "<template>" + detail(step, trace.entry, lang, t) + "</template>").join("");
	const time = bridge?.interval ? seconds(mark.start) + " – " + seconds(mark.end) : seconds(mark.start);
	const hint = [compaction.label, time, change, drop && readings.released, compaction.summary].filter(Boolean).join(" · ");
	const caption = [compaction.label, drop && "−" + drop, mark.duration !== undefined && seconds(mark.duration)].filter(Boolean).join(" · ");

	return `<section class="trace" aria-labelledby="trace-title" style="--cursor:${position(current.start)};${grid};--begin:${position(mark.start)};--span:${length(mark.end - mark.start)}">
		<div class="trace-head">
			<h2 id="trace-title"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h10M6 11h14M9 17h6M18 17h3" stroke-width="3"/></svg>${escape(t("TAA ghosting after a resolution change", trace.title))}</h2>
			<span>Claude Code <i>/</i> UED <i>·</i> ${t("Simulated excerpt", "模拟会话节选")}</span>
			<div class="totals">${seconds(trace.duration)}<i>/</i>${trace.count} ${t("activities", "条活动")}<i>/</i>${tools.length} ${t("tool calls", "次工具调用")}</div>
			<button class="play" type="button" aria-pressed="false" title="${t("Replay calls and compaction in order, 2.5 seconds per step", "依次回放工具调用和上下文压缩，每项停留 2.5 秒")}">
				<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5 14 8 3 14.5Z"/><path d="M3 2h3.5v12H3zm6.5 0H13v12H9.5z"/></svg>
				<span>${t("Replay", "逐项回放")}</span>
			</button>
		</div>
		<div class="scope" tabindex="0" aria-label="${t("Session timeline. Use the left and right arrow keys to select an activity.", "会话执行时间线，按左右方向键逐个选择活动")}">
			<div class="chart">
				<div class="lane axis"><span>${t("Elapsed", "相对时间")}</span><div>${marks}</div></div>
				<div class="lane turns"><span>${t("Prompts", "用户指令")}</span><div>${requests}</div></div>
				<div class="lane tokens"><span>
					<select aria-label="${t("Switch token metric", "切换 Token 指标")}">
						<option value="input">${t("Input tokens", "输入 Token")}</option>
						<option value="output">${t("Output tokens", "输出 Token")}</option>
					</select>
					<small class="input">0–${formatTokens(maxInput)}</small><small class="output">0–${formatTokens(maxOutput)}</small>
				</span><div>${models}</div></div>
				<div class="lane context"><span>${t("Context", "上下文占用")}<small>${contextAt(current)}</small></span>${contextChart(trace, bridge, position, t)}</div>
				<div class="lane compactions"><span>${t("Compaction", "上下文压缩")}</span><div>${band}
					<button type="button" data-scene="${mark.scene}" data-index="${steps.indexOf(compaction)}" style="--at:${position(mark.end)}"
						data-time="${seconds(mark.end)}" data-context="${contextAt(compaction)}" aria-pressed="false" aria-controls="trace-detail"
						aria-label="${hint}" title="${hint}">${drop ? "↘ " : ""}${caption}</button>
				</div></div>
				<div class="lane files"><span>${t("Files", "文件操作")}</span><div>${files}</div></div>
				<div class="lane commands"><span>${t("Shell", "终端命令")}</span><div>${commands}</div></div>
				<div class="lane agents"><span>${t("Subagent", "子代理")}</span><div>
					${button(agent)}${children.map(button).join("")}
				</div></div>
				<div class="cursor" aria-hidden="true"><span>${seconds(current.start)}</span></div>
			</div>
		</div>
		<div class="inspector">
			<div class="stepper">
				<button type="button" data-step="-1" aria-label="${t("Previous activity", "上一条活动")}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 4-6 6 6 6"/></svg></button>
				<button type="button" data-step="1" aria-label="${t("Next activity", "下一条活动")}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 4 6 6-6 6"/></svg></button>
			</div>
			<div id="trace-detail" aria-live="polite" aria-atomic="true">${detail(current, trace.entry, lang, t)}</div>
		</div>
		${records}
	</section>`;
}
