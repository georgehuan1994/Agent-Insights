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
];

// 迁移时与原导入一起删除，测试会检查每项是否仍有实际引用
export const migration = [
	// 第三阶段，随 buildReplay 迁回 Codex 一起移除
	[["replay/model"], "codex/reconstruct", "isCall", "localStart"],
	[["replay/model"], "codex/relations", "relate", "type IRelation"],
	[["replay/model"], "codex/rollout", "type TEvidence"],
	[["replay/model"], "codex/source", "type ISourceFile"],
	[["codex/replay.test", "replay/build", "ued/native", "web/worker"], "replay/model", "buildReplay"],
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
