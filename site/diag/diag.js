// The diagnostics page's collector (docs/app.md, "The diagnostics page"). It reads the mixer and
// puts everything it learns into one JSON report, for a user to attach to a GitHub issue. It
// never erases, writes or restarts the mixer: the requests it sends are our link's GET_INFO,
// CFG_INFO, CFG_STATE and STOCK's check (which writes nothing), and
// M-Vave's name (0x11) and flash read (0x23). The editor's own modules, from the site this page
// is on, parse the memory and run the installer's plan: the report says what that editor would
// do with this mixer. No DOM in here: page.js is the page.
import * as F from '../editor/js/flashimg.js';
import * as IP from '../editor/js/installplan.js';
import { packet, pack7, unpack7, parse, StockLink, CMD as STOCK_CMD, MIXER_NAME } from '../editor/js/stocklink.js';
import { LinkClient, command, decodeReply, CMD as LINK_CMD } from '../editor/js/link.js';
import { pairPorts, isConfigPort } from '../editor/js/mixer.js';
import { findRelease, releaseFiles, sha256hex } from '../editor/js/release.js';

import { VERSION } from '../editor/js/version.js';

export const FORMAT = 'bsm-diagnostics';
export const DIAG_VERSION = 1;
const FLASH = IP.FLASH_SIZE;
const BLOCK = 256;
const MAX_FAILED_RUN = 8; // blocks in a row with no reply at all: the mixer is gone, the pass stops
const MAX_MESSAGES = 400; // messages kept whole (as hex) while probing
// The performance port of ours does not answer the link (js/mixer.js): not probed with it.
const PERFORMANCE = (n = '') => /^(?:\d+ ?- )?smc-mixer$/i.test(n.trim()) || /(?:^|:)smc-mixer(?: \d+:\d+)?$/i.test(n.trim());
const mixerPort = (p) => /\bsmc-mixer\b/i.test(p.name ?? '') || p.manufacturer === 'better-smc-mixer';
// Regions of the 512 KB flash (docs/hardware.md, the flash map; docs/image.md): hashes in the report.
const REGIONS = [['sector 0', 0, 0x1000], ["M-Vave's area", 0x1000, 0x24000], ["M-Vave's VM", 0x24000, 0x25000],
  ["our configuration's slots", IP.CFG_AT, IP.CFG_AT + IP.CFG_SIZE], ['between', IP.CFG_AT + IP.CFG_SIZE, IP.SLOT],
  ['our area and VM', IP.SLOT, IP.LOADER_AT], ["M-Vave's update loader", IP.LOADER_AT, 0x7B000], ['BTIF', 0x7B000, 0x7C000],
  ['EXIF', 0x7C000, 0x7D000], ['USRFLASH', 0x7D000, 0x7F000], ['key_mac', 0x7F000, FLASH]];

const now = () => performance.now();
const ms = (t0) => Math.round((now() - t0) * 10) / 10;
const pause = (n) => new Promise((r) => setTimeout(r, n));
const le = (v, n) => Array.from({ length: n }, (_, i) => (v >>> (8 * i)) & 0xFF);
const hexAddr = (n) => '0x' + n.toString(16);
export function hex(bytes, max = 64) {
  const b = Array.from(bytes.length > max ? bytes.slice(0, max) : bytes);
  return b.map((x) => x.toString(16).padStart(2, '0')).join(' ') + (bytes.length > max ? ` …(${bytes.length} bytes)` : '');
}
export function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const errorOf = (e) => ({ name: e?.name ?? 'Error', message: String(e?.message ?? e),
  ...(e?.cause ? { cause: String(e.cause?.message ?? e.cause) } : {}) });
const text = (bytes) => String.fromCharCode(...Array.from(bytes).filter((c) => c >= 0x20 && c < 0x7F));

// --- the report ------------------------------------------------------------------------------------

