/**
 * Pure signal-processing engine for smartphone camera PPG.
 * Zero DOM dependencies; deterministic and unit-tested against synthetic PPG waveforms.
 */

/**
 * Resamples an irregularly-timestamped series onto a uniform grid via O(n) Natural Cubic Spline.
 * Drops non-finite points and duplicate/non-monotonic timestamps.
 */
export function resampleCubicSpline(timestampsMs, values, targetHz = 250) {
  const x = [];
  const y = [];
  let lastT = -Infinity;

  for (let i = 0; i < timestampsMs.length && i < values.length; i++) {
    const t = timestampsMs[i];
    const v = values[i];
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    if (t <= lastT + 0.5) continue;
    x.push(t);
    y.push(v);
    lastT = t;
  }

  const n = x.length;
  if (n < 4) {
    return { startMs: x[0] ?? 0, fs: targetHz, values: new Float64Array(0) };
  }

  // Natural cubic spline tridiagonal system (Thomas algorithm)
  const h = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) h[i] = x[i + 1] - x[i];

  const alpha = new Float64Array(n);
  for (let i = 1; i < n - 1; i++) {
    alpha[i] = (3 / h[i]) * (y[i + 1] - y[i]) - (3 / h[i - 1]) * (y[i] - y[i - 1]);
  }

  const l = new Float64Array(n);
  const mu = new Float64Array(n);
  const z = new Float64Array(n);
  l[0] = 1;

  for (let i = 1; i < n - 1; i++) {
    l[i] = 2 * (x[i + 1] - x[i - 1]) - h[i - 1] * mu[i - 1];
    mu[i] = h[i] / l[i];
    z[i] = (alpha[i] - h[i - 1] * z[i - 1]) / l[i];
  }

  l[n - 1] = 1;
  const c = new Float64Array(n);
  const b = new Float64Array(n - 1);
  const d = new Float64Array(n - 1);

  for (let j = n - 2; j >= 0; j--) {
    c[j] = z[j] - mu[j] * c[j + 1];
    b[j] = (y[j + 1] - y[j]) / h[j] - (h[j] * (c[j + 1] + 2 * c[j])) / 3;
    d[j] = (c[j + 1] - c[j]) / (3 * h[j]);
  }

  const dtMs = 1000 / targetHz;
  const startMs = x[0];
  const endMs = x[n - 1];
  const count = Math.floor((endMs - startMs) / dtMs) + 1;
  const out = new Float64Array(count);

  let seg = 0;
  for (let k = 0; k < count; k++) {
    const tk = startMs + k * dtMs;
    while (seg < n - 2 && tk > x[seg + 1]) seg++;
    const dx = tk - x[seg];
    out[k] = y[seg] + dx * (b[seg] + dx * (c[seg] + dx * d[seg]));
  }

  return { startMs, fs: targetHz, values: out };
}

function butterworthBiquad(type, fc, fs) {
  const K = Math.tan((Math.PI * fc) / fs);
  const K2 = K * K;
  const sqrt2K = Math.SQRT2 * K;
  const norm = 1 / (1 + sqrt2K + K2);

  if (type === 'lowpass') {
    const b0 = K2 * norm;
    return {
      b0,
      b1: 2 * b0,
      b2: b0,
      a1: 2 * (K2 - 1) * norm,
      a2: (1 - sqrt2K + K2) * norm,
    };
  }
  return {
    b0: norm,
    b1: -2 * norm,
    b2: norm,
    a1: 2 * (K2 - 1) * norm,
    a2: (1 - sqrt2K + K2) * norm,
  };
}

