/**
 * MAP-RP-4 (owner, 23 Dec 2026): goods ADDED from this day on may be saved unfinished and may not be
 * used in a batch until they are complete. A product on file before it is not judged again: it goes on
 * being made and packed as it was, and the Factory setup checklist lists what it lacks.
 */
export const COMPLETE_FROM = '2026-12-23T00:00:00+05:30';
/** Was a product with this created_dt added under the rule? An unknown date is not. */
export const addedUnderTheRule = (created: Date | string | null | undefined): boolean =>
  created != null && new Date(created).getTime() >= Date.parse(COMPLETE_FROM);
