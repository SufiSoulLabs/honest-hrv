/**
 * HRV computation, Lipponen & Tarvainen (2019) adaptive artifact classification,
 * fail-closed quality gating, and 7-day rolling lnRMSSD personal baseline.
 */

const MIN_IBI_MS = 300;
const MAX_IBI_MS = 2000;

function sortedSlice(arr) {
  return Float64Array.from(arr).sort();
}

function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function rollingMedian(values, validMask, halfWin = 5) {
  const n = values.length;
  const out = new Float64Array(n);
  const buf = [];
  for (let i = 0; i < n; i++) {
    buf.length = 0;
    const lo = Math.max(0, i - halfWin);
    const hi = Math.min(n - 1, i + halfWin);
    for (let j = lo; j <= hi; j++) {
      if (!validMask || validMask[j]) buf.push(values[j]);
    }
    if (buf.length === 0) {
      for (let j = lo; j <= hi; j++) buf.push(values[j]);
    }
    out[i] = quantile(sortedSlice(buf), 0.5);
  }
  return out;
}

function rollingQuartileDev(values, halfWin = 20) {
  const n = values.length;
  const out = new Float64Array(n);
  const buf = [];
  for (let i = 0; i < n; i++) {
    buf.length = 0;
    const lo = Math.max(0, i - halfWin);
    const hi = Math.min(n - 1, i + halfWin);
    for (let j = lo; j <= hi; j++) buf.push(Math.abs(values[j]));
    const s = sortedSlice(buf);
    out[i] = 0.5 * (quantile(s, 0.75) - quantile(s, 0.25));
  }
  return out;
}

/**
 * Classifies IBIs into normal vs artifact types using adaptive time-varying thresholds
 * (Lipponen & Tarvainen, 2019) + beat morphology correlation.
 */
export function classifyArtifacts(
  ibisMs,
  beatCorrelations = null,
  { fiducialTimesMs = null, aeStepTimesMs = [], frameDropTimesMs = [] } = {}
) {
  const n = ibisMs.length;
  if (n === 0) {
    return { flags: [], artifactCount: 0, artifactPct: 100, cleanIbis: [] };
  }

  const flags = new Array(n).fill('normal');
  const inBounds = new Uint8Array(n);

  // Pass 1: Hard physiological bounds, camera frame-drop gaps, AE-step overlap, & morphology failure
  for (let i = 0; i < n; i++) {
    const ibi = ibisMs[i];
    if (!Number.isFinite(ibi) || ibi < MIN_IBI_MS || ibi > MAX_IBI_MS) {
      flags[i] = 'bounds';
      inBounds[i] = 0;
      continue;
    }
    inBounds[i] = 1;

    if (frameDropTimesMs.length > 0 && fiducialTimesMs && fiducialTimesMs.length > i + 1) {
      const t0 = fiducialTimesMs[i];
      const t1 = fiducialTimesMs[i + 1];
      const hitDrop = frameDropTimesMs.some((dt) => dt >= t0 - 300 && dt <= t1 + 300);
      if (hitDrop) {
        flags[i] = 'frame_drop';
        continue;
      }
    }

    if (aeStepTimesMs.length > 0 && fiducialTimesMs && fiducialTimesMs.length > i + 1) {
      const t0 = fiducialTimesMs[i];
      const t1 = fiducialTimesMs[i + 1];
      const hitStep = aeStepTimesMs.some((st) => st >= t0 - 800 && st <= t1 + 800);
      if (hitStep) {
        flags[i] = 'ae_step';
        continue;
      }
    }

    if (beatCorrelations && beatCorrelations.length >= n) {
      const c1 = beatCorrelations[i];
      const c2 = beatCorrelations[Math.min(i + 1, beatCorrelations.length - 1)];
      if ((Number.isFinite(c1) && c1 < 0.55) || (Number.isFinite(c2) && c2 < 0.55)) {
        flags[i] = 'morphology';
      }
    }
  }

  const medRR = rollingMedian(ibisMs, inBounds, 5);
  const dRR = new Float64Array(n);
  const mRR = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    dRR[i] = i === 0 ? 0 : ibisMs[i] - ibisMs[i - 1];
    mRR[i] = ibisMs[i] - medRR[i];
  }

  // Time-varying Lipponen-Tarvainen thresholds (alpha = 5.2)
  const qdDrr = rollingQuartileDev(dRR, 20);
  const qdMrr = rollingQuartileDev(mRR, 20);

  // Pass 2: Missed & extra beat patterns first (structural beat detection errors)
  for (let i = 0; i < n; i++) {
    if (flags[i] !== 'normal') continue;
    const med = medRR[i];
    const tol = Math.max(120, 0.25 * med);

    if (ibisMs[i] > 1.55 * med && Math.abs(ibisMs[i] / 2 - med) < tol) {
      flags[i] = 'missed';
      continue;
    }
    if (
      ibisMs[i] < 0.72 * med &&
      i + 1 < n &&
      flags[i + 1] === 'normal' &&
      Math.abs(ibisMs[i] + ibisMs[i + 1] - med) < tol
    ) {
      flags[i] = 'extra';
      flags[i + 1] = 'extra';
      i++;
    }
  }

  // Pass 3: Adaptive ectopic / motion spike detection
  for (let i = 0; i < n; i++) {
    if (flags[i] !== 'normal') continue;
    const med = medRR[i];
    const th1 = Math.max(90, 5.2 * qdDrr[i]);
    const th2 = Math.max(110, 5.2 * qdMrr[i], 0.22 * med);

    const prevWasArtifact = i > 0 && flags[i - 1] !== 'normal';
    const dJump = !prevWasArtifact && Math.abs(dRR[i]) > th1;
    const mJump = Math.abs(mRR[i]) > th2;

    if (mJump || (dJump && Math.abs(mRR[i]) > 0.14 * med)) {
      flags[i] = 'ectopic';
    }
  }

  let artifactCount = 0;
  const cleanIbis = [];
  for (let i = 0; i < n; i++) {
    if (flags[i] === 'normal') cleanIbis.push(ibisMs[i]);
    else artifactCount++;
  }

  return {
    flags,
    artifactCount,
    artifactPct: (artifactCount / n) * 100,
    cleanIbis,
  };
}

