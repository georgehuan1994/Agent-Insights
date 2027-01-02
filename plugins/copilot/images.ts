import type { IEvidenceRef, IPluginContext, ITraceBatch } from "@agent-insights/sdk";
import { list, record, type Replay, type TRecordData } from "./replay.js";

/** 原始图片字段及其所在记录，图片数据只在本次解码期间使用 */
interface IImage {
	/** 物理来源，包含最终写入该字段的日志行 */
	ref: IEvidenceRef;

	/** 原始图片字段，缺省表示记录只保留了图片标记 */
	value?: string;

	/** 本机附件路径需显式标记，缺省按内嵌图片处理 */
	source?: "file";
}

/** VS Code 卡片与模型回执分别保存的图片，空值表示明确隐藏的卡片 */
export type TLocalImages = Map<string, IImage[] | null>;

/**
 * 排除隐藏片段和私有容器，图片类型只用于判断可见消息中的附件
 * @param item 工作台片段、SDK 事件或其直接容器
 */
export function privateImage(item: TRecordData): boolean {
	return !!(item.hidden || item.isHidden || item.isPrivate || item.isThinking || item.isAttachedToThinking)
		|| item.presentation === "hidden" || item.presentation === "hiddenAfterComplete"
		|| item.role === "system" || item.role === "developer"
		|| [item.kind, item.type].some(tag => ["thinking", "redacted_thinking", "reasoning", "draft", "document"].includes(tag));
}

/**
 * 限定图片 MIME 类型，避免对日志中的异常对象做字符串转换
 * @param value 原始 MIME 字段
 */
function imageMime(value: unknown): boolean {
	return typeof value === "string" && /^image\//i.test(value);
}

/**
 * 判断本机附件路径和不带主机的文件 URI，授权目录由宿主核验
 * @param value 专用附件字段保存的地址
 */
function localPath(value: unknown): value is string {
	return typeof value === "string" && /^(?:[a-z]:[\\/]|(?:file:\/\/)?\/(?![\\/]))/i.test(value);
}

/** 附件中保存地址的原始字段路径及原值，不能将拼接后的 URI 用作证据 */
type TAttachmentPath = [keys: (string | number)[], path: string];

/**
 * 核对工作台附件明确声明的文件地址，不将引用名称或粘贴内容当作路径
 * @param item 请求中的附件条目
 */
function attachmentPath(item: TRecordData): TAttachmentPath | undefined {
	if (item.isURL || item.kind !== "image" && item.kind !== "file") return;
	const keys: (string | number)[] = ["value"];
	let uri = item.value;
	if (uri?.uri != null) {
		if (privateImage(uri)) return;
		keys.push("uri");
		uri = uri.uri;
	}

	// 图片的字符串值还可能是以斜杠开头的 JPEG 数据，裸路径须含图片后缀
	if (localPath(uri) && /\.(?:png|jpe?g|gif|webp)$/i.test(uri)) return [keys, uri];
	if (uri?.scheme !== "file" || uri.authority || uri.query || uri.fragment || privateImage(uri)) return;
	for (const field of ["fsPath", "path"]) {
		const path = uri[field];
		if (localPath(path) && (item.kind === "image" || /\.(?:png|jpe?g|gif|webp)$/i.test(path))) {
			return [[...keys, field], path];
		}
	}
}

/**
 * 将图片文件和带图片 MIME 的笔记本输出作为附件处理，避免地址进入普通上下文
 * @param item 工作台请求中的变量
 */
export function imageAttachment(item: TRecordData): boolean {
	return item.kind === "image" || item.kind === "notebookOutput" && imageMime(item.mimeType)
		|| item.kind === "file" && !!attachmentPath(item);
}

/**
 * 只允许明确标记的内嵌图片数据，省略标记和普通路径不作 Base64 处理
 * @param value 图片字段的原始值
 */
function embedded(value: unknown): string | undefined {
	return typeof value === "string" && /^(?:data:image\/[\w.+-]+;base64,)?[A-Za-z0-9+/]+={0,2}$/i.test(value) ? value : undefined;
}

/**
 * 登记 VS Code 最终快照的用户附件、响应图片或工具结果，不扫描草稿和历史槽位
 * @param images 本次打开的图片表，未提供图片服务时跳过
 * @param log 已重放的快照及字段写入位置
 * @param id 图片所属的消息、卡片或回执
 * @param keys 快照内的来源路径，数组下标从 0 开始
 * @param item 对应来源的结构化字段
 * @param source 工作台存储图片的不同结构
 */
