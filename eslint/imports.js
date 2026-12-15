// 仅为这些组合入口开放原生能力，避免将整个产品目录暴露给调用方
export const entries = [
	[["web/server"], "web/cache", "ReplayCache"],
	[["web/server"], "web/assets", "assets"],
	[["web/server"], "codex/catalog", "readCatalog"],
	[["web/server"], "claude/catalog", "readClaudeCatalog"],
	[["web/server"], "ued/catalog", "HostDirectory"],
	[["web/cache"], "ued/catalog", "type HostDirectory", "type IHostSources"],
	[["web/cache"], "web/worker", "type TWorkerLoaded", "type TQuery", "type TReply", "type TResult"],
	[["web/worker"], "ued/catalog", "type IHostSources"],
	[["web/worker"], "ued/replay", "buildHostReplay", "observeNative"],
	[["web/cache", "web/worker"], "claude/source", "childStamp"],
	[["ued/native", "web/worker"], "claude/replay", "buildClaudeReplay"],
	[["ued/native"], "claude/source", "scanClaude"],
	[["ued/native"], "codex/source", "scanRollouts"],
	[["ued/native", "web/worker"], "codex/source", "iterateLocalSession", "type ISourceFile"],
	[["replay/build"], "codex/source", "findRollout", "loadSession"],
	[["replay/build", "ued/native", "web/worker"], "codex/replay", "buildReplay"],
];

// 集成测试使用明确的服务入口和样本，避免放开整个 Web 层
export const integration = [
	[["web/contracts.test"], "web/worker", "type TQuery", "type TReply", "type TResult", "type TWorkerLoaded"],
	[["claude/server.test", "codex/server.test", "ued/server.test", "web/browser.test"], "web/server", "createApp"],
	[["claude/server.test", "ued/server.test"], "web/protocol", "type IChangeResult", "type TDirectory", "type ILoaded", "type ISearchResult"],
	[["codex/cache.test"], "web/cache", "ReplayCache"],
	[["codex/replay.test"], "replay/build", "renderPage"],
	[["ued/server.test", "web/browser.test"], "claude/fixture", "sampleClaude"],
	[["web/browser.test"], "ued/fixture", "sampleHost"],
];
