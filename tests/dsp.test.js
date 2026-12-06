import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resampleCubicSpline,
  bandpassZeroPhase,
  detectFiducialsTI,
  computeTemplateSQI,
  selectBestChannel,
  computeSignalMetrics,
  detectExposureSteps,
  selectBestSpatialBlocks,
  assessLiveWindow,
  toOpticalDensity,
  refineFiducialsMatchedFilter,
  detectFrameDrops,
} from '../src/dsp.js';
import { generateTrueBeats, synthesizePpgStream } from './synthetic.js';

function computeCleanRmssd(timesMs) {
  const ibis = [];
  for (let i = 1; i < timesMs.length; i++) ibis.push(timesMs[i] - timesMs[i - 1]);
  let sumSq = 0;
  for (let i = 1; i < ibis.length; i++) {
    const d = ibis[i] - ibis[i - 1];
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (ibis.length - 1));
}

test('resampleCubicSpline reconstructs smooth 250 Hz signal from jittered 30 fps samples and drops bad timestamps', () => {
  const t = [];
  const y = [];
  for (let i = 0; i <= 120; i++) {
    const ms = i * 33.333 + (i % 3 === 0 ? 1.7 : -1.1);
    t.push(ms);
    y.push(Math.sin(2 * Math.PI * 1.15 * (ms / 1000)));
  }
  // Inject a duplicate and a backward timestamp
  t.splice(25, 0, t[24], t[24] - 5);
  y.splice(25, 0, 999, -999);

  const res = resampleCubicSpline(t, y, 250);
  assert.equal(res.fs, 250);
  assert.ok(res.values.length > 900);

  // Verify interior reconstruction accuracy against exact sine wave
  let maxErr = 0;
  for (let i = 50; i < res.values.length - 50; i++) {
    const ms = res.startMs + i * (1000 / 250);
    const expected = Math.sin(2 * Math.PI * 1.15 * (ms / 1000));
    maxErr = Math.max(maxErr, Math.abs(res.values[i] - expected));
  }
  assert.ok(maxErr < 0.005, `Expected spline error < 0.005, got ${maxErr}`);
});

test('bandpassZeroPhase removes 0.15 Hz breathing drift and 12 Hz noise while preserving 1.2 Hz pulse with zero phase lag', () => {
  const fs = 250;
  const n = fs * 12;
  const input = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const s = i / fs;
    input[i] =
      15.0 * Math.sin(2 * Math.PI * 0.15 * s) +
      2.0 * Math.sin(2 * Math.PI * 1.2 * s) +
      1.5 * Math.sin(2 * Math.PI * 12.0 * s);
  }
  const out = bandpassZeroPhase(input, fs, 0.5, 4.5);

  // Check middle steady-state segment matches 2.0 * sin(2pi*1.2*s) in phase and amplitude
  let sumSqErr = 0;
  let count = 0;
  for (let i = fs * 3; i < fs * 9; i++) {
    const s = i / fs;
    const expected = 2.0 * Math.sin(2 * Math.PI * 1.2 * s);
    sumSqErr += (out[i] - expected) ** 2;
    count++;
  }
  const rmse = Math.sqrt(sumSqErr / count);
  assert.ok(rmse < 0.15, `Expected zero-phase RMSE < 0.15, got ${rmse}`);
});

