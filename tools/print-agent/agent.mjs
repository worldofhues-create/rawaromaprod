#!/usr/bin/env node
/**
 * RawProd print agent (lane pf-c, production-floor plan section 2 and 12.4).
 *
 * A small service on a PC or Raspberry Pi next to a label printer. It pairs like any device,
 * pulls its printer's jobs from RawProd, renders each job's ONE template definition in the
 * printer's language with web/label-render.js (the same file the browser fallback uses), sends it
 * to the printer, and answers printed / failed. Retries, backoff and parking are the server's:
 * the agent just reports what happened, so a job never prints twice because two agents guessed.
 *
 *   node tools/print-agent/agent.mjs pair --api https://rawfactory.example.com --code 123456
 *   node tools/print-agent/agent.mjs run  [--printer tcp://10.0.0.20:9100 | --printer lp:Zebra_ZD421 | --printer file:/dev/usb/lp0]
 *   node tools/print-agent/agent.mjs test  (prints a test label)
 *   node tools/print-agent/agent.mjs install-service  (Linux: a systemd unit that runs this file at boot)
 *
 * Printer transports:
 *   tcp://host:9100   raw socket (Zebra, TSC, Honeywell, Godex, TVS, Epson network models)
 *   lp:<queue>        the OS print queue (CUPS `lp -o raw`); PDF jobs go through the same queue
 *   file:<path>       a device file (/dev/usb/lp0) or a file, for a USB printer or a dry run
 *
 * The device token is kept in ~/.rawprod-print-agent.json (mode 600) and never printed. No
 * dependencies: Node 22 only.
 *
 * DV-2: this file is all a PC needs. The label renderer is downloaded from the console it is paired
 * with (the same static files the browser prints with: RENDERER_FILES), kept in
 * ~/.rawprod-print-agent/renderer for a restart while the network is down, and checked for a new
 * version every RENDERER_CHECK_MS while it runs, so a template change reaches every printer without
 * touching the PC. Every heartbeat reports AGENT_VERSION and the renderer's version, which the devices
 * list shows. A repository checkout still works as a last resort (development).
 * Windows: run `node agent.mjs run` under a service wrapper (NSSM or the Task Scheduler at startup).
 */
import { readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));

/** DV-2: bump with every change to this file; the devices list shows which PCs are behind. */
export const AGENT_VERSION = '2.0.1';
/** The renderer, in load order (as the page loads it). */
export const RENDERER_FILES = ['qrcode.js', 'label-pdf-font.js', 'brand-marks.js', 'label-render.js'];
export const RENDERER_CACHE = join(homedir(), '.rawprod-print-agent', 'renderer');
export const RENDERER_CHECK_MS = 10 * 60 * 1000;

/** DV-2: the renderer from its files' text, in RENDERER_FILES order; its version is a hash of them. */
export function rendererFromFiles(files) {
  const sandbox = { Buffer };
  const h = createHash('sha256');
  for (const name of RENDERER_FILES) {
    if (typeof files[name] !== 'string') throw new Error(`renderer file ${name} is missing`);
    h.update(name + '\n' + files[name] + '\n');
    runInNewContext(files[name], sandbox);
  }
  if (!sandbox.RaLabel || typeof sandbox.RaLabel.render !== 'function') throw new Error('the renderer did not load');
  return { renderer: sandbox.RaLabel, version: h.digest('hex').slice(0, 16) };
}

/** DV-2: download the renderer from the console this agent is paired with, and keep a copy. Every file
 *  or none: a half-downloaded renderer would print some labels with an old template. */
export async function fetchRenderer(cfg, { fetchImpl = fetch, cacheDir = RENDERER_CACHE } = {}) {
  const base = cfg.api.replace(/\/+$/, '');
  const files = {};
  for (const name of RENDERER_FILES) {
    const res = await fetchImpl(`${base}/${name}`, { method: 'GET', headers: {} });
    if (!res.ok) throw new Error(`could not download ${name} from ${base} (HTTP ${res.status})`);
    files[name] = await res.text();
  }
  const loaded = rendererFromFiles(files);
  mkdirSync(cacheDir, { recursive: true });
  for (const name of RENDERER_FILES) writeFileSync(join(cacheDir, name), files[name]);
  return loaded;
}

