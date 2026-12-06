import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyArtifacts, analyzeSession, computeBaseline } from '../src/hrv.js';

test('analyzeSession matches exact hand-calculated literal RMSSD, SDNN, pNN50, and Mean HR', () => {
  // Worked example: 40 repeating cycles of [800, 860, 820, 880] -> 40 IBIs
  // Successive diffs: +60, -40, +60, -80 (repeats)
  // For exact check, construct 37 IBIs: 9 full cycles of [800, 860, 820, 880] + final 800
  // Successive diffs (36 total): 9 * (60^2 + 40^2 + 60^2 + 80^2) = 9 * (3600+1600+3600+6400) = 9 * 15200 = 136800
  // RMSSD = sqrt(136800 / 36) = sqrt(3800) = 61.644140029689765
  // Diffs > 50 ms: +60, +60, -80 -> 3 out of every 4 -> 27 / 36 = 75%
  // Mean IBI = (10*800 + 9*860 + 9*820 + 9*880) / 37 = 31040 / 37 = 838.9189189189...
  // Mean HR = 60000 / 838.9189189... = 71.5206185567...
  const ibis = [];
  for (let c = 0; c < 9; c++) ibis.push(800, 860, 820, 880);
  ibis.push(800);

  const fiducialTimesMs = [5000];
  for (const ibi of ibis) fiducialTimesMs.push(fiducialTimesMs[fiducialTimesMs.length - 1] + ibi);

  const res = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.95),
    templateSqi: 0.95,
    effectiveFps: 30,
    clipPct: 2,
    channel: 'red',
    durationSec: 60,
  });

  assert.equal(res.status, 'reliable');
  assert.equal(res.headlineAllowed, true);
  assert.equal(res.artifactPct, 0);
  assert.ok(Math.abs(res.rmssd - 61.64414) < 0.01, `got ${res.rmssd}`);
  assert.ok(Math.abs(res.lnRmssd - Math.log(61.64414)) < 0.001);
  assert.ok(Math.abs(res.pnn50 - 75.0) < 0.01, `got ${res.pnn50}`);
  assert.ok(Math.abs(res.meanHr - 71.5206) < 0.05, `got ${res.meanHr}`);
});

test('classifyArtifacts does NOT falsely reject valid high-HRV respiratory sinus arrhythmia', () => {
  // Smooth strong RSA swinging cleanly from 760 ms to 1080 ms (~110 ms RMSSD)
  const ibis = [];
  for (let i = 0; i < 65; i++) {
    ibis.push(920 + 150 * Math.sin((2 * Math.PI * i) / 5.5));
  }
  const result = classifyArtifacts(ibis, ibis.map(() => 0.93));
  assert.equal(result.artifactCount, 0, `Expected 0 false artifacts on smooth RSA, got ${result.artifactCount}`);
});

test('classifyArtifacts detects missed beat, extra beat, and ectopic spike without leaking them into RMSSD', () => {
  // Clean baseline 850 ms ± 20 ms (~28 ms RMSSD)
  const cleanIbis = [];
  for (let i = 0; i < 60; i++) {
    cleanIbis.push(850 + (i % 2 === 0 ? 14 : -14));
  }
  // Inject:
  // - Missed beat at index 15 (~1700 ms)
  // - Extra split beat at index 30 & 31 (~420 + 430 ms)
  // - Ectopic short-long pair at index 45 & 46 (540 ms, 1180 ms)
  const corrupted = [...cleanIbis];
  corrupted[15] = 1710;
  corrupted.splice(30, 1, 420, 430);
  corrupted[46] = 540;
  corrupted[47] = 1180;

  const fiducialTimesMs = [5000];
  for (const ibi of corrupted) fiducialTimesMs.push(fiducialTimesMs[fiducialTimesMs.length - 1] + ibi);

  const res = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.9),
    templateSqi: 0.9,
    effectiveFps: 30,
    clipPct: 1,
    channel: 'red',
    durationSec: 60,
  });

  // Should flag the injected artifacts and recover ~28 ms RMSSD (not 180+ ms!)
  assert.ok(res.artifactCount >= 4, `Expected >=4 artifacts caught, got ${res.artifactCount}`);
  assert.ok(Math.abs(res.rmssd - 28) < 3.0, `Expected clean RMSSD ~28 ms, got ${res.rmssd}`);
  assert.equal(res.status, 'reliable'); // ~5/61 = 8.2% <= 10%
});

