/**
 * NEW-RP-1 -- supplier debit notes: listed, sent and settled.
 *
 * The receiving audit raises `procurement.debit_note` for goods rejected or short at receipt
 * (receiving.service.ts, debitNoteLines). Until now that was the end of it: the kiosk showed the number
 * once and no screen listed it, so purchase had nothing to chase the vendor with and the money owed
 * back to us was invisible.
 *
 *   list     open first (RAISED, SENT), then settled, newest first within each; a cursor page; the open
 *            total in integer paise (summary). PO number and vendor name for the person chasing it.
 *   sent     how (email, WhatsApp, post, by hand) and to whom. Recorded, not sent from here: RawProd
 *            sends no mail to vendors.
 *   settle   the vendor's credit note, a refund or replacement goods, its reference, and the paise
 *            settled. Below the amount needs the reason the rest is let go. Final.
 *
 * Both writes follow the supplier-payments pattern (payment-release.service.ts): the row is locked FOR
 * UPDATE, the transition is guarded (a repeat is 409, never a second effect), and who and when are kept
 * on the row; the table's checks refuse a settled row with no reference even if a caller skipped this
 * service. Permissions are the supplier-payment ones (procurement:po_payment_release:*): the same
 * people who pay the vendor recover from them. Money: integer paise, never a float.
 */
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Sql } from 'postgres';
import { PG_CLIENT, type AuthPrincipal } from '@core/backend-kernel';
import { isoOf } from '../pg-timestamp.js';

export const SENT_VIA = ['EMAIL', 'WHATSAPP', 'POST', 'BY_HAND'] as const;
export const SETTLEMENT_KINDS = ['CREDIT_NOTE', 'REFUND', 'REPLACEMENT'] as const;
type Status = 'RAISED' | 'SENT' | 'SETTLED';

export interface DebitNoteRow {
  debitNoteId: string; debitNoteNumber: string; status: Status;
  purchaseOrderId: string; poNumber: string; vendorId: string | null; vendorName: string | null;
  amountPaise: number; reason: string; lines: unknown; raisedAt: string; raisedBy: string | null;
  sentAt: string | null; sentBy: string | null; sentVia: string | null; sentTo: string | null;
  settledAt: string | null; settledBy: string | null; settlementKind: string | null; settlementRef: string | null;
  settledPaise: number | null; settleNote: string | null;
}

interface Raw {
  debit_note_id: string; debit_note_number: string; status: Status; purchase_order_id: string; po_number: string | null;
  vendor_id: string | null; vendor_name: string | null; amount_paise: string; reason: string; lines: unknown;
  created_dt: Date | string; created_by: string | null; sent_dt: Date | string | null; sent_by: string | null;
  sent_via: string | null; sent_to: string | null; settled_dt: Date | string | null; settled_by: string | null;
  settlement_kind: string | null; settlement_ref: string | null; settled_paise: string | null; settle_note: string | null;
  open_rank: number; cursor_t: string;
}

const map = (r: Raw): DebitNoteRow => ({
  debitNoteId: r.debit_note_id, debitNoteNumber: r.debit_note_number, status: r.status,
  purchaseOrderId: r.purchase_order_id, poNumber: r.po_number ?? '', vendorId: r.vendor_id, vendorName: r.vendor_name,
  amountPaise: Number(r.amount_paise), reason: r.reason, lines: r.lines, raisedAt: isoOf(r.created_dt), raisedBy: r.created_by,
  sentAt: r.sent_dt ? isoOf(r.sent_dt) : null, sentBy: r.sent_by, sentVia: r.sent_via, sentTo: r.sent_to,
  settledAt: r.settled_dt ? isoOf(r.settled_dt) : null, settledBy: r.settled_by, settlementKind: r.settlement_kind,
  settlementRef: r.settlement_ref, settledPaise: r.settled_paise === null ? null : Number(r.settled_paise), settleNote: r.settle_note,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TS_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:?\d{2})?|Z)$/;
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function encodeCursor(rank: number, t: string, id: string) {
  return Buffer.from(JSON.stringify({ r: rank, t, id }), 'utf8').toString('base64url');
}
function decodeCursor(c: string): { r: number; t: string; id: string } | null {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { r?: unknown; t?: unknown; id?: unknown };
    if ((v.r !== 0 && v.r !== 1) || typeof v.t !== 'string' || !TS_RE.test(v.t) || typeof v.id !== 'string' || !UUID_RE.test(v.id)) return null;
    return { r: v.r, t: v.t, id: v.id };
  } catch { return null; }
}

