import DOMPurify from "dompurify";
import { marked } from "marked";
import { type IconNode, Aperture, UserRound, Terminal, Wrench, FileDiff, Network, Layers3, Play,
	CircleCheck, CircleDashed, Globe, ArrowUpRight, ChevronRight, X, Unplug, PanelsTopLeft, MessageSquare,
	ShieldQuestion, History, Eye, TriangleAlert } from "lucide";
import type { IEntry, IRound } from "./model.js";
import { clock, duration, el, icon } from "./view.js";

export const groups = ["全部", "消息", "工具调用", "执行事件"];
export const hostGroups = ["全部", "会话", "历史加载", "权限", "执行", "文件追踪", "缺口"];

/**
 * 原生条目有指向宿主的入口时，保留其原有分类，同时允许单独筛选这些关联
 * @param item 原生条目
 */
export function linkedHost(item: IEntry): boolean {
	for (const link of item.links ?? []) if (link.href.startsWith("#/ued/sessions/")) return true;
	return false;
}

/**
 * 宿主观察按记录语义归类，历史通知、文件监听和权限决定都不能证明发生了执行
 * @param item 时间线条目
 * @param round 宿主记录所属的请求范围
 */
export function hostGroup(item: IEntry, round: IRound): number {
	if (item.kind === "ued_gap") return 6;
	if (item.kind === "ued_history" || round.kind === "load") return 2;
	if (item.kind === "ued_permission") return 3;
	if (item.kind === "ued_change" || item.kind === "ued_watch") return 5;
	if (round.kind === "prompt" && item.kind === "ued_tool") return 4;
	return 1;
}

/**
 * 把模型调用和独立执行条目分开计数
 * @param item 时间线条目
 */
export function group(item: IEntry): number {
	if (item.kind === "UserMessage" || item.kind === "AgentMessage" || item.kind === "AgentTask") return 1;
	if (item.kind.includes("_call")) return 2;
	return 3;
}

/**
 * 按照事件类型选择图标
 * @param item 时间线条目
 */
function shape(item: IEntry): IconNode {
	switch (item.kind) {
		case "ued_session": return PanelsTopLeft;
		case "ued_tool": return Wrench;
		case "ued_change": return FileDiff;
		case "ued_permission": return ShieldQuestion;
		case "ued_gap": return TriangleAlert;
		case "ued_history": return History;
		case "ued_watch": return Eye;
		case "ued_message": return MessageSquare;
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
function badge(item: IEntry, source: string): HTMLElement {
	const lines: string[] = [];
	const host = item.kind.startsWith("ued_");
	for (const ref of item.lines) {
		if (!host && ref.source && ref.source !== source) continue;
		lines.push(String(ref.line) + (ref.block == null ? "" : "[" + ref.block + "]"));
	}
	if (host) {
		const first = item.lines[0];
		const chip = el("span", "ref evidence-ref");
		if (first) {
			const location = first.location || "L" + lines[0];
			chip.textContent = (first.source ?? source) + " · " + location;
			if (lines.length > 1) chip.append(el("span", "", "+" + (lines.length - 1)));
			chip.title = chip.textContent + " · 共 " + lines.length + " 条来源记录";
		}
		return chip;
	}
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
export function tile(item: IEntry, round: IRound, index: number, child?: string): HTMLElement {
	const type = group(item);
	const row = el("article", "entry type" + type + " " + item.kind);
	if (item.kind.startsWith("ued_")) row.classList.add("observation");
	if (round.kind === "load") row.classList.add("backfill");
	row.dataset.key = item.key;
	row.tabIndex = 0;
	row.setAttribute("role", "button");
	row.setAttribute("aria-pressed", "false");
	const at = el("time", "", item.clock ?? (item.time == null && item.kind.startsWith("ued_") ? "" : clock(item.time)));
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
	if (linkedHost(item) && !item.kind.startsWith("ued_")) info.append(el("span", "host-chip", "UED"));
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
			const summary = el("div", item.kind === "ued_message" ? "body" : "snippet", item.text);
			summary.title = item.text;
			area.append(summary);
		}
		row.append(el("span", "rail"));
	}
	row.append(glyph, area);
	if (type !== 1) row.append(icon(ChevronRight));
	return row;
}
