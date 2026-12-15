import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { findRollout, loadSession } from "../codex/source.js";
import { buildReplay } from "../codex/replay.js";
import type { TReplay } from "../shared/replay.js";
import { projectReplay } from "../shared/projection.js";

const base = dirname(fileURLToPath(import.meta.url));

/**
 * 查找指定 Codex 线程最近一次登记的名称
 * @param home 本机 Codex 根目录，如 `D:\.codex`
 * @param thread 末端文件对应的逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 * @returns 会话名称，未找到时使用带线程 ID 缩写的默认标题，如 `Codex · 123e4567`
 */
function sessionName(home: string, thread: string): string {
	const index = join(home, "session_index.jsonl");
	if (existsSync(index)) {
		// 从索引末尾开始查找，优先使用最近写入的有效名称
		for (const line of readFileSync(index, "utf8").split("\n").reverse()) {
			if (!line.includes(thread)) continue;
			try {
				const name = JSON.parse(line);
				if (name.id === thread && typeof name.thread_name === "string") return name.thread_name;
			} catch {
				// 跳过尚未写完或无法解析的索引行
				continue;
			}
		}
	}
	return "Codex · " + thread.slice(0, 8);
}

/**
 * 将回放数据、脚本和样式打包为可离线查看的 HTML 页面
 * @param data 本机可见条目
 * @param name 会话名
 */
export function renderPage(data: TReplay, name: string): string {
	const built = buildSync({ entryPoints: [join(base, "client.ts")], platform: "browser",
		write: false, bundle: true, minify: true, target: "es2022", legalComments: "inline" });
	const script = built.outputFiles[0]?.text;

	// 拒绝含有脚本结束标签的产物，防止内联脚本提前结束
	if (!script || /<\/script/i.test(script)) throw new Error("离线脚本打包失败");
	const css = readFileSync(join(base, "theme.css"), "utf8");
	const page = readFileSync(join(base, "index.html"), "utf8");

	// 转义数据中的左尖括号，避免记录内容提前关闭脚本标签
	const payload = JSON.stringify({ ...projectReplay(data), name }).replaceAll("<", "\\u003c");

	// 分割后拼接模板，避免将原始记录中的 $& 等序列解释为替换指令
	return page.split("/*THEME*/").join(css).split("/*CLIENT*/").join(script).split("/*REPLAY*/").join(payload);
}

/** 为命令行选定的 Codex 会话生成本地回放页面 */
function run(): void {
	const home = process.env.CODEX_HOME || join(homedir(), ".codex");
	const sessions = join(home, "sessions");
	const input = process.argv[2];
	const thread = process.env.CODEX_THREAD_ID;

	// 显式指定的文件路径优先，未指定时根据当前线程 ID 查找末端文件
	if (!input && !thread) throw new Error("请传入末端文件路径，例如 pnpm codex:replay <rollout.jsonl>");
	const path = input ? resolve(input) : findRollout(sessions, String(thread));
	const sources = loadSession(path, sessions);

	/**
	 * 判断已加载的来源是否为选定的末端文件
	 * @param file 当前文件
	 */
	function isTip(file: typeof sources[number]): boolean {
		return file.path === path;
	}

	// 仅使用加载器已核验过身份的末端来源来确定输出目录和会话名
	const tip = sources.find(isTip);
	if (!tip) throw new Error("找不到所选文件");
	const data = buildReplay(sources);
	if (!data.rounds.length) throw new Error("该会话还没有可回放的轮次");

	// 按物理文件 ID 分开保存快照，避免同一线程的不同分支互相覆盖
	const directory = join(base, "..", "..", ".local", "stage-1", tip.file.id);
	const target = join(directory, "replay.html");
	const html = renderPage(data, sessionName(home, tip.file.thread));
	mkdirSync(directory, { recursive: true });
	writeFileSync(target, html, { encoding: "utf8", mode: 0o600 });
	console.log("已生成本机快照", target);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run();
