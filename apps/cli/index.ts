import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractError } from "@agent-insights/sdk";
import { Workspace } from "../../packages/engine/workspace.js";
import type { IInstallation } from "../../packages/engine/process.js";
import { setLanguagePacks, setLocale, tr } from "../../packages/i18n/index.js";
import { ManagementService } from "./management.js";
import { catalogCommand } from "./language-catalog.js";
import { records } from "./plugin-registry.js";
import { activeLanguages, preferenceCommand, settings } from "./settings.js";
import { applicationCommand, applicationReady, onApplicationRestart } from "./updates.js";
import { server } from "./server.js";
import { unsupportedPluginApi } from "./market.js";
import { extensions, installed } from "./extensions.js";

const args = process.argv.slice(2);
const env = process.env;
const home = resolve(env.AGENT_INSIGHTS_HOME || join(homedir(), ".agent-insights"));
const base = fileURLToPath(new URL(".", import.meta.url));

/**
 * 取出指定的命令行选项，拒绝缺值以免意外放宽监听范围
 * @param key 选项名称
 * @param index 可重复选项的当前下标，默认查找首次出现的位置
 */
function option(key: string, index = args.indexOf(key)) {
	if (index < 0) return;
	const value = args[index + 1];
	if (!value || value.startsWith("-")) throw new Error(tr("cli.missing", "缺少参数 {key}", "Missing value for {key}", { key }));
	return value;
}

/**
 * 仅接受指向独立域名或端口根目录的外部地址
 * @param value 反向代理对浏览器公开的地址
 */
function publicOrigin(value?: string) {
	if (!value) return;
	const url = new URL(value);
	if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
		throw new Error(tr("cli.origin", "请使用独立域名或端口的根地址", "Use the root URL of a dedicated domain or port."));
	}
	return url.origin;
}

/**
 * 使用默认浏览器打开本次监听的固定回环地址
 * @param url 由服务端口生成的本机地址
 */
function browse(url: string) {
	const win = process.platform === "win32";
	const child = spawn(win ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open",
		win ? ["url.dll,FileProtocolHandler", url] : [url], { windowsHide: true, detached: true, stdio: "ignore" });
	child.on("error", () => console.error(tr("cli.browser", "请在浏览器中打开上面的地址", "Open the address above in your browser.")));
	child.unref();
}

/**
 * 启动本地工作台，开发、演示模式仅加载指定插件
 * @param dev 独立调试的来源
 * @param imageRoots 仅本次启动授权的本机图片目录
 * @returns 插件重新构建后的目录刷新函数
 */
async function launch(dev?: IInstallation, imageRoots: string[] = []) {
	const port = Number(env.AGENT_INSIGHTS_RESTART_PORT || option("--port") || "4317");
	const host = option("--host") ?? "127.0.0.1";
	const origin = publicOrigin(option("--public-url"));
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(tr("cli.port", "端口无效", "Invalid port."));
	if (!isIP(host)) throw new Error(tr("cli.host", "请指定监听 IP 地址", "Specify an IP address to listen on."));
	const remote = args[0] === "serve" || !!origin || !["127.0.0.1", "::1"].includes(host);
	if (remote) console.warn(tr("cli.exposure",
		"服务免登录。能访问此地址的人可以读取会话和安装代码，请限制网络访问。",
		"No login is required. Anyone with access can read sessions and install code. Restrict network access."));

	// 演示仅按需加载随包的样本生成器，不枚举个人数据目录和已安装的插件
	const demo = !dev && args.includes("--demo");
	const sources: IInstallation[] = dev ? [dev] : demo
		? (await import(new URL("./demo.mjs", import.meta.url).href)).demoSources(base)
		: installed(home);
	const workspace = new Workspace(sources);
	const service = dev || demo ? undefined : new ManagementService(home, workspace, remote);
	const app = server(workspace, { remote, origin, service, demo, imageRoots });
	process.once("exit", () => workspace.close());

	/** 停止监听并释放工作区，启动器仅在请求升级时重启服务 */
	const shutdown = () => { app.close(); process.exit(0); };
	onApplicationRestart(shutdown);
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	if (process.send) process.once("disconnect", shutdown);
	const listening = once(app, "listening");
	app.listen(port, host);
	await listening;
	const address = app.address();
	if (!address || typeof address === "string") throw new Error(tr("cli.listen", "无法取得监听端口", "No listening port."));
	const local = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
	const url = origin ? origin + "/" : "http://" + (isIP(local) === 6 ? "[" + local + "]" : local) + ":" + address.port + "/";
	console.log("Agent Insights  " + url);
	applicationReady(address.port);
	if (!remote && !args.includes("--no-open") && env.AGENT_INSIGHTS_RESTART !== "1") browse(url);
	return () => workspace.refresh();
}

