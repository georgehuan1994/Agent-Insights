import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { chromium, type Locator } from "playwright-core";
import type { Changes } from "../packages/engine/protocol.js";

// 支持 CI 显式指定浏览器，也可使用系统安装的 Chrome 或 Edge
const executablePath = [
	process.env.CHROME_PATH,
	"C:/Program Files/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/usr/bin/chromium", "/usr/bin/google-chrome", chromium.executablePath(),
].find(file => file && existsSync(file));

/**
 * 启动打包后的工作台，返回本次测试的回环地址
 * @param t 负责在测试结束后关闭子进程的上下文
 * @param root 内置插件的合成目录根，省略时只加载演示插件
 */
async function startWorkbench(t:TestContext,root?:string) {
	// 内置来源、VS Code 附加目录和外部插件清单均与本机配置隔离
	const env = root ? {
		...process.env, AGENT_INSIGHTS_HOME:join(root,"insights"), VSCODE_USER_HOME:join(root,"Code","User"),
		CODEX_HOME:join(root,"codex"), CLAUDE_CONFIG_DIR:join(root,"claude"),
		COPILOT_HOME:join(root,"copilot"), UED_HOME:join(root,"ued")
	} : process.env;
	const args = ["--port","0","--no-open"];
	if (!root) args.unshift("--demo");
	const child = fork("dist/cli.mjs", args, { env, silent:true, execArgv:[] });
	t.after(async () => {
		if (child.connected) {
			const stopped = once(child,"exit");
			child.disconnect();
			await stopped;
		}
		if (root) rmSync(root,{recursive:true,force:true,maxRetries:3});
	});
	const [output] = await once(child.stdout!,"data");
	const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(output))?.[0];
	assert.ok(url);
	return url;
}