function applyBiquadForward(input, coef) {
  const n = input.length;
  const out = new Float64Array(n);
  const { b0, b1, b2, a1, a2 } = coef;

  // Steady-state DC initialization eliminates boundary step transient
  const x0 = input[0];
  const dcGain = (b0 + b1 + b2) / (1 + a1 + a2);
  let z1 = (b1 + b2 - (a1 + a2) * dcGain) * x0;
  let z2 = (b2 - a2 * dcGain) * x0;

  for (let i = 0; i < n; i++) {
    const x = input[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out[i] = y;
  }
  return out;
}

function filtfiltBiquad(samples, coef, padLen) {
  const n = samples.length;
  const p = Math.min(padLen, n - 1);
  const padded = new Float64Array(n + 2 * p);

  // Odd reflection padding keeps both value and 1st derivative continuous at edges
  for (let i = 0; i < p; i++) {
    padded[i] = 2 * samples[0] - samples[p - i];
  }
  padded.set(samples, p);
  for (let i = 0; i < p; i++) {
    padded[p + n + i] = 2 * samples[n - 1] - samples[n - 2 - i];
  }

  const fwd = applyBiquadForward(padded, coef);
  fwd.reverse();
  const rev = applyBiquadForward(fwd, coef);
  rev.reverse();

  return rev.subarray(p, p + n);
}

/**
 * Zero-phase 4th-order-effective Butterworth bandpass filter (cascaded 2nd-order HPF + LPF with filtfilt).
 */
export function bandpassZeroPhase(samples, fs = 250, lowHz = 0.5, highHz = 4.5) {
  if (samples.length < 16) return new Float64Array(samples);
  const padLen = Math.round(fs * 1.5);
  const hpf = butterworthBiquad('highpass', lowHz, fs);
  const lpf = butterworthBiquad('lowpass', highHz, fs);
  const hp = filtfiltBiquad(samples, hpf, padLen);
  return new Float64Array(filtfiltBiquad(hp, lpf, padLen));
}

function median(arr) {
  if (arr.length === 0) return 0;
  const s = Float64Array.from(arr).sort();
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/**
 * Detects cardiac pulse fiducials via Intersecting Tangent (TI) method on the systolic upstroke.
 * Optical brightness is inverted by default so arterial blood-volume rise is positive.
 */
export function detectFiducialsTI(filteredSignal, fs = 250, startMs = 0, { invert = true } = {}) {
  const n = filteredSignal.length;
  if (n < fs * 2) return { fiducialTimesMs: [], peakIndices: [] };

  const p = new Float64Array(n);
  const sign = invert ? -1 : 1;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = sign * filteredSignal[i];
    p[i] = v;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / n);
  if (rms < 1e-6) return { fiducialTimesMs: [], peakIndices: [] };

  // Stage A: Discover candidate peaks on a smoother <=3.0 Hz copy to suppress 3-4.5 Hz
  // noise wiggles that split weak-perfusion beats into false extra peaks, while keeping
  // full-bandwidth p[] for crisp sub-millisecond TI upstroke timing.
  const lpf3 = butterworthBiquad('lowpass', 3.0, fs);
  const smooth = filtfiltBiquad(p, lpf3, Math.round(fs * 0.75));
  // Robust scale (1.4826 * median |smooth|) so a single brief AE/motion spike in warm-up
  // or recording cannot blow up the global floor and wipe out real faint-PI heartbeats.
  const absSamples = [];
  const stride = n > 2000 ? 4 : 1;
  for (let i = 0; i < n; i += stride) absSamples.push(Math.abs(smooth[i]));
  const robustScale = 1.4826 * median(absSamples);
  if (robustScale < 1e-6) return { fiducialTimesMs: [], peakIndices: [] };

  const dtMs = 1000 / fs;
  const baseRefractory = Math.round(0.32 * fs); // max ~187 BPM
  const envHalf = Math.round(1.0 * fs);

  let rawPeaks = [];
  for (let i = 2; i < n - 2; i++) {
    if (smooth[i] > smooth[i - 1] && smooth[i] >= smooth[i + 1] && smooth[i] > 0.12 * robustScale) {
      let localMax = smooth[i];
      const lo = Math.max(0, i - envHalf);
      const hi = Math.min(n - 1, i + envHalf);
      for (let j = lo; j <= hi; j += 4) {
        if (smooth[j] > localMax) localMax = smooth[j];
      }
      if (smooth[i] >= 0.22 * localMax) {
        if (rawPeaks.length > 0 && i - rawPeaks[rawPeaks.length - 1] < baseRefractory) {
          if (smooth[i] > smooth[rawPeaks[rawPeaks.length - 1]]) {
            rawPeaks[rawPeaks.length - 1] = i;
          }
        } else {
          rawPeaks.push(i);
        }
      }
    }
  }

  // Adaptive refractory pruning: once heart rate is estimated, prune closely spaced noise/dicrotic splits
  if (rawPeaks.length >= 6) {
    const roughIbis = [];
    for (let i = 1; i < rawPeaks.length; i++) {
      const ms = (rawPeaks[i] - rawPeaks[i - 1]) * dtMs;
      if (ms >= 360 && ms <= 1600) roughIbis.push(ms);
    }
    if (roughIbis.length >= 5) {
      const medIbiMs = Math.max(450, Math.min(1350, median(roughIbis)));
      const adaptRefractory = Math.round((Math.max(320, 0.5 * medIbiMs) / 1000) * fs);
      const pruned = [];
      for (const pk of rawPeaks) {
        if (pruned.length > 0 && pk - pruned[pruned.length - 1] < adaptRefractory) {
          if (smooth[pk] > smooth[pruned[pruned.length - 1]]) {
            pruned[pruned.length - 1] = pk;
          }
        } else {
          pruned.push(pk);
        }
      }
      rawPeaks = pruned;
    }
  }

  // Snap each discovered peak to the exact local maximum on the full-bandwidth signal p[] (±40 ms)
  const snapHalf = Math.round(0.04 * fs);
  for (let idx = 0; idx < rawPeaks.length; idx++) {
    const center = rawPeaks[idx];
    let best = center;
    const lo = Math.max(2, center - snapHalf);
    const hi = Math.min(n - 3, center + snapHalf);
    for (let k = lo; k <= hi; k++) {
      if (p[k] > p[best]) best = k;
    }
    rawPeaks[idx] = best;
  }

  // Stage B: For each systolic peak, find diastolic trough + max upstroke slope + TI foot on full-bandwidth p[]
  const maxLookback = Math.round(0.34 * fs);
  const minLookback = Math.round(0.03 * fs);
  const candidates = [];

  for (let idx = 0; idx < rawPeaks.length; idx++) {
    const kPeak = rawPeaks[idx];
    const prevLimit = idx > 0 ? rawPeaks[idx - 1] + Math.round(0.05 * fs) : 1;
    const searchStart = Math.max(prevLimit, kPeak - maxLookback);
    const searchEnd = Math.max(searchStart + 1, kPeak - minLookback);
    if (searchEnd <= searchStart + 1) continue;

    // Locate diastolic trough (minimum) before systolic peak
    let kFoot = searchEnd;
    let minVal = p[searchEnd];
    for (let k = searchEnd; k >= searchStart; k--) {
      if (p[k] < minVal) {
        minVal = p[k];
        kFoot = k;
      }
    }
    const swing = p[kPeak] - minVal;
    if (swing <= 0) continue;

    // Refine trough value quadratically
    let pFoot = p[kFoot];
    if (kFoot > 0 && kFoot < n - 1) {
      const denom = p[kFoot - 1] - 2 * p[kFoot] + p[kFoot + 1];
      if (denom > 1e-12) {
        const delta = Math.max(-0.5, Math.min(0.5, (p[kFoot - 1] - p[kFoot + 1]) / (2 * denom)));
        pFoot = p[kFoot] - 0.25 * (p[kFoot - 1] - p[kFoot + 1]) * delta;
      }
    }

    // Locate max first derivative (steepest systolic upstroke) between trough and peak
    let kSlope = -1;
    let maxSlope = -Infinity;
    for (let k = Math.max(2, kFoot + 1); k <= Math.min(n - 3, kPeak - 1); k++) {
      const slope = (p[k + 1] - p[k - 1]) / (2 * dtMs);
      if (slope > maxSlope) {
        maxSlope = slope;
        kSlope = k;
      }
    }
    if (kSlope < 2 || maxSlope <= 1e-9) continue;

    // Sub-sample refinement of max slope via quadratic fit on central differences
    const dPrev = (p[kSlope] - p[kSlope - 2]) / (2 * dtMs);
    const dCurr = maxSlope;
    const dNext = (p[kSlope + 2] - p[kSlope]) / (2 * dtMs);
    const dDenom = dPrev - 2 * dCurr + dNext;
    let delta = 0;
    let refinedSlope = dCurr;
    if (dDenom < -1e-12) {
      delta = Math.max(-0.5, Math.min(0.5, (dPrev - dNext) / (2 * dDenom)));
      refinedSlope = dCurr - 0.25 * (dPrev - dNext) * delta;
    }

    // Quadratic interpolation of p at kSlope + delta
    const pSlope =
      p[kSlope] +
      0.5 * delta * (p[kSlope + 1] - p[kSlope - 1]) +
      0.5 * delta * delta * (p[kSlope + 1] - 2 * p[kSlope] + p[kSlope - 1]);
    const tSlopeMs = startMs + (kSlope + delta) * dtMs;
    const tFootMs = startMs + kFoot * dtMs;

    if (refinedSlope <= 1e-9) continue;
    let tTiMs = tSlopeMs - (pSlope - pFoot) / refinedSlope;

    // Guard against degenerate intersections outside the physical upstroke window
    if (!Number.isFinite(tTiMs) || tTiMs < tFootMs - 25 || tTiMs > tSlopeMs) {
      tTiMs = tFootMs;
    }

    candidates.push({ tTiMs, kPeak, swing });
  }

  if (candidates.length === 0) return { fiducialTimesMs: [], peakIndices: [] };

  // Drop tiny secondary bumps < 20% of median pulse swing (preserves breathing-dipped beats)
  const medSwing = median(candidates.map((c) => c.swing));
  const fiducialTimesMs = [];
  const peakIndices = [];
  for (const c of candidates) {
    if (c.swing >= 0.2 * medSwing) {
      fiducialTimesMs.push(c.tTiMs);
      peakIndices.push(c.kPeak);
    }
  }

  return { fiducialTimesMs, peakIndices };
}

/**
 * Computes morphological Signal Quality Index (SQI) by correlating each z-normalized beat
 * against the recording's median beat template.
 */
export function computeTemplateSQI(filteredSignal, fiducialTimesMs, fs = 250, startMs = 0, { invert = true } = {}) {
  const n = filteredSignal.length;
  const pre = Math.round(0.12 * fs);
  const post = Math.round(0.52 * fs);
  const winLen = pre + post + 1;
  const dtMs = 1000 / fs;
  const sign = invert ? -1 : 1;

  const beatWindows = [];
  const beatStds = [];
  const validIndices = [];

  for (let b = 0; b < fiducialTimesMs.length; b++) {
    const center = Math.round((fiducialTimesMs[b] - startMs) / dtMs);
    if (center - pre < 0 || center + post >= n) {
      beatWindows.push(null);
      beatStds.push(NaN);
      continue;
    }
    const w = new Float64Array(winLen);
    let sum = 0;
    for (let j = 0; j < winLen; j++) {
      const v = sign * filteredSignal[center - pre + j];
      w[j] = v;
      sum += v;
    }
    const mean = sum / winLen;
    let varSum = 0;
    for (let j = 0; j < winLen; j++) {
      w[j] -= mean;
      varSum += w[j] * w[j];
    }
    const std = Math.sqrt(varSum / winLen);
    if (std < 1e-8) {
      beatWindows.push(null);
      beatStds.push(NaN);
      continue;
    }
    for (let j = 0; j < winLen; j++) w[j] /= std;
    beatWindows.push(w);
    beatStds.push(std);
    validIndices.push(b);
  }

  if (validIndices.length < 3) {
    return {
      beatCorrelations: fiducialTimesMs.map(() => 0),
      medianCorrelation: 0,
    };
  }

  // Median template resists outliers far better than arithmetic mean
  const template = new Float64Array(winLen);
  const col = new Float64Array(validIndices.length);
  for (let j = 0; j < winLen; j++) {
    for (let i = 0; i < validIndices.length; i++) {
      col[i] = beatWindows[validIndices[i]][j];
    }
    template[j] = median(col);
  }

  let tMean = 0;
  for (let j = 0; j < winLen; j++) tMean += template[j];
  tMean /= winLen;
  let tVar = 0;
  for (let j = 0; j < winLen; j++) {
    template[j] -= tMean;
    tVar += template[j] * template[j];
  }
  const tStd = Math.sqrt(tVar / winLen);
  if (tStd < 1e-8) {
    return {
      beatCorrelations: fiducialTimesMs.map(() => 0),
      medianCorrelation: 0,
    };
  }
  for (let j = 0; j < winLen; j++) template[j] /= tStd;

  // Pure-sinusoid anti-spoof check over one full cycle [kStart, kEnd]:
  // Real human arterial PPG (even rounded or with dicrotic notch) contains 2nd/3rd harmonics (R²_sin < 0.96).
  // Only textbook single-frequency sinusoidal shaking/vibration hits R²_sin >= 0.985 (or constant-rate <1.5% CV).
  const peakSearchStart = Math.min(winLen - 2, pre + Math.round(0.04 * fs));
  const peakSearchEnd = Math.min(winLen - 2, pre + Math.round(0.36 * fs));
  let kPeak = peakSearchStart;
  for (let j = peakSearchStart; j <= peakSearchEnd; j++) {
    if (template[j] > template[kPeak]) kPeak = j;
  }
  let kStart = Math.max(0, kPeak - 1);
  while (kStart > 0 && template[kStart - 1] <= template[kStart]) kStart--;

  const minSearchStart = Math.min(winLen - 1, kPeak + Math.round(0.08 * fs));
  let kEnd = minSearchStart;
  for (let j = minSearchStart; j < winLen; j++) {
    if (template[j] < template[kEnd]) kEnd = j;
  }
  const globalMin = template[kEnd];
  const deepThresh = globalMin + 0.25 * (template[kPeak] - globalMin);
  for (let j = minSearchStart + 1; j < winLen - 1; j++) {
    if (template[j] <= deepThresh && template[j] <= template[j - 1] && template[j] <= template[j + 1]) {
      kEnd = j;
      break;
    }
  }

  const riseSamples = Math.max(1, kPeak - kStart);
  const fallSamples = Math.max(1, kEnd - kPeak);
  const fallToRise = fallSamples / riseSamples;

  const cycLen = Math.max(1, kEnd - kStart);
  let cycMean = 0;
  for (let k = 0; k < cycLen; k++) cycMean += template[kStart + k];
  cycMean /= cycLen;

  let cSum = 0;
  let sSum = 0;
  let cycVar = 0;
  let cycCube = 0;
  for (let k = 0; k < cycLen; k++) {
    const y = template[kStart + k] - cycMean;
    const th = (2 * Math.PI * k) / cycLen;
    cSum += y * Math.cos(th);
    sSum += y * Math.sin(th);
    cycVar += y * y;
    cycCube += y * y * y;
  }
  const a1 = (2 / cycLen) * cSum;
  const b1 = (2 / cycLen) * sSum;
  let resVar = 0;
  for (let k = 0; k < cycLen; k++) {
    const y = template[kStart + k] - cycMean;
    const th = (2 * Math.PI * k) / cycLen;
    const fit = a1 * Math.cos(th) + b1 * Math.sin(th);
    resVar += (y - fit) * (y - fit);
  }
  const sinFitR2 = cycVar > 1e-10 ? 1 - resVar / cycVar : 1;
  const cycStd = Math.sqrt(cycVar / cycLen);
  const templateSkewness = cycStd > 1e-8 ? cycCube / cycLen / (cycStd * cycStd * cycStd) : 0;

  // Check if beat intervals are unnaturally robotic (< 0.8% CV, impossible for live human HRV)
  let ibiCv = 1;
  if (fiducialTimesMs.length >= 10) {
    const ibis = [];
    for (let i = 1; i < fiducialTimesMs.length; i++) ibis.push(fiducialTimesMs[i] - fiducialTimesMs[i - 1]);
    const mIbi = ibis.reduce((a, b) => a + b, 0) / ibis.length;
    const sdIbi = Math.sqrt(ibis.reduce((a, x) => a + (x - mIbi) ** 2, 0) / ibis.length);
    ibiCv = mIbi > 0 ? sdIbi / mIbi : 1;
  }

  // Only penalize textbook synthetic/motor sine waves (never rounded real human arteries)
  const isPureSineShake = sinFitR2 >= 0.985 || (ibiCv < 0.006 && fallToRise < 1.05);
  const symmetricPenalty = isPureSineShake ? 0.45 : 1.0;

  // Measure beat-to-beat amplitude consistency (allow normal respiratory pulse modulation up to ~55% MAD)
  const validStds = validIndices.map((idx) => beatStds[idx]);
  const medStd = median(validStds);
  const absDevs = validStds.map((s) => Math.abs(s - medStd));
  const madRatio = medStd > 1e-9 ? (1.4826 * median(absDevs)) / medStd : 1;
  const ampStability = 1 / (1 + Math.max(0, madRatio - 0.55) * 1.3);

  const beatCorrelations = new Array(fiducialTimesMs.length).fill(0);
  const validCorrs = [];
  for (let b = 0; b < fiducialTimesMs.length; b++) {
    const w = beatWindows[b];
    if (!w) {
      beatCorrelations[b] = NaN;
      continue;
    }
    let dot = 0;
    for (let j = 0; j < winLen; j++) dot += w[j] * template[j];
    let r = Math.max(-1, Math.min(1, dot / winLen));

    // Penalize only extreme individual motion spikes (>2.8x) or dropouts (<0.28x)
    const ampRatio = medStd > 1e-9 ? beatStds[b] / medStd : 1;
    if (ampRatio > 2.8) r *= Math.max(0.2, 2.8 / ampRatio);
    else if (ampRatio < 0.28) r *= Math.max(0.2, ampRatio / 0.28);

    beatCorrelations[b] = r;
    validCorrs.push(r);
  }

  const sortedCorrs = Float64Array.from(validCorrs).sort();
  const q50 = sortedCorrs[Math.floor((sortedCorrs.length - 1) * 0.5)];
  const q25 = sortedCorrs[Math.floor((sortedCorrs.length - 1) * 0.25)];
  const medianCorrelation = Math.max(
    0,
    Math.min(1, (0.65 * q50 + 0.35 * q25) * ampStability * symmetricPenalty)
  );

  for (let b = 0; b < beatCorrelations.length; b++) {
    if (Number.isNaN(beatCorrelations[b])) beatCorrelations[b] = medianCorrelation;
  }

  return { beatCorrelations, medianCorrelation, templateSkewness, fallToRise };
}

/**
 * Computes noise-floor-corrected Perfusion Index (AC/DC %) and in-band SNR on a raw optical trace.
 */
export function computeSignalMetrics(timestampsMs, values) {
  if (!timestampsMs || timestampsMs.length < 30) {
    return { perfusionPct: 0, snr: 0, dcMean: 0, cleanAcRms: 0 };
  }
  let dcSum = 0;
  let dcCount = 0;
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) {
      dcSum += values[i];
      dcCount++;
    }
  }
  const dcMean = dcCount > 0 ? Math.max(1, dcSum / dcCount) : 1;

  const uniform = resampleCubicSpline(timestampsMs, values, 250);
  if (uniform.values.length < 250) {
    return { perfusionPct: 0, snr: 0, dcMean, cleanAcRms: 0 };
  }

  const pulse = bandpassZeroPhase(uniform.values, 250, 0.5, 4.5);
  const highNoise = bandpassZeroPhase(uniform.values, 250, 5.5, 12.0);

  const trim = Math.min(Math.floor(pulse.length * 0.12), 250);
  let sigPow = 0;
  let noisePow = 0;
  for (let i = trim; i < pulse.length - trim; i++) {
    sigPow += pulse[i] * pulse[i];
    noisePow += highNoise[i] * highNoise[i];
  }
  const count = Math.max(1, pulse.length - 2 * trim);
  const sigVar = sigPow / count;
  const noiseVar = noisePow / count;

  // Estimate white-noise floor inside the 4.0 Hz pulse band from the 6.5 Hz high-frequency noise band
  const inBandNoiseVar = noiseVar * (4.0 / 6.5);
  const cleanAcVar = Math.max(0, sigVar - inBandNoiseVar);
  const cleanAcRms = Math.sqrt(cleanAcVar);
  const noiseRms = Math.sqrt(inBandNoiseVar) + 1e-4;
  const snr = cleanAcRms / noiseRms;

  // Peak-to-peak pulsatile swing (~2*sqrt(2)*RMS) relative to DC brightness
  const perfusionPct = ((2 * Math.SQRT2 * cleanAcRms) / dcMean) * 100;

  return { perfusionPct, snr, dcMean, cleanAcRms };
}

