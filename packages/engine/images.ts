import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { confined, context } from "./resources.js";

/** 原日志中图片字段的私有定位，不包含图像数据或附件所在的本机路径 */
export interface IImageLocation {
	/** 已绑定的数据根别名 */
	root: string;

	/** 根内会话文件键，如 sessions/demo.jsonl */
	key: string;

	/** 原始或解压后字段的起始字节偏移，从 0 开始 */
	offset: number;

	/** 含引号的 JSON 字符串长度，单位为字节，序列化工具结果还包含一层转义 */
	length: number;

	/** 用于复核原字段的内容摘要 */
	digest: string;

	/** 字段保存的内容类别，文件路径只接受来源明确声明的附件 */
	source: "embedded" | "file";
}

/** 活动标识到图片定位的有序映射，空项保留缺失图片的位置 */
export type TImageIndex = Map<string, (IImageLocation | null)[]>;

/** 单图独立限制，避免把整份日志的读取预算用作单张图片的显示预算 */
const maxBytes = 24 * 1024 * 1024;
const maxPixels = 40_000_000;

/** 可向工作台报告的图片读取失败，不携带原始路径或日志内容 */
export class ImageError extends Error {
	/** 仅影响当前图片的 HTTP 状态码 */
	readonly status: number;

	/**
	 * 将文件、版本或格式问题转换为可公开的失败类型
	 * @param status 请求的 HTTP 状态码
	 */
	constructor(status: number) {
		super("image." + status);
		this.status = status;
	}
}

/**
 * 为原始字段和实际传输的数据分别生成版本标识
 * @param data 待校验的 UTF-8 文本或原始字节
 */
function digest(data: string | Buffer) {
	return createHash("sha256").update(data).digest("base64url");
}

/**
 * 仅登记实际交付给插件的记录中完整的 JSON 字符串，不接受裁剪后的任意片段
 * @param root 会话数据根别名
 * @param key 本次读取过的源文件键
 * @param start 记录在解压后文件中的起始字节
 * @param text 宿主保留的原始记录，可带协议日志前缀
 * @param value 插件在指定图片字段中识别的原值
 * @param source 明确指定文件时按附件路径处理
 */
export function locateImage(root: string, key: string, start: number, text: string, value: string, source?: "file"): IImageLocation | null {
	if (typeof value !== "string" || !value) return null;

	// 首选标准序列化结果，兼容将斜杠或非 ASCII 字符转义的日志写入器
	let token = JSON.stringify(value);
	let at = text.indexOf(token);
	if (at < 0 && text.includes('\\"')) {
		// 部分工具将结构化返回值再次序列化为字符串，仍只定位单张图片的完整字段
		token = JSON.stringify(token).slice(1, -1);
		at = text.indexOf(token);
		if (at < 0 && text.includes("\\/")) {
			token = token.replaceAll("/", "\\/");
			at = text.indexOf(token);
		}
	}
	if (at < 0 && text.includes("\\")) {
		// 大图可能带有数十万处转义，线性寻找未转义的结束引号以免正则回溯耗尽栈
		for (let begin = text.indexOf('"'); begin >= 0;) {
			let end = begin + 1;
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			if (end >= text.length) break;
			const index = begin;
			begin = text.indexOf('"', end + 1);
			if (end - index < value.length + 1) continue;
			const field = text.slice(index, end + 1);
			try {
				if (JSON.parse(field) !== value) continue;
				token = field;
				at = index;
				break;
			} catch {
				// 协议日志前缀可能含有非 JSON 的带引号文本
			}
		}
	}
	if (at < 0) return null;
	return { root, key, offset: start + Buffer.byteLength(text.slice(0, at)), length: Buffer.byteLength(token),
		digest: digest(token), source: source === "file" ? "file" : "embedded" };
}

/**
 * 从常规文件的指定范围读取字段或完整图片，拒绝在读取期间被替换的目标
 * @param path 完成根目录核对后的物理路径
 * @param signal 浏览器取消或快照失效信号
 * @param field 原始字段范围，省略时读取完整图片
 */
async function readBytes(path: string, signal: AbortSignal, field?: IImageLocation) {
	signal.throwIfAborted();
	const before = statSync(path);
	if (!before.isFile()) throw new ImageError(404);
	const length = field?.length ?? before.size;
	if (!field && length > maxBytes) throw new ImageError(413);
	const file = await open(path, "r");
	try {
		// 打开后复核文件身份和最终位置，避免目录检查之后改指其他文件
		const stat = await file.stat();
		if (stat.dev !== before.dev || stat.ino !== before.ino || relative(path, realpathSync(path))
			|| stat.size < (field?.offset ?? 0) + length || !field && stat.size !== length) throw new ImageError(409);
		const result = Buffer.allocUnsafe(length);
		for (let done = 0; done < length;) {
			signal.throwIfAborted();
			const { bytesRead } = await file.read(result, done, Math.min(256 * 1024, length - done), (field?.offset ?? 0) + done);
			if (!bytesRead) throw new ImageError(409);
			done += bytesRead;
		}
		if (!field && (await file.stat()).ctimeMs !== stat.ctimeMs) throw new ImageError(409);
		return result;
	} finally {
		await file.close();
	}
}