for (const scenario of [
  { name: 'low HRV (~20 ms)', baseIbiMs: 800, rsaAmplitudeMs: 18, seed: 11 },
  { name: 'medium HRV (~55 ms)', baseIbiMs: 920, rsaAmplitudeMs: 50, seed: 22 },
  { name: 'high HRV (~105 ms)', baseIbiMs: 1020, rsaAmplitudeMs: 95, seed: 33 },
]) {
  test(`30 fps synthetic PPG recovers true RMSSD within 2.5 ms for ${scenario.name}`, () => {
    const truth = generateTrueBeats({
      durationMs: 65000,
      baseIbiMs: scenario.baseIbiMs,
      rsaAmplitudeMs: scenario.rsaAmplitudeMs,
      rsaFreqHz: 0.21,
      jitterMs: 3,
      seed: scenario.seed,
    });
    const stream = synthesizePpgStream({
      beatTimesMs: truth.beatTimesMs,
      durationMs: 65000,
      fps: 30,
      frameJitterMs: 2.5,
      acAmplitude: 4.5,
      driftAmplitude: 7.0,
      noiseStd: 0.08,
      seed: scenario.seed + 100,
    });

    const uniform = resampleCubicSpline(stream.timestampsMs, stream.values, 250);
    const filtered = bandpassZeroPhase(uniform.values, 250, 0.5, 4.5);
    const { fiducialTimesMs } = detectFiducialsTI(filtered, 250, uniform.startMs);

    // Trim first 5s warmup & final 1s edge just like production recording
    const interiorDetected = fiducialTimesMs.filter((t) => t >= 5000 && t <= 63500);
    const interiorTrue = truth.beatTimesMs.filter((t) => t >= 5000 && t <= 63500);

    assert.ok(
      Math.abs(interiorDetected.length - interiorTrue.length) <= 2,
      `Beat count mismatch: detected ${interiorDetected.length} vs true ${interiorTrue.length}`
    );

    const estRmssd = computeCleanRmssd(interiorDetected);
    const trueRmssd = computeCleanRmssd(interiorTrue);
    const err = Math.abs(estRmssd - trueRmssd);
    assert.ok(
      err < 2.5,
      `RMSSD error too high for ${scenario.name}: est=${estRmssd.toFixed(2)} ms vs true=${trueRmssd.toFixed(2)} ms (err=${err.toFixed(2)} ms)`
    );

    const sqi = computeTemplateSQI(filtered, interiorDetected, 250, uniform.startMs);
    assert.ok(sqi.medianCorrelation > 0.9, `Expected clean SQI > 0.9, got ${sqi.medianCorrelation}`);
  });
}

test('computeTemplateSQI drops significantly under heavy motion corruption', () => {
  const truth = generateTrueBeats({ durationMs: 35000, baseIbiMs: 850, rsaAmplitudeMs: 30, seed: 55 });
  const noisy = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 35000,
    fps: 30,
    acAmplitude: 3.5,
    noiseStd: 1.8,
    motionBursts: [
      { startMs: 6000, endMs: 14000, amplitude: 18, freqHz: 2.9 },
      { startMs: 18000, endMs: 28000, amplitude: 22, freqHz: 1.7 },
    ],
    seed: 99,
  });

  const uniform = resampleCubicSpline(noisy.timestampsMs, noisy.values, 250);
  const filtered = bandpassZeroPhase(uniform.values, 250, 0.5, 4.5);
  const { fiducialTimesMs } = detectFiducialsTI(filtered, 250, uniform.startMs);
  const sqi = computeTemplateSQI(filtered, fiducialTimesMs, 250, uniform.startMs);

  assert.ok(sqi.medianCorrelation < 0.72, `Expected noisy SQI < 0.72, got ${sqi.medianCorrelation}`);
});

test('selectBestChannel chooses Green when Red is saturated/clipped by flash', () => {
  const truth = generateTrueBeats({ durationMs: 8000, baseIbiMs: 850, rsaAmplitudeMs: 20, seed: 77 });
  const clippedRed = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 8000,
    fps: 30,
    dcLevel: 253,
    acAmplitude: 4,
    driftAmplitude: 2,
    clipAt255: true,
    seed: 78,
  });
  const cleanGreen = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 8000,
    fps: 30,
    dcLevel: 110,
    acAmplitude: 3.2,
    driftAmplitude: 2,
    clipAt255: false,
    seed: 79,
  });

  const choice = selectBestChannel(
    { timestampsMs: clippedRed.timestampsMs, values: clippedRed.values, clipPcts: clippedRed.clipPcts },
    { timestampsMs: cleanGreen.timestampsMs, values: cleanGreen.values, clipPcts: cleanGreen.clipPcts }
  );
  assert.equal(choice.channel, 'green');
});