/**
 * Detects abrupt single-frame Auto-Exposure or motion step jumps in raw camera brightness.
 * Returns deduplicated step timestamps (ms) so overlapping beats can be cleanly masked.
 */
export function detectExposureSteps(timestampsMs, values) {
  const n = Math.min(timestampsMs.length, values.length);
  if (n < 15) return [];

  const diffs = [];
  const diffMeta = [];
  for (let i = 1; i < n; i++) {
    const dt = timestampsMs[i] - timestampsMs[i - 1];
    if (dt <= 0.5 || dt > 150) continue;
    const d = Math.abs(values[i] - values[i - 1]);
    diffs.push(d);
    diffMeta.push({ t: timestampsMs[i], d });
  }
  if (diffs.length < 10) return [];

  const med = median(diffs);
  const mad = 1.4826 * median(diffs.map((d) => Math.abs(d - med)));
  const threshold = Math.max(8.0, med + 10 * mad);

  const steps = [];
  for (const item of diffMeta) {
    if (item.d >= threshold) {
      if (steps.length === 0 || item.t - steps[steps.length - 1] > 300) {
        steps.push(item.t);
      }
    }
  }
  return steps;
}

function scoreChannel({ timestampsMs, values, clipPcts = [] }) {
  if (!timestampsMs || timestampsMs.length < 30) {
    return { score: -1, snr: 0, clipPct: 100, sqi: 0, dcMean: 0 };
  }
  const meanClip =
    clipPcts.length > 0 ? clipPcts.reduce((a, b) => a + b, 0) / clipPcts.length : 0;

  const { snr, cleanAcRms, dcMean } = computeSignalMetrics(timestampsMs, values);
  // Require real 8-bit dynamic range (dcMean >= 20 and AC >= 0.08 raw units) so near-black
  // quantized Green channels can never masquerade as high-PI signals while clean Green stays usable.
  if (dcMean < 20 || cleanAcRms < 0.08) {
    return { score: 0, snr, clipPct: meanClip, sqi: 0, dcMean };
  }

  const uniform = resampleCubicSpline(timestampsMs, values, 250);
  if (uniform.values.length < 250 * 2) {
    return { score: -1, snr, clipPct: meanClip, sqi: 0, dcMean };
  }
  const pulse = bandpassZeroPhase(uniform.values, 250, 0.5, 4.5);
  const { fiducialTimesMs } = detectFiducialsTI(pulse, 250, uniform.startMs);
  const { medianCorrelation } = computeTemplateSQI(pulse, fiducialTimesMs, 250, uniform.startMs);

  // Penalize clipped pixels sharply so saturated Red loses cleanly to well-lit Green
  const clipPenalty = meanClip <= 5 ? 1 : Math.max(0.03, 1 - (meanClip - 5) / 30);
  const sqiBonus = Math.max(0.1, medianCorrelation);
  const score = snr * sqiBonus * clipPenalty;

  return { score, snr, clipPct: meanClip, sqi: medianCorrelation, dcMean };
}

