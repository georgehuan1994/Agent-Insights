import { w } from "./messages.ts";
import { memo } from "react";
import { format, Summary } from "./display.tsx";
import { highlightTokens, sourceFile } from "./inspector-code.tsx";
import "./inspector-patch.css";

/** 从补丁头或结构化操作中识别的文件变更类型 */
type TPatchAction = "added" | "deleted" | "changed";

/** 检查器中保留原始行前缀的单行差异 */
interface IPatchLine {
	/** 行的展示类别 */
	kind: "added" | "removed" | "context" | "hunk";

	/** 原始行内容，包含差异标记和缩进 */
	text: string;

	/** 变更前从 1 开始的行号，新增行或起点未知时省略 */
	before?: number;

	/** 变更后从 1 开始的行号，删除行或起点未知时省略 */
	after?: number;
}

/** 一个文件的补丁片段及可从正文核实的增删统计 */
interface IPatchFile {
	/** 来源中的文件路径，如 `src/demo.ts`，无文件头时为空 */
	path: string;

	/** 移动后的完整路径 */
	move?: string;

	/** 来源明确标注的文件操作 */
	action?: TPatchAction;

	/** 按补丁原顺序排列的差异和上下文 */
	lines: IPatchLine[];

	/** 补丁中实际给出的新增行数 */
	added: number;

	/** 补丁中实际给出的删除行数 */
	removed: number;
}

/**
 * 按文件拆分 apply_patch 或统一差异，也接受单个文件的无头片段
 * @param lines 已按行拆分的补丁或新增、删除文件内容
 * @param path 结构化变更提供的文件路径
 * @param action 来源标注的操作
 * @param move 变更后的目标路径
 * @param content 是否为完整文件内容，此时正文内的标记均按普通字符处理
 */
