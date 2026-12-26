import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, lstatSync, openSync, readSync, realpathSync, statSync, readdirSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { basename, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createZstdDecompress } from "node:zlib";
import { ContractError, type IDecoderContext, type IResource } from "@agent-insights/sdk";

const maxSize = 256 * 1024 * 1024;
const chunkSize = 128 * 1024;

/** 记录当前阶段实际处理的字节数及用时，读取量包含重复扫描 */
type TReadMetrics = (phase: "read" | "decompress" | "parse", bytes: number, elapsedMs: number) => void;
const metrics = new AsyncLocalStorage<TReadMetrics>();

/**
 * 只在本次任务及其派生调用中采样，避免并发快照互相计时
 * @param observe 每次处理数据后接收阶段、字节数和毫秒耗时
 * @param task 本次读取、解析及发布操作
 */
export function withReadMetrics<T>(observe: TReadMetrics, task: () => T): T {
	return metrics.run(observe, task);
}

/** 单次读取的版本依赖，目录用于检测新分支，数据库包含写前日志 */
export type TStamps = Map<string, string>;

/** 记录本次文本读取的可用证据，供多根上下文按根区分同名文件 */
interface IReadObserver {
	/**
	 * 记录已读取的原始或解压后内容，按块写入临时证据库
	 * @param key 根内相对路径
	 * @param offset 块首的逻辑字节偏移，零基
	 * @param body 当前块的字节
	 */
	chunk(key: string, offset: number, body: Buffer): void;

	/**
	 * 仅允许为已经交给插件的范围提供证据，排除预读但未交付的行
	 * @param key 根内相对路径
	 * @param end 已交付内容的排他结束位置，单位为字节
	 */
	expose(key: string, end: number): void;

	/**
	 * 标注日志最后一行尚未写完
	 * @param key 根内相对路径
	 * @param line 从 1 开始的物理行号
	 */
	partial(key: string, line: number): void;
}

/**
 * 获取文件身份和纳秒精度的版本信息
 * @param path 内核已核准的资源路径
 */
export function stamp(path: string): string {
	const value = statSync(path, { bigint: true, throwIfNoEntry: false });
	return value ? [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":") : "missing";
}

/**
 * 检查依赖的文件或目录元数据是否变化，内容是否相同还需核对入口
 * @param versions 快照读取时记录的依赖
 */
export function changed(versions: TStamps): boolean {
	for (const [path, version] of versions) if (stamp(path) !== version) return true;
	return false;
}

/** 保持单次解析的 SQLite 读事务以及追加日志的完整前缀 */
export class ReadBoundary {
	/** 每个数据库文件仅打开一个只读事务 */
	readonly databases = new Map<string, DatabaseSync>();

	/** 同一日志按每次已读长度保存前缀摘要，防止后续完整回放覆盖较早的采样依据 */
	private readonly prefixes = new Map<string, Map<number, string>>();

	/** 同一文件在多次读取时是否出现不同内容 */
	private conflict = false;

	/** 尚未写完的文件，记录相对路径和从 1 开始的行号 */
	readonly partial = new Map<string, number>();

	/**
	 * 记录已读文件摘要，允许先读首行再完整读取同一物理日志
	 * @param file 已经核准的绝对路径
	 * @param size 本次实际读入的字节数
	 * @param digest 该前缀的内容摘要
	 */
	capture(file: string, size: number, digest: string) {
		const previous = this.prefixes.get(file) ?? new Map<number, string>();
		if (previous.has(size) && previous.get(size) !== digest) this.conflict = true;
		previous.set(size, digest);
		this.prefixes.set(file, previous);
	}

	/**
	 * 验证已读内容，允许在读事务期间写入数据库或在完整日志之后继续追加
	 * @param versions 读取时登记的所有资源版本
	 */
	coherent(versions: TStamps) {
		if (this.conflict) return false;
		for (const [file, initial] of versions) {
			const latest = stamp(file);
			if (initial === latest) continue;
			if (this.databases.has(file) || file.endsWith("-wal") && this.databases.has(file.slice(0, -4))) continue;
			const saved = this.prefixes.get(file);
			if (!saved || latest.split(":").slice(0, 2).join(":") !== initial.split(":").slice(0, 2).join(":")
				|| Number(latest.split(":")[2]) <= Number(initial.split(":")[2])) return false;

			// 在线日志可以继续增长，核验时按块复算已读前缀，不分配与日志等大的缓冲区
			let fd: number | undefined;
			try {
				fd = openSync(file, "r");
				const previous = Buffer.allocUnsafe(chunkSize);
				const hash = createHash("sha256");
				let pos = 0;
				for (const size of [...saved.keys()].sort((a, b) => a - b)) {
					while (pos < size) {
						const count = readSync(fd, previous, 0, Math.min(previous.length, size - pos), pos);
						if (!count) return false;
						hash.update(previous.subarray(0, count));
						pos += count;
					}
					if (hash.copy().digest("hex") !== saved.get(size)) return false;
				}
			} catch {
				return false;
			} finally {
				if (fd !== undefined) closeSync(fd);
			}
		}
		return true;
	}

