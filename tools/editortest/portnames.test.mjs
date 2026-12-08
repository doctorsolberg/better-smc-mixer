// Host-only: MixerDevice.find() on the port names each system gives the mixer's USB ports.
// Fake Web MIDI; only GET_INFO is answered, on the port that carries the link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MixerDevice } from '../../app/editor/js/mixer.js';
import { Codec } from '../../app/editor/js/cfgbin.js';
import { CMD, KIND_REPLY, record, frame } from '../../app/editor/js/link.js';

globalThis.CustomEvent ??= class extends Event { constructor(t, o) { super(t); this.detail = o?.detail; } };
const codec = new Codec(JSON.parse(readFileSync('config/schema.json', 'utf8')));

// GET_INFO's reply: version 1, variant 0, caps 'config', a 4-byte build ID, version "0.1.3".
function infoPayload() {
  const p = new Uint8Array(16);
  p[0] = 1; p[3] = 1 << 7; p[15] = 4;
  return [...p, 0xAB, 0xCD, 0xEF, 0x01, 5, ...[...'0.1.3'].map((c) => c.charCodeAt(0))];
}

// The mixer's two USB ports as one system names them: [performance, configuration], each
// { in, out }. The configuration pair answers the link; the performance pair stays silent.
function access([perf, conf]) {
  const asked = [];
  const port = (name, type, send) => ({ name, type, state: 'connected', onmidimessage: null, send });
  const confIn = port(conf.in, 'input');
  const confOut = port(conf.out, 'output', (bytes) => {
    asked.push(conf.out);
    const r = record(Uint8Array.from(bytes));
    if (r[2] !== CMD.info) return;
    queueMicrotask(() => confIn.onmidimessage?.({ data: frame([KIND_REPLY, r[1], r[2], 0, ...infoPayload()]) }));
  });
  const perfIn = port(perf.in, 'input'), perfOut = port(perf.out, 'output', () => asked.push(perf.out));
  return { asked, value: { inputs: new Map([['p', perfIn], ['c', confIn]]), outputs: new Map([['p', perfOut], ['c', confOut]]) } };
}

const SYSTEMS = {
  'macOS (CoreMIDI)': [{ in: 'SMC-Mixer', out: 'SMC-Mixer' }, { in: 'SMC-Mixer Config', out: 'SMC-Mixer Config' }],
  'Windows, legacy WinMM names': [{ in: 'SMC-Mixer', out: 'SMC-Mixer' }, { in: 'MIDIIN2 (SMC-Mixer)', out: 'MIDIOUT2 (SMC-Mixer)' }],
  'Windows, a second mixer of the same model': [{ in: '2- SMC-Mixer', out: '2- SMC-Mixer' }, { in: 'MIDIIN2 (2- SMC-Mixer)', out: 'MIDIOUT2 (2- SMC-Mixer)' }],
  'Windows MIDI Services, new-style names': [{ in: 'SMC-Mixer', out: 'SMC-Mixer' }, { in: 'SMC-Mixer Config', out: 'SMC-Mixer Config' }],
  'Linux (ALSA)': [{ in: 'SMC-Mixer:SMC-Mixer 20:0', out: 'SMC-Mixer:SMC-Mixer 20:0' }, { in: 'SMC-Mixer:SMC-Mixer Config 20:1', out: 'SMC-Mixer:SMC-Mixer Config 20:1' }],
};

for (const [system, ports] of Object.entries(SYSTEMS)) {
  test(`find() reaches the configuration port: ${system}`, async () => {
    const a = access(ports);
    const m = new MixerDevice(codec);
    const found = await m.find(a.value);
    assert.ok(found, `no mixer found among ${JSON.stringify(ports)}`);
    assert.equal(found.output.name, ports[1].out);
    assert.equal(found.input.name, ports[1].in);
    assert.equal(found.linkInfo.fwVersion, '0.1.3');
    assert.ok(!a.asked.includes(ports[0].out), 'the performance port was asked');
  });
}

test('the configuration port counts as USB on Windows too', async () => {
  const { pairPorts, isConfigPort } = await import('../../app/editor/js/mixer.js');
  assert.equal(typeof pairPorts, 'function');
  assert.ok(isConfigPort('MIDIOUT2 (SMC-Mixer)'));
  assert.ok(isConfigPort('MIDIIN2 (2- SMC-Mixer)'));
  assert.ok(isConfigPort('SMC-Mixer Config'));
  assert.ok(isConfigPort('SMC-Mixer:SMC-Mixer Config 20:1'));
  assert.ok(!isConfigPort('SMC-Mixer'));
  assert.ok(!isConfigPort('MIDIOUT2 (Synth)'));
  assert.ok(!isConfigPort('Better-SMC-Mixer Bluetooth'));
});

test('pairPorts matches a Windows MIDIINn input to its MIDIOUTn output, never across devices', async () => {
  const { pairPorts } = await import('../../app/editor/js/mixer.js');
  const ins = ['SMC-Mixer', 'MIDIIN2 (SMC-Mixer)', 'MIDIIN2 (2- SMC-Mixer)', 'Synth'].map((name) => ({ name }));
  const outs = ['MIDIOUT2 (2- SMC-Mixer)', 'SMC-Mixer', 'MIDIOUT2 (SMC-Mixer)', 'MIDIOUT3 (SMC-Mixer)'].map((name) => ({ name }));
  const pairs = pairPorts(ins, outs).map(([i, o]) => `${i.name} | ${o.name}`).sort();
  assert.deepEqual(pairs, ['MIDIIN2 (2- SMC-Mixer) | MIDIOUT2 (2- SMC-Mixer)', 'MIDIIN2 (SMC-Mixer) | MIDIOUT2 (SMC-Mixer)', 'SMC-Mixer | SMC-Mixer']);
});
