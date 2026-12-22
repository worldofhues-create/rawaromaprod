/**
 * FormulaDirectoryService — the Vault's answers to the main app box's NON-recipe formula reads,
 * which that box used to make by joining `formula.*` tables that do not exist in its database
 * (dashboard runs, the finished-good trace, the formula-access audit). Served to the main box over
 * the signed internal channel (`vault-port-internal.controller.ts`), and on the Vault box itself
 * for the Vault console's access-audit screen.
 *
 * WHAT CROSSES, AND WHAT NEVER DOES:
 *   - formula CODE, version number and lifecycle status, and a formula event's TYPE and time. The
 *     dashboards already show the code to every caller (the chain-of-custody "formula" stage).
 *   - never the formula NAME. The main box used to show `formula_master.formula_name` only to a
 *     caller holding `formula:actual:read` — the Vault plaintext permission that only
 *     formulator/vault_approver hold (scripts/ra-roles.ts VAULT_PLAINTEXT_PERMISSION, §107: "no
 *     implicit formula plaintext ... Vault authority is separately granted"), and the dashboard's
 *     own rule is "identity lives at the vault, the floor sees anonymised codes". Product identity
 *     is therefore Vault-authority data: it stays in the Vault console, and the main box shows the
 *     code instead. The Vault cannot check the end user's permission on this channel (it trusts
 *     the signed caller), so a name the main box may only show to some callers is not sent at all.
 *   - never an event's REMARKS (free text an approver typed while reviewing a recipe — it can
 *     name materials or amounts), never composition, percentages or material identities.
 *   - the access audit (`accessAudit`) returns the hash-chained `formula.audit_events` rows the
 *     Vault console's audit screen shows. It is gated by `formula:actual:read` wherever it is
 *     served (the Vault route, and the main box's route before it calls the Vault). The actor's
 *     email is not known here (it lives in the main database's `iam.user_master`); the main box
 *     adds it, the Vault console shows the actor id.
 */
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import { VaultService } from './vault.service.js';
import { FORMULA_DB, formulaSchema, type FormulaDb } from './formula.tokens.js';

const { formulaMaster, formulaVersion, formulaEventHist, auditEvents } = formulaSchema;

/** A formula version as the main box may label it. No name. */
export interface FormulaVersionLabel {
  formulaVersionId: string;
  formulaId: string | null;
  formulaCode: string | null;
  versionNumber: number | null;
  status: string | null;
}

/** A formula as the main box may label it. No name. */
export interface FormulaLabel {
  formulaId: string;
  formulaCode: string | null;
  /**
   * Lane produce (2026-09-29): the formula's CURRENT version when it is APPROVED or LOCKED — the
   * one a master run may be started against — as id + number only; null when there is none (no
   * current version, or it is still a draft/under review). What the "Produce next" plan uses to
   * pre-fill a run and to say, plainly, that no approved formula exists yet. An old Vault that
   * does not send it reads as null (no approved formula) on the main box.
   */
  approvedVersion?: { formulaVersionId: string; versionNumber: number | null } | null;
  /**
   * MAP-RP-2: present only when `retiredMaterialIds` was asked and there is an approved version.
   * true: none of its ingredients is among them; false: at least one is (never which, nor how many);
   * null: the Vault could not tell. An older Vault does not send it, which reads as "could not tell".
   */
  ingredientsActive?: boolean | null;
}

export interface FormulaLabelsQuery {
  formulaVersionIds: string[];
  formulaIds: string[];
  /** The materials the main box no longer has in use; asks for `ingredientsActive` on each formula. */
  retiredMaterialIds?: string[];
  /** Also return the dashboard's "recent" block (the first formula codes + the latest events). */
  recent?: boolean;
}

export interface FormulaLabels {
  versions: FormulaVersionLabel[];
  formulas: FormulaLabel[];
  recent: {
    /** Up to RECENT_FORMULA_CODES formula codes, in code order (the dashboard's formula stage). */
    formulaCodes: string[];
    /** Up to RECENT_EVENTS formula lifecycle events, newest first: type + time only. */
    events: Array<{ eventType: string | null; eventDt: string | null }>;
  } | null;
}

