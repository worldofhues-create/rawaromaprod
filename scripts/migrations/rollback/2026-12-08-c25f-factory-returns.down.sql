-- Rollback of 2026-12-08-c25f-factory-returns (C25f). DESTRUCTIVE for the factory's return record: export
-- sales.factory_return, sales.factory_return_line and sales.factory_return_event first. The RETURN_RESTOCK
-- contra rows in packaging.finished_goods_batch_consumption are NOT removed: they are stock that physically
-- came back; reverse one, if ever, with a CANCELLED status and a reason, never by deleting it.
-- @target: main
drop trigger if exists factory_return_event_append_only on sales.factory_return_event;
drop table if exists sales.factory_return_event;
drop table if exists sales.factory_return_line;
drop table if exists sales.factory_return;
delete from public.schema_migrations where id like '2026-12-08-c25f-factory-returns%';
