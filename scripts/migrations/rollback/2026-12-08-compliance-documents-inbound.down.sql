-- Rollback of 2026-12-08-compliance-documents-inbound (COMPLIANCE-DOCS-IN). Loses only RawProd's copy of the
-- fact that RAC OS documents exist; RAC OS still holds the documents, and replaying its events restores it.
-- @target: main
drop trigger if exists compliance_document_fact_append_only on sales.compliance_document_fact;
drop table if exists sales.compliance_document_fact;
delete from public.schema_migrations where id like '2026-12-08-compliance-documents-inbound%';
