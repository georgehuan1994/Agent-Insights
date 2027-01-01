export { definePlugin } from "./plugin.js";
export { pluginTranslations, pluginLabels } from "./localization.js";
export { localizePreview } from "./decoder/trace.js";
export { defineProduct } from "./product.js";
export { ContractError } from "./validation/contract.js";
export { validateSerializable } from "./validation/serializable.js";
export { validateMessages, validateMessageRef } from "./validation/messages.js";
export { validatePlugin } from "./validation/plugin.js";
export { analyzeCommand } from "./commands.js";
export { redactSecrets, redactValues } from "./redaction.js";

// 标准插件从统一入口获取所需类型，解码器声明单独列在下方
export type { IRootDeclaration, ISourceProvider, IPlugin } from "./plugin.js";
export type {
	ISourceLine, ISessionHelpers, IMessage, IEventHelpers, IFiles, IPluginRoot, IPluginContext,
} from "./context.js";
export type { IResource, ISQLite } from "./resource.js";
export type { ISessionDescriptor, IEntryPoint } from "./session.js";
export type { ITraceBatch, IActor } from "./trace.js";
export type { IEntity, TEntityStatus, IMessageRole } from "./entity.js";
export type { IScope, ITime, ICorrelationKey } from "./scope.js";
export type { IEvidenceRef } from "./evidence.js";
export type {
	TFact, TFactOf, IFactBase, TCoverage, IProposalFact, IInvocationFact, IExecutionFact, IObservationFact,
	IReceiptFact, IEffectFact,
} from "./fact.js";
export type { TAction, IResourceTarget, IAction } from "./action.js";
export type { TOutcome, IResult, IResultSummary } from "./result.js";
export type { TRef, ILink, IKeyReference } from "./relation.js";
export type { IArtifact, IRevision } from "./revision.js";
export type { TMeasurementMode, IMeasurement } from "./measurement.js";
export type { IDiagnostic } from "./diagnostic.js";
export type {
	TArgKind, TPlural, IMessageDefinition, IMessageRef, TDisplayText, ILocalizedMessage, IPreviewMessage,
	TTranslations,
} from "./localization.js";
export type { IContributions, IField, IMetric, ITrack, IColumn, IInspector } from "./contribution.js";
export type {
	IAnalysisBatch, TResolution, IRequestResolution, IOperation, IIdentityRow, IIdentityIssue, ISnapshotTables,
	IReadonlySnapshot,
} from "./analysis.js";
export type { ICommandAnalysis, IStaticStep } from "./commands.js";

// 产品插件在映射为标准批次之前使用的解码契约
export type {
	ISourceDecoder, IDecoderSource, IDecodedEntryPoint, IDecodedSessionDescriptor, IDecodedContributions,
} from "./decoder/source.js";
export type {
	IDecoderContext, IDecoderFiles, IDecodedSourceLine, IDecoderSessionHelpers, IDecoderEventHelpers,
	IDecodedMessage,
} from "./decoder/context.js";
export type {
	IDecodedTraceBatch, IDecodedEntity, IDecodedEvidenceRef, IRelation, IDecodedRevision, IDecodedMeasurement,
	IDecodedDiagnostic,
} from "./decoder/trace.js";
export type { TSemanticMapper } from "./decoder/product.js";
