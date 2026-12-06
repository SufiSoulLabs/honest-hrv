/**
 * Zero-dependency HiDPI Canvas renderers for:
 * 1. Live scrolling PPG pulse waveform
 * 2. Beat-to-beat IBI tachogram (highlighting artifact beats honestly)
 * 3. 7-day rolling personal baseline trend with shaded SWC band
 */

function setupCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(120, Math.round(rect.width));
  const h = Math.max(60, Math.round(rect.height));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/**
 * Draws a live scrolling PPG pulse trace (inverted so systolic pulse rises upward).
 */
export function drawLiveWaveform(canvas, samples, quality = 'locked') {
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  // Subtle horizontal reference grid
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = Math.round((h * i) / 4) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  if (!samples || samples.length < 4) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Waiting for fingertip pulse…', w / 2, h / 2 + 4);
    return;
  }

  // Remove rolling mean & scale robustly
  let mean = 0;
  for (let i = 0; i < samples.length; i++) mean += samples[i];
  mean /= samples.length;

  let maxAbs = 0.01;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i] - mean);
    if (a > maxAbs) maxAbs = a;
  }

  const colorMap = {
    locked: '#2dd4bf',
    warmup: '#38bdf8',
    caution: '#f59e0b',
    poor: '#fb7185',
  };
  const stroke = colorMap[quality] || '#2dd4bf';

  const padY = 14;
  const midY = h / 2;
  const ampY = Math.max(10, h / 2 - padY);

  ctx.beginPath();
  for (let i = 0; i < samples.length; i++) {
    const x = (i / (samples.length - 1)) * w;
    // Invert raw optical brightness so arterial pulse goes up
    const norm = -(samples[i] - mean) / (maxAbs * 1.15);
    const y = midY - norm * ampY;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
}

/**
 * Draws the beat-to-beat IBI tachogram, plotting normal beats in teal and flagged artifacts in coral.
 */
