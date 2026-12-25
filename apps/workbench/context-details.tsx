import { pluginField, pluginText, quantity, w, type TKey } from "./messages.ts";
import type { IMessageRef } from "@agent-insights/sdk";
import { Summary } from "./display.tsx";
import { ArrowRight } from "./icons.ts";

/** 插件返回的工具声明和状态变化均为不含可执行内容的普通对象 */
type TEntry = Record<string, unknown>;

/**
 * 只将可识别的记录集合交给专用视图，其他值交由通用字段查看器展示
 * @param value 来自活动属性的候选记录集合
 */
export function records(value: unknown): TEntry[] | undefined {
	return Array.isArray(value) && value.every(v => v && typeof v === "object" && !Array.isArray(v)) ? value : undefined;
}

/**
 * 列出按命名空间组织的声明，普通工具直接显示，声明数量不代表调用次数
 * @param props 经过插件和索引双重筛选的公开名称及用途
 */
export function ToolDeclarations({ groups }: {
	/** 保留来源顺序的顶层清单 */
	groups: TEntry[];
}) {
	const namespaces = groups.filter(item => records(item.tools));
	const count = groups.length - namespaces.length + namespaces.reduce((n, item) => n + records(item.tools)!.length, 0);
	return <section className="tool-declarations">
		<h3 className="row">{w("toolList")}<i/>{namespaces.length > 0 && <small>{quantity("namespaces", namespaces.length)}</small>}
			<small>{quantity("tools", count)}</small></h3>
		{groups.map((group, i) => {
			const children = records(group.tools);
			if (!children) return <ToolLine key={i} entry={group}/>;
			return <details key={i} className="tool-group">
				<Summary>
					<code>{typeof group.name === "string" ? group.name : w("unknownName")}</code>
					{typeof group.purpose === "string" && <span>{pluginField(group.purpose, group.purposeKey)}</span>}
					<i/><small>{quantity("items", children.length)}</small>
				</Summary>
				{children.map((tool, index) => <ToolLine key={index} entry={tool}/>)}
				{!children.length && <p className="note">{w("emptyList")}</p>}
			</details>;
		})}
	</section>;
}

/**
 * 展示单个工具及其用途，未知名称与未知用途分别标识
 * @param props 不包含参数定义的工具声明
 */
function ToolLine({ entry }: {
	/** 单个工具的安全投影 */
	entry: TEntry;
}) {
	return <div className="tool-line">
		<code>{typeof entry.name === "string" ? entry.name : w("unknownName")}</code>
		<span>{typeof entry.purpose === "string" ? pluginField(entry.purpose, entry.purposeKey) : w("unknownPurpose")}</span>
	</div>;
}

const labels = new Map<string, TKey>([
	["add", "added"], ["remove", "removed"], ["change", "changed"], ["record", "record"], ["snapshot", "snapshot"]
]);

/**
 * 将状态标量呈现为易读的文字，保留数字零与否定值
 * @param value 变更前或变更后的字段值
 */
function display(value: unknown): string {
	if (typeof value === "boolean") return value ? w("yes") : w("no");
	return typeof value === "number" || typeof value === "string" ? String(value) : w("unknown");
}

/**
 * 快照按字段列值，更新按变化类型列出前后值，缺少基线时不暗示原先不存在
 * @param props 本条记录对应的公开字段变化
 */
export function WorldChanges({ entries, full }: {
	/** 状态条目，保留原生路径及可见的前后值 */
	entries: TEntry[];

	/** 是否为完整快照 */
	full: boolean;
}) {
	if (!entries.length) return null;
	const partial = entries[0]?.action === "record";
	return <section className="world-changes">
		<h3 className="row">{full ? w("snapshotContents") : partial ? w("currentRecord") : w("changes")}<i/><small>{quantity("items", entries.length)}</small></h3>
		{entries.map((entry, i) => {
			const action = String(entry.action);
			return <div key={i} className="world-row" data-action={action}>
				<div className="world-key">
					<div className="row">{!full && <span className="world-action">{w(labels.get(action) ?? "record")}</span>}
						<span>{pluginField(display(entry.label), entry.labelKey, entry.labelArgs)}</span></div>
					<code>{display(entry.path)}</code>
				</div>
				<div className="world-values">
					{entry.before !== undefined && <span className="world-old">{pluginText(display(entry.before), entry.beforeMessage as IMessageRef | undefined)}</span>}
					{action === "change" && <ArrowRight aria-label={w("changedTo")}/>}
					{action !== "remove" && <span className="world-new">{entry.after === undefined ? w("deletionRequested") : pluginText(display(entry.after), entry.afterMessage as IMessageRef | undefined)}</span>}
				</div>
			</div>;
		})}
	</section>;
}
