import { getLocale, setLocale } from "../../packages/i18n/index.ts";
import { selectPlugin } from "../workbench/messages.ts";
import { receiptText } from "../workbench/receipt-text.ts";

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
 * 从调用和回执生成详情，固定教学场景优先使用跨版本链接
 * @param tool 当前工具的标识、摘要和两行证据
 * @param entry 公开会话入口
 * @param lang 完整工作台打开后使用的语言
 * @param t 按站点语言选择标签
 */
function detail(tool, entry, lang, t) {
	const location = new URLSearchParams({ entry, entity: tool.id, tab: "events", inspect: "details" });
	const href = tool.scene ? "./demo/?scene=" + tool.scene + "&lang=" + lang : "./demo/?lang=" + lang + "#" + location;
	const lines = tool.lines.map(line => {
		const kind = line.startsWith("+ ") ? "plus" : line.startsWith("- ") ? "minus" : tool.failed ? "error" : "";
		return '<code class="' + kind + '">' + escape(line) + "</code>";
	}).join("");
	return `<div class="activity">
		<div><b>${escape(tool.label)}</b><span>#${tool.sequence}</span><span>${seconds(tool.end - tool.start)}</span>${tool.summary ? `<span class="result">${escape(tool.summary)}</span>` : ""}</div>
		<samp>${escape(tool.subject)}</samp>
	</div>
	<div class="excerpt">${lines}</div>
	<a href="${escape(href)}">${t("Open in workbench", "在工作台查看")} <span>↗</span></a>`;
}

/**
 * 构建时复用工作台的单行结果和插件词典，主页无需在浏览器中加载快照或解析工具输出
 * @param trace 含已配对回执和来源插件的演示时间轴
 * @param lang 站点语言标签
 */
function localizedTools(trace, lang) {
	const previous = getLocale();
	try {
		setLocale(lang);
		selectPlugin(trace.source.id, trace.source.translations, trace.source.messages);
		return trace.tools.map(tool => {
			// 英文首页翻译合成的子代理说明，工作台保留原文
			if (tool.title === "Agent" && lang === "en") return {
				...tool, subject: "Check TAA bindings and the history swap",
				lines: ["Slot b2 still holds the previous frame’s dimensions.", "The swap and size update follow DispatchResolve."]
			};
			const summary = !tool.failed && tool.result && receiptText(tool.result, "primary");
			return { ...tool, summary };
		});
	} finally {
		selectPlugin("");
		setLocale(previous);
	}
}

/**
 * 按真实时间生成可选中的会话轨道，图中的位置和宽度都用同一把秒尺计算
 * @param trace 从本次演示快照提取的 TAA 时间轴
 * @param lang 当前页面的语言
 * @param t 按站点语言选择标签
 */