export function localImages(images: TLocalImages | undefined, log: Replay, id: string, keys: (string | number)[],
	item: TRecordData, source: "attachment" | "response" | "result"): void {
	if (!images) return;
	if (privateImage(item) || source === "response" && privateImage(record(item.resultDetails))) {
		if (source === "response" && item.kind === "toolInvocationSerialized") images.set(id, null);
		return;
	}

	/**
	 * 记录单张图片的最终值所在位置，兼容工作台对嵌套字段的独立赋值
	 * @param field 图片所在字段相对于来源路径的各段
	 * @param value 原始的内嵌图片或附件路径
	 * @param source 明确从本地附件字段取得路径时传入
	 */
	function add(field: (string | number)[], value: unknown, source?: "file") {
		const ref = log.evidence([...keys, ...field])[0]!;
		const pending = images!.get(id) ?? [];
		const data = source && typeof value === "string" ? value : embedded(value);
		pending.push({ ref, ...(source && { source }), ...(data !== undefined && { value: data }) });
		images!.set(id, pending);
	}

	// 请求图片由工作台导出为 value.$base64，元素截图单独保存在 imageData
	if (source === "attachment") {
		if (imageAttachment(item) && !privateImage(record(item.value))) {
			const file = attachmentPath(item);
			if (typeof item.value?.$base64 === "string") add(["value", "$base64"], item.value.$base64);
			else if (file) add(file[0], file[1], "file");
			else if (typeof item.value === "string") add(["value"], item.value);
			else add([], undefined);
		} else if (item.kind === "element" && item.imageData && !privateImage(record(item.imageData))) {
			add(["imageData", "$base64"], item.imageData.$base64);
		}
		return;
	}

	// 模型回执中的 $mid 24 是二进制内容，只有图片 MIME 类型才登记
	if (source === "result") {
		if (item.$mid !== undefined && item.$mid !== 20 || item.role != null || item.kind != null || item.type != null) return;
		for (const [i, part] of list(item.content).entries()) {
			if (part?.$mid !== 24 && part?.type !== "image" || privateImage(part) || part.role != null) continue;
			if (part.$mid === 24 && !imageMime(part.mimeType) || privateImage(record(part.data))) continue;
			if (typeof part.data?.$base64 === "string") add(["content", i, "data", "$base64"], part.data.$base64);
			else add(["content", i, "data"], part.data);
		}
		return;
	}

	// 卡片结果既可整体序列化，也可由多个嵌入内容组成，纯文本和资源引用不作为图片字节
	if (item.kind === "image" && !privateImage(record(item.value))) {
		if (typeof item.value?.$base64 === "string") add(["value", "$base64"], item.value.$base64);
		else if (typeof item.data === "string") add(["data"], item.data);
		else add(["value"], item.value);
	} else if (item.kind === "toolInvocationSerialized") {
		const output = item.resultDetails?.output;
		if (output?.type === "data" && imageMime(output.mimeType) && !privateImage(output)) {
			add(["resultDetails", "output", "base64Data"], output.base64Data);
		}
		for (const [i, part] of list(output).entries()) {
			if (part?.type === "embed" && !part.isText && imageMime(part.mimeType) && !privateImage(part)) {
				add(["resultDetails", "output", i, "value"], part.value);
			}
		}

		// 成功生成图片的卡片可以只留类型标记，失败或尚未执行的工具名不能证明图像存在
		if (!output && item.toolSpecificData?.kind === "generatedImage" && !privateImage(item.toolSpecificData)) {
			add(["toolSpecificData"], undefined);
		}
	}
}

/**
 * 按出现次数去掉工具两种表示中重复的图片，保留同一结果内的重复附件
 * @param first 首选展示的图片
 * @param second 另一份表示中的候选图片
 */
function additionalImages(first: IImage[], second: IImage[]): IImage[] {
	if (!first.length || !second.length) return second;
	const copies = new Map<string, number>();
	const key = (item: IImage) => item.value?.replace(/^data:image\/[\w.+-]+;base64,/i, "");
	for (const item of first) {
		const value = key(item);
		if (value) copies.set(value, (copies.get(value) ?? 0) + 1);
	}
	return second.filter(item => {
		const value = key(item);
		if (!value || !copies.get(value)) return true;
		copies.set(value, copies.get(value)! - 1);
		return false;
	});
}

/**
 * 按已配对的调用去掉卡片与模型回执间完全一致的图片副本
 * @param images 各活动独立登记的图片
 * @param trace 已完成卡片和模型提议配对的快照
 * @param image 宿主提供的图片登记服务
 */
export function publishImages(images: TLocalImages, trace: ITraceBatch, image: NonNullable<IPluginContext["image"]>): void {
	// 卡片和模型回执可能只重叠一部分，不能按工具名称或全局内容去重
	for (const edge of trace.relations ?? []) {
		if (edge.kind !== "plugin.copilot.record.observes") continue;
		const card = images.get(edge.from.id), model = images.get(edge.to.id);
		if (!model) continue;
		if (card === null) images.delete(edge.to.id);
		else if (card?.length === 1 && !card[0]!.value) images.delete(edge.from.id);
		else if (card) images.set(edge.to.id, additionalImages(card, model));
	}
	for (const [id, items] of images) for (const { ref, value, source } of items ?? []) image(id, ref, value, source);
}

