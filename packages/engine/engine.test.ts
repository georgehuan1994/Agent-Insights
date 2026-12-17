import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Entity, Measurement, Plugin } from "@agent-insights/sdk";
import { emptyTrace, merge, validatePlugin, validateSessions, validateTrace } from "./contract.js";
import { identity, IndexStore, publish, readings, safe } from "./index-store.js";
import { changed, context, editorLocation, ReadBoundary, type Stamps } from "./resources.js";

/**
 * 为每次读取建立独立的临时目录
 * @param t 测试用例
 */
function directory(t: TestContext) {
	const path = mkdtempSync(join(tmpdir(), "insights-test-"));
	t.after(() => rmSync(path,{recursive:true,force:true}));
	return path;
}

/**
 * 生成无真实会话内容的合成活动
 * @param sequence 零基活动序号
 */
function event(sequence: number): Entity {
	return { id: "id"+sequence, type: "event", kind: "message.user", title: "用户", sequence, evidence: [] };
}

test("允许跨批次前向引用，发布前拒绝重复键、断开的边以及越界证据", () => {
	const t = emptyTrace();
	merge(t, {relations: [{from:"id1",to:"id2",kind:"contains",confidence:"confirmed"}]});
	assert.throws(()=>validateTrace(t), /未知/);
	merge(t, {entities:[event(2),event(1)]});
	validateTrace(t);
	t.relations.push({from:"id2",to:"id1",kind:"contains",confidence:"confirmed"});
	assert.throws(()=>validateTrace(t),/循环/);
	t.relations.pop();
	t.entities[0]!.evidence.push({path:"../secret",line:0});
	assert.throws(()=>validateTrace(t),/位置/);
	merge(t, {entities:[event(2)]});
	assert.throws(()=>validateTrace(t),/重复/);
	assert.throws(()=>validateSessions([{id:"root",title:"测试",entries:[],preferred:"missing"}]),/目录/);
	const plugin: Plugin = { apiVersion:1, id:"custom", version:"1.0.0", name:"测试", analyze:()=>({}) };
	assert.throws(()=>validatePlugin({...plugin,contributes:{columns:[{id:"message",field:"absent",title:"未知字段"}]}}),/字段/);
	assert.throws(()=>validatePlugin({...plugin,contributes:{metrics:[{id:"g",title:"读数",mode:"gauge",unit:"token",aggregation:"sum"}]}}),/增量/);
});

test("活跃日志允许完整前缀之后的追加，覆盖前文或替换文件时拒绝发布", async t => {
	const root = directory(t);
	const path = join(root,"running.jsonl");
	const boundary = new ReadBoundary();
	const versions: Stamps = new Map();
	const ctx = context(root,versions,undefined,boundary);
	const prefix = '{"value":1}\n{"value":';
	writeFileSync(path,prefix);
	const values = [];
	for await (const item of ctx.jsonl("running.jsonl")) values.push(item.value.value);
	assert.deepEqual(values,[1]);
	assert.equal(boundary.partial.get("running.jsonl"),2);
	writeFileSync(path,prefix+'2}\n');
	assert.ok(boundary.coherent(versions));
	assert.ok(changed(versions));
	writeFileSync(path,prefix.replace("1","3")+'2}\n');
	assert.equal(boundary.coherent(versions),false);
	boundary.close();
});

test("资源边界、缺失文件、字节偏移和取消信号", async t => {
	const root = directory(t);
	const versions: Stamps = new Map();
	const abort = new AbortController();
	const ctx = context(root,versions,abort.signal);
	const body = '{"text":"零"}\r\n';
	writeFileSync(join(root,"messages.log"),body+'{"text":"一"}');
	await assert.rejects(ctx.files.text("../outside"));
	await assert.rejects(ctx.files.text(join(root,"messages.log")));
	await assert.rejects(ctx.files.text("absent.txt"));
	assert.equal(changed(versions),false);
	const rows = [];
	for await (const row of ctx.jsonl("messages.log")) rows.push(row);
	assert.equal(rows[1]!.ref.offset,Buffer.byteLength(body));
	assert.equal(rows[1]!.ref.line,2);
	assert.match(editorLocation(root,versions,"messages.log",2)!,/^vscode:\/\/file\/.*\/messages.log:2:1$/);
	writeFileSync(join(root,"unregistered.log"),"未经读取");
	assert.equal(editorLocation(root,versions,"unregistered.log",1),undefined);
	assert.equal(changed(versions),false);
	writeFileSync(join(root,"absent.txt"),"出现");
	assert.equal(changed(versions),true);
	writeFileSync(join(root,"messages.log"),"内容已变");
	assert.equal(editorLocation(root,versions,"messages.log",2),undefined);
	abort.abort();
	await assert.rejects(ctx.files.text("messages.log"),{name:"AbortError"});
});