class Report {
  constructor({ nav, base }) {
    this.t0 = now();
    this.data = { format: FORMAT, version: DIAG_VERSION, editorModules: VERSION, created: new Date().toISOString(),
      page: String(base ?? ''), transport: null, environment: null, release: null, midi: null, ports: null,
      probes: [], mixer: null, stock: null, analysis: null, ours: null, messages: null,
      log: [], errors: [] };
    this.nav = nav;
  }
  log(line) { this.data.log.push({ t: ms(this.t0), text: line }); }
  error(step, e) { this.data.errors.push({ step, ...errorOf(e) }); this.log(`${step}: ${e?.message ?? e}`); }
  // Runs one step; a failure is recorded and the collection goes on.
  async step(name, fn) {
    try { return await fn(); } catch (e) { this.error(name, e); return undefined; }
  }
}

async function environment(rep, nav) {
  const env = { userAgent: nav?.userAgent ?? null, platform: nav?.platform ?? null, language: nav?.language ?? null,
    languages: nav?.languages ? [...nav.languages] : null, hardwareConcurrency: nav?.hardwareConcurrency ?? null,
    timeZone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return null; } })(),
    secureContext: typeof isSecureContext === 'boolean' ? isSecureContext : null,
    webMidi: !!nav && 'requestMIDIAccess' in nav, webBluetooth: !!nav?.bluetooth, userAgentData: null };
  if (nav?.userAgentData?.getHighEntropyValues) {
    env.userAgentData = await rep.step('user agent data', () => nav.userAgentData.getHighEntropyValues(
      ['platform', 'platformVersion', 'architecture', 'bitness', 'model', 'fullVersionList']));
  }
  return env;
}

async function permission(nav) {
  try { return (await nav.permissions.query({ name: 'midi', sysex: true })).state; }
  catch (e) { return `unknown (${e?.message ?? e})`; }
}

async function release(rep, base, get) {
  const out = await rep.step('release', async () => {
    const r = await findRelease(base, get);
    if (!r) return { found: false };
    const info = { found: true, url: r.url, version: r.version, invalid: !!r.invalid, files: null };
    if (r.install) {
      const files = await releaseFiles(r, get);
      info.files = {};
      for (const [k, b] of Object.entries(files)) info.files[k] = { path: r.install[k], size: b.length, sha256: await sha256hex(b) };
      rep.files = files;
    }
    return info;
  });
  rep.data.release = out ?? { found: false, error: true };
}

// --- Web MIDI ----------------------------------------------------------------------------------------

const portInfo = (p) => ({ id: p.id, name: p.name, manufacturer: p.manufacturer ?? null, version: p.version ?? null,
  type: p.type, state: p.state ?? null, connection: p.connection ?? null });