@Injectable()
export class DebitNoteService {
  constructor(@Inject(PG_CLIENT) private readonly sql: Sql) {}

  async list(opts: { status?: string; purchaseOrderId?: string; limit?: number; cursor?: string } = {}) {
    const n = Math.min(Math.max(1, Math.floor(Number.isFinite(opts.limit) ? Number(opts.limit) : 50)), 200);
    const where: string[] = [];
    const params: unknown[] = [];
    const bind = (v: unknown) => { params.push(v); return '$' + params.length; };
    const st = String(opts.status ?? '').toUpperCase();
    if (st === 'OPEN') where.push(`d.status <> 'SETTLED'`);
    else if (st === 'RAISED' || st === 'SENT' || st === 'SETTLED') where.push(`d.status = ${bind(st)}`);
    else if (st && st !== 'ALL') throw new BadRequestException("'status' is OPEN, RAISED, SENT, SETTLED or ALL.");
    if (opts.purchaseOrderId) {
      if (!UUID_RE.test(opts.purchaseOrderId)) throw new BadRequestException("'purchaseOrderId' is not a purchase order id.");
      where.push(`d.purchase_order_id = ${bind(opts.purchaseOrderId)}::uuid`);
    }
    // Open first, then settled; newest first within each. The key is (rank, created_dt desc, id desc).
    const rank = `(case when d.status = 'SETTLED' then 1 else 0 end)`;
    if (opts.cursor) {
      const c = decodeCursor(opts.cursor);
      if (!c) throw new BadRequestException('That cursor is not one this list gave out. Start again from the first page.');
      const r = bind(c.r), t = bind(c.t), id = bind(c.id);
      where.push(`(${rank} > ${r}::int or (${rank} = ${r}::int and (d.created_dt, d.debit_note_id) < (${t}::timestamptz, ${id}::uuid)))`);
    }
    const lim = bind(n + 1);
    const rows = (await this.sql.unsafe(
      `select d.debit_note_id::text, d.debit_note_number, d.status, d.purchase_order_id::text, p.po_number, d.vendor_id::text, v.vendor_name,
              d.amount_paise::text, d.reason, d.lines, d.created_dt, d.created_by, d.sent_dt, d.sent_by, d.sent_via, d.sent_to,
              d.settled_dt, d.settled_by, d.settlement_kind, d.settlement_ref, d.settled_paise::text, d.settle_note,
              ${rank} as open_rank, d.created_dt::text as cursor_t
         from procurement.debit_note d
         left join procurement.purchase_order p on p.purchase_order_id = d.purchase_order_id
         left join procurement.vendor_details v on v.vendor_id = d.vendor_id
        ${where.length ? 'where ' + where.join(' and ') : ''}
        order by open_rank, d.created_dt desc, d.debit_note_id desc
        limit ${lim}`,
      params as never[],
    )) as unknown as Raw[];
    const more = rows.length > n;
    const page = rows.slice(0, n);
    const last = page[page.length - 1];
    return {
      items: page.map(map),
      nextCursor: more && last ? encodeCursor(Number(last.open_rank), last.cursor_t, last.debit_note_id) : null,
    };
  }