/** DV-2: the copy kept by the last download, for a restart while the console cannot be reached. */
export function loadCachedRenderer(cacheDir = RENDERER_CACHE) {
  const files = {};
  for (const name of RENDERER_FILES) {
    const p = join(cacheDir, name);
    if (!existsSync(p)) throw new Error(`no saved renderer (${name} missing in ${cacheDir})`);
    files[name] = readFileSync(p, 'utf8');
  }
  return rendererFromFiles(files);
}

/** DV-2: what every heartbeat says about this PC. */
export function heartbeatBody(rendererVersion) {
  return { agentVersion: AGENT_VERSION, rendererVersion };
}

/** DV-2: a systemd unit that runs this one file at boot and restarts it if it stops. */
export function systemdUnit(agentPath, nodePath = process.execPath) {
  return [
    '[Unit]', 'Description=RawProd label print agent', 'After=network-online.target', 'Wants=network-online.target', '',
    '[Service]', `ExecStart=${nodePath} ${agentPath} run`, 'Restart=always', 'RestartSec=5', '',
    '[Install]', 'WantedBy=default.target', '',
  ].join('\n');
}

/** The shared renderer from a repository checkout (development and tests; DV-2: not needed on a PC). */
export function loadRenderer(path = join(here, '..', '..', 'web', 'label-render.js')) {
  const sandbox = { Buffer };
  // SCAN-1: the QR encoder sits next to the renderer and loads first, as on the page.
  runInNewContext(readFileSync(join(dirname(path), 'qrcode.js'), 'utf8'), sandbox);
  // FONT-RP-5: the Manrope subset that label PDFs embed.
  runInNewContext(readFileSync(join(dirname(path), 'label-pdf-font.js'), 'utf8'), sandbox);
  runInNewContext(readFileSync(join(dirname(path), 'brand-marks.js'), 'utf8'), sandbox); // BRAND-6
  runInNewContext(readFileSync(path, 'utf8'), sandbox);
  return sandbox.RaLabel;
}

export const CONFIG_PATH = join(homedir(), '.rawprod-print-agent.json');
export function readConfig(path = CONFIG_PATH) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}
export function writeConfig(cfg, path = CONFIG_PATH) {
  writeFileSync(path, JSON.stringify(cfg, null, 2));
  chmodSync(path, 0o600);
}

async function call(cfg, method, path, body, fetchImpl = fetch) {
  const res = await fetchImpl(cfg.api.replace(/\/+$/, '') + path, {
    method,
    headers: { 'content-type': 'application/json', ...(cfg.token ? { 'x-device-token': cfg.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json && json.error && json.error.message) || `HTTP ${res.status}`);
  return json && json.data !== undefined ? json.data : json;
}

/** Sends bytes to the printer. Resolves when the printer (or the queue) accepted them. */
export function sendToPrinter(printer, bytes, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!printer) return reject(new Error('no printer configured (--printer)'));
    if (printer.startsWith('tcp://')) {
      const u = new URL(printer);
      const sock = connect({ host: u.hostname, port: Number(u.port || 9100) });
      const t = setTimeout(() => { sock.destroy(); reject(new Error('printer did not answer')); }, timeoutMs);
      sock.on('error', (e) => { clearTimeout(t); reject(e); });
      sock.on('connect', () => sock.end(bytes, () => { clearTimeout(t); resolve(); }));
    } else if (printer.startsWith('lp:')) {
      const lp = spawn('lp', ['-d', printer.slice(3), '-o', 'raw']);
      lp.on('error', reject);
      lp.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`lp exited ${code}`))));
      lp.stdin.end(bytes);
    } else if (printer.startsWith('file:')) {
      try { writeFileSync(printer.slice(5), bytes); resolve(); } catch (e) { reject(e); }
    } else reject(new Error(`unknown printer transport ${printer}`));
  });
}