// Mixer inputs are heard here: kept (as hex, while probing), counted, and passed to the consumer of
// that input (a link bound to it) and to the probes listening.
class Midi {
  constructor(access, rep) {
    Object.assign(this, { access, rep, capture: true, messages: [], heardCount: {}, consumers: new Map(), listeners: new Set(), changes: [] });
    this.inputs = [...access.inputs.values()].filter(mixerPort);
    this.outputs = [...access.outputs.values()].filter(mixerPort);
    this.opened = [];
    this.handlers = new Map();
    this.previousStateHandler = access.onstatechange;
    this.stateHandler = (e) => {
      const p = e.port;
      if (p && this.changes.length < 100) this.changes.push({ t: ms(rep.t0), id: p.id, name: p.name, type: p.type, state: p.state, connection: p.connection });
    };
    access.onstatechange = this.stateHandler;
  }
  async open(p) {
    const wasOpen = p.connection === 'open';
    if (!wasOpen) await p.open?.();
    if (!wasOpen) this.opened.push(p);
    if (p.type === 'input') {
      const handler = (e) => this.heard(p, e.data);
      this.handlers.set(p, { handler, previous: p.onmidimessage });
      p.onmidimessage = handler;
    }
    return true;
  }
  async close() {
    for (const [p, { handler, previous }] of this.handlers) {
      if (p.onmidimessage === handler) p.onmidimessage = previous ?? null;
    }
    if (this.access.onstatechange === this.stateHandler) this.access.onstatechange = this.previousStateHandler ?? null;
    this.consumers.clear();
    await Promise.all(this.opened.map((p) => this.rep.step(`close ${p.type} ${p.name}`, () => p.close?.())));
  }
  heard(input, data) {
    this.heardCount[input.name] = (this.heardCount[input.name] ?? 0) + 1;
    if (this.capture && data[0] < 0xF8 && this.messages.length < MAX_MESSAGES) this.messages.push({ t: ms(this.rep.t0), input: input.name, bytes: hex(data, 48) });
    for (const fn of this.listeners) { try { fn(input, data); } catch { /* a probe only */ } }
    this.consumers.get(input)?.(data);
  }
  // A transport over one output and one input, for StockLink (onmessage) and LinkClient (listen).
  bind(input, output) {
    const consumers = this.consumers;
    return {
      send: (b) => output.send(Array.from(b)),
      set onmessage(fn) { consumers.set(input, fn); },
      listen(fn) { consumers.set(input, (d) => { if (d[0] === 0xF0) fn(d); }); },
      close() { consumers.delete(input); },
    };
  }
  // One message out; every reply that decode() takes, on any input, within the window.
  async probe(output, bytes, windowMs, decode) {
    const replies = [];
    const t0 = now();
    const fn = (input, data) => { const d = decode(data); if (d) replies.push({ input: input.name, inputId: input.id, ms: ms(t0), ...d }); };
    this.listeners.add(fn);
    let sendError = null;
    try { output.send(Array.from(bytes)); } catch (e) { sendError = errorOf(e); }
    await pause(windowMs);
    this.listeners.delete(fn);
    return { output: output.name, outputId: output.id, sendError, replies };
  }
}

const stockReply = (data) => {
  if (data[0] !== 0xF0) return null;
  const r = parse(unpack7(data));
  return r ? { cmd: r.cmd, ok: r.ok, name: r.cmd === STOCK_CMD.name ? text(r.payload) : null, payload: hex(r.payload) } : null;
};

// The input to use with an output that was answered: its pair by name if that one answered.
function answeringReply(midi, output, replies) {
  const paired = pairPorts(midi.inputs, [output])[0]?.[0];
  const reply = (paired && replies.find((r) => r.inputId === paired.id)) || replies[0];
  return { input: midi.inputs.find((i) => i.id === reply.inputId), reply };
}

// --- M-Vave's firmware: the whole memory ---------------------------------------------------------------

async function readBlock(link, addr, len, tries, timeout) {
  const payload = [0, ...le(addr, 4), ...le(len, 3)];
  const attempts = [];
  for (let i = 0; i < tries; i++) {
    const t0 = now();
    const r = await link.request(packet(STOCK_CMD.read, payload), timeout);
    if (!r) { attempts.push({ result: 'timeout', ms: ms(t0) }); continue; }
    const p = r.payload;
    const good = r.cmd === STOCK_CMD.read && r.ok && p.length === 8 + len && p[0] === 0 && F.u32(p, 1) === addr
      && (p[5] | (p[6] << 8) | (p[7] << 16)) === len;
    if (good) { attempts.push({ result: 'ok', ms: ms(t0) }); return { data: p.subarray(8), attempts }; }
    attempts.push({ result: r.cmd === STOCK_CMD.read ? 'bad' : 'refused', cmd: r.cmd, ok: r.ok, length: p.length, head: hex(p, 8), ms: ms(t0) });
    if (r.cmd !== STOCK_CMD.read) break;
  }
  return { data: null, attempts };
}