test("计量按口径、作用域和去重键隔离，展示先后使用最后一次更新时间", () => {
	const m: Measurement = { metric:"output", subject:"id1", value:23, mode:"delta", unit:"token", scope:"parent", deduplicationKey:"same" };
	const values = readings([m,{...m,scope:"child",value:11},{...m,value:36},{...m,mode:"gauge",value:110}]);
	assert.deepEqual(values.map(v=>v.value),[11,36,110]);
	const key = {namespace:"demo.item",scope:"a/b",value:"c"};
	assert.doesNotMatch(identity(key), /a\/b/);
	assert.equal(identity(key),identity({...key,version:1}));
	assert.notEqual(identity(key),identity({...key,scope:"a",value:"b/c"}));
	assert.notEqual(identity(key),identity({...key,version:2}));
});

test("查询投影、时钟域、文件边界和敏感信息覆盖缓存与全文索引", async t => {
	let db: IndexStore;
	t.after(()=>db?.close());
	const path = join(directory(t),"trace.sqlite");
	const trace = emptyTrace();
	trace.entities = [
		{...event(2), kind:"command", type:"span", start:300, end:2400, title:"检查结算", actor:"agent", outcome:"failed",
			attributes:{ model:"demo", path:"src/cart.ts", attempt:2, password:"secret_attr" },
			evidence:[{path:"app.log",line:5,block:0,raw:'{"password":"secret_raw","message":{"content":[{"text":"one"},{"text":"two"}]}}'}]},
		{...event(1),kind:"file",start:198,title:"保存版本"},
		{...event(0),kind:"model",type:"span",title:"重叠区间",start:10,duration:400},
		{...event(3),kind:"model",type:"span",clock:"separate",title:"独立时钟",start:10,end:999},
	];
	trace.actors = [{id:"agent",name:"password=secret_name"}];
	trace.artifacts = [{id:"cart",path:"src/cart.ts"}];
	trace.revisions = [{id:"saved",artifact:"cart",entity:"id1",before:"before",after:"access_token=secret_version"}];
	validateTrace(trace);
	publish(path,trace);
	db = new IndexStore(path);
	const row = db.entity("id2")!;
	assert.equal(row.evidence[0]?.masked,true);
	assert.doesNotMatch(readFileSync(path).toString("utf8"),/secret_/);
	assert.equal((await db.page("secret_",0,50)).total,0);
	assert.equal((await db.page("type:command status:failed model:demo attempt:2 file:cart duration:>2s",0,2)).total,1);
	assert.equal((await db.page("app.log:5[0]",0,1)).total,1);
	assert.equal((await db.page("app.log:5[1]",0,1)).total,0);
	assert.equal((await db.page("two",0,1)).total,0);
	assert.ok(!("evidence" in (await db.page("",2,1)).items[0]!));
	assert.equal(db.summary().revisions[0]?.artifact,"cart");
	assert.ok(!("after" in db.summary().revisions[0]!));
	assert.equal(db.revision("saved")?.before,"before");
	assert.deepEqual(db.state(row,true)["同期活动"],["重叠区间"]);
	assert.deepEqual(db.state(row,false)["同期活动"],[]);
	assert.equal(db.state(db.entity("id1")!,true)["最近文件版本"].length,0);
	assert.equal(db.state(db.entity("id1")!,false)["最近文件版本"].length,1);
	assert.equal(db.state(db.entity("id0")!,false)["最近文件版本"].length,1);
	assert.equal(db.state(db.entity("id3")!,false)["最近文件版本"].length,0);
	assert.equal(safe({authorization:"abc"}).authorization,"〔内容已遮盖〕");
	const secrets = safe({
		input: {token:"secret_input", client_secret:"secret_client", env:{PATH:"secret_env"}},
		message: {role:"system",content:"secret_prompt"},
		evidence:[{raw:'{"type":"thinking","text":"secret_reasoning"}'}],
	});
	assert.doesNotMatch(JSON.stringify(secrets),/secret_/);
});