/** One pull: take the next job, render, print, answer. Returns what happened (for logs and tests). */
export async function processOnce(cfg, { renderer, fetchImpl = fetch, send = sendToPrinter } = {}) {
  const L = renderer ?? loadRenderer();
  const { job } = await call(cfg, 'POST', '/v1/device-agent/print-jobs/next', {}, fetchImpl);
  if (!job) return { idle: true };
  let ok = true, error = null;
  try {
    const out = L.render(job.template, job.language, { dpi: cfg.dpi || 203 });
    const bytes = out.encoding === 'base64' ? Buffer.from(out.body, 'base64') : Buffer.from(out.body, 'utf8');
    await send(cfg.printer, bytes);
  } catch (e) {
    ok = false;
    error = String((e && e.message) || e).slice(0, 300);
  }
  const res = await call(cfg, 'POST', `/v1/device-agent/print-jobs/${job.printJobId}/result`, ok ? { ok: true } : { ok: false, error }, fetchImpl);
  return { printJobId: job.printJobId, ok, error, status: res.status };
}

export async function pair(api, code, fetchImpl = fetch) {
  const r = await call({ api }, 'POST', '/v1/device-agent/pair', { code, info: { agent: 'rawprod-print-agent', node: process.version } }, fetchImpl);
  return { api, token: r.token, deviceId: r.device.deviceId, station: r.device.station, name: r.device.name };
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === 'pair') {
    const api = arg('api'), code = arg('code');
    if (!api || !code) throw new Error('usage: agent.mjs pair --api <url> --code <6 digits>');
    const cfg = { ...readConfig(), ...(await pair(api, code)) };
    if (arg('printer')) cfg.printer = arg('printer');
    writeConfig(cfg);
    console.log(`Paired as "${cfg.name}" at ${cfg.station}. Token saved to ${CONFIG_PATH}.`);
    return;
  }
  if (cmd === 'install-service') {
    const dir = join(homedir(), '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    const unitPath = join(dir, 'rawprod-print-agent.service');
    writeFileSync(unitPath, systemdUnit(fileURLToPath(import.meta.url)));
    console.log(`Wrote ${unitPath}. Start it: systemctl --user enable --now rawprod-print-agent (and loginctl enable-linger $USER so it runs at boot).`);
    return;
  }
  const cfg = readConfig();
  if (arg('printer')) cfg.printer = arg('printer');
  if (!cfg.token) throw new Error('not paired: run `agent.mjs pair --api <url> --code <code>` first');
  // DV-2: the console's renderer, else the copy kept from the last download, else a checkout.
  let current;
  try { current = await fetchRenderer(cfg); }
  catch (e) {
    console.error('renderer:', e.message);
    try { current = loadCachedRenderer(); console.error('renderer: using the saved copy', current.version); }
    catch { current = { renderer: loadRenderer(), version: 'checkout' }; }
  }
  const renderer = current.renderer;
  if (cmd === 'test') {
    const t = renderer.build({ brand: 'RESEARCH-LED AROMA WORKS', title: 'TEST PRINT', lines: [['Station', cfg.station], ['Printer', cfg.name]], code: 'TEST-' + Date.now() }, arg('size') || '100x50');
    const out = renderer.render(t, arg('language') || 'zpl');
    await sendToPrinter(cfg.printer, out.encoding === 'base64' ? Buffer.from(out.body, 'base64') : Buffer.from(out.body));
    console.log('Test label sent.');
    return;
  }
  if (cmd !== 'run') throw new Error('usage: agent.mjs pair|run|test');
  const beat = async () => { try { await call(cfg, 'POST', '/v1/device-agent/heartbeat', heartbeatBody(current.version)); } catch (e) { console.error('heartbeat:', e.message); } };
  await beat();
  setInterval(beat, 20_000); // FLOOR-FIX-6: well inside the 60 s offline window
  // DV-2: a template changed on the console reaches this printer within RENDERER_CHECK_MS.
  setInterval(async () => {
    try {
      const next = await fetchRenderer(cfg);
      if (next.version !== current.version) { console.log(new Date().toISOString(), 'renderer updated', current.version, '->', next.version); current = next; }
    } catch (e) { console.error('renderer check:', e.message); }
  }, RENDERER_CHECK_MS);
  for (;;) {
    try {
      const r = await processOnce(cfg, { renderer: current.renderer });
      if (!r.idle) console.log(new Date().toISOString(), r.printJobId, r.ok ? 'printed' : `failed: ${r.error} (${r.status})`);
      if (r.idle) await new Promise((s) => setTimeout(s, 2000));
    } catch (e) {
      console.error('pull:', e.message);
      await new Promise((s) => setTimeout(s, 5000));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
