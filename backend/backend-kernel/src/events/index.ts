export { EventBus, type DomainEvent, type EventHandler } from './event-bus.js';
export { OutboxPublisher } from './outbox.publisher.js';
export { OutboxModule, type OutboxModuleOptions } from './outbox.module.js';
export {
  OUTBOX_SOURCES,
  provideOutboxSources,
  type OutboxSource,
  type OutboxSourceSpec,
  type OutboxTable,
} from './outbox.registry.js';
export {
  recordOutbox,
  type EventDescriptor,
  type OutboxWriter,
} from './outbox.recorder.js';
export {
  emitBridgeOutbound,
  emitBridgeToRequirement,
  emitBridgeManualEvent,
  bridgeProductCode,
  type BridgeEmitTx,
} from './bridge-emit.js';
export {
  assertNotHeld, activeFinishedHold, emitLotHeld, emitLotHoldReleased, emitRecallStarted, fgLotsOfSubject,
  FG_LOT_HELD, FG_LOT_HOLD_RELEASED, FG_LOT_RECALL_STARTED, LOT_HOLD_AGGREGATE_TYPE, RECALL_AGGREGATE_TYPE,
  type LotHoldSubject, type ActiveHold,
} from './lot-hold-gate.js'; /* FA-2, BR-2 */
export { assertNotMacerating, macerationOnTransition, macerationProgress, restEndedAt, emitRestStarted } from './maceration-gate.js';
export {
  SCOPE_LADDER,
  OPS,
  evaluateRules,
  validateBody,
  describeRule,
  describeCondition,
  type RuleScope,
  type ConditionOp,
  type Condition,
  type Rule,
  type PolicyBody,
  type Evaluation,
} from './policy-engine.js';
export {
  MACERATION_REST,
  QC_REFERENCE_REQUIRED,
  FILL_LOT_SERVER_ASSIGNED,
  CONTINUITY_SUPPLIER_CHANGE,
  FACTORY_RULE_KEYS,
  FACTORY_RULE_DEFAULTS,
  FACTORY_ENFORCEMENT_VERSION,
  restRuleProblems,
  referenceRuleProblems,
  lotRuleProblems,
  supplierChangeRuleProblems,
  factoryRuleProblems,
  isFactoryRuleKey,
  restRuleInForce,
  referenceRuleInForce,
  lotRuleInForce,
  factoryRuleReading,
  factoryRulesStateWire,
  type PolicyVersionRow,
  type FactoryRuleKey,
  type RestRule,
  type ReferenceRule,
  type LotRule,
  type SupplierChangeRule,
  type RuleInForce,
} from './factory-rules.js';
export {
  CONTINUITY_SUPPLIER_RULE,
  SUPPLIER_RULE_DEFAULT,
  supplierRuleProblems,
  continuityKey,
  changeKinds,
  recordBatchContinuity,
  recordReferenceContinuity,
  type ContinuityInputs,
  type ContinuityComponents,
  type ContinuityResult,
  type MaterialChangeKind,
  type SupplierRule,
} from './continuity.js';
export { emitPurchaseOrderFact, emitPurchaseOrderCancelled, emitGoodsReceiptFact, emitPurchaseOrderDeliveryDateChanged,
  emitDebitNoteRaised, emitVendorQcRejected, DEBIT_NOTE_RAISED, VENDOR_QC_REJECTED } from './payables-facts.js';
// BR-3, BR-4, BR-5: types RAC OS has built but not deployed are queued only when RAWPROD_BRIDGE_SEND turns them on.
export { BRIDGE_SEND_ENV, BRIDGE_TYPES_AWAITING_RAC_OS, bridgeSendOn, anyBridgeSendOn, BLEND_STATION_SEND, blendStationSendOn } from './bridge-gate.js';
export {
  REQUIREMENT_BLOCKED, REQUIREMENT_UNBLOCKED, REQUIREMENT_ETA_CHANGED, REQUIREMENT_SIGNAL_TYPES, FACTORY_BLOCK_CODES,
  markRequirementBlocked, emitRequirementUnblocked, noteRequirementEta, dayDiff, type FactoryBlockCode, type EtaBasis,
} from './requirement-signals.js';
export { emitStationFacts } from './station-facts.js'; // FOUR-STATIONS
// PROM-3 / PROM-6: one batch's process record, as ALEMBIC is told it.
export { qcPromiseBlockOf, restRecordOf, fgPromiseBlockOf } from './lot-promise.js';
export {
  recordProduceAlert,
  type ProduceAlertInput,
  type ProduceAlertKind,
} from './produce-alert.js';
export {
  WEIGHING_TOLERANCE, plantTolerancePct, weighingToleranceProblems, weighingToleranceBodyProblems,
  resolveWeighingTolerance, weighingToleranceFor, type ToleranceCtx, type ToleranceResolved,
} from './weighing-tolerance.js'; /* FA-7 */
export {
  BLEND_MINUTES, MAX_BLEND_MINUTES, blendMinutesProblems, blendMinutesBodyProblems, resolveBlendMinutes, blendMinutesFor,
  DEFAULT_BLEND_MINUTES, askedBlendMinutes, BLEND_SLOWDOWN, DEFAULT_BLEND_SLOWDOWN, blendSlowdownProblems, blendSlowdownBodyProblems,
  resolveBlendSlowdown, blendSlowdownFor, type BlendSlowdown,
  type BlendMinutesCtx, type BlendMinutesResolved,
} from './blend-minutes.js';
