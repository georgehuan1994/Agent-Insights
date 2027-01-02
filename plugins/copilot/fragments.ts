import { extendExplanation, localized } from "./translations.js";
import type { IEntity } from "@agent-insights/sdk";
import type { TTrace } from "./facts.js";

const editGroups = new Set(["copilot.textEditGroup", "copilot.notebookEditGroup"]);

/**
 * 补齐同一编辑块缺失的委派标识，保留片段原始证据并另列归属来源
 * @param item 撤销边界、编辑组或纯围栏
 * @param marker 已核实为同组且带有明确委派标识的文件地址
 */
function inheritAgent(item: IEntity, marker: IEntity) {
	if (item.attributes?.subAgentInvocationId !== undefined) return;
	const agent = marker.attributes!.subAgentInvocationId;
	if (agent !== undefined) item.attributes!.subAgentInvocationId = agent;
	else delete item.attributes!.subAgentInvocationId;
	extendExplanation(item.attributes!, "relatedEdit");
	item.evidence.push({ ...marker.evidence[0]!, ...localized("label", "subagentAttributionEditTarget") });
}

/**
 * 核实紧邻的撤销边界、编辑地址和同一资源的编辑组，避免把并发工具视为同一委派
 * @param parts 单次请求中的原始响应片段
 * @returns 已确认的编辑组及其委派来源，供两侧的纯围栏核对
 */
function delegatedEdits(parts: IEntity[]): Map<IEntity, IEntity> {
	// 委派卡片可能晚于响应片段出现，必须先确认本次请求只有一个同标识的子代理
	const counts = new Map<string, number>();
	for (const part of parts) {
		const key = part.attributes?.toolCallId;
		if (part.kind === "agent" && typeof key === "string") counts.set(key, (counts.get(key) ?? 0) + 1);
	}

	const markers = new Map<IEntity, IEntity>();
	if (!counts.size) return markers;
	for (const [index, marker] of parts.entries()) {
		if (marker.kind !== "copilot.codeblockUri" || marker.attributes?.isEdit !== true) continue;
		const { subAgentInvocationId: key, resource } = marker.attributes;
		if (typeof key !== "string" || !key.trim() || counts.get(key) !== 1
			|| typeof resource !== "string" || !resource.trim() || resource.includes("〔内容已遮盖〕")) continue;

		// 只接受完整的三段结构，拒绝跨活动、资源缺失或任一显式委派标识冲突的情况
		const stop = parts[index - 1], group = parts[index + 1];
		if (stop?.kind !== "copilot.undoStop" || typeof stop.attributes?.undoStopId !== "string"
			|| !stop.attributes.undoStopId.trim() || !group || !editGroups.has(group.kind)
			|| group.attributes?.resource !== resource) continue;
		const owners = [stop.attributes.subAgentInvocationId, group.attributes.subAgentInvocationId];
		if (owners.some(owner => owner !== undefined && owner !== key)) continue;
		inheritAgent(stop, marker);
		inheritAgent(group, marker);
		markers.set(group, marker);
	}
	return markers;
}

/**
 * 判断一段纯代码围栏是否紧邻工作台保存的编辑组，不改变普通助手发言中的 Markdown
 * @param parts 同一请求的原始响应顺序
 * @param position 当前响应片段的下标，从 0 开始
 * @param markers 已与同资源编辑组核对的子代理地址
 * @returns 已核实的归属来源、普通编辑边界标记或非边界标记
 */