  /** What vendors still owe us on open debit notes, in integer paise, and how many. Its own route: the
   *  response envelope turns a cursor page into its items, so a total beside them would be dropped. */
  async summary() {
    const [t] = (await this.sql`select coalesce(sum(amount_paise), 0)::bigint::text as open, count(*)::int as n
                                 from procurement.debit_note where status <> 'SETTLED'`) as unknown as Array<{ open: string; n: number }>;
    return { openPaise: Number(t?.open ?? 0), openCount: Number(t?.n ?? 0) };
  }

  private async locked<T>(id: string, fn: (row: { status: Status; amount: number }, tx: Sql) => Promise<T>): Promise<T> {
    if (!UUID_RE.test(id)) throw new NotFoundException('Debit note not found.');
    return this.sql.begin(async (tx) => {
      const [r] = (await tx`select status, amount_paise::text as amount from procurement.debit_note where debit_note_id = ${id}::uuid for update`) as unknown as Array<{ status: Status; amount: string }>;
      if (!r) throw new NotFoundException('Debit note not found.');
      return fn({ status: r.status, amount: Number(r.amount) }, tx as unknown as Sql);
    }) as Promise<T>;
  }

  async markSent(id: string, body: Record<string, unknown>, principal: AuthPrincipal) {
    const via = text(body.via, 12).toUpperCase();
    const to = text(body.to, 200);
    if (!(SENT_VIA as readonly string[]).includes(via)) throw new BadRequestException('Say how it was sent: EMAIL, WHATSAPP, POST or BY_HAND.');
    if (!to) throw new BadRequestException('Say to whom it was sent (the vendor\'s email, number or person).');
    return this.locked(id, async (row, tx) => {
      if (row.status !== 'RAISED') throw new ConflictException(`This debit note is already ${row.status.toLowerCase()}.`);
      const [u] = await tx`update procurement.debit_note set status = 'SENT', sent_dt = now(), sent_by = ${principal.userId}, sent_via = ${via}, sent_to = ${to}
                            where debit_note_id = ${id}::uuid returning debit_note_id::text as "debitNoteId", status`;
      return u as { debitNoteId: string; status: Status };
    });
  }

  async settle(id: string, body: Record<string, unknown>, principal: AuthPrincipal) {
    const kind = text(body.kind, 12).toUpperCase();
    const reference = text(body.reference, 100);
    const paise = body.settledPaise;
    const note = text(body.note, 1000);
    if (!(SETTLEMENT_KINDS as readonly string[]).includes(kind)) throw new BadRequestException('Say how the vendor settled it: a credit note, a refund or replacement goods.');
    if (!reference) throw new BadRequestException('Enter the reference: the vendor\'s credit note number, the refund UTR or the replacement GRN.');
    if (typeof paise !== 'number' || !Number.isSafeInteger(paise) || paise <= 0) throw new BadRequestException('The amount settled must be a whole number of paise above 0.');
    return this.locked(id, async (row, tx) => {
      if (row.status === 'SETTLED') throw new ConflictException('This debit note is already settled.');
      if (paise > row.amount) throw new BadRequestException(`That is more than the debit note: at most ₹${(row.amount / 100).toFixed(2)}.`);
      if (paise < row.amount && !note) throw new BadRequestException(`Settling ₹${(paise / 100).toFixed(2)} of ₹${(row.amount / 100).toFixed(2)}: say why the rest is let go.`);
      const [u] = await tx`update procurement.debit_note set status = 'SETTLED', settled_dt = now(), settled_by = ${principal.userId},
                              settlement_kind = ${kind}, settlement_ref = ${reference}, settled_paise = ${paise}, settle_note = ${note || null}
                            where debit_note_id = ${id}::uuid returning debit_note_id::text as "debitNoteId", status, settled_paise::text as "settledPaise"`;
      return { ...(u as { debitNoteId: string; status: Status }), settledPaise: Number((u as { settledPaise: string }).settledPaise) };
    });
  }
}
