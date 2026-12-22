import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ESLint } from "eslint";

const check = new ESLint();
const fix = new ESLint({ fix: true });

/**
 * 按虚拟文件路径加载仓库规则，所有检查和修复都在内存中进行
 * @param source 待检查的 TypeScript 样本
 * @param filePath 决定 ESLint 配置匹配范围的仓库相对路径
 * @param eslint 仅检查或同时修复样本的 ESLint 实例
 */
async function lint(source: string, filePath: string, eslint = check) {
	const [result] = await eslint.lintText(source, { filePath });
	assert.ok(result);
	return result;
}

test("接口、类型别名和枚举按声明种类检查前缀及其后的 PascalCase 名称", async () => {
	// 覆盖缺少前缀、单词首字母恰好与前缀相同、只有前缀三种情况
	const invalid = [
		"export interface Entity {}", "export type Row = Entity;", "export enum State { Ready }",
		"export interface Inspector {}", "export type Trace = Inspector;", "export enum Event { Ready }",
		"export interface I {}", "export type T = I;", "export enum E { Ready }",
	];
	const expected = invalid.map((_, index) => ["@typescript-eslint/naming-convention", 2, index + 1]);

	// 工作台和插件另有导入限制，仍应继承统一命名规则
	for (const path of ["packages/sdk/sample.ts", "apps/workbench/sample.tsx", "plugins/demo/sample.ts"]) {
		const result = await lint(invalid.join("\n"), path);
		assert.deepEqual(result.messages.map(item => [item.ruleId, item.severity, item.line]), expected);
	}

	// 类型参数、枚举成员和类名不要求声明前缀
	const valid = [
		"export interface IEntity<Value> { value: Value }",
		"export type TRow = IEntity<string>;",
		"export const enum EState { Ready }",
		"export class Context {}",
	];
	assert.deepEqual((await lint(valid.join("\n"), "examples/demo/sample.ts")).messages, []);
});

test("修复泛型、比较和算术表达式的间距，保留 TSX 泛型尾逗号和文本内容", async () => {
	// 使用会话列表中的分组、来源筛选和时间范围表达式，区分泛型尖括号、比较符和一元运算符
	const path = "apps/workbench/sample.tsx";
	const source = [
		"export const groups = new Map<string,IGroup>();",
		"export const active = sessions.filter(s=>s.plugin!==host);",
		"export const cutoff = Date.now()-period*86400000;",
		"export const identity = <T,>(item:T|null)=>item;",
		"export const view = <span>{cutoff<-1 ? 'a,b' : 'x+y'}</span>;",
	].join("\n");
	const expected = [
		"export const groups = new Map<string, IGroup>();",
		"export const active = sessions.filter(s => s.plugin !== host);",
		"export const cutoff = Date.now() - period * 86400000;",
		"export const identity = <T,>(item: T | null) => item;",
		"export const view = <span>{cutoff < -1 ? 'a,b' : 'x+y'}</span>;",
	].join("\n");

	// 缺失间距必须触发错误，修复后的样本再次运行时应保持不变
	const result = await lint(source, path);
	assert.ok(result.errorCount > 0);
	const fixed = await lint(source, path, fix);
	assert.equal(fixed.output, expected);
	assert.deepEqual(fixed.messages, []);
	assert.equal((await lint(expected, path, fix)).output, undefined);
});

test("为非空对象和解构补齐内侧空格，保留空对象和 JSX 表达式的边界", async () => {
	// JSX 属性中的双层大括号分别表示表达式容器和对象字面量
	const path = "apps/workbench/sample.tsx";
	const source = [
		"const {groups, count} = summary;",
		"export const View = ({title}) => <List data={{groups, count}} options={{}}>{title}</List>;",
		"export const snapshot = {stats: {count},\n\titems: [groups]};",
	].join("\n");
	const expected = [
		"const { groups, count } = summary;",
		"export const View = ({ title }) => <List data={{ groups, count }} options={{}}>{title}</List>;",
		"export const snapshot = { stats: { count },\n\titems: [groups] };",
	].join("\n");

	// 嵌套对象和数组旁的大括号也要补空格，同时保留多行对象原有的换行
	const result = await lint(source, path);
	assert.ok(result.errorCount > 0);
	assert.ok(result.messages.every(item => item.ruleId === "object-curly-spacing"));
	const fixed = await lint(source, path, fix);
	assert.equal(fixed.output, expected);
	assert.deepEqual(fixed.messages, []);
	assert.equal((await lint(expected, path, fix)).output, undefined);
});

test("相邻接口的空行补在前置注释前，保留行尾说明和 CRLF", async () => {
	const path = "packages/sdk/sample.ts";
	const first = "export interface IActor {}; // 行尾说明";
	const second = "// 兼容说明\r\n/**\r\n * 活动记录\r\n */\r\ninterface IEntity extends IActor {}";
	const third = "interface IEvent extends IEntity {}";
	const fourth = "/** 会话记录 */\r\nexport default interface ISession extends IEvent {}";
	const sections = [first, second, third, fourth];
	const source = sections.join("\r\n");
	const expected = sections.join("\r\n\r\n");

	// 先检查错误数量，防止只有修复模式才会执行规则
	const result = await lint(source, path);
	assert.deepEqual(result.messages.map(item => item.ruleId), Array(3).fill("local/interface-spacing"));

	// 修复后再次运行应保持原样
	const fixed = await lint(source, path, fix);
	assert.equal(fixed.output, expected);
	assert.deepEqual(fixed.messages, []);
	assert.equal((await lint(expected, path, fix)).output, undefined);
});

test("同一行的接口按原缩进拆开，已有空行和其他导出保持原样", async () => {
	const path = "apps/workbench/sample.tsx";
	const source = [
		"export namespace Demo {",
		"\texport interface IFirst {} export interface ISecond {}",
		"",
		"\t/** 已有空行 */",
		"\texport interface IThird {}",
		"\texport type TItem = string;",
		"\texport interface IFourth {}",
		"}",
	].join("\n");
	const fixed = await lint(source, path, fix);
	assert.equal(fixed.output, source.replace("{} export", "{}\n\n\texport"));
	assert.deepEqual(fixed.messages, []);
});