/**
 * Selects the cleaner optical channel (Red vs Green) during warm-up based on SNR, SQI, and clipping.
 */
export function selectBestChannel(red, green) {
  const redStats = scoreChannel(red);
  const greenStats = scoreChannel(green);

  // Slight preference for Red when unclipped and tied (stronger 8-bit luminance under white LED)
  const channel = greenStats.score > redStats.score * 1.15 ? 'green' : 'red';
  return {
    channel,
    red: redStats,
    green: greenStats,
  };
}

/**
 * Scores a 4x4 grid (16 spatial blocks) for both Red and Green during warm-up and locks up to
 * topK highest-SNR non-saturated blocks + winning channel for the entire recording.
 */
export function selectBestSpatialBlocks(timestampsMs, redBlocks, greenBlocks, topK = 8) {
  const evalGrid = (blocks) =>
    blocks
      .map((b, idx) => ({
        idx,
        ...scoreChannel({ timestampsMs, values: b.values, clipPcts: b.clipPcts }),
      }))
      .sort((a, b) => b.score - a.score);

  const redRanked = evalGrid(redBlocks);
  const greenRanked = evalGrid(greenBlocks);

  const pickGood = (ranked) => {
    const best = ranked[0]?.score ?? 0;
    if (best <= 0) return ranked.slice(0, Math.min(4, topK));
    const good = ranked.filter((x) => x.score >= best * 0.4).slice(0, topK);
    return good.length >= 2 ? good : ranked.slice(0, Math.min(4, topK));
  };

  const topRed = pickGood(redRanked);
  const topGreen = pickGood(greenRanked);

  const redMean = topRed.reduce((acc, x) => acc + Math.max(0, x.score), 0) / Math.max(1, topRed.length);
  const greenMean =
    topGreen.reduce((acc, x) => acc + Math.max(0, x.score), 0) / Math.max(1, topGreen.length);
  const redDc = topRed.reduce((acc, x) => acc + (x.dcMean || 0), 0) / Math.max(1, topRed.length);
  const greenDc = topGreen.reduce((acc, x) => acc + (x.dcMean || 0), 0) / Math.max(1, topGreen.length);

  const pickGreen = greenMean > redMean * 1.15;
  const chosen = pickGreen ? topGreen : topRed;
  const positive = chosen.filter((c) => c.score > 0);
  const blockIndices = (positive.length > 0 ? positive : chosen).map((c) => c.idx);

  return {
    channel: pickGreen ? 'green' : 'red',
    blockIndices,
    score: pickGreen ? greenMean : redMean,
    redScore: redMean,
    greenScore: greenMean,
    redDc,
    greenDc,
  };
}

