// Host-only: the diagnostics page's collector (site/diag/diag.js; docs/app.md, "The diagnostics
// page"), from its specification and public API: collect(), summary(), reportFile(). Web MIDI, the
// navigator and the site's files are stand-ins; M-Vave's firmware is tools/editortest/stockdev.mjs,
// ours a small stand-in that answers the link's read-only calls. No device, browser or network.
//
//   node --test tools/editortest/diag.test.mjs      (from the repository's root, Node 18 or later)
//
// diag.js imports '../editor/js/...', which resolves only inside an assembled site, so a minimal
// site is put together in the system's temporary directory first: app/editor as editor/, site/diag
// as diag/, and app/editor/package.json beside them (the .js files are ES modules).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { cpSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StockDevice } from './stockdev.mjs';
import * as IP from '../../app/editor/js/installplan.js';
import { Codec } from '../../app/editor/js/cfgbin.js';
import { CFG_VERSION, KIND_CMD, KIND_REPLY, crc32, frame, record } from '../../app/editor/js/link.js';
import { parse as stockParse, unpack7 as stockUnpack7 } from '../../app/editor/js/stocklink.js';

globalThis.crypto ??= webcrypto;
globalThis.CustomEvent ??= class extends Event { constructor(t, o = {}) { super(t); this.detail = o.detail; } };

// --- the site ------------------------------------------------------------------------------------

const TMP = mkdtempSync(join(tmpdir(), 'bsm-diag-test-'));
process.on('exit', () => rmSync(TMP, { recursive: true, force: true }));
const SITE = join(TMP, 'site');
mkdirSync(SITE);
cpSync('app/editor', join(SITE, 'editor'), { recursive: true, filter: (src) => !src.includes('__pycache__') });
cpSync('site/diag', join(SITE, 'diag'), { recursive: true });
copyFileSync('app/editor/package.json', join(SITE, 'package.json'));
copyFileSync('app/editor/package.json', join(SITE, 'diag', 'package.json'));
const diag = await import(pathToFileURL(join(SITE, 'diag', 'diag.js')).href);

// --- fixtures ------------------------------------------------------------------------------------

const read = (p) => readFileSync(p);
const V = JSON.parse(read('tools/editortest/vectors/install.json'));
const b64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const sha = (d) => createHash('sha256').update(d).digest('hex');
const FLASH_SIZE = 0x80000;
const flashOf = (key) => {
  const f = new Uint8Array(FLASH_SIZE).fill(0xFF);
  for (const [at, d] of V.flashes[key]) f.set(b64(d), at);
  return f;
};
const APP = b64(V.inputs.app), CFG = b64(V.inputs.cfg);

// The whole memory as the editor reads it from M-Vave's firmware: 256-byte reads (the stand-in
// restarts sector 0's keystream at every read, so the block size matters).
function stockReadView(flash) {
  const dev = new StockDevice(flash);
  const out = new Uint8Array(FLASH_SIZE);
  for (let a = 0; a < FLASH_SIZE; a += 256) out.set(dev.readView(a, 256), a);
  return out;
}

// The published site: the manifest at <site>/manifest.json and the two install files beside it.
const BASE = 'https://example.com/better-smc-mixer/diag/';
const SITE_PATH = '/better-smc-mixer/';
const MANIFEST = {
  product: 'better-smc-mixer', version: '0.1.3',
  install: { app: 'firmware/controller-ble.bin', cfg: 'firmware/cfg_tool.bin' },
  files: {
    'firmware/controller-ble.bin': { size: APP.length, sha256: sha(APP) },
    'firmware/cfg_tool.bin': { size: CFG.length, sha256: sha(CFG) },
  },
};
function siteGet() {
  const files = new Map([
    [`${SITE_PATH}manifest.json`, Buffer.from(JSON.stringify(MANIFEST))],
    [`${SITE_PATH}firmware/controller-ble.bin`, APP],
    [`${SITE_PATH}firmware/cfg_tool.bin`, CFG],
    // the editor's data as the package publishes it (tools/release/release.py: config/ -> editor/data/)
    [`${SITE_PATH}editor/data/schema.json`, read('config/schema.json')],
    [`${SITE_PATH}editor/data/factory.json`, read('config/factory.json')],
  ]);
  const asked = [];
  const get = async (url, opts) => {
    const u = new URL(String(url?.href ?? url), BASE);
    asked.push({ url: u.href, opts });
    const body = u.origin === 'https://example.com' ? files.get(u.pathname) : undefined;
    const bytes = body === undefined ? null : Uint8Array.from(body);
    return {
      ok: !!bytes, status: bytes ? 200 : 404, headers: { get() { return null; } },
      json: async () => { if (!bytes) throw new SyntaxError('404'); return JSON.parse(Buffer.from(bytes).toString('utf8')); },
      text: async () => (bytes ? Buffer.from(bytes).toString('utf8') : ''),
      arrayBuffer: async () => (bytes ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : new ArrayBuffer(0)),
    };
  };
  return { get, asked };
}

