// Reload recovery, the upload queue and reconnecting: the paths that only run when something
// went wrong during a roast.
// Fixed zone: the date test below needs a zone where the local and the UTC date differ.
process.env.TZ = 'Asia/Taipei';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resumePoint, MAX_FILL_SEC } from '../src/recovery.js';
import { pruneList, OutboxRunner, KEEP_SYNCED } from '../src/outbox.js';
import { postToBridge } from '../src/sync.js';
import { El600UsbClient } from '../src/usb.js';
import { CH340_VENDOR_ID, CH340_PRODUCT_ID } from '../src/ch340.js';

const T0 = Date.UTC(2026, 11, 18, 2, 0, 0);

test('recovery: a reload keeps the real timeline, the time away becomes a gap', () => {
  // Last reading at slot 599 (10:00 into the session); the page comes back 25 s later.
  const at = resumePoint({ startedUtc: T0, lastSlot: 599, lastTMs: 599020, nowUtc: T0 + 625300 });
  assert.equal(at.elapsedMs, 625300);
  assert.equal(at.nextSlot, 600, 'the sampling loop fills 600..624 as missed');
  assert.equal(at.gapSec, 25);
});

test('recovery: an immediate reload continues at the next slot with no gap', () => {
  const at = resumePoint({ startedUtc: T0, lastSlot: 599, lastTMs: 599020, nowUtc: T0 + 600100 });
  assert.equal(at.nextSlot, 600);
  assert.equal(at.gapSec, 0);
  assert.ok(at.elapsedMs >= 600020, 'never before the slot after the last stored one');
});

test('recovery: a wall clock set back never reuses a stored slot', () => {
  const at = resumePoint({ startedUtc: T0, lastSlot: 599, lastTMs: 599020, nowUtc: T0 - 3600000 });
  assert.equal(at.nextSlot, 600);
  assert.equal(Math.floor(at.elapsedMs / 1000), 600);
});

test('recovery: away longer than the fill limit jumps to real time without filling', () => {
  const away = (MAX_FILL_SEC + 100) * 1000;
  const at = resumePoint({ startedUtc: T0, lastSlot: 599, lastTMs: 599020, nowUtc: T0 + 600000 + away });
  assert.equal(at.nextSlot, Math.floor(at.elapsedMs / 1000), 'no missed rows are written');
  assert.equal(at.gapSec, MAX_FILL_SEC + 100);
  // One second under the limit still fills.
  const near = resumePoint({ startedUtc: T0, lastSlot: 599, lastTMs: 599020, nowUtc: T0 + 600000 + MAX_FILL_SEC * 1000 });
  assert.equal(near.nextSlot, 600);
});

test('recovery: a session with marks but no reading yet starts from the wall clock', () => {
  const at = resumePoint({ startedUtc: T0, lastSlot: -1, lastTMs: 0, nowUtc: T0 + 4200 });
  assert.equal(at.nextSlot, 0);
  assert.equal(at.elapsedMs, 4200);
});

const item = (id, status, closedUtc) => ({ sessionId: id, status, closedUtc, payload: {} });

test('outbox: only uploaded sessions beyond the newest N are removed', () => {
  const items = [
    item('old-pending', 'pending', 1), item('old-error', 'error', 2),
    item('s3', 'synced', 3), item('s4', 'synced', 4), item('s5', 'synced', 5)
  ];
  assert.deepEqual(pruneList(items, 2), ['s3']);
  assert.deepEqual(pruneList(items, 3), []);
  assert.deepEqual(pruneList(items, 0), ['s5', 's4', 's3'], 'not-uploaded sessions stay at any age');
  assert.ok(KEEP_SYNCED >= 10);
});

function fakeStore(items) {
  const map = new Map(items.map((i) => [i.sessionId, { ...i }]));
  return {
    map,
    deleted: [],
    listOutbox: async () => [...map.values()],
    updateOutbox: async (id, patch) => { map.set(id, { ...map.get(id), ...patch }); },
    async deleteSession(id) { this.deleted.push(id); map.delete(id); }
  };
}

