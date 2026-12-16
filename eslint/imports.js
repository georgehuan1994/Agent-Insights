// 仅为这些组合入口开放原生能力，避免将整个产品目录暴露给调用方
export const entries = [
	[["web/server/index"], "web/server/cache", "ReplayCache"],
	[["web/server/index"], "web/server/assets", "assets"],
	[["web/server/index"], "web/server/codex", "createCodexApi"],
	[["web/server/index"], "web/server/claude", "createClaudeApi"],
	[["web/server/index"], "web/server/ued", "createUedApi"],
	[["web/server/index"], "ued/catalog", "HostDirectory"],
	[["web/server/codex"], "codex/catalog", "readCatalog"],
	[["web/server/claude"], "claude/catalog", "readClaudeCatalog"],
	[["web/server/ued"], "ued/catalog", "type HostDirectory"],
	[["web/server/codex", "web/server/claude", "web/server/ued"], "web/server/snapshot", "querySnapshot"],
	[["web/server/codex", "web/server/claude", "web/server/ued", "web/server/snapshot"], "web/server/cache", "type ReplayCache"],
	[["web/server/cache"], "ued/catalog", "type HostDirectory", "type IHostSources"],
	[["web/server/cache"], "web/server/worker", "type TWorkerLoaded", "type TQuery", "type TReply", "type TResult"],
	[["web/server/worker"], "ued/catalog", "type IHostSources"],
	[["web/server/worker"], "ued/replay", "buildHostReplay", "observeNative"],
	[["web/server/cache", "web/server/worker"], "claude/source", "childStamp"],
	[["ued/native", "web/server/worker"], "claude/replay", "buildClaudeReplay"],
	[["ued/native"], "claude/source", "scanClaude"],
	[["ued/native"], "codex/source", "scanRollouts"],
	[["ued/native", "web/server/worker"], "codex/source", "iterateLocalSession", "type ISourceFile"],
	[["replay/build"], "codex/source", "findRollout", "loadSession"],
	[["replay/build", "ued/native", "web/server/worker"], "codex/replay", "buildReplay"],
];

// 集成测试使用明确的服务入口和样本，避免放开整个 Web 层
export const integration = [
	[["web/contracts.test"], "web/server/worker", "type TQuery", "type TReply", "type TResult", "type TWorkerLoaded"],
	[["claude/server.test", "codex/server.test", "ued/server.test", "web/browser.test"], "web/server/index", "createApp"],
	[["claude/server.test", "ued/server.test"], "web/protocol", "type IChangeResult", "type TDirectory", "type ILoaded", "type ISearchResult"],
	[["codex/cache.test"], "web/server/cache", "ReplayCache"],
	[["codex/replay.test"], "replay/build", "renderPage"],
	[["ued/server.test", "web/browser.test"], "claude/fixture", "sampleClaude"],
	[["web/browser.test"], "ued/fixture", "sampleHost"],
];
