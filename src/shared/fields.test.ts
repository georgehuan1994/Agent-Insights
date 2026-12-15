import assert from "node:assert/strict";
import { test } from "node:test";
import { fields } from "./fields.js";

/** 核对原对象的身份，避免为读取可选字段复制或改写记录 */
function identity(): void {
	// 空对象和没有原型的对象也应原样返回
	for (const record of [{ content: [{ type: "text" }] }, {}, Object.create(null)]) {
		assert.equal(fields(record), record);
	}
}

/** 无效输入独立回退，避免把上一条记录的临时字段带到下一条 */
function fallback(): void {
	for (const value of [undefined, null, [], [{ type: "text" }], "text", 1, true, identity]) {
		const empty = fields(value);
		assert.deepEqual(empty, {});
		assert.notEqual(fields(value), empty);
	}
}

test("fields 保留非数组对象的原引用", identity);
test("fields 为缺失值、数组和非对象值分别创建空对象", fallback);
