import { snapshotSchema } from "../../../packages/engine/protocol.ts";
import { w } from "../messages.ts";
import type { IDemoManifest, IPublicSnapshot, IQueryReply, IQueryRequest } from "./protocol.js";

const root = new URL("./data/", document.baseURI);
let manifest: Promise<IDemoManifest> | undefined;
let worker: Worker | undefined;
let current: string | undefined;
let sequence = 0;
const pending = new Map<number, (reply: IQueryReply) => void>();

/** 首次进入演示或教学场景时下载小型清单，不提前下载其他会话 */
async function directory(): Promise<IDemoManifest> {
	// 清单名称跨版本不变，每次进入页面时复核，已缓存的内容寻址数据库可继续复用
	const response = await fetch(new URL("manifest.json", root), { cache: "no-cache" });
	if (!response.ok) throw new Error(w("demoDirectoryFailed"));
	const data: IDemoManifest = await response.json();
	if (data.schema !== snapshotSchema || !data.catalog || !data.scenes || !Array.isArray(data.snapshots) ||
		!data.snapshots.every(row => /^[a-f0-9]{32}$/.test(row.id) && /^[a-f0-9]{64}$/.test(row.digest))) {
		throw new Error(w("demoDirectoryInvalid"));
	}
	return data;
}

/**
 * 结束旧查询并一次性释放该会话的 SQLite 堆和未完成的下载
 * @param error 需要反馈给尚未取消的调用方的原因
 */
function stop(error: NonNullable<IQueryReply["error"]>) {
	worker?.terminate();
	worker = undefined;
	current = undefined;
	for (const [id, finish] of pending) finish({ id, error });
}

/**
 * 为当前快照复用专属线程，只有真正读取数据时才切换线程
 * @param snapshot 清单中的快照标识
 */
function thread(snapshot: string) {
	if (worker && current === snapshot) return worker;
	stop("demoSwitched");
	const next = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
	next.onmessage = ({ data }: MessageEvent<IQueryReply>) => pending.get(data.id)?.(data);
	next.onerror = event => {
		event.preventDefault();
		if (worker === next) stop("demoWorkerFailed");
	};
	current = snapshot;
	worker = next;
	return next;
}

/**
 * 把查询和取消信号转发给处理当前快照的线程，忽略迟到的响应
 * @param snapshot 清单中已核对的公开版本
 * @param endpoint 只读接口名称
 * @param params 当前接口的查询参数
 * @param signal 工作台切换会话或搜索条件时发出的取消信号
 */
function query<T>(snapshot: IPublicSnapshot, endpoint: string, params: Record<string, string>, signal?: AbortSignal) {
	const instance = thread(snapshot.id);
	const id = ++sequence;

	// 同一会话的宿主关联或索引结构变化也会改变文件摘要，活动引用仍使用快照标识
	const url = new URL(snapshot.digest + ".sqlite", root).href;
	const request: IQueryRequest = { id, endpoint, params, url, count: snapshot.count, digest: snapshot.digest };
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			pending.delete(id);
			instance.postMessage(id);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		pending.set(id, reply => {
			pending.delete(id);
			signal?.removeEventListener("abort", abort);
			if (reply.error) reject(new Error(w(reply.error)));
			else resolve(reply.result as T);
		});
		instance.postMessage(request);
	});
}

/**
 * 以本地工作台的只读协议访问站点内置会话，拒绝未知入口和管理操作
 * @param endpoint 只读接口名称，教学场景通过 `scenes` 访问
 * @param params 与本地版一致的查询参数
 * @param signal 取消当前请求的信号，其他请求仍可使用同一份数据
 */
export async function staticApi<T>(endpoint: string, params: Record<string, string>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted();
	if (endpoint === "languages") return [] as T;
	manifest ??= directory().catch(error => {
		manifest = undefined;
		throw error;
	});
	const data = await manifest;
	signal?.throwIfAborted();
	if (endpoint === "catalog") return data.catalog as T;
	if (endpoint === "scenes") return data.scenes as T;

	// 跳转前仅核验同一批数据中登记的目标，不在检查关联时抢先释放当前会话
	const snapshot = data.snapshots.find(row => endpoint === "open" ? row.entry === params.entry : row.id === params.snapshot);
	if (!snapshot) throw new Error(w("demoEntryExpired"));
	if (endpoint === "open") return snapshot as T;
	if (endpoint === "changes") return { changed: false } as T;
	if (!["summary", "events", "inspect", "revision", "statistics", "timeline"].includes(endpoint)) throw new Error(w("demoUnsupported"));
	return query<T>(snapshot, endpoint, params, signal);
}
