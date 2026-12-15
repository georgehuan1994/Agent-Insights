import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sourceStamp } from "./source.js";

/** 核对文件版本标识中的字段顺序和纳秒时间精度 */
function metadata(): void {
	// 以当前测试文件为普通文件样本，直接对比大整数，避免时间戳转换为浮点数后丢失精度
	const path = import.meta.filename;
	const stat = lstatSync(path, { bigint: true });
	assert.deepEqual(sourceStamp(path).split(":").map(BigInt), [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]);
}

/** 验证非常规文件和无法访问的路径都没有版本标识 */
function unavailable(): void {
	// 普通文件下不可能有子项，借此分别覆盖目录和读取元数据失败两种情况
	assert.equal(sourceStamp(import.meta.dirname), "");
	assert.equal(sourceStamp(join(import.meta.filename, "missing")), "");
}

test("sourceStamp 按约定顺序保留文件身份、大小和纳秒时间", metadata);
test("sourceStamp 对目录和无效路径返回空字符串", unavailable);