test('outbox: a run uploads what is pending, keeps a failed one, then prunes', async () => {
  const store = fakeStore([item('a', 'synced', 1), item('b', 'pending', 2), item('c', 'error', 3), item('d', 'pending', 4)]);
  const sent = [];
  const runner = new OutboxRunner({
    store,
    keep: 2,
    upload: async (it) => {
      sent.push(it.sessionId);
      if (it.sessionId === 'd') throw new Error('quota');
      return { folder_url: `drive/${it.sessionId}` };
    }
  });
  const res = await runner.run();
  assert.deepEqual(sent.sort(), ['b', 'c', 'd'], 'the uploaded one is not sent again');
  assert.deepEqual({ pending: res.pending, ok: res.ok, pruned: res.pruned, failed: res.failed }, { pending: 3, ok: 2, pruned: 1, failed: ['quota'] });
  assert.deepEqual(store.deleted, ['a'], 'oldest uploaded session beyond the limit');
  assert.equal(store.map.get('d').status, 'error');
  assert.equal(store.map.get('d').lastError, 'quota');
  assert.equal(store.map.get('c').driveUrl, 'drive/c');
});

test('outbox: asked while a run is going, no second run starts; what was queued meanwhile still uploads', async () => {
  const store = fakeStore([item('a', 'pending', 1)]);
  let release;
  const sent = [];
  const runner = new OutboxRunner({ store, upload: (it) => { sent.push(it.sessionId); return new Promise((r) => { release = r; }); } });
  const first = runner.run();
  await new Promise((r) => setImmediate(r));
  // A session is archived while 'a' is uploading, and its upload is asked for.
  store.map.set('b', item('b', 'pending', 2));
  assert.equal(await runner.run(), null);
  assert.deepEqual(sent, ['a'], 'nothing is sent twice at the same time');
  release({ folder_url: 'x' });
  await new Promise((r) => setImmediate(r));
  release({ folder_url: 'y' });
  assert.equal((await first).ok, 2);
  assert.deepEqual(sent, ['a', 'b']);
  // The guard is released: a later run works again.
  assert.equal((await runner.run()).pending, 0);
});

test('bridge: a request that never answers ends with a timeout, a quick one is untouched', async () => {
  const cfg = { url: 'https://script.google.com/macros/s/mock/exec', secret: 'k'.repeat(40) };
  const hang = (_url, init) => new Promise((_res, rej) => {
    init.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  await assert.rejects(() => postToBridge(cfg, 'ping', {}, hang, 30), /連線逾時/);
  const quick = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, n: 1 }) });
  assert.equal((await postToBridge(cfg, 'ping', {}, quick, 30)).n, 1);
  // A failure that is not the timeout keeps its own message.
  await assert.rejects(() => postToBridge(cfg, 'ping', {}, async () => { throw new Error('dns'); }, 30), /dns/);
});

test('usb: the connect button opens an allowed adapter without the chooser, else asks', async () => {
  const ch340 = { vendorId: CH340_VENDOR_ID, productId: CH340_PRODUCT_ID, tag: 'allowed' };
  const other = { vendorId: 0x1234, productId: 1 };
  const picked = { vendorId: CH340_VENDOR_ID, productId: CH340_PRODUCT_ID, tag: 'picked' };
  const had = Object.getOwnPropertyDescriptor(globalThis.navigator, 'usb');
  const run = async (allowed, openFails) => {
    let asked = 0;
    Object.defineProperty(globalThis.navigator, 'usb', {
      configurable: true,
      value: {
        addEventListener() {},
        getDevices: async () => allowed,
        requestDevice: async () => { asked += 1; return picked; }
      }
    });
    const client = new El600UsbClient();
    client._openDevice = async (d) => {
      if (openFails && d.tag === 'allowed') throw new Error('stale');
      return { opened: d.tag };
    };
    const info = await client.connectInteractive();
    return { asked, opened: info.opened };
  };
  try {
    assert.deepEqual(await run([other, ch340], false), { asked: 0, opened: 'allowed' });
    assert.deepEqual(await run([other], false), { asked: 1, opened: 'picked' });
    assert.deepEqual(await run([ch340], true), { asked: 1, opened: 'picked' });
  } finally {
    if (had) Object.defineProperty(globalThis.navigator, 'usb', had);
    else delete globalThis.navigator.usb;
  }
});

