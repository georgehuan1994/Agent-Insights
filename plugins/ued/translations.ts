import { pluginLabels, type TTranslations } from "@agent-insights/sdk";

// 展示标题与诊断词典随插件版本发布，原始记录和索引继续使用解析时的值
export const translations = {
	trackedSession: { zh: "文件追踪 · {session}", en: "File tracking · {session}" },
	fileManifestReferencesAMissingIndex: { zh: "文件变更清单仍有记录，但实际索引已缺失", en: "File manifest references a missing index" },
	indexIdentityOrVersionMismatch: { zh: "索引身份或版本不符", en: "Index identity or version mismatch" },
	missingTrackingPath: { zh: "文件追踪缺少路径", en: "Missing tracking path" },
	invalidShardName: { zh: "无效的分片名称", en: "Invalid shard name" },
	shardReplaced: { zh: "分片已更换", en: "Shard replaced" },
	missingOrMismatchedFileChangeShard: { zh: "文件变更分片缺失或身份不符", en: "Missing or mismatched file change shard" },
	batchCountMismatch: { zh: "批次计数不符", en: "Batch count mismatch" },
	multipleLiveToolCandidatesForFile: { zh: "文件批次有多个实时工具候选", en: "Multiple live tool candidates for file batch" },
	fileTracking: { zh: "文件追踪 ·", en: "File tracking ·" },
	unableToReadSessionHistory: { zh: "无法读取会话历史", en: "Unable to read session history" },
	unableToReadWindowLog: { zh: "无法读取窗口日志", en: "Unable to read window log" },
	unableToVerifyChangeIndex: { zh: "无法验证变更索引", en: "Unable to verify change index" },
	hostContext: { zh: "宿主上下文", en: "Host context" },
	permission: { zh: "权限", en: "Permission" },
	context: { zh: "上下文", en: "Context" },
	acpMethod: { zh: "ACP 方法", en: "ACP method" },
	method: { zh: "协议方法", en: "Protocol method" },
	channel: { zh: "连接", en: "Connection" },
	session: { zh: "宿主会话", en: "Host session" },
	inner: { zh: "原生会话", en: "Native session" },
	toolCallId: { zh: "工具调用标识", en: "Tool call ID" },
	messageId: { zh: "消息标识", en: "Message ID" },
	origin: { zh: "来源", en: "Origin" },
	hostRelations: { zh: "宿主关联", en: "Host relations" },
	windowSkippedLargeFrames: { zh: "窗口省略了大帧", en: "Window skipped large frames" },
	cannotDecodeProtocolFrame: { zh: "无法解码协议帧", en: "Cannot decode protocol frame" },
	multipleRequestsCoverThisFrameAll: { zh: "多个请求覆盖此帧，保留所有候选", en: "Multiple requests cover this frame. All candidates retained." },
	toolDeclarationMissingOrAmbiguous: { zh: "工具声明缺失或不唯一", en: "Tool declaration missing or ambiguous" },
	noUniqueCompatibleRpcEndpoint: { zh: "未找到唯一兼容的 RPC 端点", en: "No unique compatible RPC endpoint" },
} satisfies TTranslations;

/** 保持 API 1 索引语言固定，工作台按显式消息键重新渲染 */
export const localized = pluginLabels(translations, "zh");