/** 同一压缩会话文件在一次流式解压中等待取出的字段 */
interface IRangeRequest {
	/** 字段起始位置和长度 */
	field: IImageLocation;

	/** 当前浏览目标的取消信号 */
	signal: AbortSignal;

	/** 仅用于该字段的输出缓冲区 */
	output: Buffer;

	/** 字段完整交付后的通知 */
	resolve: (data: Buffer) => void;

	/** 取消、文件变化或解压失败时的通知 */
	reject: (error: unknown) => void;
}

/** 尚未开始解压的同文件请求，首个批次开始后不再接收新成员 */
const pending = new Map<string, IRangeRequest[]>();

/**
 * 一次解压供同一批可见图片使用，处理到最后一个目标字段即停止
 * @param root 服务端核验过的数据根
 * @param key 压缩日志的相对路径
 * @param requests 已登记在同一文件内的目标区间
 */
async function unpack(root: string, key: string, requests: IRangeRequest[]) {
	const active = new Set(requests);
	const control = new AbortController();
	const cleanup: (() => void)[] = [];
	try {
		for (const request of active) {
			/** 只在同批所有图片都取消后停止解压 */
			const cancel = () => {
				if (active.delete(request)) request.reject(new ImageError(409));
				if (!active.size) control.abort();
			};
			if (request.signal.aborted) cancel();
			else {
				request.signal.addEventListener("abort", cancel, { once: true });
				cleanup.push(() => request.signal.removeEventListener("abort", cancel));
			}
		}

		// 压缩资源的 offset 是逻辑字节位置，不能用作压缩文件的物理偏移
		let position = 0;
		const reader = context(root, new Map(), control.signal);
		for await (const chunk of reader.files.chunks(key)) {
			const end = position + chunk.length;
			for (const request of active) {
				const { offset, length } = request.field;
				if (end <= offset) continue;
				request.output.set(chunk.subarray(Math.max(0, offset - position), offset + length - position), Math.max(0, position - offset));
				if (end >= offset + length) {
					active.delete(request);
					request.resolve(request.output);
				}
			}
			if (!active.size) break;
			position = end;
		}
	} catch {
		// 解压失败时由下方统一拒绝尚未取出的字段，不影响已经完成的请求
	} finally {
		for (const release of cleanup) release();
		for (const request of active) request.reject(new ImageError(409));
	}
}

/**
 * 合并同一事件循环内到达的压缩图片读取，普通日志直接定位字段
 * @param root 会话数据根
 * @param file 根内已核对的会话文件
 * @param field 图片的原始证据
 * @param signal 浏览目标的取消信号
 */
function readField(root: string, file: string, field: IImageLocation, signal: AbortSignal) {
	if (!/\.zst$/i.test(file)) return readBytes(file, signal, field);
	return new Promise<Buffer>((resolve, reject) => {
		const queue = pending.get(file) ?? [];
		queue.push({ field, output: Buffer.allocUnsafe(field.length), signal, resolve, reject });
		if (queue.length > 1) return;
		pending.set(file, queue);
		setImmediate(() => {
			pending.delete(file);
			void unpack(root, field.key, queue);
		});
	});
}

/**
 * 解析只读附件位置，授权根按路径分段匹配，禁止网络路径和跨目录链接
 * @param value 记录内明确声明的本机图片路径
 * @param codex 是否来自 Codex 的图片记录
 * @param roots 服务启动时显式允许的图片目录
 */
