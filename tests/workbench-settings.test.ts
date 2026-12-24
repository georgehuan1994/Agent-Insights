import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setLocale } from "../packages/i18n/index.ts";
import { canToggleUpdate, settingsGroups } from "../apps/workbench/settings-model.ts";

test("关闭自动检查后只允许操作总开关，重新开启时三个子项均可修改", () => {
	for (const check of [true, false]) {
		assert.equal(canToggleUpdate("check", check), true);
		for (const key of ["app", "plugins", "languages"] as const) {
			assert.equal(canToggleUpdate(key, check), check);
		}
	}
});

test("设置分类复用浏览器偏好，管理服务决定更新选项是否可见", () => {
	// 没有管理服务的工作区仍提供完整的浏览器偏好
	const local = settingsGroups("  ", false, false);
	assert.deepEqual(local.map(group => group.id), ["common", "appearance", "language", "layout"]);
	assert.deepEqual(local[0]?.items, [...local[1]!.items, ...local[2]!.items]);
	assert.deepEqual(settingsGroups("自动更新", false, false), []);

	// 同一组更新项的标识不随服务器部署模式改变，应用生效时机则不同
	const normal = settingsGroups("", true, false).at(-1)!;
	const remote = settingsGroups("", true, true).at(-1)!;
	assert.equal(normal.id, "updates");
	assert.deepEqual(normal.items.map(item => item.key), ["check", "app", "plugins", "languages"]);
	assert.notEqual(normal.items[1]!.description, remote.items[1]!.description);
});

test("设置搜索按当前语言匹配分类、名称和说明，同一项只返回原分类", () => {
	setLocale("zh-CN");
	const matches = settingsGroups("  常用设置  主题  ", true, false);
	assert.deepEqual(matches.map(group => group.id), ["appearance"]);
	assert.deepEqual(matches[0]?.items.map(item => item.key), ["theme"]);

	// 语言类查询既能找到显示语言，也能找到更新语言包的服务选项
	assert.deepEqual(settingsGroups("语言", true, false).map(group => group.id), ["language", "updates"]);
	assert.deepEqual(settingsGroups("更新 第三方", true, false)[0]?.items.map(item => item.key), ["plugins"]);
	assert.deepEqual(settingsGroups("管理语言包", true, false).map(group => group.id), ["language"]);
	assert.deepEqual(settingsGroups("管理语言包", false, false), []);
	assert.deepEqual(settingsGroups("重置布局", false, false).map(group => group.id), ["layout"]);
	assert.deepEqual(settingsGroups("不存在的配置项", true, false), []);

	// 英文大小写及跨字段搜索不依赖中文标签
	setLocale("en");
	assert.deepEqual(settingsGroups("APPEARANCE dark", true, false)[0]?.items.map(item => item.key), ["theme"]);
	assert.deepEqual(settingsGroups("颜色主题", true, false), []);
});
