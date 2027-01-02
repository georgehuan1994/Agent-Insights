import type { IActivityView } from "../../packages/engine/view.js";
import type { TKey } from "./messages.ts";
import { createElement, type ReactElement } from "react";
import type { Icon, IconProps, IconWeight } from "@phosphor-icons/react";
import { StackIcon } from "@phosphor-icons/react/Stack";
import { ArrowsInLineVerticalIcon } from "@phosphor-icons/react/ArrowsInLineVertical";
import { ChatCircleDotsIcon } from "@phosphor-icons/react/ChatCircleDots";
import { CubeIcon } from "@phosphor-icons/react/Cube";
import { RobotIcon } from "@phosphor-icons/react/Robot";
export { UserIcon as User } from "@phosphor-icons/react/User";
import { ToolboxIcon } from "@phosphor-icons/react/Toolbox";
import { TerminalIcon } from "@phosphor-icons/react/Terminal";
import { KeyIcon } from "@phosphor-icons/react/Key";
import { FileTextIcon } from "@phosphor-icons/react/FileText";
import { EyeIcon } from "@phosphor-icons/react/Eye";
import { DiamondIcon } from "@phosphor-icons/react/Diamond";
import { XCircleIcon } from "@phosphor-icons/react/XCircle";
import { ProhibitIcon } from "@phosphor-icons/react/Prohibit";
import { HourglassMediumIcon } from "@phosphor-icons/react/HourglassMedium";
import { PushPinIcon } from "@phosphor-icons/react/PushPin";
import { BookmarkIcon } from "@phosphor-icons/react/Bookmark";

export type { Icon };
export { IconContext } from "@phosphor-icons/react/dist/lib/context";
export { PushPinIcon as Pin, BookmarkIcon as Bookmark, XCircleIcon as CopyFailed, RobotIcon as Robot, TerminalIcon as Terminal };
export { BracketsCurlyIcon as BracketsCurly } from "@phosphor-icons/react/BracketsCurly";
export { TextAlignLeftIcon as TextOutput } from "@phosphor-icons/react/TextAlignLeft";

