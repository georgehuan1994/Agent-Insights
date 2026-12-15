import DOMPurify from "dompurify";
import { marked } from "marked";
import { type IconNode, Aperture, UserRound, Terminal, Wrench, FileDiff, Network, Layers3, Play,
	CircleCheck, CircleDashed, Globe, ArrowUpRight, ChevronRight, X, Unplug } from "lucide";
import type { Entry, Round } from "./model.js";
import { clock, duration, el, icon } from "./view.js";

export const groups = ["全部", "消息", "工具调用", "执行事件"];

/**
 * 把模型调用和独立执行条目分开计数
 * @param item 时间线条目
 */
export function group(item: Entry): number {
	if (item.kind === "UserMessage" || item.kind === "AgentMessage" || item.kind === "AgentTask") return 1;
	if (item.kind.includes("_call")) return 2;
	return 3;
}

/**
 * 按照事件类型选择图标
 * @param item 时间线条目
 */
function shape(item: Entry): IconNode {
	switch (item.kind) {
		case "AgentTask":
		case "TaskNotification": return Network;
		case "AgentMessage": return Aperture;
		case "UserMessage": return UserRound;
		case "FileChange": return FileDiff;
		case "CommandExecution": return Terminal;
		case "ContextCompaction": return Layers3;
		case "Extension": return Globe;
		case "task_started": return Play;
		case "task_complete": return CircleCheck;
		case "turn_aborted": return X;
		case "McpToolCall": return Unplug;
		default: return item.peer ? Network : group(item) === 2 ? Wrench : CircleDashed;
	}
}

/**
 * 只渲染 Markdown 的排版标签，不允许加载外部资源、链接或交互控件
 * @param text 已选取的助手正文
 */
function markdown(text: string): DocumentFragment {
	const html = marked.parse(text, { async: false, breaks: true });
	return DOMPurify.sanitize(html, {
		RETURN_DOM_FRAGMENT: true,
		ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "code", "pre", "blockquote", "ul", "ol", "li", "h1", "h2", "h3",
			"h4", "h5", "h6", "hr", "table", "thead", "tbody", "tr", "td", "th", "a"],
		ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false,
	}) ?? document.createDocumentFragment();
}

/**
 * 展示对应的物理行号
 * @param item 时间线条目
 * @param source 所在文件的短名
 */
function badge(item: Entry, source: string): HTMLElement {
	const lines: string[] = [];
	for (const ref of item.lines) lines.push(String(ref.line) + (ref.block == null ? "" : "[" + ref.block + "]"));
	if (item.kind === "function_call" && item.lines[0]?.block !== undefined) {
		const address = source + " · L" + lines.join(" → L");
		const chip = el("span", "ref blocks", address);
		chip.title = address;
		return chip;
	}
	if (lines.length === 2 && item.lines[0]!.line > item.lines[1]!.line) lines.reverse();
	return el("span", "ref", source + " · L" + lines.join(", "));
}

/**
 * 创建一条可选中的消息、执行条目或轮次分隔线
 * @param item 时间线条目
 * @param round 所属轮次
 * @param index 当前线程内的轮次序号
 * @param child 可供进入的子文件标记
 */
export function tile(item: Entry, round: Round, index: number, child?: string): HTMLElement {
	const type = group(item);
	const row = el("article", "entry type" + type + " " + item.kind);
	row.dataset.key = item.key;
	row.tabIndex = 0;
	row.setAttribute("role", "button");
	row.setAttribute("aria-pressed", "false");
	const at = el("time", "", clock(item.time));
	const title = el("strong", "", item.title);
	const address = badge(item, round.source);
	if (item.kind === "task_started") {
		row.append(el("b", "", "第 " + index + " 轮"), el("span", "", clock(item.time, true)), address);
		return row;
	}
	const glyph = el("span", "glyph");
	glyph.append(icon(shape(item)));
	const area = el("div", "area");
	const info = el("div", "info");
	info.append(title);
	if (type === 1) {
		info.append(at, el("span", "grow"), address);
		area.append(info);
		const body = el("div", "body");
		if (item.kind === "AgentMessage") body.append(markdown(item.text));
		else body.textContent = item.text;
		area.append(body);
	} else {
		if (item.status) {
			const positive = ["exit 0", "completed", "已返回", "success"].includes(item.status);
			const status = el("span", "status " + (positive ? "positive" : "pending"),
				item.status === "completed" ? "已完成" : item.status);
			info.append(status);
		}
		if (item.duration != null) info.append(el("span", "duration", duration(item.duration)));
		if (child) {
			const go = el("button", "child", "进入 " + child);
			go.dataset.child = child;
			go.append(icon(ArrowUpRight));
			info.append(go);
		}
		info.append(el("span", "grow"), address, at);
		area.append(info);
		if (item.text) {
			const summary = el("div", "snippet", item.text);
			summary.title = item.text;
			area.append(summary);
		}
		row.append(el("span", "rail"));
	}
	row.append(glyph, area);
	if (type !== 1) row.append(icon(ChevronRight));
	return row;
}