test("演示工作台从一次失败定位证据、比较复测并查看文件版本", { timeout: 60_000 }, async t => {
	assert.ok(executablePath, "请通过 CHROME_PATH 指定 Chromium 浏览器");
	const url = await startWorkbench(t);

	// 保护本机接口，未经工作台约定的调用不得读取目录
	const endpoint = url + "api/catalog";
	assert.equal((await fetch(endpoint)).status,403);
	const headers = { "x-agent-insights": "1" };
	assert.equal((await fetch(endpoint, { headers: { ...headers, origin: "https://example.org" } })).status,403);
	assert.equal((await fetch(endpoint, { headers, method: "POST" })).status,403);
	assert.equal((await fetch(url + "api/events?snapshot=old", { headers })).status,410);

	// 只允许同源时间轴文档嵌入工作台，资源清单和非公开文件均不可访问
	const home = await fetch(url);
	const flame = await fetch(url+"flame/index.html");
	assert.match(home.headers.get("content-security-policy")!,/frame-src 'self'; frame-ancestors 'none'/);
	assert.match(flame.headers.get("content-security-policy")!,/frame-ancestors 'self'/);
	assert.equal((await fetch(url+"flame/manifest.json")).status,404);
	assert.equal((await fetch(url+"flame/upstream/not-listed.js")).status,404);

	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	page.on("response", res => { if (res.status() >= 400) errors.push(res.url()); });
	page.on("request", request => {
		if (!request.url().startsWith(url) && !request.url().startsWith("data:")) errors.push(request.url());
	});

	/**
	 * 按可访问名称选择中央视图或检查器标签
	 * @param name 标签文字
	 */
	const tab = (name:string) => page.getByRole("tab", { name, exact: true });

	/**
	 * 按可访问名称查找文字或图标按钮
	 * @param name 按钮名称
	 */
	const button = (name:string) => page.getByRole("button", { name, exact: true });
	const detail = page.locator("#detail");

	/**
	 * 在事件区定位合成样本中的指定活动
	 * @param id 演示插件发布的活动标识
	 */
	const entity = (id:string) => page.locator('#events [data-entity="' + id + '"]');
	const guide = page.locator("#events .tree-guide");

	/**
	 * 验证当前分支只有一条竖线，从父图标下方延伸到最后一个直接子项的行中点
	 * @param parent 展开分支的活动标识
	 * @param last 筛选和折叠后最后一个直接子项的活动标识
	 */
	const checkGuide = async (parent:string,last:string) => {
		const icon = (await entity(parent).locator(".event-icon svg").boundingBox())!;
		const child = (await entity(last).locator(".event-icon svg").boundingBox())!;
		const row = (await entity(last).boundingBox())!;
		assert.equal(child.x-icon.x,24);
		assert.equal(await guide.count(),1);
		const line = (await guide.boundingBox())!;
		assert.equal(line.width,1);
		assert.ok(Math.abs(line.x+line.width/2-(icon.x+icon.width/2))<=0.5);
		assert.equal(line.y,icon.y+icon.height+1);
		assert.equal(line.y+line.height,row.y+row.height/2);
	};

	/**
	 * 检查图标的实际尺寸并提取图形，排除按钮名称、主题色及提示文字造成的差异
	 * @param owner 只含一个操作图标的按钮，或以类别图标开头的活动行
	 */
	const glyph = async (owner:Locator) => {
		const icon = await owner.locator("svg").first().evaluate(svg=>{
			const {width,height} = svg.getBoundingClientRect();
			const shape = Array.from(svg.children).filter(child=>child instanceof SVGGraphicsElement).map(child=>child.outerHTML).join("");
			return {width,height,shape,viewBox:svg.getAttribute("viewBox"),hidden:svg.getAttribute("aria-hidden")};
		});
		assert.equal(icon.viewBox,"0 0 256 256");
		assert.equal(icon.hidden,"true");
		assert.deepEqual([icon.width,icon.height],[16,16]);
		assert.ok(icon.shape);
		return icon.shape;
	};

	/**
	 * 验证收藏与书签同时更新按下状态和图形，再次点击恢复原状
	 * @param off 未按下时的操作名称
	 * @param on 按下时的操作名称
	 */
	const checkToggle = async (off:string,on:string) => {
		const inactive = page.getByRole("button",{name:off,exact:true,pressed:false});
		const active = page.getByRole("button",{name:on,exact:true,pressed:true});
		const original = await glyph(inactive);
		await inactive.click();
		assert.notEqual(await glyph(active),original);
		await active.click();
		assert.equal(await glyph(inactive),original);
	};

	await page.goto(url);
	await page.getByRole("treeitem").first().waitFor();
	const frame = page.frameLocator('iframe[title="执行轨道"]');
	const canvas = frame.locator("canvas").first();
	await canvas.waitFor();
	assert.equal(await page.evaluate(()=>Object.hasOwn(Node.prototype,"traverseNextTextNode")), false);
	await page.locator(".library .session-action[aria-current=true]").waitFor();
	assert.equal(await page.getByRole("button",{name:/固定会话浏览器/}).count(),0);
	if (process.env.INSIGHTS_SCREENSHOT) await page.screenshot({ path: process.env.INSIGHTS_SCREENSHOT });

	// 三个叶节点分别是用户消息、权限申请和读取工具，首个图标不会误取父节点的折叠箭头
	const kinds = ["ask","write","read"];
	const shapes = await Promise.all(kinds.map(id=>glyph(entity(id))));
	assert.equal(new Set(shapes).size,kinds.length);
	for (const id of kinds) assert.equal((await entity(id).boundingBox())?.height,24);

	// 悬停审查节点或它的叶子时只标出审查分支，移开后恢复选中的根节点
	await checkGuide("checkout","done");
	const triangle = (await entity("review").locator(".fold svg").boundingBox())!;
	assert.ok(triangle.x>(await guide.boundingBox())!.x+1);
	for (const id of ["review","read"]) {
		await entity(id).hover();
		await checkGuide("review","find");
		await page.getByLabel("筛选活动").hover();
		await checkGuide("checkout","done");
	}
	assert.equal(await entity("checkout").getAttribute("aria-selected"),"true");

	// 选中子项后折叠，选择应留在可见的父节点，键盘导航也应恢复对应分支
	await entity("read").click();
	await page.getByLabel("筛选活动").hover();
	await checkGuide("review","find");
	await entity("review").getByRole("button",{name:"折叠"}).click();
	await entity("read").waitFor({state:"detached"});
	assert.equal(await entity("review").getAttribute("aria-selected"),"true");
	await checkGuide("checkout","done");
	await entity("review").getByRole("button",{name:"展开"}).click();
	await entity("read").waitFor();
	await checkGuide("review","find");
	await page.locator("#events").press("Home");
	await checkGuide("checkout","done");

	// 键盘仍可在列表和画布间转移焦点，容器外框不应遮挡内容或改变绘图区高度
	assert.equal(await page.locator("#events:focus-visible").evaluate(el=>getComputedStyle(el).outlineStyle),"none");
	const height=await canvas.evaluate(el=>el.clientHeight);
	await canvas.focus();
	assert.ok(await canvas.evaluate(el=>el.matches(":focus-visible")));
	assert.equal(await canvas.evaluate(el=>el.clientHeight),height);

	// 折叠根节点后没有可标出的父组
	await entity("checkout").getByRole("button",{name:"折叠"}).click();
	await entity("ask").waitFor({state:"detached"});
	assert.equal(await guide.count(),0);
	await entity("checkout").getByRole("button",{name:"展开"}).click();
	await entity("ask").waitFor();
	await checkGuide("checkout","done");
	assert.notEqual(await glyph(button("聚焦当前对象")),await glyph(button("返回全局")));
	await checkToggle("标记当前活动","标记当前活动");

	// 在紧邻的时间轴图标之间移动一次指针，提示应直接切换到当前按钮
	for (const label of ["聚焦当前对象","返回全局"]) {
		await button(label).hover();
		await page.getByRole("tooltip").filter({hasText:label}).waitFor();
	}

	// 使用实际屏幕等效的 CSS 视口，核对虚拟列表可读行数
	await page.setViewportSize({ width:1093, height:614 });
	await page.waitForFunction(() => {
		const area = document.getElementById("events")!.getBoundingClientRect();
		return Array.from(document.querySelectorAll('[role="treeitem"]')).filter(node => {
			const r = node.getBoundingClientRect();
			return r.top >= area.top-1 && r.bottom <= area.bottom+1;
		}).length >= 10;
	});
	await page.setViewportSize({ width:1366, height:768 });

	const original = await canvas.screenshot();
	await button("放大").click();
	assert.ok(!original.equals(await canvas.screenshot()));
	await button("返回全局").click();

	// 复测与检查命令重叠，占用两个等高层，主分隔线从标题左端延伸至画布右端
	const track = frame.getByRole("button",{name:"测试命令"});
	const row = track.locator("..");
	const box = (await canvas.boundingBox())!;
	const label = (await track.boundingBox())!;
	const grid = (await row.boundingBox())!;
	assert.equal(grid.x,label.x);
	assert.ok(grid.x+grid.width >= box.x+box.width-1);
	assert.equal(grid.height,label.height*2);
	assert.ok(await row.evaluate(el=>{
		const style = getComputedStyle(el);
		return style.boxShadow!=="none" && style.backgroundImage!=="none";
	}));

	/** 读取整条轨道的实际底色，避免限定主题色值 */
	const background = () => row.evaluate(el=>getComputedStyle(el).backgroundColor);
	const rest = await background();
	await track.hover();
	const hovered = await background();
	assert.notEqual(hovered,rest);

	// 移出子页后还原底色，从画布第二层移入时整行应再次高亮
	await page.mouse.move(box.x,box.y-2);
	assert.equal(await background(),rest);
	await page.mouse.move(box.x+box.width*.2,grid.y+label.height*1.5);
	assert.equal(await background(),hovered);

	// 折叠后只占一层，从表格定位第二层应自动恢复轨道
	await track.click();
	assert.equal(await track.getAttribute("aria-expanded"),"false");
	assert.equal((await row.boundingBox())!.height,label.height);
	await page.locator("#events").getByText("pnpm lint",{exact:true}).click();
	await detail.getByText(/No errors/).first().waitFor();
	assert.equal(await track.getAttribute("aria-expanded"),"true");
	assert.equal((await row.boundingBox())!.height,grid.height);

	// 用户再次收起当前轨道后，重复点击已选中的活动也应重新定位
	await track.click();
	assert.equal(await track.getAttribute("aria-expanded"),"false");
	await page.locator("#events").getByText("pnpm lint",{exact:true}).click();
	await frame.getByRole("button",{name:"测试命令",expanded:true}).waitFor();

	// 首次失败占用完整时长的 13% 至 29%，按标题中心定位画布中的第一层
	const failure = {x:box.width*.2,y:label.y-box.y+label.height/2};
	await canvas.click({position:failure});
	await detail.getByText(/Expected false/).first().waitFor();
	assert.equal(await entity("first").getAttribute("aria-selected"),"true");
	await canvas.press("Control+f");
	await page.waitForFunction(()=>document.activeElement?.id==="query");

	// 以失败活动内部为缩放中心，使起始定位线在滚轮缩放前后都留在视窗中
	const cursor = frame.locator("#overlays .current");
	const left = await cursor.evaluate(n=>n.getBoundingClientRect().left);
	await canvas.hover({position:failure});
	await page.mouse.wheel(0,-80);
	const chartFrame = page.frames().find(f=>f.url().endsWith("/flame/index.html"))!;

	/**
	 * 等待失败命令的定位线随视窗缩放移动，允许恢复时出现亚像素偏差
	 * @param full 是否应恢复到全局位置
	 */
	const waitForMarker = (full:boolean) => chartFrame.waitForFunction(({x,full})=>{
		const marker = document.querySelector("#overlays .current");
		if (!marker) return false;
		const delta = Math.abs(marker.getBoundingClientRect().left-x);
		return full ? delta<1 : delta>1;
	},{x:left,full});
	await waitForMarker(false);
	await button("返回全局").click();
	await waitForMarker(true);

	// 聚焦失败命令时应放大其所在区间，返回全局后仍定位同一活动
	await button("聚焦当前对象").click();
	await waitForMarker(false);
	await button("返回全局").click();
	await waitForMarker(true);
	assert.equal(await entity("first").getAttribute("aria-selected"),"true");

	// 火焰图中的框选限制分析范围，缩放和恢复全局不应悄悄清除范围
	await page.mouse.move(box.x+box.width*.15,box.y+failure.y);
	await page.keyboard.down("Shift");
	await page.mouse.down();
	await page.mouse.move(box.x+box.width*.46,box.y+failure.y,{steps:8});
	await page.mouse.up();
	await page.keyboard.up("Shift");
	await button("清除分析区间").waitFor();
	await button("放大").click();
	await button("返回全局").click();
	await button("清除分析区间").click();

	// 同一时间只显示一个工具菜单，Esc 关闭后焦点返回对应触发器
	await button("管理轨道").click();
	await button("自定义列").click();
	assert.equal(await page.locator(".popup").count(),1);
	await page.keyboard.press("Escape");
	await page.locator(".popup").waitFor({state:"detached"});

	// Radix 在浮层卸载后的下一次调度才归还焦点，等待触发按钮实际获得焦点
	await button("自定义列").and(page.locator(":focus")).waitFor();

	// 从列选择器启用序号，核对升降序和切回层级后的活动身份
	const flatIcon = await glyph(button("切换到平铺视图"));
	await button("自定义列").click();
	await page.getByRole("checkbox",{name:"序号",exact:true}).click();
	await page.keyboard.press("Escape");
	await button("序号").click();
	await button("序号，升序").click();
	assert.equal(await page.locator('#events [data-column="sequence"]').first().textContent(),"16");
	assert.equal(await guide.count(),0);
	assert.notEqual(await glyph(button("切换到层级视图")),flatIcon);
	await button("切换到层级视图").click();
	assert.equal(await entity("first").getAttribute("aria-selected"),"true");
	await button("自定义列").click();
	await page.getByRole("checkbox",{name:"序号",exact:true}).click();
	await page.keyboard.press("Escape");

	await button("下一项异常").click();
	await detail.getByText(/Expected false/).first().waitFor();
	await button("设为比较基准").click();
	await tab("证据").click();
	await detail.getByText(/demo\.log/).first().waitFor({ state: "attached" });
	await tab("状态").click();
	await page.getByRole("radio",{name:"事件前",exact:true}).click();
	await tab("证据").click();

	// 搜索命中必须来自真实查询，并在切换选择后保留比较基准
	await page.keyboard.press("Control+f");
	const query = page.getByLabel("筛选活动");
	await query.fill("type:command");
	await entity("ask").waitFor({state:"detached"});
	await checkGuide("checkout","lint");
	await button("仅看异常").click();
	await entity("second").waitFor({state:"detached"});

	// 筛选后只剩第一条命令，连接线应当在此收尾
	await checkGuide("checkout","first");
	assert.equal(await query.inputValue(),"type:command");
	await button("仅看异常").click();
	await entity("second").waitFor();
	await query.fill("type:command status:success stage:回归");
	await entity("first").waitFor({ state: "detached" });
	await entity("second").click();
	await detail.getByText(/6 passed/).first().waitFor();
	await button("查看比较").click();
	await detail.getByText(/-570 ms/).first().waitFor();
	await detail.locator(".patch-view .diff").first().waitFor();
	await button("返回证据").click();
	await button("最大化检查器").click();
	await page.keyboard.press("Control+f");
	await page.waitForFunction(()=>document.activeElement?.id==="query");
	await button("最大化检查器").waitFor();
	await tab("详情").click();
	await detail.getByText(/6 passed/).first().waitFor();
	await button("清除基准").click();
	await button("清除筛选").click();
	await tab("对话").click();
	await page.getByRole("list", { name:"对话内容" }).getByText(/空购物车也可以/).waitFor();
	assert.equal(await guide.count(),0);
	assert.deepEqual(await Promise.all(kinds.map(id=>glyph(entity(id)))),shapes);
	await tab("文件").click();
	await page.locator("#events").getByText(/items\.length/).first().waitFor();
	const path = page.getByLabel("筛选路径");
	await path.fill("no-such-file.ts");
	await page.getByText("没有匹配的文件").waitFor();
	assert.equal(await page.locator("#events").getByText(/items\.length/).count(),0);
	await path.fill("");
	await page.getByRole("radio",{name:"修改前",exact:true}).click();
	await page.locator("#events").getByText(/return true/).first().waitFor();
	await tab("统计").click();
	await page.getByText("区间并集",{exact:true}).waitFor();

	// 执行命令后焦点交给新面板，按一次 Esc 即可回到工作台
	await page.keyboard.press("Control+k");
	const command = page.getByPlaceholder("搜索命令、会话、活动和文件");
	await command.fill("插件管理");
	await command.press("Enter");
	await page.getByRole("dialog",{name:"插件管理"}).waitFor();
	await page.keyboard.press("Escape");
	await page.locator('[role="dialog"]').waitFor({state:"detached"});
	await button("切换主题").click();
	await page.locator(".shell.light").waitFor();

	// 旧版保存的未固定状态不能覆盖默认展开，主题等其他偏好仍应生效
	await button("关闭会话浏览器").click();
	await page.locator(".library").waitFor({state:"detached"});
	await page.evaluate(()=>{
		const layout = JSON.parse(localStorage.getItem("ai.layout")!);
		localStorage.setItem("ai.layout",JSON.stringify({...layout,pinned:false}));
	});
	await page.reload();
	await page.locator(".shell.light").waitFor();
	await page.getByText("区间并集",{exact:true}).waitFor();
	await page.locator(".library").waitFor();

	// 手动关闭后可从快捷键回到搜索框，折叠项目不影响会话计数和当前视图
	await button("关闭会话浏览器").click();
	await page.keyboard.press("Control+p");
	await page.locator("#findSession:focus").waitFor();
	await tab("事件").click();
	await page.locator(".folder").first().click();
	assert.equal(await page.locator(".session").count(),0);
	assert.equal(await page.locator(".library-head small").textContent(),"1");
	await page.locator(".folder").first().click();
	await page.locator(".session").first().waitFor();
	await page.locator(".session").first().hover();
	await checkToggle("收藏","取消收藏");
	await button("关闭会话浏览器").click();
	await button("收起时间轴").click();
	await page.waitForFunction(()=>document.querySelector("#overview")!.clientHeight<=33);

	// 重置操作必须同步已经折叠的面板，同时保留当前浅色主题
	await button("工作台设置").click();
	await page.getByRole("menuitem",{name:"重置布局"}).click();
	await page.waitForFunction(()=>document.querySelector("#overview")!.clientHeight>200);
	await page.locator(".library").waitFor();
	await page.locator(".shell.light").waitFor();
	await page.getByRole("combobox",{name:"时钟域"}).click();
	await page.getByRole("option",{name:"顺序轴"}).click();
	await frame.getByText("测试命令",{exact:true}).first().waitFor();

	// 窄屏浏览时方向键只改变选择，显式打开检查器后 Esc 返回事件树
	await page.setViewportSize({width:390,height:844});
	const tree=page.getByRole("tree",{name:"事件列表"});
	await tree.press("Home");
	await tree.press("ArrowDown");
	assert.equal(await page.locator(".drawer").count(),0);
	await tree.press("Enter");
	await page.getByRole("dialog",{name:"检查器",exact:true}).waitFor();
	await page.keyboard.press("Escape");
	await page.waitForFunction(()=>document.activeElement?.id==="events");
	await button("会话浏览器").click();
	await button("更多筛选").click();
	await page.getByRole("dialog",{name:"更多筛选",exact:true}).waitFor();
	await page.keyboard.press("Escape");

	// 等待筛选浮层把焦点还给触发按钮，确保第二次 Esc 交给外层会话浏览器
	await button("更多筛选").and(page.locator(":focus")).waitFor();
	assert.equal(await page.getByRole("tooltip",{name:"更多筛选"}).count(),0);
	await page.getByRole("dialog",{name:"会话浏览器",exact:true}).waitFor();
	await page.keyboard.press("Escape");
	await page.locator(".drawer").waitFor({state:"detached"});
	await button("收起时间轴").click();
	await page.setViewportSize({width:1920,height:1080});
	await button("展开时间轴").click();
	await detail.locator("h2").waitFor();
	assert.ok(await page.locator(".event [data-column=start]").first().evaluate(el=>el.scrollWidth<=el.clientWidth));

	// 原地点被新内容占用时，旧链接应提示失效，禁止按同一行号误选
	const hash = new URLSearchParams(new URL(page.url()).hash.slice(1));
	assert.ok(hash.get("anchor"));
	hash.set("anchor","replaced");
	await page.goto(url+"#"+hash);
	await page.getByText(/定位失效，原对象已变化或不存在/).waitFor();
	assert.deepEqual(errors, []);
});

