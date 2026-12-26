import { Fragment, useLayoutEffect, useRef, useState } from "react";
import type { ICommandSummary } from "../../packages/engine/command-summary.ts";
import { redactionMarker } from "../../packages/engine/redact.ts";
import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { CaretDown, CaretRight } from "./icons.ts";
import { tr } from "./i18n.ts";
import { useDetail } from "./inspector.tsx";
import { w } from "./messages.ts";
import { useApp } from "./model.ts";
import { matchParts } from "./search.tsx";
import "./activity-summary.css";

export { activityHeading } from "./conversation.ts";

/** 活动次行的原文、搜索命中和视图内展开状态 */
interface IBodyProps {
	/** 当前真实活动的列表摘要 */
	row: IRow;

	/** 当前活动命中的原始字段和关键词 */
	match?: IRowMatch;

	/** 是否在本行展示完整命令 */
	expanded: boolean;

	/** 仅改变本条命令的展开状态 */
	onToggle: () => void;
}

/**
 * 就地展开命令，只有单行预览缺失内容时才按活动 ID 读取详情
 * @param props 当前命令、原文预览及所属列表的展开状态
 */
function CommandPreview({ row, command, match, expanded, onToggle }: IBodyProps & {
	/** 宿主脱敏后生成的命令摘要 */
	command: ICommandSummary;
}) {
	const snapshot = useApp(s => s.data?.snap.id ?? "");

	// 占位符可能缩短原命令，展开时仍可核对可见参数间的空白和引号
	const expandable = command.expandable || command.preview.includes(redactionMarker) && command.preview !== redactionMarker;
	const load = expanded && expandable;
	const [, detail, error] = useDetail(snapshot, load ? row.id : "");
	const original = detail?.entity.commandRaw;
	const text = original ?? command.preview;
	const code = useRef<HTMLElement>(null);
	const [overflow, setOverflow] = useState(false);

	// 面板变窄时短命令也可能被截断，展开后保留收起入口
	useLayoutEffect(() => {
		const node = code.current;
		if (!node || expandable || expanded) return;
		const measure = () => setOverflow(node.scrollWidth > node.clientWidth);
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		measure();
		return () => observer.disconnect();
	}, [command, expandable, expanded]);

	const label = expanded ? tr("web.collapseCommand", "收起命令", "Collapse command") : tr("web.expandCommand", "展开命令", "Expand command");
	return <div className="activity-body command-body" data-expanded={expanded}>
		{command.incomplete && <span className="command-warning">{tr("web.commandIncomplete", "命令不完整", "Incomplete command")}</span>}
		<code className="activity-preview" ref={code} dir="ltr">
			{matchParts(text, match?.terms).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}
			{load && !original && <span className="command-warning"> {error || (detail ? w("unavailable") : w("loading"))}</span>}
		</code>
		{(expanded || expandable || overflow) && <button className="expand-command" title={label} aria-label={label}
			aria-expanded={expanded} onDoubleClick={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onToggle(); }}>
			{expanded ? <CaretDown/> : <CaretRight/>}{expanded ? w("collapse2") : w("expand")}
		</button>}
	</div>;
}

/**
 * 在操作标题下方完整展示文件路径，或提供可独立展开的命令预览
 * @param props 当前操作及列表提供的交互状态
 */
export function ActivityBody(props: IBodyProps) {
	const { path, command } = props.row.activity ?? {};
	if (command) return <CommandPreview {...props} command={command}/>;
	if (!path) return null;

	// 优先在目录边界断行，不插入会改变复制内容或搜索结果的额外字符
	return <div className="activity-body file-path" dir="ltr">
		{matchParts(path, props.match?.terms).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> :
			part.split(/(?<=[\\/])/).map((segment, j, pieces) => <Fragment key={j}>
				{j > 0 && <wbr/>}{part === path && j >= pieces.length - 2 ? <span className="path-tail">{segment}</span> : segment}
			</Fragment>))}
	</div>;
}