test('connect button: left alone only while readings arrive; a silent or hung link is reopened', async () => {
  const { linkHealthy, LINK_HEALTHY_MS } = await import('../src/linkalert.js');
  assert.equal(linkHealthy({ connected: true, sinceOkMs: 900 }), true);
  assert.equal(linkHealthy({ connected: true, sinceOkMs: LINK_HEALTHY_MS + 1 }), false, 'connected but answering nothing');
  assert.equal(linkHealthy({ connected: true, sinceOkMs: null }), false, 'no reading yet');
  assert.equal(linkHealthy({ connected: false, sinceOkMs: 900 }), false);
});

test('link alert: buzzes on the first second without the adapter however it was lost, again while a batch is in the drum', async () => {
  const { linkAlert, LINK_REBUZZ_SEC, LINK_TEXT, LINK_TEXT_DRILL } = await import('../src/linkalert.js');
  const run = (statuses, live) => { let n = 0; return statuses.map((status) => { const r = linkAlert(n, { status, live }); n = r.noDevSec; return r; }); };
  // Pulled between two readings, lost mid-transfer, and lost after timeouts: each buzzes
  // on its first 'no device' second and writes the banner once.
  for (const lead of [[], ['write_fail'], ['timeout', 'timeout', 'bad']]) {
    const r = run([...lead, 'no_device', 'no_device', 'no_device'], false);
    const first = r[lead.length];
    assert.ok(first.buzz && first.entered && first.banner === LINK_TEXT, JSON.stringify(lead));
    assert.ok(r.slice(0, lead.length).every((x) => !x.buzz && !x.banner && !x.entered), 'a missed reading with the adapter there is no call to reconnect');
    assert.ok(r.slice(lead.length + 1).every((x) => !x.buzz && !x.entered), 'not every second');
  }
  const gone = (n) => Array(n).fill('no_device');
  assert.equal(run(gone(LINK_REBUZZ_SEC), true).at(-1).buzz, true, 'a batch is losing its curve');
  assert.equal(run(gone(LINK_REBUZZ_SEC), false).at(-1).buzz, false, 'between batches: once');
  // Back: the banner comes down once, and a later loss starts over.
  const back = run(['no_device', 'no_device', 'ok', 'ok', 'no_device'], false);
  assert.deepEqual(back.map((x) => x.left), [false, false, true, false, false]);
  assert.equal(back[4].buzz, true);
  assert.equal(run(['ok', 'ok'], true).some((x) => x.left || x.buzz || x.banner), false);
  assert.equal(linkAlert(0, { status: 'no_device', live: true, canTap: false }).banner, LINK_TEXT_DRILL, 'a drill has no button to point at');
  for (const text of [LINK_TEXT, LINK_TEXT_DRILL]) assert.ok([...text].length <= 20, text);
});

test('sheet row: the development share is one number (dtr_pct = dev_pct), times to 0.1 s', async () => {
  const { buildSessionPackage } = await import('../src/sync.js');
  const { extractBatches } = await import('../src/roast.js');
  for (const sc of scenarioMatrix().slice(0, 12)) {
    const { samples, truth } = simulateRoast(sc);
    const m = new RoastStateMachine();
    // Times off the whole second, as real taps are.
    m.record('charge', { pressMs: truth.chargeSec * 1000 + 317, confirmMs: truth.chargeSec * 1000 + 1317, utcMs: 0 });
    m.record('crack', { pressMs: truth.fcSec * 1000 + 611, confirmMs: truth.fcSec * 1000 + 611, utcMs: 0 });
    m.record('drop', { pressMs: truth.dropSec * 1000 + 149, confirmMs: truth.dropSec * 1000 + 1149, utcMs: 0 });
    const [row] = (await buildSessionPackage({ sessionMeta: { sessionId: 's', startedUtc: 0 }, samples, events: m.events, batches: extractBatches(m.events), alogMap: {} })).payload.summary_rows;
    assert.equal(row.dtr_pct, row.dev_pct, sc.id);
    for (const k of ['tp_s', 'dry_s']) assert.equal(row[k], Math.round(row[k] * 10) / 10, `${sc.id} ${k}`);
  }
});