test('computeTemplateSQI rejects continuous symmetric sinusoidal shaking (anti-spoof morphology check)', () => {
  for (const freqHz of [1.4, 2.2]) {
    const timestampsMs = [];
    const values = [];
    for (let i = 0; i <= 900; i++) {
      const t = i * 33.333;
      timestampsMs.push(t);
      values.push(180 + 12 * Math.sin(2 * Math.PI * freqHz * (t / 1000)));
    }
    const uniform = resampleCubicSpline(timestampsMs, values, 250);
    const filtered = bandpassZeroPhase(uniform.values, 250, 0.5, 4.5);
    const { fiducialTimesMs } = detectFiducialsTI(filtered, 250, uniform.startMs);
    const sqi = computeTemplateSQI(filtered, fiducialTimesMs, 250, uniform.startMs);
    assert.ok(
      sqi.medianCorrelation < 0.6,
      `Symmetric ${freqHz} Hz shake should be penalized < 0.60, got ${sqi.medianCorrelation.toFixed(3)}`
    );
  }
});

test('computeSignalMetrics distinguishes clean arterial PPG from flat blanched low-perfusion signal', () => {
  const truth = generateTrueBeats({ durationMs: 25000, baseIbiMs: 880, rsaAmplitudeMs: 35, seed: 61 });
  const clean = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 25000,
    fps: 30,
    dcLevel: 185,
    acAmplitude: 4.5,
    noiseStd: 0.1,
    seed: 62,
  });
  const flat = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 25000,
    fps: 30,
    dcLevel: 190,
    acAmplitude: 0.05,
    driftAmplitude: 0.2,
    noiseStd: 0.25,
    seed: 63,
  });

  const cleanMetrics = computeSignalMetrics(clean.timestampsMs, clean.values);
  const flatMetrics = computeSignalMetrics(flat.timestampsMs, flat.values);

  assert.ok(cleanMetrics.perfusionPct > 1.0, `Expected clean PI > 1%, got ${cleanMetrics.perfusionPct}`);
  assert.ok(cleanMetrics.snr > 4.0, `Expected clean SNR > 4, got ${cleanMetrics.snr}`);
  assert.ok(flatMetrics.perfusionPct < 0.15, `Expected flat PI < 0.15%, got ${flatMetrics.perfusionPct}`);
  assert.ok(flatMetrics.snr < 2.0, `Expected flat SNR < 2, got ${flatMetrics.snr}`);
});

test('detectExposureSteps finds an abrupt mid-recording AE step within 50 ms and finds none on clean PPG', () => {
  const truth = generateTrueBeats({ durationMs: 35000, baseIbiMs: 860, rsaAmplitudeMs: 30, seed: 81 });
  const clean = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 35000,
    fps: 30,
    acAmplitude: 4.2,
    driftAmplitude: 4.0,
    noiseStd: 0.1,
    seed: 82,
  });

  assert.equal(detectExposureSteps(clean.timestampsMs, clean.values).length, 0);

  // Inject an abrupt +35 intensity Auto-Exposure jump at t = 20000 ms
  const steppedValues = clean.values.map((v, i) => (clean.timestampsMs[i] >= 20000 ? v + 35 : v));
  const steps = detectExposureSteps(clean.timestampsMs, steppedValues);
  assert.equal(steps.length, 1, `Expected 1 AE step, got ${steps.length}`);
  assert.ok(Math.abs(steps[0] - 20000) < 50, `Expected AE step near 20000 ms, got ${steps[0]}`);
});

