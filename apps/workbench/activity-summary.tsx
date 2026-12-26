import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { redactionMarker } from "../../packages/engine/redact.ts";
import type { IRow, IRowMatch } from "../../packages/engine/protocol.ts";
import { CaretDown, CaretRight } from "./icons.ts";
import { tr } from "./i18n.ts";
import { useDetail } from "./inspector.tsx";
import { w } from "./messages.ts";
import { useApp } from "./model.ts";
import { primaryPoint } from "./operation-members.ts";
import { matchParts } from "./search.tsx";
import "./activity-summary.css";

export { activityHeading } from "./conversation.ts";

/**
 * 分开管理选中时的临时展开和用户主动展开的正文，虚拟行卸载后仍保留选择
 * @param selected 当前选中的原始活动，不在本页时省略
 * @param fact 同一活动内选中的事实标识，省略时使用主活动
 */
export function useBodyExpansion(selected: IRow | undefined, fact?: string) {
	const [manual, setManual] = useState<ReadonlySet<string>>(new Set());
	const [dismissed, setDismissed] = useState<string>();

	// 键盘选中可省略主事实，随后点击同一标题补齐事实标识时仍保留手动收起
	const primary = selected && primaryPoint(selected)?.fact;
	const point = fact ?? primary;
	useLayoutEffect(() => setDismissed(undefined), [selected?.id, point]);

	/**
	 * 给出一条正文的展开状态和独立切换入口
	 * @param row 持有命令或脚本的列表行
	 * @param selectedAttempt 平铺执行中是否选中这次尝试，其他视图省略
	 */
	function expansion(row: IRow, selectedAttempt?: boolean) {
		// 平铺执行的多次尝试可能共用一个活动 ID，其他视图只随主活动展开
		const key = selectedAttempt === undefined ? "row:" + row.id : "execution:" + row.endpoints?.[0]?.canonical;
		const active = selectedAttempt ?? (selected?.id === row.id && point === primary);
		const expanded = manual.has(key) || active && dismissed !== key;

		/** 切换正文时不改选活动，允许用户收起当前自动展开的内容 */
		function onToggle() {
			if (active) setDismissed(expanded ? key : undefined);
			setManual(previous => {
				if (expanded && !previous.has(key)) return previous;
				const next = new Set(previous);
				if (expanded) next.delete(key);
				else next.add(key);
				return next;
			});
		}
		return { expanded, onToggle };
	}
	return expansion;
}

/** 活动次行的原文、搜索命中和视图内展开状态 */
interface IBodyProps {
	/** 当前真实活动的列表摘要 */
	row: IRow;

	/** 当前活动命中的原始字段和关键词 */
	match?: IRowMatch;

	/** 是否在本行展示完整命令或脚本 */
	expanded: boolean;

	/** 仅改变本条正文的展开状态 */
	onToggle: () => void;
}

/**
 * 就地展开命令或脚本，仅在预览缺少原文时按活动 ID 补读详情
 * @param props 当前活动、命中位置和列表管理的展开状态
 */
function CommandPreview({ row, match, expanded, onToggle }: IBodyProps) {
	const snapshot = useApp(s => s.data?.snap.id ?? "");
	const { command, script } = row.activity!;
	const preview = command?.body ?? command?.preview ?? script!.preview;

	// 旧命令摘要会合并占位符两侧的空白，保留核对脱敏原文的入口
	const missing = command?.expandable || script?.expandable ||
		!!command && preview.includes(redactionMarker) && preview !== redactionMarker;
	const load = expanded && missing;
	const [, detail, error] = useDetail(snapshot, load ? row.id : "");
	const original = script ? detail?.entity.scriptRaw : detail?.entity.commandRaw;
	const code = useRef<HTMLElement>(null);
	const [overflow, setOverflow] = useState(false);

	// 内容完整时只按实际折行判断是否需要按钮，面板缩放和选中展开后也要重新测量
	useLayoutEffect(() => {
		const node = code.current;
		if (!node || missing) return;

		/** 读取折叠样式的行数上限，展开后仍按相同高度判断 */
		const measure = () => {
			const style = getComputedStyle(node);
			const lines = Number(style.getPropertyValue("--preview-lines"));
			setOverflow(node.scrollHeight > lines * parseFloat(style.lineHeight));
		};
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		measure();
		return () => observer.disconnect();
	}, [preview, missing]);

	const label = script ?
		expanded ? tr("web.collapseScript", "收起脚本", "Collapse script") : tr("web.expandScript", "展开脚本", "Expand script") :
		expanded ? tr("web.collapseCommand", "收起命令", "Collapse command") : tr("web.expandCommand", "展开命令", "Expand command");
	return <div className="activity-body command-body" data-expanded={expanded}>
		{command?.incomplete && <span className="command-warning">{tr("web.commandIncomplete", "命令不完整", "Incomplete command")}</span>}
		<code className="activity-preview" ref={code} dir="ltr">
			{matchParts(original ?? preview, match?.terms).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}
			{load && !original && <span className="command-warning"> {error || (detail ? w("unavailable") : w("loading"))}</span>}
		</code>
		{(missing || overflow) && <button className="expand-command" title={label} aria-label={label}
			aria-expanded={expanded} onDoubleClick={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onToggle(); }}>
			{expanded ? <CaretDown/> : <CaretRight/>}{expanded ? w("collapse2") : w("expand")}
		</button>}
	</div>;
}

/**
 * 在操作标题下方完整展示文件路径，或提供可独立展开的命令和脚本预览
 * @param props 当前操作及列表提供的交互状态
 */
export function ActivityBody(props: IBodyProps) {
	const { path, command, script } = props.row.activity ?? {};
	if (command || script) return <CommandPreview {...props}/>;
	if (!path) return null;

	// 优先在目录边界断行，不插入会改变复制内容或搜索结果的额外字符
	return <div className="activity-body file-path" dir="ltr">
		{matchParts(path, props.match?.terms).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> :
			part.split(/(?<=[\\/])/).map((segment, j, pieces) => <Fragment key={j}>
				{j > 0 && <wbr/>}{part === path && j >= pieces.length - 2 ? <span className="path-tail">{segment}</span> : segment}
			</Fragment>))}
	</div>;
}
