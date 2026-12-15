// One scan downloads one full report for private sharing. Keep a manual download as a fallback.
import { collect, summary, reportFile } from './diag.js';

const $ = (s) => document.querySelector(s);
const run = $('#run');
const status = $('#status');
const bar = $('#bar');
const list = $('#summary');
const full = $('#full');
let report = null;

function save() {
  if (!report) return;
  const file = reportFile(report);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([file.text], { type: 'application/json' }));
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function progress({ phase, done, total }) {
  const text = total ? `${phase}: ${Math.round((100 * done) / total)}%` : `${phase}…`;
  if (status.textContent !== text) status.textContent = text;
  bar.hidden = !total;
  if (total) { bar.max = total; bar.value = done; }
}

run.addEventListener('click', async () => {
  run.disabled = true;
  full.disabled = true;
  report = null;
  list.replaceChildren();
  bar.hidden = true;
  status.textContent = 'Starting…';
  if (!('requestMIDIAccess' in navigator)) {
    status.textContent = 'This browser has no Web MIDI. Open this page in Chrome, Edge or Brave on a computer.';
    run.disabled = false;
    return;
  }
  try {
    report = await collect({ midi: () => navigator.requestMIDIAccess({ sysex: true }), base: location.href, progress });
  } catch (e) {
    status.textContent = `The diagnostics stopped: ${e?.message ?? e}`;
    run.disabled = false;
    return;
  }

  for (const { ok, text } of summary(report)) {
    const li = document.createElement('li');
    li.className = ok === true ? 'ok' : ok === false ? 'bad' : '';
    li.textContent = text;
    list.append(li);
  }
  bar.hidden = true;
  const contents = report.stock?.dump?.complete ? 'The file includes the full flash dump.' :
    report.stock?.dump ? 'The file includes the flash blocks that were read and lists any gaps.' :
      'No flash dump was collected; the file contains the diagnostic results only.';
  status.textContent = `Done. ${contents} If the download didn’t start, click “Save full report”.`;
  full.disabled = false;
  run.disabled = false;
  run.textContent = 'Run again';
  save();
});
full.addEventListener('click', save);