test('selectBestSpatialBlocks picks the 4 clean unclipped capillary blocks over 12 glared/dark blocks', () => {
  const truth = generateTrueBeats({ durationMs: 6000, baseIbiMs: 850, rsaAmplitudeMs: 25, seed: 91 });
  const clean = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 6000,
    fps: 30,
    dcLevel: 170,
    acAmplitude: 5.0,
    noiseStd: 0.08,
    seed: 92,
  });
  const glared = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 6000,
    fps: 30,
    dcLevel: 254,
    acAmplitude: 3.0,
    clipAt255: true,
    seed: 93,
  });
  const dark = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 6000,
    fps: 30,
    dcLevel: 12,
    acAmplitude: 0.05,
    noiseStd: 0.4,
    seed: 94,
  });

  const cleanIndices = [5, 6, 9, 10];
  const redBlocks = [];
  const greenBlocks = [];
  for (let b = 0; b < 16; b++) {
    if (cleanIndices.includes(b)) {
      redBlocks.push({ values: clean.values, clipPcts: clean.clipPcts });
      greenBlocks.push({ values: dark.values, clipPcts: dark.clipPcts });
    } else if (b < 8) {
      redBlocks.push({ values: glared.values, clipPcts: glared.clipPcts });
      greenBlocks.push({ values: glared.values, clipPcts: glared.clipPcts });
    } else {
      redBlocks.push({ values: dark.values, clipPcts: dark.clipPcts });
      greenBlocks.push({ values: dark.values, clipPcts: dark.clipPcts });
    }
  }

  const pick = selectBestSpatialBlocks(clean.timestampsMs, redBlocks, greenBlocks, 4);
  assert.equal(pick.channel, 'red');
  assert.deepEqual([...pick.blockIndices].sort((a, b) => a - b), cleanIndices);
});

test('assessLiveWindow detects motion and low perfusion in real time during capture', () => {
  const truth = generateTrueBeats({ durationMs: 4000, baseIbiMs: 860, rsaAmplitudeMs: 25, seed: 120 });
  const clean = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 4000,
    fps: 30,
    dcLevel: 185,
    acAmplitude: 4.5,
    noiseStd: 0.1,
    seed: 121,
  });
  const liveOk = assessLiveWindow(clean.timestampsMs, clean.values, 1);
  assert.equal(liveOk.status, 'locked');

  // Sudden motion step at end of 4s window
  const movedValues = clean.values.map((v, i) => (clean.timestampsMs[i] > 3200 ? v + 28 : v));
  const liveMotion = assessLiveWindow(clean.timestampsMs, movedValues, 1);
  assert.equal(liveMotion.status, 'motion');

  // Flat blanched finger
  const flatValues = clean.values.map(() => 185);
  const liveFlat = assessLiveWindow(clean.timestampsMs, flatValues, 1);
  assert.equal(liveFlat.status, 'low_perfusion');
});

test('Beer-Lambert optical density + 2-pass Matched-Filter cuts RMSSD error >=2x on weak noisy 30 fps pulse', () => {
  const truth = generateTrueBeats({ durationMs: 65000, baseIbiMs: 850, rsaAmplitudeMs: 20, seed: 7 });
  const stream = synthesizePpgStream({
    beatTimesMs: truth.beatTimesMs,
    durationMs: 65000,
    fps: 30,
    frameJitterMs: 4.0,
    acAmplitude: 1.8,
    noiseStd: 0.5,
    seed: 13,
  });

  const tru = truth.beatTimesMs.filter((t) => t >= 5000 && t <= 63500);
  const trueRmssd = computeCleanRmssd(tru);

  // Baseline linear TI
  const uLin = resampleCubicSpline(stream.timestampsMs, stream.values, 250);
  const fLin = bandpassZeroPhase(uLin.values, 250, 0.5, 4.5);
  const tiLin = detectFiducialsTI(fLin, 250, uLin.startMs).fiducialTimesMs.filter((t) => t >= 5000 && t <= 63500);
  const errLin = Math.abs(computeCleanRmssd(tiLin) - trueRmssd);

  // v3 Beer-Lambert + Matched-Filter
  const od = toOpticalDensity(stream.values);
  const uOd = resampleCubicSpline(stream.timestampsMs, od, 250);
  const fOd = bandpassZeroPhase(uOd.values, 250, 0.5, 4.5);
  const tiOd = detectFiducialsTI(fOd, 250, uOd.startMs, { invert: false }).fiducialTimesMs;
  const mfOd = refineFiducialsMatchedFilter(fOd, tiOd, 250, uOd.startMs, { invert: false }).filter(
    (t) => t >= 5000 && t <= 63500
  );
  const errMf = Math.abs(computeCleanRmssd(mfOd) - trueRmssd);

  assert.ok(errMf < 6.0, `Expected v3 weak-pulse RMSSD error < 6 ms, got ${errMf.toFixed(2)} ms`);
  assert.ok(errMf < errLin * 0.5, `Expected v3 (${errMf.toFixed(2)} ms) < half of linear TI (${errLin.toFixed(2)} ms)`);
});