test("关闭更新提示后仅提醒新版本，检查失败和快照失效单独提示", {timeout:30_000}, async t=>{
	assert.ok(executablePath);
	const url = await startWorkbench(t);
	const browser = await chromium.launch({executablePath,headless:true});
	t.after(()=>browser.close());
	const page = await browser.newPage();
	page.setDefaultTimeout(6000);

	// 仅替换更新检查接口，让所有响应都对应同一份真实加载的演示快照
	let reply:Changes|number = {changed:false};
	await page.clock.install();
	await page.route(request=>request.pathname==="/api/changes",route=>
		typeof reply==="number" ? route.fulfill({status:reply}) : route.fulfill({json:reply}));
	await page.goto(url);
	await page.getByRole("treeitem").first().waitFor();
	const notice = page.locator(".notice");
	const updated = notice.getByText("来源已更新，当前仍显示原快照");
	const retry = notice.getByText("暂时无法检查更新，将自动重试");

	/**
	 * 推进一个轮询周期，等待浏览器收到完整响应再检查界面
	 * @param result 本轮的来源版本或失败时的 HTTP 状态码
	 */
	async function poll(result:Changes|number) {
		reply = result;
		const response = page.waitForResponse(res=>res.url().startsWith(url+"api/changes?"));
		await page.clock.fastForward(5000);
		await (await response).finished();
		await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())));
	}

	// 关闭后继续轮询，等待下一帧再确认同一版本没有重新弹出
	await poll({changed:true,version:"A"});
	await updated.waitFor();
	await notice.getByRole("button",{name:"关闭提示"}).click();
	await notice.waitFor({state:"detached"});
	await poll({changed:true,version:"A"});
	assert.equal(await notice.count(),0);

	// 关闭持续的故障也不会反复弹出，恢复连接后仍记得此前关闭的版本
	await poll(503);
	await retry.waitFor();
	await notice.getByRole("button",{name:"关闭提示"}).click();
	await poll(503);
	assert.equal(await notice.count(),0);
	await poll({changed:true,version:"A"});
	assert.equal(await notice.count(),0);

	// 再有内容变化时仍须提醒，来源恢复到快照版本时撤下提醒
	await poll({changed:true,version:"B"});
	await updated.waitFor();
	await poll({changed:false});
	await notice.waitFor({state:"detached"});

	// 短暂故障恢复后自动清除错误，已失效的快照应明确要求重新读取
	await poll(503);
	await retry.waitFor();
	await poll({changed:false});
	await notice.waitFor({state:"detached"});
	await poll(410);
	await notice.getByText("快照已失效，请重新读取").waitFor();
});