/** 解析应用与插件子命令，示例数据和实际会话互相隔离 */
async function main() {
	const language = option("--lang");
	if (language) args.splice(args.indexOf("--lang"), 2);
	const standalone = args.includes("--demo") || args[0] === "plugin" && args[1] === "dev";
	const preferred = standalone ? "auto" : settings(home).locale;
	setLocale(language || (preferred !== "auto" ? preferred : env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale));
	if (!standalone) setLanguagePacks(activeLanguages(home));
	if (args.includes("--help") || args.includes("-h")) {
		console.log([
			"Agent Insights · " + tr("cli.help.title", "查看本机会话或启动个人服务器", "Explore local sessions or run a personal server"),
			"ainsights [--demo] [--no-open] [--port 4317] [--lang locale] [--image-root path ...]",
			"ainsights serve [--host 127.0.0.1] [--port 4317] [--public-url https://insights.example.org] [--image-root path ...]",
			"ainsights plugin list|search|updates|create|dev|check|enable|disable|confirm|cancel|remove|restore [id] [--trust] [--digest sha256] [--root path]",
			"ainsights plugin check <dir> [--manifest] [--root path] [--bind id=path ...]",
			"ainsights plugin dev <dir> [--root path] [--bind id=path ...]",
			"ainsights plugin enable|confirm <id> --trust [--bind id=path ... | --clear-bindings]",
			"ainsights plugin install <market:id|npm-name[@version]|dir|file.tgz>",
			"ainsights plugin update <id> [dir|file.tgz]",
			"ainsights language list|market|use [locale]",
			"ainsights language install <locale[:id]|file.json>",
			"ainsights language enable|disable|update|remove <locale[:id]>",
			"ainsights language priority <locale:id> <integer>",
			"ainsights language export [catalog.json] [--installed | --plugin declaration.json]",
			"ainsights language check <file.json> [--preview] [--installed | --plugin declaration.json]",
			"ainsights settings [check|app|plugins|languages on|off]",
			"ainsights update check|status|install [version]|restart|rollback [--json]",
			"ainsights --version",
		].join("\n"));
		return;
	}
	if (args[0] === "plugin") return extensions(home, args.slice(1), launch);
	if (args[0] === "language" && (args[1] === "export" || args[1] === "check")) {
		return catalogCommand(args, args.includes("--installed") ? records(home) : undefined);
	}
	if (args[0] === "settings" || args[0] === "language") return preferenceCommand(home, args);
	if (await applicationCommand(home, args)) return;
	const imageRoots: string[] = [];
	for (let index = ["serve", "start"].includes(args[0] ?? "") ? 1 : 0; index < args.length; index++) {
		const key = args[index]!;
		if (key === "--image-root") {
			// 授权只随当前启动参数生效，静态和内置演示均不接触个人目录
			const value = option(key, index++)!;
			if (args.includes("--demo")) continue;
			const root = !/^[\\/]{2}/.test(value) && statSync(value, { throwIfNoEntry: false })?.isDirectory() && realpathSync(value);
			if (!root || /^[\\/]{2}/.test(root)) {
				throw new Error(tr("cli.imageRoot", "请为 --image-root 指定本机目录", "Specify a local directory for --image-root."));
			}
			imageRoots.push(root);
		} else if (["--host", "--port", "--public-url"].includes(key)) index++;
		else if (!["--demo", "--no-open", "--bundled"].includes(key)) throw new Error(tr("cli.unknown", "未知参数 {key}，请查看 --help", "Unknown argument {key}. See --help.", { key }));
	}
	await launch(undefined, imageRoots);
}
main().catch(error => {
	if (error instanceof ContractError && error.code === "plugin.apiVersion") console.error(unsupportedPluginApi());
	else if (error instanceof ContractError && error.code === "contract.relationTarget") {
		console.error(tr("cli.plugin.relationTarget", "关系引用了未知对象", "The relation references an unknown object."));
	} else if (error instanceof ContractError && Object.keys(error.args).length) console.error(error.code, JSON.stringify(error.args));
	else console.error(error instanceof Error ? error.message : tr("cli.start", "启动失败", "Startup failed."));
	process.exit(1);
});