test('Beer-Lambert + Matched-Filter achieves <1.0 ms error on 24 fps low-light and +/-25% multiplicative AE drift', () => {
  for (const cfg of [
    { name: '24fps low-light', fps: 24, noiseStd: 0.35, multDrift: false, base: 850, rsa: 25 },
    { name: 'multiplicative AE drift', fps: 30, noiseStd: 0.3, multDrift: true, base: 880, rsa: 30 },
  ]) {
    const truth = generateTrueBeats({ durationMs: 65000, baseIbiMs: cfg.base, rsaAmplitudeMs: cfg.rsa, seed: 7 });
    const stream = synthesizePpgStream({
      beatTimesMs: truth.beatTimesMs,
      durationMs: 65000,
      fps: cfg.fps,
      frameJitterMs: 4.0,
      acAmplitude: 4.0,
      noiseStd: cfg.noiseStd,
      seed: 13,
    });
    const vals = cfg.multDrift
      ? stream.values.map((v, i) => v * (1 + 0.25 * Math.sin(2 * Math.PI * 0.12 * (stream.timestampsMs[i] / 1000))))
      : stream.values;

    const od = toOpticalDensity(vals);
    const uOd = resampleCubicSpline(stream.timestampsMs, od, 250);
    const fOd = bandpassZeroPhase(uOd.values, 250, 0.5, 4.5);
    const tiOd = detectFiducialsTI(fOd, 250, uOd.startMs, { invert: false }).fiducialTimesMs;
    const mfOd = refineFiducialsMatchedFilter(fOd, tiOd, 250, uOd.startMs, { invert: false }).filter(
      (t) => t >= 5000 && t <= 63500
    );
    const tru = truth.beatTimesMs.filter((t) => t >= 5000 && t <= 63500);
    const err = Math.abs(computeCleanRmssd(mfOd) - computeCleanRmssd(tru));
    assert.ok(err < 1.0, `Expected <1.0 ms error for ${cfg.name}, got ${err.toFixed(2)} ms`);
  }
});

test('detectFrameDrops locates camera stutters >110 ms and measures frame-interval jitter', () => {
  const ts = [];
  let t = 0;
  for (let i = 0; i < 300; i++) {
    ts.push(t);
    if (i === 90) t += 185; // 5-frame camera stutter
    else if (i === 210) t += 240; // 7-frame stutter
    else t += 33.33 + (i % 2 === 0 ? 1.5 : -1.5);
  }
  const drops = detectFrameDrops(ts, 110);
  assert.equal(drops.dropCount, 2);
  assert.equal(drops.dropTimesMs.length, 2);
  assert.ok(drops.jitterMs >= 1.0 && drops.jitterMs <= 3.5, `Unexpected jitter ${drops.jitterMs}`);
});

