import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Row } from "../packages/engine/protocol.ts";
import { activityLabel, conversation, messageLabel, messageRole, processSummary, visibleLines } from "../apps/workbench/conversation.ts";

/**
 * 生成独立的活动摘要，允许使用相同正文和时刻来验证标识定位
 * @param id 合成的活动标识
 * @param kind 标准活动类别
 * @param fields 样本特有的来源字段
 */
function activity(id:string,kind:string,fields:Partial<Row>={}):Row {
	return {id,anchor:id,type:"event",kind,title:id,sequence:0,...fields};
}

/**
 * 按给定顺序组装列表，允许子活动先于父项到达
 * @param rows 合成摘要
 * @param edges 已核实的子项和父项标识对
 */
function group(rows:Row[],edges:[string,string][] = []) {
	return conversation(rows,new Map(rows.map(row=>[row.id,row])),new Map(edges));
}

test("主线按真实发言分段，筛选保留前后边界和同文消息的独立位置",()=>{
	const rows = [
		activity("rules","context"), activity("ask","message.user"),
		activity("before","tool"), activity("progress","message.assistant",{text:"正在处理",attributes:{phase:"commentary"}}),
		activity("after","tool.result"), activity("again","message.assistant",{text:"正在处理"}),
		activity("done","message.assistant",{attributes:{phase:"final_answer"}}),activity("usage","model")
	];
	const chat = group(rows);
	assert.deepEqual(chat.messages.map(messageLabel),["用户","助手 · 进度","助手","助手 · 最终答复"]);
	assert.equal(chat.owner.size,4);

	// 相邻两次操作之间的发言不命中时，仍能单独展开其中一次操作
	const hits = new Set(["before","after"]);
	const filtered = visibleLines(chat,new Set(["after"]),hits,"again");
	assert.deepEqual(filtered.map(entry=>["activities" in entry,entry.id]),[
		[true,"before"],[true,"after"],[false,"after"],[false,"again"]
	]);
	assert.equal(hits.size,2);
	assert.equal(visibleLines(chat,new Set(),new Set()).length,0);
	assert.deepEqual(visibleLines(chat,new Set(chat.owner.values())).filter(item=>!("activities" in item)),rows);
});

test("子代理派发按已确认的包含关系收纳，跨轮次的迟到回复和重放不进入消息目录",()=>{
	const root = activity("main","turn");
	const ask = activity("ask","message.user");
	const dispatch = activity("delegate","agent",{attributes:{activity:"started"}});
	const sub = activity("sub","agent");
	const answer = activity("answer","message.assistant");
	const late = activity("late","message.assistant",{text:"子任务完成"});
	const rows = [
		root,ask,dispatch,activity("next","turn"),answer,late,sub,activity("input","message.user",{title:"派发输入"}),
		activity("host","message.assistant",{type:"observation",phase:"replay"}),
		activity("system","message.system",{title:"系统发起"})
	];
	const chat = group(rows,[["ask","main"],["delegate","main"],["answer","next"],["late","sub"],["sub","delegate"],["input","sub"]]);
	assert.deepEqual(chat.messages,[ask,answer]);
	assert.equal(chat.owner.get("late"),"delegate");
	assert.equal(chat.owner.get("input"),"delegate");
	assert.equal(chat.owner.get("next"),"next");
	assert.equal(activityLabel(late,chat),"子代理 · 助手 · 子任务完成");
	assert.equal(chat.owner.size+chat.messages.length,rows.length);
	assert.equal(group(rows.slice(-2)).messages.length,0);
});

test("主线区分补充和答复阶段，预览清理控制符并保留原文及统计名称",()=>{
	const supplement = activity("steer","message.user",{attributes:{delivery:"steering"},text:"请先处理\n\u202e第二项"});
	assert.equal(activityLabel(supplement),"用户补充 · 请先处理 第二项");
	assert.equal(supplement.text,"请先处理\n\u202e第二项");
	assert.equal(supplement.title,"steer");
	assert.equal(messageRole(activity("system","message.system")),undefined);
	assert.equal(messageLabel(activity("reply","message.assistant",{phase:"live"})),"助手");
	assert.equal(messageLabel(activity("partial","message.assistant",{attributes:{phase:"partial_answer"}})),"助手 · 阶段答复");

	// 同一时刻的不同来源没有包含关系，不能因为挨在一起就合并成一个执行段
	const chat = group([supplement,activity("a","tool",{actor:"first"}),activity("b","tool",{actor:"second"})]);
	assert.notEqual(chat.owner.get("a"),chat.owner.get("b"));
});

test("长段只展开主动选择的范围，优先展示实际操作与代理派发",()=>{
	const ask = activity("ask","message.user");
	const actions = [
		activity("delegate","agent",{attributes:{activity:"started"}}),
		activity("child","agent"),
		activity("exec","tool",{attributes:{preview:"pnpm test"}}),
		...Array.from({length:5000},(_,i)=>activity("check "+i,"command"))
	];
	const chat = group([ask,...actions,activity("done","message.assistant")],[["child","delegate"]]);
	assert.match(processSummary(actions),/pnpm test、派发子代理/);
	assert.equal(visibleLines(chat,new Set()).length,3);
	assert.equal(visibleLines(chat,new Set(["delegate"])).length,actions.length+3);
	assert.equal(chat.owner.get("check 4999"),"delegate");
});