export function drawTachogram(canvas, ibisMs, flags = []) {
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  if (!ibisMs || ibisMs.length < 2) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.6)';
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Not enough beats to plot tachogram', w / 2, h / 2 + 4);
    return;
  }

  const pad = { top: 14, right: 12, bottom: 22, left: 42 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  // Compute sane Y-bounds anchored around clean beats so a single 1900 ms glitch doesn't crush the view
  const clean = ibisMs.filter((_, i) => !flags[i] || flags[i] === 'normal');
  const ref = clean.length >= 4 ? clean : ibisMs;
  let minY = Math.min(...ref);
  let maxY = Math.max(...ref);
  const span = Math.max(120, maxY - minY);
  minY = Math.max(250, Math.floor((minY - span * 0.25) / 50) * 50);
  maxY = Math.min(2000, Math.ceil((maxY + span * 0.25) / 50) * 50);

  // Horizontal grid + ms labels
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
  ctx.font = '11px ui-monospace, SFMono-Regular, monospace';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 2; i++) {
    const val = minY + ((maxY - minY) * (2 - i)) / 2;
    const y = pad.top + (plotH * i) / 2;
    ctx.beginPath();
    ctx.moveTo(pad.left, Math.round(y) + 0.5);
    ctx.lineTo(w - pad.right, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillText(`${Math.round(val)}`, pad.left - 6, y + 4);
  }

  const xOf = (i) => pad.left + (i / (ibisMs.length - 1)) * plotW;
  const yOf = (ms) => {
    const clamped = Math.max(minY, Math.min(maxY, ms));
    return pad.top + ((maxY - clamped) / (maxY - minY)) * plotH;
  };

  // Connect consecutive clean beats
  ctx.strokeStyle = '#2dd4bf';
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  let penDown = false;
  for (let i = 0; i < ibisMs.length; i++) {
    const isNormal = !flags[i] || flags[i] === 'normal';
    if (!isNormal) {
      penDown = false;
      continue;
    }
    const x = xOf(i);
    const y = yOf(ibisMs[i]);
    if (!penDown) {
      ctx.moveTo(x, y);
      penDown = true;
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();

  // Plot dots (teal = clean, coral = rejected artifact)
  for (let i = 0; i < ibisMs.length; i++) {
    const isNormal = !flags[i] || flags[i] === 'normal';
    const x = xOf(i);
    const y = yOf(ibisMs[i]);
    ctx.beginPath();
    ctx.arc(x, y, isNormal ? 2.2 : 4, 0, Math.PI * 2);
    ctx.fillStyle = isNormal ? '#5eead4' : '#fb7185';
    ctx.fill();
  }

  // Bottom axis label
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
  ctx.textAlign = 'left';
  ctx.fillText('Beat 1', pad.left, h - 5);
  ctx.textAlign = 'right';
  ctx.fillText(`Beat ${ibisMs.length} (ms)`, w - pad.right, h - 5);
}

/**
 * Draws the trailing reliable RMSSD history with the 7-day rolling SWC normal band shaded.
 */
export function drawBaselineChart(canvas, sessions, baseline) {
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const reliable = sessions
    .filter((s) => s.status === 'reliable' && s.rmssd > 0)
    .slice(0, 14)
    .reverse();

  if (reliable.length === 0) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
    ctx.font = '12px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Complete 3 reliable days to build', w / 2, h / 2 - 4);
    ctx.fillText('your personal HRV baseline', w / 2, h / 2 + 14);
    return;
  }

  const pad = { top: 16, right: 14, bottom: 24, left: 40 };
  const plotW = w - pad.left - pad.right;
  const plotH = h - pad.top - pad.bottom;

  const vals = reliable.map((s) => s.rmssd);
  if (baseline?.ready) {
    vals.push(baseline.lowRmssd, baseline.highRmssd);
  }
  const minY = Math.max(0, Math.floor((Math.min(...vals) * 0.8) / 10) * 10);
  const maxY = Math.max(minY + 30, Math.ceil((Math.max(...vals) * 1.15) / 10) * 10);

  const yOf = (v) => pad.top + ((maxY - v) / (maxY - minY)) * plotH;
  const xOf = (i) =>
    reliable.length === 1 ? pad.left + plotW / 2 : pad.left + (i / (reliable.length - 1)) * plotW;

  // Shaded personal normal band (±0.5 SD on lnRMSSD)
  if (baseline?.ready) {
    const yHigh = yOf(baseline.highRmssd);
    const yLow = yOf(baseline.lowRmssd);
    ctx.fillStyle = 'rgba(45, 212, 191, 0.14)';
    ctx.fillRect(pad.left, yHigh, plotW, Math.max(2, yLow - yHigh));

    ctx.strokeStyle = 'rgba(45, 212, 191, 0.45)';
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    const yMean = yOf(baseline.meanRmssd);
    ctx.beginPath();
    ctx.moveTo(pad.left, yMean);
    ctx.lineTo(w - pad.right, yMean);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Grid & labels
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
  ctx.font = '11px ui-monospace, SFMono-Regular, monospace';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 2; i++) {
    const v = minY + ((maxY - minY) * (2 - i)) / 2;
    const y = pad.top + (plotH * i) / 2;
    ctx.beginPath();
    ctx.moveTo(pad.left, Math.round(y) + 0.5);
    ctx.lineTo(w - pad.right, Math.round(y) + 0.5);
    ctx.stroke();
    ctx.fillText(`${Math.round(v)}`, pad.left - 6, y + 4);
  }

  // Trend line
  if (reliable.length >= 2) {
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    reliable.forEach((s, i) => {
      const x = xOf(i);
      const y = yOf(s.rmssd);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  // Points
  reliable.forEach((s, i) => {
    const x = xOf(i);
    const y = yOf(s.rmssd);
    const band = baseline?.ready ? baseline.classify(s.rmssd) : 'normal';
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = band === 'below' ? '#f59e0b' : band === 'above' ? '#34d399' : '#38bdf8';
    ctx.fill();
  });

  // First & last date labels
  const fmtDate = (ts) =>
    new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
  ctx.textAlign = 'left';
  ctx.fillText(fmtDate(reliable[0].timestamp), pad.left, h - 5);
  if (reliable.length > 1) {
    ctx.textAlign = 'right';
    ctx.fillText(fmtDate(reliable[reliable.length - 1].timestamp), w - pad.right, h - 5);
  }
}