function parseText(lines: string[], path = "", action?: TPatchAction, move?: string, content = false) {
	const files: IPatchFile[] = [];
	let file: IPatchFile = { path, move, action, lines: [], added: 0, removed: 0 };
	let before: number | undefined, after: number | undefined;
	let remaining = 0;
	let headerSeen = false;

	/**
	 * 结束上一文件的编号范围，避免无头差异继承前一文件的行号
	 * @param name 新文件的路径
	 * @param operation 文件操作
	 */
	function start(name: string, operation?: TPatchAction) {
		if (headerSeen || file.lines.length) files.push(file);
		file = { path: name, action: operation, lines: [], added: 0, removed: 0 };
		before = after = undefined;
		remaining = 0;
		headerSeen = false;
	}

	// apply_patch 使用独立文件标记，增删行中的 --- 和 +++ 不承担分隔文件的作用
	const apply = !content && lines.some(line => /^\*\*\* (?:Add|Delete|Update) File: /.test(line));

	// 新增和删除记录携带完整正文时，首行从 1 开始
	if (content) {
		if (action === "added") after = 1;
		if (action === "deleted") before = 1;
	}

	for (let i = 0; i < lines.length; i++) {
		// 工具输入有时在补丁前保留空行，不为这些空行创建额外文件
		let line = lines[i]!;
		if (!content && !file.path && !file.lines.length && !line.trim()) continue;

		if (content) {
			line = (action === "added" ? "+" : "-") + line;
		} else if (apply) {
			// apply_patch 的文件标记给出路径和操作，移动目标沿用同一组差异
			const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(line);
			if (header) {
				start(header[2]!, header[1] === "Add" ? "added" : header[1] === "Delete" ? "deleted" : "changed");
				headerSeen = true;
				if (header[1] === "Add") after = 1;
				continue;
			}
			if (line.startsWith("*** Move to: ")) {
				file.move = line.slice(13);
				continue;
			}
			if (/^\*\*\* (?:Begin Patch|End Patch|End of File)$/.test(line)) continue;
		} else if (line.startsWith("diff --git ")) {
			const git = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
			if (!path || headerSeen || file.lines.length) start(git?.[1] ?? line.slice(11));
			if (git && git[1] !== git[2]) file.move ??= git[2];
			continue;
		} else if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") &&
			(remaining <= 0 || remaining === Infinity && lines[i + 2]?.startsWith("@@"))) {
			// 片段内也可能恰好删除以两个减号开头的文本并新增两个加号，不能误判为文件头
			const old = line.slice(4).split("\t")[0]!.replace(/^a\//, "");
			const next = lines[++i]!.slice(4).split("\t")[0]!.replace(/^b\//, "");
			if (headerSeen) start("");
			headerSeen = true;
			if (!path || !file.path) file.path = old === "/dev/null" ? next : old;
			if (old === "/dev/null") file.action = "added";
			else if (next === "/dev/null") file.action = "deleted";
			else if (old !== next) file.move ??= next;
			continue;
		}

		// 仅带行号的标准片段能恢复两侧行号，裸 @@ 和函数定位文本按原样显示
		if (line.startsWith("@@")) {
			const at = /^@@ -(\d{1,10})(?:,(\d+))? \+(\d{1,10})(?:,(\d+))? @@/.exec(line);
			before = at ? Number(at[1]) : undefined;
			after = at ? Number(at[3]) : undefined;
			remaining = at ? Number(at[2] ?? 1) + Number(at[4] ?? 1) : Infinity;
		}

		// 上下文同时推进两侧行号，新增和删除仅消耗对应一侧的片段长度
		const kind = line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : line.startsWith(" ") ? "context" : "hunk";
		const row: IPatchLine = { kind, text: line };
		if (kind === "removed") file.removed++;
		if (kind === "added") file.added++;
		if (kind === "removed" || kind === "context") {
			if (before !== undefined) row.before = before++;
			remaining--;
		}
		if (kind === "added" || kind === "context") {
			if (after !== undefined) row.after = after++;
			remaining--;
		}
		file.lines.push(row);
	}
	if (file.path || file.lines.length) files.push(file);
	return files;
}

/**
 * 判断字段能否按变更对象读取
 * @param value 工具提供的结构化值
 */
function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 统一工具输入、变更映射和局部补丁，无法完整解释或超出预览预算时交还原文
 * @param value 补丁或以文件路径为键的 Codex 变更，如 `{"src/demo.ts":{"type":"add","content":"A"}}`
 */
function preview(value: unknown) {
	const files: IPatchFile[] = [];
	let size = 0, available = 3000;

	/**
	 * 按整块预算拆行，避免许多小文件绕过单文件限制
	 * @param text 待拆行的差异或文件内容
	 * @returns 超出字符数或行数限制时返回 undefined
	 */
	function split(text: string) {
		size += text.length;
		if (size > 300_000) return;

		// 保留正文中的空行，末尾换行符不单独计为一行
		const lines = text.split(/\r?\n/, available + 2);
		if (lines.at(-1) === "") lines.pop();
		available -= lines.length;
		if (available >= 0) return lines;
	}

	if (typeof value === "string") {
		const lines = split(value);
		if (!lines || !lines.some(line => /^(?:@@|[+-]|diff --git |\*\*\* (?:Update|Add|Delete) File: )/.test(line))) return;
		files.push(...parseText(lines));
	} else if (record(value)) {
		// 同时接受裸 changes、带 changes 的事件以及单个已提取的文件变更
		const changes = record(value.changes) ? value.changes : value;
		const entries = typeof changes.unified_diff === "string" || typeof changes.content === "string"
			? [[typeof changes.path === "string" ? changes.path : "", changes] as const] : Object.entries(changes);
		if (entries.length > 100) return;
		for (const [path, item] of entries) {
			if (!record(item)) return;
			const action = item.type === "add" ? "added" : item.type === "delete" ? "deleted" : "changed";
			const move = typeof item.move_path === "string" ? item.move_path : undefined;
			const content = action !== "changed" && typeof item.content === "string";
			const text = content ? item.content : item.unified_diff;
			const lines = typeof text === "string" ? split(text) : undefined;
			if (!lines) return;
			files.push(...parseText(lines, path, action, move, content));
		}
	}
	if (!files.length || files.length > 100) return;

	// 长补丁保留行级差异和文件导航，限制短词元密集时的渲染开销
	return { files, highlight: size <= 50_000 && available >= 2000 };
}

/**
 * 在右侧检查器中逐文件展示可折叠的只读补丁，保留差异标记和可核实的行号
 * @param props 工具提供的原始变更数据
 */
export const InspectorPatch = memo(function InspectorPatch({ value }: {
	/** Codex 变更映射、apply_patch 输入或统一差异文本 */
	value: unknown;
}) {
	const result = preview(value);
	if (!result) return <pre className="raw-patch">{format(value)}</pre>;
	const { files, highlight } = result;
	return <div className="inspector-patch">{files.map((file, index) => {
		const address = file.move ? file.path + " → " + file.move : file.path;
		const path = file.move || file.path;
		const name = path.split(/[\\/]/).pop() || w("diffSnippet");
		const folder = path.slice(0, -name.length - 1);
		const code = highlight && sourceFile.test(name);
		const numbered = file.lines.some(row => row.before !== undefined || row.after !== undefined);
		return <details open key={index + ":" + address} className="inspector-patch-file">
			<Summary title={address}>
				<span className="truncate patch-name">{name}</span>
				{(file.move || file.action) && <small className="tag">{file.move ? w("moved") : file.action && w(file.action)}</small>}
				<small className="truncate patch-folder">{folder}</small>
				{file.lines.length > 0 && <>
					<span className="mono added">+{file.added}</span>
					<span className="mono removed">-{file.removed}</span>
				</>}
			</Summary>
			{file.move && <div className="mono inspector-patch-move">{address}</div>}
			{!file.lines.length ? <p className="note">{w("noDiffContent")}</p> :
			<table className="mono" aria-label={address || name}><tbody>{file.lines.map((row, i) =>
				<tr key={i} className={"inspector-patch-line " + row.kind}>
					{row.kind === "hunk" ? <td colSpan={numbered ? 4 : 2}>{row.text}</td> : <>
						{numbered && <><td className="number">{row.before}</td><td className="number">{row.after}</td></>}
						<td className="mark">{row.text[0]}</td>
						<td>{code ? highlightTokens(row.text.slice(1), "source") : row.text.slice(1)}</td>
					</>}
				</tr>)}</tbody></table>}
		</details>;
	})}</div>;
});