test("检查器高亮命令、输出与补丁，查看和复制原文时保留完整内容", {timeout:30_000}, async t=>{
	assert.ok(executablePath);
	const url = await startWorkbench(t);
	const browser = await chromium.launch({executablePath,headless:true});
	t.after(()=>browser.close());
	const page = await browser.newPage();
	page.setDefaultTimeout(6000);

	// 同一活动同时携带按 Windows 路径分组的执行结果和工具提交的原始补丁
	const literal = '<img data-sample="literal">';
	const changes = {
		"D:\\demo\\a.ts":{type:"update",unified_diff:"@@ -1 +1 @@\n-oldValue\n+newValue\n"},
		"D:\\demo\\b.ts":{type:"add",content:"export const count = 2;\n"}
	};
	const input = "*** Begin Patch\n*** Update File: src/input.ts\n@@\n-beforeInput\n+afterInput\n*** End Patch";
	await page.route(request=>request.pathname==="/api/inspect",async route=>{
		const response = await route.fetch();
		const json = await response.json();
		json.entity.attributes = {
			command:'git diff -- "D:\\demo\\a.ts"', output:"\u001b[36m  D:\\demo\\a.ts:7:1\u001b[0m ERROR: "+literal+"\n\u001b[33m注意\u001b[0m",
			arguments:{cmd:"Get-Content -LiteralPath $env:LOG_FILE",workdir:"D:\\demo"},
			metadata:{count:2,enabled:true}, exitCode:1, changes, input
		};
		await route.fulfill({response,json});
	});
	await page.goto(url);
	const detail = page.locator("#detail");

	// 高亮应实际改变词元颜色，日志里的 HTML 仍按字面显示
	for (const kind of ["command","output","json"]) {
		const block = detail.locator('.inspector-code[data-kind="'+kind+'"]').first();
		await block.locator("span").first().waitFor();
		assert.ok(await block.evaluate(node=>Array.from(node.querySelectorAll("span")).some(span=>
			getComputedStyle(span).color!==getComputedStyle(node).color)),kind);
	}

	// 路径末尾的终端重置码不能泄漏到文本中，也不能覆盖下一段错误提示的颜色
	assert.equal(await detail.locator('.inspector-code[data-kind="output"]').first().textContent(),"  D:\\demo\\a.ts:7:1 ERROR: "+literal+"\n注意");
	assert.equal(await detail.locator(".inspector-code .tok-bad").textContent(),"ERROR");
	assert.equal(await detail.locator("img[data-sample]").count(),0);
	assert.equal(await detail.locator(".inspector-code .tok-warn").textContent(),"注意");
	assert.equal(await detail.locator(".inspector-code .tok-variable").textContent(),"$env:LOG_FILE");
	assert.equal(await detail.locator(".field-value .tok-bad").textContent(),"1");

	// 两种格式分别按文件展示，增删行应归属于各自的文件
	const files = detail.locator(".inspector-patch details.inspector-patch-file");
	await files.nth(2).waitFor();
	assert.equal(await files.count(),3);
	const update = files.filter({hasText:"a.ts"});
	assert.match(await update.locator(".inspector-patch-line.removed").textContent() ?? "",/oldValue/);
	assert.match(await update.locator(".inspector-patch-line.added").textContent() ?? "",/newValue/);
	assert.match(await files.filter({hasText:"b.ts"}).textContent() ?? "",/export const count/);
	assert.equal(await files.filter({hasText:"b.ts"}).locator(".tok-keyword").first().textContent(),"export");
	assert.match(await files.filter({hasText:"input.ts"}).locator(".inspector-patch-line.added").textContent() ?? "",/afterInput/);
	assert.equal(await update.locator(".inspector-patch-line.added .number").last().textContent(),"1");
	await update.locator("summary").click();
	assert.equal(await update.locator("table").isVisible(),false);
	assert.equal(await files.filter({hasText:"b.ts"}).locator("table").isVisible(),true);

	// 只在测试页接管写入，验证格式化视图复制的内容和原文一致，避免覆盖本机剪贴板
	const original = JSON.stringify(changes,null,2);
	await page.evaluate(()=>{
		navigator.clipboard.writeText = async text=>sessionStorage.setItem("copy",text);
	});
	await detail.getByRole("button",{name:"复制changes",exact:true}).click();
	assert.equal(await page.evaluate(()=>sessionStorage.getItem("copy")),original);
	await detail.getByRole("button",{name:"查看changes原文",exact:true}).click();
	assert.equal(await detail.locator("pre.raw-value").filter({hasText:"unified_diff"}).textContent(),original);
});