/**
 * Full honest HRV analysis with fail-closed quality gating.
 * RMSSD & pNN50 are computed strictly across consecutive clean-clean IBI pairs.
 */
export function analyzeSession({
  fiducialTimesMs,
  beatCorrelations = [],
  templateSqi = 0,
  effectiveFps = 0,
  clipPct = 0,
  perfusionPct = null,
  snr = null,
  aeStepTimesMs = [],
  frameDropTimesMs = [],
  frameJitterMs = 0,
  channel = 'red',
  durationSec = 60,
}) {
  const ibisMs = [];
  for (let i = 1; i < fiducialTimesMs.length; i++) {
    ibisMs.push(fiducialTimesMs[i] - fiducialTimesMs[i - 1]);
  }

  const { flags, artifactCount, artifactPct, cleanIbis } = classifyArtifacts(ibisMs, beatCorrelations, {
    fiducialTimesMs,
    aeStepTimesMs,
    frameDropTimesMs,
  });

  // Compute RMSSD, pNN50, and squared-difference series strictly across consecutive clean-clean pairs
  const sqDiffs = [];
  let sumSqDiff = 0;
  let countGt50 = 0;
  for (let i = 1; i < ibisMs.length; i++) {
    if (flags[i - 1] === 'normal' && flags[i] === 'normal') {
      const diff = ibisMs[i] - ibisMs[i - 1];
      const sq = diff * diff;
      sqDiffs.push(sq);
      sumSqDiff += sq;
      if (Math.abs(diff) > 50) countGt50++;
    }
  }
  const validPairs = sqDiffs.length;

  const cleanBeatCount = cleanIbis.length;
  const meanIbi = cleanBeatCount > 0 ? cleanIbis.reduce((a, b) => a + b, 0) / cleanBeatCount : 0;
  const meanHr = meanIbi > 0 ? 60000 / meanIbi : 0;

  let sdnn = 0;
  if (cleanBeatCount >= 2) {
    const variance =
      cleanIbis.reduce((acc, x) => acc + (x - meanIbi) ** 2, 0) / (cleanBeatCount - 1);
    sdnn = Math.sqrt(variance);
  }

  const rmssd = validPairs > 0 ? Math.sqrt(sumSqDiff / validPairs) : 0;
  const lnRmssd = rmssd > 0 ? Math.log(rmssd) : 0;
  const pnn50 = validPairs > 0 ? (countGt50 / validPairs) * 100 : 0;

  // Delta-method 90% confidence margin for RMSSD: SE(sqrt(mean(d^2))) = SD(d^2) / (2 * RMSSD * sqrt(M))
  let rmssdMarginMs = 0;
  if (validPairs >= 5 && rmssd > 0.1) {
    const meanSq = sumSqDiff / validPairs;
    const varSq = sqDiffs.reduce((acc, s) => acc + (s - meanSq) ** 2, 0) / (validPairs - 1);
    const seRmssd = Math.sqrt(varSq) / (2 * rmssd * Math.sqrt(validPairs));
    rmssdMarginMs = 1.645 * seRmssd;
  }

  // Fail-closed honest quality gate
  const reasons = [];
  let unreliable = false;
  let borderline = false;

  const minReliableBeats = durationSec >= 100 ? 60 : 30;
  const minBorderlineBeats = 20;

  if (cleanBeatCount < minBorderlineBeats || validPairs < 15) {
    unreliable = true;
    reasons.push(`Too few clean heartbeats detected (${cleanBeatCount}). Keep finger steady over lens & flash.`);
  } else if (cleanBeatCount < minReliableBeats) {
    borderline = true;
    reasons.push(`Only ${cleanBeatCount} clean beats captured (recommended ≥ ${minReliableBeats}).`);
  }

  if (artifactPct > 15) {
    unreliable = true;
    reasons.push(`Too much finger motion or erratic beats (${artifactPct.toFixed(1)}% rejected).`);
  } else if (artifactPct > 10) {
    borderline = true;
    reasons.push(`Elevated beat artifacts (${artifactPct.toFixed(1)}% rejected).`);
  }

  // Guard against bimodal high-frequency motion outnumbering real resting beats
  if (ibisMs.length >= 20) {
    const fastCount = ibisMs.filter((x) => x < 480).length;
    const restingCount = ibisMs.filter((x) => x >= 680 && x <= 1400).length;
    if (fastCount / ibisMs.length >= 0.15 && restingCount / ibisMs.length >= 0.15) {
      unreliable = true;
      reasons.push('Unstable rhythm / rhythmic finger motion detected — hold finger completely still.');
    }
  }

  if (templateSqi < 0.62) {
    unreliable = true;
    reasons.push(`Pulse waveform shape was inconsistent (SQI ${(templateSqi * 100).toFixed(0)}%). Rest finger gently and stay still.`);
  } else if (templateSqi < 0.72) {
    borderline = true;
    reasons.push(`Moderate waveform noise (SQI ${(templateSqi * 100).toFixed(0)}%).`);
  }

  if (Number.isFinite(perfusionPct)) {
    if (perfusionPct < 0.12) {
      unreliable = true;
      reasons.push(`Blood pulse too weak (Perfusion ${perfusionPct.toFixed(2)}%). Press much more lightly or warm your hand.`);
    } else if (perfusionPct > 22) {
      unreliable = true;
      reasons.push(`Brightness swings are too large for a real pulse (Perfusion ${perfusionPct.toFixed(1)}%). Hold still and block room light.`);
    } else if (perfusionPct < 0.22) {
      borderline = true;
      reasons.push(`Low blood perfusion (${perfusionPct.toFixed(2)}%) — try lighter finger pressure.`);
    }
  }

  if (Number.isFinite(snr)) {
    if (snr < 2.0) {
      unreliable = true;
      reasons.push(`Signal-to-noise ratio too low (SNR ${snr.toFixed(1)}). Hold still and cover both lens & flash.`);
    } else if (snr < 4.5) {
      borderline = true;
      reasons.push(`Moderate signal noise (SNR ${snr.toFixed(1)}) — try slightly better lens/flash coverage for tighter accuracy.`);
    }
  }

  if (effectiveFps < 18) {
    unreliable = true;
    reasons.push(`Camera frame rate was too low (${effectiveFps.toFixed(1)} fps). Close background apps and retry.`);
  } else if (effectiveFps < 22) {
    borderline = true;
    reasons.push(`Camera frame rate dipped slightly (${effectiveFps.toFixed(1)} fps).`);
  }

  if (frameDropTimesMs.length > 10) {
    unreliable = true;
    reasons.push(`Camera stuttered repeatedly (${frameDropTimesMs.length} dropped bursts). Close heavy background apps.`);
  } else if (frameDropTimesMs.length > 5) {
    borderline = true;
    reasons.push(`Occasional camera frame drops (${frameDropTimesMs.length} stutters).`);
  }

  if (clipPct > 35) {
    unreliable = true;
    reasons.push(`Flash overexposed the sensor (${clipPct.toFixed(0)}% clipped). Press lighter or shift finger slightly.`);
  } else if (clipPct > 20) {
    borderline = true;
    reasons.push(`Slight flash saturation (${clipPct.toFixed(0)}% clipped) — try pressing lighter.`);
  }

  const status = unreliable ? 'unreliable' : borderline ? 'borderline' : 'reliable';

  return {
    status,
    headlineAllowed: status !== 'unreliable',
    reasons,
    rmssd,
    rmssdMarginMs,
    lnRmssd,
    sdnn,
    pnn50,
    meanHr,
    meanIbi,
    ibisMs,
    flags,
    totalBeats: ibisMs.length,
    cleanBeatCount,
    validPairs,
    artifactCount,
    artifactPct,
    templateSqi,
    effectiveFps,
    clipPct,
    perfusionPct: Number.isFinite(perfusionPct) ? perfusionPct : 0,
    snr: Number.isFinite(snr) ? snr : 0,
    aeStepCount: aeStepTimesMs.length,
    frameDropCount: frameDropTimesMs.length,
    frameJitterMs: Number.isFinite(frameJitterMs) ? frameJitterMs : 0,
    channel,
    durationSec,
  };
}