// --- Findings of the 2026-12-18 review ---
import { simulateRoast, scenarioMatrix } from '../src/simulate.js';
import { EventDetector } from '../src/detect.js';
import { computeProfile } from '../src/profile.js';
import { RoastStateMachine } from '../src/roast.js';
import { buildAlog } from '../src/alog.js';

test('summary: with first crack not tapped the curve shape is still examined', () => {
  const sc = scenarioMatrix().find((s) => s.id.includes('crashflick'));
  const sim = simulateRoast(sc);
  const t = sim.truth;
  const marked = computeProfile(sim.samples, { chargeMs: t.chargeSec * 1000, crackMs: t.fcSec * 1000, dropMs: t.dropSec * 1000 });
  const untapped = computeProfile(sim.samples, { chargeMs: t.chargeSec * 1000, crackMs: null, dropMs: t.dropSec * 1000 });
  assert.equal(marked.shape.crash.detected, true);
  assert.notEqual(untapped.fc.source, 'marked');
  assert.equal(untapped.shape.crash.detected || untapped.shape.flick.detected, true, 'a crash/flick roast is not reported as clean');
  // The other side: a clean roast stays clean without the tap.
  const clean = scenarioMatrix().find((s) => s.id.includes('classic'));
  const cs = simulateRoast(clean);
  const cp = computeProfile(cs.samples, { chargeMs: cs.truth.chargeSec * 1000, crackMs: null, dropMs: cs.truth.dropSec * 1000 });
  assert.equal(cp.shape.crash.detected, false);
  assert.equal(cp.shape.flick.detected, false);
});

test('turning point: knob notes before it is confirmed do not move it', () => {
  const sc = scenarioMatrix().find((s) => s.id.includes('classic'));
  const sim = simulateRoast(sc);
  const chargeMs = Math.round(sim.truth.chargeSec * 1000);
  const run = (syncEverySec) => {
    const d = new EventDetector();
    let tp = null;
    for (const s of sim.samples) {
      // Readings carry fractional ms, as on the phone.
      d.push({ ...s, tMs: s.tMs + 0.37 });
      const sec = (s.tMs - chargeMs) / 1000;
      if (sec >= 0 && (sec < 1 || (syncEverySec && sec % syncEverySec < 1))) d.syncFromRoast({ live: true, chargeMs, crackMs: null, lastDropMs: null });
      if (d.tp && !tp) tp = d.tp;
    }
    return tp;
  };
  const quiet = run(0);
  const busy = run(2);
  assert.ok(quiet, 'turning point found');
  assert.ok(busy, 'turning point found with knob notes');
  assert.equal(busy.tMs, quiet.tMs);
});

test('marks: yellowing is refused after first crack, accepted before it', () => {
  const at = (ms) => ({ pressMs: ms, confirmMs: ms, utcMs: 0 });
  const late = new RoastStateMachine();
  late.record('charge', { pressMs: 0, confirmMs: 1000, utcMs: 0 });
  assert.ok(late.record('crack', at(500000)));
  assert.equal(late.record('yellow', at(520000)), null);
  const early = new RoastStateMachine();
  early.record('charge', { pressMs: 0, confirmMs: 1000, utcMs: 0 });
  assert.ok(early.record('yellow', at(300000)));
  assert.ok(early.record('crack', at(500000)));
});

test('alog: roastisodate is the local date of the charge', () => {
  const sim = simulateRoast(scenarioMatrix()[0]);
  const t = sim.truth;
  const utcMs = Date.UTC(2026, 11, 17, 17, 30, 0); // 01:30 on the 18th in Taiwan, still the 17th in UTC
  const ev = (event, sec) => ({ event, press_ms: sec * 1000, utc_ms: utcMs, note: '' });
  const alog = buildAlog({ batch: 1, beanName: 'x', inG: 400, charge: ev('charge', t.chargeSec), crack: ev('crack', t.fcSec), drop: ev('drop', t.dropSec), adjustments: [], startKnobs: null }, sim.samples, { sessionId: 'S' });
  assert.match(alog, /'roastisodate': '2026-12-18'/);
});

