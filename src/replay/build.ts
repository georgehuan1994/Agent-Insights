import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { findRollout, loadSession } from "../codex/source.js";
import { buildReplay, type IReplay } from "./model.js";

const base = dirname(fileURLToPath(import.meta.url));

/**
 * 使用当前线程最新的名称，跳过仍在追加的残行
 * @param home 当前用户的 Codex 根目录
 * @param thread 末端线程 ID
 */
function sessionName(home: string, thread: string): string {
	const index = join(home, "session_index.jsonl");
	if (existsSync(index)) {
		for (const line of readFileSync(index, "utf8").split("\n").reverse()) {
			if (!line.includes(thread)) continue;
			try {
				const name = JSON.parse(line);
				if (name.id === thread && typeof name.thread_name === "string") return name.thread_name;
			} catch {
				continue;
			}
		}
	}
	return "Codex · " + thread.slice(0, 8);
}

/**
 * 打包离线脚本和数据，转义脚本结束标签并禁止外部资源
 * @param data 本机可见条目
 * @param name 会话名
 */
export function renderPage(data: IReplay, name: string): string {
	const built = buildSync({ entryPoints: [join(base, "client.ts")], platform: "browser",
		write: false, bundle: true, minify: true, target: "es2022", legalComments: "inline" });
	const script = built.outputFiles[0]?.text;
	if (!script || /<\/script/i.test(script)) throw new Error("离线脚本打包失败");
	const css = readFileSync(join(base, "theme.css"), "utf8");
	const page = readFileSync(join(base, "index.html"), "utf8");
	// 用切片拼接，避免 replace 将原始记录中的 $& 等序列解释为替换指令
	const payload = JSON.stringify({ ...data, name }).replaceAll("<", "\\u003c");
	return page.split("/*THEME*/").join(css).split("/*CLIENT*/").join(script).split("/*REPLAY*/").join(payload);
}

/** 通过当前 Codex 环境或显式指定的末端文件生成离线页面 */
function run(): void {
	const home = process.env.CODEX_HOME || join(homedir(), ".codex");
	const sessions = join(home, "sessions");
	const input = process.argv[2];
	const thread = process.env.CODEX_THREAD_ID;
	if (!input && !thread) throw new Error("请传入末端文件路径，例如 pnpm codex:replay <rollout.jsonl>");
	const path = input ? resolve(input) : findRollout(sessions, String(thread));
	const sources = loadSession(path, sessions);
	/**
	 * 仅使用装载器已经验证过身份的来源
	 * @param file 当前文件
	 */
	function isTip(file: typeof sources[number]): boolean {
		return file.path === path;
	}
	const tip = sources.find(isTip);
	if (!tip) throw new Error("找不到所选文件");
	const data = buildReplay(sources);
	if (!data.rounds.length) throw new Error("该会话还没有可回放的轮次");
	const directory = join(base, "..", "..", ".local", "stage-1", tip.file.id);
	const target = join(directory, "replay.html");
	const html = renderPage(data, sessionName(home, tip.file.thread));
	mkdirSync(directory, { recursive: true });
	writeFileSync(target, html, { encoding: "utf8", mode: 0o600 });
	console.log("已生成本机快照", target);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run();
