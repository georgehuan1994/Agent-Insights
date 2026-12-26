import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeClaude, writeUed } from "./claude.mjs";
import { writeCodex } from "./codex.mjs";
import { writeCopilot } from "./copilot.mjs";

/**
 * 为每个随包插件生成独立的原生会话目录，不使用本机插件配置和附加数据根
 * @param base 应用的构建目录
 */
export function demoSources(base) {
	// 发布归档会重置文件时间，启动时生成样本以保留各插件据此排序的会话日期
	const folder = mkdtempSync(join(tmpdir(), "agent-insights-demo-"));
	process.once("exit", () => rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));

	// 与常规发现使用相同的双根布局，VS Code 聊天和 CLI 日志共用 Copilot 插件
	const vscode = join(folder, "Code", "User");
	const sources = [
		["codex", "codex", writeCodex],
		["claude", "claude-code", writeClaude],
		["copilot", "copilot", root => writeCopilot(root, vscode), { vscode }],
		["ued", "ued", writeUed],
	];
	return sources.map(([id, name, write, roots]) => {
		const root = join(folder, id);
		write(root);
		// 仅演示工作区允许用合成时钟补充 Claude 压缩区间，本机安装的插件仍直接解析原生日志
		const module = id === "claude" ? join(base, "demo-claude.mjs") : join(base, "plugins", name + ".mjs");
		return { id, root, roots, module };
	});
}
