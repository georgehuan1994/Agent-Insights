import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { tr } from "./i18n.ts";
import { CaretDown, CaretRight } from "./icons.ts";
import { quantity, w } from "./messages.ts";
import "./search.css";

/** 搜索期间两种阅读视图共用的范围、真实命中和临时展开状态 */
export interface ISearchContext {
	/** 区间和异常条件允许展示的活动，包含未命中的邻行 */
	scope: IRow[];

	/** 范围内实际命中的活动标识及其片段，跨端命中共用导航目标 */
	matches: ReadonlyMap<string, IRowMatch>;

	/** 从另一视图带入的阅读位置，必要时补出非命中的邻行 */
	anchor?: string;

	/** 临时展开的省略段，按视图和起始活动区分 */
	gaps: ReadonlySet<string>;

	/** 切换同一省略段的显示状态 */
	toggleGap: (key: string) => void;
}

/**
 * 将匹配来源译为简短标签，插件自定义字段保留原名
 * @param field 命中字段，如 `command` 或 `receipt`
 */
function matchLabel(field?: string) {
	switch (field) {
		case "visible": return tr("web.visibleHit", "显示摘要", "Displayed summary");
		case "command": case "input": case "output": case "text": case "title": case "arguments":
		case "error": case "evidence": case "toolName": case "preview": case "track": return w(field);
		case "stdout": return w("standardOutput");
		case "stderr": return w("standardError");
		case "kind": return w("type");
		case "sourceType": return w("originalType");
		case "displayName": return w("name");
		case "explanation": return w("description");
		case "receipt": return w("toolReceipt");
		case "path": return w("searchPath");
		case "attributes": return w("matchField");
		default: return field;
	}
}

/**
 * 按字面值切分命中位置，长词优先，奇数下标的片段需要高亮
 * @param text 已脱敏的文件路径、命令或命中摘录
 * @param terms 当前行的实际命中词
 */
export function matchParts(text: string, terms?: string[]) {
	const words = terms?.filter(Boolean).sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return words?.length ? text.split(new RegExp("(" + words.join("|") + ")", "iu")) : [text];
}

/**
 * 在有限宽度内优先保留第一个命中词，长前缀从左侧截断
 * @param props 当前行的安全片段，只有结构化条件时不占用第二行
 */
export function MatchExcerpt({ match }: {
	/** 服务端筛选后返回的片段和可高亮的词 */
	match?: IRowMatch;
}) {
	if (!match?.text) return null;
	const { text, field, terms } = match;
	const label = matchLabel(field);

	const parts = matchParts(text, terms);
	return <span className="match-excerpt" title={label ? label + " · " + text : text}>
		{label && <span className="match-field truncate">{label}</span>}
		<span className="match-text mono">
			{parts.length > 1 && parts[0] && <span className="match-prefix"><bdi>{parts[0]}</bdi></span>}
			<span className="truncate">{parts.length === 1 ? text :
				parts.slice(1).map((part, index) => index % 2 ? part : <mark key={index}>{part}</mark>)}</span>
		</span>
	</span>;
}

/**
 * 在省略段的原位置展开或收起上下文，按钮本身不代表一条活动
 * @param props 被折叠的活动数、展开状态及操作
 */
export function GapButton({ count, open, onToggle }: {
	/** 省略段的活动总数 */
	count: number;

	/** 是否已临时展开 */
	open: boolean;

	/** 切换此段的可见性 */
	onToggle: () => void;
}) {
	const label = tr("web.searchGap", "{action}其余 {activities}", "{action} {activities} in context", {
		action: open ? w("collapse2") : w("expand"), activities: quantity("activities", count)
	});
	return <button className="search-gap" aria-expanded={open} onClick={onToggle}>
		{open ? <CaretDown/> : <CaretRight/>}{label}
	</button>;
}
