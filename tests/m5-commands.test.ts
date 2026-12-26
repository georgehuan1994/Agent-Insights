import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeCommand, type IAction } from "@agent-insights/sdk";
import { commandSummary } from "../packages/engine/command-summary.js";
import { TraceStage } from "../packages/engine/staging.js";
import { inline } from "./fixtures/m1/plugins.js";

test("M5 §8.2 PowerShell 原文读取、上限和目录过滤不混入路径", () => {
	const read = analyzeCommand("Get-Content -Raw src/demo.ts", "D:\\demo");
	assert.equal(read.coverage, "complete");
	assert.deepEqual(read.steps[0]?.targets, [{ basis: "static", value: "src/demo.ts", base: "D:\\demo", kind: "file" }]);
	assert.equal(read.steps[0]?.rawText, true);
	assert.equal(read.steps[0]?.kind, "file.read");
	const limited = analyzeCommand("Get-Content -TotalCount 50 src/demo.ts").steps[0]!;
	assert.equal(limited.limit, 50);
	assert.deepEqual(limited.targets[0]?.range, { firstLine: 1, lineCount: 50 });
	const list = analyzeCommand("Get-ChildItem -Filter *.ts -Recurse -Path src").steps[0]!;
	assert.deepEqual(list.targets, [{ basis: "static", value: "src", kind: "directory" }]);
	assert.deepEqual([list.glob, list.recursive], ["*.ts", true]);
	const log = analyzeCommand("git log -n 5 -- src/demo.ts").steps[0]!;
	assert.deepEqual([log.operation, log.limit, log.targets.map(item => item.value)], ["gitLog", 5, ["src/demo.ts"]]);
});

test("M5 §8.2 静态步骤保留连接与 UTF-16 范围，不展开动态写入或重定向", () => {
	const command = "  rg -n token src && pnpm test || custom-tool ; cat 'src/📂 demo.ts' | tail -n 2 ";
	const parsed = analyzeCommand(command);
	assert.equal(parsed.coverage, "partial");
	assert.deepEqual(parsed.steps.map(step => [step.operator, command.slice(step.start, step.end), step.operation]), [
		["", "rg -n token src", "search"], ["&&", "pnpm test", "test"], ["||", "custom-tool", undefined],
		[";", "cat 'src/📂 demo.ts'", "read"], ["|", "tail -n 2", "last"],
	]);
	assert.equal(parsed.steps[0]?.pattern, "token");
	assert.equal(parsed.steps[0]?.targets[0]?.value, "src");
	assert.equal(parsed.steps[2]?.unresolved, "unsupported");
	const partial = analyzeCommand("rg -n token src && cat $FILE > result");
	assert.equal(partial.coverage, "partial");
	assert.deepEqual(partial.steps.map(step => [step.operator, step.kind, step.unresolved]),
		[["", "text.search", undefined], ["&&", undefined, "syntax"]]);
	const write = analyzeCommand("Set-Content -Path src/demo.ts -Value $body");
	assert.equal(write.coverage, "partial");
	assert.deepEqual(write.steps.map(row => [row.kind, row.targets[0]?.value, row.unresolved]),
		[["file.write", "src/demo.ts", "dynamicValue"]]);
	for (const raw of ["Get-Content -Unknown src/demo.ts", "git log --noSuchFlag 4 -- x", "cat x > y", "load('x')", "cat $p"]) {
		const unknown = analyzeCommand(raw);
		assert.equal(unknown.coverage, "opaque", raw);
		assert.deepEqual(unknown.steps.flatMap(step => step.targets), []);
	}
});

test("M5 §8.2 原生 argv 不二次解释路径，仅明确的解释器脚本可出现多个动作", () => {
	const argv = ["cat", "demo.ts && rm fake.txt"];
	const raw = argv.join(" ");
	const action: IAction = { kind: "command.run", command: { raw, argv } };
	assert.deepEqual(analyzeCommand(raw, undefined, argv).steps.map(item => [item.kind, item.targets[0]?.value]),
		[["file.read", argv[1]]]);
	assert.deepEqual(commandSummary(action)?.steps.map(step => step.action.kind), ["read"]);
	const git = ["git", "log", "-n", "5", "--", "src/a b.ts"];
	assert.deepEqual(analyzeCommand(git.join(" "), undefined, git).steps[0]?.targets.map(row => row.value), ["src/a b.ts"]);
	const shell = ["pwsh", "-Command", "Get-Content -Raw src/demo.ts && pnpm test"];
	const text = shell.join(" ");
	const quoted = 'pwsh -Command "Get-Content -Raw src/demo.ts"';
	const inner = analyzeCommand(quoted).steps[0]!;
	assert.deepEqual([inner.kind, quoted.slice(inner.start, inner.end)], ["file.read", "Get-Content -Raw src/demo.ts"]);
	assert.deepEqual(analyzeCommand(text, undefined, shell).steps.map(row => text.slice(row.start, row.end)),
		["Get-Content -Raw src/demo.ts", "pnpm test"]);
});

test("标题的概括不能为精确查询添加未经核实的路径或动作", () => {
	// 标题可以说出查询用途，但不能将选项值、提交引用或多个目录拼入单个文件目标
	for (const raw of ["git log --noSuchFlag 4 -- x", "rg foo apps packages", "rg foo -g '*.ts' -g '!dist'", "Get-Content -Unknown src/demo.ts"]) {
		const summary = commandSummary({ kind: "command.run", command: { raw } })!;
		assert.ok(!["partial", "run"].includes(summary.steps[0]!.action.kind));
		const analysis = analyzeCommand(raw);
		assert.equal(analysis.coverage, "opaque");
		assert.deepEqual(analysis.steps.flatMap(step => step.targets), []);
	}

	// 外层引号之后还有程序时，不能将后续参数作为解释器内的文件读取
	for (const raw of ["bash -lc 'git status' && cat src/a.ts", 'pwsh -Command "git status" ; cat x']) {
		assert.equal(analyzeCommand(raw).coverage, "opaque");
	}
});

test("M5 §8.2 低置信度命令采用本端用途，授权理由不冒充 Agent 说明", () => {
	const action: IAction = { kind: "command.run", command: { raw: "custom-tool $body" },
		purposes: [{ role: "justification", source: "agent", text: "Permission?" }] };
	assert.equal(commandSummary(action)?.agent, undefined);
	action.purposes!.push({ source: "agent", role: "goal", text: "Inspect the sample" });
	assert.equal(commandSummary(action)?.description, "Inspect the sample");
});

test("M5 静态解释不能声称已观测到目标，也不能将范围越过命令末尾", () => {
	const raw = "cat demo.ts";
	for (const edit of ["range", "basis", "coverage"]) {
		const analysis = analyzeCommand(raw);
		if (edit === "range") analysis.steps[0]!.end++;
		if (edit === "basis") analysis.steps[0]!.targets[0]!.basis = "observed";
		if (edit === "coverage") analysis.coverage = "opaque";
		const stage = new TraceStage(inline, new AbortController().signal);
		assert.throws(() => stage.append({ entities: [{ id: "record", kind: "command", type: "event", sequence: 0,
			scope: { history: "current", stream: "main", segment: "file" },
			evidence: [{ root: "default", path: "record.json", resourceVersion: "v1" }],
			facts: [{ id: "call", role: "invocation", mode: "submit", evidence: [0],
				response: { channel: "tool", coverage: "observable" }, action: { kind: "command.run", command: { raw, analysis } } }] }] }),
		/stage.invalidCommand/);
	}
});