test('analyzeSession FAILS CLOSED (unreliable) when >15% beats are corrupted or template SQI is poor', () => {
  const ibis = [];
  for (let i = 0; i < 50; i++) {
    ibis.push(i % 4 === 0 ? 1450 : 820); // 25% severe artifacts
  }
  const fiducialTimesMs = [5000];
  for (const ibi of ibis) fiducialTimesMs.push(fiducialTimesMs[fiducialTimesMs.length - 1] + ibi);

  const highArtifact = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.85),
    templateSqi: 0.85,
    effectiveFps: 30,
    clipPct: 2,
    channel: 'red',
    durationSec: 60,
  });
  assert.equal(highArtifact.status, 'unreliable');
  assert.equal(highArtifact.headlineAllowed, false);
  assert.ok(highArtifact.reasons.length > 0);

  // Clean IBIs but low template SQI -> still fails closed
  const cleanTimes = [5000];
  for (let i = 0; i < 50; i++) cleanTimes.push(cleanTimes[cleanTimes.length - 1] + 850);
  const lowSqi = analyzeSession({
    fiducialTimesMs: cleanTimes,
    beatCorrelations: cleanTimes.map(() => 0.52),
    templateSqi: 0.52,
    effectiveFps: 30,
    clipPct: 2,
    channel: 'red',
    durationSec: 60,
  });
  assert.equal(lowSqi.status, 'unreliable');
  assert.equal(lowSqi.headlineAllowed, false);
});

test('computeBaseline uses only reliable readings in trailing 7 days (1 per day) and classifies below/normal/above', () => {
  const now = Date.UTC(2026, 11, 6, 8, 0, 0);
  const dayMs = 86400000;

  const history = [
    // Older than 7 days -> ignored
    { id: 'old', timestamp: now - 10 * dayMs, status: 'reliable', rmssd: 20, lnRmssd: Math.log(20) },
    // Borderline & unreliable -> ignored
    { id: 'bad', timestamp: now - 2 * dayMs, status: 'unreliable', rmssd: 150, lnRmssd: Math.log(150) },
    { id: 'warn', timestamp: now - 1 * dayMs, status: 'borderline', rmssd: 140, lnRmssd: Math.log(140) },
    // 4 reliable days around RMSSD 50..60 ms
    { id: 'd4', timestamp: now - 4 * dayMs, status: 'reliable', rmssd: 50, lnRmssd: Math.log(50) },
    { id: 'd3', timestamp: now - 3 * dayMs, status: 'reliable', rmssd: 55, lnRmssd: Math.log(55) },
    // Two readings same day -> only earliest (morning) counts for daily baseline
    { id: 'd2a', timestamp: now - 2 * dayMs - 3600000, status: 'reliable', rmssd: 52, lnRmssd: Math.log(52) },
    { id: 'd2b', timestamp: now - 2 * dayMs + 7200000, status: 'reliable', rmssd: 95, lnRmssd: Math.log(95) },
    { id: 'd1', timestamp: now - 1 * dayMs, status: 'reliable', rmssd: 58, lnRmssd: Math.log(58) },
  ];

  const base = computeBaseline(history, { nowMs: now, windowDays: 7 });
  assert.equal(base.ready, true);
  assert.equal(base.daysCount, 4);
  assert.ok(base.meanRmssd > 52 && base.meanRmssd < 56, `got ${base.meanRmssd}`);
  assert.equal(base.classify(54), 'normal');
  assert.equal(base.classify(35), 'below');
  assert.equal(base.classify(85), 'above');
});

