import { withFiles } from "./fixtures/files.js";
import { readPlugin } from "@agent-insights/testing";
import assert from "node:assert/strict";
import { test } from "node:test";
import codex from "../plugins/codex/index.js";
import { codexRead } from "./fixtures/products/codex.js";

test("合成来源只允许根内相对路径，各次解码隔离文件", async () => {
	for (const path of ["/absolute", "../outside", "folder/../../outside", "D:/absolute", "folder\\file"]) {
		await assert.rejects(withFiles({ [path]: "demo" }, root => readPlugin(codex, root)), /根内相对路径/);
	}
	assert.equal((await withFiles(codexRead, root => readPlugin(codex, root))).sessions.length, 1);
	assert.equal((await withFiles({}, root => readPlugin(codex, root))).sessions.length, 0);
});