/** One row of the Vault's access audit, as both audit screens show it. */
export interface AccessAuditRow {
  id: string;
  action: string;
  entityType: string;
  entityId: string | null;
  actorId: string | null;
  /** The actor's email: null on the Vault (no user directory there); the main box fills it. */
  actor: string | null;
  ip: string | null;
  requestId: string | null;
  occurredAt: string;
  reason: string | null;
  result: string;
}

export interface AccessAuditPage {
  items: AccessAuditRow[];
  nextCursor: string | null;
  /** How many events of the asked kind the log holds; present only when a kind was asked. */
  total?: number;
}

/** The Vault console's two audit screens, by action prefix (SWEEP-VAULT-3). They were filtered in
 *  the browser over one mixed page, so a busy floor's picklist reads pushed every human read off
 *  the Access audit and the headline was what one page happened to hold; the server owns the
 *  split now, and counts it. */
export const AUDIT_KIND_PREFIXES = {
  access: ['formula.actual.read', 'formula.version.approve', 'formula.version.reject', 'formula.version.finalized', 'formula.version.submitted_for_review', 'formula.version.locked', 'formula.version.superseded', 'formula.copy.', 'formula.created', 'formula.version.created', 'formula.ingredients.sealed', 'formula.stage', 'formula.compliance.'],
  production: ['formula.floor.read', 'formula.picklist.read', 'formula.manufacturing_instruction.resolve'],
} as const;
export type AuditKind = keyof typeof AUDIT_KIND_PREFIXES;
export const AUDIT_KINDS = Object.keys(AUDIT_KIND_PREFIXES) as AuditKind[];

/** `?kind=` of both boxes' access-audit routes: absent is every event, as before; anything unknown
 *  is a 400, never a silent "every event" a screen would headline as its own kind. */
export function auditKind(kind?: string): AuditKind | null {
  if (kind === undefined || kind === '') return null;
  if ((AUDIT_KINDS as string[]).includes(kind)) return kind as AuditKind;
  throw new BadRequestException(`kind must be one of ${AUDIT_KINDS.join(', ')}`);
}

/** One formula as the main box's formula list shows it (lane vaultsetup: the Factory's
 *  "New product" Formula dropdown and the product -> formula link). No name. */
export interface FormulaDirectoryEntry {
  formulaId: string;
  formulaCode: string | null;
  status: string | null;
  /** The current APPROVED/LOCKED version (id + number), as FormulaLabel.approvedVersion. */
  approvedVersion: { formulaVersionId: string; versionNumber: number | null } | null;
  /** The highest version number and its status ("v2 · REVIEW"). */
  latestVersionNumber: number | null;
  latestVersionStatus: string | null;
}

export interface FormulaDirectoryPage {
  items: FormulaDirectoryEntry[];
  nextCursor: string | null;
}

/** Upper bound on one directory page. */
export const MAX_DIRECTORY_PAGE = 500;

export const RECENT_FORMULA_CODES = 3;
export const RECENT_EVENTS = 5;
/** Upper bound on ids per labels call (the dashboard asks for at most a dozen). */
export const MAX_LABEL_IDS = 200;
/** Upper bound on the retired materials one labels call may name. */
export const MAX_RETIRED_IDS = 10_000;

/** Upper bound on the offset cursor (it crosses the signed channel as at most 9 digits). */
export const MAX_AUDIT_OFFSET = 999_999_999;

/** The bounds the main box's AuditService always applied (limit 1..500, an offset cursor where
 *  anything unparseable reads as 0), shared by both boxes' routes. */
export function accessAuditBounds(limit?: number, cursor?: string | null): { limit: number; offset: number } {
  const lim = Math.min(Math.max(1, Math.trunc(Number(limit) || 100)), 500);
  const offset = Math.min(Math.max(0, parseInt(cursor || '0', 10) || 0), MAX_AUDIT_OFFSET);
  return { limit: lim, offset };
}

const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

@Injectable()
export class FormulaDirectoryService {
  /** Approved versions never change, so each is unsealed (and audited) once per process, not once per
   *  nightly check. Ids only, in the Vault's own memory. */
  private readonly madeOf = new Map<string, ReadonlySet<string>>();

