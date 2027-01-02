import { localized } from "./translations.js";
import { createHash } from "node:crypto";
import { redactSecrets, type IEntity, type IPluginContext, type IResource, type ITraceBatch } from "@agent-insights/sdk";
import { attributes, checkRead, fields, identifier, protectLine, type TFields } from "./payload.js";

/**
 * 计算 UED 会话或文件索引使用的前 128 位摘要
 * @param key 外层会话 ID 或保留原大小写的路径比较键
 */
function digest(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/**
 * 列举可验证身份的会话变更索引，同一工作区以分片版本优先
 * @param ctx 只读资源服务
 */
export async function indexes(ctx: IPluginContext): Promise<Map<string, IResource[]>> {
	const paths = new Map<string, IResource>();
	for (const suffix of ["*.json", "*/index.json"]) {
		for await (const file of ctx.files.glob("session-changes/*/sessions/" + suffix)) {
			const key = /^(.+\/sessions\/[a-f0-9]{32})(?:\/index)?\.json$/.exec(file.key)?.[1];
			if (key) paths.set(key, file);
		}
	}

	// 清单有助于发现缺失索引，实际存在的索引仍要依据目录摘要核对
	const declared = new Map<string, string>();
	for await (const file of ctx.files.glob("session-changes/*/manifest.json")) {
		try {
			const manifest = (await ctx.json(file.key))?.manifest;
			if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.sessions)) continue;
			for (const row of manifest.sessions) {
				const session = identifier(row?.sessionId);
				if (!session) continue;
				const key = file.key.slice(0, -"manifest.json".length) + "sessions/" + digest(session);
				declared.set(key, session);
				if (!paths.has(key)) paths.set(key, file);
			}
		} catch (error) {
			checkRead(ctx.signal, error);
		}
	}

	const bySession = new Map<string, IResource[]>();
	for (const [key, file] of paths) {
		try {
			const session = declared.get(key) ?? identifier((await ctx.json(file.key))?.data?.sessionId);
			if (!session || !key.endsWith("/" + digest(session))) continue;
			bySession.set(session, [...bySession.get(session) ?? [], file]);
		} catch (error) {
			checkRead(ctx.signal, error);
		}
	}
	return bySession;
}

/**
 * 生成带行号的局部补丁，拒绝把缺失的块渲染为整文件差异
 * @param hunks UED 文件批次的变更块
 */
export function patch(hunks: unknown): string | undefined {
	if (!Array.isArray(hunks) || !hunks.length) return;
	const result: string[] = [];
	for (const block of hunks) {
		if (!block || !Array.isArray(block.lines) || !block.lines.every((line: unknown) => typeof line === "string")) return;
		const { oldStart, oldLines, newStart, newLines, lines } = block;
		if (![oldStart, oldLines, newStart, newLines].every(value => Number.isSafeInteger(value) && value >= 0)) return;
		result.push("@@ -" + oldStart + "," + oldLines + " +" + newStart + "," + newLines + " @@");
		for (const line of lines) result.push(line);
	}
	return result.join("\n");
}

/**
 * 读取单个索引的所有批次，以明确的工具标识关联已经出现的实时声明
 * @param trace 当前入口，可能已经有窗口观察
 * @param ctx 资源服务
 * @param path 索引路径
 * @param session 外层会话 ID
 * @param stream 当前历史或文件入口 ID
 */