async function readPass(link, { start = 0, size = FLASH, block = BLOCK, tries, timeout, progress, what }) {
  const data = new Uint8Array(size);
  const good = new Uint8Array(Math.ceil(size / block)); // 1: that block was read
  const failed = [], retried = [];
  const t0 = now();
  let run = 0, aborted = false, read = 0;
  for (let at = 0, k = 0; at < size; at += block, k++) {
    const n = Math.min(block, size - at);
    let r;
    try { r = await readBlock(link, start + at, n, tries, timeout); }
    catch (e) {
      const addr = hexAddr(start + at);
      failed.push({ addr, attempts: [{ result: 'send error', error: errorOf(e) }] });
      aborted = true;
      break;
    }
    if (r.data) {
      data.set(r.data, at);
      good[k] = 1;
      read += n;
      run = 0;
      if (r.attempts.length > 1) retried.push({ addr: hexAddr(start + at), attempts: r.attempts });
    } else {
      failed.push({ addr: hexAddr(start + at), attempts: r.attempts });
      // A block refused or garbled is noted and the pass goes on; only silence stops it.
      run = r.attempts.every((x) => x.result === 'timeout') ? run + 1 : 0;
      if (run >= MAX_FAILED_RUN) { aborted = true; break; }
    }
    progress?.({ phase: what, done: at + n, total: size });
  }
  return { data, good, failed, retried, aborted, read, ms: ms(t0) };
}

async function stockCollect(rep, link, { passes, tries, timeout, progress }) {
  const s = rep.data.stock = { name: null, nameMs: null, blockSize: BLOCK, tries, timeoutMs: timeout, requestedPasses: passes, passes: [],
    verified: false, differences: null, filledFromLaterPass: [], dump: null, sector0In64: null };
  const t0 = now();
  s.name = await rep.step('stock name', () => link.name());
  s.nameMs = ms(t0);
  rep.log(`M-Vave's firmware: ${s.name}`);
  const dumps = [];
  for (let k = 0; k < passes; k++) {
    rep.log(`reading the memory, pass ${k + 1} of ${passes}`);
    const r = await rep.step(`read pass ${k + 1}`, () => readPass(link, { tries, timeout, progress, what: `read ${k + 1}/${passes}` }));
    if (!r) break;
    const sendFailure = r.failed.at(-1)?.attempts.at(-1);
    if (sendFailure?.result === 'send error') rep.error(`read pass ${k + 1} at ${r.failed.at(-1).addr}`, sendFailure.error);
    s.passes.push({ ms: r.ms, bytesRead: r.read, complete: r.read === FLASH, aborted: r.aborted, failed: r.failed,
      retried: r.retried.slice(0, 64), retriedCount: r.retried.length, sha256: r.read === FLASH ? await sha256hex(r.data) : null });
    dumps.push(r);
    rep.log(`pass ${k + 1}: ${r.read} of ${FLASH} bytes in ${r.ms} ms, ${r.failed.length} blocks failed, ${r.retried.length} retried`);
    if (r.aborted) break;
  }
  if (!dumps.length) return null;
  // The first pass, with any block it missed taken from a later pass that read it.
  const dump = Uint8Array.from(dumps[0].data);
  const have = Uint8Array.from(dumps[0].good);
  for (const later of dumps.slice(1)) {
    for (let k = 0; k < have.length; k++) {
      if (have[k] || !later.good[k]) continue;
      dump.set(later.data.subarray(k * BLOCK, (k + 1) * BLOCK), k * BLOCK);
      have[k] = 1;
      s.filledFromLaterPass.push(hexAddr(k * BLOCK));
    }
  }
  const missing = [];
  for (let k = 0; k < have.length; k++) if (!have[k]) missing.push(k * BLOCK);
  // Blocks both passes read and that differ: an unstable read, or the mixer wrote in between.
  if (dumps.length > 1) {
    const [a, b] = dumps;
    const diff = [];
    for (let k = 0; k < have.length; k++) {
      const at = k * BLOCK;
      if (a.good[k] && b.good[k] && !F.equal(a.data.subarray(at, at + BLOCK), b.data.subarray(at, at + BLOCK))) diff.push(at);
    }
    s.differences = { count: diff.length, comparedBlocks: a.good.reduce((n, good, k) => n + (good && b.good[k]), 0), blocks: diff.slice(0, 64).map((at) => ({ addr: hexAddr(at),
      first: base64(a.data.subarray(at, at + BLOCK)), second: base64(b.data.subarray(at, at + BLOCK)) })) };
  }
  s.verified = passes >= 2 && s.passes.length === passes && s.passes.every((p) => p.complete && p.sha256 === s.passes[0].sha256);
  s.dump = { size: dump.length, complete: missing.length === 0, missing: missing.map(hexAddr),
    sha256: await sha256hex(dump), base64: base64(dump) };
  // Sector 0 again in 64-byte reads: the stock read ciphers sector 0 per call (docs/image.md,
  // "Sector 0"), so this shows how this version reads it.
  if (!dumps.some((p) => p.aborted)) {
    const small = await rep.step('sector 0 in 64-byte reads', () => readPass(link, { size: F.SECTOR, block: 64, tries, timeout, what: 'sector 0' }));
    if (small) s.sector0In64 = { complete: small.read === F.SECTOR, failed: small.failed, base64: base64(small.data) };
  }
  return dump;
}

