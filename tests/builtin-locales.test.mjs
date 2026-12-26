import assert from "node:assert/strict";
import { test } from "node:test";
import { checkBundle } from "../scripts/check-locales.mjs";

// 同一语义既可调整参数顺序，也能在译文中重复引用参数
const files = {
	en: JSON.stringify({ "web.formatAtLine": "Error on line {line} of {file}" }),
	"zh-CN": JSON.stringify({ "web.formatAtLine": "{file} 第 {line} 行出错" }),
	ja: JSON.stringify({ "web.formatAtLine": "{file} の {line} 行目でエラーが発生しました" }),
	ko: JSON.stringify({ "web.formatAtLine": "{file}의 {line}번째 줄에 오류가 있습니다" }),
};

test("译员能在单个语言文件内重排参数，缺译不会由英语回退掩盖", () => {
	const changed = { ...files, ja: '{"web.formatAtLine":"{line} 行目（{file}）"}' };
	const key = "web.formatAtLine";
	const original = checkBundle("apps/workbench", files)[key];
	assert.deepEqual(checkBundle("apps/workbench", changed)[key], { ...original, ja: "{line} 行目（{file}）" });

	// 保留重复键的原始 JSON，避免测试数据在进入检查器前就被合并
	for (const [ko, reason] of [
		["{}", "缺译"],
		['{"web.formatAtLine":"  "}', "空译"],
		['{"web.formatAtLine":"{file} \\u202e {line}"}', "控制字符"],
		['{"web.formatAtLine":"{file} {row}"}', "占位符"],
		['{"web.formatAtLine":"{file} {line}}"}', "占位符"],
		['{"web.formatAtLine":"{file} {line}", "web.formatAtLine":"{file} {line}"}', "重复键"],
	]) {
		assert.throws(() => checkBundle("apps/workbench", { ...files, ko }), error =>
			error.message.includes("apps/workbench/locales/ko.json " + key) && error.message.includes(reason));
	}
	assert.throws(() => checkBundle("apps/workbench", { ...files, ja: '{"web.missing":"test"}' }), /ja\.json web\.missing 未知键/);
	assert.throws(() => checkBundle("apps/cli", files), /en\.json web\.formatAtLine 无效的组件键/);
});

test("英语计数模板必须具备完整的复数分支，每个分支都须保留原文参数", () => {
	const key = "web.count.activities";
	const count = {
		en: JSON.stringify({ [key]: { one: "{count} activity", other: "{count} activities" } }),
		"zh-CN": JSON.stringify({ [key]: "{count} 项活动" }),
		ja: JSON.stringify({ [key]: "{count} 件のアクティビティ" }),
		ko: JSON.stringify({ [key]: "활동 {count}개" }),
	};
	assert.equal(checkBundle("apps/workbench", count)[key].en.one, "{count} activity");
	for (const fields of [{ other: "{count} activities" }, { one: "{count} activity" }, { one: "an activity", other: "{count} activities" }]) {
		assert.throws(() => checkBundle("apps/workbench", { ...count, en: JSON.stringify({ [key]: fields }) }), /en\.json web\.count\.activities/);
	}
});