test("会话目录按产品筛选，切换会话和查看宿主关联时保留桌面列表", {timeout:45_000}, async t=>{
	assert.ok(executablePath);
	const root = mkdtempSync(join(tmpdir(),"insights-library-"));
	const cwd = "D:\\demo";
	const codex = "019b6000-1111-7000-8000-000000000001";
	const sessionId = "123e4567-e89b-42d3-a456-426614174000";
	const copilot = "123e4567-e89b-42d3-a456-426614174001";

	/**
	 * 按各插件实际扫描的目录结构写入合成日志
	 * @param path 相对于合成目录根的日志路径
	 * @param rows 按发生顺序排列的 JSON 记录或宿主协议行
	 */
	function write(path:string,rows:unknown[]) {
		const file = join(root,path);
		mkdirSync(dirname(file),{recursive:true});
		writeFileSync(file,rows.map(row=>typeof row==="string"?row:JSON.stringify(row)).join("\n")+"\n");
	}

	// 同一项目中保留三种来源，Codex 未报告客户端，Copilot 明确由 VS Code 迁移
	write("codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-"+codex+".jsonl",[
		{ordinal:0,type:"session_meta",payload:{id:codex,cwd}}
	]);
	write("copilot/session-state/"+copilot+"/events.jsonl",[
		{id:"start",type:"session.start",timestamp:"2026-01-02T03:04:05Z",
			data:{sessionId:copilot,producer:"vscode-copilot-migration",context:{cwd}}}
	]);

	// 用 UED 创建记录核验 Claude 会话的客户端，用相同工具标识关联两侧的读取操作
	write("claude/projects/D--demo/"+sessionId+".jsonl",[
		{sessionId,type:"user",uuid:"user",cwd,message:{content:"检查配置"}},
		{sessionId,type:"assistant",uuid:"answer",message:{id:"msg",content:[{type:"tool_use",id:"read",name:"Read",input:{}}]}}
	]);
	const header = "[10:01:01] [info] [renderer:1] [claude-code#test] ";
	const session = JSON.stringify({sessionId});
	write("ued/logs/20260102T100101/window-1/acpProtocol.log",[
		header+"→ Request 'session/new' (1) params={}",
		header+"← Response 'session/new' (1) result="+session,
		header+"→ Request 'session/prompt' (2) params="+session,
		header+"← Notification 'session/update' params="+JSON.stringify({sessionId,
			update:{sessionUpdate:"tool_call",toolCallId:"read",status:"completed",title:"宿主读取配置"}}),
		header+"← Response 'session/prompt' (2) result="+JSON.stringify({stopReason:"end_turn"})
	]);

	const url = await startWorkbench(t,root);
	const browser = await chromium.launch({executablePath,headless:true});
	t.after(()=>browser.close());
	const page = await browser.newPage({viewport:{width:1366,height:768}});
	page.setDefaultTimeout(10_000);
	const errors:string[] = [];
	page.on("pageerror",error=>errors.push(error.message));
	const library = page.locator(".library");
	const rows = library.locator(".session");
	const quick = library.locator(".agent-filters button");
	const selected = library.locator(".agent-filters button[aria-pressed=true]");
	const search = library.getByRole("searchbox");
	await page.goto(url);

	// 等全部来源完成发现，核对项目只统计原生会话
	await rows.nth(2).waitFor();
	await rows.locator(".client-badge").filter({hasText:"UED"}).waitFor();
	assert.equal(await library.locator(".folder small").textContent(),"3");
	assert.equal(await library.getByRole("button",{name:"UED 诊断"}).count(),0);
	assert.deepEqual((await rows.locator(".agent-badge").allTextContents()).sort(),["Claude Code","Codex","GitHub Copilot"]);
	assert.deepEqual((await rows.locator(".client-badge").allTextContents()).sort(),["UED","VS Code"]);
	assert.deepEqual(await quick.allTextContents(),["Codex","Claude","Copilot"]);

	/** 核对桌面和抽屉里的快捷按钮组与搜索框两侧对齐，不占用右侧漏斗的宽度 */
	async function checkFilterWidth() {
		const input = (await library.locator(".filter-box .input").boundingBox())!;
		const buttons = (await library.locator(".agent-filters").boundingBox())!;
		assert.deepEqual([buttons.x,buttons.width],[input.x,input.width]);
	}
	await checkFilterWidth();

	/**
	 * 按插件标识对齐按钮和徽标，避免会话更新时间影响图标和产品色的比对
	 * @param items 三个产品的快捷按钮或会话徽标
	 */
	const products = (items:Locator)=>items.evaluateAll(nodes=>nodes.map(node=>({
		id:node.getAttribute("data-plugin")!, icon:node.querySelector("svg")!.innerHTML, color:getComputedStyle(node).color
	})).sort((a,b)=>a.id.localeCompare(b.id)));

	// 默认状态下每个产品都有独立的图标和颜色，按钮与对应徽标保持一致
	const badges = await products(rows.locator(".agent-badge"));
	assert.equal(new Set(badges.map(item=>item.icon)).size,3);
	assert.equal(new Set(badges.map(item=>item.color)).size,3);
	assert.deepEqual(await products(quick),badges);

	// 放大多条活动的时间轴，切换会话会重置视窗，旧图表此时仍有待取消的重绘帧
	const canvas = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	await rows.filter({hasText:"Claude Code"}).locator(".session-action").click();
	await page.locator("#events").getByText("Read",{exact:true}).waitFor();
	await canvas.waitFor();
	await page.getByRole("button",{name:"放大",exact:true}).click();
	await rows.filter({hasText:"GitHub Copilot"}).locator(".session-action").click();

	// 旧时间轴销毁异常会卸载整个工作台，目录、目标事件、详情和新画布都应可用
	assert.deepEqual(errors,[]);
	await page.locator("#events").getByText("会话开始",{exact:true}).waitFor();
	await page.locator("#detail h2").filter({hasText:/^会话开始$/}).waitFor();
	await canvas.waitFor();
	assert.ok(await library.isVisible());

	// 从快捷键重新打开目录后，切换会话仍保留列表和搜索词
	await library.getByRole("button",{name:"关闭会话浏览器"}).click();
	await page.keyboard.press("Control+p");
	await search.fill("demo");
	await quick.filter({hasText:"Codex"}).click();
	await rows.locator(".session-action").click();
	await page.locator('#events [data-entity="'+codex+'"]').waitFor();
	assert.equal(await rows.locator(".client-badge").count(),0);

	// 快捷按钮与下拉菜单双向同步，选中按钮不再通过内阴影绘制底部高亮线
	const more = library.getByRole("button",{name:"更多筛选"});
	await more.click();
	const agent = page.getByRole("combobox",{name:"Agent",exact:true});
	assert.equal(await agent.inputValue(),"codex");
	await agent.selectOption("claude");
	await page.getByRole("combobox",{name:"客户端"}).selectOption("UED");
	await page.keyboard.press("Escape");
	await more.and(page.locator(":focus")).waitFor();
	assert.deepEqual(await selected.allTextContents(),["Claude"]);
	assert.equal(await selected.evaluate(node=>getComputedStyle(node).boxShadow),"none");

	// 改选 Copilot 仍受客户端限制，再次点击只清除产品条件
	const copilotButton = quick.filter({hasText:"Copilot"});
	await copilotButton.click();
	await library.getByText("没有匹配的会话").waitFor();
	await copilotButton.click();
	assert.equal(await selected.count(),0);
	assert.deepEqual(await rows.locator(".agent-badge").allTextContents(),["Claude Code"]);
	assert.equal(await search.inputValue(),"demo");

	// 从搜索框切换到 Claude，沿关联跳入宿主后，目录仍展示原生会话
	await search.click();
	await search.press("Enter");
	await rows.locator('.session-action[aria-current=true]').waitFor();
	await page.locator("#events").getByText("Read",{exact:true}).click();
	await page.getByRole("tab",{name:"关联"}).click();
	await page.locator("#detail .relation").filter({hasText:"宿主读取配置"}).click();
	await page.locator("#events").getByText("宿主读取配置").waitFor();
	assert.equal(await search.inputValue(),"demo");
	assert.deepEqual(await rows.locator(".agent-badge").allTextContents(),["Claude Code"]);

	// 重新挂载时不能根据当前 UED 记录进入已移除的分类浏览
	await library.getByRole("button",{name:"关闭会话浏览器"}).click();
	await page.keyboard.press("Control+p");
	await rows.nth(2).waitFor();
	assert.equal(await library.getByRole("combobox",{name:"诊断类别"}).count(),0);

	// 窄屏主动打开会话抽屉，成功切换后让出分析区，返回桌面后恢复展开
	await page.setViewportSize({width:390,height:844});
	await library.waitFor({state:"detached"});
	await page.getByRole("button",{name:"会话浏览器",exact:true}).click();
	await quick.filter({hasText:"Codex"}).click();
	await checkFilterWidth();
	await rows.locator(".session-action").click();
	await page.locator('#events [data-entity="'+codex+'"]').waitFor();
	await page.locator(".drawer").waitFor({state:"detached"});
	await page.setViewportSize({width:901,height:844});
	await library.locator('.session-action[aria-current=true]').waitFor();
	assert.deepEqual(errors,[]);
});