/**
 * Lightweight rolling ~2.5-4s signal assessment for real-time user coaching during capture.
 */
export function assessLiveWindow(timestampsMs, values, clipPct = 0) {
  if (clipPct > 30) {
    return { status: 'saturated', perfusionPct: 0, snr: 0 };
  }
  const n = Math.min(timestampsMs.length, values.length);
  if (n < 45) {
    return { status: 'warming', perfusionPct: 0, snr: 0 };
  }

  // Check for abrupt motion or exposure jump in the trailing 1.5 seconds
  const tEnd = timestampsMs[n - 1];
  const steps = detectExposureSteps(timestampsMs, values);
  if (steps.some((st) => tEnd - st <= 1500)) {
    return { status: 'motion', perfusionPct: 0, snr: 0 };
  }

  const { perfusionPct, snr } = computeSignalMetrics(timestampsMs, values);
  if (perfusionPct < 0.14 || snr < 1.6) {
    return { status: 'low_perfusion', perfusionPct, snr };
  }
  return { status: 'locked', perfusionPct, snr };
}

/**
 * Converts raw optical brightness I(t) into Beer-Lambert optical density OD(t) = -ln(max(1, I(t))).
 * Positive-going during systolic blood volume rise; turns multiplicative exposure/LED gain drift
 * into purely additive low-frequency drift cleanly removed by zero-phase high-pass filtering.
 */