// --- what the editor makes of it ------------------------------------------------------------------------

const entryInfo = (e) => ({ name: e.name, offset: hexAddr(e.offset), size: hexAddr(e.size), attr: e.attr, res: e.res, index: e.index, dataCrc: e.dataCrc });
const attempt = (fn) => { try { return { ok: true, ...fn() }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; } };

async function analyse(rep, dump) {
  const a = rep.data.analysis = { regions: [], head: null, sector0: null, directory: null, area: null, view: null, bootChain: null, used: null, plans: null, editor: null };
  const stock = rep.data.stock;
  if (!stock.verified) {
    const why = !stock.dump.complete ? 'the flash dump is incomplete' :
      stock.requestedPasses < 2 || stock.passes.length !== stock.requestedPasses || stock.passes.some((p) => !p.complete)
        ? 'at least two full reads are needed, and every requested pass must finish' : 'the full reads disagree';
    a.editor = { wouldInstall: null, why };
    return;
  }
  for (const [name, lo, hi] of REGIONS) {
    const part = dump.subarray(lo, hi);
    a.regions.push({ name, from: hexAddr(lo), to: hexAddr(hi), erased: part.every((x) => x === 0xFF), sha256: await sha256hex(part) });
  }
  a.head = { sector0: hex(dump.subarray(0, 64)), area: hex(dump.subarray(F.AREA_AT, F.AREA_AT + 64)) };
  const s0 = dump.subarray(0, F.SECTOR);
  a.sector0 = { asStored: attempt(() => ({ entries: F.sector0Entries(s0).map(entryInfo) })),
    asStockReadsIt: attempt(() => ({ entries: F.sector0Entries(F.sector0View(s0)).map(entryInfo) })) };
  a.directory = attempt(() => ({ entries: F.readEntries(dump, F.AREA_AT, null, F.SLOTS).map(entryInfo) }));
  a.area = attempt(() => {
    const ar = F.parseArea(dump.subarray(F.AREA_AT));
    return { entry: hexAddr(ar.entry), files: ar.files.map(([n, d]) => ({ name: n, size: d.length, crc16: F.crc16(d) })),
      regions: ar.regions.map((r) => ({ name: r.name, offset: hexAddr(r.offset), size: hexAddr(r.size) })) };
  });
  let before = null;
  a.view = attempt(() => { const [b, view] = IP.flashView(dump, 'auto'); before = b; return { view }; });
  if (before) {
    a.bootChain = attempt(() => {
      const c = IP.bootChain(before);
      return { pointer: hexAddr(c.pointer), entry: hexAddr(c.area.entry), entryFile: c.entryFile, entryAt: c.entryAt,
        files: c.area.files.map(([n, d]) => ({ name: n, size: d.length })), regions: c.area.regions.map((r) => ({ name: r.name, offset: hexAddr(r.offset), size: hexAddr(r.size) })) };
    });
    a.used = IP.used(before).map(([x, y]) => `${hexAddr(x)}..${hexAddr(y - 1)}`);
  }
  const files = rep.files;
  if (!files) { a.editor = { wouldInstall: null, why: 'the release files could not be read: no plan' }; return; }
  a.plans = {};
  for (const view of ['auto', 'stock', 'raw']) {
    a.plans[view] = attempt(() => ({ plan: IP.asJson(IP.plan(dump, files.app, files.cfg, new Uint8Array(0), IP.SLOT, null, view)) }));
  }
  // What the editor's installer decides on this memory (js/cycle-observer.js, previewPlan).
  const p = a.plans.auto.plan;
  if (!p) { a.editor = { wouldInstall: false, why: `the plan stopped: ${a.plans.auto.error}` }; return; }
  const fails = p.items.filter((i) => i.status === 'fail').map((i) => `${i.section}: ${i.text}`);
  const would = !p.failed && p.view === 'stock';
  a.editor = { wouldInstall: would, view: p.view, found: p.found, failedChecks: fails,
    why: would ? 'every check holds' : fails.length ? fails.join('; ') : `the memory reads as a ${p.view} image, not as M-Vave's firmware reads it` };
}

