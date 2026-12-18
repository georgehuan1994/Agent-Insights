import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { chromium, type Locator } from "playwright-core";

// 支持 CI 显式指定浏览器，也可使用系统安装的 Chrome 或 Edge
const executablePath = [
	process.env.CHROME_PATH,
	"C:/Program Files/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/usr/bin/chromium", "/usr/bin/google-chrome", chromium.executablePath(),
].find(file => file && existsSync(file));

test("演示工作台从一次失败定位证据、比较复测并查看文件版本", { timeout: 60_000 }, async t => {
	assert.ok(executablePath, "请通过 CHROME_PATH 指定 Chromium 浏览器");
	const child = fork("dist/cli.mjs", ["--demo","--port","0","--no-open"], { silent: true, execArgv: [] });
	t.after(async () => {
		if (child.connected) {
			const stopped = once(child,"exit");
			child.disconnect();
			await stopped;
		}
	});
	const [output] = await once(child.stdout!,"data");
	const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(String(output))?.[0];
	assert.ok(url);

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
	assert.equal(await page.locator(".library").count(),0);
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
	await page.reload();
	await page.locator(".shell.light").waitFor();
	await page.getByText("区间并集",{exact:true}).waitFor();

	// 固定、重新打开和临时隐藏目录都应保留检查器及中心视图
	await page.keyboard.press("Control+p");
	await button("固定会话浏览器").click();
	await page.reload();
	await button("取消固定会话浏览器").waitFor();
	await tab("事件").click();
	await page.locator(".folder").first().click();
	assert.equal(await page.locator(".session").count(),0);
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

test("十万条活动的真实分页、虚拟列表与时间轴交互", { timeout:90_000 }, async t => {
	assert.ok(executablePath);
	const root = mkdtempSync(join(tmpdir(),"insights-browser-"));
	writeFileSync(join(root,"package.json"),JSON.stringify({ name:"scale-test", main:"index.ts" }));
	// 首批记录中嵌套一个跨越多屏的分支，保持原顺序以便同时测量分页和虚拟滚动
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
						from:i>=100&&i<199?"e100":"e0",to:e.id,kind:"contains",confidence:"confirmed"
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

	// 指针停在同一位置，滚动后应从根分支切到子分支，移出后恢复屏幕外的选中根项
	const list = page.locator("#events");
	const line = list.locator(".tree-guide");
	const first = list.locator('[data-entity="e0"]');
	const height = (await first.boundingBox())!.height;
	await list.locator('[data-entity="e2"]').hover();
	const rootLine = (await line.boundingBox())!;
	await list.evaluate((el,h)=>{el.scrollTop=100*h;},height);
	await first.waitFor({state:"detached"});
	await list.locator('[data-entity="e102"]').waitFor();
	const nestedLine = (await line.boundingBox())!;
	assert.equal(nestedLine.x-rootLine.x,24);
	assert.equal(nestedLine.height,99*height-9);
	await page.mouse.move(0,0);
	assert.equal((await line.boundingBox())!.height,rootLine.height);
	await list.evaluate(el=>{el.scrollTop=0;});
	await first.waitFor();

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