export function toOpticalDensity(values) {
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    out[i] = Number.isFinite(v) ? -Math.log(Math.max(1, v)) : 0;
  }
  return out;
}

function buildAlignedTemplate(signal, fiducialsMs, fs, startMs, pre, post, maxLag, keepMask = null) {
  const n = signal.length;
  const dt = 1000 / fs;
  const winLen = pre + post + 1;
  const wins = [];

  for (let b = 0; b < fiducialsMs.length; b++) {
    if (keepMask && !keepMask[b]) continue;
    const c = Math.round((fiducialsMs[b] - startMs) / dt);
    if (c - pre - maxLag < 0 || c + post + maxLag >= n) continue;

    let mean = 0;
    for (let j = 0; j < winLen; j++) mean += signal[c - pre + j];
    mean /= winLen;

    let varSum = 0;
    const w = new Float64Array(winLen);
    for (let j = 0; j < winLen; j++) {
      const d = signal[c - pre + j] - mean;
      w[j] = d;
      varSum += d * d;
    }
    const sd = Math.sqrt(varSum / winLen);
    if (sd < 1e-8) continue;
    for (let j = 0; j < winLen; j++) w[j] /= sd;
    wins.push(w);
  }

  if (wins.length < 5) return null;

  const tpl = new Float64Array(winLen);
  const col = new Float64Array(wins.length);
  for (let j = 0; j < winLen; j++) {
    for (let i = 0; i < wins.length; i++) col[i] = wins[i][j];
    tpl[j] = median(col);
  }
  let tm = 0;
  for (let j = 0; j < winLen; j++) tm += tpl[j];
  tm /= winLen;
  let tv = 0;
  for (let j = 0; j < winLen; j++) {
    tpl[j] -= tm;
    tv += tpl[j] * tpl[j];
  }
  const tsd = Math.sqrt(tv / winLen);
  if (tsd < 1e-8) return null;
  for (let j = 0; j < winLen; j++) tpl[j] /= tsd;
  return tpl;
}