export function renderTrace(trace, lang, t) {
	const tools = localizedTools(trace, lang);

	// 留出末个响应的刻度空间，所有工具仍依照未取整的毫秒数定位
	const scale = Math.ceil((trace.duration + 500) / 5000) * 5000;
	const position = ms => (ms / scale * 100).toFixed(4) + "%";
	const range = event => "--at:" + position(event.start) + ";--span:" + position(event.end - event.start);
	const current = tools.find(tool => tool.scene === "taa-edit");
	const agent = tools.find(tool => tool.title === "Agent");
	const children = tools.filter(tool => tool.child);
	const max = Math.max(...trace.models.map(item => item.output));
	const marks = Array.from({ length: scale / 5000 + 1 }, (_, index) =>
		`<span style="left:${position(index * 5000)}">${index * 5}s</span>`).join("");

	// 首轮授权边界位于末句，第二轮位于首句，悬停可查阅完整请求
	const requests = trace.turns.map((turn, index) => {
		const sentences = turn.text.match(/[^。]+。?/g);
		const instruction = index === 0 ? t("Diagnose it first. Don’t edit the code.", sentences.at(-1)) :
			t("Fix only the coordinate conversion.", sentences[0]);
		const prompt = t(index === 0 ? "On frame 1842, the railing ghosts as the scale drops from 100% to 75%, even with the camera locked. Diagnose it first. Don’t edit the code." :
			"Fix only the coordinate conversion. Keep the history buffer and test the switch back to 100%.", turn.text);
		return `<div class="turn" style="${range(turn)}" title="${escape(prompt)}">
			<span>0${index + 1}</span>${escape(instruction)}</div>`;
	}).join("");

	// 输出量只在模型返回时有采样，用离散的列表示，避免把两次读数之间的间隔误作持续生成
	const models = trace.models.map(model => {
		const text = (model.child ? t("Subagent", "子代理") : t("Main agent", "主助手")) + " · " + seconds(model.start) + " · " + model.output + " tokens";
		return `<span class="reading${model.child ? " child" : ""}" style="left:${position(model.start)};height:${model.output / max * 100}%"
			title="${text}" aria-label="${text}"><small>${model.output}</small></span>`;
	}).join("");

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
		return `<button type="button" class="call ${cls}" data-tool="${escape(tool.id)}" data-index="${tools.indexOf(tool)}"
			style="${range(tool)}" data-child="${tool.child}" ${scene} data-time="${seconds(tool.start)}"
			aria-pressed="${tool === current}" aria-controls="trace-detail" aria-label="${escape(label)}" title="${escape(label)}">
			<i${tool.result ? ' class="has-result"' : ""}></i><span>${escape(tool.label + status)}${extra}</span></button>`;
	}
	const commands = tools.filter(tool => !tool.child && tool.title === "Bash").map(button).join("");
	const files = tools.filter(tool => !tool.child && tool.title !== "Bash" && tool !== agent).map(button).join("");
	const records = tools.map(tool => "<template>" + detail(tool, trace.entry, lang, t) + "</template>").join("");

	return `<section class="trace" aria-labelledby="trace-title" style="--cursor:${position(current.start)};--tick:${position(5000)}">
		<div class="trace-head">
			<h2 id="trace-title"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h10M6 11h14M9 17h6M18 17h3" stroke-width="3"/></svg>${escape(t("TAA ghosting after a resolution change", trace.title))}</h2>
			<span>Claude Code <i>/</i> UED</span>
			<div class="totals">${seconds(trace.duration)}<i>/</i>${trace.count} ${t("activities", "条活动")}<i>/</i>${tools.length} ${t("tool calls", "次工具调用")}</div>
			<button class="play" type="button" aria-pressed="false" title="${t("Replay calls in order, 2.5 seconds per step", "按调用顺序逐项展示，每项停留 2.5 秒")}">
				<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 1.5 14 8 3 14.5Z"/><path d="M3 2h3.5v12H3zm6.5 0H13v12H9.5z"/></svg>
				<span>${t("Replay", "逐项回放")}</span>
			</button>
		</div>
		<div class="scope" tabindex="0" aria-label="${t("Session timeline. Use the left and right arrow keys to select a call.", "会话执行时间线，按左右方向键逐个选择工具")}">
			<div class="chart">
				<div class="lane axis"><span>${t("Elapsed", "相对时间")}</span><div>${marks}</div></div>
				<div class="lane turns"><span>${t("Prompts", "用户指令")}</span><div>${requests}</div></div>
				<div class="lane outputs"><span>${t("Output", "模型输出")}<small>Tokens</small></span><div>${models}</div></div>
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
				<button type="button" data-step="-1" aria-label="${t("Previous tool call", "上一次工具调用")}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 4-6 6 6 6"/></svg></button>
				<button type="button" data-step="1" aria-label="${t("Next tool call", "下一次工具调用")}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 4 6 6-6 6"/></svg></button>
			</div>
			<div id="trace-detail" aria-live="polite" aria-atomic="true">${detail(current, trace.entry, lang, t)}</div>
		</div>
		${records}
	</section>`;
}
