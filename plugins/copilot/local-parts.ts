import type { IDecodedEntity } from "@agent-insights/sdk";
import { indexed, localized, localizePreview, phrase, translations } from "./translations.js";
import { record, type TRecordData } from "./replay.js";
import { argumentsOf, visible } from "./sdk-display.js";

/**
 * 仅将完整匹配的工作台固定提示映射为进度键，其他提示保留原文
 * @param value 工作台进度片段的 Markdown 内容对象
 * @returns 可核实的进度提示，未知格式或非公开内容返回 undefined
 */
function progressLabel(value: unknown): keyof typeof translations | undefined {
	const content = record(value);
	if (content.role != null || content.kind != null || content.type != null || content.isHidden || content.isPrivate) return;
	const text = content.value;
	if (typeof text !== "string" || text.length > 100) return;

	// 开始与完成提示各自独立，不用其中一项给另一项补时间或结果
	if (/^optimi[sz]ed tool selection[.…]*$/i.test(text)) return "toolSelectionOptimized";
	if (/^optimi[sz]ing tool selection[.…]*$/i.test(text)) return "optimizingToolSelection";
	if (/^compacted (?:the )?conversation[.…]*$/i.test(text)) return "conversationCompacted";
	if (/^compacting (?:the )?conversation[.…]*$/i.test(text)) return "compactingConversation";
	if (/^recovered from (?:a |the )?request error[.…]*$/i.test(text)) return "recoveredFromRequestError";
	if (/^recovering from (?:a |the )?request error[.…]*$/i.test(text)) return "recoveringFromRequestError";
}

/**
 * 检查编辑条目中是否明确提供了资源地址，计数时不读取文件正文或展示路径
 * @param value 工作区编辑的原资源或新资源
 */
function hasResource(value: unknown): boolean {
	const uri = record(value);
	return typeof value === "string" ? !!value.trim() :
		typeof uri.scheme === "string" && !!uri.scheme && typeof uri.path === "string" && !!uri.path;
}


/**
 * 补充工作台进度、工作区编辑和自动模式选择的用途与计数，保留原响应片段作为独立观察
 * @param part 重放后请求响应数组中的一项
 * @param attrs 当前活动的可展示字段，未知片段保持原样
 * @param entity 保存与索引摘要对应的消息引用，单独检查字段时可省略
 * @returns 是否识别了片段类型
 */
export function describePart(part: TRecordData, attrs: TRecordData, entity?: IDecodedEntity): boolean {
	switch (part.kind) {
		case "progressTaskSerialized":
		case "progressMessage": {
			const task = part.kind === "progressTaskSerialized";
			const label = progressLabel(part.content);
			const count = task && Array.isArray(part.progress) ? part.progress.length : undefined;

			// 已知提示仍可本地化，非标准进度原文与附加项均可通过活动和证据查看
			const original = label ? undefined : visible(part.content) ?? visible(part.content?.value) ?? visible(part.content?.value?.text);
			attrs.progress = argumentsOf(part.progress);
			if (count !== undefined) attrs.progressCount = count;
			const extra = count !== undefined && count > 0 ? { count } : undefined;
			Object.assign(attrs, {
				sourceType: part.kind, track: "event", ...localized("displayName", task ? "taskProgress" : "progressMessage"),
				...localized("explanation", "onlyRecognizedUpdatesAndAdditionalCounts"),
				preview: [label ? translations[label].zh : original, extra && indexed("progressExtra", extra)].filter(Boolean).join(" · ") || translations.progressTextOmitted.zh,
			});
			if (entity) localizePreview(entity, original, label ? phrase(label) : undefined, extra ? phrase("progressExtra", extra)
				: !label && !original ? phrase("progressTextOmitted") : undefined);
			return true;
		}
		case "workspaceEdit": {
			const summary: [keyof typeof translations, number][] = [];

			// 编辑条目可以共享同一资源，也可能同时带有新旧地址，不能按地址或条目数推断文件增删
			if (Array.isArray(part.edits)) {
				let oldCount = 0, newCount = 0;
				for (const item of part.edits) {
					const edit = record(item);
					if (hasResource(edit.oldResource)) oldCount++;
					if (hasResource(edit.newResource)) newCount++;
				}
				attrs.workspaceEditCount = part.edits.length;
				attrs.oldResourceCount = oldCount;
				attrs.newResourceCount = newCount;
				summary.push(["editCount", part.edits.length]);
				if (oldCount) summary.push(["previousResourceCount", oldCount]);
				if (newCount) summary.push(["newResourceCount", newCount]);
			}
			Object.assign(attrs, {
				sourceType: part.kind, track: "file", ...localized("displayName", "workspaceEdits"),
				...localized("explanation", "previousAndNewResourcesAreCounted"),
				preview: summary.map(([key, count]) => indexed(key, { count }))
					.join(" · ") || translations.noCountableEditListRecorded.zh,
			});
			if (entity) localizePreview(entity, undefined, ...(summary.length
				? summary.map(([key, count]) => phrase(key, { count })) : [phrase("noCountableEditListRecorded")]));
			return true;
		}
		case "autoModeResolution": {
			// 仅说明工作台报告的选择，不拿显示名覆盖实际调用的模型
			const name = visible(part.resolved?.name);
			if (name) attrs.resolvedName = name;
			Object.assign(attrs, {
				sourceType: part.kind, track: "event", ...localized("displayName", "automaticModelSelection"),
				...localized("explanation", "automaticSelectionRecordedByTheWorkbench"),
				...(name ? { preview: name } : localized("preview", "noVerifiableNameRecorded")),
			});
			return true;
		}
		default:
			return false;
	}
}