// Web MIDI: port pairs; each output records what it was sent. device(input) wires a stand-in device
// to the pair and returns its send(bytes).
let portId = 0;
function midiAccess(pairs) {
  const inputs = new Map(), outputs = new Map(), sent = new Map(), activity = [];
  const port = (id, name, type, manufacturer) => {
    let handler = null;
    const events = new EventTarget();
    const note = (action) => activity.push({ name, type, action });
    return {
      id, name, type, manufacturer, state: 'connected', connection: 'closed',
      async open() { note('open'); this.connection = 'open'; return this; },
      async close() { note('close'); this.connection = 'closed'; return this; },
      get onmidimessage() { return handler; },
      set onmidimessage(fn) { if (fn != null) note('listen'); handler = fn; },
      addEventListener(event, ...args) {
        if (event === 'midimessage') note('listen');
        events.addEventListener(event, ...args);
      },
      removeEventListener: events.removeEventListener.bind(events),
      receive(data) {
        const event = Object.assign(new Event('midimessage'), { data });
        handler?.call(this, event);
        events.dispatchEvent(event);
      },
    };
  };
  for (const p of pairs) {
    const id = ++portId;
    const manufacturer = p.manufacturer ?? 'Test maker';
    const input = port(`in-${id}`, p.in ?? p.name, 'input', manufacturer);
    const log = [];
    sent.set(p.out ?? p.name, log);
    const deviceSend = p.device ? p.device(input) : () => {};
    const output = port(`out-${id}`, p.out ?? p.name, 'output', manufacturer);
    output.send = (bytes) => { const b = Uint8Array.from(bytes); log.push(b); deviceSend(b); };
    inputs.set(input.id, input);
    outputs.set(output.id, output);
  }
  return { access: { inputs, outputs, sysexEnabled: true, onstatechange: null }, sent, activity };
}

// M-Vave's firmware (stockdev.mjs) on a port pair.
const stockOn = (dev) => (input) => {
  dev.onmessage = (m) => input.receive(Uint8Array.from(m));
  return (b) => dev.send(b);
};

const OUR_HEADER = [0xF0, 0x7D, 0x53, 0x4D];
const isOurs = (b) => OUR_HEADER.every((x, i) => b[i] === x);

const NAV = {
  userAgent: 'test',
  userAgentData: { brands: [], mobile: false, platform: 'TestOS', getHighEntropyValues: async () => ({ platform: 'TestOS', platformVersion: '9.9.9', architecture: 'test-arch' }) },
};
const TIMING = { link: 30, stock: 30 };

// Timeouts of 200 ms and more run divided by factor (the stock reads' 1 s a try), so lost replies
// and a mixer that stopped answering do not take minutes. Replies come at setImmediate, well inside.
async function withFastTimers(factor, fn) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (cb, ms, ...a) => real(cb, ms >= 200 ? Math.max(1, Math.round(ms / factor)) : ms, ...a);
  try { return await fn(); } finally { globalThis.setTimeout = real; }
}

async function run({ pairs, midi, nav = NAV, passes }) {
  const site = siteGet();
  const m = pairs ? midiAccess(pairs) : null;
  const progress = [];
  const args = { midi: midi ?? (async () => m.access), nav, base: BASE, get: site.get, progress: (...a) => progress.push(a), timing: TIMING };
  if (passes !== undefined) args.passes = passes;
  const report = await diag.collect(args);
  return { report, sent: m?.sent, activity: m?.activity, access: m?.access, asked: site.asked, progress };
}

const falseItems = (s) => s.filter((i) => i.ok === false);
const show = (x) => JSON.stringify(x, (k, v) => (k === 'base64' && typeof v === 'string' ? `<${v.length} chars>` : v)).slice(0, 1500);

// The kept messages: an array, or an object holding one.
function messageList(m) {
  if (Array.isArray(m)) return m;
  if (m && typeof m === 'object') return Object.values(m).find(Array.isArray);
  return undefined;
}

// A kept message's bytes: hex text ("f0 00 59 ..."), an array of numbers, or base64.
function bytesOf(x) {
  const v = x?.bytes ?? x?.data;
  if (Array.isArray(v) || v instanceof Uint8Array) return Uint8Array.from(v);
  if (typeof v !== 'string') return null;
  if (/^[0-9a-f]{2}( [0-9a-f]{2})*$/i.test(v.trim())) return Uint8Array.from(v.trim().split(' '), (h) => parseInt(h, 16));
  if (/^[0-9a-f]+$/i.test(v) && v.length % 2 === 0) return Uint8Array.from(Buffer.from(v, 'hex'));
  return Uint8Array.from(Buffer.from(v, 'base64'));
}

// --- 1. M-Vave's firmware, V007's name -----------------------------------------------------------

const STORED = flashOf('stored');
// Looks similar, but neither a full-word name match nor an exact manufacturer match.
const UNRELATED = { in: 'Studio xSMC-Mixer In', out: 'Studio xSMC-Mixer Out', manufacturer: 'Better-smc-mixer' };
let stockRun = null;
const stockV007 = () => (stockRun ??= (async () => {
  const dev = new StockDevice(STORED, { name: 'SMC-Mixer_007' });
  const t0 = Date.now();
  const r = await run({ pairs: [
    { name: 'SMC-Mixer', manufacturer: 'M-Vave', device: stockOn(dev) },
    { in: 'MIDIIN2 (SMC-Mixer)', out: 'MIDIOUT2 (SMC-Mixer)', manufacturer: 'M-Vave' },
    UNRELATED,
  ] });
  return { ...r, dev, ms: Date.now() - t0 };
})());