	/** 结束所有读事务，避免持续占用活跃会话的写前日志 */
	close() {
		for (const db of this.databases.values()) db.close();
		this.databases.clear();
	}
}

/**
 * 将插件访问限制在指定数据根，拒绝绝对路径、父目录和链接穿越
 * @param root 规范化的数据根目录
 * @param key SDK 的相对资源键
 */
export function confined(root: string, key: string): string {
	if (isAbsolute(key) || key.includes("\0") || key.split(/[\\/]/).some(p => p === ".." || p.includes(":"))) throw new Error("无效资源键");
	const target = resolve(root, key);
	const real = realpathSync(target);
	const rel = relative(root, real);
	if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || relative(real, target) !== "") throw new Error("资源越界");
	return real;
}

/**
 * 为已读且未变化的文本证据生成 VS Code 定位，拒绝压缩流、数据库和网络路径
 * @param root 当前入口的来源根目录
 * @param versions 对应快照的读取记录
 * @param key 插件随证据保存的相对路径
 * @param line 从 1 开始的物理行
 */
export function editorLocation(root: string, versions: TStamps, key: string, line = 1): string | undefined {
	if (!/\.(?:jsonl?|log|txt|ndjson)$/i.test(key) || !Number.isSafeInteger(line) || line < 1) return;
	const path = confined(realpathSync(root), key);
	if (!versions.has(path) || versions.get(path) !== stamp(path) || !statSync(path).isFile()) return;
	const file = path.replaceAll("\\", "/");
	if (file.startsWith("//") || /[\u0000-\u001f]/.test(file)) return;
	const uri = file.split("/").map((s, i) => !i && /^[a-z]:$/i.test(s) ? s : encodeURIComponent(s)).join("/");
	return "vscode://file" + (uri.startsWith("/") ? "" : "/") + uri + ":" + line + ":1";
}

/**
 * 按 RFC 8878 第 3.1 节的帧和块边界喂给原生解码器，识别串接帧与残缺尾块
 * @param read 从已核对的物理文件中继续读取指定数量的字节
 * @param size 本次读取版本的物理文件大小
 * @param signal 解压块之间检查的取消信号
 */
async function* decompress(read: (length: number) => Buffer, size: number, signal: AbortSignal) {
	const observe = metrics.getStore();
	const invalid = () => new ContractError("source.format", { format: "zstd" });
	let remaining = size;

	/**
	 * 帧头与块头声明的字节必须完整，原生流结束本身不能证明已读到末块
	 * @param length 该字段占用的字节数
	 */
	function take(length: number) {
		if (length > remaining) throw invalid();
		remaining -= length;
		return read(length);
	}

	if (!remaining) throw invalid();
	while (remaining) {
		const magic = take(4);
		const tag = magic.readUInt32LE();
		if (tag >= 0x184d2a50 && tag <= 0x184d2a5f) {
			// 可跳过帧仅包含附加数据，分块消费以保持物理读取上限和取消响应
			for (let skip = take(4).readUInt32LE(); skip > 0; skip -= chunkSize) {
				take(Math.min(skip, chunkSize));
				await setImmediate();
				signal.throwIfAborted();
			}
			continue;
		}
		if (tag !== 0xfd2fb528) throw invalid();
		const descriptor = take(1);
		const flags = descriptor[0]!;
		const single = !!(flags & 32);
		const dictionary = [0, 1, 2, 4][flags & 3]!;
		const content = [single ? 1 : 0, 2, 4, 8][flags >>> 6]!;
		const extra = take((single ? 0 : 1) + dictionary + content);
		const header = Buffer.concat([magic, descriptor, extra]);
		const decoder = createZstdDecompress({ chunkSize });
		let rejectBlock: ((error: Error) => void) | undefined;
		const output: Buffer[] = [];
		decoder.on("data", chunk => output.push(chunk));
		decoder.on("error", () => rejectBlock?.(invalid()));
		try {
			// 每次至多交付一个压缩块。调用方取走解压结果后才读取下一块
			let first = true;
			while (true) {
				signal.throwIfAborted();
				const block = take(3);
				const field = block.readUIntLE(0, 3);
				const last = !!(field & 1);
				const type = (field >>> 1) & 3;
				const length = field >>> 3;
				if (type === 3 || length > chunkSize) throw invalid();
				const payload = take(type === 1 ? 1 : length);
				const parts = first ? [header, block, payload] : [block, payload];
				if (last && flags & 4) parts.push(take(4));
				const bytes = Buffer.concat(parts);
				first = false;
				const start = performance.now();
				await new Promise<void>((resolve, reject) => {
					rejectBlock = reject;
					const done = (error?: Error | null) => error ? reject(invalid()) : resolve();
					if (last) decoder.end(bytes, done);
					else decoder.write(bytes, done);
				});
				observe?.("decompress", output.reduce((n, b) => n + b.length, 0), performance.now() - start);
				signal.throwIfAborted();
				yield* output;
				output.length = 0;
				if (last) break;
			}
		} finally {
			decoder.destroy();
		}
	}
}