test('outbox: a failed upload is not retried in the same run, even when asked again', async () => {
  const store = fakeStore([item('a', 'pending', 1)]);
  let calls = 0;
  let fail;
  const runner = new OutboxRunner({ store, upload: () => { calls += 1; return new Promise((_r, rej) => { fail = rej; }); } });
  const first = runner.run();
  await new Promise((r) => setImmediate(r));
  assert.equal(await runner.run(), null);
  fail(new Error('offline'));
  assert.deepEqual((await first).failed, ['offline']);
  assert.equal(calls, 1);
});

test('archive: a session with its end mark is queued and closed; a failure leaves it open', async () => {
  const { archiveSession, hasEnded, closedMeta } = await import('../src/archive.js');
  const sim = simulateRoast(scenarioMatrix()[0]);
  const t = sim.truth;
  const r = new RoastStateMachine();
  const hold = (type, sec) => r.record(type, { pressMs: sec * 1000, confirmMs: sec * 1000 + 1000, utcMs: 1700000000000 + sec * 1000 });
  hold('charge', t.chargeSec);
  hold('drop', t.dropSec);
  assert.equal(hasEnded(r.events), false);
  hold('end', t.dropSec + 30);
  assert.equal(hasEnded(r.events), true);
  const meta = { sessionId: 'S_ARCH', startedUtc: 1700000000000, state: 'active' };
  assert.equal(closedMeta(meta, r.events, 5).closedUtc, 1700000000000 + (t.dropSec + 30) * 1000, 'closed when 結束 was held');
  const queued = [];
  const n = await archiveSession({ store: { enqueueOutbox: async (pkg) => { queued.push(pkg); } }, meta, samples: sim.samples.map((s, i) => ({ ...s, slot: i })), events: r.events });
  assert.equal(n, 1);
  assert.equal(queued[0].sessionMeta.state, 'closed');
  assert.ok(queued[0].payload.files['roast_01.alog']);
  await assert.rejects(() => archiveSession({ store: { enqueueOutbox: async () => { throw new Error('quota'); } }, meta, samples: sim.samples, events: r.events }), /quota/);
});

test('sensor read: a lost or broken reply is asked for once more in the same second', async () => {
  const { readWithRetry } = await import('../src/usb.js');
  const ok = { status: 'ok', tempC: 180.2, raw257: 1802 };
  const run = async (replies) => {
    const asked = [];
    const res = await readWithRetry(async (ms) => { asked.push(ms); return replies[asked.length - 1]; }, { sleep: async () => {} });
    return { status: res.status, tries: res.tries, asked };
  };
  assert.deepEqual(await run([ok]), { status: 'ok', tries: 1, asked: [400] });
  assert.deepEqual(await run([{ status: 'timeout' }, ok]), { status: 'ok', tries: 2, asked: [400, 300] });
  assert.deepEqual(await run([{ status: 'bad' }, ok]), { status: 'ok', tries: 2, asked: [400, 300] });
  assert.deepEqual(await run([{ status: 'timeout' }, { status: 'bad' }]), { status: 'bad', tries: 2, asked: [400, 300] });
  // Asking again cannot help here, and both tries together must stay inside the one-second slot.
  for (const status of ['no_device', 'exception', 'missed', 'write_fail']) {
    assert.deepEqual(await run([{ status }, ok]), { status, tries: 1, asked: [400] });
  }
  assert.ok(400 + 30 + 300 < 1000);
});

test('rate of rise: the series and the live value agree with scattered single misses', async () => {
  const { olsRorSeries } = await import('../src/ror.js');
  const { computeOlsRor } = await import('../src/roast.js');
  const sim = simulateRoast(scenarioMatrix()[10]);
  const samples = sim.samples.map((s, i) => (i % 17 === 5 || i % 53 === 9 ? { ...s, status: 'timeout', tempC: null } : s));
  const ser = olsRorSeries(samples);
  let shown = 0;
  for (let i = 1; i < samples.length; i += 5) {
    const live = computeOlsRor(samples.slice(0, i + 1));
    if (live === null) assert.equal(ser[i].ror, null);
    else { shown += 1; assert.ok(Math.abs(live - ser[i].ror) < 1e-6); }
  }
  // With a miss every 17 s the old rule (restart on any miss) could never fill a 30 s window.
  assert.ok(shown > samples.length / 5 * 0.8, `slope available at ${shown} of ${Math.floor(samples.length / 5)} checks`);
});

