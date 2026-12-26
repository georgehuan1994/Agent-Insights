import type { IAction } from "@agent-insights/sdk";
import { parse, type Expression, type ObjectExpression } from "acorn";
import { commandSummary, type ICommandStep } from "./command-summary.js";
import { redactionMarker, safe } from "./redact.js";

/**
 * 读取顶层等待的工具调用，允许外层用 text 输出该次调用的完整结果
 * @param expression 脚本中一条独立语句的表达式
 */
function commandOptions(expression: Expression): ObjectExpression | undefined {
	// 限定外层函数和参数个数，避免越过条件、回调或其他调用提取局部命令
	if (expression.type === "CallExpression") {
		const { callee, arguments: args } = expression;
		if (callee.type !== "Identifier" || callee.name !== "text" || args.length !== 1 || args[0]?.type !== "AwaitExpression") return;
		expression = args[0];
	}
	if (expression.type !== "AwaitExpression" || expression.argument.type !== "CallExpression") return;

	// 仅接受 tools.exec_command 的直接调用，动态方法名及可选链不能确定调用目标
	const { callee, arguments: args } = expression.argument;
	if (callee.type !== "MemberExpression" || callee.computed || callee.object.type !== "Identifier" || callee.object.name !== "tools"
		|| callee.property.type !== "Identifier" || callee.property.name !== "exec_command") return;
	if (args.length === 1 && args[0]?.type === "ObjectExpression") return args[0];
}

/**
 * 从静态参数对象中取得唯一的命令字符串，并复查转义解码后才可见的凭据
 * @param options 直接传给工具的对象字面量
 */
function literalCommand(options: ObjectExpression): string | undefined {
	let command: string | undefined;
	for (const property of options.properties) {
		// 展开、动态键和访问器都可能替换命令或触发额外操作
		if (property.type !== "Property" || property.computed || property.kind !== "init") return;
		const { key, value } = property;
		const name = key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
		if (typeof name !== "string" || name === "__proto__") return;

		// 其他参数仅允许简单常量，模板的 cooked 值与 JavaScript 传给工具的文本一致
		const literal = value.type === "Literal" ? value.value :
			value.type === "TemplateLiteral" && !value.expressions.length ? value.quasis[0]?.value.cooked : undefined;
		if (name === "cmd") {
			if (command !== undefined || typeof literal !== "string") return;
			command = literal;
		} else if (literal !== null && !["string", "number", "boolean"].includes(typeof literal)) return;
	}

	// 转义可能隐藏原始字段名和遮盖标记，不能将解码后的敏感参数带入标题
	if (command && !command.includes(redactionMarker) && safe(command) === command) return command;
}

/**
 * 提取 exec 脚本内连续固定调用的展示步骤，不执行脚本或生成命令事实
 * @param action 插件明确声明且已由宿主遮盖的工具请求
 * @returns 所有顶层调用都可概括时返回按源码顺序排列的用途，否则保留通用脚本标题
 */
export function scriptCommandSteps(action: IAction): ICommandStep[] | undefined {
	const script = action.script;
	if (action.kind !== "tool.call" || action.nativeName !== "exec" || script?.language !== "javascript") return;

	// 只解析可能含有目标调用的完整脚本，输入上限与命令解析一致
	const { raw } = script;
	if (raw.length > 8192 || !raw.includes("exec_command") || raw.includes(redactionMarker)) return;
	const commands: string[] = [];
	try {
		// 不跳过无法解释的语句，避免用单个调用概括整个动态脚本
		const { body } = parse(raw, { ecmaVersion: 2022, sourceType: "module" });
		if (body.length > 8) return;
		for (const statement of body) {
			if (statement.type !== "ExpressionStatement") return;
			const options = commandOptions(statement.expression);
			const command = options && literalCommand(options);
			if (!command) return;
			commands.push(command);
		}
	} catch {
		// 残缺语法、脚本或解码后的 JSON 参数嵌套过深时仅显示原始脚本
		return;
	}

	// 复用命令标题的规则，全部调用合计最多展示八步
	const result: ICommandStep[] = [];
	for (const command of commands) {
		const steps = commandSummary({ kind: "command.run", command: { raw: command } })?.steps;
		if (!steps?.some(step => !["run", "partial", "unknown", "unparsed"].includes(step.action.kind)) || result.length + steps.length > 8) return;

		// 相邻调用按源码顺序连接，保留单次调用内部的管道与条件
		for (const step of steps) result.push(result.length && !step.operator ? { ...step, operator: ";" } : step);
	}
	return result.length ? result : undefined;
}