export async function changes(trace: Required<ITraceBatch>, ctx: IPluginContext, path: string, session: string, stream: string): Promise<void> {
	if (path.endsWith("/manifest.json")) {
		// 打开时重新读取清单，证据只对本次读取的版本有效
		await ctx.json(path);
		trace.diagnostics.push({ ...localized("message", "fileManifestReferencesAMissingIndex"), evidence: [{ ...ctx.evidence(path), pointer: "/manifest/sessions" }] });
		return;
	}
	const data = (await ctx.json(path))?.data;
	const sharded = path.endsWith("/index.json");
	if (data?.sessionId !== session || data.schemaVersion !== (sharded ? 2 : 3) || !Array.isArray(data.files)) {
		throw new Error("索引身份或版本不符");
	}

	// 按原始调用 ID 收集实时展示，历史重放不能作为文件修改的发起方
	const tools = new Map<string, IEntity[]>();
	for (const entity of trace.entities) {
		const key = identifier(entity.attributes?.toolCallId);
		if (entity.kind === "tool" && entity.phase === "live" && key) tools.set(key, [...tools.get(key) ?? [], entity]);
	}
	for (const [index, raw] of data.files.entries()) {
		const file: TFields = fields(raw);
		if (typeof file.path !== "string" || !file.path) {
			trace.diagnostics.push({ ...localized("message", "missingTrackingPath"), evidence: [{ ...ctx.evidence(path), pointer: "/data/files/" + index }] });
			continue;
		}
		const id = path + "#" + index;
		const { origin, batchCount, baselineSource, created, ignored } = file;
		const baseline = sharded ? file.baseline === "text" || file.baseline === "null" ? file.baseline : undefined
			: typeof file.baseline === "string" ? "text" : file.baseline === null ? "null" : undefined;
		const attrs = { path: redactSecrets(file.path), ...attributes({ origin, batchCount, baselineSource, baseline, created, ignored }) };

		// 旧版索引直接保存基线正文，只在文件证据中保留一次，避免复制到每个变更批次
		const baselineText = !sharded && typeof file.baseline === "string" ? file.baseline : undefined;
		const ref = { ...ctx.evidence(path), pointer: "/data/files/" + index, projected: true, ...protectLine(JSON.stringify({ ...attrs, baselineText })) };
		const entity: IEntity = { scope: { stream, segment: JSON.stringify([path, null, null]), history: "current" }, id, type: "observation", kind: "file", label: { raw: attrs.path }, sequence: trace.entities.length,
			attributes: attrs, evidence: [ref] };
		trace.entities.push(entity);
		trace.artifacts.push({ id, path: attrs.path });

		// 路径由合法代次和比较键摘要生成，禁止依据工作区文件路径读取内容
		let source = path;
		let batches = file.batches;
		if (sharded && batchCount !== 0) {
			try {
				if (typeof file.key !== "string" || !file.key || typeof file.gen !== "string" || !/^[a-z0-9]{1,32}$/.test(file.gen)) {
					throw new Error("无效的分片名称");
				}
				source = path.slice(0, -"index.json".length) + "files/" + digest(file.key) + "." + file.gen + ".json";
				const shard = (await ctx.json(source))?.data;
				if (shard.key !== undefined && shard.key !== file.key || shard.gen !== undefined && shard.gen !== file.gen) {
					throw new Error("分片已更换");
				}
				batches = shard.batches;
			} catch (error) {
				checkRead(ctx.signal, error);
				trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "missingOrMismatchedFileChangeShard") });
				continue;
			}
		}
		if (batchCount !== (Array.isArray(batches) ? batches.length : 0)) trace.diagnostics.push({ evidence: [], entity: id, ...localized("message", "batchCountMismatch") });
		if (!Array.isArray(batches)) continue;
		for (const [batchIndex, batch] of batches.entries()) {
			const child = id + "/" + batchIndex;
			const tool = identifier(batch?.toolCallId);
			// 补丁保留完整行号和非敏感内容，证据与版本使用相同文本
			const original = patch(batch?.hunks);
			const diff = original === undefined ? undefined : redactSecrets(original);
			const evidence = [{ ...ctx.evidence(source), pointer: (sharded ? "/data" : ref.pointer) + "/batches/" + batchIndex,
				projected: true, raw: JSON.stringify({ toolCallId: tool, patch: diff }), masked: original !== diff }];
			const item: IEntity = { scope: { stream, segment: JSON.stringify([source, null, null]), history: "current" }, id: child, type: "observation", kind: "file", label: { raw: attrs.path + " · " + (batchIndex + 1) },
				sequence: trace.entities.length, attributes: { ...attrs, ...(tool && { toolCallId: tool }) }, evidence };
			trace.entities.push(item);
			trace.relations.push({ from: { type: "entity", id }, to: { type: "entity", id: child },
				kind: "contains", confidence: "confirmed", basis: "source.record", evidence: [] });
			trace.revisions.push({ kind: "change", id: child, entity: child, artifact: id, ...(diff !== undefined && { patch: diff }), evidence });

			// 监听到的变更不推定为智能体写入，多个匹配也不任取一个
			if (!tool || origin !== "agent") continue;
			const candidates = tools.get(tool) ?? [];
			if (candidates.length === 1) {
				if (candidates[0]!.keys) item.keys = candidates[0]!.keys;
				trace.relations.push({ from: { type: "entity", id: candidates[0]!.id }, to: { type: "entity", id: child },
					kind: "plugin.ued.record.writes", confidence: "confirmed", basis: "source.record", evidence: [] });
			} else if (candidates.length) {
				trace.diagnostics.push({ evidence: [], entity: child, ...localized("message", "multipleLiveToolCandidatesForFile"), candidates: candidates.map(tool => tool.id) });
			}
		}
	}
}