test('M-Vave\'s firmware: found on its port by the name request (0x11) with its name', async () => {
  const { report } = await stockV007();
  assert.equal(report.format, 'bsm-diagnostics');
  assert.equal(report.version, 1);
  assert.equal(report.transport, 'USB');
  assert.equal(report.mixer?.firmware, "M-Vave's", show(report.mixer));
  assert.equal(report.mixer.name, 'SMC-Mixer_007');
  assert.equal(report.mixer.output, 'SMC-Mixer');
  assert.deepEqual(report.errors, [], `steps failed: ${show(report.errors)}`);
});

test('M-Vave\'s firmware: the browser, the MIDI permission, every port with name and manufacturer', async () => {
  const { report } = await stockV007();
  const env = JSON.stringify(report.environment);
  assert.ok(env.includes('test'), `the user agent is not in environment: ${env}`);
  assert.ok(env.includes('test-arch'), `the high-entropy hints are not in environment: ${env}`);
  assert.equal(report.midi.granted, true);
  assert.equal(report.midi.sysexEnabled, true);
  for (const [list, names] of [[report.ports.inputs, ['SMC-Mixer', 'MIDIIN2 (SMC-Mixer)']], [report.ports.outputs, ['SMC-Mixer', 'MIDIOUT2 (SMC-Mixer)']]]) {
    assert.ok(Array.isArray(list), `ports: ${show(report.ports)}`);
    for (const n of names) {
      const p = list.find((x) => x.name === n);
      assert.ok(p, `port ${n} missing: ${show(list)}`);
      assert.equal(p.manufacturer, 'M-Vave');
    }
  }
  assert.ok(report.release.found, `release: ${show(report.release)}`);
  assert.deepEqual({ size: report.release.files.app.size, sha256: report.release.files.app.sha256 }, MANIFEST.files['firmware/controller-ble.bin']);
  assert.deepEqual({ size: report.release.files.cfg.size, sha256: report.release.files.cfg.sha256 }, MANIFEST.files['firmware/cfg_tool.bin']);
});

test('M-Vave\'s firmware: GET_INFO and 0x11 on eligible outputs, each reply with its port and time', async () => {
  const { report, sent } = await stockV007();
  assert.ok(!sent.get('SMC-Mixer').some(isOurs), 'GET_INFO was sent to the performance port "SMC-Mixer"');
  assert.ok(sent.get('MIDIOUT2 (SMC-Mixer)').some(isOurs), 'no GET_INFO on the configuration port MIDIOUT2 (SMC-Mixer)');
  // 0x11 (M-Vave's name request: F0, then the packed 00 59 11 ...) went to both outputs
  const nameReq = (b) => b[0] === 0xF0 && !isOurs(b);
  for (const o of ['SMC-Mixer', 'MIDIOUT2 (SMC-Mixer)']) assert.ok(sent.get(o).some(nameReq), `no name request (0x11) on ${o}`);
  assert.ok(Array.isArray(report.probes) && report.probes.length >= 3, `probes: ${show(report.probes)}`);
  const answered = report.probes.filter((p) => p.output === 'SMC-Mixer' && p.replies?.length);
  assert.ok(answered.length >= 1, `no probe on SMC-Mixer with a reply: ${show(report.probes)}`);
  for (const r of answered[0].replies) {
    assert.equal(r.input, 'SMC-Mixer');
    assert.equal(typeof r.ms, 'number');
  }
  assert.ok(report.probes.some((p) => p.output === 'MIDIOUT2 (SMC-Mixer)'), 'no probe recorded on MIDIOUT2 (SMC-Mixer)');
});

test('unrelated MIDI pair is listed but never probed, sent to, opened or listened to', async () => {
  const { report, sent, activity } = await stockV007();
  for (const [list, name] of [[report.ports.inputs, UNRELATED.in], [report.ports.outputs, UNRELATED.out]]) {
    assert.equal(list.find((p) => p.name === name)?.manufacturer, UNRELATED.manufacturer, `missing metadata for ${name}`);
  }
  assert.deepEqual({
    probes: report.probes.filter((p) => p.output === UNRELATED.out).length,
    sends: sent.get(UNRELATED.out).length,
    activity: activity.filter((e) => [UNRELATED.in, UNRELATED.out].includes(e.name)).map((e) => `${e.type} ${e.action}`),
  }, { probes: 0, sends: 0, activity: [] });
});

test('collector closes the MIDI ports it opens', async () => {
  const { activity, access } = await stockV007();
  for (const { name, type } of activity.filter((e) => e.action === 'open')) {
    const port = [...access[`${type}s`].values()].find((p) => p.name === name);
    assert.equal(port.connection, 'closed', `${type} ${name} was left open`);
  }
});