/**
 * 在源文件首次登记的字节边界内逐块读取，限制解压量并随时释放提前退出的文件句柄
 * @param file 已通过根目录检查的本地文件
 * @param version 本次任务首次访问时记录的版本
 * @param signal 父任务的取消信号
 * @param boundary 维护追加日志一致性的读取边界
 * @param compressed 是否自动解压 Zstd
 * @param limit 调用方指定的最大交付字节数
 */
async function* segments(file: string, version: string, signal: AbortSignal, boundary: ReadBoundary | undefined,
	compressed: boolean, limit?: number) {
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new ContractError("resource.limit");
	const size = Number(version.split(":")[2]);
	const physical = compressed ? size : Math.min(limit ?? size, size);
	const current = statSync(file, { throwIfNoEntry: false });
	if (!Number.isSafeInteger(size) || !current || current.size < size) throw new ContractError("source.changed");
	if (!current.isFile()) throw new ContractError("resource.read");
	if (physical > maxSize) throw new ContractError("resource.limit");
	if (limit === 0) return;
	const observe = metrics.getStore();
	const hash = boundary && /\.(?:jsonl|log|ndjson)$/i.test(file) ? createHash("sha256") : undefined;
	const fd = openSync(file, "r");
	let position = 0;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		closeSync(fd);
	};
	signal.addEventListener("abort", close, { once: true });

	/**
	 * 短读时继续补足当前块，文件缩短不作为正常结束处理
	 * @param length 当前块的物理字节数
	 */
	function read(length: number) {
		signal.throwIfAborted();
		const start = performance.now();
		const body = Buffer.allocUnsafe(length);
		for (let filled = 0; filled < length;) {
			const count = readSync(fd, body, filled, length - filled, position);
			if (!count) throw new ContractError("source.changed");
			filled += count;
			position += count;
		}
		observe?.("read", length, performance.now() - start);
		signal.throwIfAborted();
		hash?.update(body);
		return body;
	}

	try {
		if (compressed) {
			let logical = 0;
			for await (const output of decompress(read, physical, signal)) {
				logical += output.length;
				if (logical > maxSize) throw new ContractError("resource.limit");
				if (limit !== undefined && logical >= limit) {
					yield output.subarray(0, output.length - (logical - limit));
					return;
				}
				yield output;
			}
		} else {
			while (position < physical) {
				// 让 Worker 在相邻文件块之间处理父进程的取消消息
				if (position) await setImmediate();
				yield read(Math.min(chunkSize, physical - position));
			}
		}
	} finally {
		signal.removeEventListener("abort", close);
		close();
		if (hash) boundary!.capture(file, position, hash.digest("hex"));
	}
}

/**
 * 创建只读插件服务，按需登记底层资源的读取版本
 * @param directory 配置的数据根目录
 * @param versions 归属于本次解析的依赖集合
 * @param signal 取消信号
 * @param boundary 快照构建期间共享的只读边界，目录预览不保留事务
 * @param observer 按数据根登记插件实际读取的文本及未写完的日志
 */
