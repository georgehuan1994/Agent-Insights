import { createHash } from "node:crypto";
import type { IDecodedEvidenceRef, IDecoderContext } from "@agent-insights/sdk";
import { string } from "./catalog.js";

/**
 * 识别协议明确声明的图片块，不从正文、工具参数或 Markdown 链接推断图片
 * @param block 消息或工具返回中的一个内容块
 */
export function imageBlock(block: any): boolean {
	return /^(?:input_image|output_image|image|local_image)$/.test(block?.type);
}

/**
 * 排除内部消息和标记为隐藏的内容，避免通过图片通道恢复私有块
 * @param block 消息、工具结果或其中的内容块
 */
export function visibleSource(block: any): boolean {
	return !block?.hidden && !block?.isHidden && !block?.isPrivate && !block?.isThinking
		&& block?.role !== "system" && block?.role !== "developer";
}

/**
 * 区分模型生成结果和客户端保存记录，二者只在完整结果中识别
 * @param block 工具回执、模型返回或完成条目
 */
function generation(block: any): boolean {
	return block?.type === "image_generation_call" || block?.type === "ImageGeneration";
}

/**
 * 仅从图片块的专用字段提取内嵌数据
 * @param block 原始内容块
 */
function embedded(block: any) {
	if (generation(block)) return string(block.result);
	if (!imageBlock(block) || block.type === "local_image") return;
	const url = string(block.image_url) ?? string(block.image_url?.url);
	if (url && /^data:image\/[\w.+-]+;base64,/i.test(url)) return url;
	if (block.type === "image" || block.type === "output_image") return string(block.data);
}

/**
 * 将当前图片块的原始值交给宿主定位，外部链接及未保存的图片仅登记占位
 * @param ctx 当前会话的只读服务
 * @param id 展示图片的活动标识
 * @param ref 实际保存该块的物理行
 * @param block 原始内容块，缺省表示只有图片标记
 */
export function registerImage(ctx: IDecoderContext, id: string, ref: IDecodedEvidenceRef, block: any) {
	if (!ctx.image || !visibleSource(block)) return;

	// 优先使用内嵌原图，仅专用附件路径和生成结果的保存位置允许作为本机来源
	const data = embedded(block);
	if (!data && (block?.type === "local_image" || generation(block))) {
		const path = string(block.type === "local_image" ? block.path : block.saved_path);
		if (path && /^(?:[A-Za-z]:[\\/]|\/)/.test(path)) return ctx.image(id, ref, path, "file");
	}
	ctx.image(id, ref, data);
}

/** 只在相邻两条消息配对期间保留的原始行定位及按展示顺序排列的图片块 */
export type TMessageImages = [ref: IDecodedEvidenceRef, blocks: any[]];

/**
 * 核验过的双写逐张优先选择模型内嵌图，其次使用客户端的结构化附件路径
 * @param ctx 本次打开的只读服务
 * @param id 首条消息的活动标识
 * @param model 模型侧内容及其证据
 * @param client 配对成功时的客户端内容及其证据
 */
export function registerMessageImages(ctx: IDecoderContext, id: string, model: TMessageImages, client?: TMessageImages) {
	for (const [index, block] of model[1].entries()) {
		if (client && !embedded(block)) registerImage(ctx, id, client[0], client[1][index]);
		else registerImage(ctx, id, model[0], block);
	}
}

/**
 * 展开直接返回或经过一次 JSON 序列化的结果，避免将嵌套参数误作图片
 * @param output 直接输出或工具返回封装
 */
function toolContent(output: any) {
	// 只解析完整的对象或数组，带前缀的终端输出和嵌在正文中的示例不作为回执
	if (typeof output === "string") {
		if (!/^\s*(?:\[|\{)/.test(output) || !/image/i.test(output)) return;
		try {
			output = JSON.parse(output);
		} catch {
			return;
		}
	}
	const direct = Array.isArray(output) || imageBlock(output) || generation(output);
	const value = direct ? output : output?.content ?? output?.Ok?.content;
	const content: any[] = Array.isArray(value) ? value : [value];
	const images = content.filter(part => imageBlock(part) || generation(part));
	if (!images.length) return;
	return { content, images, visible: visibleSource(output) && visibleSource(output?.Ok) };
}

/**
 * 核对同一工具调用在执行记录与模型回执中的整组图片，缺少原值时不做推断
 * @param output 工具结果，MCP 和模型回执可能分别使用裸 Base64 和 data URL
 */
export function toolImageSignature(output: any) {
	const result = toolContent(output);
	if (!result?.visible) return;

	// 只在首轮核对期间保留定长摘要，重复的图片和排列顺序也参与比对
	const hash = createHash("sha256");
	for (const image of result.images) {
		const data = embedded(image);
		if (!data || !visibleSource(image)) return;
		hash.update(data.replace(/^data:image\/[\w.+-]+;base64,/i, "")).update("\0");
	}
	return hash.digest("hex");
}

/**
 * 从直接返回的内容数组或 MCP 结果中分离图片，避免图片随回执文本复制给请求
 * @param output 工具输出或执行条目的结果
 * @returns 图片块与可展示内容，无图片时不改变原结果
 */
export function toolImages(output: any) {
	const result = toolContent(output);
	if (!result) return { output, images: [], masked: false };
	if (!result.visible) return { output: undefined, images: [], masked: true };

	// 有图片时按协议只保留可读的同级文本，排除额外元数据中的图片副本
	const text = result.content.filter(part => visibleSource(part) && (typeof part === "string" || ["input_text", "output_text", "text"].includes(part?.type)))
		.map(part => string(part.text) ?? string(part)).filter(Boolean).join("\n");
	return { output: text || undefined, images: result.images, masked: true };
}