test('M-Vave\'s firmware: the messages heard while looking for the mixer are kept (at most 400), then only a count per input', async () => {
  const { report } = await stockV007();
  const m = report.messages;
  const kept = messageList(m);
  assert.ok(Array.isArray(kept), `messages: ${show(m)}`);
  assert.ok(kept.length <= 400, `"at most 400": ${kept.length} kept`);
  for (const x of kept) assert.ok(x && typeof x === 'object', `a message: ${show(x)}`);
  // kept: the probing phase's messages; M-Vave's reply to the name request (0x11) is among them,
  // the reads' replies (0x23) are not (the dump carries their content)
  const stockCmds = kept.map(bytesOf).filter((b) => b && b[0] === 0xF0 && !isOurs(b)).map((b) => stockParse(stockUnpack7(b)));
  const nameReply = stockCmds.find((r) => r?.cmd === 0x11);
  assert.ok(nameReply, `M-Vave's reply to 0x11 is not among the kept messages: ${show(kept)}`);
  assert.equal(String.fromCharCode(...nameReply.payload), 'SMC-Mixer_007');
  assert.equal(stockCmds.filter((r) => r?.cmd === 0x23).length, 0, 'a read reply (0x23) was kept');
  // heard: every message per input, the read replies included (two full passes: 2 x 2048 reads)
  assert.ok(m.heard && typeof m.heard === 'object', `messages.heard: ${show(m.heard)}`);
  assert.ok(m.heard['SMC-Mixer'] > 4000, `messages.heard["SMC-Mixer"]: ${m.heard['SMC-Mixer']}`);
  assert.ok(m.heard['SMC-Mixer'] >= kept.filter((x) => x.input === 'SMC-Mixer').length);
  assert.ok(!m.heard['MIDIIN2 (SMC-Mixer)'], `the silent input heard: ${m.heard['MIDIIN2 (SMC-Mixer)']}`);
});

test('M-Vave\'s firmware: the whole memory read twice in 256-byte blocks, identical, the dump as base64', async () => {
  const { report } = await stockV007();
  const want = stockReadView(STORED);
  const s = report.stock;
  assert.equal(s.name, 'SMC-Mixer_007');
  assert.equal(s.passes.length, 2);
  for (const [i, p] of s.passes.entries()) {
    assert.equal(p.complete, true, `pass ${i + 1}: ${show(p)}`);
    assert.equal(p.bytesRead, FLASH_SIZE);
    assert.deepEqual(p.failed, []);
    assert.equal(p.sha256, sha(want), `pass ${i + 1} is not the stock firmware's 256-byte read`);
  }
  assert.equal(s.differences.count, 0);
  assert.equal(s.dump.size, FLASH_SIZE);
  assert.equal(s.dump.complete, true);
  assert.equal(s.dump.missing?.length ?? 0, 0, `missing: ${show(s.dump.missing)}`);
  const dump = Buffer.from(s.dump.base64, 'base64');
  assert.equal(dump.length, FLASH_SIZE);
  assert.equal(sha(dump), s.dump.sha256);
  assert.equal(s.dump.sha256, sha(want));
  assert.equal(s.sector0In64?.complete, true, `sector0In64: ${show(s.sector0In64)}`);
});

test('M-Vave\'s firmware: the analysis, the installer\'s plan in three views and the editor\'s decision', async () => {
  const { report } = await stockV007();
  const a = report.analysis;
  assert.ok(Array.isArray(a.regions) && a.regions.length > 0, `regions: ${show(a.regions)}`);
  for (const r of a.regions) {
    assert.equal(typeof r.name, 'string');
    assert.ok('erased' in r, `region ${r.name} has no erased: ${show(r)}`);
    assert.ok(r.sha256 === null || /^[0-9a-f]{64}$/.test(r.sha256), `region ${r.name}: ${r.sha256}`);
  }
  // the view: a name, or { ok, view } (the API does not fix its shape)
  assert.equal(typeof a.view === 'string' ? a.view : a.view?.view, 'stock', `analysis.view: ${show(a.view)}`);
  assert.ok(a.bootChain, 'no boot chain');
  // sector 0 and the stock directory as parsed, the sectors in use
  const keys = Object.keys(a);
  for (const want of [/sector0/i, /dir/i, /used/i]) assert.ok(keys.some((k) => want.test(k) && a[k] != null), `analysis has no ${want}: ${keys}`);
  for (const v of ['auto', 'stock', 'raw']) assert.ok(a.plans?.[v] && typeof a.plans[v].ok === 'boolean', `plans.${v}: ${show(a.plans?.[v])}`);
  assert.equal(a.plans.auto.ok, true, show(a.plans.auto));
  assert.equal(a.plans.stock.ok, true, show(a.plans.stock));
  assert.ok(a.plans.raw.plan?.items?.length || a.plans.raw.error, `plans.raw: ${show(a.plans.raw)}`);
  // the same plan the editor makes from the same read with the same release files
  const want = IP.asJson(IP.plan(stockReadView(STORED), APP, CFG));
  assert.equal(want.failed, 0, 'fixture: the editor\'s own plan does not hold');
  const items = a.plans.auto.plan?.items;
  assert.ok(Array.isArray(items), `plans.auto.plan: ${show(a.plans.auto)}`);
  assert.deepEqual(items.map((i) => i.text), want.items.map((i) => i.text));
  const wantStock = IP.asJson(IP.plan(stockReadView(STORED), APP, CFG, new Uint8Array(0), IP.SLOT, null, 'stock'));
  assert.deepEqual(a.plans.stock.plan?.items?.map((i) => i.text), wantStock.items.map((i) => i.text));
  assert.equal(a.editor.wouldInstall, true, show(a.editor));
  assert.equal(a.editor.failedChecks?.length ?? a.editor.failedChecks ?? 0, 0);
});

