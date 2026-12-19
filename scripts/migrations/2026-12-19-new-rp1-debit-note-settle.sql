-- Migration: 2026-12-19-new-rp1-debit-note-settle (NEW-RP-1). A supplier debit note is sent and settled.
--
-- procurement.debit_note was written by the receiving audit (short or rejected goods) with status
-- RAISED and never read again: no list, no record that it went to the vendor, no record of how the
-- vendor settled it. This adds who sent it, how and to whom, and the settlement (the vendor's credit
-- note, a refund or replacement goods), its reference and the paise settled.
--
-- ADDITIVE. Nullable columns; every existing row is RAISED and stays so. The status check names the
-- three states; the settled check makes a SETTLED row carry its kind, reference, paise and person, and
-- a settlement below the amount carry the reason the rest was let go. Money: integer paise.
-- Rollback: scripts/migrations/rollback/2026-12-19-new-rp1-debit-note-settle.down.sql

-- @target: main

alter table procurement.debit_note add column if not exists sent_dt timestamptz;
alter table procurement.debit_note add column if not exists sent_by varchar(255);
alter table procurement.debit_note add column if not exists sent_via varchar(12);
alter table procurement.debit_note add column if not exists sent_to varchar(200);
alter table procurement.debit_note add column if not exists settled_dt timestamptz;
alter table procurement.debit_note add column if not exists settled_by varchar(255);
alter table procurement.debit_note add column if not exists settlement_kind varchar(12);
alter table procurement.debit_note add column if not exists settlement_ref varchar(100);
alter table procurement.debit_note add column if not exists settled_paise bigint;
alter table procurement.debit_note add column if not exists settle_note text;
do $$ begin
  alter table procurement.debit_note add constraint debit_note_status_chk check (status in ('RAISED', 'SENT', 'SETTLED'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table procurement.debit_note add constraint debit_note_sent_chk check (
    sent_dt is null or (sent_via in ('EMAIL', 'WHATSAPP', 'POST', 'BY_HAND') and length(trim(coalesce(sent_to, ''))) > 0 and sent_by is not null));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table procurement.debit_note add constraint debit_note_settled_chk check (
    status <> 'SETTLED' or (
      settlement_kind in ('CREDIT_NOTE', 'REFUND', 'REPLACEMENT') and length(trim(coalesce(settlement_ref, ''))) > 0
      and settled_by is not null and settled_dt is not null
      and settled_paise > 0 and settled_paise <= amount_paise
      and (settled_paise = amount_paise or length(trim(coalesce(settle_note, ''))) > 0)));
exception when duplicate_object then null; end $$;
create index if not exists debit_note_open_idx on procurement.debit_note (created_dt desc) where status <> 'SETTLED';