test('computeTemplateSQI catches large-amplitude 1.1 Hz sinusoidal shake and preserves 42 BPM / 118 BPM / strong dicrotic PPG', () => {
  // Large-amplitude 1.1 Hz shake (amp 55 on DC 180) through Beer-Lambert optical density
  const shakeTs = [];
  const shakeVals = [];
  for (let i = 0; i <= 1950; i++) {
    const t = i * 33.333;
    shakeTs.push(t);
    shakeVals.push(180 + 55 * Math.sin(2 * Math.PI * 1.1 * (t / 1000)));
  }
  const uShake = resampleCubicSpline(shakeTs, toOpticalDensity(shakeVals), 250);
  const fShake = bandpassZeroPhase(uShake.values, 250, 0.5, 4.5);
  const tiShake = detectFiducialsTI(fShake, 250, uShake.startMs, { invert: false }).fiducialTimesMs;
  const mfShake = refineFiducialsMatchedFilter(fShake, tiShake, 250, uShake.startMs, { invert: false }).filter(
    (t) => t >= 5000 && t <= 63500
  );
  const sqiShake = computeTemplateSQI(fShake, mfShake, 250, uShake.startMs, { invert: false });
  assert.ok(
    sqiShake.medianCorrelation < 0.6,
    `Large 1.1 Hz shake must be penalized < 0.60, got ${sqiShake.medianCorrelation.toFixed(3)}`
  );

  // Extreme valid physiological heart rates: 42 BPM athlete & 118 BPM elevated resting
  for (const cfg of [
    { name: '42 BPM athlete', baseIbiMs: 1428, rsaAmplitudeMs: 90, seed: 1 },
    { name: '118 BPM fast HR', baseIbiMs: 508, rsaAmplitudeMs: 15, seed: 3 },
  ]) {
    const tr = generateTrueBeats({ durationMs: 65000, ...cfg });
    const st = synthesizePpgStream({
      beatTimesMs: tr.beatTimesMs,
      durationMs: 65000,
      fps: 30,
      acAmplitude: 3.8,
      noiseStd: 0.2,
      seed: cfg.seed + 10,
    });
    const u = resampleCubicSpline(st.timestampsMs, toOpticalDensity(st.values), 250);
    const f = bandpassZeroPhase(u.values, 250, 0.5, 4.5);
    const ti = detectFiducialsTI(f, 250, u.startMs, { invert: false }).fiducialTimesMs;
    const mf = refineFiducialsMatchedFilter(f, ti, 250, u.startMs, { invert: false }).filter(
      (t) => t >= 5000 && t <= 63500
    );
    const sqi = computeTemplateSQI(f, mf, 250, u.startMs, { invert: false });
    const tru = tr.beatTimesMs.filter((t) => t >= 5000 && t <= 63500);
    const err = Math.abs(computeCleanRmssd(mf) - computeCleanRmssd(tru));
    assert.ok(sqi.medianCorrelation > 0.9, `Expected high SQI for ${cfg.name}, got ${sqi.medianCorrelation}`);
    assert.ok(err < 1.0, `Expected <1.0 ms error for ${cfg.name}, got ${err.toFixed(2)} ms`);
  }
});