test('M-Vave\'s firmware: nothing erased or written; the summary has no failure', async (t) => {
  const { report, dev, ms } = await stockV007();
  assert.equal(dev.erases.length, 0, `erased ${dev.erases}`);
  assert.equal(dev.writes, 0);
  const s = diag.summary(report);
  assert.ok(Array.isArray(s) && s.length > 0);
  for (const i of s) {
    assert.ok([true, false, null].includes(i.ok), `ok: ${i.ok}`);
    assert.equal(typeof i.text, 'string');
  }
  assert.deepEqual(falseItems(s), [], 'a healthy mixer and release');
  t.diagnostic(`collect() on the stock mixer: ${ms} ms`);
});

// --- 8. the file -------------------------------------------------------------------------------

test('reportFile: BSM-Diagnostics <date> <time>.json, JSON that gives the report back', async () => {
  const { report } = await stockV007();
  const f = diag.reportFile(report);
  assert.match(f.name, /^BSM-Diagnostics \d{4}-\d{2}-\d{2} \d.*\.json$/);
  assert.doesNotMatch(f.name, /[/\\]/);
  const parsed = JSON.parse(f.text);
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(report)));
  assert.equal(typeof parsed.stock.dump.base64, 'string');
});

test('reportFile: Public export preserves diagnostic results without private device data', async (t) => {
  const { report } = await stockV007();
  const sample = JSON.parse(JSON.stringify(report));
  // Add fields that a successful stock read does not exercise: a failed reply and pairing/config metadata.
  const badHead = 'fa 03 4f 12 de be 90';
  const badHeader = 'fa 04 4f 13 de be 91';
  const config64 = Buffer.from('public export fixture private configuration').toString('base64');
  const pairingId = Array.from({ length: 16 }, (_, i) => 233 + i);
  sample.stock.passes[0].failed.push({ addr: '0x300', attempts: [{ result: 'invalid reply', ms: 8, head: badHead, header: badHeader }] });
  sample.ours = { cfgInfo: { id: pairingId, state: 'idle' }, state: { id: pairingId, preset: 0 }, configuration: { base64: config64 } };
  sample.errors.push({ step: 'fixture', name: 'Error', message: 'A read reply was invalid' });
  const privateFile = diag.reportFile(sample);
  const publicFile = diag.reportFile(sample, { public: true });
  const pub = JSON.parse(publicFile.text);

  await t.test('distinct filename and same report schema with checks, read summary and errors', () => {
    assert.deepEqual(Object.keys(pub).sort(), Object.keys(sample).sort());
    assert.equal(pub.format, sample.format);
    assert.equal(pub.version, sample.version);
    assert.equal(pub.release.version, MANIFEST.version);
    assert.equal(pub.analysis.editor.wouldInstall, sample.analysis.editor.wouldInstall);
    assert.deepEqual(pub.analysis.editor.failedChecks, sample.analysis.editor.failedChecks);
    assert.deepEqual(pub.analysis.plans.auto.plan.items, sample.analysis.plans.auto.plan.items);
    assert.deepEqual(pub.stock.passes.map(({ complete, bytesRead }) => ({ complete, bytesRead })),
      sample.stock.passes.map(({ complete, bytesRead }) => ({ complete, bytesRead })));
    assert.equal(pub.stock.differences.count, sample.stock.differences.count);
    assert.deepEqual(pub.errors, sample.errors);
    assert.match(publicFile.name, /\bPublic\b.*\.json$/);
    assert.notEqual(publicFile.name, privateFile.name);
  });

  await t.test('no bytes, pairing data or port identifiers in the JSON', () => {
    const portIds = [...sample.ports.inputs, ...sample.ports.outputs].map((p) => p.id);
    const privateValues = [
      ['stock dump', sample.stock.dump.base64.slice(0, 80)],
      ['sector 0 dump', sample.stock.sector0In64.base64.slice(0, 80)],
      ...Object.entries(sample.analysis.head).map(([k, v]) => [`analysis head ${k}`, v]),
      ['MIDI message', messageList(sample.messages).find((m) => m.bytes)?.bytes],
      ['probe reply', sample.probes.flatMap((p) => p.replies).find((r) => r.payload)?.payload],
      ['failed reply head', badHead],
      ['failed reply header', badHeader],
      ['configuration base64', config64],
      ...portIds.map((id) => [`port ID ${id}`, id]),
    ];
    const leaked = [];
    for (const [label, value] of privateValues) {
      assert.equal(typeof value, 'string', `missing private fixture value: ${label}`);
      assert.ok(privateFile.text.includes(value), `private export must contain ${label}`);
      if (publicFile.text.includes(value)) leaked.push(label);
    }
    if (JSON.stringify(pub).includes(JSON.stringify(pairingId))) leaked.push('configuration pairing ID');
    if (pub.ports.pairs?.length) leaked.push('port pairing data');
    const nonemptyBase64 = (v) => v && typeof v === 'object' && Object.entries(v).some(([k, x]) =>
      (/base64/i.test(k) && typeof x === 'string' && x.length > 0) || nonemptyBase64(x));
    if (nonemptyBase64(pub)) leaked.push('base64 fields');
    assert.deepEqual(leaked, []);
  });

  assert.equal(diag.reportFile(sample).text, privateFile.text, 'public export must not mutate the private report');
});

// --- 2. sector 0 already pointing at ours --------------------------------------------------------

