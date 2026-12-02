/**
 * FIX-RP — two QC read-outs the round history already holds, as pure functions.
 *
 *   releaseRecommendation (Test_Cases E119)  after a held batch passes its retest, say so with the
 *       evidence (the failed round kept as it was, the passing round, that a second person took it,
 *       the spec version both were judged on). It RECOMMENDS: lifting the hold stays a person's act
 *       with a reason (LotTraceService.release), because a QC officer's judgement is required.
 *   recurringFailures (Test_Cases P33)  the same checkpoint failing on the same product across
 *       batches, and raw lots of one material or one supplier failing incoming QC more than once.
 *       A signal names the records and the next step; it carries no formula content (no share, no
 *       quantity), only checkpoint names, product codes, material codes and supplier names.
 */

export interface RoundFact {
  roundNo: number;
  decision: string;
  failed: string[];
  inspectorId: string;
  stage?: string | null;
  specVersion?: number | null;
}
export interface ActiveHold { lotHoldId: string; reason: string; source?: string | null }

export interface ReleaseRecommendation {
  recommend: 'LIFT_HOLD';
  holdId: string;
  evidence: string[];
  originalFailedRounds: Array<{ roundNo: number; decision: string; failed: string[] }>;
  passingRound: number;
  next: string;
}

/** Decisions that held the batch and that a later passing round answers. */
const RETESTABLE = ['HOLD_RETEST'];

export function releaseRecommendation(rounds: RoundFact[], hold: ActiveHold | null, names: (id: string) => string = (id) => id): ReleaseRecommendation | null {
  if (!hold || !rounds.length) return null;
  const last = rounds[rounds.length - 1]!;
  if (last.decision !== 'APPROVE') return null;
  const held = rounds.filter((r) => RETESTABLE.includes(r.decision));
  if (!held.length) return null;
  const evidence: string[] = [];
  for (const r of held) evidence.push(`Round ${r.roundNo} (${r.decision}) failed ${r.failed.map(names).join(', ') || 'no checkpoint'}: kept on file as recorded.`);
  evidence.push(`Round ${last.roundNo} passed every checkpoint${last.specVersion != null ? ` of spec version ${last.specVersion}` : ''}.`);
  const sameInspector = held.some((r) => r.inspectorId === last.inspectorId);
  if (sameInspector) return null; // a retest by the same person is refused upstream; never recommend on one
  evidence.push('The retest was taken by a different QC person from the round it answers.');
  return {
    recommend: 'LIFT_HOLD', holdId: hold.lotHoldId, evidence,
    originalFailedRounds: held.map((r) => ({ roundNo: r.roundNo, decision: r.decision, failed: r.failed.map(names) })),
    passingRound: last.roundNo,
    next: 'A QC person lifts the hold with this evidence as the reason; the release then goes out on the COA path.',
  };
}

export interface CheckpointFailure { productId: string; productCode: string | null; checkpointName: string; batchNumber: string | null; oilBatchId: string }
export interface LotRejection { materialId: string | null; materialCode: string | null; vendorId: string | null; vendorName: string | null; lotNumber: string | null; rmBatchId: string }
export interface RecurringSignal {
  kind: 'CHECKPOINT' | 'MATERIAL' | 'SUPPLIER';
  key: string;
  label: string;
  count: number;
  records: string[];
  next: string;
}

export function recurringFailures(input: { checkpointFailures: CheckpointFailure[]; lotRejections: LotRejection[] }, min = 2): RecurringSignal[] {
  const out: RecurringSignal[] = [];
  const group = <T>(rows: T[], key: (r: T) => string | null, rec: (r: T) => string, distinct: (r: T) => string) => {
    const m = new Map<string, { rows: T[]; seen: Set<string> }>();
    for (const r of rows) {
      const k = key(r);
      if (!k) continue;
      const g = m.get(k) ?? { rows: [], seen: new Set<string>() };
      if (!g.seen.has(distinct(r))) { g.seen.add(distinct(r)); g.rows.push(r); }
      m.set(k, g);
    }
    return [...m.entries()].filter(([, g]) => g.rows.length >= min).map(([k, g]) => ({ k, rows: g.rows, records: g.rows.map(rec) }));
  };
  for (const g of group(input.checkpointFailures, (r) => `${r.productId}|${r.checkpointName.trim().toLowerCase()}`, (r) => r.batchNumber ?? r.oilBatchId, (r) => r.oilBatchId)) {
    const f = g.rows[0]!;
    out.push({ kind: 'CHECKPOINT', key: g.k, label: `${f.checkpointName} on ${f.productCode ?? 'product ' + f.productId.slice(0, 8)}`, count: g.rows.length, records: g.records,
      next: `"${f.checkpointName}" failed on ${g.rows.length} batches of this product: open a CAPA on the process, not another rework.` });
  }
  for (const g of group(input.lotRejections, (r) => r.materialId, (r) => r.lotNumber ?? r.rmBatchId, (r) => r.rmBatchId)) {
    const f = g.rows[0]!;
    out.push({ kind: 'MATERIAL', key: g.k, label: f.materialCode ?? 'material ' + String(f.materialId).slice(0, 8), count: g.rows.length, records: g.records,
      next: `${g.rows.length} lots of this material failed incoming QC: review its specification and its suppliers.` });
  }
  for (const g of group(input.lotRejections, (r) => r.vendorId, (r) => r.lotNumber ?? r.rmBatchId, (r) => r.rmBatchId)) {
    const f = g.rows[0]!;
    out.push({ kind: 'SUPPLIER', key: g.k, label: f.vendorName ?? 'supplier ' + String(f.vendorId).slice(0, 8), count: g.rows.length, records: g.records,
      next: `${g.rows.length} lots from this supplier failed incoming QC: raise it with the supplier and weigh it at the next award.` });
  }
  return out.sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
}