function attachment(value: string, codex: boolean, roots: readonly string[]) {
	// VS Code 的 file 资源可能保存完整 URI，也可能只保存带前导斜杠的 Windows 盘符路径
	if (/^file:/i.test(value)) {
		if (!/^file:\/\/\/[^\\/]/i.test(value)) throw new ImageError(403);
		try {
			value = fileURLToPath(value);
		} catch {
			throw new ImageError(403);
		}
	}
	if (process.platform === "win32" && /^\/[a-z]:\//i.test(value)) value = value.slice(1);
	if (!isAbsolute(value) || /^[\\/]{2}|[\0-\x1f]/.test(value) || process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(value)) {
		throw new ImageError(403);
	}
	const path = resolve(value);
	const clipboard = codex && !relative(tmpdir(), dirname(path))
		&& /^codex-clipboard-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.png$/i.test(basename(path));
	const root = clipboard ? tmpdir() : roots.find(dir => {
		const key = relative(dir, path);
		return key && key !== ".." && !key.startsWith(".." + sep) && !isAbsolute(key);
	});
	if (!root) throw new ImageError(403);

	// 与会话文件使用同一套实路径检查，授权目录中的符号链接不能扩大读取范围
	const base = clipboard ? realpathSync(root) : root;
	const expected = resolve(base, relative(root, path));
	const actual = realpathSync(expected);
	if (relative(expected, actual) || /^[\\/]{2}/.test(actual)) throw new ImageError(403);
	return actual;
}

/**
 * 仅解码已登记的 Base64 或内嵌图片，不跟随外部地址
 * @param value 插件指认的完整图片字段
 */
function decode(value: string) {
	const payload = value.replace(/^data:image\/[\w.+-]+;base64,/i, "").replace(/[\t\n\r ]/g, "");
	if (payload.length > Math.ceil(maxBytes / 3) * 4) throw new ImageError(413);
	if (!payload || payload.length % 4 === 1 || !/^[a-z0-9+/]+={0,2}$/i.test(payload)) throw new ImageError(415);
	return Buffer.from(payload, "base64");
}

/**
 * 检查常见浏览器位图的文件签名与像素尺寸，不按日志声明的扩展名发送内容
 * @param bytes 解码后的原图文件
 */
function inspect(bytes: Buffer) {
	if (bytes.length > maxBytes) throw new ImageError(413);

	/**
	 * 统一验证各编码的画布面积
	 * @param type 从文件签名识别的图片子类型
	 * @param width 画布宽度，单位为像素
	 * @param height 画布高度，单位为像素
	 */
	const size = (type: string, width: number, height: number) => {
		if (!width || !height) throw new ImageError(415);
		if (width * height > maxPixels) throw new ImageError(413);
		return "image/" + type;
	};
	if (bytes.length < 10) throw new ImageError(415);

	// PNG 尺寸来自首个 IHDR，GIF 尺寸来自逻辑屏幕描述符
	if (bytes.length >= 33 && bytes.readBigUInt64BE() === 0x89504e470d0a1a0an && bytes.readUInt32BE(8) === 13
		&& bytes.toString("latin1", 12, 16) === "IHDR") {
		return size("png", bytes.readUInt32BE(16), bytes.readUInt32BE(20));
	}
	if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return size("gif", bytes.readUInt16LE(6), bytes.readUInt16LE(8));

	// JPEG 跳过可变长度的元数据段，直到找到帧头
	if (bytes.readUInt16BE() === 0xffd8) {
		for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
			while (bytes[i] === 0xff) i++;
			const marker = bytes[i++]!;
			if (marker === 0xda || marker === 0xd9 || i + 2 > bytes.length) break;
			const length = bytes.readUInt16BE(i);
			if (length < 2 || i + length > bytes.length) break;
			if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
				return size("jpeg", bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3));
			}
			i += length;
		}
	}

	// WebP 的有损、无损和扩展头分别采用不同的画布编码
	if (bytes.length >= 30 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
		switch (bytes.toString("latin1", 12, 16)) {
			case "VP8 ": return size("webp", bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
			case "VP8L": return size("webp", 1 + (bytes.readUInt32LE(21) & 0x3fff), 1 + (bytes.readUInt32LE(21) >> 14 & 0x3fff));
			case "VP8X": return size("webp", 1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
		}
	}
	throw new ImageError(415);
}

/**
 * 按已发布的私有定位回读单张图片，不把完整源文件交给浏览器
 * @param field 快照内核验过的图片字段
 * @param directory 字段所属的会话数据根
 * @param stamps 生成快照时实际读取过的文件版本
 * @param codex 是否允许识别 Codex 剪贴板位置
 * @param roots 额外授权的本机图片目录
 * @param signal 读取期间的取消信号
 */
export async function readImage(field: IImageLocation, directory: string, stamps: ReadonlyMap<string, string>,
	codex: boolean, roots: readonly string[], signal: AbortSignal) {
	if (field.length > (field.source === "file" ? 64 * 1024 : maxBytes * 2)) throw new ImageError(413);
	const root = realpathSync(directory);
	const file = confined(root, field.key);
	if (!stamps.has(file)) throw new ImageError(409);

	// 只核对目标字段，允许会话日志在当前记录之后继续追加
	const data = await readField(root, file, field, signal);
	if (digest(data) !== field.digest) throw new ImageError(409);
	const raw = data.toString("utf8");
	const value: string = JSON.parse(raw.startsWith("\\") ? JSON.parse('"' + raw + '"') : raw);
	const bytes = field.source === "file" ? await readBytes(attachment(value, codex, roots), signal) : decode(value);
	return { bytes, source: field.source, type: inspect(bytes), version: digest(bytes) };
}