test('M-Vave\'s firmware with sector 0 pointing at ours: the editor would not install, for the boot pointer', async () => {
  const dev = new StockDevice(flashOf('installed'), { name: 'SMC-Mixer_013' });
  const { report } = await run({ pairs: [{ name: 'SMC-Mixer', manufacturer: 'M-Vave', device: stockOn(dev) }] });
  assert.equal(report.mixer.firmware, "M-Vave's");
  assert.equal(report.stock.dump.complete, true);
  assert.equal(report.analysis.editor.wouldInstall, false, show(report.analysis.editor));
  assert.match(String(report.analysis.editor.why), /boot pointer/i);
  assert.equal(dev.erases.length, 0);
  assert.equal(dev.writes, 0);
});

// --- 3. lost replies ---------------------------------------------------------------------------

test('lost replies: the dump is still complete and a pass records retried blocks', { timeout: 120000 }, async () => {
  const dev = new StockDevice(STORED, { name: 'SMC-Mixer_007', loseEvery: 7 });
  const { report } = await withFastTimers(100, () => run({ pairs: [{ name: 'SMC-Mixer', manufacturer: 'M-Vave', device: stockOn(dev) }] }));
  assert.equal(report.stock.dump.complete, true, show(report.stock.dump));
  assert.equal(sha(Buffer.from(report.stock.dump.base64, 'base64')), sha(stockReadView(STORED)));
  assert.ok(report.stock.passes.some((p) => p.retriedCount > 0), `passes: ${show(report.stock.passes.map(({ failed, ...p }) => p))}`);
  assert.equal(dev.erases.length, 0);
  assert.equal(dev.writes, 0);
});

// --- 4. a mixer that stops answering -------------------------------------------------------------

function assertInstallPlanSkipped(report) {
  if (report.analysis == null) {
    const text = JSON.stringify(report, (k, v) => k === 'base64' ? undefined : v);
    const skipped = /(?:install\w* (?:plan|checks?)\b.{0,80}(?:not (?:run|evaluated|performed)|skipp)|(?:not (?:run|evaluated|performed)|skipp).{0,80}install\w* (?:plan|checks?)\b)/i;
    assert.ok(skipped.test(`${text} ${show(diag.summary(report))}`),
      'null analysis must explicitly report that the installation plan was not run');
  } else {
    assert.equal(report.analysis.editor?.wouldInstall, null, 'the editor decision is unknown unless all requested reads (at least two) are complete and agree');
    for (const [view, plan] of Object.entries(report.analysis.plans ?? {})) {
      assert.notEqual(plan?.ok, true, `the ${view} plan cannot pass on an unverified dump`);
      assert.ok(plan?.plan == null, `the ${view} plan must not run on an unverified dump`);
    }
  }
  const passed = diag.summary(report).filter((i) => i.ok === true && /install\w* (?:plan|checks?)|would install|(?:ready|safe) to install/i.test(i.text));
  assert.deepEqual(passed, [], 'the summary cannot claim installation checks passed on an unverified dump');
}

test('a mixer that stops answering: an incomplete pass, the missing blocks, a failure in the summary', { timeout: 120000 }, async () => {
  const dev = new StockDevice(STORED, { name: 'SMC-Mixer_007', dieAfter: 300 });
  const { report } = await withFastTimers(500, () => run({ pairs: [{ name: 'SMC-Mixer', manufacturer: 'M-Vave', device: stockOn(dev) }] }));
  assert.equal(report.mixer.firmware, "M-Vave's");
  assert.equal(report.stock.passes[0].complete, false, show(report.stock.passes[0]));
  assert.ok(report.stock.dump.missing?.length > 0, `dump: ${show(report.stock.dump)}`);
  assert.ok(falseItems(diag.summary(report)).length > 0, show(diag.summary(report)));
  assertInstallPlanSkipped(report);
});

test('stock verification: aborted second pass preserves the complete first dump but skips the plan', { timeout: 15000 }, async () => {
  const dev = new StockDevice(STORED, { name: 'SMC-Mixer_007' });
  const blockSize = 256;
  const cutoff = FLASH_SIZE / blockSize + 4;
  let flashReads = 0;
  const device = (input) => {
    const send = stockOn(dev)(input);
    return (bytes) => {
      const req = stockParse(stockUnpack7(bytes));
      const readSize = req?.cmd === 0x23 ? req.payload[5] | (req.payload[6] << 8) | (req.payload[7] << 16) : 0;
      if (readSize === blockSize && ++flashReads > cutoff) {
        throw new Error('test MIDI send aborted the second flash pass');
      }
      send(bytes);
    };
  };
  const { report } = await withFastTimers(500, () => run({ pairs: [{ name: 'SMC-Mixer', device }], passes: 2 }));
  assert.ok(flashReads > cutoff, 'the second pass must have reached the injected failure');
  assert.equal(report.stock.passes[0]?.complete, true);
  assert.equal(report.stock.passes[0]?.bytesRead, FLASH_SIZE);
  assert.notEqual(report.stock.passes[1]?.complete, true, 'the aborted second pass cannot be marked complete');
  const dump = report.stock.dump;
  assert.ok(dump?.base64, 'the complete first dump must survive an aborted second pass');
  assert.equal(dump.complete, true, 'verification failure does not make the saved bytes incomplete');
  assert.equal(dump.missing?.length ?? 0, 0);
  assert.equal(sha(Buffer.from(dump.base64, 'base64')), sha(stockReadView(STORED)));
  assertInstallPlanSkipped(report);
});