/**
 * 2-pass Matched-Filter Template Cross-Correlation beat timing refinement.
 * Starts from Intersecting Tangent (TI) fiducials and aligns every beat's full systolic
 * waveform (-80 ms to +260 ms) against the recording's median beat template with sub-sample
 * parabolic peak interpolation (Cramér-Rao optimal under additive sensor noise).
 */
export function refineFiducialsMatchedFilter(
  filteredSignal,
  initialFiducialsMs,
  fs = 250,
  startMs = 0,
  { invert = false } = {}
) {
  if (!initialFiducialsMs || initialFiducialsMs.length < 6) {
    return initialFiducialsMs ? [...initialFiducialsMs] : [];
  }

  const n = filteredSignal.length;
  const sig = new Float64Array(n);
  const sign = invert ? -1 : 1;
  for (let i = 0; i < n; i++) sig[i] = sign * filteredSignal[i];

  const dt = 1000 / fs;

  // Stage 0: Full-complex (-100ms to +400ms) template re-lock for beats that jumped onto
  // the dicrotic wave (+200..380ms late) + recovery of real missed beats (r >= 0.75).
  let current = [...initialFiducialsMs];
  const fullPre = Math.round(0.1 * fs);
  const fullPost = Math.round(0.4 * fs);
  const fullW = fullPre + fullPost + 1;
  const fullTpl = buildAlignedTemplate(sig, current, fs, startMs, fullPre, fullPost, 2, null);

  if (fullTpl) {
    const corrFull = (c) => {
      if (c - fullPre < 0 || c + fullPost >= n) return -1;
      let sm = 0;
      for (let j = 0; j < fullW; j++) sm += sig[c - fullPre + j];
      sm /= fullW;
      let dot = 0;
      let s2 = 0;
      for (let j = 0; j < fullW; j++) {
        const d = sig[c - fullPre + j] - sm;
        dot += d * fullTpl[j];
        s2 += d * d;
      }
      return s2 > 1e-12 ? dot / Math.sqrt(s2 * fullW) : -1;
    };

    const rawIbis = [];
    for (let i = 1; i < current.length; i++) {
      const ibi = current[i] - current[i - 1];
      if (ibi >= 350 && ibi <= 1600) rawIbis.push(ibi);
    }
    const medIbi = rawIbis.length >= 5 ? median(rawIbis) : 850;

    // 0a: Re-lock any beat that jumped onto the dicrotic peak (long-short pair or poor full-complex match)
    const halfRelock = Math.round(0.24 * fs);
    for (let b = 1; b < current.length - 1; b++) {
      const prevIbi = current[b] - current[b - 1];
      const nextIbi = current[b + 1] - current[b];
      const cNow = Math.round((current[b] - startMs) / dt);
      const rNow = corrFull(cNow);
      if (rNow < 0.78 || Math.abs(prevIbi - nextIbi) > 180) {
        const cMid = Math.round((0.5 * (current[b - 1] + current[b + 1]) - startMs) / dt);
        let bestC = cNow;
        let bestR = -1;
        for (let c = cMid - halfRelock; c <= cMid + halfRelock; c++) {
          const r = corrFull(c);
          if (r > bestR) {
            bestR = r;
            bestC = c;
          }
        }
        if (bestC !== cNow && bestR > rNow + 0.03 && bestR >= 0.72) {
          const candMs = startMs + bestC * dt;
          if (candMs > current[b - 1] + 320 && candMs < current[b + 1] - 320) {
            current[b] = candMs;
          }
        }
      }
    }

    // 0b: Recover a genuine missed beat inside a ~2x IBI gap ONLY if a real r >= 0.75 pulse sits at the midpoint
    const recovered = [current[0]];
    const halfRecover = Math.round(0.18 * fs);
    for (let b = 1; b < current.length; b++) {
      const prev = recovered[recovered.length - 1];
      const gap = current[b] - prev;
      if (gap > 1.55 * medIbi && gap < 2.45 * medIbi) {
        const cMid = Math.round((0.5 * (prev + current[b]) - startMs) / dt);
        let bestC = -1;
        let bestR = 0.75;
        for (let c = cMid - halfRecover; c <= cMid + halfRecover; c++) {
          const r = corrFull(c);
          if (r > bestR) {
            bestR = r;
            bestC = c;
          }
        }
        if (bestC >= 0) {
          const midMs = startMs + bestC * dt;
          if (midMs > prev + 340 && midMs < current[b] - 340) {
            recovered.push(midMs);
          }
        }
      }
      recovered.push(current[b]);
    }
    current = recovered;
  }

  // Stage 1-2: 2-pass tight systolic matched-filter sub-millisecond alignment (±28 ms)
  const anchors = [...current];
  const pre = Math.round(0.08 * fs);
  const post = Math.round(0.26 * fs);
  const winLen = pre + post + 1;
  const maxLag = Math.round(0.028 * fs);

  let keepMask = null;

  for (let pass = 0; pass < 2; pass++) {
    const tpl = buildAlignedTemplate(sig, current, fs, startMs, pre, post, maxLag, keepMask);
    if (!tpl) break;

    const next = new Array(current.length);
    const nextKeep = new Uint8Array(current.length);
    const scores = new Float64Array(2 * maxLag + 1);

    for (let b = 0; b < current.length; b++) {
      const ft = current[b];
      const c = Math.round((ft - startMs) / dt);
      if (c - pre - maxLag < 0 || c + post + maxLag >= n) {
        next[b] = ft;
        continue;
      }

      let bestK = maxLag;
      let bestVal = -Infinity;
      for (let lag = -maxLag; lag <= maxLag; lag++) {
        const base = c + lag - pre;
        let sm = 0;
        for (let j = 0; j < winLen; j++) sm += sig[base + j];
        sm /= winLen;

        let dot = 0;
        let s2 = 0;
        for (let j = 0; j < winLen; j++) {
          const d = sig[base + j] - sm;
          dot += d * tpl[j];
          s2 += d * d;
        }
        const r = s2 > 1e-12 ? dot / Math.sqrt(s2 * winLen) : -1;
        const idx = lag + maxLag;
        scores[idx] = r;
        if (r > bestVal) {
          bestVal = r;
          bestK = idx;
        }
      }

      if (bestVal < 0.45) {
        next[b] = ft;
        continue;
      }

      let subLag = bestK - maxLag;
      if (bestK > 0 && bestK < scores.length - 1) {
        const denom = scores[bestK - 1] - 2 * scores[bestK] + scores[bestK + 1];
        if (denom < -1e-12) {
          subLag += Math.max(-0.5, Math.min(0.5, (scores[bestK - 1] - scores[bestK + 1]) / (2 * denom)));
        }
      }

      const candidate = startMs + (c + subLag) * dt;
      if (Math.abs(candidate - anchors[b]) > 26) {
        next[b] = ft;
      } else {
        next[b] = candidate;
        if (bestVal >= 0.72) nextKeep[b] = 1;
      }
    }

    current = next;
    let keptCount = 0;
    for (let i = 0; i < nextKeep.length; i++) keptCount += nextKeep[i];
    keepMask = keptCount >= 6 ? nextKeep : null;
  }

  return current;
}