// --- our firmware -----------------------------------------------------------------------------------------

async function oursCollect(rep, transport) {
  const o = rep.data.ours = {};
  const client = new LinkClient(transport, { timeout: 500 });
  o.linkInfo = await rep.step('GET_INFO', () => client.linkInfo());
  o.cfgInfo = await rep.step('CFG_INFO', () => client.info());
  o.state = await rep.step('CFG_STATE', () => client.state());
  // STOCK with what 0: the check alone, nothing written (docs/link.md, "Commands").
  if (o.linkInfo?.caps?.includes('stock')) o.stockCheck = await rep.step('STOCK check', () => client.stock(false));
  // CFG_GET_BEGIN can cancel an active save or upload on 0.1.3. Never start a transfer here.
  client.close();
}

// --- the runs ------------------------------------------------------------------------------------------------

// Over USB (Web MIDI). midi(): the browser's requestMIDIAccess({ sysex: true }).
// timing: probe windows in ms, { link, stock } (tests shorten them).
export async function collect({ midi, nav = globalThis.navigator, base, get = globalThis.fetch, progress = () => {},
  timing = { link: 500, stock: 1200 }, passes = 2 } = {}) {
  const rep = new Report({ nav, base });
  rep.data.transport = 'USB';
  progress({ phase: 'environment' });
  rep.data.environment = await environment(rep, nav);
  await release(rep, base, get);
  const m = rep.data.midi = { permissionBefore: nav?.permissions ? await permission(nav) : null, granted: false, sysexEnabled: null, ms: null, error: null, permissionAfter: null };
  const t0 = now();
  let access;
  try { access = await midi(); m.granted = true; m.sysexEnabled = access.sysexEnabled ?? null; }
  catch (e) { m.error = errorOf(e); rep.error('MIDI access', e); }
  m.ms = ms(t0);
  if (nav?.permissions) m.permissionAfter = await permission(nav);
  if (!access) return rep.data;

  const io = new Midi(access, rep);
  rep.data.ports = { inputs: [...access.inputs.values()].map(portInfo), outputs: [...access.outputs.values()].map(portInfo),
    pairs: pairPorts(io.inputs, io.outputs).map(([i, o]) => ({ input: i.name, output: o.name, configPort: isConfigPort(o.name) })),
    opened: [] };
  try { await rep.step('mixer diagnostics', () => collectMixer(rep, io, { progress, timing, passes })); }
  finally { await io.close(); }
  rep.data.messages = { kept: io.messages, heard: io.heardCount, portChanges: io.changes };
  progress({ phase: 'done' });
  return rep.data;
}

