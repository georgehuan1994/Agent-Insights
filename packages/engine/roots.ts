import { evidenceAt } from "./evidence-pointer.js";
import { locateImage, type TImageIndex } from "./images.js";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContractError, type IEvidenceRefV2, type IMessageV2, type IPluginContextV2, type IPluginRoot, type IPluginV2,
	type ITraceBatchV2 } from "@agent-insights/sdk";
import { context, ReadBoundary, type TStamps } from "./resources.js";

/** 已经由本次读取服务提供的资源，按逻辑根和相对路径分区 */
interface IReadResource {
	/** 宿主绑定的版本，不能由来源自行指定 */
	version: string;

	/** 当前读取任务中唯一的资源序号 */
	slot: number;

	/** 已经存入临时证据库的字节数，可能包含预读内容 */
	buffered: number;

	/** 已交付的原始或解压后字节数，未解压的压缩流与数据库仅能定位文件 */
	delivered?: number;

	/** 所有物理行首的零基字节偏移，包含空白行 */
	lines: number[];
}

/** 用独立临时数据库留存跨批次的原始材料，关闭时由 SQLite 清除 */
function evidenceStore() {
	const db = new DatabaseSync("");
	db.exec("PRAGMA journal_mode=OFF; PRAGMA cache_size=-2048; BEGIN;" +
		"CREATE TABLE parts(file INTEGER, start INTEGER, body BLOB, PRIMARY KEY(file, start)) WITHOUT ROWID");
	const insert = db.prepare("INSERT INTO parts VALUES(?,?,?)");
	const range = db.prepare("SELECT start, body FROM parts WHERE file=? AND start >= " +
		"(SELECT max(start) FROM parts WHERE file=? AND start<=?) AND start<? ORDER BY start");
	let recent: {
		/** 块所属的资源序号 */
		slot: number;

		/** 原始内容中本块的字节起点 */
		start: number;

		/** 独立于插件可变缓冲区的只读副本 */
		body: Buffer;
	} | undefined;
	let parsed: {
		/** 目录内独立的资源序号 */
		slot: number;

		/** 本条 JSON 的起始字节 */
		start: number;

		/** 解析时的交付边界，不含该字节 */
		end: number;

		/** 同一物理记录的只读解析结果，绝不传给插件 */
		value: unknown;
	} | undefined;
	return {
		/**
		 * 同一物理日志可以多次采样或从头扫描，仅读入前缀之外的新字节
		 * @param source 已经保留的材料范围
		 * @param offset 当前逻辑块的字节起点
		 * @param body 本次解压后交付的内容块
		 */
		append(source: IReadResource, offset: number, body: Buffer) {
			if (offset + body.length <= source.buffered) return;
			const chunk = body.subarray(source.buffered - offset);
			insert.run(source.slot, source.buffered, chunk);
			recent = { slot: source.slot, start: source.buffered, body: Buffer.from(chunk) };
			for (let p = chunk.indexOf(10); p >= 0; p = chunk.indexOf(10, p + 1)) {
				source.lines.push(source.buffered + p + 1);
			}
			source.buffered += chunk.length;
		},
		/**
		 * 只在需要核对 JSON Pointer 时按字节取回目标记录
		 * @param source 必须来自本次打开的授权根
		 * @param start 起点，单位为字节
		 * @param end 排他结束位置，单位为字节
		 */
		read(source: IReadResource, start: number, end: number) {
			// 同一批内相邻记录通常都在当前块内，避免每个指针重复从 SQLite 复制整块
			if (recent && recent.slot === source.slot && recent.start <= start && recent.start + recent.body.length >= end) {
				return recent.body.toString("utf8", start - recent.start, end - recent.start);
			}
			const result = Buffer.alloc(end - start);
			for (const row of range.iterate(source.slot, source.slot, start, end)) {
				const pos = Number(row.start);
				const chunk = row.body as Uint8Array;
				recent = { slot: source.slot, start: pos, body: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) };
				result.set(chunk.subarray(Math.max(0, start - pos), end - pos), Math.max(0, pos - start));
			}
			return result.toString("utf8");
		},
		/**
		 * 多条证据经常指向同一快照文档，只保留最近一次解析且不跨交付边界复用
		 * @param source 已读取的物理资源
		 * @param start 原始字节起点
		 * @param end 原始字节开区间终点
		 */
		document(source: IReadResource, start: number, end: number): unknown {
			if (parsed?.slot !== source.slot || parsed.start !== start || parsed.end !== end) {
				parsed = { slot: source.slot, start, end, value: JSON.parse(this.read(source, start, end)) };
			}
			return parsed.value;
		},
		close: () => { parsed = undefined; db.close(); },
	};
}

