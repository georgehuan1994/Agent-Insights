import assert from "node:assert/strict";
import { test } from "node:test";
import type { IFileBranch, IHostBranch, TCatalog, TSelectedTarget, THostSession } from "../shared/catalog.js";
import type { TRecordLine, TReplay } from "../shared/replay.js";
import { projectLine, projectReplay } from "../shared/projection.js";
import type { TDirectory, TSessionRow } from "./protocol.js";
import type { TQuery, TReply, TResult, TWorkerLoaded } from "./server/worker.js";

/** 用合成目录项核对三种 HTTP 目录各自的父子关系和分支约束 */
function directories(): void {
	const id = "123e4567-e89b-12d3-a456-426614174000";
	const base = { id, name: "示例", updated: 0, cwd: "", archived: false } as const;

	// 已归档的 Codex 子线程可能缺少父线程 ID，也可能有多个候选且无法确定首选分支
	const fork = "123e4567-e89b-12d3-a456-426614174001";
	const thread = { ...base, child: true, archived: true, branches: [id, fork], client: "Codex Desktop" } satisfies TSessionRow<"codex">;
	void ({ items: [thread], degraded: false, current: id } satisfies TDirectory<"codex">);

	// @ts-expect-error 主线程没有父线程
	void ({ ...thread, child: false, parent: id } satisfies TSessionRow<"codex">);
	// @ts-expect-error 浏览器只能接收物理文件 ID
	void ({ ...thread, branches: [{ kind: "file", id, path: "D:\\demo.jsonl" }] } satisfies TSessionRow<"codex">);

	// 构造主会话可打开、子代理文件冲突的目录，核对 Claude Code 仍保留父子关系
	const main = { ...base, child: false, branches: [id], preferred: id, client: "Claude CLI" } satisfies TSessionRow<"claude">;
	const agent = { ...base, id: id + "~demo01", child: true, parent: id, branches: [] } satisfies TSessionRow<"claude">;
	void ({ items: [main, agent], degraded: false } satisfies TDirectory<"claude">);

	// @ts-expect-error 客户端只能接收规范化的来源名称
	void ({ ...main, client: "universe-editor" } satisfies TSessionRow<"claude">);
	// @ts-expect-error 子代理必须指明所属主会话
	void ({ ...main, child: true } satisfies TSessionRow<"claude">);
	// @ts-expect-error 文件冲突时不能指定首选分支
	void ({ ...agent, preferred: agent.id } satisfies TSessionRow<"claude">);
	// @ts-expect-error 一个 Claude Code 目录项最多对应一个文件
	void ({ ...main, branches: [id, fork] } satisfies TSessionRow<"claude">);

	// UED 窗口复用子项分组，但只使用自己的宿主目录键
	const key = "window~20260102T030405~window-3";
	const window = { ...base, id: key, child: true, cwd: "20260102T030405", branches: [key], preferred: key } satisfies TSessionRow<"ued">;
	void ({ items: [window], degraded: false } satisfies TDirectory<"ued">);

	// @ts-expect-error 宿主目录没有原生会话的客户端标记
	void ({ ...window, client: "UED" } satisfies TSessionRow<"ued">);
	// @ts-expect-error 窗口没有父线程
	void ({ ...window, parent: id } satisfies TSessionRow<"ued">);
	// @ts-expect-error 宿主入口必须提供唯一的宿主分支
	void ({ ...window, branches: [] } satisfies TSessionRow<"ued">);
	// @ts-expect-error 宿主目录不能指定启动终端所在的线程
	void ({ items: [window], degraded: false, current: key } satisfies TDirectory<"ued">);
}