async function collectMixer(rep, io, { progress, timing, passes }) {
  for (const p of [...io.inputs, ...io.outputs]) {
    const t1 = now();
    const r = await rep.step(`open ${p.type} ${p.name}`, () => io.open(p));
    rep.data.ports.opened.push({ id: p.id, name: p.name, type: p.type, ok: !!r, ms: ms(t1), connection: p.connection ?? null });
  }
  const outputs = io.outputs.filter((o) => rep.data.ports.opened.some((p) => p.type === 'output' && p.id === o.id && p.ok));

  // Ours first (GET_INFO), as the editor does; then M-Vave's name on every output.
  progress({ phase: 'looking for the mixer' });
  let ours = null, stock = null;
  for (const out of outputs.filter((o) => !PERFORMANCE(o.name ?? ''))) {
    for (let t = 0; t < 2 && !ours; t++) {
      const seq = (0x40 + rep.data.probes.length) & 0xFF;
      const pr = await io.probe(out, command(seq, LINK_CMD.info), timing.link, (d) => {
        const r = decodeReply(d);
        return r && r.seq === seq && r.cmd === LINK_CMD.info ? { status: r.status, payload: hex(r.payload) } : null;
      });
      rep.data.probes.push({ request: 'GET_INFO', try: t + 1, ...pr });
      const valid = pr.replies.filter((r) => r.status === 0);
      if (valid.length) ours = { output: out, input: answeringReply(io, out, valid).input };
      else if (pr.replies.length) break;
    }
    if (ours) break;
  }
  if (!ours) {
    for (const out of outputs) {
      for (let t = 0; t < 2; t++) {
        const pr = await io.probe(out, pack7(packet(STOCK_CMD.name, [])), timing.stock, stockReply);
        rep.data.probes.push({ request: "M-Vave's name (0x11)", try: t + 1, ...pr });
        const named = pr.replies.filter((r) => r.ok && r.name && MIXER_NAME.test(r.name));
        if (named.length && !stock) {
          const { input, reply } = answeringReply(io, out, named);
          stock = { output: out, input, name: reply.name };
        }
        if (pr.replies.length) break;
      }
    }
  }
  io.capture = false;

  if (ours) {
    rep.data.mixer = { firmware: 'better-smc-mixer', output: ours.output.name, input: ours.input.name };
    rep.log(`our firmware answered on ${ours.output.name}`);
    progress({ phase: 'reading better-smc-mixer' });
    await oursCollect(rep, io.bind(ours.input, ours.output));
    rep.data.mixer.version = rep.data.ours.linkInfo?.fwVersion ?? null;
  } else if (stock) {
    rep.data.mixer = { firmware: "M-Vave's", name: stock.name, output: stock.output.name, input: stock.input.name };
    rep.log(`M-Vave's firmware answered on ${stock.output.name} (replies on ${stock.input.name}): ${stock.name}`);
    // The editor's link to M-Vave's firmware (js/mixer.js connectStock): 1 s, 3 tries.
    const link = new StockLink(io.bind(stock.input, stock.output), { timeout: 1000 });
    const dump = await stockCollect(rep, link, { passes, tries: 3, timeout: 1000, progress });
    if (dump) { progress({ phase: 'checking' }); await rep.step('analysis', () => analyse(rep, dump)); }
  } else {
    rep.data.mixer = { firmware: null };
    rep.log('no mixer answered on any MIDI port');
  }
}

// --- for the page ------------------------------------------------------------------------------------------------

// What the page shows: [{ ok (true, false or null: neutral), text }].
export function summary(r) {
  const out = [];
  const say = (ok, line) => out.push({ ok, text: line });
  if (r.transport === 'USB') {
    if (!r.midi?.granted) say(false, `The browser gave no MIDI access: ${r.midi?.error?.message ?? 'refused'}.`);
    else say(true, `MIDI access granted; ${r.ports?.inputs.length ?? 0} inputs and ${r.ports?.outputs.length ?? 0} outputs.`);
  }
  if (r.release && !r.release.files) say(false, 'The firmware files of this site could not be read: the installer\'s checks did not run.');
  const mx = r.mixer;
  if (mx?.firmware === 'better-smc-mixer') say(true, `The mixer runs better-smc-mixer ${mx.version ?? ''} (port ${mx.output}).`);
  else if (mx?.firmware === "M-Vave's") say(true, `The mixer runs M-Vave's firmware ${mx.name} (port ${mx.output}).`);
  else if (mx) say(false, 'No mixer answered.');
  const s = r.stock;
  if (s?.dump) {
    const failed = s.passes.reduce((n, p) => n + p.failed.length, 0);
    const comparison = s.verified ? ', the passes are identical' :
      s.dump.complete && s.passes.length > 1 ? ', repeat verification did not pass' : '';
    say(s.verified, `Memory read ${s.passes.length > 1 ? `${s.passes.length} times` : 'once'}: ${s.dump.complete ? 'all 512 KB' : `${s.dump.missing.length} blocks missing`}`
      + `${failed ? `, ${failed} blocks failed in a pass` : ''}${comparison}.`);
  }
  const e = r.analysis?.editor;
  if (e) say(e.wouldInstall, e.wouldInstall ? 'The installer\'s checks all hold on this memory.' :
    e.wouldInstall === null ? `Installation checks were not run: ${e.why}.` : `The installer would stop: ${e.why}.`);
  if (r.ours?.stockCheck) say(r.ours.stockCheck.status === 'ok', `Read-only check for returning to M-Vave's firmware: ${r.ours.stockCheck.status}.`);
  if (r.errors.length) say(null, `${r.errors.length} step${r.errors.length === 1 ? '' : 's'} failed (in the file).`);
  return out;
}

