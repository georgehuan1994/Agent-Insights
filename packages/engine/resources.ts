import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import type { IPluginContext, IResource } from "@agent-insights/sdk";

const maxSize = 256 * 1024 * 1024;

/** 单次读取的版本依赖，目录用于检测新分支，数据库包含写前日志 */
export type TStamps = Map<string, string>;

/** 记录本次文本读取的可用证据，供多根上下文按根区分同名文件 */
interface IReadObserver {
	/**
	 * 保存实际返回给插件的文本范围
	 * @param key 根内相对路径
	 * @param body 解压及截取后的文本字节
	 */
	text(key: string, body: Buffer): void;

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

	/** 解析器已经读完的日志字节长度和内容摘要 */
	private readonly prefixes = new Map<string, readonly [number, string]>();

	/** 同一文件在多次读取时是否出现不同内容 */
	private conflict = false;

	/** 尚未写完的文件，记录相对路径和从 1 开始的行号 */
	readonly partial = new Map<string, number>();

	/**
	 * 记录已读文件摘要，仅对同一物理日志允许继续追加
	 * @param file 已经核准的绝对路径
	 * @param body 单次读入的完整日志
	 */
	capture(file: string, body: Buffer) {
		const digest = createHash("sha256").update(body).digest("hex");
		const previous = this.prefixes.get(file);
		if (previous && previous[1] !== digest) this.conflict = true;
		this.prefixes.set(file, [body.length, digest]);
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
				|| Number(latest.split(":")[2]) <= saved[0]) return false;

			// 仅文件增长且旧内容逐字节一致时保留旧前缀，覆盖或替换必须重建
			const fd = openSync(file, "r");
			try {
				const previous = Buffer.alloc(saved[0]);
				if (readSync(fd, previous, 0, previous.length, 0) !== previous.length
					|| createHash("sha256").update(previous).digest("hex") !== saved[1]) return false;
			} finally {
				closeSync(fd);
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
function confined(root: string, key: string): string {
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
 * 创建只读插件服务，按需登记底层资源的读取版本
 * @param directory 配置的数据根目录
 * @param versions 归属于本次解析的依赖集合
 * @param signal 取消信号
 * @param boundary 快照构建期间共享的只读边界，目录预览不保留事务
 * @param observer 按数据根登记插件实际读取的文本及未写完的日志
 */
export function context(directory: string, versions: TStamps = new Map(), signal = new AbortController().signal,
	boundary?: ReadBoundary, observer?: IReadObserver): IPluginContext {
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
	 * 读取不超过上限的文件前缀
	 * @param key 相对路径
	 * @param limit 限制的字节数
	 */
	async function bytes(key: string, limit?: number): Promise<Buffer> {
		const path = track(key);
		const size = statSync(path);
		if (!size.isFile() || Math.min(limit ?? size.size, size.size) > maxSize) throw new Error("资源类型或大小不受支持");
		if (limit === undefined || limit >= size.size) {
			const data = readFileSync(path);
			if (/\.(?:jsonl|log)$/i.test(path)) boundary?.capture(path, data);
			return data;
		}
		const data = Buffer.alloc(limit);
		const fd = openSync(path, "r");
		try {
			return data.subarray(0, readSync(fd, data, 0, data.length, 0));
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * 读取文本，压缩文件的偏移按解压后的内容计算
	 * @param key 相对路径
	 * @param limit 返回文本的最大字节数
	 */
	async function text(key: string, limit?: number): Promise<string> {
		const data = key.endsWith(".zst")
			? zstdDecompressSync(await bytes(key), { maxOutputLength: maxSize }).subarray(0, limit)
			: await bytes(key, limit);
		observer?.text(key, data);
		return data.toString();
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
			bytes, text, glob,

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
		json: async key => JSON.parse(await text(key)),

		/**
		 * 按物理行拆分日志并跟踪解压后的字节偏移
		 * @param path 原始文件的相对路径
		 */
		async *jsonl(path) {
			const body = await text(path);
			let offset = 0;
			let line = 0;
			let at = 0;
			while (at < body.length) {
				signal.throwIfAborted();
				const next = body.indexOf("\n", at);
				const end = next < 0 ? body.length : next + 1;
				const raw = body.slice(at, end).replace(/\r?\n$/, "");
				const start = offset;
				offset += Buffer.byteLength(body.slice(at, end));
				line++;
				at = end;
				if (!raw.trim()) continue;
				let value;
				try {
					value = JSON.parse(raw);
				} catch {
					// 首行和中间行出错必须报告失败，只对未换行的残缺尾行返回明确诊断
					if (boundary && next === -1 && line > 1) {
						if (observer) observer.partial(path, line);
						else boundary.partial.set(path, line);
						return;
					}
					throw new Error("JSONL 第 " + line + " 行无效");
				}
				yield { value, ref: { path, line, offset: start, raw }, endOffset: offset };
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
