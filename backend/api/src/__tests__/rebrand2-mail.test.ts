/** REBRAND-2 (E30, E31): RawProd's own emails carry the house layout beside the plain text, and nothing else changes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import 'reflect-metadata';
import { mailHtml } from '../notify/mail-html.js';
import { EmailNotifierService } from '../notify/email-notifier.service.js';

const base = { heading: 'Purchase order PO-1', text: ['Dear A & B <Oils>,', 'Please acknowledge it.'], facts: [['poNumber', 'PO-1']] as Array<[string, string]> };

test('the logo is a hosted picture on a configured https origin, else the name in type; never SVG or an embedded picture', () => {
  const h = mailHtml({ ...base, origin: 'https://factory.example/' });
  assert.match(h, /<img src="https:\/\/factory\.example\/logo\/raw-logo-abyss-320\.png"[^>]*alt="RAW Aroma Works"/);
  assert.ok(existsSync(new URL('../../../../web/logo/raw-logo-abyss-320.png', import.meta.url)));
  for (const origin of ['', 'http://x', 'https://x" onerror="1']) assert.doesNotMatch(mailHtml({ ...base, origin }), /<img|onerror/, origin);
  assert.match(mailHtml({ ...base, origin: '' }), /Research-led Aroma Works/);
  for (const x of [h, mailHtml({ ...base, origin: '' })]) { assert.doesNotMatch(x, /<svg|data:image|#A6692B|Raw Aroma Chem/i); assert.match(x, /Dear A &amp; B &lt;Oils&gt;,/); }
  if (process.env.MAIL_PROOF) writeFileSync(process.env.MAIL_PROOF, h);
});

test('an alert sends its plain text as before with the same words in the HTML, and no retired address when no portal is set', async () => {
  const sent: string[][] = [], rows: unknown[][] = [];
  const sql = Object.assign(async (_s: TemplateStringsArray, ...v: unknown[]) => { rows.push(v); return []; }, {});
  const transport = { send: async (...a: unknown[]) => { sent.push(a.map(String)); return { status: 'LOGGED' as const }; } };
  const n = new EmailNotifierService(sql as never, transport as never) as unknown as { condition(...a: unknown[]): Promise<void> };
  await n.condition('k', 't', 'Low stock', '3 materials are below reorder level.', { openRequirements: 3 }, ['owner'], 'Raise purchase requests.', 'Stock planning');
  const [, subject, body, html] = sent[0]!;
  assert.equal(subject, 'Low stock');
  for (const w of ['3 materials are below reorder level.', 'Raise purchase requests.', 'openRequirements']) { assert.ok(body!.includes(w)); assert.ok(html!.includes(w), w); }
  assert.doesNotMatch(body! + html!, /vercel\.app/);
  assert.ok(rows.some((v) => v.includes(body)), 'the log keeps the plain text');
  assert.doesNotMatch(readFileSync(new URL('../notify/email-notifier.service.ts', import.meta.url), 'utf8'), /vercel\.app/);
});