  constructor(
    @Inject(FORMULA_DB) private readonly db: FormulaDb,
    @Optional() @Inject(VaultService) private readonly vault?: Pick<VaultService, 'approvedMaterialIds'>,
  ) {}

  /** Is every ingredient of this approved version still in use? null: could not tell. */
  private async ingredientsActive(formulaVersionId: string, retired: ReadonlySet<string>): Promise<boolean | null> {
    try {
      let ids = this.madeOf.get(formulaVersionId);
      if (!ids) {
        const read = await this.vault?.approvedMaterialIds(formulaVersionId);
        if (!read || read.size === 0) return null;
        this.madeOf.set(formulaVersionId, (ids = read));
      }
      for (const id of ids) if (retired.has(id)) return false;
      return true;
    } catch {
      return null; // said as "could not tell"; the reason may name the formula, so it goes nowhere
    }
  }

  async labels(query: FormulaLabelsQuery): Promise<FormulaLabels> {
    const versionIds = [...new Set(query.formulaVersionIds)].slice(0, MAX_LABEL_IDS);
    const formulaIds = [...new Set(query.formulaIds)].slice(0, MAX_LABEL_IDS);

    const versions = versionIds.length
      ? await this.db
          .select({
            formulaVersionId: formulaVersion.formulaVersionId,
            formulaId: formulaVersion.formulaId,
            formulaCode: formulaMaster.formulaCode,
            versionNumber: formulaVersion.versionNumber,
            status: formulaVersion.status,
          })
          .from(formulaVersion)
          .leftJoin(formulaMaster, eq(formulaMaster.formulaId, formulaVersion.formulaId))
          .where(inArray(formulaVersion.formulaVersionId, versionIds))
      : [];

    const formulaRows = formulaIds.length
      ? await this.db
          .select({
            formulaId: formulaMaster.formulaId,
            formulaCode: formulaMaster.formulaCode,
            currentVersionId: formulaMaster.currentVersionId,
            currentVersionNumber: formulaVersion.versionNumber,
            currentVersionStatus: formulaVersion.status,
          })
          .from(formulaMaster)
          .leftJoin(formulaVersion, eq(formulaVersion.formulaVersionId, formulaMaster.currentVersionId))
          .where(inArray(formulaMaster.formulaId, formulaIds))
      : [];
    const formulas: FormulaLabel[] = formulaRows.map((f) => ({
      formulaId: f.formulaId,
      formulaCode: f.formulaCode,
      approvedVersion:
        f.currentVersionId && (f.currentVersionStatus === 'APPROVED' || f.currentVersionStatus === 'LOCKED')
          ? { formulaVersionId: f.currentVersionId, versionNumber: f.currentVersionNumber ?? null }
          : null,
    }));
    if (query.retiredMaterialIds) {
      const retired = new Set(query.retiredMaterialIds.map((id) => id.trim().toLowerCase()));
      for (const f of formulas) if (f.approvedVersion) f.ingredientsActive = await this.ingredientsActive(f.approvedVersion.formulaVersionId, retired);
    }

    let recent: FormulaLabels['recent'] = null;
    if (query.recent) {
      const codes = await this.db
        .select({ formulaCode: formulaMaster.formulaCode })
        .from(formulaMaster)
        .orderBy(formulaMaster.formulaCode)
        .limit(RECENT_FORMULA_CODES);
      const events = await this.db
        .select({ eventType: formulaEventHist.eventType, eventDt: formulaEventHist.eventDt })
        .from(formulaEventHist)
        .orderBy(desc(formulaEventHist.eventDt))
        .limit(RECENT_EVENTS);
      recent = {
        formulaCodes: codes.map((c) => c.formulaCode).filter((c): c is string => !!c),
        events: events.map((e) => ({ eventType: e.eventType ?? null, eventDt: iso(e.eventDt) })),
      };
    }

    return {
      versions: versions.map((v) => ({ ...v, formulaCode: v.formulaCode ?? null })),
      formulas,
      recent,
    };
  }