test('computeTemplateSQI preserves healthy human 58 BPM PPG with prominent dicrotic notch (real-device regression)', () => {
  const tr = generateTrueBeats({ durationMs: 65000, baseIbiMs: 1030, rsaAmplitudeMs: 40, seed: 1 });
  const ts = [];
  const vals = [];
  for (let i = 0; i <= 1950; i++) {
    const t = i * 33.333;
    let vol = 0;
    for (const bt of tr.beatTimesMs) {
      const u = t - bt;
      if (u <= 0 || u > 950) continue;
      // Realistic arterial wave: systolic peak (+150ms), dicrotic notch (+260ms), dicrotic peak (+350ms)
      const s = Math.exp(-0.5 * ((u - 150) / 55) ** 2);
      const d = 0.55 * Math.exp(-0.5 * ((u - 350) / 75) ** 2);
      vol += s + d;
    }
    ts.push(t);
    vals.push(190 - 1.5 * vol);
  }

  const u = resampleCubicSpline(ts, toOpticalDensity(vals), 250);
  const f = bandpassZeroPhase(u.values, 250, 0.5, 4.5);
  const ti = detectFiducialsTI(f, 250, u.startMs, { invert: false }).fiducialTimesMs;
  const mf = refineFiducialsMatchedFilter(f, ti, 250, u.startMs, { invert: false }).filter(
    (t) => t >= 5000 && t <= 63500
  );
  const sqi = computeTemplateSQI(f, mf, 250, u.startMs, { invert: false });
  const tru = tr.beatTimesMs.filter((t) => t >= 5000 && t <= 63500);
  const err = Math.abs(computeCleanRmssd(mf) - computeCleanRmssd(tru));

  assert.ok(sqi.medianCorrelation > 0.9, `Real dicrotic-notch PPG SQI must be > 0.90, got ${sqi.medianCorrelation.toFixed(3)}`);
  assert.ok(err < 1.0, `Expected <1.0 ms error on dicrotic-notch PPG, got ${err.toFixed(2)} ms`);
});

test('two-stage detector eliminates missed beats on weak 0.37% PI + 55% breathing modulation', () => {
  const tr = generateTrueBeats({ durationMs: 65000, baseIbiMs: 833, rsaAmplitudeMs: 35, rsaFreqHz: 0.2, seed: 5 });
  const ts = [];
  const vals = [];
  let s = 99 >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i <= 1950; i++) {
    const t = i * 33.333;
    const respAmp = 1.0 + 0.55 * Math.sin(2 * Math.PI * 0.2 * (t / 1000));
    let vol = 0;
    for (const bt of tr.beatTimesMs) {
      const u = t - bt;
      if (u <= 0 || u > 900) continue;
      const x = u / 55;
      vol += (x * x * Math.exp(2 - x) * 0.65 + 0.28 * Math.exp(-0.5 * ((u - 290) / 70) ** 2)) * respAmp;
    }
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    const noise = 0.22 * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    ts.push(t);
    vals.push(200 - 0.3 * vol + noise);
  }

  const u = resampleCubicSpline(ts, toOpticalDensity(vals), 250);
  const f = bandpassZeroPhase(u.values, 250, 0.5, 4.5);
  const ti = detectFiducialsTI(f, 250, u.startMs, { invert: false }).fiducialTimesMs;
  const det = ti.filter((t) => t >= 5000 && t <= 63500);
  const tru = tr.beatTimesMs.filter((t) => t >= 5000 && t <= 63500);
  assert.ok(
    Math.abs(det.length - tru.length) <= 1,
    `Expected <=1 missed/extra beat on weak breathing-modulated PPG, got ${det.length} vs ${tru.length}`
  );
});

test('selectBestChannel rejects near-black 8-bit-crushed Green (dc=12) in favor of clean Red, but picks well-lit Green (dc=70) when cleaner', () => {
  const tr = generateTrueBeats({ durationMs: 8000, baseIbiMs: 850, rsaAmplitudeMs: 20, seed: 31 });
  const cleanRed = synthesizePpgStream({
    beatTimesMs: tr.beatTimesMs,
    durationMs: 8000,
    fps: 30,
    dcLevel: 200,
    acAmplitude: 1.0,
    noiseStd: 0.12,
    seed: 32,
  });
  const crushedGreen = synthesizePpgStream({
    beatTimesMs: tr.beatTimesMs,
    durationMs: 8000,
    fps: 30,
    dcLevel: 12,
    acAmplitude: 0.25,
    noiseStd: 0.04,
    seed: 33,
  });
  assert.equal(selectBestChannel(cleanRed, crushedGreen).channel, 'red');

  const brightGreen = synthesizePpgStream({
    beatTimesMs: tr.beatTimesMs,
    durationMs: 8000,
    fps: 30,
    dcLevel: 70,
    acAmplitude: 3.5,
    noiseStd: 0.08,
    seed: 34,
  });
  assert.equal(selectBestChannel(cleanRed, brightGreen).channel, 'green');
});

