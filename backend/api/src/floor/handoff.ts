/**
 * C31 (b) — the next station checks the previous station's label before work starts.
 *
 * A container moves on only with its label. The station that receives it reads the label the
 * station before printed (the PICKED or VERIFIED label on the tote, the MIXED label on the batch,
 * the READY FOR QC label after blending) and the read is kept: what was read, at which stage, by
 * whom, and whether it was SCANNED or TYPED. A typed code is allowed (a scanner dies, a label is
 * smudged) but it carries a reason, because a typed code is exactly how an unlabelled container
 * would move on silently. Until a check is on file the station's first write is refused, in words
 * that say which label to read.
 *
 *   VERIFY  reads the PICKED label (the tote, or the job number when no tote was scanned)
 *   MIX     reads the VERIFIED label (the same tote or job number)
 *   BLEND   reads the MIXED label (the batch number)
 *   QC1     reads the READY FOR QC label (the batch number)
 *
 * Pure SQL over the caller's transaction; no NestJS state.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Sql, TransactionSql } from 'postgres';
import { uuidv7 } from '@core/data-kernel';
import { scanCode } from './scan-code.js';

export type HandoffStage = 'VERIFY' | 'MIX' | 'BLEND' | 'QC1';
export type HandoffSubject = 'FLOOR_JOB' | 'OIL_BATCH';

/** system-led-operations.md 3.3: a reason has at least eight non-space characters. */
export const MIN_TYPED_REASON = 8;

/** Which label each stage reads, in the words the screen uses. */
export const LABEL_READ: Record<HandoffStage, string> = {
  VERIFY: 'the PICKED label on the tote',
  MIX: 'the VERIFIED label on the tote',
  BLEND: 'the MIXED label on the batch',
  QC1: 'the READY FOR QC label on the batch',
};

/**
 * How the code reached the screen. web/scan-input.js marks each scan field `wedge` (a keyboard-wedge
 * scanner), `camera`, or `typed`. Anything not plainly a scan is TYPED: fail closed, so a code nobody
 * scanned always needs its reason.
 */
export function handoffMethod(source: unknown): 'SCAN' | 'TYPED' {
  const s = String(source ?? '').trim().toLowerCase();
  return s === 'wedge' || s === 'camera' || s === 'scan' || s === 'scanner' ? 'SCAN' : 'TYPED';
}

export interface HandoffInput {
  subjectType: HandoffSubject;
  subjectId: string;
  stage: HandoffStage;
  /** The codes the previous label carries: any one of them answers (case does not matter). */
  expected: Array<string | null | undefined>;
  code: unknown;
  source: unknown;
  reason: unknown;
  by: string;
}

/** Records one check. Refuses a code that is not this container's label, and a typed code without a reason. */
export async function recordHandoff(tx: Sql | TransactionSql, h: HandoffInput) {
  const code = scanCode(h.code);
  if (!code) throw new BadRequestException(`Scan ${LABEL_READ[h.stage]}.`);
  const expected = h.expected.map((x) => String(x ?? '').trim()).filter(Boolean);
  if (!expected.length) throw new ConflictException('This container has no label code on file to check against. A supervisor reprints its label first.');
  if (!expected.some((x) => x.toUpperCase() === code.toUpperCase())) {
    throw new ConflictException(`${code} is not this container's label. Read ${LABEL_READ[h.stage]} (${expected.join(' or ')}).`);
  }
  const method = handoffMethod(h.source);
  const reason = String(h.reason ?? '').trim().slice(0, 300);
  if (method === 'TYPED' && reason.replace(/\s/g, '').length < MIN_TYPED_REASON) {
    throw new BadRequestException('A typed code needs a reason (at least 8 characters): why could the label not be scanned?');
  }
  const [row] = await tx<{ id: string; at: string }[]>`
    insert into production.floor_handoff (floor_handoff_id, subject_type, subject_id, stage, code, method, reason, checked_by)
    values (${uuidv7()}, ${h.subjectType}, ${h.subjectId}, ${h.stage}, ${code}, ${method}, ${method === 'TYPED' ? reason : null}, ${h.by})
    returning floor_handoff_id::text as id, checked_at::text as at`;
  return { handoffId: row!.id, stage: h.stage, code, method, reason: method === 'TYPED' ? reason : null, checkedAt: row!.at };
}

/** The latest check at a stage, or null. */
export async function lastHandoff(sql: Sql | TransactionSql, subjectId: string, stage: HandoffStage) {
  const [r] = await sql<{ code: string; method: string; reason: string | null; checked_by: string; checked_at: string }[]>`
    select code, method, reason, checked_by, checked_at::text from production.floor_handoff
     where subject_id = ${subjectId} and stage = ${stage} order by checked_at desc limit 1`;
  return r ? { code: r.code, method: r.method, reason: r.reason, checkedBy: r.checked_by, checkedAt: r.checked_at } : null;
}

/** Refuses the station's write until the previous label was read here. */
export async function assertHandoff(sql: Sql | TransactionSql, subjectId: string, stage: HandoffStage, name: string): Promise<void> {
  if (await lastHandoff(sql, subjectId, stage)) return;
  throw new ConflictException(`Read ${LABEL_READ[stage]} of ${name} before you start: scan it (a typed code needs a reason).`);
}
