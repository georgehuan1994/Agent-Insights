import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesLocator, parseLinkLocator, parseSearchLocator } from "./locator.js";

/** 宽松检索与严格链接在显式来源、冒号和十进制格式上有不同约束 */
function syntax(): void {
	const expected = { source: "W1", line: 12, block: 0 };
	assert.deepEqual(parseSearchLocator("w1:12[0]"), expected);
	assert.deepEqual(parseLinkLocator("w1:12[0]"), expected);

	// 检索允许全角冒号、前导零和可选的 L 前缀，链接只接受规范的来源与行号
	for (const term of ["W1：12[0]", " W1 : L12[0] ", "W1:012[0]", "W1:L12[0]"]) {
		assert.deepEqual(parseSearchLocator(term), expected);
		assert.equal(parseLinkLocator(term), undefined);
	}
	assert.equal(parseSearchLocator("L12")?.line, 12);
	assert.equal(parseSearchLocator("L12")?.source, undefined);
	assert.equal(parseSearchLocator("L0")?.line, 0);
	assert.equal(parseLinkLocator("L12"), undefined);
	assert.equal(parseLinkLocator("A:0"), undefined);

	// 非法表达式在搜索框中仍可按原文匹配，不能作为定位参数进入页面
	for (const term of ["", "12", "A:12[]", "1A:12", "A:12[-1]", "A:12[1]x", "A-12-1", "data.files[2]"]) {
		assert.equal(parseSearchLocator(term), undefined);
		assert.equal(parseLinkLocator(term), undefined);
	}
}

/** 同一条目引用多种来源时逐条判断，块号零和未指定块号必须区分 */
function matching(): void {
	const whole = parseSearchLocator("L12");
	const exact = parseLinkLocator("A:12[0]");
	const other = parseSearchLocator("W1：L12");
	assert.ok(whole && exact && other);
	assert.ok(matchesLocator(whole, "A", { line: 12, block: 2 }));
	assert.ok(matchesLocator(exact, "A", { line: 12, block: 0 }));
	assert.ok(!matchesLocator(exact, "A", { line: 12 }));
	assert.ok(!matchesLocator(exact, "A", { line: 12, block: 1 }));
	assert.ok(!matchesLocator(exact, "A", { source: "W1", line: 12, block: 0 }));
	assert.ok(matchesLocator(other, "A", { source: "W1", line: 12 }));
	assert.ok(!matchesLocator(other, "W1", { line: 13 }));
}

test("检索与链接按各自的格式解析定位表达式", syntax);
test("行定位优先使用记录来源，省略块号时匹配整行", matching);