test('analyzeSession masks beats overlapping an Auto-Exposure step without corrupting clean RMSSD', () => {
  // 55 clean alternating IBIs (850 ± 14 ms -> true RMSSD = 28 ms), with one AE-corrupted interval at t = 25000 ms
  const fiducialTimesMs = [5000];
  for (let i = 0; i < 55; i++) {
    const t = fiducialTimesMs[fiducialTimesMs.length - 1];
    const isStepArea = t >= 24500 && t <= 25500;
    const ibi = isStepArea ? 1120 : 850 + (i % 2 === 0 ? 14 : -14);
    fiducialTimesMs.push(t + ibi);
  }

  const res = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.94),
    templateSqi: 0.94,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 2.1,
    snr: 8.5,
    aeStepTimesMs: [25000],
    channel: 'red',
    durationSec: 60,
  });

  assert.equal(res.status, 'reliable');
  assert.ok(res.flags.includes('ae_step'), 'Expected ae_step flag on beats overlapping AE jump');
  assert.ok(Math.abs(res.rmssd - 28) < 2.0, `Expected RMSSD ~28 ms, got ${res.rmssd}`);
});

test('analyzeSession FAILS CLOSED on low perfusion (blanched finger) or low SNR', () => {
  const fiducialTimesMs = [5000];
  for (let i = 0; i < 55; i++) fiducialTimesMs.push(fiducialTimesMs[fiducialTimesMs.length - 1] + 860);

  const lowPi = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.92),
    templateSqi: 0.92,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 0.06,
    snr: 5.0,
    channel: 'red',
    durationSec: 60,
  });
  assert.equal(lowPi.status, 'unreliable');
  assert.equal(lowPi.headlineAllowed, false);

  const lowSnr = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.92),
    templateSqi: 0.92,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 1.5,
    snr: 1.4,
    channel: 'red',
    durationSec: 60,
  });
  assert.equal(lowSnr.status, 'unreliable');
  assert.equal(lowSnr.headlineAllowed, false);
});

test('analyzeSession rejects bimodal high-frequency motion majority inversion (fake 385ms beats outnumbering real 900ms beats)', () => {
  // 15 real 900ms beats, 70 fake 385ms motion beats, 15 real 900ms beats
  const ibis = [
    ...Array(15).fill(900),
    ...Array(70).fill(385),
    ...Array(15).fill(900),
  ];
  const fiducialTimesMs = [5000];
  for (const ibi of ibis) fiducialTimesMs.push(fiducialTimesMs[fiducialTimesMs.length - 1] + ibi);

  const res = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.8),
    templateSqi: 0.8,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 3.0,
    snr: 5.0,
    channel: 'red',
    durationSec: 60,
  });
  assert.equal(res.status, 'unreliable');
  assert.equal(res.headlineAllowed, false);
});

