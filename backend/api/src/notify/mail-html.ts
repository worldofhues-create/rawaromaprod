/**
 * REBRAND-2 (E30, E31): the HTML part of RawProd's own emails. The plain text stays the record and is sent
 * beside it, word for word as before; this only sets the same words in the house layout: the logo, one Lab
 * Silver line, the text, the facts as a table, the company at the foot. Tables and inline CSS, 600 px, no
 * SVG and no embedded picture (mail clients drop both). Colours and company facts come from the one brand
 * source, web/brand-marks.js.
 */
import { brand } from '../floor-ops/label-render.js';

export interface MailParts {
  heading: string;
  /** Paragraphs, in order. */
  text: string[];
  facts?: Array<[string, string]>;
  /** The https origin that serves /logo/*, or '' when none is configured: the name is then set in type. */
  origin: string;
  link?: { label: string; url: string } | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const SANS = 'Manrope,system-ui,Arial,sans-serif';
const MONO = "'JetBrains Mono',ui-monospace,Menlo,monospace";
const TBL = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

export function mailHtml(m: MailParts): string {
  const { COLOUR: C, HOUSE } = brand();
  const p = (s: string) => `<p style="margin:0 0 16px;font-family:${SANS};font-size:16px;line-height:26px;color:${C.abyss};">${esc(s)}</p>`;
  const origin = /^https:\/\/[^\s"'<>]+$/.test(m.origin) ? m.origin.replace(/\/+$/, '') : '';
  const logo = origin
    ? `<img src="${esc(origin)}/logo/raw-logo-abyss-320.png" width="150" height="60" alt="RAW Aroma Works" style="display:block;border:0;width:150px;height:auto;font-family:${SANS};font-size:16px;font-weight:700;color:${C.abyss};">`
    : `<span style="font-family:${SANS};font-size:16px;line-height:24px;font-weight:700;color:${C.abyss};">${esc(HOUSE.name)}</span>`;
  const facts = m.facts?.length
    ? `<table ${TBL} style="margin:0 0 20px;">${m.facts.map(([k, v]) => `<tr><td width="38%" valign="top" style="padding:6px 12px 6px 0;font-family:${SANS};font-size:14px;line-height:22px;color:${C.gunmetal};">${esc(k)}</td><td valign="top" style="padding:6px 0;font-family:${MONO};font-size:14px;line-height:22px;color:${C.abyss};word-break:break-word;">${esc(v)}</td></tr>`).join('')}</table>` : '';
  const link = m.link && /^https:\/\//.test(m.link.url)
    ? `<p style="margin:0 0 8px;"><a href="${esc(m.link.url)}" style="display:inline-block;padding:12px 24px;border-radius:10px;background-color:${C.abyss};color:${C.white};font-family:${SANS};font-size:16px;font-weight:600;text-decoration:none;">${esc(m.link.label)}</a></p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(m.heading)}</title></head>` +
    `<body style="margin:0;padding:0;background-color:${C.white};"><table ${TBL}><tr><td align="center"><table ${TBL} style="max-width:600px;margin:0 auto;">` +
    `<tr><td style="padding:28px 24px 20px;border-bottom:1px solid ${C.silver};">${logo}</td></tr>` +
    `<tr><td style="padding:28px 24px;"><h1 style="margin:0 0 20px;font-family:${SANS};font-size:24px;line-height:30px;font-weight:700;color:${C.abyss};">${esc(m.heading)}</h1>${m.text.map(p).join('')}${facts}${link}</td></tr>` +
    `<tr><td style="padding:0 24px 32px;font-family:${SANS};font-size:14px;line-height:22px;color:${C.gunmetal};">${[HOUSE.name, HOUSE.address, HOUSE.phone, HOUSE.email, HOUSE.web].map(esc).join('<br>')}</td></tr>` +
    `</table></td></tr></table></body></html>`;
}
