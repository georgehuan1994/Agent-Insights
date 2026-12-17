import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, X, CircleDot, FileDiff, MessageSquare, Bot, Wrench, Layers, ShieldCheck, Terminal, Eye, Cpu, type LucideIcon } from "lucide-react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { Entity } from "@agent-insights/sdk";

/** 统一的类别视觉标识，用于轨道、行与检查器 */
export const groups: Record<string, [string, LucideIcon]> = {
	turn: ["轮次", Layers], message: ["消息", MessageSquare], model: ["模型", Cpu], agent: ["代理", Bot],
	tool: ["工具", Wrench], command: ["命令", Terminal], permission: ["权限", ShieldCheck],
	file: ["文件", FileDiff], observation: ["观察", Eye], event: ["事件", CircleDot]
};

/** 展示状态不改变插件的结果判定 */
export const outcomes = { success: "成功", failed: "失败", pending: "等待", cancelled: "取消", denied: "拒绝", unknown: "未知" };

/**
 * 用语义类别分配图标和轨道，观察记录独立显示
 * @param row 当前活动
 */
export function group(row: Pick<Entity, "type" | "kind">): string {
	if (row.type === "observation") return "observation";
	const kind = row.kind.toLowerCase().split(/[.:/]/)[0]!;
	return Object.hasOwn(groups, kind) ? kind : "event";
}

/**
 * 按活动明确给出的时间计算时长
 * @param row 当前活动
 */
export function elapsed(row: Pick<Entity, "duration" | "start" | "end">) {
	return row.duration ?? (row.start !== undefined && row.end !== undefined && row.end >= row.start ? row.end - row.start : undefined);
}

/**
 * 按数量级显示毫秒数
 * @param value 毫秒数，缺失时保留未知
 */
export function duration(value?: number): string {
	if (value === undefined || !Number.isFinite(value)) return "—";
	if (Math.abs(value) < 1_000) return `${+value.toFixed(2)} ms`;
	if (Math.abs(value) < 60_000) return `${+(value / 1_000).toFixed(2)} s`;
	return `${Math.trunc(value / 60_000)}m ${Math.floor(Math.abs(value % 60_000) / 1_000)}s`;
}

/**
 * 保留时钟类别，禁止将局部时刻解作 UTC 时间
 * @param row 含时间戳的活动
 */
export function time(row: Pick<Entity, "clock" | "start">): string {
	if (row.start === undefined) return "—";
	if (row.clock && row.clock !== "unix") return `${row.start} ms`;
	const d = new Date(row.start);
	return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
}

/**
 * 将数据格式化为可复制文本
 * @param value 可能未记录的字段
 */
export function format(value: unknown): string {
	return value === undefined ? "未记录" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/**
 * 读取本机界面偏好，损坏或禁用存储时使用缺省值
 * @param key 偏好名称
 * @param fallback 偏好的默认值
 */
export function pref<T>(key: string, fallback: T): T {
	try {
		return JSON.parse(localStorage.getItem("ai." + key) ?? "null") ?? fallback;
	} catch {
		return fallback;
	}
}

/**
 * 界面偏好持久化，禁用本机存储时仍可在本页使用
 * @param key 偏好名称
 * @param value 仅保存显示选项与不透明的入口标识
 */
export function save(key: string, value: unknown) {
	try {
		localStorage.setItem("ai." + key, JSON.stringify(value));
	} catch {
		// 隐私浏览模式下保留内存状态
	}
}

/** 图标按钮属性 */
interface IButton {
	/** 无障碍名称及悬浮提示 */
	label: string;

	/** 图标 */
	icon: LucideIcon;

	/** 触发动作 */
	onClick: () => void;

	/** 是否处于按下状态 */
	active?: boolean;

	/** 是否禁用 */
	disabled?: boolean;
}

/**
 * 渲染带可访问名称的小型工具按钮
 * @param props 按钮状态及动作
 */
export function IconButton({ label, icon: Icon, onClick, active, disabled }: IButton) {
	return <button title={label} aria-label={label} aria-pressed={active} className="square" onClick={onClick} disabled={disabled}><Icon /></button>;
}

/**
 * 显式复制已经脱敏的内容
 * @param props 屏幕上显示的文本或定位链接
 */
export function CopyButton({ text }: {
	/** 复制内容 */
	text: string;
}) {
	const [state, setState] = useState("");
	useEffect(() => {
		if (!state) return;
		const timer = window.setTimeout(() => setState(""), 1600);
		return () => clearTimeout(timer);
	}, [state]);
	return <button title="复制" aria-label="复制" className="square copy" onClick={() => {
		navigator.clipboard.writeText(text).then(() => setState("已复制"), () => setState("复制失败"));
	}}>{state ? <small role="status">{state}</small> : <Copy />}</button>;
}

/**
 * 渲染对话中的安全 Markdown，不加载外部资源
 * @param props 插件提供的文字
 */
export function Markdown({ text }: {
	/** 原始文本 */
	text: string;
}) {
	const html = DOMPurify.sanitize(marked.parse(text, { async: false }), {
		ALLOWED_TAGS: ["p", "em", "strong", "s", "ol", "ul", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "th", "tr", "td", "pre", "code", "blockquote", "hr", "br"],
		ALLOWED_ATTR: []
	});
	return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** 模态面板内容 */
interface IDialog {
	/** 面板名称 */
	title: string;

	/** 关闭动作 */
	onClose: () => void;

	/** 主要交互区域 */
	children: ReactNode;
}

/**
 * 提供焦点约束、Escape 和背景关闭
 * @param props 弹窗内容
 */
export function Dialog({ title, onClose, children }: IDialog) {
	const ref = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		ref.current?.showModal();
		ref.current?.querySelector("input")?.focus();
	}, []);
	return <dialog ref={ref} onCancel={onClose} aria-label={title} onClick={event => event.target === ref.current && onClose()}>
		<section><div className="bar"><b>{title}</b><i /><IconButton label="关闭" icon={X} onClick={onClose} /></div>{children}</section>
	</dialog>;
}
