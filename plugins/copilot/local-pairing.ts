import type { IEntity } from "@agent-insights/sdk";
import type { TTrace } from "./facts.js";
import { mismatch, protectedReason, toolName } from "./local-tools.js";
import { list, type Replay } from "./replay.js";
import { visible } from "./sdk-display.js";
import { extendExplanation, indexed, localized, phrase } from "./translations.js";

/** 一个已提交请求中可核对的模型工具提议、响应卡片与末尾确认提示 */
export interface IRequestTools {
	/** 请求对应的轮次活动 */
	turn: IEntity;

	/** 以不含工作台后缀的调用标识分组的模型提议，如 `read` */
	issued: Map<string, IEntity[]>;

	/** 以原始工具调用标识分组的卡片 */
	cards: Map<string, IEntity[]>;

	/** 响应末尾的轮次上限确认，其他提示省略 */
	prompt?: IEntity;
}

/**
 * 核对跨请求关联字段，两个遮盖标记相同不能证明原标识相同
 * @param value 会话、请求、调用标识或按钮选项
 */
function usable(value: unknown): value is string {
	return typeof value === "string" && !value.includes("〔内容已遮盖〕") && visible(value) === value;
}

/**
 * 用相邻请求的确认回复关联轮次上限提示，不把按钮次序当作授权结果
 * @param trace 当前会话的活动与关联
 * @param log 还原后的工作台快照
 * @param row 发出确认提示的请求下标，从 0 开始
 * @param prompt 位于响应末尾且记录了请求上限的确认提示
 * @param next 后一请求的轮次
 * @returns 可在下一请求查找卡片的末轮提议完整标识，证据不足时返回空集合
 */
function continuation(trace: TTrace, log: Replay, row: number, prompt: IEntity, next: IEntity): Set<string> {
	const current = log.state?.requests[row];
	const following = log.state?.requests[row + 1];
	const metadata = current.result?.metadata;
	const session = metadata?.sessionId;
	const choice = following.confirmation;
	const calls = new Set<string>();

	// 历史请求可能在切换会话或重试时被替换，不能仅靠相邻位置串联
	if (!usable(session) || session !== following.result?.metadata?.sessionId || !usable(choice)
		|| !usable(current.requestId) || !usable(following.requestId) || current.requestId === following.requestId) return calls;
	const buttons = list(current.response.at(-1)?.buttons);
	const position = buttons.indexOf(choice);
	if (position < 0 || buttons.lastIndexOf(choice) !== position) return calls;

	// 匹配依据为确认回复原值，正文留在原始请求的证据中
	const number = position + 1;
	prompt.attributes!.matchedButton = number;
	prompt.attributes!.preview += " · " + indexed("matchedOption", { index: number });
	(prompt.annotations ??= []).push({ message: phrase("matchedOption", { index: number }) });
	prompt.evidence.push(...log.evidence(["requests", row + 1, "confirmation"], choice).map(ref => ({ ...ref, ...localized("label", "confirmationInSubsequentRequest") })));
	trace.relations.push({ from: { type: "entity", id: next.id }, to: { type: "entity", id: prompt.id },
		kind: "plugin.copilot.record.references", confidence: "inferred", basis: "source.record", evidence: [] });

	// 只有上一请求的末轮提议可能延续到确认后的请求，不能扫描整个会话寻找同名调用
	for (const call of list(list(metadata.toolCallRounds).at(-1)?.toolCalls)) {
		if (usable(call?.id)) calls.add(call.id);
	}
	return calls;
}

/**
 * 核对模型提议与执行卡片，允许有确认回复的相邻请求承接末轮调用
 * @param trace 当前会话的活动与关联
 * @param log 还原后的工作台快照
 * @param row 当前请求下标，从 0 开始
 * @param current 当前请求的卡片与提议
 * @param next 紧邻的下一请求，槽位缺失时不跨越
 */
export function pairTools(trace: TTrace, log: Replay, row: number, current: IRequestTools, next?: IRequestTools): void {
	const { cards, issued, prompt } = current;
	const continued = prompt && next ? continuation(trace, log, row, prompt, next.turn) : undefined;

	// 同一网页调用可能同时生成 Copilot 卡片和内部抓取卡片，只关联名称吻合的唯一候选
	for (const [key, proposals] of issued) {
		// 优先在原请求内查找，下一请求自有同标识提议时不借用卡片
		const only = proposals.length === 1 ? proposals[0]!.attributes : undefined;
		const cross = !!next && !cards.has(key) && !next.issued.has(key) && !only?.subAgentInvocationId
			&& typeof only?.toolCallId === "string" && continued?.has(only.toolCallId);
		const candidates = (cross ? next.cards : cards).get(key) ?? [];
		for (const proposal of proposals) {
			const name = toolName(proposal.attributes?.toolId);
			const matched = candidates.filter(item => name && toolName(item.attributes?.toolId) === name);

			// 短标识与别名只支持推断关联，禁止跨端点复制输入、输出和计时
			const unique = usable(key) && proposals.length === 1 && matched.length === 1 ? matched[0] : undefined;
			const target = cross && unique?.attributes?.subAgentInvocationId ? undefined : unique;
			const proposed = proposal.attributes!;
			const problem = target && mismatch(target.attributes!, proposed);
			if (target && !problem) {
				trace.relations.push({ from: { type: "entity", id: target.id }, to: { type: "entity", id: proposal.id },
					kind: "plugin.copilot.record.observes", confidence: "inferred", basis: "source.record", evidence: [] });
				const attrs = target.attributes!;
				if (cross) {
					extendExplanation(attrs, "proposalInPreviousRequest");
					extendExplanation(proposed, "cardInNextRequest");
				}
			} else {
				// 空卡片可说明未能核对的原因，拒绝配对时不复制提议的参数、结果和计时
				if (target && problem === protectedReason && !target.attributes!.preview) {
					target.annotations = [{ message: phrase("redactedArgumentsPreventVerification") }];
				}

				// 错误文字不提供工具执行的起止和结果枚举，仍把提议与卡片分开
				const errorText = typeof proposed.output === "string" && /^\s*(?:error\b|failed\b|错误|失败)/i.test(proposed.output);
				const key = problem ?? (candidates.length ? "ambiguousCardOrConflictingRecord"
					: errorText ? "modelReportedAnErrorNoMatching" : "noMatchingToolCard");
				trace.diagnostics.push({ evidence: [], entity: proposal.id, ...localized("message", key),
					candidates: candidates.map(item => item.id) });
			}
		}
	}
}