test('refineFiducialsMatchedFilter re-locks dicrotic-peak jumps back to true systolic foot (zero long-short artifacts)', () => {
  const tr = generateTrueBeats({ durationMs: 65000, baseIbiMs: 900, rsaAmplitudeMs: 35, seed: 11 });
  const ts = [];
  const vals = [];
  let s = 77 >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i <= 1950; i++) {
    const t = i * 33.333;
    let vol = 0;
    for (let b = 0; b < tr.beatTimesMs.length; b++) {
      const u = t - tr.beatTimesMs[b];
      if (u <= 0 || u > 900) continue;
      // Tall variable dicrotic wave (up to 115% of systolic height) that fools amplitude-only peak picking
      const dHeight = 0.85 + 0.3 * Math.sin(b * 0.9);
      vol += 1.0 * Math.exp(-0.5 * ((u - 110) / 42) ** 2) + dHeight * Math.exp(-0.5 * ((u - 330) / 85) ** 2);
    }
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    ts.push(t);
    vals.push(130 - 0.35 * vol + 0.08 * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2));
  }

  const u = resampleCubicSpline(ts, toOpticalDensity(vals), 250);
  const f = bandpassZeroPhase(u.values, 250, 0.5, 4.5);
  const ti = detectFiducialsTI(f, 250, u.startMs, { invert: false }).fiducialTimesMs;
  const mf = refineFiducialsMatchedFilter(f, ti, 250, u.startMs, { invert: false }).filter(
    (t) => t >= 5000 && t <= 63500
  );

  let dicroticJumps = 0;
  for (let i = 1; i < mf.length; i++) {
    const ibi = mf[i] - mf[i - 1];
    if (ibi > 1100 || ibi < 680) dicroticJumps++;
  }
  assert.equal(dicroticJumps, 0, `Expected 0 dicrotic-jump artifacts after template re-lock, got ${dicroticJumps}`);
});

test('detectFiducialsTI uses robust scale so a large warm-up brightness transient does not wipe out faint-PI beats', () => {
  const tr = generateTrueBeats({ durationSec: 62, meanIbiMs: 880, rsaAmpMs: 25, seed: 42 });
  const synth = synthesizePpgStream({
    beatTimesMs: tr.beatTimesMs,
    durationSec: 62,
    fps: 30,
    baseline: 65,
    noiseStd: 0.008,
    seed: 42,
  });
  const ts = synth.timestampsMs;
  const meanV = synth.values.reduce((a, b) => a + b, 0) / synth.values.length;
  // Scale to realistic faint PI (~0.44% at dc=65) + inject a large warm-up exposure/settle ramp in first 1.6s
  const vals = synth.values.map((v, i) => {
    const clean = 65 + (v - meanV) * 0.028;
    if (ts[i] < 1200) return 2;
    if (ts[i] < 1600) return 2 + (clean - 2) * ((ts[i] - 1200) / 400);
    return clean;
  });

  const u = resampleCubicSpline(ts, toOpticalDensity(vals), 250);
  const f = bandpassZeroPhase(u.values, 250, 0.5, 4.5);
  const ti = detectFiducialsTI(f, 250, u.startMs, { invert: false }).fiducialTimesMs;
  const mf = refineFiducialsMatchedFilter(f, ti, 250, u.startMs, { invert: false }).filter(
    (t) => t >= 2000 && t <= ts[ts.length - 1] - 250
  );
  const sqi = computeTemplateSQI(f, mf, 250, u.startMs, { invert: false });

  assert.ok(mf.length >= 64, `Expected >= 64 recovered active beats despite warm-up transient, got ${mf.length}`);
  assert.ok(sqi.medianCorrelation >= 0.95, `Expected SQI >= 0.95 on clean recording, got ${sqi.medianCorrelation}`);
});

