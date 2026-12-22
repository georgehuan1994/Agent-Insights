import { record, type TRecordData } from "./replay.js";
import { visible } from "./sdk-display.js";

/**
 * 仅将完整匹配的工作台固定提示映射为中文进度，不复制可能含工具输入或附件的正文
 * @param value 工作台进度片段的 Markdown 内容对象
 * @returns 可核实的进度提示，未知格式或非公开内容返回 undefined
 */
function progressLabel(value: unknown): string | undefined {
	const content = record(value);
	if (content.role != null || content.kind != null || content.type != null || content.isHidden || content.isPrivate) return;
	const text = content.value;
	if (typeof text !== "string" || text.length > 100) return;

	// 开始与完成提示各自独立，不用其中一项给另一项补时间或结果
	if (/^optimi[sz]ed tool selection[.…]*$/i.test(text)) return "已优化工具选择";
	if (/^optimi[sz]ing tool selection[.…]*$/i.test(text)) return "正在优化工具选择";
	if (/^compacted (?:the )?conversation[.…]*$/i.test(text)) return "已压缩对话";
	if (/^compacting (?:the )?conversation[.…]*$/i.test(text)) return "正在压缩对话";
	if (/^recovered from (?:a |the )?request error[.…]*$/i.test(text)) return "已从请求错误中恢复";
	if (/^recovering from (?:a |the )?request error[.…]*$/i.test(text)) return "正在从请求错误中恢复";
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
 * 只展示自动模式记录中可与标识核对的常见模型名称，不从请求或后续轮次推测选择结果
 * @param value 自动模式响应的 resolved 对象
 * @returns 格式和标识均可核对的名称，其他情况不输出原值
 */
function resolvedName(value: unknown): string | undefined {
	const { id, name } = record(value);
	if (typeof id !== "string" || typeof name !== "string" || name.length > 96 || id.length > 96
		|| visible(name) !== name || visible(id) !== id) return;

	// 仅忽略名称和标识的大小写、版本分隔符及括号差异，排除自定义标题和携带输入的字符串
	if (!/^(?=.*\d)(?:GPT|Claude|Gemini|Grok|o[134])(?:[ .-][a-z0-9]{1,16}){0,8}(?: \([a-z0-9]{1,16}\))?$/i.test(name)
		|| /private|secret|token|password|credential|authorization|cookie/i.test(name)) return;
	if (name.toLowerCase().replace(/[ .()-]/g, "") === id.toLowerCase().replace(/[ .()-]/g, "")) return name;
}

/**
 * 补充工作台进度、工作区编辑和自动模式选择的用途与计数，保留原响应片段作为独立观察
 * @param part 重放后请求响应数组中的一项
 * @param attrs 当前活动的可展示字段，未知片段保持原样
 * @returns 是否识别了片段类型
 */
export function describePart(part: TRecordData, attrs: TRecordData): boolean {
	switch (part.kind) {
		case "progressTaskSerialized":
		case "progressMessage": {
			const task = part.kind === "progressTaskSerialized";
			const label = progressLabel(part.content);
			const count = task && Array.isArray(part.progress) ? part.progress.length : undefined;

			// 附加进度项可能含工具输入，仅计算数组长度，缺少数组与明确的空数组分别保留
			if (count !== undefined) attrs.progressCount = count;
			const extra = count !== undefined && count > 0 ? count + " 条附加进度" : undefined;
			Object.assign(attrs, {
				sourceType: part.kind, track: "event", displayName: task ? "任务进度" : "进度消息",
				explanation: "工作台报告的处理进度，仅展示已识别的提示及附加条数，无法据此判断请求或工具是否成功",
				preview: [label, extra].filter(Boolean).join(" · ") || "进度正文已省略",
			});
			return true;
		}
		case "workspaceEdit": {
			const summary: string[] = [];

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
				summary.push(part.edits.length + " 项编辑");
				if (oldCount) summary.push(oldCount + " 项含原资源");
				if (newCount) summary.push(newCount + " 项含新资源");
			}
			Object.assign(attrs, {
				sourceType: part.kind, track: "file", displayName: "工作区编辑",
				explanation: "工作台记录的编辑条目，原资源与新资源分别计数，不能据此判定文件已删除、创建或保存",
				preview: summary.join(" · ") || "未记录可计数的编辑列表",
			});
			return true;
		}
		case "autoModeResolution": {
			const name = resolvedName(part.resolved);
			if (name) attrs.resolvedName = name;
			Object.assign(attrs, {
				sourceType: part.kind, track: "event", displayName: "自动模式选择",
				explanation: "工作台记录的自动模式选择，后续轮次实际使用的模型需核对各自的调用记录",
				preview: name ?? "未记录可核对的名称",
			});
			return true;
		}
		default:
			return false;
	}
}
