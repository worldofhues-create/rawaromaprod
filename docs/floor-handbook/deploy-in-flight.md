# Work in progress on the day the floor gates arrive (C25d, C28, C31, C25f, COMPLIANCE-DOCS-IN)

This release adds gates to the floor. Work that was already past a gate at the deploy must not be stuck behind
it, and nothing may be recorded that nobody saw. Migration `2026-12-09-in-flight-at-deploy` handles the two
cases that would otherwise strand work. Everything else needs one person at the station.

## Done by the migration (audited: `platform.audit_events`, action `*.recorded_at_deploy`)

| What was in flight | What the migration records | What you will see | What to do |
|---|---|---|---|
| A shipment PACKED, DOCS READY, AWB ASSIGNED or HELD, never put on the despatch shelf (there was no shelf) | One shelf row at location **AT-DEPLOY**, typed, with the reason "where it stands was not recorded" | Logistics shows *on shelf AT-DEPLOY* and lets you check its cartons | Nothing, or a packer scans its real shelf location (the latest put wins) |
| A floor batch off the mixer (floor job DONE) with no blend on record, that is already at or past QC 1 (a QC record, maceration, a COA, filled or packed, or released) | One blend row at station **AT-DEPLOY**, started and ended at the deploy, with the note that its blend time is not known | It is not on the Blend queue | Nothing |
| A floor batch off the mixer with no blend and **no QC record yet** | Nothing: it still goes on the blending machine | It is on the Blend queue; QC 1 refuses it until it is blended | Blend it: scan the MIXED label, end the blend, the READY FOR QC label prints |

## Not done by the migration: one action at the station

| What was in flight | What happens | What to do |
|---|---|---|
| A floor job at **Verify** or **Mix** | The station asks for the PICKED (at Verify) or VERIFIED (at Mix) label before the next step | Scan the label on the tote. If it cannot be scanned, type it with a reason |
| A floor batch still at **Mix** | When mixed it goes to the Blend station like any new batch | Blend it: scan the MIXED label, end the blend, the READY FOR QC label prints |
| A batch waiting for **QC 1** | QC reads the batch's label before QC 1 | Scan the batch label (it carries the batch number) |
| **Labels owed** | The list shows labels from the last 14 days that never printed, or were sent to the browser and never confirmed | Reprint each, or confirm "Yes, it printed" if it did. Nothing is confirmed on your behalf |
| A **customer return** already on its way | Returns arrive only once RAC OS sends `customer.return.authorised`, which it does not do yet | Receive it as before until RAC OS sends returns |
| **Compliance documents** | The dispatch pack lists what RAC OS has sent. Until RAC OS sends `compliance.documents.available`, it says no document is on file, and it names every lot as having no COA | Check the documents in RAC OS as before. The list fills once RAC OS sends the event |

## Rolling back

`rollback/2026-12-09-in-flight-at-deploy.down.sql` removes only its ledger row. The AT-DEPLOY rows go with
their tables if the C28 and C25d migrations are rolled back. A re-apply records nothing that is already there.
