import type { IRow, IRowEndpoint } from "../../packages/engine/protocol.ts";

/** 单个视图窗口中的阅读位置，操作行与对话共用 */
export interface IReadingOperation {
	/** 由引擎指定的主活动，缺少事实时为独立原始记录 */
	row: IRow;

	/** 本次请求或提议的唯一主通道终回执，可能与主活动内联 */
	result?: IRow;

	/** 同组其余原始活动，按来源顺序排列，包含外置终回执 */
	members?: IRow[];
}

/** 保留每条记录及其证据下标的独立选择项 */
export interface IReadingPoint {
	/** 原始活动 */
	row: IRow;

	/** 对应事实，旧来源和无操作的原始记录省略 */
	point?: IRowEndpoint;
}

/** 端点的角色名称由语言包提供，不使用原生工具类型判别 */
export const roleLabels = {
	proposal: "proposalEndpoint", invocation: "requestEvent", execution: "executionEndpoint",
	observation: "observation", receipt: "toolReceipt", effect: "effectEndpoint",
} as const;

/**
 * 提取当前操作的主请求、独立执行或其他证据锚点
 * @param row 操作主行或独立展示的原始记录
 */
export function primaryPoint(row: IRow) {
	return row.endpoints?.find(point => point.anchor) ?? row.endpoints?.[0];
}

/**
 * 返回主锚点的确定终回执，控制请求、推断提议和中间输出均不得借用
 * @param item 当前展示组
 */
export function resultPoint(item: IReadingOperation) {
	const primary = primaryPoint(item.row);
	return primary && item.result?.endpoints?.find(point => point.role === "receipt" && point.terminal && point.respondsTo === primary.canonical);
}

/**
 * 暂存本窗口中的操作组，过滤或分页无法改变操作归属和候选关系
 * @param rows 位于同一对话执行段或操作页的记录
 * @param inferred 是否允许收拢引擎已核验双向唯一的推断关联
 * @param members 主活动到同组其他记录的映射
 * @param owners 被收拢活动到可见主行的映射
 * @param results 可独立定位的主通道终回执
 */
export function groupOperations(rows: IRow[], inferred: boolean, members: Map<string, IRow[]>, owners: Map<string, string>, results: Map<string, IRow>) {
	const groups = new Map<string, IRow[]>();
	const anchors = new Map<string, IRow>();
	const proposals = new Map<string, string>();
	const legacy = new Map<string, IRow>();
	for (const row of rows) {
		const points = row.endpoints;
		if (!points) {
			if (row.companions?.length) legacy.set(row.id, row);
			continue;
		}

		// 同一载体可能附带多个独立操作的提议，不能由其中一个操作吞掉整条发言
		const operation = points[0]?.operation;
		if (!operation || row.message || points.some(point => point.operation !== operation)) continue;
		const group = groups.get(operation);
		if (group) group.push(row);
		else groups.set(operation, [row]);
		const anchor = points.find(point => point.anchor);
		if (!anchor) continue;
		if (!anchors.has(operation) || anchor.fact === anchor.canonical) anchors.set(operation, row);
		if (anchor.role === "proposal") proposals.set(anchor.canonical, operation);
	}

	// 仅在两端都可见时将观察和提议并排放在同组，状态与主回执仍严格归各自锚点
	if (inferred) for (const [id, row] of anchors) {
		const point = primaryPoint(row)!;
		if (point.role !== "observation" || !point.inferredProposal || point.conflict) continue;
		const key = proposals.get(point.inferredProposal);
		if (!key || id === key) continue;
		const candidate = groups.get(key);
		if (!candidate || primaryPoint(anchors.get(key)!)?.conflict) continue;
		const group = groups.get(id)!;
		for (const part of candidate) group.push(part);
		group.sort((a, b) => a.sequence - b.sequence);
		groups.delete(key);
	}

	for (const [id, group] of groups) {
		const row = anchors.get(id);
		if (!row) continue;
		const anchor = primaryPoint(row)!;
		if (group.length > 1) {
			const rest = group.filter(item => item !== row);
			members.set(row.id, rest);
			for (const child of rest) owners.set(child.id, row.id);
		}
		if (anchor.conflict || anchor.outcome === "conflict") continue;
		const terminal = group.find(part => part.endpoints?.some(point => point.role === "receipt" && point.terminal &&
			point.respondsTo === anchor.canonical && !point.conflict));
		if (terminal) results.set(row.id, terminal);
	}

	// 旧来源只有直接邻接关系，仅互相确认且位于同一段时可合并显示
	for (const caller of legacy.values()) {
		if (caller.kind !== "tool") continue;
		const replies = caller.companions!.flatMap(id => {
			const response = legacy.get(id);
			return response?.kind === "tool.result" && response.companions?.length === 1 && response.companions[0] === caller.id ? [response] : [];
		});
		if (!replies.length) continue;
		members.set(caller.id, replies);
		for (const response of replies) owners.set(response.id, caller.id);
		if (replies.length === 1) results.set(caller.id, replies[0]!);
	}
}

/**
 * 创建操作内的选择顺序，优先请求和主结果，再按来源顺序提供每次尝试及其余证据
 * @param item 收拢后的可见操作
 */
export function operationPoints(item: IReadingOperation): IReadingPoint[] {
	const { row, result, members } = item;
	const first = primaryPoint(row);
	const response = resultPoint(item);
	const points: IReadingPoint[] = [{ row, point: first }];
	if (result) points.push({ row: result, point: response });
	for (const current of [row, ...members ?? []]) {
		if (!current.endpoints?.length && current !== row && current !== result) points.push({ row: current });
		for (const point of current.endpoints ?? []) {
			if (point !== first && point !== response) points.push({ row: current, point });
		}
	}
	return points;
}

/**
 * 判断是否存在可展开的其他载体或同一载体上的多个事实
 * @param item 操作行或单独的原始记录
 */
export function expandableOperation(item: IReadingOperation) {
	return !!item.result || !!item.members?.length || (item.row.endpoints?.length ?? 0) > 1;
}

/**
 * 按可见端点而非记录下标移动，内联事实共享活动标识但可选择不同证据
 * @param item 当前操作
 * @param id 已选择的活动标识
 * @param fact 已选择的事实标识，旧来源省略
 * @param next 是否向后选择
 */
export function operationStep(item: IReadingOperation, id: string, fact: string | undefined, next: boolean) {
	const points = operationPoints(item);
	let index = points.findIndex(entry => entry.row.id === id && entry.point?.fact === fact);
	if (index < 0) index = points.findIndex(entry => entry.row.id === id);
	const target = points[Math.min(points.length - 1, Math.max(0, index + (next ? 1 : -1)))]!;
	return { id: target.row.id, fact: target.point?.fact, record: target.point?.evidence[0] ?? 0 };
}