function editBoundary(parts: IEntity[], position: number, markers: Map<IEntity, IEntity>): IEntity | boolean {
	const text = parts[position]?.text?.trim();
	if (!text || !/^```(?:\s+```)?$/.test(text)) return false;

	// 结尾围栏在编辑组之后，开头围栏与编辑组之间可能还有撤销边界和代码块地址
	const owner = parts[position]?.attributes?.subAgentInvocationId;
	const previous = parts[position - 1];
	const left = previous && editGroups.has(previous.kind) ? previous : undefined;
	let next = position + 1;
	if (parts[next]?.kind === "copilot.undoStop") next++;
	if (parts[next]?.kind === "copilot.codeblockUri") next++;
	const right = editGroups.has(parts[next]?.kind ?? "") ? parts[next] : undefined;
	const following = right ? parts.slice(position + 1, next + 1) : [];

	// 双围栏可同时结束上一组、开启下一组，只有两侧归属一致时才能补齐其委派标识
	const marker = (left && markers.get(left)) ?? (right && markers.get(right));
	if (owner === undefined && marker) {
		const agent = marker.attributes!.subAgentInvocationId;
		if ((!left || left.attributes?.subAgentInvocationId === agent) && following.every(item => item.attributes?.subAgentInvocationId === agent)) return marker;

		// 两个已核实的编辑块共用围栏但委派不同，只确认编辑边界，保留在请求层
		if (left && right && markers.has(left) && markers.has(right)) return true;
	}
	return !!left && left.attributes?.subAgentInvocationId === owner
		|| !!right && following.every(item => item.attributes?.subAgentInvocationId === owner);
}

/**
 * 用已公开的符号名或文件名标记行内引用，防止把引用文字当作可执行的 Markdown 链接
 * @param ref 响应中的行内引用，未提供可读名称时仅显示引用标记
 */
function referenceText(ref: IEntity): string {
	const resource = ref.attributes?.resource;
	const name = ref.attributes?.referenceName ?? (typeof resource === "string" ? resource.split(/[\\/]/).at(-1) : undefined);
	if (typeof name !== "string" || !name.trim() || name.includes("〔内容已遮盖〕")) return "〔行内引用〕";
	return "`" + name.replace(/[`\r\n]/g, " ") + "`";
}

/**
 * 恢复被引用拆开的助手发言，所有片段在事件和证据中仍有独立位置
 * @param trace 当前工作台会话
 * @param parts 同一请求按保存顺序生成的响应活动
 */
export function connectFragments(trace: TTrace, parts: IEntity[]): void {
	// 先核对编辑组的委派来源，再将纯围栏与助手发言分开
	const markers = delegatedEdits(parts);
	for (const [position, item] of parts.entries()) {
		if (item.kind !== "message.assistant") continue;
		const boundary = editBoundary(parts, position, markers);
		if (!boundary) continue;
		item.kind = "copilot.editBoundary";
		item.type = "observation";
		Object.assign(item, localized("label", "editCodeBlockBoundary"));
		delete item.text;
		Object.assign(item.attributes!, { track: "file", ...localized("explanation", "theWorkbenchMarksEditBoundariesWith") });
		if (boundary !== true) inheritAgent(item, boundary);
	}

	// 同一请求内仅连接相邻的正文、引用和后续正文，不能越过工具、编辑或子代理边界
	for (let i = 0; i < parts.length; i++) {
		const first = parts[i]!;
		if (first.kind !== "message.assistant" || !first.text?.trim()) continue;
		const actor = first.attributes?.subAgentInvocationId;
		const text = [first.text];
		while (i + 2 < parts.length) {
			const ref = parts[i + 1]!;
			const tail = parts[i + 2]!;
			if (ref.kind !== "copilot.inlineReference" || tail.kind !== "message.assistant" || !tail.text?.trim()
				|| ref.attributes?.subAgentInvocationId !== actor || tail.attributes?.subAgentInvocationId !== actor) break;
			text.push(referenceText(ref), tail.text);
			tail.kind = "copilot.messageFragment";
			tail.type = "observation";
			Object.assign(tail, localized("label", "assistantTextContinuation"));
			Object.assign(tail.attributes!, { track: "message", ...localized("explanation", "originalTextFollowingAnInlineReference") });
			for (const fragment of [ref, tail]) {
				first.evidence.push(...fragment.evidence);
				trace.relations.push({ from: { type: "entity", id: first.id }, to: { type: "entity", id: fragment.id },
					kind: "plugin.copilot.record.references", confidence: "confirmed", basis: "source.record", evidence: [] });
			}
			i += 2;
		}
		if (text.length === 1) continue;
		first.text = text.join("");
		Object.assign(first.attributes!, localized("explanation", "inlineReferenceFragmentsAreJoinedIn"));
	}
}