function localDayKey(tsMs) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Computes a 7-day rolling personal baseline using ln(RMSSD) and Smallest Worthwhile Change (±0.5 SD).
 * Uses only reliable recordings, taking the earliest (morning) reading per calendar day.
 */
export function computeBaseline(history, { nowMs = Date.now(), windowDays = 7, posture = null } = {}) {
  const cutoffMs = nowMs - windowDays * 86400000;
  const byDay = new Map();

  for (const item of history) {
    if (!item || item.status !== 'reliable') continue;
    if (posture && (item.posture || 'sitting') !== posture) continue;
    if (!Number.isFinite(item.timestamp) || item.timestamp < cutoffMs || item.timestamp > nowMs + 60000) {
      continue;
    }
    if (!Number.isFinite(item.rmssd) || item.rmssd <= 0) continue;

    const key = localDayKey(item.timestamp);
    const existing = byDay.get(key);
    if (!existing || item.timestamp < existing.timestamp) {
      byDay.set(key, item);
    }
  }

  const daily = Array.from(byDay.values()).sort((a, b) => a.timestamp - b.timestamp);
  const daysCount = daily.length;
  if (daysCount < 3) {
    return {
      ready: false,
      daysCount,
      daysNeeded: 3 - daysCount,
      meanLn: null,
      sdLn: null,
      meanRmssd: null,
      lowRmssd: null,
      highRmssd: null,
      daily,
      classify: () => 'calibrating',
    };
  }

  const lns = daily.map((d) => (Number.isFinite(d.lnRmssd) ? d.lnRmssd : Math.log(d.rmssd)));
  const meanLn = lns.reduce((a, b) => a + b, 0) / lns.length;
  const varLn = lns.reduce((acc, x) => acc + (x - meanLn) ** 2, 0) / (lns.length - 1);
  // Floor SWC band slightly (0.04 ln units ≈ ±4%) so ultra-consistent days don't trigger false alerts
  const sdLn = Math.sqrt(varLn);
  const swc = Math.max(0.04, 0.5 * sdLn);

  const lowLn = meanLn - swc;
  const highLn = meanLn + swc;

  return {
    ready: true,
    daysCount,
    daysNeeded: 0,
    meanLn,
    sdLn,
    swc,
    meanRmssd: Math.exp(meanLn),
    lowRmssd: Math.exp(lowLn),
    highRmssd: Math.exp(highLn),
    daily,
    classify(rmssd) {
      if (!Number.isFinite(rmssd) || rmssd <= 0) return 'calibrating';
      const ln = Math.log(rmssd);
      if (ln < lowLn) return 'below';
      if (ln > highLn) return 'above';
      return 'normal';
    },
  };
}
