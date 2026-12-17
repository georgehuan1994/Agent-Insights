import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { chromium } from "playwright-core";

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

	const browser = await chromium.launch({ executablePath, headless: true });
	t.after(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
	page.setDefaultTimeout(6000);
	const errors: string[] = [];
	page.on("pageerror", e => errors.push(e.message));
	page.on("response", res => { if (res.status() >= 400) errors.push(res.url()); });
	const button = (name:string) => page.getByRole("button", { name, exact: true });
	const detail = page.locator("#detail");
	const entity = (id:string) => page.locator('#events [data-entity="' + id + '"]');
	await page.goto(url);
	await page.getByRole("treeitem").first().waitFor();
	await page.locator("canvas").waitFor();
	if (process.env.INSIGHTS_SCREENSHOT) await page.screenshot({ path: process.env.INSIGHTS_SCREENSHOT });

	// 使用实际屏幕等效的 CSS 视口，核对虚拟列表可读行数
	await page.setViewportSize({ width:1093, height:614 });
	await page.waitForFunction(() => {
		const area = document.getElementById("events")!.getBoundingClientRect();
		return Array.from(document.querySelectorAll('[role="treeitem"]')).filter(node => {
			const r = node.getBoundingClientRect();
			return r.top >= area.top-1 && r.bottom <= area.bottom+1;
		}).length >= 8;
	});
	await page.setViewportSize({ width:1366, height:768 });
	const canvas = page.locator("canvas");
	const original = await canvas.screenshot();
	await button("放大").click();
	assert.ok(!original.equals(await canvas.screenshot()));
	await button("返回全局").click();
	await button("下一项异常").click();
	await detail.getByText(/Expected false/).first().waitFor();
	await button("设为比较基准").click();
	await button("证据").click();
	await detail.getByText(/demo\.log/).first().waitFor({ state: "attached" });
	await page.locator(".inspector").getByRole("button", {name:"状态",exact:true}).click();
	await button("事件前").click();
	await button("详情").click();

	// 搜索命中必须来自真实查询，并在切换选择后保留比较基准
	await page.keyboard.press("Control+f");
	const query = page.getByLabel("筛选活动");
	await query.fill("type:command status:success stage:回归");
	await entity("first").waitFor({ state: "detached" });
	await entity("second").click();
	await detail.getByText(/6 passed/).first().waitFor();
	await button("清除基准").click();
	await button("清除筛选").click();
	await button("对话").click();
	await page.getByRole("list", { name:"对话内容" }).getByText(/空购物车也可以/).waitFor();
	await button("文件").click();
	await page.locator("#events").getByText(/items\.length/).first().waitFor();
	await button("修改前").click();
	await page.locator("#events").getByText(/return true/).first().waitFor();
	await button("统计").click();
	await page.getByText("区间并集",{exact:true}).waitFor();
	await page.keyboard.press("Control+k");
	await page.getByRole("dialog").waitFor();
	await page.keyboard.press("Escape");
	await button("切换主题").click();
	await page.locator(".shell.light").waitFor();
	await page.reload();
	await page.locator(".shell.light").waitFor();
	await page.getByText("区间并集",{exact:true}).waitFor();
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
	// 走已打包的外部插件、索引及 HTTP 链路，避免使用前端假数据掩盖性能问题
	writeFileSync(join(root,"index.ts"),`export default {
		id:"scale-test",name:"大规模样本",apiVersion:1,version:"1.0.0",source:{
			async *discover(){yield {id:"scale",title:"十万条合成记录",entries:[{id:"large"}]};},
			async *open(){
				for(let batch=0;batch<100;batch++){
					const entities=[];
					for(let j=0;j<1000;j++){
						const i=batch*1000+j;
						entities.push({id:"e"+i,type:"span",kind:"command",title:"检查 "+i,
							sequence:i,start:1000000+i*8,duration:43,outcome:i%97===0?"failed":"success",evidence:[]});
					}
					yield {entities};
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

	// 连续改变可见区间，测量动画帧间隔，选中延迟单独计到检查器实际显示
	const timing = await page.evaluate(async ()=>{
		const canvas = document.querySelector("canvas")!;
		const start = await new Promise<number>(resolve=>requestAnimationFrame(resolve));
		let end = start;
		const frames = 180;
		for(let i=0;i<frames;i++) {
			canvas.dispatchEvent(new WheelEvent("wheel",{deltaY:i%10<5?-80:80,clientX:600,cancelable:true}));
			end = await new Promise<number>(resolve=>requestAnimationFrame(resolve));
		}
		const fps = frames*1000/(end-start);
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
		return {fps,p95:samples.sort((a,b)=>a-b)[22]!};
	});
	t.diagnostic("浏览器选择至详情 P95 "+timing.p95.toFixed(1)+" ms，连续缩放期间请求动画帧 "+timing.fps.toFixed(1)+" FPS");
	await page.locator("#events").press("End");
	await page.locator("#detail h2").filter({hasText:/^检查 99999$/}).waitFor();
	assert.deepEqual(errors,[]);
});
