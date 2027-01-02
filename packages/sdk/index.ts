export { definePlugin } from "./plugin.js";
export { pluginTranslations, pluginLabels, localizePreview } from "./localization.js";
export { ContractError } from "./validation/contract.js";
export { validateSerializable } from "./validation/serializable.js";
export { validateMessages, validateMessageRef } from "./validation/messages.js";
export { validatePlugin } from "./validation/plugin.js";
export { analyzeCommand } from "./commands.js";
export { redactSecrets, redactValues } from "./redaction.js";

// 来源插件与分析插件共用标准活动和事实类型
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