test('analyzeSession masks camera frame-drop stutters and computes tighter 90% RMSSD CI for 120s than 60s', () => {
  // Build 60-beat and 120-beat recordings with identical repeating variance pattern
  const buildTimes = (count) => {
    const times = [5000];
    const pattern = [800, 860, 815, 895, 830, 850];
    for (let i = 0; i < count; i++) {
      times.push(times[times.length - 1] + pattern[i % pattern.length]);
    }
    return times;
  };

  const t60 = buildTimes(60);
  const t120 = buildTimes(120);
  const r60 = analyzeSession({
    fiducialTimesMs: t60,
    beatCorrelations: t60.map(() => 0.95),
    templateSqi: 0.95,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 2.5,
    snr: 10,
    durationSec: 60,
  });
  const r120 = analyzeSession({
    fiducialTimesMs: t120,
    beatCorrelations: t120.map(() => 0.95),
    templateSqi: 0.95,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 2.5,
    snr: 10,
    durationSec: 120,
  });

  assert.ok(Number.isFinite(r60.rmssdMarginMs) && r60.rmssdMarginMs > 0);
  assert.ok(
    r120.rmssdMarginMs < r60.rmssdMarginMs * 0.85,
    `Expected 120s CI (${r120.rmssdMarginMs.toFixed(2)}) tighter than 60s (${r60.rmssdMarginMs.toFixed(2)})`
  );

  // Inject a single corrupted beat caused by a camera stutter at t = 22000 ms
  const dropped = [...t60];
  for (let i = 20; i < dropped.length; i++) dropped[i] += 250; // stretches IBI #19 across stutter
  const rDrop = analyzeSession({
    fiducialTimesMs: dropped,
    beatCorrelations: dropped.map(() => 0.95),
    templateSqi: 0.95,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 2.5,
    snr: 10,
    frameDropTimesMs: [t60[19] + 300],
    frameJitterMs: 1.8,
    durationSec: 60,
  });
  assert.equal(rDrop.status, 'reliable');
  assert.ok(rDrop.flags.includes('frame_drop'));
  assert.equal(rDrop.frameDropCount, 1);
  assert.ok(Math.abs(rDrop.rmssd - r60.rmssd) < 2.5, `Expected clean RMSSD preserved: ${rDrop.rmssd} vs ${r60.rmssd}`);
});

test('analyzeSession rejects non-physiological Perfusion Index >22% (light leak / big shake)', () => {
  const fiducialTimesMs = [5000];
  for (let i = 0; i < 60; i++) fiducialTimesMs.push(fiducialTimesMs[fiducialTimesMs.length - 1] + 900);

  const res = analyzeSession({
    fiducialTimesMs,
    beatCorrelations: fiducialTimesMs.map(() => 0.95),
    templateSqi: 0.95,
    effectiveFps: 30,
    clipPct: 1,
    perfusionPct: 38.0,
    snr: 12.0,
    durationSec: 60,
  });
  assert.equal(res.status, 'unreliable');
  assert.equal(res.headlineAllowed, false);
});

test('computeBaseline isolates Lying vs Sitting postures when posture filter is provided', () => {
  const now = Date.UTC(2026, 11, 6, 8, 0, 0);
  const dayMs = 86400000;
  const history = [
    { id: 'l1', timestamp: now - 3 * dayMs, status: 'reliable', posture: 'lying', rmssd: 72, lnRmssd: Math.log(72) },
    { id: 'l2', timestamp: now - 2 * dayMs, status: 'reliable', posture: 'lying', rmssd: 75, lnRmssd: Math.log(75) },
    { id: 'l3', timestamp: now - 1 * dayMs, status: 'reliable', posture: 'lying', rmssd: 78, lnRmssd: Math.log(78) },
    { id: 's1', timestamp: now - 3 * dayMs + 60000, status: 'reliable', posture: 'sitting', rmssd: 45, lnRmssd: Math.log(45) },
    { id: 's2', timestamp: now - 2 * dayMs + 60000, status: 'reliable', posture: 'sitting', rmssd: 48, lnRmssd: Math.log(48) },
    { id: 's3', timestamp: now - 1 * dayMs + 60000, status: 'reliable', posture: 'sitting', rmssd: 46, lnRmssd: Math.log(46) },
  ];

  const lyingBase = computeBaseline(history, { nowMs: now, posture: 'lying' });
  const sittingBase = computeBaseline(history, { nowMs: now, posture: 'sitting' });

  assert.equal(lyingBase.ready, true);
  assert.equal(sittingBase.ready, true);
  assert.ok(lyingBase.meanRmssd > 70 && lyingBase.meanRmssd < 80, `got ${lyingBase.meanRmssd}`);
  assert.ok(sittingBase.meanRmssd > 43 && sittingBase.meanRmssd < 50, `got ${sittingBase.meanRmssd}`);
  assert.equal(lyingBase.classify(46), 'below');
  assert.equal(sittingBase.classify(46), 'normal');
});
