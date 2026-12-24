import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

// 本机工作台和静态站点使用相同的浏览器，优先采用 CI 指定的 Chromium
export const executablePath = [
	process.env.CHROME_PATH,
	"C:/Program Files/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/usr/bin/chromium", "/usr/bin/google-chrome", chromium.executablePath(),
].find(file => file && existsSync(file));