/**
 * 校验证据坐标落在实际读入的字节范围，防止用当前记录之外的内容充当证据
 * @param source 本次读取保留的原始材料
 * @param ref 插件提交的证据
 * @param store 任务私有的已读内容，未读取文本时不创建
 */
function checkLocation(source: IReadResource, ref: IEvidenceRefV2, store?: ReturnType<typeof evidenceStore>) {
	const { line, offset, pointer } = ref;
	if (line === undefined && offset === undefined && pointer === undefined) return;
	const { delivered } = source;
	if (delivered === undefined) throw new ContractError("evidence.location");
	if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset >= delivered)) {
		throw new ContractError("evidence.offset");
	}

	// 只依据原文计算边界，不信任可能经过插件裁剪、遮盖或重新编码的 raw
	let start = offset ?? 0;
	let end = delivered;
	if (line !== undefined) {
		const begin = source.lines[line - 1];
		if (begin === undefined || begin >= delivered) throw new ContractError("evidence.line");
		start = begin;
		end = Math.min(source.lines[line] ?? delivered, delivered);
		if (offset !== undefined && offset !== start) throw new ContractError("evidence.offset");
	}

	// JSON Pointer 必须能在选中的记录内逐级解析，不能通过对象原型访问未记录的值
	if (pointer !== undefined) {
		let value: unknown;
		try {
			if (!store) throw new ContractError("evidence.location");
			value = store.document(source, start, end);
		} catch {
			throw new ContractError("evidence.pointer");
		}
		if (evidenceAt(value, pointer) === undefined) throw new ContractError("evidence.pointer");
	}
}

/**
 * 识别可读取的目录，仅将宿主授权的路径用于本机访问
 * @param path 配置中的数据根，省略表示未授权
 */
export function rootDirectory(path?: string) {
	if (!path) return;
	try {
		if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) return realpathSync(path);
	} catch {
		// 路径与系统错误包含本机信息，交给调用方按必需性生成安全的诊断
	}
}

/**
 * 为一次 API 2 调用创建共享版本边界，缺失的可选根不授予任何读权限
 * @param plugin 已校验的插件声明
 * @param root 主数据目录，对应默认根 default
 * @param roots 宿主额外授权的逻辑根与本机路径
 * @param signal 父任务取消信号
 * @param stamps 从实际访问的绝对路径到首次读取版本的内部映射
 * @param fallbackRoot 宿主明确允许独立使用的已授权根，保留自身别名和证据归属
 */