test('rate of rise series: a long hole restarts the window, exactly like the live value', async () => {
  const { olsRorSeries } = await import('../src/ror.js');
  const { computeOlsRor, ROR_MAX_GAP_MS } = await import('../src/roast.js');
  const mk = (gapMs) => {
    const rows = [];
    for (let i = 0; i <= 40; i++) rows.push({ slot: i, tMs: i * 1000, status: 'ok', tempC: 100 + i * 0.2 });
    for (let i = 0; i <= 40; i++) rows.push({ slot: 41 + i, tMs: 40000 + gapMs + i * 1000, status: 'ok', tempC: 110 + i * 0.2 });
    return rows;
  };
  for (const [gapMs, restarts] of [[ROR_MAX_GAP_MS, false], [ROR_MAX_GAP_MS + 1, true]]) {
    const rows = mk(gapMs);
    const ser = olsRorSeries(rows);
    assert.equal(ser[45].ror === null, restarts, `gap ${gapMs} ms`);
    for (let i = 30; i < rows.length; i += 3) {
      const live = computeOlsRor(rows.slice(0, i + 1));
      if (live === null) assert.equal(ser[i].ror, null); else assert.ok(Math.abs(live - ser[i].ror) < 1e-6);
    }
    assert.ok(ser[rows.length - 1].ror !== null, 'a value again once 30 s of readings exist');
  }
});

test('samples.csv: tries is the last column; rows without it stay well-formed', async () => {
  const { formatSamplesCsv } = await import('../src/sync.js');
  const csv = formatSamplesCsv([
    { slot: 0, tMs: 20, wallUtc: 'w', status: 'ok', raw257: 1500, tempC: 150, rttMs: 25, batteryPct: 90, powered: true, tries: 2 },
    { slot: 1, tMs: 1020, wallUtc: 'w', status: 'missed', raw257: null, tempC: null, rttMs: null, batteryPct: null, powered: null }
  ]).trim().split('\n');
  const cols = csv[0].split(',');
  assert.equal(cols[cols.length - 1], 'tries');
  assert.equal(csv[1].split(',').length, cols.length);
  assert.equal(csv[1].split(',').pop(), '2');
  assert.equal(csv[2].split(',').length, cols.length);
  assert.equal(csv[2].split(',').pop(), '');
});

// An adapter with the calls El600UsbClient makes. hang: names of calls that never settle until
// the adapter is closed.
function fakeAdapter(hang) {
  const pending = [];
  const never = () => new Promise((_ok, no) => pending.push(no));
  const dev = {
    opened: 0,
    configuration: { interfaces: [{ interfaceNumber: 0, alternates: [{ interfaceClass: 0xff, alternateSetting: 0, endpoints: [{ type: 'bulk', direction: 'in', endpointNumber: 2 }, { type: 'bulk', direction: 'out', endpointNumber: 2 }] }] }] },
    open: async () => { dev.opened++; },
    close: async () => { while (pending.length) pending.pop()(new Error('closed')); },
    claimInterface: async () => {},
    releaseInterface: async () => {},
    controlTransferOut: () => (hang.has('init') ? never() : Promise.resolve({ status: 'ok' })),
    controlTransferIn: async () => ({ status: 'ok', data: new DataView(new ArrayBuffer(2)) }),
    transferIn: never,
    transferOut: () => (hang.has('send') ? never() : Promise.resolve({ status: 'ok' }))
  };
  return dev;
}
const LIMITS = { send: 30, open: 40, close: 30 };

test('usb: a transfer that never settles ends as a lost link; the adapter opens again', async () => {
  const hang = new Set(['send']);
  const lost = [];
  const usb = new El600UsbClient({ onDisconnect: (r) => lost.push(r), limits: LIMITS });
  const dev = fakeAdapter(hang);
  await usb._openDevice(dev);
  assert.equal((await usb.queryOnce(20)).status, 'write_fail');
  assert.equal(usb.connected, false);
  assert.match(lost[0], /逾時/);
  assert.equal((await usb.queryOnce(20)).status, 'no_device');
  hang.clear();
  assert.ok(await usb._openDevice(dev));
  assert.equal((await usb.queryOnce(20)).status, 'timeout', 'sent again: only the answer is missing');
  await usb.close();
});