  /**
   * The formula list, by code (offset-paged like the access audit): code, status, the approved
   * version and the latest version's number + status. Never a name, never content.
   */
  async directory(limit?: number, cursor?: string | null): Promise<FormulaDirectoryPage> {
    const lim = Math.min(Math.max(1, Math.trunc(Number(limit) || 100)), MAX_DIRECTORY_PAGE);
    const offset = Math.min(Math.max(0, parseInt(cursor || '0', 10) || 0), MAX_AUDIT_OFFSET);
    const rows = (await this.db.execute(sql`
      select m.formula_id::text as formula_id, m.formula_code, m.status,
             cv.formula_version_id::text as current_id, cv.version_number as current_number, cv.status as current_status,
             lv.version_number as latest_number, lv.status as latest_status
        from formula.formula_master m
        left join formula.formula_version cv on cv.formula_version_id = m.current_version_id
        left join lateral (
          select v.version_number, v.status from formula.formula_version v
           where v.formula_id = m.formula_id order by v.version_number desc nulls last limit 1
        ) lv on true
       order by m.formula_code nulls last, m.formula_id
       limit ${lim} offset ${offset}
    `)) as unknown as Array<{
      formula_id: string; formula_code: string | null; status: string | null;
      current_id: string | null; current_number: number | null; current_status: string | null;
      latest_number: number | null; latest_status: string | null;
    }>;
    const items: FormulaDirectoryEntry[] = rows.map((r) => ({
      formulaId: r.formula_id,
      formulaCode: r.formula_code,
      status: r.status,
      approvedVersion:
        r.current_id && (r.current_status === 'APPROVED' || r.current_status === 'LOCKED')
          ? { formulaVersionId: r.current_id, versionNumber: r.current_number ?? null }
          : null,
      latestVersionNumber: r.latest_number ?? null,
      latestVersionStatus: r.latest_status ?? null,
    }));
    return { items, nextCursor: items.length === lim ? String(offset + lim) : null };
  }

  /**
   * The access audit, newest first, offset-paged exactly as the main box's route always was. The
   * caller's reason and allow/refuse result come from the row's `after` snapshot
   * (VaultService.writeAudit; not part of the hash chain).
   */
  async accessAudit(limit?: number, cursor?: string | null, kind?: AuditKind | null): Promise<AccessAuditPage> {
    const { limit: lim, offset } = accessAuditBounds(limit, cursor);
    // starts_with, not LIKE: '_' in 'manufacturing_instruction' is a LIKE wildcard.
    const prefixes = kind ? AUDIT_KIND_PREFIXES[kind] : null;
    const ofKind = prefixes
      ? sql`exists (select 1 from unnest(${`{${prefixes.join(',')}}`}::text[]) p where starts_with(${auditEvents.action}, p))`
      : undefined;
    const rows = await this.db
      .select({
        id: auditEvents.id,
        action: auditEvents.action,
        entityType: auditEvents.entityType,
        entityId: auditEvents.entityId,
        actorId: auditEvents.actorId,
        ip: auditEvents.ip,
        requestId: auditEvents.requestId,
        occurredAt: auditEvents.occurredAt,
        reason: sql<string | null>`${auditEvents.after} ->> 'reason'`,
        result: sql<string>`coalesce(${auditEvents.after} ->> 'result', 'allow')`,
      })
      .from(auditEvents)
      .where(ofKind)
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.chainSeq))
      .limit(lim)
      .offset(offset);
    const items: AccessAuditRow[] = rows.map((r) => ({
      id: r.id,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId ?? null,
      actorId: r.actorId ?? null,
      actor: null,
      ip: r.ip ?? null,
      requestId: r.requestId ?? null,
      occurredAt: iso(r.occurredAt) ?? '',
      reason: r.reason ?? null,
      result: r.result ?? 'allow',
    }));
    if (!ofKind) return { items, nextCursor: items.length === lim ? String(offset + lim) : null };
    const [c] = (await this.db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(ofKind));
    const total = Number(c?.n ?? 0);
    return { items, nextCursor: offset + items.length < total ? String(offset + lim) : null, total };
  }
}
