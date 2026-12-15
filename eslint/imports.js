// 仅为这些组合入口开放原生能力，避免将整个产品目录暴露给调用方
export const entries = [
	[["web/server"], "web/cache", "ReplayCache"],
	[["web/server"], "web/assets", "assets"],
	[["web/server"], "codex/catalog", "readCatalog"],
	[["web/server"], "claude/catalog", "readClaudeCatalog"],
	[["web/server"], "ued/catalog", "HostDirectory"],
	[["web/cache"], "ued/catalog", "type HostDirectory", "type IHostSources"],
	[["web/cache"], "web/worker", "type ILoaded", "type TQuery", "type IReply"],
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
	// 第一阶段，读取、遮盖和产品路由
	[["claude/source", "claude/source.test", "ued/catalog", "ued/native", "ued/replay", "web/cache", "web/server", "web/worker"],
		"codex/rollout", "ReadFailure"],
	[["claude/source", "claude/source.test", "ued/catalog", "ued/changes", "ued/changes.test", "ued/replay", "web/cache"],
		"codex/source", "sourceStamp"],
	[["claude/catalog", "claude/events", "ued/catalog", "ued/changes", "ued/protocol", "ued/replay", "replay/model"],
		"replay/privacy", "protectLine"],
	[["ued/observations"], "web/providers", "providers"],

	// 第二阶段，只允许已使用的目录与回放类型
	[["claude/catalog", "ued/catalog", "web/server"], "codex/catalog", "type ICatalog", "type ISessionInfo"],
	[["web/protocol"], "codex/catalog", "type ISessionInfo"],
	[["claude/events.test", "ued/coverage", "ued/coverage.test"], "replay/model", "type IEntry"],
	[["claude/server.test", "ued/server.test", "web/app"], "replay/model", "type IRecordLine"],
	[["codex/replay.test", "replay/build", "web/protocol"], "replay/model", "type IReplay"],
	[["claude/events"], "replay/model", "type IEntry", "type IRecordLine", "type IRound"],
	[["replay/stream"], "replay/model", "type IEntry", "type IRound"],
	[["claude/replay"], "replay/model", "type IOrigin", "type IReplay", "type IRound"],
	[["replay/client", "ued/observations"], "replay/model", "type IEntry", "type IOrigin", "type IRecordLine", "type IReplay", "type IRound"],
	[["replay/view"], "replay/model", "type IEntry", "type IOrigin", "type IRecordLine"],
	[["ued/native"], "replay/model", "type IEntry", "type IOrigin", "type IRecordLine", "type IReplay"],
	[["ued/replay"], "replay/model", "type IEntry", "type IRecordLine", "type IReplay", "type IRound"],
	[["web/cache", "web/worker"], "replay/model", "type IRecordLine", "type IReplay"],

	// 第三阶段，随 buildReplay 迁回 Codex 一起移除
	[["replay/model"], "codex/reconstruct", "isCall", "localStart"],
	[["replay/model"], "codex/relations", "relate", "type IRelation"],
	[["replay/model"], "codex/rollout", "type IEvidence"],
	[["replay/model"], "codex/source", "type ISourceFile"],
	[["codex/replay.test", "replay/build", "ued/native", "web/worker"], "replay/model", "buildReplay"],
];

// 集成测试使用明确的服务入口和样本，避免放开整个 Web 层
export const integration = [
	[["claude/server.test", "codex/server.test", "ued/server.test", "web/browser.test"], "web/server", "createApp"],
	[["claude/server.test", "ued/server.test"], "web/protocol", "type IChangeResult", "type IDirectory", "type ILoaded", "type ISearchResult"],
	[["codex/cache.test"], "web/cache", "ReplayCache"],
	[["codex/replay.test"], "replay/build", "renderPage"],
	[["ued/server.test", "web/browser.test"], "claude/fixture", "sampleClaude"],
	[["web/browser.test"], "ued/fixture", "sampleHost"],
];
