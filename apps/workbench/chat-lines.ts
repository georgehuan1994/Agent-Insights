import type { IRow } from "../../packages/engine/protocol.ts";
import type { TChatLine } from "./search-results.ts";
import { groupOperations } from "./operation-members.ts";

/** 对话中一段连续的客户端辅助记录，展开后每条记录仍可独立定位 */
interface IAuxiliaryGroup {
	/** 以首项为锚点的分组标识，独立于执行段的折叠状态 */
	id: string;

	/** 原始顺序的成员 */
	auxiliary: IRow[];

	/** 是否展开了本组 */
	open: boolean;

	/** 最近一次提醒中的剩余 Token 数，零值仍需显示 */
	remaining?: number;
}

/** 合并回执和连续辅助记录后的可见对话行 */
type TDisplayLine = TChatLine | IAuxiliaryGroup;

/**
 * 仅识别已知的辅助记录，不按遮盖状态推断，也不折叠异常和带有诊断的行
 * @param row 原始记录
 * @param warnings 关联了警告或错误的活动标识
 */
export function auxiliary(row: IRow, warnings: ReadonlySet<string>) {
	if (row.kind === "compaction" || row.images || warnings.has(row.id) || row.outcome && row.outcome !== "success" && row.outcome !== "unknown") return false;
	return !!row.auxiliaryKind && !row.units?.length && !row.endpoints?.length && !row.message;
}

/**
 * 按操作归属收拢请求、尝试和回执，并将原本连续的辅助记录归组
 * @param lines 经过分段、筛选和搜索窗口裁剪的行
 * @param expanded 用户展开的辅助组
 * @param warnings 需要单独展示的诊断活动
 * @param hits 临时揭示的搜索命中，未搜索时省略
 * @param reveal 跨视图跳转时要揭示的原始活动
 * @param inferred 是否收拢引擎核实的推断观察
 */
export function compactLines(lines: TChatLine[], expanded: ReadonlySet<string>, warnings: ReadonlySet<string>,
	hits?: ReadonlySet<string>, reveal?: string, inferred = true) {
	const items: TDisplayLine[] = [];
	const members = new Map<string, IRow[]>();
	const results = new Map<string, IRow>();
	const owners = new Map<string, string>();

	// 执行段按钮与搜索省略区都是边界，不把另一段的活动带到当前段
	const segment: IRow[] = [];
	for (const line of lines) {
		if ("kind" in line) segment.push(line);
		else if (segment.length) {
			groupOperations(segment, inferred, members, owners, results);
			segment.length = 0;
		}
	}
	if (segment.length) groupOperations(segment, inferred, members, owners, results);

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (!("kind" in line) || !auxiliary(line, warnings)) {
			if (!("kind" in line) || !owners.has(line.id)) items.push(line);
			continue;
		}

		// 分段按钮、搜索省略段、执行者变更或源序号不连续都构成边界
		const group: IAuxiliaryGroup = { id: line.id, auxiliary: [line], open: expanded.has(line.id) };
		while (index + 1 < lines.length) {
			const next = lines[index + 1]!;
			if (!("kind" in next) || next.actor !== line.actor || next.sequence !== line.sequence + group.auxiliary.length ||
				line.auxiliaryKind === "boundary" || next.auxiliaryKind === "boundary" ||
				line.scope?.stream !== next.scope?.stream || line.scope?.turn !== next.scope?.turn ||
				line.scope?.segment !== next.scope?.segment || line.scope?.history !== next.scope?.history || !auxiliary(next, warnings)) break;
			group.auxiliary.push(next);
			index++;
		}

		// 自动揭示只影响本次投影，不覆盖用户手动展开的其他组
		for (const member of group.auxiliary) {
			if (member.id === reveal || hits?.has(member.id)) group.open = true;
			const remaining = member.attributes?.remainingTokens;
			if (typeof remaining === "number") group.remaining = remaining;
		}
		items.push(group);
		if (group.open) for (const member of group.auxiliary) items.push(member);
	}
	return { items, results, owners, members };
}
