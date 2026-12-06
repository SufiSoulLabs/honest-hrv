/**
 * Deterministic physiological PPG waveform generator for independent seam tests.
 * Uses seeded PRNG so tests are repeatable and share no formulas with src/dsp.js.
 */

export function createRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates ground-truth beat onset times (ms) with smooth respiratory sinus arrhythmia (RSA).
 * Returns { beatTimesMs, trueIbisMs, trueRmssd, trueSdnn, trueMeanHr }.
 */
export function generateTrueBeats({
  durationMs = 65000,
  baseIbiMs = 880,
  rsaAmplitudeMs = 45,
  rsaFreqHz = 0.22,
  jitterMs = 4,
  seed = 101,
} = {}) {
  const rand = createRng(seed);
  const beatTimesMs = [600];
  let t = 600;
  while (t < durationMs - 600) {
    const rsa = rsaAmplitudeMs * Math.sin(2 * Math.PI * rsaFreqHz * (t / 1000));
    const micro = (rand() - 0.5) * 2 * jitterMs;
    const ibi = Math.max(420, Math.min(1500, baseIbiMs + rsa + micro));
    t += ibi;
    beatTimesMs.push(t);
  }
  const trueIbisMs = [];
  for (let i = 1; i < beatTimesMs.length; i++) {
    trueIbisMs.push(beatTimesMs[i] - beatTimesMs[i - 1]);
  }
  return {
    beatTimesMs,
    trueIbisMs,
    trueRmssd: rawRmssd(trueIbisMs),
    trueSdnn: rawSdnn(trueIbisMs),
    trueMeanHr: 60000 / (trueIbisMs.reduce((a, b) => a + b, 0) / trueIbisMs.length),
  };
}

function rawRmssd(ibis) {
  let sumSq = 0;
  for (let i = 1; i < ibis.length; i++) {
    const d = ibis[i] - ibis[i - 1];
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (ibis.length - 1));
}

function rawSdnn(ibis) {
  const mean = ibis.reduce((a, b) => a + b, 0) / ibis.length;
  const v = ibis.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (ibis.length - 1);
  return Math.sqrt(v);
}

/**
 * Single arterial blood-volume pulse shape starting cleanly at local time u = 0 ms.
 * Sharp systolic upstroke + peak (~120 ms) + reflected dicrotic wave (~300 ms).
 */
function bloodVolumePulse(uMs) {
  if (uMs <= 0 || uMs > 900) return 0;
  // Gamma-like fast systolic wave peaking around 115 ms
  const x = uMs / 55;
  const systolic = x * x * Math.exp(2 - x) * 0.65;
  // Secondary reflected dicrotic wave around 290 ms
  const d = (uMs - 290) / 70;
  const dicrotic = 0.28 * Math.exp(-0.5 * d * d);
  return systolic + dicrotic;
}

/**
 * Renders irregularly-timestamped camera PPG frames (inverted optical brightness).
 */
export function synthesizePpgStream({
  beatTimesMs,
  durationMs = 65000,
  fps = 30,
  frameJitterMs = 2.5,
  dcLevel = 185,
  acAmplitude = 4.5,
  driftAmplitude = 6.0,
  noiseStd = 0.12,
  clipAt255 = false,
  motionBursts = [],
  seed = 7,
}) {
  const rand = createRng(seed);
  const timestampsMs = [];
  const values = [];
  const clipPcts = [];

  const nominalDt = 1000 / fps;
  let t = 0;
  let beatStartIdx = 0;

  while (t <= durationMs) {
    // Advance beat window cursor
    while (beatStartIdx < beatTimesMs.length - 1 && beatTimesMs[beatStartIdx] < t - 950) {
      beatStartIdx++;
    }

    let volume = 0;
    for (let i = beatStartIdx; i < beatTimesMs.length; i++) {
      const u = t - beatTimesMs[i];
      if (u < 0) break;
      volume += bloodVolumePulse(u);
    }

    // Breathing + slow AE drift
    const drift =
      driftAmplitude * Math.sin(2 * Math.PI * 0.21 * (t / 1000)) +
      driftAmplitude * 0.6 * Math.sin(2 * Math.PI * 0.06 * (t / 1000) + 0.8);

    // Box-Muller Gaussian sensor noise
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    const noise = noiseStd * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);

    // Optional motion artifact bursts
    let motion = 0;
    for (const burst of motionBursts) {
      if (t >= burst.startMs && t <= burst.endMs) {
        motion +=
          burst.amplitude * Math.sin(2 * Math.PI * (burst.freqHz ?? 2.3) * ((t - burst.startMs) / 1000)) +
          burst.amplitude * 0.7 * (rand() - 0.5);
      }
    }

    // Inverted optical brightness: more blood absorbs more light
    let raw = dcLevel - acAmplitude * volume + drift + noise + motion;
    let clipPct = 0;
    if (clipAt255) {
      if (raw >= 250) {
        clipPct = Math.min(100, 35 + (raw - 250) * 10);
      }
      raw = Math.min(255, Math.max(0, raw));
    }

    timestampsMs.push(t);
    values.push(raw);
    clipPcts.push(clipPct);

    const jitter = (rand() - 0.5) * 2 * frameJitterMs;
    t += Math.max(8, nominalDt + jitter);
  }

  return { timestampsMs, values, clipPcts };
}