test('stock verification: a differing third complete pass skips the plan even though the first two match', async () => {
  let pass = 0;
  const changedAt = FLASH_SIZE - 256;
  class ChangingStock extends StockDevice {
    readView(at, len) {
      if (at === 0 && len === 256) pass++;
      const bytes = super.readView(at, len);
      if (pass === 3 && at === changedAt && len === 256) bytes[0] ^= 1;
      return bytes;
    }
  }
  const device = stockOn(new ChangingStock(STORED, { name: 'SMC-Mixer_007' }));
  const { report } = await run({ pairs: [{ name: 'SMC-Mixer', device }], passes: 3 });
  assert.equal(pass, 3, 'all three requested passes must be attempted');
  assert.deepEqual(report.stock.passes.map((p) => [p.complete, p.bytesRead]), Array.from({ length: 3 }, () => [true, FLASH_SIZE]));
  const expected = stockReadView(STORED);
  const unchanged = sha(expected);
  expected[changedAt] ^= 1;
  assert.deepEqual(report.stock.passes.map((p) => p.sha256), [unchanged, unchanged, sha(expected)]);
  assertInstallPlanSkipped(report);
});

test('stock verification: a single complete pass is insufficient to run an installation plan', async () => {
  const device = stockOn(new StockDevice(STORED, { name: 'SMC-Mixer_007' }));
  const { report } = await run({ pairs: [{ name: 'SMC-Mixer', device }], passes: 1 });
  const complete = report.stock.passes.filter((p) => p.complete && p.bytesRead === FLASH_SIZE);
  assert.ok(complete.length > 0, 'the fixture must complete a full pass');
  if (complete.length < 2) assertInstallPlanSkipped(report);
});

test('MIDI send throws during detection: other eligible ports can still answer', async () => {
  const dev = new StockDevice(STORED, { name: 'SMC-Mixer_007' });
  const broken = 'SMC-Mixer Private';
  const { report, sent } = await run({ pairs: [
    { name: broken, device: () => () => { throw new Error('test MIDI send failed during detection'); } },
    { name: 'SMC-Mixer', device: stockOn(dev) },
  ], passes: 1 });
  assert.ok(sent.get(broken).length > 0, 'the fixture did not inject a probe send failure');
  assert.equal(report.mixer.firmware, "M-Vave's");
  assert.equal(report.mixer.output, 'SMC-Mixer');
  assert.equal(report.stock.dump.complete, true);
});

test('MIDI send throws during a stock download: keep the received blocks and report the incomplete dump', { timeout: 15000 }, async () => {
  const dev = new StockDevice(STORED, { name: 'SMC-Mixer_007' });
  const fail = 'test MIDI send failed during stock read';
  const good = 3;
  let reads = 0;
  const device = (input) => {
    const send = stockOn(dev)(input);
    return (bytes) => {
      if (stockParse(stockUnpack7(bytes))?.cmd === 0x23 && ++reads > good) throw new Error(fail);
      send(bytes);
    };
  };
  let result;
  await assert.doesNotReject(async () => {
    result = await withFastTimers(500, () => run({ pairs: [{ name: 'SMC-Mixer', device }], passes: 1 }));
  }, 'collect() must report, not throw, after a MIDI send failure');
  const { report } = result;
  assert.equal(report.mixer.firmware, "M-Vave's");
  assert.ok(reads > good, 'the fixture did not inject a send failure');
  const dump = report.stock?.dump;
  assert.ok(dump, 'the partial stock dump must survive a MIDI send failure');
  assert.equal(dump.complete, false);
  const blockSize = 256;
  const received = good * blockSize;
  assert.equal(report.stock.passes[0]?.bytesRead, received, 'the pass must count the blocks received before the send failure');
  const missing = new Set(dump.missing?.map(Number));
  assert.equal(missing.size, FLASH_SIZE / blockSize - good, 'only unread blocks must be marked missing');
  for (let at = received; at < FLASH_SIZE; at += blockSize) {
    assert.ok(missing.has(at), `missing marker for unread block at 0x${at.toString(16)}`);
  }
  const bytes = Buffer.from(dump.base64, 'base64');
  assert.equal(bytes.length, FLASH_SIZE);
  assert.deepEqual(bytes.subarray(0, received), Buffer.from(stockReadView(STORED).subarray(0, received)),
    'the partial dump must preserve bytes already received');
  assert.ok(report.errors.some((e) => String(e.message).includes(fail)), `missing send error: ${show(report.errors)}`);
  assertInstallPlanSkipped(report);
});

// --- 5. no MIDI access -------------------------------------------------------------------------

test('no MIDI access: recorded, the other steps still run, the summary starts with the failure', async () => {
  const midi = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); };
  const { report } = await run({ midi, nav: { userAgent: 'test' } });
  assert.equal(report.midi.granted, false);
  assert.ok(report.errors.length > 0);
  assert.ok(report.errors.some((e) => e.name === 'NotAllowedError'), show(report.errors));
  assert.equal(report.release.found, true, 'the release step did not run after the MIDI step failed');
  const s = diag.summary(report);
  assert.equal(s[0].ok, false, show(s));
});

// --- 6. no mixer -------------------------------------------------------------------------------

