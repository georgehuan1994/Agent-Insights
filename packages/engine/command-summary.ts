import type { IAction } from "@agent-insights/sdk";
import { basename, commandParts, scriptSteps, shorten, summarize, type ICommandStep } from "../sdk/commands.js";
import { redactionMarker } from "./redact.js";
export type { ICommandStep } from "../sdk/commands.js";

/** 对话和事件共用的命令语义，执行状态仍由活动及回执给出 */
export interface ICommandSummary {
	/** 按请求顺序排列的动作，使用 Agent 自述时为空 */
	steps: ICommandStep[];

	/** 同次调用附带的用途说明，原文不参与翻译 */
	description?: string;

	/** 是否需要标注「Agent 说明」 */
	agent?: true;

	/** 唯一推断关联的提议用途，仅供并列展示，不属于本端输入 */
	inferredPurpose?: string;

	/** 已脱敏的单行命令预览，最多 240 个 UTF-16 码元 */
	preview: string;

	/** 简单命令或连续成功链末步的程序名，时间轴不再自行拆分预览 */
	program?: string;

	/** 是否可按需读取长命令或多行命令 */
	expandable?: boolean;

	/** 来源是否明确报告命令原文已被截断 */
	incomplete?: boolean;
}

/**
 * 根据插件提交的标准动作生成脱敏的单行预览与静态语义
 * @param action 该事实自身提供的动作
 * @param inferredPurpose 与本端命令一致的唯一推断提议用途，仅作展示
 * @returns 未提供明确命令时省略摘要
 */
export function commandSummary(action: IAction, inferredPurpose?: string): ICommandSummary | undefined {
	const raw = action.command?.raw;
	if (!raw?.trim()) return;
	const command = raw.trim();
	const preview = shorten(raw, 240);
	const expandable = raw.length > 240 || /[\r\n]/.test(raw);
	const incomplete = action.command?.truncated === true;
	const fields: Omit<ICommandSummary, "steps"> = { preview, expandable: expandable || undefined, incomplete: incomplete || undefined };

	// 命令缺少原始参数时保留可见预览，不用缺失的值推断动作
	if (incomplete || command.includes(redactionMarker)) return { ...fields, steps: [{ operator: "", action: { kind: "run" } }] };
	const parts = action.command?.argv ? commandParts(raw, action.command.argv) : scriptSteps(command);
	const last = parts?.at(-1)?.words[0];
	if (last && parts?.every(step => !step.operator || step.operator === "&&")) fields.program = shorten(basename(last), 80);
	const parsed = parts && summarize(parts);
	if (parsed) return { ...fields, steps: parsed };

	// 只信任同一请求参数里的说明，权限摘要、终端卡片文案及编辑版本都不能替代 Agent 的原意
	const purpose = action.purposes?.find(item => item.source === "agent" && (item.role === "description" || item.role === "goal"));
	const description = purpose?.text;
	if (typeof description === "string" && description.trim() && description.trim() !== redactionMarker) {
		return { ...fields, steps: [], description: shorten(description, 200), agent: true };
	}

	// 脚本内容未知时只描述启动动作，组合命令不省略未能解释的步骤
	if (parts?.length === 1) {
		const [name, option, path] = parts[0]!.words;
		if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(basename(name!)) && option?.toLowerCase() === "-file" && path) {
			const file = shorten(basename(path), 120);
			return { ...fields, steps: [{ operator: "", action: { kind: "powershell", file } }] };
		}
	}
	const kind = !parts || parts.length > 1 ? "partial" : "run";
	const note = inferredPurpose?.trim() && inferredPurpose.trim() !== redactionMarker ? shorten(inferredPurpose, 200) : undefined;
	return { ...fields, steps: [{ operator: "", action: { kind } }], ...(note && { inferredPurpose: note }) };
}