// Select public fields explicitly. Keep installer outcomes, not the underlying bytes or device IDs.
function publicReport(r) {
  const pick = (obj, keys) => obj == null ? null : Object.fromEntries(keys.filter((k) => Object.hasOwn(obj, k)).map((k) => [k, obj[k]]));
  const ports = (list) => list.map((p) => pick(p, ['name', 'manufacturer', 'version', 'type', 'state', 'connection', 'ok', 'ms']));
  const attempts = (blocks) => blocks.map((b) => ({ addr: b.addr, attempts: b.attempts.map((a) =>
    pick(a, ['result', 'cmd', 'ok', 'length', 'ms'])) }));
  const s = r.stock;
  const a = r.analysis;
  const plans = a?.plans && Object.fromEntries(Object.entries(a.plans).map(([view, p]) => [view, {
    ...pick(p, ['ok', 'error']), plan: pick(p.plan, ['view', 'found', 'items', 'failed']),
  }]));
  return {
    ...pick(r, ['format', 'version', 'editorModules', 'created', 'transport', 'environment', 'release', 'midi', 'mixer', 'log', 'errors']),
    page: r.page.split(/[?#]/)[0],
    ports: r.ports && { inputs: ports(r.ports.inputs), outputs: ports(r.ports.outputs), opened: ports(r.ports.opened), pairs: [] },
    probes: r.probes.map((p) => ({ ...pick(p, ['request', 'try', 'output', 'sendError']),
      replies: p.replies.map((reply) => pick(reply, ['input', 'ms', 'cmd', 'ok', 'name', 'status'])) })),
    stock: s && { ...pick(s, ['name', 'nameMs', 'blockSize', 'tries', 'timeoutMs', 'requestedPasses', 'verified', 'filledFromLaterPass']),
      passes: s.passes.map((p) => ({ ...pick(p, ['ms', 'bytesRead', 'complete', 'aborted', 'retriedCount']),
        failed: attempts(p.failed), retried: attempts(p.retried) })),
      differences: pick(s.differences, ['count', 'comparedBlocks']),
      dump: pick(s.dump, ['size', 'complete', 'missing']),
      sector0In64: s.sector0In64 && { complete: s.sector0In64.complete, failed: attempts(s.sector0In64.failed) } },
    analysis: a && { editor: a.editor, plans },
    ours: r.ours && { linkInfo: r.ours.linkInfo, stockCheck: r.ours.stockCheck,
      cfgInfo: pick(r.ours.cfgInfo, ['version', 'binaryVersion', 'schemaVersion', 'maxLength', 'chunk', 'state', 'source', 'revision', 'store', 'generation']),
      state: pick(r.ours.state, ['preset', 'page', 'shift', 'bluetooth', 'central', 'store', 'revision']) },
    messages: r.messages && { heard: r.messages.heard, portChanges: ports(r.messages.portChanges), kept: [] },
  };
}

export function reportFile(r, { public: share = false } = {}) {
  const at = r.created.slice(0, 16).replace('T', ' ').replace(':', '-');
  return { name: `BSM-Diagnostics ${share ? 'Public ' : ''}${at}.json`, text: JSON.stringify(share ? publicReport(r) : r, null, 1) };
}