/**
 * Audits raw hardware video frame timestamps for camera frame-drop stutters (> maxGapMs)
 * and computes robust frame-interval jitter (MAD in ms).
 */
export function detectFrameDrops(timestampsMs, maxGapMs = 110) {
  if (!timestampsMs || timestampsMs.length < 10) {
    return { dropTimesMs: [], dropCount: 0, jitterMs: 0 };
  }
  const dts = [];
  const dropTimesMs = [];
  for (let i = 1; i < timestampsMs.length; i++) {
    const dt = timestampsMs[i] - timestampsMs[i - 1];
    if (dt <= 0.5) continue;
    if (dt > maxGapMs) {
      dropTimesMs.push(0.5 * (timestampsMs[i - 1] + timestampsMs[i]));
    } else {
      dts.push(dt);
    }
  }
  if (dts.length < 5) {
    return { dropTimesMs, dropCount: dropTimesMs.length, jitterMs: 0 };
  }
  const medDt = median(dts);
  let sqSum = 0;
  for (let i = 0; i < dts.length; i++) {
    const diff = dts[i] - medDt;
    sqSum += diff * diff;
  }
  const jitterMs = Math.sqrt(sqSum / dts.length);
  return {
    dropTimesMs,
    dropCount: dropTimesMs.length,
    jitterMs,
  };
}