/** SDK 图片可以在同一会话内通过资产 ID 引用，声明和引用的写入顺序不固定 */
interface ISdkImage extends IImage {
	/** 对应 session.binary_asset 的标识，缺省表示字段直接持有图片或占位 */
	assetId?: string;
}

/** 同一 SDK 事件流的图片资产及需要等待完整资产表的消息 */
export interface ISdkImages {
	/** 按资产标识索引的原始图片，空值表示同标识存在冲突 */
	assets: Map<string, IImage | null>;

	/** 包含资产引用的消息或工具结果，整个活动同时提交以保持原始顺序 */
	deferred: (() => void)[];
}

/**
 * 记录 SDK 单独持久化的图片资产，同 ID 的冲突数据不得互相覆盖
 * @param assets 当前事件流内的图片资产
 * @param data `session.binary_asset` 的原始事件字段
 * @param ref 资产记录在事件流中的物理位置
 */
export function rememberAsset(assets: ISdkImages["assets"], data: TRecordData, ref: IEvidenceRef): void {
	const key = data.assetId;
	if (typeof key !== "string" || !key || data.type !== "image" || privateImage(data)) return;
	const value = embedded(data.data);
	if (!value || !imageMime(data.mimeType)) return;
	if (!assets.has(key)) assets.set(key, { ref, value });
	else if (assets.get(key)?.value !== value) assets.set(key, null);
}

/**
 * 为 SDK 消息或工具回执登记结构化图片，优先保留会话保存的原始数据
 * @param image 宿主提供的图片登记服务
 * @param images 当前日志的图片资产和待处理引用
 * @param id 所属消息或唯一配对的执行项标识
 * @param ref 本次消息或回执所在的物理行
 * @param data 消息字段或执行结果
 * @param tool 是否处理工具结果的多种序列化形式
 * @returns 是否存在可展示的图片或占位
 */
export function sdkImages(image: IPluginContext["image"], images: ISdkImages, id: string, ref: IEvidenceRef,
	data: TRecordData, tool = false): boolean {
	if (!image || privateImage(data)) return false;
	const contents = tool ? list(data.contents) : list(data.attachments);
	const secondary = tool ? list(data.binaryResultsForLlm) : [];
	const first: ISdkImage[] = [], second: ISdkImage[] = [];
	for (const [index, entry] of [...contents, ...secondary].entries()) {
		const item = record(entry);
		if (privateImage(item)) continue;

		// MCP 的嵌入资源另存于 resource.blob，外部资源链接仅保留图片标记
		const target = index < contents.length ? first : second;
		if (tool && item.type === "resource" && item.resource) {
			const resource = record(item.resource);
			const value = embedded(resource.blob);
			if (imageMime(resource.mimeType) && !privateImage(resource)) target.push({ ref, ...(value !== undefined && { value }) });
			continue;
		}
		if (tool && item.type === "resource_link" && imageMime(item.mimeType)) {
			target.push({ ref });
			continue;
		}

		// 仅识别有明确图片类型的附件，普通文件需有图片 MIME 或可识别的文件后缀
		const file = !tool && item.type === "file";
		const mime = imageMime(item.mimeType);
		if (item.type !== "image" && !(mime && (file || item.type === (tool ? "resource" : "blob")))
			&& !(file && !item.mimeType && typeof item.path === "string" && /\.(?:png|jpe?g|gif|webp)$/i.test(item.path))) continue;

		// 本机路径只来自专用文件附件，优先使用日志保存的图片
		const assetId = typeof item.assetId === "string" ? item.assetId : undefined;
		const value = embedded(item.data);
		if (!value && file && localPath(item.path)) target.push({ ref, value: item.path, source: "file", ...(assetId && { assetId }) });
		else target.push({ ref, ...(value !== undefined && { value }), ...(assetId && { assetId }) });
	}
	if (!first.length && !second.length) return false;

	// 无引用的内嵌图使用后立即释放，引用资产时等事件流结束再核对缺失或冲突的标识
	const resolve = (item: ISdkImage) => item.assetId && images.assets.get(item.assetId) || item;
	const publish = () => {
		const primary = first.map(resolve);
		const extra = additionalImages(primary, second.map(resolve));
		for (const item of [...primary, ...extra]) image(id, item.ref, item.value, item.source);
	};
	if (first.some(item => item.assetId) || second.some(item => item.assetId)) images.deferred.push(publish);
	else publish();
	return true;
}
