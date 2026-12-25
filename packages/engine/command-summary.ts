import type { IAction, IEntity } from "@agent-insights/sdk";
import { basename, commandParts, scriptSteps, shorten, summarize, type ICommandStep } from "../sdk/commands.js";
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

/** 主机遮盖后的命令活动，生成列表摘要时无需加载证据 */
type TCommandRow = Pick<IEntity, "kind" | "title" | "attributes">;

/**
 * 只读取本次调用提供的结构化参数
 * @param row 已脱敏的活动
 */
function parameters(row: TCommandRow) {
	const value = row.attributes?.input ?? row.attributes?.arguments;
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 从命令执行项或已知终端工具的请求中读取脱敏原文
 * @param row 已经宿主遮盖的活动，展开原文时应传入详情中的实体
 * @returns 保留换行的命令，没有可确认的命令字段则省略
 */
export function commandText(row: TCommandRow): string | undefined {
	const a = row.attributes;
	if (!a || a.masked === true) return;

	// 回执可沿用调用的轨道，权限项也可能携带命令，均不代表发起了新的执行请求
	if (row.kind !== "command") {
		if (row.kind !== "tool" && row.kind !== "copilot.toolCall") return;
		const tool = a.toolId ?? a.toolName ?? row.title;
		if (a.track !== "command" && (typeof tool !== "string" ||
			!/^(?:functions\.)?(?:bash|powershell|shell|shell_command|exec|exec_command|run_in_terminal|execute_command)$/i.test(tool))) return;
	}

	// Copilot SDK 的顶层命令可能是展示版本，优先读取同次请求的 arguments
	// Codex 调用在 input.cmd 中记录脚本，工作台终端卡片则以原始命令为准
	const args = parameters(row);
	const value = a.arguments != null && a.input == null ? args?.command ?? args?.cmd ?? a.command :
		a.command ?? args?.cmd ?? args?.command;
	return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * 在宿主完成字段遮盖、尚未截短列表属性时生成命令摘要
 * @param row 已脱敏的命令活动
 * @param action 插件确认的本端动作，缺失时只处理旧格式的原始参数
 * @param inferredPurpose 与本端命令完全一致的唯一推断提议所附用途，不能替代本端说明
 * @returns 请求用途与原文预览，非命令活动或缺少请求原文时省略
 */
export function commandSummary(row: TCommandRow, action?: IAction, inferredPurpose?: string): ICommandSummary | undefined {
	const raw = action ? action.command?.raw : commandText(row);
	if (!raw) return;
	const command = raw.trim();
	const input = parameters(row);
	const preview = shorten(raw, 240);
	const expandable = raw.length > 240 || /[\r\n]/.test(raw);
	const incomplete = row.attributes?.commandTruncated === true || input?.commandTruncated === true;
	const fields: Omit<ICommandSummary, "steps"> = { preview, expandable: expandable || undefined, incomplete: incomplete || undefined };

	// 界面省略不影响解析，来源命令已截断或内容被遮盖时不可猜测后续操作
	if (incomplete || command.includes("〔内容已遮盖〕")) return { ...fields, steps: [{ operator: "", action: { kind: "run" } }] };
	const parts = action?.command?.argv ? commandParts(raw, action.command.argv) : scriptSteps(command);
	const last = parts?.at(-1)?.words[0];
	if (last && parts?.every(step => !step.operator || step.operator === "&&")) fields.program = shorten(basename(last), 80);
	const parsed = parts && summarize(parts);
	if (parsed) return { ...fields, steps: parsed };

	// 只信任同一请求参数里的说明，权限摘要、终端卡片文案及编辑版本都不能替代 Agent 的原意
	const purpose = action?.purposes?.find(item => item.source === "agent" && (item.role === "description" || item.role === "goal"));
	const description = action ? purpose?.text : input?.description;
	if ((purpose || row.attributes?.inputFromHost !== true && (input?.cmd ?? input?.command) === raw) &&
		typeof description === "string" && description.trim() && !description.includes("〔内容已遮盖〕")) {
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
	const note = inferredPurpose?.trim() && !inferredPurpose.includes("〔内容已遮盖〕") ? shorten(inferredPurpose, 200) : undefined;
	return { ...fields, steps: [{ operator: "", action: { kind } }], ...(note && { inferredPurpose: note }) };
}
