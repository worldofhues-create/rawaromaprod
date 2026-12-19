-- Rollback for 2026-12-19-new-rp1-debit-note-settle (NEW-RP-1). Drops the send and settlement columns
-- and their checks. Rows marked SENT or SETTLED go back to RAISED first (the status column is older
-- than this migration and stays; a SENT/SETTLED value would mean nothing once the columns are gone).
-- Roll the DebitNoteService change back with this: it reads and writes these columns.

-- @target: main

update procurement.debit_note set status = 'RAISED' where status in ('SENT', 'SETTLED');
drop index if exists procurement.debit_note_open_idx;
alter table procurement.debit_note drop constraint if exists debit_note_settled_chk;
alter table procurement.debit_note drop constraint if exists debit_note_sent_chk;
alter table procurement.debit_note drop constraint if exists debit_note_status_chk;
alter table procurement.debit_note drop column if exists settle_note;
alter table procurement.debit_note drop column if exists settled_paise;
alter table procurement.debit_note drop column if exists settlement_ref;
alter table procurement.debit_note drop column if exists settlement_kind;
alter table procurement.debit_note drop column if exists settled_by;
alter table procurement.debit_note drop column if exists settled_dt;
alter table procurement.debit_note drop column if exists sent_to;
alter table procurement.debit_note drop column if exists sent_via;
alter table procurement.debit_note drop column if exists sent_by;
alter table procurement.debit_note drop column if exists sent_dt;

-- Clear the ledger rows, or the next deploy of the same code skips the migration (HOST-LOCK-2).
delete from public.schema_migrations where id like '2026-12-19-new-rp1-debit-note-settle%';
