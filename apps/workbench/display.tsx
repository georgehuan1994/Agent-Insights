import { getLocale, tr } from "./i18n.ts";
import { embedded } from "./host.ts";
import { w } from "./messages.ts";
import { useEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { Dialog as Modal, Popover, Tabs as Tab, Tooltip } from "radix-ui";
import { buttonWeight, CaretRight, Check, Copy, CopyFailed, groups, statusIcons, X, type Icon } from "./icons.ts";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { IDecodedEntity } from "@agent-insights/sdk";

/** 展示状态不改变插件的结果判定 */
export const outcomes = { success: "success", failed: "failed", pending: "pending", cancelled: "canceled2", denied: "denied3", unknown: "unknown" } as const;

/**
 * 用插件明确标记的操作用途分配图标和轨道，缺省时沿用事实类型和活动类别
 * @param row 当前活动
 */
export function group(row: Pick<IDecodedEntity, "type" | "kind" | "attributes">): string {
	// 压缩检查点可能来自观察事件，仍与有完整起止时间的压缩共用入口
	if (row.kind === "compaction") return "compaction";

	// VS Code 的工具卡片仍是观察记录，展示用途不会改变原始类型或计时
	const track = row.attributes?.track;
	if (typeof track === "string" && Object.hasOwn(groups, track)) return track;
	if (row.type === "observation") return "observation";
	const kind = row.kind.toLowerCase().split(/[.:/]/)[0]!;
	return Object.hasOwn(groups, kind) ? kind : "event";
}

/**
 * 返回列表与详情标题使用的耗时，已区分工具计时来源时与时间轴保持一致
 * @param row 当前活动
 */
export function elapsed(row: Pick<IDecodedEntity, "duration" | "start" | "end" | "attributes">) {
	// 调用至返回包含调度和等待，工具回执中的独立执行耗时仍可在详情查看
	const span = row.start !== undefined && row.end !== undefined && row.end >= row.start ? row.end - row.start : undefined;
	return typeof row.attributes?.wallDuration === "number" ? span ?? row.duration : row.duration ?? span;
}

/**
 * 按数量级显示毫秒数
 * @param value 毫秒数，缺失时保留未知
 */
export function duration(value?: number): string {
	if (value === undefined || !Number.isFinite(value)) return "—";
	if (Math.abs(value) < 1_000) return tr("web.milliseconds", "{n} ms", "{n} ms", { n: +value.toFixed(2) });
	if (Math.abs(value) < 60_000) return tr("web.seconds", "{n} s", "{n} s", { n: +(value / 1_000).toFixed(2) });
	return tr("web.minutesSeconds", "{m}m {s}s", "{m}m {s}s", { m: Math.trunc(value / 60_000), s: Math.floor(Math.abs(value % 60_000) / 1_000) });
}

let formatter: Intl.DateTimeFormat | undefined;
let timeLocale = "";

/**
 * 保留时钟类别，禁止将局部时刻解作 UTC 时间
 * @param row 含时间戳的活动
 */
export function time(row: Pick<IDecodedEntity, "clock" | "start">): string {
	if (row.start === undefined) return "—";
	if (row.clock && row.clock !== "unix") return tr("web.milliseconds", "{n} ms", "{n} ms", { n: row.start });

	// 跨大量可见行复用当前语言的时间格式器，明确使用本机时区及毫秒精度
	if (!formatter || timeLocale !== getLocale()) {
		timeLocale = getLocale();
		formatter = new Intl.DateTimeFormat(timeLocale, {
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, hourCycle: "h23",
			hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3
		});
	}
	return formatter.format(row.start);
}

/**
 * 将数据格式化为可复制文本
 * @param value 可能未记录的字段
 */
export function format(value: unknown): string {
	return value === undefined ? w("notRecorded") : typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/**
 * 读取本机界面偏好，损坏或禁用存储时使用缺省值
 * @param key 偏好名称
 * @param fallback 偏好的默认值
 */
export function pref<T>(key: string, fallback: T): T {
	// 文档中的每个例子都从相同列宽和显示选项开始，避免继承同源完整演示的偏好
	if (embedded) return fallback;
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
	// 嵌入实例只在本组件的 React 状态中保留改动
	if (embedded) return;
	try {
		localStorage.setItem("ai." + key, JSON.stringify(value));
	} catch {
		// 隐私浏览模式下保留内存状态
	}
}

/** 事件行的固定高度，虚拟列表和样式共用同一像素值 */
export const ROW_HEIGHT = 24;

/** 在工具栏与命令列表中统一显示当前平台的快捷键前缀 */
export const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl ";

/** 图标继承按钮颜色，置顶和书签根据激活状态切换字重 */
interface IButton extends ComponentPropsWithRef<"button"> {
	/** 无障碍名称及悬浮提示 */
	label: string;

	/** 操作图标 */
	icon: Icon;

	/** 提示优先出现的方向，竖向排列的按钮向右显示以免挡住相邻图标 */
	tipSide?: ComponentPropsWithRef<typeof Tooltip.Content>["side"];

	/** 是否水平翻转图标，用于区分打开左侧或右侧面板 */
	mirrored?: boolean;

	/** 是否为已激活的切换项，普通命令省略 */
	active?: boolean;
}

/**
 * 让浮层在当前工作台内继承主题
 * @returns 页面挂载前由 Radix 使用默认容器
 */
export function portal() {
	return document.querySelector<HTMLElement>(".shell");
}

/**
 * 转发触发器属性和焦点引用，让工具提示与菜单共用按钮
 * @param props 操作名称、图标与原生按钮属性
 */
export function IconButton({ label, icon: Icon, active, mirrored, tipSide, className = "", ...props }: IButton) {
	return <Tooltip.Root>
		<Tooltip.Trigger asChild>
			<button type="button" className={"square " + className} aria-label={label} aria-pressed={active} {...props}>
				<Icon mirrored={mirrored} weight={buttonWeight(Icon, active)}/>
			</button>
		</Tooltip.Trigger>
		<Tooltip.Portal container={portal()}>
			<Tooltip.Content className="tip" side={tipSide} sideOffset={5} collisionPadding={6}>{label}</Tooltip.Content>
		</Tooltip.Portal>
	</Tooltip.Root>;
}

/**
 * 区分异常、拒绝与等待，成功项使用普通文字便于扫读
 * @param props 原始执行结果
 */
export function Status({ value }: {
	/** 插件确认的结果，缺失时显示占位符 */
	value: IDecodedEntity["outcome"];
}) {
	return <span className={"outcome " + (value ?? "unknown")}>{value && statusIcons[value]}{value ? w(outcomes[value]) : "—"}</span>;
}

/**
 * 显式复制已经脱敏的内容，短暂反馈期间不改变按钮宽度
 * @param props 复制对象与操作说明
 */
export function CopyButton({ text, label = w("copyContent") }: {
	/** 屏幕上显示的文本或定位链接 */
	text: string;

	/** 指明复制目标的操作名 */
	label?: string;
}) {
	const [state, setState] = useState<"" | "copied" | "copyFailed">("");
	useEffect(() => {
		if (!state) return;
		const timer = window.setTimeout(() => setState(""), 1600);
		return () => clearTimeout(timer);
	}, [state]);
	return <span className="copy">
		<IconButton label={state ? w(state) : label} icon={state === "copied" ? Check : state ? CopyFailed : Copy} onClick={async () => {
			try {
				await navigator.clipboard.writeText(text);
				setState("copied");
			} catch {
				setState("copyFailed");
			}
		}}/>
		<span className="sr-only" role="status">{state && w(state)}</span>
	</span>;
}

/**
 * 为原生详情标题添加统一的折叠箭头，展开状态仍由 details 管理
 * @param props 标题内容与原生摘要属性
 */
export function Summary({ children, ...props }: ComponentPropsWithRef<"summary">) {
	return <summary {...props}><CaretRight/>{children}</summary>;
}

/** 同一区域的互斥视图和独立操作 */
interface ITabs<T extends string> {
	/** 视图的可见顺序 */
	items: readonly T[];

	/** 当前视图 */
	value: T;

	/** 由鼠标或方向键激活视图 */
	onChange: (view: T) => void;

	/** 页签组的无障碍名称 */
	label: string;

	/** 页签组左侧的独立控件 */
	leading?: ReactNode;

	/** 自定义页签标题，省略时直接显示视图名称 */
	renderItem: (item: T) => ReactNode;

	/** 需要提示新内容的视图 */
	dot?: T;

	/** 右侧独立于页签的工具 */
	children?: ReactNode;

	/** 当前视图内容 */
	content?: ReactNode;
}

/**
 * 使用 Radix 管理页签焦点与阅读区域的关联
 * @param props 当前选择、页签和面板操作
 */
export function Tabs<T extends string>({ items, value, onChange, label, leading, renderItem, dot, children, content }: ITabs<T>) {
	return <Tab.Root className="tab-root" value={value} onValueChange={v => onChange(v as T)}>
		<div className="bar tabs">
			{leading}
			<Tab.List aria-label={label}>
				{items.map(item => <Tab.Trigger key={item} value={item}>
					{renderItem(item)}{item === dot && <span className="dot"/>}
				</Tab.Trigger>)}
			</Tab.List>
			{children}
		</div>
		<Tab.Content className="tab-body" value={value} tabIndex={-1}>{content}</Tab.Content>
	</Tab.Root>;
}

/** 可切换的工具栏选项面板 */
interface IPopup {
	/** 触发器和面板的共同名称 */
	label: string;

	/** 工具图标 */
	icon: Icon;

	/** 是否展示选项 */
	open: boolean;

	/** 切换显示状态 */
	onOpenChange: (value: boolean) => void;

	/** 设置项与操作按钮 */
	children: ReactNode;
}

/**
 * 以按钮为锚点显示选项，点击外部或按 Esc 时由 Radix 关闭
 * @param props 触发器和选项内容
 */
export function Popup({ label, icon, open, onOpenChange, children }: IPopup) {
	const restoring = useRef(false);
	return <Popover.Root open={open} onOpenChange={onOpenChange}>
		<Popover.Trigger asChild><IconButton label={label} icon={icon} onFocus={event => {
			if (restoring.current) event.preventDefault();
		}}/></Popover.Trigger>
		<Popover.Portal container={portal()}>
			<Popover.Content aria-label={label} className="popup" sideOffset={4} collisionPadding={8} align="end"
				onCloseAutoFocus={() => {
					// Radix 同步归还焦点时避免重开提示框，以免它截获关闭外层面板的下一次 Esc
					restoring.current = true;
					queueMicrotask(() => {restoring.current = false;});
				}}>{children}</Popover.Content>
		</Popover.Portal>
	</Popover.Root>;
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
 * 通过模态焦点范围管理命令搜索和插件面板
 * @param props 弹窗标题、内容和关闭操作
 */
export function Dialog({ title, onClose, children }: IDialog) {
	const previous = useRef(document.activeElement);
	return <Modal.Root open onOpenChange={open => {if(!open) onClose();}}>
		<Modal.Portal container={portal()}>
			<Modal.Overlay className="shade"/>
			<Modal.Content className="dialog" aria-describedby={undefined}
				onOpenAutoFocus={e => {
					// 优先聚焦搜索或首个内容项，避免关闭按钮的工具提示抢先响应 Esc
					const panel = e.target as HTMLElement;
					const target = panel.querySelector<HTMLElement>("input, summary, .scroll button") ?? panel;
					e.preventDefault();
					target.focus({ preventScroll: true });
				}}
				onCloseAutoFocus={e => {
					e.preventDefault();
					if (!(previous.current instanceof HTMLElement) || document.activeElement !== document.body) return;

					// 命令可能已经切换标签，聚焦旧标签会触发 Radix 自动激活并撤销跳转
					const selected = previous.current.closest('[role="tablist"]')?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
					(selected ?? previous.current).focus({ preventScroll: true });
				}}>
				<section>
					<div className="bar"><Modal.Title>{title}</Modal.Title><i/><Modal.Close asChild><IconButton label={w("close")} icon={X}/></Modal.Close></div>
					{children}
				</section>
			</Modal.Content>
		</Modal.Portal>
	</Modal.Root>;
}
