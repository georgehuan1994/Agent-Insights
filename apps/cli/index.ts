import { spawn } from "node:child_process";
import { once } from "node:events";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "../../packages/engine/workspace.js";
import type { IInstallation } from "../../packages/engine/process.js";
import { server } from "./server.js";
import { extensions, installed } from "./extensions.js";

const args = process.argv.slice(2);
const env = process.env;
const home = resolve(env.AGENT_INSIGHTS_HOME || join(homedir(), ".agent-insights"));
const base = fileURLToPath(new URL(".", import.meta.url));

/** 按当前平台选择用户数据目录，允许显式覆盖官方来源 */
function official(): IInstallation[] {
	const settings = process.platform === "win32" ? env.APPDATA || join(homedir(), "AppData", "Roaming")
		: process.platform === "darwin" ? join(homedir(), "Library", "Application Support") : env.XDG_CONFIG_HOME || join(homedir(), ".config");
	const roots = [
		["codex", "codex", env.CODEX_HOME || join(homedir(), ".codex")],
		["claude", "claude-code", env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")],
		["copilot", "copilot", env.COPILOT_HOME || join(homedir(), ".copilot"), env.VSCODE_USER_HOME || join(settings, "Code", "User")],
		["ued", "ued", env.UED_HOME || join(settings, "Universe Editor")],
	] as const;
	return roots.map(([id, name, root, ...extra]) => ({
		id, module: join(base, "plugins", name + ".mjs"), root: resolve(root), additionalRoots: extra.map(path => resolve(path)),
	}));
}

/**
 * 使用默认浏览器打开本次监听的固定回环地址
 * @param url 由服务端口生成的本机地址
 */
function browse(url: string) {
	const win = process.platform === "win32";
	const child = spawn(win ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open",
		win ? ["url.dll,FileProtocolHandler", url] : [url], { windowsHide: true, detached: true, stdio: "ignore" });
	child.on("error", () => console.error("请在浏览器中打开上面的地址"));
	child.unref();
}

/**
 * 启动本地工作台，开发、演示模式仅加载指定插件
 * @param dev 独立调试的来源
 * @returns 插件重新构建后的目录刷新函数
 */
async function launch(dev?: IInstallation) {
	const port = args.includes("--port") ? Number(args[args.indexOf("--port") + 1]) : 4317;
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("端口无效");
	const configs = dev ? [dev] : official();
	if (!dev) {
		try {
			configs.push(...installed(home));
		} catch {
			console.error("无法读取外部插件清单，本次仅加载内置来源。请检查配置目录的 plugins.json");
		}
	}
	const workspace = new Workspace(configs);
	const app = server(workspace);
	process.once("exit", () => workspace.close());
	const shutdown = () => { app.close(); process.exit(0); };
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	if (process.send) process.once("disconnect", shutdown);
	const listening = once(app, "listening");
	app.listen(port, "127.0.0.1");
	await listening;
	const address = app.address();
	if (!address || typeof address === "string") throw new Error("无法取得监听端口");
	const url = "http://127.0.0.1:" + address.port + "/";
	console.log("Agent Insights  " + url);
	if (!args.includes("--no-open")) browse(url);
	return () => workspace.refresh();
}

/** 解析应用与插件子命令，示例数据和实际会话互相隔离 */
async function main() {
	if (args[0] === "plugin") return extensions(home, args.slice(1), launch);
	if (args.includes("--help")) {
		console.log("agent-insights [--demo] [--no-open] [--port 4317]\nagent-insights plugin create|dev|check|install|list|enable|disable|remove");
		return;
	}
	await launch(args.includes("--demo") ? { id: "my-agent", module: join(base, "plugins", "my-agent.mjs"), root: join(base, "example", "fixtures") } : undefined);
}
main().catch(error => {
	console.error(error instanceof Error ? error.message : "启动失败");
	process.exit(1);
});
