import DOMPurify from "dompurify";
import { marked } from "marked";
import { type IconNode, Aperture, UserRound, Terminal, Wrench, FileDiff, Network, Layers3, Play,
	CircleCheck, CircleDashed, Globe, ArrowUpRight, ChevronRight, X, Unplug, PanelsTopLeft, MessageSquare,
	ShieldQuestion, History, Eye, TriangleAlert } from "lucide";
import { providerRoutes } from "../shared/provider.js";
import type { TDisplayEntry, TDisplayRound } from "../shared/replay.js";
import { clock, duration, el, icon } from "./view.js";

/** 原生会话的时间线筛选项，数组下标对应分组编号 */
export const groups = ["全部", "消息", "工具调用", "执行事件"];

/** UED 宿主记录的时间线筛选项，数组下标对应分组编号 */
export const hostGroups = ["全部", "会话", "历史加载", "权限", "执行", "文件追踪", "缺口"];

/**
 * 判断时间线条目是否包含指向 UED 会话的链接
 * @param item 待检查的时间线条目
 */
export function linkedHost(item: TDisplayEntry): boolean {
	for (const link of item.links ?? []) if (link.href.startsWith("#" + providerRoutes.ued.path + "/")) return true;
	return false;
}

/**
 * 根据宿主事件和所在请求确定时间线筛选分组
 * @param item 时间线条目
 * @param round 宿主记录所属的请求范围
 * @returns 对应的 hostGroups 数组下标
 */
export function hostGroup(item: TDisplayEntry, round: TDisplayRound): number {
	// 证据缺口优先单列，加载历史时收到的其他事件归入历史加载
	if (item.kind === "ued_gap") return 6;
	if (item.kind === "ued_history" || round.kind === "load") return 2;
	if (item.kind === "ued_permission") return 3;
	if (item.kind === "ued_change" || item.kind === "ued_watch") return 5;

	// 仅将提问期间的工具事件归入执行，避免把权限决定或文件监听当作执行记录
	if (round.kind === "prompt" && item.kind === "ued_tool") return 4;
	return 1;
}

/**
 * 确定原生时间线条目所属的筛选分组
 * @param item 时间线条目
 * @returns 对应的 groups 数组下标
 */
export function group(item: TDisplayEntry): number {
	if (item.kind === "UserMessage" || item.kind === "AgentMessage" || item.kind === "AgentTask") return 1;
	if (item.kind.includes("_call")) return 2;
	return 3;
}

/**
 * 按照事件类型选择图标
 * @param item 时间线条目
 */
function shape(item: TDisplayEntry): IconNode {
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
 * 将助手的 Markdown 正文转换为可展示的文档片段
 * @param text 已选取的助手正文
 */
function markdown(text: string): DocumentFragment {
	const html = marked.parse(text, { async: false, breaks: true });

	// 仅保留排版所需的标签，去除链接地址、外部资源和交互控件
	return DOMPurify.sanitize(html, {
		RETURN_DOM_FRAGMENT: true,
		ALLOWED_TAGS: ["p", "br", "strong", "em", "del", "code", "pre", "blockquote", "ul", "ol", "li", "h1", "h2", "h3",
			"h4", "h5", "h6", "hr", "table", "thead", "tbody", "tr", "td", "th", "a"],
		ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false,
	}) ?? document.createDocumentFragment();
}

/**
 * 创建显示来源位置和关联数量的时间线标记
 * @param item 时间线条目
 * @param source 所在分组的默认来源短名，如 `A`、`W1`
 */
function badge(item: TDisplayEntry, source: string): HTMLElement {
	const lines: string[] = [];
	const host = item.kind.startsWith("ued_");

	// 原生条目仅列出当前来源的行号，宿主观察可汇集多个文件的记录
	for (const ref of item.lines) {
		if (!host && ref.source && ref.source !== source) continue;
		lines.push(String(ref.line) + (ref.block == null ? "" : "[" + ref.block + "]"));
	}

	// 宿主条目显示首个来源位置和其余记录数，结构化位置优先于行号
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

	// 同行多次调用需要保留块号，用箭头区分调用与返回
	if (item.kind === "function_call" && item.lines[0]?.block !== undefined) {
		const address = source + " · L" + lines.join(" → L");
		const chip = el("span", "ref blocks", address);
		chip.title = address;
		return chip;
	}

	// 普通记录按行号升序展示，即使检查器默认先打开后写入的消息
	if (lines.length === 2 && item.lines[0]!.line > item.lines[1]!.line) lines.reverse();
	return el("span", "ref", source + " · L" + lines.join(", "));
}

/**
 * 创建一条可选中的消息、执行条目或轮次分隔线
 * @param item 时间线条目
 * @param round 所属轮次
 * @param index 当前视图中筛选前的轮次序号，从 1 开始
 * @param child 可供进入的子代理文件短名，如 `S1`
 */
export function tile(item: TDisplayEntry, round: TDisplayRound, index: number, child?: string): HTMLElement {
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

	// 轮次起点仅显示序号、时间和来源位置
	if (item.kind === "task_started") {
		row.append(el("b", "", "第 " + index + " 轮"), el("span", "", clock(item.time, true)), address);
		return row;
	}
	const glyph = el("span", "glyph");
	glyph.append(icon(shape(item)));
	const area = el("div", "area");
	const info = el("div", "info");
	info.append(title);

	// 关联宿主的原生条目保留原有分类，额外显示 UED 标记
	if (linkedHost(item) && !item.kind.startsWith("ued_")) info.append(el("span", "host-chip", "UED"));
	if (type === 1) {
		info.append(at, el("span", "grow"), address);
		area.append(info);
		const body = el("div", "body");

		// 仅助手消息使用受限的 Markdown 排版，其他消息按纯文本显示
		if (item.kind === "AgentMessage") body.append(markdown(item.text));
		else body.textContent = item.text;
		area.append(body);
	} else {
		if (item.status) {
			// 只高亮已知的成功或返回状态，其他状态沿用待确认样式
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