test("从 Copilot 事件定位火焰图时保留缩放，工具卡片和模型提议只累计一次耗时", {timeout:45_000}, async t=>{
	assert.ok(executablePath);
	const root=mkdtempSync(join(tmpdir(),"insights-timing-"));
	const chat=join(root,"Code","User","workspaceStorage","sample","chatSessions");
	mkdirSync(chat,{recursive:true});

	// 轮次在全局的 60%，工具在 70%，连续放大三次后只有轮次位于视窗内
	const start=Date.UTC(2026,0,2,3,4,5);
	const card={kind:"toolInvocationSerialized",toolId:"copilot_readFile",toolCallId:"read",
		invocationMessage:"读取配置",startedAt:start+7000,completedAt:start+7063};
	const round={id:"r1",timestamp:start+6000,toolCalls:[{id:"read__vscode-7",name:"read_file",arguments:"{}"}]};

	// 相邻轮次只有记录时刻，密集排列后应形成上下边缘平整的短刻线
	const points=Array.from({length:7},(_,i)=>({id:"r"+(i+2),timestamp:start+6020+i*20}));
	const request={timestamp:start,elapsedMs:10000,message:{text:"检查配置"},response:[card],
		result:{metadata:{toolCallRounds:[round,...points]}}};
	writeFileSync(join(chat,"demo.json"),JSON.stringify({version:3,sessionId:"demo",requests:[request]}));
	const url=await startWorkbench(t,root);
	const browser=await chromium.launch({executablePath,headless:true});
	t.after(()=>browser.close());
	const page=await browser.newPage({viewport:{width:1440,height:880},deviceScaleFactor:1.375});
	page.setDefaultTimeout(10_000);
	const errors:string[]=[];
	page.on("pageerror",e=>errors.push(e.message));
	await page.goto(url);
	const frame=page.frameLocator('iframe[title="执行轨道"]');
	const canvas=frame.locator("canvas").first();
	await canvas.waitFor();
	const model=page.getByRole("treeitem").filter({hasText:"模型轮次 1"});
	const proposal=page.getByRole("treeitem").filter({hasText:"read_file"});
	const current=frame.locator("#overlays .current");
	const mark=frame.locator("#overlays .mark");
	const zoom=page.getByRole("button",{name:"放大",exact:true});

	// 模型没有独立耗时，工具提议有可追溯的卡片计时
	await model.click();
	await page.locator("#detail").getByText("记录时间",{exact:true}).waitFor();
	assert.equal(await model.locator('[data-column="duration"]').innerText(),"—");
	assert.equal(await proposal.locator('[data-column="duration"]').innerText(),"63 ms");
	assert.equal(await proposal.locator('[data-column="start"]').innerText(),
		await page.getByRole("treeitem").filter({hasText:"读取配置"}).locator('[data-column="start"]').innerText());

	// 只采样 60% 附近的密集轮次，避开相邻轨道 70% 处的工具柱，以行间空隙扣除竖直网格线
	const track=await frame.locator("aside").getByText("模型",{exact:true}).boundingBox();
	const top=track!.y-(await canvas.boundingBox())!.y;
	const [upper,middle,lower,gap]=await canvas.evaluate((element,[y,h])=>{
		const node=element as HTMLCanvasElement;
		const ctx=node.getContext("2d")!;
		const first=Math.round(y*devicePixelRatio);
		const end=Math.round((y+h)*devicePixelRatio);
		return [first+1,Math.floor((first+end)/2),end-3,end-1].map(row=>{
			const pixels=ctx.getImageData(Math.floor(node.width*.55),row,Math.ceil(node.width*.1),1).data;
			return pixels.filter((alpha,index)=>index%4===3 && alpha>0).length;
		});
	},[top,track!.height] as const);
	assert.ok(middle!>gap!);
	assert.equal(upper,gap);
	assert.equal(lower,gap);
	await page.getByRole("button",{name:"标记当前活动",exact:true}).click();
	for(let i=0;i<3;i++) await zoom.click();

	// 标记与定位线相距一秒，比较平移前后这一秒在可见窗口中的占比
	const before=await mark.evaluate(el=>parseFloat((el as HTMLElement).style.left));
	assert.ok(before>80 && before<90);
	await proposal.click();
	await page.locator("#detail").getByText("关联的 VS Code 工具调用").waitFor();
	const position=await current.evaluate(el=>parseFloat((el as HTMLElement).style.left));
	const after=await mark.evaluate(el=>parseFloat((el as HTMLElement).style.left));
	assert.ok(position>47 && position<50);
	assert.ok(Math.abs((position-after)-(before-50))<0.01);

	// 手动移开后再次点击相同事件，仍能恢复定位并展开概览
	await page.getByRole("button",{name:"返回全局"}).click();
	for(let i=0;i<3;i++) await zoom.click();
	await current.waitFor({state:"detached"});
	await page.getByRole("button",{name:"收起时间轴"}).click();
	await proposal.click();
	await page.getByRole("button",{name:"收起时间轴"}).waitFor();
	assert.equal(await current.evaluate(el=>parseFloat((el as HTMLElement).style.left)),position);

	// 累计值包含请求的十秒和工具的 63 毫秒，不会因模型提议再加 63 毫秒
	await page.getByRole("tab",{name:"统计",exact:true}).click();
	assert.equal(await page.locator(".numbers>div").filter({hasText:"累计耗时"}).locator("b").innerText(),"10.06 s");
	assert.deepEqual(errors,[]);
});