/** 对编译期应拒绝的组合保留负例，避免未来改回一组可选字段 */
function contracts(): void {
	const host: IHostBranch = { kind: "host", id: "claude~demo01" };
	const file: IFileBranch = { kind: "file", id: "demo01", path: "D:\\demo.jsonl" };
	const session: THostSession = { provider: "ued", id: host.id, kind: "session", name: "", cwd: "",
		updated: 0, child: false, archived: false, preferred: host.id, branches: [host] };

	// @ts-expect-error 宿主分支不能读取文件路径
	void host.path;
	// @ts-expect-error 宿主加载目标不能携带原生文件分支
	void ({ provider: "ued", branch: file } satisfies TSelectedTarget);
	// @ts-expect-error 原生目录不能混入宿主入口
	void ({ provider: "claude", degraded: false, items: [session] } satisfies TCatalog);

	const line = { line: 1, label: "索引", raw: "{}", offset: 0, masked: false } as const;
	// @ts-expect-error 结构化记录必须说明来源字段位置
	void ({ ...line, sourceKind: "structured", projected: true } satisfies TRecordLine);
	// @ts-expect-error 原生行不能同时具有 Codex 序号和 Claude 块号
	void ({ ...line, sourceKind: "codex", ordinal: 2, block: 0 } satisfies TRecordLine);

	const main = { provider: "claude" as const, standaloneAgent: false as const, created: 0, version: "", rounds: [], files: [] };
	const stamps = new Map<string, string>();
	// @ts-expect-error 主会话必须提供子目录摘要
	void ({ provider: "claude", replay: main, stamps } satisfies TWorkerLoaded);
	// @ts-expect-error 独立子代理不能带主会话的子目录摘要
	void ({ provider: "claude", replay: { ...main, standaloneAgent: true }, stamps, children: "" } satisfies TWorkerLoaded);
	// @ts-expect-error 宿主加载必须提供已核准的来源范围
	void ({ action: "load", provider: "ued", sessions: "", id: host.id } satisfies TQuery);
	// @ts-expect-error 失败回复不能同时携带成功正文
	void ({ ok: false, error: "expired", value: {} } satisfies TReply<Record<string, number>>);

	/** 搜索命令的返回类型只由命令标识决定 */
	type TSearch = Extract<TQuery, {
		/** 按关键词或行号检索 */
		action: "search";
	}>;
	// @ts-expect-error 搜索命令要求条目键到行号的映射
	void ({ ok: true, value: main } satisfies TReply<TResult<TSearch>>);

	// 空摘要与没有提供摘要的含义不同
	const result = { provider: "claude", replay: main, stamps, children: "" } satisfies TWorkerLoaded;
	assert.equal(result.children, "");
}

/** 核对同一条目混合原生块、宿主窗口和结构化记录时的线上及离线字段 */
function projection(): void {
	const base = { label: "关联", line: 1, raw: "{}", masked: false };
	const span = { path: "D:\\demo.jsonl", first: 1, last: 1 };
	const window = "window~20260102T030405~window-3";
	const replay: TReplay = {
		provider: "ued", version: "ACP", created: 1,
		files: [
			{ ...span, role: "window", label: "W1", window },
			{ ...span, role: "structured", label: "F1", key: "claude~demo01" },
			{ ...span, role: "evidence", label: "N1", thread: "demo01" },
		],
		rounds: [{ role: "host", title: "工具", kind: "prompt", source: "W1", id: "W1-1", entries: [{
			origin: "window", key: "W1-1", kind: "ued_tool", title: "工具", text: "", clock: "03:04:05", lines: [
				{ ...base, sourceKind: "window", offset: 20, projected: true },
				{ ...base, sourceKind: "structured", source: "F1", offset: 0, projected: true, location: "data.files[2]" },
				{ ...base, sourceKind: "claude", source: "N1", offset: 5, block: 0 },
			],
		}] }],
	};

	// 仅替换展示字段，关联和缓存仍能使用带来源标记的原对象
	const data = projectReplay(replay);
	assert.deepEqual(data.files.map(file => file.thread), [window, "claude~demo01", "demo01"]);
	const entry = data.rounds[0]?.entries[0];
	assert.equal(entry?.lines[2]?.block, 0);
	assert.equal(entry?.lines[1]?.location, "data.files[2]");
	assert.equal(entry?.lines[0]?.offset, 20);
	assert.doesNotMatch(JSON.stringify(data), /"(?:role|origin|sourceKind|window)":/);
	assert.equal(replay.rounds[0]?.entries[0]?.lines[2]?.sourceKind, "claude");

	// 缺少序号或块号的旧物理行在展示层无法反推产品
	const codex = projectLine({ ...base, sourceKind: "codex", offset: 0 });
	const claude = projectLine({ ...base, sourceKind: "claude", offset: 0 });
	assert.equal(JSON.stringify(codex), JSON.stringify(claude));
}

test("三种 HTTP 目录分别限定父子关系、可选分支和当前线程", directories);
test("目录、回放和线程消息的字段由判别值限定", contracts);
test("同一条目保留各自来源的位置且不公开内部标记", projection);
