import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { ContractError, type IEvidenceRefV2, type IMessageV2, type IPluginContextV2, type IPluginRoot, type IPluginV2,
	type ITraceBatchV2 } from "@agent-insights/sdk";
import { context, ReadBoundary, type TStamps } from "./resources.js";

/** 已经由本次读取服务提供的资源，按逻辑根和相对路径分区 */
interface IReadResource {
	/** 宿主绑定的版本，不能由来源自行指定 */
	version: string;

	/** 已交付的原始或解压后字节，数据库和未解压的压缩流只可定位文件 */
	body?: Buffer;

	/** 按需建立的物理行首偏移，包含空白行，单位为字节 */
	lines?: number[];
}

/**
 * 校验证据坐标落在实际读入的字节范围，防止用当前记录之外的内容充当证据
 * @param source 本次读取保留的原始材料
 * @param ref 插件提交的证据
 */
function checkLocation(source: IReadResource, ref: IEvidenceRefV2) {
	const { line, offset, pointer } = ref;
	if (line === undefined && offset === undefined && pointer === undefined) return;
	const { body } = source;
	if (!body) throw new ContractError("evidence.location");
	if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset >= body.length)) {
		throw new ContractError("evidence.offset");
	}

	// 只依据原文计算边界，不信任可能经过插件裁剪、遮盖或重新编码的 raw
	let start = offset ?? 0;
	let end = body.length;
	if (line !== undefined) {
		if (!source.lines) {
			const lines: number[] = [];
			let pos = 0;
			while (pos < body.length) {
				lines.push(pos);
				const next = body.indexOf(10, pos);
				if (next < 0) break;
				pos = next + 1;
			}
			source.lines = lines;
		}
		const begin = source.lines[line - 1];
		if (begin === undefined) throw new ContractError("evidence.line");
		start = begin;
		end = source.lines[line] ?? body.length;
		if (offset !== undefined && offset !== start) throw new ContractError("evidence.offset");
	}

	// JSON Pointer 必须能在选中的记录内逐级解析，不能通过对象原型访问未记录的值
	if (pointer !== undefined) {
		let value: unknown;
		try {
			value = JSON.parse(body.toString("utf8", start, end));
		} catch {
			throw new ContractError("evidence.pointer");
		}
		if (pointer === "") return;
		if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) throw new ContractError("evidence.pointer");
		for (const token of pointer.slice(1).split("/")) {
			const field = token.replaceAll("~1", "/").replaceAll("~0", "~");
			if (!value || typeof value !== "object" || !Object.hasOwn(value, field)
				|| Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(field)) throw new ContractError("evidence.pointer");
			value = (value as Record<string, unknown>)[field];
		}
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
 */
export function createContextV2(plugin: IPluginV2, root: string, roots: Record<string, string>, signal: AbortSignal, stamps: TStamps = new Map()) {
	signal.throwIfAborted();
	const declarations = plugin.roots ?? [];
	if (Object.keys(roots).some(id => !declarations.some(declared => declared.id === id))) throw new ContractError("root.undeclared");
	const primary = rootDirectory(root);
	if (!primary) throw new ContractError("root.required", { root: "default" });

	// 授权来自宿主绑定记录，插件声明用途不能自行获得目录权限
	const paths = new Map([["default", primary]]);
	const missing: string[] = [];
	for (const { id, required } of declarations) {
		const path = rootDirectory(Object.hasOwn(roots, id) ? roots[id] : undefined);
		if (path) paths.set(id, path);
		else if (required) throw new ContractError("root.required", { root: id });
		else missing.push(id);
	}

	const boundary = new ReadBoundary();
	const partial: IEvidenceRefV2[] = [];
	const controls = new AbortController();
	const active = AbortSignal.any([signal, controls.signal]);
	const resources = new Map<string, IReadResource>();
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
		checkLocation(resource, ref);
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
		 * @param body 允许细分定位的字节，未解压的压缩流和数据库可省略
		 */
		function record(key: string, body?: Buffer) {
			const file = resolve(path, key);
			const name = id + ":" + key;
			const previous = resources.get(name);
			if (previous && (previous.body?.length ?? 0) >= (body?.length ?? 0)) return;
			const version = createHash("sha256").update(JSON.stringify([id, key, stamps.get(file), stamps.get(file + "-wal")])).digest("hex");
			resources.set(name, { version, body });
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
			text: record,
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
			} catch {
				active.throwIfAborted();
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
					record(key, key.endsWith(".zst") ? undefined : Buffer.from(bytes));
					return bytes;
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
		...bindings.get("default")!, signal: active,
		root: id => {
			active.throwIfAborted();
			if (!bindings.has(id) && !missing.includes(id)) throw new ContractError("root.undeclared");
			return bindings.get(id);
		},
	};
	return {
		ctx, stamps, partial, missing, validateEvidence,
		coherent: () => {
			active.throwIfAborted();
			return boundary.coherent(stamps);
		},
		close: () => {
			controls.abort();
			boundary.close();
			resources.clear();
		},
	};
}