test('no mixer: silent eligible ports are probed, no firmware, a failure in the summary', async () => {
  const pairs = [
    { name: 'SMC-Mixer 2' },
    { name: 'smc-mIXer Private' },
    { name: 'SMC-Mixer Master' },
    { name: 'Configuration bridge', manufacturer: 'better-smc-mixer' },
  ];
  const { report, sent } = await run({ pairs, nav: { userAgent: 'test' } });
  assert.equal(report.mixer.firmware, null);
  for (const { name } of pairs) assert.ok(sent.get(name).length > 0, `nothing asked on eligible port ${name}`);
  assert.ok(report.probes.every((p) => !p.replies?.length));
  assert.ok(falseItems(diag.summary(report)).length > 0, show(diag.summary(report)));
});

// --- 7. ours ---------------------------------------------------------------------------------

// The stand-in will return the running configuration if asked, so a forbidden pull can't hide
// behind "unknown command". Diagnostics may inspect metadata but must not initiate that pull.
const codec = new Codec(JSON.parse(read('config/schema.json')));
const BLOB = codec.fileToBinary(JSON.parse(read('config/factory.json')));
const le32 = (v) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];
const u32 = (p, at) => (p[at] | (p[at + 1] << 8) | (p[at + 2] << 16) | (p[at + 3] << 24)) >>> 0;
const ID = Array.from({ length: 16 }, (_, i) => i + 1);

function oursDevice() {
  const calls = [];
  const wire = (input) => (bytes) => {
    const rec = record(bytes);
    if (!rec || rec[0] !== KIND_CMD) return;
    const [, seq, cmd, ...p] = rec;
    calls.push({ cmd, payload: p });
    let status = 0, payload = [];
    const ok = (...x) => { payload = [0, ...x]; };
    switch (cmd) {
      case 0x02: { // GET_INFO: version 1, variant 0, caps config | stock, build ID abcdef01, "0.1.3"
        const h = new Array(16).fill(0);
        h[0] = 1; h[3] = 1 << 7; h[4] = 1 << 2; h[15] = 4;
        payload = [...h, 0xAB, 0xCD, 0xEF, 0x01, 5, ...Buffer.from('0.1.3')];
        break;
      }
      case 0x40: ok(CFG_VERSION, codec.binaryVersion, codec.version & 0xFF, codec.version >> 8, ...le32(16384), 128, 0, 3, ...le32(7), ...ID, 1, ...le32(2)); break;
      case 0x4A: ok(0, 0, 0, 0, 0, 255, 0, 0, 0, 1, ...le32(7), ...ID); break;
      case 0x41: ok(...le32(BLOB.length), ...le32(crc32(BLOB))); break;
      case 0x42: { const at = u32(p, 0); ok(...le32(at), ...BLOB.subarray(at, at + p[4])); break; }
      case 0x29: payload = p[0] === 0 ? [0, ...le32(0x41000), 1] : [6, 0, 0, 0, 0, 0]; break;
      default: status = 1;
    }
    const reply = frame([KIND_REPLY, seq, cmd, status, ...payload]);
    setImmediate(() => input.receive(reply));
  };
  return { calls, wire };
}

test('ours: only GET_INFO, CFG_INFO, CFG_STATE and STOCK [0]; no configuration bytes', async (t) => {
  const ours = oursDevice();
  const { report, sent } = await run({ pairs: [
    { name: 'SMC-Mixer', manufacturer: 'better-smc-mixer' },
    { name: 'SMC-Mixer Config', manufacturer: 'better-smc-mixer', device: ours.wire },
  ] });
  assert.equal(report.mixer.firmware, 'better-smc-mixer', show(report.mixer));
  assert.equal(report.mixer.output, 'SMC-Mixer Config');
  assert.equal(report.mixer.version, '0.1.3');
  assert.ok(!sent.get('SMC-Mixer').some(isOurs), 'GET_INFO was sent to the performance port');
  await t.test('only read-only commands, with STOCK [0]', () => {
    const allowed = [0x02, 0x40, 0x4A, 0x29];
    const cmds = new Set(ours.calls.map((c) => c.cmd));
    const hex = (c) => `0x${c.toString(16).padStart(2, '0')}`;
    assert.deepEqual([...cmds].map(hex).sort(), allowed.map(hex).sort(),
      'ours must send only GET_INFO, CFG_INFO, CFG_STATE and STOCK; CFG_GET_BEGIN can cancel an active upload');
    for (const { payload } of ours.calls.filter((c) => c.cmd === 0x29)) assert.deepEqual(Array.from(payload), [0]);
  });
  await t.test('the report does not include running configuration bytes', () => {
    assert.ok(report.ours, 'no ours section');
    const file = JSON.stringify(codec.binaryToFile(BLOB));
    const forms = new Set([file, Buffer.from(BLOB).toString('base64'), Buffer.from(BLOB).toString('hex'), JSON.stringify(Array.from(BLOB))]);
    const holds = (v) => (typeof v === 'string' ? forms.has(v) : v && typeof v === 'object' && (forms.has(JSON.stringify(v)) || Object.values(v).some(holds)));
    assert.ok(!holds(report), 'the report must not include the running configuration as JSON, base64, hex or an array of bytes');
  });
  assert.ok(!report.stock?.dump?.base64, 'a stock dump with our firmware');
  assert.deepEqual(report.errors, [], show(report.errors));
});