// 界面命令与会话目录
export { ChatsIcon as Sessions } from "@phosphor-icons/react/Chats";
export { SquaresFourIcon as Extensions } from "@phosphor-icons/react/SquaresFour";
export { MagnifyingGlassIcon as Search } from "@phosphor-icons/react/MagnifyingGlass";
export { FunnelIcon as Filter } from "@phosphor-icons/react/Funnel";
export { SlidersHorizontalIcon as SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
export { GearIcon as Settings } from "@phosphor-icons/react/Gear";
export { TranslateIcon as Translate } from "@phosphor-icons/react/Translate";
export { SidebarSimpleIcon as Sidebar } from "@phosphor-icons/react/SidebarSimple";
export { ArrowClockwiseIcon as Refresh } from "@phosphor-icons/react/ArrowClockwise";
export { CopyIcon as Copy } from "@phosphor-icons/react/Copy";
export { CheckIcon as Check } from "@phosphor-icons/react/Check";
export { XIcon as X } from "@phosphor-icons/react/X";
export { MoonIcon as Moon } from "@phosphor-icons/react/Moon";
export { SunIcon as Sun } from "@phosphor-icons/react/Sun";
export { ClockIcon as Clock } from "@phosphor-icons/react/Clock";
export { FolderIcon as Folder } from "@phosphor-icons/react/Folder";
export { GitBranchIcon as GitBranch } from "@phosphor-icons/react/GitBranch";
export { StethoscopeIcon as Diagnostics } from "@phosphor-icons/react/Stethoscope";

// 树形导航、排序和外部链接
export { ArrowLeftIcon as ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
export { ArrowRightIcon as ArrowRight } from "@phosphor-icons/react/ArrowRight";
export { ArrowDownIcon as ArrowDown } from "@phosphor-icons/react/ArrowDown";
export { ArrowUpIcon as ArrowUp } from "@phosphor-icons/react/ArrowUp";
export { CaretRightIcon as CaretRight } from "@phosphor-icons/react/CaretRight";
export { CaretLeftIcon as CaretLeft } from "@phosphor-icons/react/CaretLeft";
export { CaretDownIcon as CaretDown } from "@phosphor-icons/react/CaretDown";
export { CaretUpIcon as CaretUp } from "@phosphor-icons/react/CaretUp";
export { ArrowSquareOutIcon as ExternalLink } from "@phosphor-icons/react/ArrowSquareOut";

// 时间轴、列布局和检查器
export { CrosshairSimpleIcon as Focus } from "@phosphor-icons/react/CrosshairSimple";
export { ArrowsHorizontalIcon as FitTimeline } from "@phosphor-icons/react/ArrowsHorizontal";
export { MinusIcon as Minus } from "@phosphor-icons/react/Minus";
export { PlusIcon as Plus } from "@phosphor-icons/react/Plus";
export { ArrowsOutIcon as Maximize } from "@phosphor-icons/react/ArrowsOut";
export { ArrowsInIcon as Restore } from "@phosphor-icons/react/ArrowsIn";
export { TreeStructureIcon as Hierarchy } from "@phosphor-icons/react/TreeStructure";
export { ListIcon as FlatList } from "@phosphor-icons/react/List";
export { ColumnsIcon as Columns } from "@phosphor-icons/react/Columns";
export { GitDiffIcon as Compare } from "@phosphor-icons/react/GitDiff";

// 通知与操作反馈
export { WarningCircleIcon as Alert } from "@phosphor-icons/react/WarningCircle";
export { InfoIcon as Info } from "@phosphor-icons/react/Info";
export { WarningIcon as Warning } from "@phosphor-icons/react/Warning";

/** 操作名称由按钮或相邻文本提供，装饰图形无需重复朗读 */
export const iconDefaults: IconProps = { size: 16, weight: "regular", color: "currentColor", "aria-hidden": true };

/**
 * 为活动和状态创建可在列表、对话与检查器中共享的图形
 * @param icon 对应语义的 Phosphor 图标
 * @param weight 默认使用实心轮廓，禁止符号用粗线保留斜杠两侧的空隙
 */
function symbol(icon: Icon, weight: IconWeight = "fill") {
	return createElement(icon, { weight });
}

export const fileIcon = symbol(FileTextIcon);
export const bookmarkIcon = symbol(BookmarkIcon);

/** 轨道和检查器共用类别名称，权限只表示活动类型，授权结果由状态列说明 */
export const groups: Record<string, [TKey, ReactElement]> = {
	turn: ["turn", symbol(StackIcon)],
	compaction: ["tokenCompaction", symbol(ArrowsInLineVerticalIcon, "bold")],
	message: ["message", symbol(ChatCircleDotsIcon)],
	model: ["model", symbol(CubeIcon)],
	agent: ["agent", symbol(RobotIcon)],
	tool: ["tool", symbol(ToolboxIcon)],
	command: ["command", symbol(TerminalIcon)],
	permission: ["permission", symbol(KeyIcon)],
	file: ["files", fileIcon],
	observation: ["observation", symbol(EyeIcon)],
	event: ["events", symbol(DiamondIcon)],
};

/** 仅为需要关注的执行状态添加图形，其他结果保留文字 */
export const statusIcons: Partial<Record<NonNullable<IActivityView["outcome"]>, ReactElement>> = {
	failed: symbol(XCircleIcon),
	denied: symbol(ProhibitIcon, "bold"),
	pending: symbol(HourglassMediumIcon),
};

/**
 * 置顶和书签使用实心表示已保存，面板开关沿用主题选中色
 * @param icon 操作按钮所用图标
 * @param active 是否已开启对应选项
 */
export function buttonWeight(icon: Icon, active?: boolean): IconWeight {
	return active && (icon === PushPinIcon || icon === BookmarkIcon) ? "fill" : "regular";
}
