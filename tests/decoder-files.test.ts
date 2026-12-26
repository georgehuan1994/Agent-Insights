import assert from "node:assert/strict";
import { test } from "node:test";
import { readDecoderFiles } from "@agent-insights/testing";
import { decoder as codex } from "../plugins/codex/index.js";
import { codexRead } from "./fixtures/products/codex.js";

test("合成来源只允许根内相对路径，各次解码隔离文件", async () => {
	for (const path of ["/absolute", "../outside", "folder/../../outside", "D:/absolute", "folder\\file"]) {
		await assert.rejects(readDecoderFiles(codex, { [path]: "demo" }), /根内相对路径/);
	}
	assert.equal((await readDecoderFiles(codex, codexRead)).sessions.length, 1);
	assert.equal((await readDecoderFiles(codex, {})).sessions.length, 0);
});