export function context(directory: string, versions: TStamps = new Map(), signal = new AbortController().signal,
	boundary?: ReadBoundary, observer?: IReadObserver): IDecoderContext {
	const root = realpathSync(directory);
	let sequence = 0;

	/**
	 * 标记首次访问的版本，缺失的可选文件也参与失效检查
	 * @param key 相对路径
	 */
	function track(key: string): string {
		signal.throwIfAborted();
		try {
			// 授权通过后才写入依赖，避免被拒绝的链接在后续版本检查中持续访问根外资源
			const path = confined(root, key);
			if (!versions.has(path)) versions.set(path, stamp(path));
			return path;
		} catch (error) {
			// 可选文件尚不存在时只追踪第一个缺失的路径段，遇到链接即停止
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				let path = root;
				for (const part of key.split(/[\\/]/)) {
					path = join(path, part);
					const entry = lstatSync(path, { throwIfNoEntry: false });
					if (entry?.isSymbolicLink()) break;
					if (!entry) {
						if (!versions.has(path)) versions.set(path, "missing");
						break;
					}
				}
			}
			throw error;
		}
	}

	/**
	 * 按物理块取出内容，记录可验证的字节前缀，按行模式仅在交付行时开放证据
	 * @param key 文件相对路径
	 * @param limit 最多交付的逻辑字节数
	 * @param raw 是否读取原始字节并跳过解压
	 * @param lines 是否只随 JSONL 交付推进已读范围
	 */
	async function* chunks(key: string, limit?: number, raw = false, lines = false) {
		const path = track(key);
		const zstd = /\.zst$/i.test(key);
		const trackText = raw && zstd ? undefined : observer;
		let offset = 0;
		for await (const body of segments(path, versions.get(path)!, signal, boundary, zstd && !raw, limit)) {
			trackText?.chunk(key, offset, body);
			offset += body.length;
			if (!lines) trackText?.expose(key, offset);
			yield body;
		}
		if (!offset) trackText?.expose(key, 0);
	}

	/**
	 * 显式读取原始字节时保留原有的整段返回契约
	 * @param key 相对路径
	 * @param limit 限制的字节数
	 */
	async function bytes(key: string, limit?: number): Promise<Buffer> {
		const parts: Buffer[] = [];
		for await (const block of chunks(key, limit, true)) parts.push(block);
		return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
	}

	/**
	 * 读取文本，压缩文件的偏移按解压后的内容计算
	 * @param key 相对路径
	 * @param limit 返回文本的最大字节数
	 */
	async function text(key: string, limit?: number): Promise<string> {
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		let result = "";
		let size = 0;
		try {
			for await (const block of chunks(key, limit)) {
				size += block.length;
				result += decoder.decode(block, { stream: true });
			}
			// 前缀可以刚好截到一个多字节字符中途，不生成替代字符
			return limit === size ? result : result + decoder.decode();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
				throw new ContractError("source.format", { format: "utf8" });
			}
			throw error;
		}
	}

	/**
	 * 从不含通配符的路径前缀开始遍历，避免扫描无关目录
	 * @param pattern 使用正斜线分段的通配路径
	 */
	async function* glob(pattern: string): AsyncGenerator<IResource> {
		const parts = pattern.replaceAll("\\", "/").split("/");
		if (parts.some(p => !p || p === ".." || p.includes(":"))) throw new Error("无效匹配路径");
		const seen = new Set<string>();

		/**
		 * 跟随匹配的目录段枚举，始终跳过目录链接
		 * @param base 相对目录
		 * @param i 当前模式段
		 */
		function* walk(base: string, i: number): Generator<IResource> {
			const part = parts[i];
			if (!part) return;
			const last = i === parts.length - 1;

			// 固定目录仅依赖目标路径，避免根目录的临时文件触发整份会话的复查
			if (!last && /^[\w-]+$/.test(part)) {
				signal.throwIfAborted();
				const path = join(confined(root, base), part);
				const child = lstatSync(path, { throwIfNoEntry: false });
				if (child?.isDirectory() && !child.isSymbolicLink()) {
					yield* walk(base ? base + "/" + part : part, i + 1);
				} else if (!child) {
					// 缺失的子代理目录可能稍后出现，保留首次观察到的缺失状态
					if (!versions.has(path)) versions.set(path, "missing");
				} else {
					// 不跟随链接，只检查父目录中是否发生替换
					track(base);
				}
				return;
			}

			// 通配段仍需观察目录，以发现新出现的候选分支
			const absolute = track(base);
			if (part === "**" && !last) yield* walk(base, i + 1);
			for (const child of readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
				signal.throwIfAborted();
				if (child.isSymbolicLink() || (part !== "**" && !matchesGlob(child.name, part))) continue;
				const key = base ? base + "/" + child.name : child.name;
				if (child.isDirectory() && (!last || part === "**")) {
					yield* walk(key, part === "**" ? i : i + 1);
				} else if (last && child.isFile() && !seen.has(key)) {
					const s = statSync(join(absolute, child.name), { throwIfNoEntry: false });
					if (!s) continue;
					seen.add(key);
					yield { key, name: basename(key), size: s.size, mtime: s.mtimeMs };
				}
			}
		}
		yield* walk("", 0);
	}

	return {
		files: {
			bytes, text, glob, chunks: (key, limit) => chunks(key, limit),

			/**
			 * 核对所选入口的文件是否仍在可访问范围
			 * @param entry 目录发现时登记的入口
			 */
			async resolve(entry) {
				if (!entry.resource) throw new Error("入口未指定文件");
				track(entry.resource);
				return entry.resource;
			},
		},
		sqlite: {
			/**
			 * 复用本次快照的数据库事务，只提供只读查询能力
			 * @param key 数据库的相对路径
			 * @param sql 只读查询语句
			 * @param params 绑定值
			 */
			async openReadonly(key, sql, params = []) {
				if (!/^\s*(?:select|with)\b/i.test(sql)) throw new Error("仅允许读取查询");
				const path = track(key);
				if (!versions.has(path + "-wal")) versions.set(path + "-wal", stamp(path + "-wal"));
				const opened = boundary?.databases.get(path);
				const db = opened ?? new DatabaseSync(path, { readOnly: true, allowExtension: false });
				try {
					if (!opened) {
						db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
						boundary?.databases.set(path, db);
					}
					return db.prepare(sql).all(...params);
				} finally {
					if (!boundary?.databases.has(path)) db.close();
				}
			},
		},
		signal,
		json: async key => {
			const data = await text(key);
			const start = performance.now();
			try {
				return JSON.parse(data);
			} catch {
				throw new ContractError("source.format", { format: "json" });
			} finally {
				metrics.getStore()?.("parse", Buffer.byteLength(data), performance.now() - start);
			}
		},

		/**
		 * 按物理行拆分日志并跟踪解压后的字节偏移
		 * @param path 原始文件的相对路径
		 */
		async *jsonl(path) {
			const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
			const observe = metrics.getStore();
			const parts: Buffer[] = [];
			let pending = 0;
			let offset = 0;
			let line = 0;

			/**
			 * 拼接跨块的当前行，保留完整 UTF-8 字节偏移并按物理行判定残缺尾行
			 * @param data 当前行的最后一个片段
			 * @param terminated 是否以换行结束
			 */
			function parse(data: Buffer, terminated: boolean) {
				const started = performance.now();
				const size = pending + data.length;
				let body = data;
				if (parts.length) {
					if (data.length) parts.push(data);
					body = parts.length === 1 ? parts[0]! : Buffer.concat(parts, size);
					pending = 0;
					parts.length = 0;
				}
				const start = offset;
				offset += size;
				line++;
				observer?.expose(path, offset);
				const end = terminated ? size - (body[size - 2] === 13 ? 2 : 1) : size;
				let format = "utf8";
				try {
					const raw = decoder.decode(body.subarray(0, end));
					if (!raw.trim()) return;
					format = "jsonl";
					const value = JSON.parse(raw);
					return { value, ref: { path, line, offset: start, raw }, endOffset: offset };
				} catch {
					// 首行和中间行出错必须报告失败，只对未换行的残缺尾行返回明确诊断
					if (boundary && !terminated && line > 1) {
						if (observer) observer.partial(path, line);
						else boundary.partial.set(path, line);
						return;
					}
					throw new ContractError("source.format", { format, line });
				} finally {
					observe?.("parse", size, performance.now() - started);
				}
			}

			for await (const block of chunks(path, undefined, false, true)) {
				let cursor = 0;
				while (cursor < block.length) {
					signal.throwIfAborted();
					const next = block.indexOf(10, cursor);
					if (next < 0) {
						parts.push(block.subarray(cursor));
						pending += block.length - cursor;
						break;
					}
					const record = parse(block.subarray(cursor, next + 1), true);
					if (record) yield record;
					cursor = next + 1;
				}
			}
			if (pending) {
				signal.throwIfAborted();
				const record = parse(Buffer.alloc(0), false);
				if (record) yield record;
			}
		},
		session: { fromFile: file => ({
			id: file.key, title: file.name, updatedAt: file.mtime, entries: [{ id: file.key, resource: file.key }],
		}) },
		events: { message: m => ({ entities: [{
			type: "event", id: JSON.stringify([m.evidence.path, m.evidence.line, m.evidence.block, m.evidence.pointer]),
			sequence: sequence++, title: m.role, kind: "message." + m.role, start: m.time, text: m.text, evidence: [m.evidence],
		}] }) },
	};
}
