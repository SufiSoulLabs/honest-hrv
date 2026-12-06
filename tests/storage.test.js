import test from 'node:test';
import assert from 'node:assert/strict';

import { createStorage, exportSessionsCsv, exportSessionsJson } from '../src/storage.js';

function memoryStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('createStorage persists, lists newest-first, updates note, and deletes sessions safely', () => {
  const storage = createStorage(memoryStore());
  assert.deepEqual(storage.listSessions(), []);

  const s1 = storage.saveSession({
    id: 'a1',
    timestamp: 1700000000000,
    status: 'reliable',
    rmssd: 54.2,
    lnRmssd: Math.log(54.2),
    sdnn: 61.5,
    pnn50: 32.1,
    meanHr: 62.4,
    artifactPct: 1.5,
    templateSqi: 0.94,
    effectiveFps: 30.0,
    clipPct: 0.8,
    channel: 'red',
    durationSec: 60,
    cleanBeatCount: 60,
    ibisMs: [950, 960, 940],
    flags: ['normal', 'normal', 'normal'],
    note: 'Morning, rested',
  });
  const s2 = storage.saveSession({
    id: 'a2',
    timestamp: 1700086400000,
    status: 'reliable',
    rmssd: 60.1,
    lnRmssd: Math.log(60.1),
    sdnn: 68.0,
    pnn50: 38.0,
    meanHr: 59.8,
    artifactPct: 0,
    templateSqi: 0.96,
    effectiveFps: 30.0,
    clipPct: 0.2,
    channel: 'green',
    durationSec: 60,
    cleanBeatCount: 59,
    ibisMs: [1000, 1010],
    flags: ['normal', 'normal'],
    note: '',
  });

  const list = storage.listSessions();
  assert.equal(list.length, 2);
  assert.equal(list[0].id, s2.id);
  assert.equal(list[1].id, s1.id);

  storage.updateSessionNote('a2', 'After sleep, "great"');
  assert.equal(storage.listSessions()[0].note, 'After sleep, "great"');

  storage.deleteSession('a1');
  assert.equal(storage.listSessions().length, 1);
  assert.equal(storage.listSessions()[0].id, 'a2');
});

test('createStorage recovers gracefully from corrupted JSON in localStorage', () => {
  const storage = createStorage(memoryStore({ hrv_monitor_v1_sessions: '{bad json' }));
  assert.deepEqual(storage.listSessions(), []);
});

test('exportSessionsCsv escapes quotes/commas/formulas and exportSessionsJson includes raw IBIs', () => {
  const sessions = [
    {
      id: 'x1',
      timestamp: Date.UTC(2026, 11, 6, 7, 30, 0),
      status: 'reliable',
      rmssd: 52.34,
      lnRmssd: 3.9578,
      sdnn: 64.12,
      pnn50: 29.5,
      meanHr: 61.2,
      cleanBeatCount: 58,
      artifactPct: 1.7,
      templateSqi: 0.93,
      effectiveFps: 29.9,
      clipPct: 1.2,
      channel: 'red',
      durationSec: 60,
      ibisMs: [980, 995, 970],
      flags: ['normal', 'normal', 'normal'],
      note: 'Coffee, "early", =1+1',
    },
  ];

  const csv = exportSessionsCsv(sessions);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^timestamp_iso,status,rmssd_ms,ln_rmssd,sdnn_ms,pnn50_pct,mean_hr_bpm/);
  assert.ok(lines[1].includes('"Coffee, ""early"", =1+1"'), `CSV note escaping failed: ${lines[1]}`);

  const parsed = JSON.parse(exportSessionsJson(sessions));
  assert.equal(parsed.schemaVersion, 1);
  assert.deepEqual(parsed.sessions[0].ibisMs, [980, 995, 970]);
});

test('createStorage preserves v2 posture/perfusion/snr fields and stays backward-compatible with v1 records', () => {
  const v1Raw = JSON.stringify([
    {
      id: 'legacy1',
      timestamp: 1700000000000,
      status: 'reliable',
      rmssd: 48.0,
      lnRmssd: Math.log(48.0),
      sdnn: 52.0,
      pnn50: 24.0,
      meanHr: 64.0,
    },
  ]);
  const storage = createStorage(memoryStore({ hrv_monitor_v1_sessions: v1Raw }));
  const loaded = storage.listSessions();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].posture, 'sitting');
  assert.equal(loaded[0].perfusionPct, 0);

  storage.saveSession({
    id: 'v2rec',
    timestamp: 1700086400000,
    status: 'reliable',
    rmssd: 56.5,
    lnRmssd: Math.log(56.5),
    sdnn: 62.0,
    pnn50: 34.0,
    meanHr: 60.0,
    perfusionPct: 2.35,
    snr: 9.4,
    aeStepCount: 1,
    posture: 'lying',
  });
  const latest = storage.listSessions()[0];
  assert.equal(latest.posture, 'lying');
  assert.equal(latest.perfusionPct, 2.35);
  assert.equal(latest.snr, 9.4);
  assert.equal(latest.aeStepCount, 1);

  const csv = exportSessionsCsv([latest]);
  assert.ok(csv.includes('posture,perfusion_pct,snr,ae_steps'));
  assert.ok(csv.includes(',lying,2.35,9.4,1,'));
});

test('createStorage persists v3 rmssdMarginMs and frameDropCount cleanly with CSV export', () => {
  const storage = createStorage(memoryStore());
  storage.saveSession({
    id: 'v3rec',
    timestamp: 1700172800000,
    status: 'reliable',
    rmssd: 42.5,
    rmssdMarginMs: 2.4,
    lnRmssd: Math.log(42.5),
    sdnn: 48.0,
    pnn50: 28.0,
    meanHr: 61.0,
    frameDropCount: 2,
    frameJitterMs: 1.9,
  });
  const saved = storage.listSessions()[0];
  assert.equal(saved.rmssdMarginMs, 2.4);
  assert.equal(saved.frameDropCount, 2);

  const csv = exportSessionsCsv([saved]);
  assert.ok(csv.includes('rmssd_ci90_ms'));
  assert.ok(csv.includes('frame_drops'));
  assert.ok(csv.includes(',2.40,'));
});