test("十万条活动的真实分页、虚拟列表与时间轴交互", { timeout:90_000 }, async t => {
	assert.ok(executablePath);
	const root = mkdtempSync(join(tmpdir(),"insights-browser-"));
	writeFileSync(join(root,"package.json"),JSON.stringify({ name:"scale-test", main:"index.ts" }));

	// e100 和 e200 用于跨屏切换分支，e900 的最后一个子项也是根分支的终点
	writeFileSync(join(root,"index.ts"),`export default {
		id:"scale-test",name:"大规模样本",apiVersion:1,version:"1.0.0",source:{
			async *discover(){yield {id:"scale",title:"十万条合成记录",entries:[{id:"large"}]};},
			async *open(){
				for(let batch=0;batch<100;batch++){
					const entities=[];
					for(let j=0;j<1000;j++){
						const i=batch*1000+j;
						entities.push({id:"e"+i,type:"span",kind:"command",title:"检查 "+i,
							sequence:i,start:1000000+i*8,duration:43,outcome:i===1?"denied":i%97===0?"failed":"success",evidence:[]});
					}
					const relations=batch===0?entities.slice(1).map((e,i)=>({
						from:i>=100&&i<199?"e100":i>=200&&i<299?"e200":i>=900?"e900":"e0",to:e.id,kind:"contains",confidence:"confirmed"
					})):[];
					yield {entities,relations};
				}
			}
		}
	}`);
	const child = fork("dist/cli.mjs",["plugin","dev",root,"--root",root,"--port","0","--no-open"],{execArgv:[],silent:true});
	const output = createInterface({input:child.stdout!});
	t.after(async () => {
		output.close();
		if (child.connected) {
			const stopped = once(child,"exit");
			child.disconnect();
			await stopped;
		}
		rmSync(root,{recursive:true,force:true,maxRetries:3});
	});
	let url = "";
	for await (const line of output) {
		url = /http:\/\/127\.0\.0\.1:\d+\//.exec(line)?.[0] ?? "";
		if (url) break;
	}
	assert.ok(url);
	const browser = await chromium.launch({executablePath,headless:true});
	t.after(()=>browser.close());
	const page = await browser.newPage({viewport:{width:1366,height:768}});
	const errors:string[] = [];
	page.on("pageerror", error=>errors.push(error.message));
	let pages=0;
	page.on("response", res=>{if (res.url().includes("/api/events?")) pages++;});
	await page.goto(url);
	await page.locator("#detail h2").filter({hasText:/^检查 0$/}).waitFor();
	assert.equal(pages,50);
	assert.ok(await page.getByRole("treeitem").count()<80);

	// 指针停在同一位置，滚动后应从根分支切到子分支，移出后恢复选中根项的参考线
	const list = page.locator("#events");
	const line = list.locator(".tree-guide");
	const first = list.locator('[data-entity="e0"]');
	const sticky = list.locator('[role="treeitem"].sticky');
	const height = (await first.boundingBox())!.height;
	assert.equal(await sticky.count(),0);
	await list.locator('[data-entity="e2"]').hover();
	const rootLine = (await line.boundingBox())!;
	await list.evaluate((el,h)=>{el.scrollTop=100*h;},height);
	await first.and(sticky).waitFor();
	await list.locator('[data-entity="e102"]').waitFor();
	const nestedLine = (await line.boundingBox())!;
	assert.equal(nestedLine.x-rootLine.x,24);
	assert.equal(nestedLine.height,99*height-9);
	await page.mouse.move(0,0);
	assert.equal((await line.boundingBox())!.height,rootLine.height);

	// 滚到各分支中段，祖父和父项应依次占据前两行，原实体不能额外渲染副本
	const top = (await list.boundingBox())!.y;
	for (const parent of [100,200]) {
		await list.evaluate((el,y)=>{el.scrollTop=y;},(parent+50)*height);
		await list.locator('[data-entity="e'+(parent+54)+'"]').waitFor();
		for (const [level,index] of [0,parent].entries()) {
			const row = list.locator('[data-entity="e'+index+'"]');
			await row.and(sticky).waitFor();
			assert.equal(await row.count(),1);
			assert.equal((await row.boundingBox())!.y,top+level*height);
		}
		assert.equal(await sticky.count(),2);
	}

	// 点击吸顶父项仍可查看对应详情，后退还原滚动位置和之前的选中项
	await list.locator('.sticky[data-entity="e200"]').click();
	await page.locator("#detail h2").filter({hasText:/^检查 200$/}).waitFor();
	await page.goBack();
	await page.locator("#detail h2").filter({hasText:/^检查 0$/}).waitFor();
	await page.waitForFunction(y=>document.getElementById("events")!.scrollTop===y,250*height);
	await first.and(sticky).waitFor();
	assert.equal(await first.getAttribute("aria-selected"),"true");

	// 键盘上移到吸顶区域内原本被遮住的子项时，目标应完整露在父项下方
	await list.locator('[data-entity="e252"]').click();
	await list.press("ArrowUp");
	const previous = list.locator('[data-entity="e251"][aria-selected="true"]');
	await previous.waitFor();
	assert.equal((await previous.boundingBox())!.y,top+2*height);

	// 从吸顶行收起当前分支后，选择留在原父项，仍可在同一位置展开
	const branch = list.locator('[data-entity="e200"]');
	await branch.getByRole("button",{name:"折叠"}).click();
	await branch.getByRole("button",{name:"展开"}).waitFor();
	assert.equal(await branch.getAttribute("aria-selected"),"true");
	assert.equal((await branch.boundingBox())!.y,top+height);
	await branch.getByRole("button",{name:"展开"}).click();

	// 父项与祖父项同时到达子树末尾，父项应先被下一棵树推走，祖父项最后离开
	await list.evaluate((el,y)=>{el.scrollTop=y;},998.5*height);
	const lastParent = list.locator('.sticky[data-entity="e900"]');
	await lastParent.waitFor();
	assert.equal((await lastParent.boundingBox())!.y,top+height/2);
	await list.evaluate((el,y)=>{el.scrollTop=y;},999*height);
	await lastParent.waitFor({state:"detached"});
	assert.equal(await sticky.count(),1);
	assert.equal(await sticky.getAttribute("data-entity"),"e0");
	await list.evaluate((el,y)=>{el.scrollTop=y;},1000*height);
	await sticky.waitFor({state:"detached"});

	// 平铺模式在相同位置不固定祖先，返回树顶时根项也应是普通行
	await page.getByRole("button",{name:"切换到平铺视图"}).click();
	await list.evaluate((el,h)=>{el.scrollTop=250*h;},height);
	await list.locator('[data-entity="e254"]').waitFor();
	assert.equal(await sticky.count(),0);
	await list.evaluate(el=>{el.scrollTop=0;});
	await first.waitFor();
	await page.getByRole("button",{name:"切换到层级视图"}).click();
	await first.getByRole("button",{name:"折叠"}).waitFor();
	assert.equal(await sticky.count(),0);

	// 连续改变可见区间，测量动画帧间隔，选中延迟单独计到检查器实际显示
	const chart = page.frameLocator('iframe[title="执行轨道"]').locator("canvas").first();
	const fps = await chart.evaluate(async canvas=>{
		const start = await new Promise<number>(resolve=>requestAnimationFrame(resolve));
		let end = start;
		const frames = 180;
		for(let i=0;i<frames;i++) {
			canvas.dispatchEvent(new WheelEvent("wheel",{deltaY:i%10<5?-80:80,clientX:600,bubbles:true,composed:true,cancelable:true}));
			end = await new Promise<number>(resolve=>requestAnimationFrame(resolve));
		}
		return frames*1000/(end-start);
	});
	const p95 = await page.evaluate(async ()=>{
		const samples:number[]=[];
		for(let i=0;i<24;i++) {
			const index = 1+i%6;
			const row = document.querySelector<HTMLElement>('[data-entity="e'+index+'"]')!;
			const at = performance.now();
			row.click();
			while(document.querySelector("#detail h2")?.textContent!=="检查 "+index){
				if(performance.now()-at>5000) throw new Error("检查器未切换");
				await new Promise<number>(resolve=>requestAnimationFrame(resolve));
			}
			samples.push(performance.now()-at);
		}
		return samples.sort((a,b)=>a-b)[22]!;
	});
	t.diagnostic("浏览器选择至详情 P95 "+p95.toFixed(1)+" ms，连续缩放期间请求动画帧 "+fps.toFixed(1)+" FPS");
	await page.locator("#events").press("End");
	await page.locator("#detail h2").filter({hasText:/^检查 99999$/}).waitFor();

	// 失败与拒绝均为异常，筛选和跳转使用相同口径
	await page.getByRole("button",{name:"仅看异常"}).click();
	await page.locator("#events").press("Home");
	await page.getByRole("button",{name:"下一项异常"}).click();
	await page.locator("#detail h2").filter({hasText:/^检查 1$/}).waitFor();
	assert.deepEqual(errors,[]);
});