export function createContextV2(plugin: IPluginV2, root: string, roots: Record<string, string>, signal: AbortSignal, stamps: TStamps = new Map(), fallbackRoot?: string) {
	signal.throwIfAborted();
	const declarations = plugin.roots ?? [];
	if (Object.keys(roots).some(id => !declarations.some(declared => declared.id === id))) throw new ContractError("root.undeclared");
	const primary = rootDirectory(root);
	if (!primary && !fallbackRoot) throw new ContractError("root.required", { root: "default" });

	// 授权来自宿主绑定记录，插件声明用途不能自行获得目录权限
	const paths = new Map<string, string>();
	const missing: string[] = [];
	if (primary) paths.set("default", primary);
	else missing.push("default");
	for (const { id, required } of declarations) {
		const path = rootDirectory(Object.hasOwn(roots, id) ? roots[id] : undefined);
		if (path) paths.set(id, path);
		else if (required) throw new ContractError("root.required", { root: id });
		else missing.push(id);
	}

	// 可独立读取的命名根仍使用自己的别名，不冒充缺失的默认根
	const activeRoot = primary ? "default" : fallbackRoot;
	if (!activeRoot || !paths.has(activeRoot)) throw new ContractError("root.required", { root: "default" });
	const boundary = new ReadBoundary();
	const partial: IEvidenceRefV2[] = [];
	const controls = new AbortController();
	const active = AbortSignal.any([signal, controls.signal]);
	const resources = new Map<string, IReadResource>();
	const images: TImageIndex = new Map();
	let store: ReturnType<typeof evidenceStore> | undefined;
	let sequence = 0;

	/**
	 * 同一组已读证据可由不同角色引用，发布前逐项复核
	 * @param ref 带根与版本的证据
	 */
	function validateEvidence(ref: IEvidenceRefV2) {
		active.throwIfAborted();
		if (!paths.has(ref.root)) throw new ContractError("evidence.root");
		const resource = resources.get(ref.root + ":" + ref.path);
		if (!resource) throw new ContractError("evidence.unread");
		if (resource.version !== ref.resourceVersion) throw new ContractError("evidence.version");
		checkLocation(resource, ref, store);
	}

	/**
	 * 纯消息来源共享全入口序号，身份仅取原位置，不受打开顺序或语言影响
	 * @param input 插件提取的消息与原始定位
	 */
	function message(input: IMessageV2): ITraceBatchV2 {
		active.throwIfAborted();
		const { role, evidence, text, time } = input;
		const origin = [evidence.root, evidence.path];
		const stream = JSON.stringify(origin);
		return { entities: [{
			id: JSON.stringify([...origin, evidence.line, evidence.offset, evidence.block, evidence.pointer]),
			type: "event", kind: "message." + role, sequence: sequence++, text, ...(time === undefined ? {} : { start: time }),
			message: { speaker: role, stage: input.stage ?? "unknown" }, evidence: [evidence],
			scope: input.scope ?? { stream, segment: stream, history: "current" },
		}] };
	}

	/**
	 * 只向插件暴露指定根中的只读服务，所有访问沿用现有路径、资源上限和事务检查
	 * @param id 已授权的根别名
	 * @param path 规范化后的本机目录
	 */
	function bind(id: string, path: string): IPluginRoot {
		/**
		 * 为当前根已读资源生成不含本机路径的版本标记
		 * @param key 根内相对路径
		 */
		function record(key: string): IReadResource {
			const name = id + ":" + key;
			const previous = resources.get(name);
			if (previous) return previous;
			const file = resolve(path, key);
			const version = createHash("sha256").update(JSON.stringify([id, key, stamps.get(file), stamps.get(file + "-wal")])).digest("hex");
			const source = { version, slot: resources.size, buffered: 0, lines: [0] };
			resources.set(name, source);
			return source;
		}

		/**
		 * 获取该根中实际读过的资源证据，拒绝仅枚举但未读取的文件
		 * @param key 根内相对路径
		 */
		function evidence(key: string): IEvidenceRefV2 {
			active.throwIfAborted();
			const source = resources.get(id + ":" + key);
			if (!source) throw new ContractError("evidence.unread");
			return { root: id, path: key, resourceVersion: source.version };
		}

		// 同一根内的日志可能被预读、回放多次，每个资源只保留一个未完成末行诊断
		const incomplete = new Set<string>();
		const local = context(path, stamps, active, boundary, {
			chunk: (key, offset, body) => {
				store ??= evidenceStore();
				store.append(record(key), offset, body);
			},
			expose: (key, end) => {
				const source = record(key);
				source.delivered = Math.max(source.delivered ?? 0, end);
			},
			partial: (key, line) => {
				if (incomplete.has(key)) return;
				incomplete.add(key);
				partial.push({ ...evidence(key), line });
			},
		});

		/**
		 * 强制使用根内规范键，拒绝可能跨平台改变指向的别名
		 * @param key 资源键或匹配模式
		 * @param limit 可选的非负读取字节上限
		 */
		function check(key: string, limit?: number) {
			active.throwIfAborted();
			if (typeof key !== "string" || /[\\:\0]/.test(key) || key.split("/").some(part => !part || part === "." || part === "..")) {
				throw new ContractError("resource.path");
			}
			if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new ContractError("resource.limit");
		}

		/**
		 * 保护异步资源错误边界，不向上层透传带绝对路径的系统报错
		 * @param read 受限读取动作
		 */
		async function access<T>(read: () => Promise<T>): Promise<T> {
			try {
				const result = await read();
				active.throwIfAborted();
				return result;
			} catch (error) {
				active.throwIfAborted();
				if (error instanceof ContractError) throw error;
				throw new ContractError("resource.read", { root: id });
			}
		}

		/**
		 * 同步传递提前退出和取消，避免插件中途停止枚举时遗留底层迭代器
		 * @param source 当前根的资源或日志枚举
		 */
		async function* iterate<T>(source: AsyncIterable<T>) {
			const items = source[Symbol.asyncIterator]();
			try {
				while (true) {
					active.throwIfAborted();
					const next = await access(() => items.next());
					if (next.done) return;
					yield next.value;
				}
			} finally {
				await items.return?.();
			}
		}

		return {
			evidence,
			/**
			 * 在已交付的物理记录内查找图片字段，不接受插件提供的额外文件或原文
			 * @param entity 展示图片的活动标识
			 * @param ref 此根内的原始证据
			 * @param value 未经过展示转换的图片字段
			 * @param source 本机附件标记，其他情况均按内嵌图片处理
			 */
			image(entity, ref, value, source) {
				active.throwIfAborted();
				const resource = resources.get(id + ":" + ref.path);
				if (!resource?.delivered || !store) return;

				// 单文件 JSON 可跨行，JSONL 和协议日志只核对指定物理行
				const start = ref.line === undefined ? 0 : resource.lines[ref.line - 1];
				if (start === undefined || start >= resource.delivered) return;
				const end = ref.line === undefined ? resource.delivered
					: Math.min(resource.delivered, resource.lines[ref.line] ?? resource.delivered);
				const list = images.get(entity) ?? [];
				const image = value ? locateImage(id, ref.path, start, store.read(resource, start, end), value, source) : null;
				list.push(image);
				images.set(entity, list);
			},
			files: {
				/**
				 * 在绑定根内枚举文件并保留目录依赖
				 * @param pattern 根内相对匹配模式
				 */
				async *glob(pattern) {
					check(pattern);
					yield* iterate(local.files.glob(pattern));
				},
				text: async (key, limit) => {
					check(key, limit);
					return access(() => local.files.text(key, limit));
				},
				bytes: async (key, limit) => {
					check(key, limit);
					const bytes = await access(() => local.files.bytes(key, limit));
					record(key);
					return bytes;
				},
				/**
				 * 按需读取当前根内的内容块，提前退出时同步关闭底层读取器
				 * @param key 当前根中的文件相对路径
				 * @param limit 解压后允许交付的最大字节数
				 */
				async *chunks(key, limit) {
					check(key, limit);
					yield* iterate(local.files.chunks(key, limit));
				},
				resolve: async entry => {
					check(entry.resource ?? "");
					if ("root" in entry && entry.root !== undefined && entry.root !== id) throw new ContractError("resource.root");
					return access(() => local.files.resolve(entry));
				},
			},
			sqlite: {
				openReadonly: async (key, sql, params) => {
					check(key);
					const rows = await access(() => local.sqlite.openReadonly(key, sql, params));
					record(key);
					return rows;
				},
			},
			json: async key => {
				check(key);
				return access(() => local.json(key));
			},
			/**
			 * 将每条 JSONL 原始定位绑定到本次读取的根和版本
			 * @param key 根内 JSONL 相对路径
			 */
			async *jsonl(key) {
				check(key);
				for await (const { value, ref, endOffset } of iterate(local.jsonl(key))) {
					const { line, offset, raw } = ref;
					yield { value, endOffset, ref: { ...evidence(key), line: line!, offset: offset!, raw: raw! } };
				}
			},
			session: {
				fromFile: file => {
					const entry = id === "default" ? file.key : id + ":" + file.key;
					return {
						id: entry, label: { raw: file.name }, updatedAt: file.mtime,
						entries: [{ id: entry, root: id, resource: file.key }],
					};
				},
			},
			events: { message },
		};
	}

	const bindings = new Map([...paths].map(([id, path]) => [id, bind(id, path)]));
	const ctx: IPluginContextV2 = {
		...bindings.get(activeRoot)!, signal: active,
		root: id => {
			active.throwIfAborted();
			if (!bindings.has(id) && !missing.includes(id)) throw new ContractError("root.undeclared");
			return bindings.get(id);
		},
	};
	return {
		ctx, stamps, partial, missing, validateEvidence, images,
		coherent: () => {
			active.throwIfAborted();
			return boundary.coherent(stamps);
		},
		close: () => {
			controls.abort();
			boundary.close();
			store?.close();
			store = undefined;
			resources.clear();
		},
	};
}
