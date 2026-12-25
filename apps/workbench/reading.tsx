import { tr } from "./i18n.ts";
import { pluginText, quantity, w } from "./messages.ts";
import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { activityLabel, failureKey, messageLabel, oneLine, type IConversation, type IReadingContext } from "./conversation.ts";
import { Alert, CaretDown, CaretRight, Robot, User } from "./icons.ts";
import { select } from "./model.ts";

/** 事件页中可从上条主线发言收起的执行段，不改变活动的实际父级 */
export interface IEventSection {
	/** 首条活动的标识，与对话执行段的标识相同 */
	id: string;

	/** 执行段之前的真实主线发言 */
	message: IRow;

	/** 参与当前范围的活动数，包含已收起的后代 */
	count: number;

	/** 关键词命中的位置数，一次跨调用和结果的组合只计一处 */
	hits?: number;

	/** 命中筛选并按已知调用去重的异常数 */
	errors: number;
}

/**
 * 按筛选前的发言边界统计事件段，避免把来源切换或轮次切换后的操作归到上一段
 * @param chat 当前快照的对话及前文索引
 * @param scope 可展示的活动范围，关键词搜索时包含上下文
 * @param matches 关键词命中的活动及其组合定位目标
 */
export function eventSections(chat: IConversation, scope: ReadonlySet<string>, matches?: ReadonlyMap<string, IRowMatch>) {
	const byMessage = new Map<string, IEventSection>();
	const byGroup = new Map<string, IEventSection>();
	for (const [index, block] of chat.stream.entries()) {
		if (!("activities" in block)) continue;
		const message = chat.stream[index - 1];
		if (!message || "activities" in message || !scope.has(message.id)) continue;

		// 只有发言和段首共享已核实的前文才能收起，缺少发言的筛选结果始终可读
		const context = chat.context.get(message.id);
		if (!context || context !== chat.context.get(block.id)) continue;
		const section: IEventSection = { id: block.id, message, count: 0, errors: 0 };
		const targets = new Set<string>();
		const failures = new Set<string>();
		for (const row of block.activities) {
			if (!scope.has(row.id)) continue;
			section.count++;
			if (matches && !matches.has(row.id)) continue;
			if (matches) targets.add(matches.get(row.id)?.target ?? row.id);
			if (row.outcome === "failed" || row.outcome === "denied") failures.add(failureKey(row));
		}
		if (matches) section.hits = targets.size;
		section.errors = failures.size;
		if (section.count) {
			byMessage.set(message.id, section);
			byGroup.set(block.id, section);
		}
	}
	return { byMessage, byGroup };
}

/**
 * 展示发言后的活动数量与异常数，折叠只影响事件列表
 * @param props 当前执行段、是否已收起及切换操作
 */
export function SectionToggle({ section, closed, toggle }: {
	/** 发言后的可见活动统计 */
	section: IEventSection;

	/** 是否已收起执行段 */
	closed: boolean;

	/** 切换这一段的展开状态 */
	toggle: () => void;
}) {
	const count = section.hits === undefined ? quantity("activities", section.count) :
		tr("web.groupHits", "命中 {hits} / {total}", "{hits} hits / {total}", { hits: section.hits, total: section.count });
	const action = tr("web.toggleActivities", "{action}发言后的 {activities}", "{action} {activities} after this message", {
		action: closed ? w("expand") : w("collapse2"), activities: quantity("activities", section.count)
	});
	const label = section.hits === undefined ? action : action + " · " + count;
	return <button className="section-toggle" aria-expanded={!closed} aria-label={label} title={label}
		onDoubleClick={e => e.stopPropagation()} onClick={e => {e.stopPropagation(); toggle();}}>
		{!!section.errors && <span className="failed"><Alert/>{section.errors}</span>}
		<span className="section-count">{count}</span>
		{closed ? <CaretRight/> : <CaretDown/>}
	</button>;
}

/**
 * 在对话和事件顶部显示可返回原消息的主线前文
 * @param props 当前前文及事件页可选的排序和折叠操作
 */
export function ReadingBar({ context, first, flat, section, toggle, onMessage }: {
	/** 当前来源与轮次中已出现的主线发言 */
	context: IReadingContext;

	/** 首条可读事件，对话页已按标题位置去重时省略 */
	first?: IRow;

	/** 是否按列平铺排序，平铺时前文只适用于首条活动 */
	flat?: boolean;

	/** 当前活动紧随的主线发言对应的执行段 */
	section?: IEventSection;

	/** 收起当前执行段并回到原发言 */
	toggle?: (section: IEventSection) => void;

	/** 按活动标识定位对话消息开头，事件页沿用原有的选择操作 */
	onMessage?: (id: string) => void;
}) {
	const { question, assistant, supplement, turn } = context;
	const messages = [question, supplement, assistant].filter((row): row is IRow => !!row && row.id !== first?.id);
	if (!messages.length) return null;

	// 有补充时提问和补充共用一行，限制固定区域占用的垂直空间
	return <div className="reading-context" role="group" aria-label={flat ? w("contextOfFirstEvent") : w("currentConversationContext")}>
		{messages.map((row, index) => {
			const user = row !== assistant;
			const text = oneLine(row.text || row.title);
			return <div className="reading-line" key={row.id} data-role={user ? "user" : "assistant"}>
				{!index && flat && <small>{w("firstLine")}</small>}
				{!index && turn && !text.startsWith(turn.title) &&
					<button className="reading-turn truncate" title={activityLabel(turn)} onClick={() => select(turn.id, true)}>{pluginText(turn.title, turn.titleMessage)}</button>}
				<button className="reading-message" title={messageLabel(row) + " · " + text} onClick={() => onMessage ? onMessage(row.id) : select(row.id, true)}>
					{user ? <User weight="fill"/> : <Robot weight="fill"/>}
					<b>{messageLabel(row)}</b><span className="truncate">{text}</span>
				</button>
				{section?.message === row && toggle && <SectionToggle section={section} closed={false} toggle={() => toggle(section)}/>}
			</div>;
		})}
	</div>;
}