test('usb: a setup that hangs gives the connect button back', async () => {
  const hang = new Set(['init']);
  const usb = new El600UsbClient({ limits: LIMITS });
  const dev = fakeAdapter(hang);
  await assert.rejects(() => usb._openDevice(dev), /逾時/);
  assert.equal(usb.connecting, false);
  assert.equal(usb.connected, false);
  hang.clear();
  assert.ok(await usb._openDevice(dev));
  assert.equal(await usb.reopen(), true);
  assert.equal(dev.opened, 3);
  assert.equal(usb.connected, true);
  await usb.close();
  assert.equal(await usb.reopen(), false, 'nothing to reopen when disconnected');
});

test('link alert: a connected adapter that gives no reading is reported too, a short miss is not', async () => {
  const { linkAlert, shouldReopen, SILENT_SEC, SILENT_TEXT, LINK_TEXT, REOPEN_EVERY_SEC } = await import('../src/linkalert.js');
  let n = 0;
  let entered = 0;
  for (let f = 1; f <= SILENT_SEC; f++) {
    const a = linkAlert(n, { status: 'timeout', live: true, failSec: f });
    n = a.noDevSec;
    if (f < SILENT_SEC) assert.equal(a.banner, '');
    else { assert.equal(a.banner, SILENT_TEXT); assert.ok(a.entered && a.buzz); }
    entered += a.entered ? 1 : 0;
  }
  assert.equal(entered, 1);
  assert.equal(linkAlert(n, { status: 'no_device', live: true, failSec: SILENT_SEC + 1 }).banner, LINK_TEXT);
  assert.ok(linkAlert(n, { status: 'ok', live: true, failSec: 0 }).left);
  assert.equal(shouldReopen({ status: 'timeout', failSec: REOPEN_EVERY_SEC }), true);
  assert.equal(shouldReopen({ status: 'timeout', failSec: REOPEN_EVERY_SEC - 1 }), false);
  assert.equal(shouldReopen({ status: 'no_device', failSec: REOPEN_EVERY_SEC }), false);
  assert.equal(shouldReopen({ status: 'ok', failSec: 0 }), false);
});

test('phone sleep: time asleep is found only for a page that was hidden; clock corrections in view are not', async () => {
  const { sleptMs } = await import('../src/recovery.js');
  assert.equal(sleptMs({ wallMs: 301000, monoMs: 1000, wasHidden: true }), 300000);
  assert.equal(sleptMs({ wallMs: 301000, monoMs: 1000, wasHidden: false }), 0);
  assert.equal(sleptMs({ wallMs: 60000, monoMs: 60000, wasHidden: true }), 0, 'hidden but awake: the clock ran on');
  assert.equal(sleptMs({ wallMs: -5000, monoMs: 1000, wasHidden: true }), 0, 'clock set back');
});

// navigator.locks for one name, as the browser queues it.
function fakeLocks() {
  const queue = [];
  let busy = false;
  const next = () => {
    if (busy || !queue.length) return;
    busy = true;
    const q = queue.shift();
    Promise.resolve(q.fn()).then(() => { busy = false; q.done(); next(); });
  };
  return { request: (_name, { signal }, fn) => new Promise((done, no) => {
    const q = { fn, done };
    queue.push(q);
    signal.addEventListener('abort', () => { const i = queue.indexOf(q); if (i >= 0) { queue.splice(i, 1); no(new Error('aborted')); } });
    next();
  }) };
}

test('session lock: a second page is refused, waits out a page that is closing, and gets it once free', async () => {
  const { SessionLock } = await import('../src/sessionlock.js');
  const locks = fakeLocks();
  const a = new SessionLock(locks);
  const b = new SessionLock(locks);
  assert.deepEqual(await Promise.all([a.acquire(20), a.acquire(20)]), [true, true], 'asked twice at once');
  assert.equal(await a.acquire(20), true, 'already held');
  assert.equal(await b.acquire(20), false);
  setTimeout(() => a.free(), 20);
  assert.equal(await b.acquire(500), true);
  assert.equal(await a.acquire(20), false);
  b.free();
  assert.equal(await a.acquire(200), true);
  assert.equal(await new SessionLock(undefined).acquire(20), true, 'browser without locks');
});
