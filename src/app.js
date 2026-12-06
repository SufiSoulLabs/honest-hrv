import {
  resampleCubicSpline,
  bandpassZeroPhase,
  detectFiducialsTI,
  computeTemplateSQI,
  computeSignalMetrics,
  detectExposureSteps,
  selectBestSpatialBlocks,
  assessLiveWindow,
  toOpticalDensity,
  refineFiducialsMatchedFilter,
  detectFrameDrops,
} from './dsp.js?v=3.9';
import { analyzeSession, computeBaseline } from './hrv.js?v=3.9';
import { startCameraCapture, startSimulatedCapture, listRearCameras } from './camera.js?v=3.9';
import { createStorage, exportSessionsCsv, exportSessionsJson } from './storage.js?v=3.9';
import { drawLiveWaveform, drawTachogram, drawBaselineChart } from './charts.js?v=3.9';

const WARMUP_MS = 5500;
const AE_LOCK_DELAY_MS = 1200;
const PRE_PAD_MS = 2000;
const FINGER_LOSS_ABORT_MS = 1600;
const LIVE_WINDOW_FRAMES = 150;
const BLOCK_COUNT = 16;

const storage = createStorage();
const prefs = storage.getPrefs();

function makeEmptyBlockGrid() {
  return Array.from({ length: BLOCK_COUNT }, () => ({ values: [], clipPcts: [] }));
}

const state = {
  tab: 'measure',
  durationSec: prefs.durationSec,
  posture: prefs.posture,
  selectedCameraId: prefs.cameraId,
  cameras: [],
  controller: null,
  capturePhase: 'idle', // idle | waiting | warmup | recording | result
  activeChannel: 'red',
  activeBlocks: [5, 6, 9, 10],
  aeLockedRequested: false,
  isSimulated: false,
  hw: null,
  // Warmup spatial buffers (16 blocks x R/G) + locked recording trace
  fingerStableSinceMs: null,
  fingerLostSinceMs: null,
  warmupStartMs: null,
  recordStartMs: null,
  warmupTimestamps: [],
  warmupRedBlocks: makeEmptyBlockGrid(),
  warmupGreenBlocks: makeEmptyBlockGrid(),
  timestamps: [],
  signalValues: [],
  signalClips: [],
  liveBuffer: [],
  lastLiveAssessMs: 0,
  liveAssess: { status: 'locked', perfusionPct: 0, snr: 0 },
  liveBpm: null,
  lastBeatFlashMs: 0,
  lastResult: null,
  detailSessionId: null,
};

const $ = (id) => document.getElementById(id);

const els = {
  baselineChip: $('baseline-chip'),
  views: {
    measure: $('view-measure'),
    history: $('view-history'),
    guide: $('view-guide'),
  },
  navBtns: document.querySelectorAll('.nav-btn'),
  durBtns: document.querySelectorAll('[data-duration]'),
  postureBtns: document.querySelectorAll('[data-posture]'),
  stateIdle: $('state-idle'),
  stateCapture: $('state-capture'),
  stateResult: $('state-result'),
  lensRow: $('lens-row'),
  lensSelect: $('lens-select'),
  measureError: $('measure-error'),
  btnStart: $('btn-start'),
  btnStop: $('btn-stop'),
  btnSwitchLens: $('btn-switch-lens'),
  torchWarning: $('torch-warning'),
  video: $('camera-video'),
  contactDot: $('contact-dot'),
  pulseDot: $('pulse-dot'),
  phaseBadge: $('phase-badge'),
  coachText: $('coach-text'),
  liveTimer: $('live-timer'),
  liveBpm: $('live-bpm'),
  liveSignal: $('live-signal'),
  captureProgress: $('capture-progress'),
  canvasLive: $('canvas-live'),
  hwTelemetry: $('hw-telemetry'),
  // Result
  resultStatusBadge: $('result-status-badge'),
  resultTime: $('result-time'),
  resultBaselinePill: $('result-baseline-pill'),
  resultHeadline: $('result-headline'),
  resRmssd: $('res-rmssd'),
  resRmssdCi: $('res-rmssd-ci'),
  resHr: $('res-hr'),
  resultRejected: $('result-rejected'),
  resultReasonsList: $('result-reasons-list'),
  resultCaution: $('result-caution'),
  resultCautionList: $('result-caution-list'),
  resultSecondary: $('result-secondary'),
  resLn: $('res-ln'),
  resSdnn: $('res-sdnn'),
  resPnn50: $('res-pnn50'),
  resBeats: $('res-beats'),
  resSqi: $('res-sqi'),
  resPerfusion: $('res-perfusion'),
  resArtifacts: $('res-artifacts'),
  resDrops: $('res-drops'),
  resCapture: $('res-capture'),
  canvasTachogram: $('canvas-tachogram'),
  resultNoteWrap: $('result-note-wrap'),
  resultNoteInput: $('result-note-input'),
  btnSaveNote: $('btn-save-note'),
  btnMeasureAgain: $('btn-measure-again'),
  btnViewHistory: $('btn-view-history'),
  btnCopyDebug: $('btn-copy-debug'),
  // History
  historyBaselineRange: $('history-baseline-range'),
  historyBaselineDesc: $('history-baseline-desc'),
  canvasBaseline: $('canvas-baseline'),
  btnExportCsv: $('btn-export-csv'),
  btnExportJson: $('btn-export-json'),
  historyEmpty: $('history-empty'),
  historyList: $('history-list'),
  // Guide / Sim
  btnSimClean: $('btn-sim-clean'),
  btnSimNoisy: $('btn-sim-noisy'),
  // Detail dialog
  detailDialog: $('detail-dialog'),
  detailDate: $('detail-date'),
  detRmssd: $('det-rmssd'),
  detHr: $('det-hr'),
  detSdnn: $('det-sdnn'),
  detPnn50: $('det-pnn50'),
  detQuality: $('det-quality'),
  canvasDetailTachogram: $('canvas-detail-tachogram'),
  detailNoteInput: $('detail-note-input'),
  btnDetailSaveNote: $('btn-detail-save-note'),
  btnDetailDelete: $('btn-detail-delete'),
  btnCloseDetail: $('btn-close-detail'),
};

function showMeasurePanel(which) {
  els.stateIdle.classList.toggle('hidden', which !== 'idle');
  els.stateCapture.classList.toggle('hidden', which !== 'capture');
  els.stateResult.classList.toggle('hidden', which !== 'result');
}

function showError(msg) {
  if (!msg) {
    els.measureError.classList.add('hidden');
    els.measureError.textContent = '';
    return;
  }
  els.measureError.textContent = msg;
  els.measureError.classList.remove('hidden');
}

function resetBuffers() {
  state.fingerStableSinceMs = null;
  state.fingerLostSinceMs = null;
  state.warmupStartMs = null;
  state.recordStartMs = null;
  state.aeLockedRequested = false;
  state.activeChannel = 'red';
  state.activeBlocks = [5, 6, 9, 10];
  state.warmupTimestamps = [];
  state.warmupRedBlocks = makeEmptyBlockGrid();
  state.warmupGreenBlocks = makeEmptyBlockGrid();
  state.timestamps = [];
  state.signalValues = [];
  state.signalClips = [];
  state.liveBuffer = [];
  state.lastLiveAssessMs = 0;
  state.liveAssess = { status: 'locked', perfusionPct: 0, snr: 0 };
  state.liveBpm = null;
  state.lastBeatFlashMs = 0;
}

function stopActiveCapture() {
  if (state.controller) {
    state.controller.stop();
    state.controller = null;
  }
  state.capturePhase = 'idle';
  els.torchWarning.classList.add('hidden');
}

function setTab(tab) {
  if (state.capturePhase === 'waiting' || state.capturePhase === 'warmup' || state.capturePhase === 'recording') {
    stopActiveCapture();
    showMeasurePanel('idle');
  }
  state.tab = tab;
  for (const [key, section] of Object.entries(els.views)) {
    section.classList.toggle('active', key === tab);
  }
  els.navBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  if (tab === 'history') renderHistory();
}

function refreshBaselineChip() {
  const sessions = storage.listSessions();
  const base = computeBaseline(sessions, { posture: state.posture });
  const pLabel = state.posture === 'lying' ? 'Lying' : 'Sitting';
  if (!base.ready) {
    els.baselineChip.textContent = `${pLabel}: ${base.daysCount}/3 days`;
    els.baselineChip.className = 'chip chip-muted';
    return base;
  }
  els.baselineChip.textContent = `${pLabel} ${Math.round(base.lowRmssd)}–${Math.round(base.highRmssd)} ms`;
  els.baselineChip.className = 'chip chip-ok';
  return base;
}

function updateTelemetryText() {
  const hw = state.hw;
  if (!hw) return;
  const ts = state.capturePhase === 'recording' ? state.timestamps : state.warmupTimestamps;
  const n = ts.length;
  let fps = hw.reportedFps || 30;
  if (n >= 15) {
    const dt = ts[n - 1] - ts[Math.max(0, n - 30)];
    if (dt > 0) fps = ((Math.min(30, n) - 1) * 1000) / dt;
  }
  const roiTag = state.capturePhase === 'recording' ? `ROI ${state.activeBlocks.length}/16` : 'ROI 4x4';
  const parts = [
    `${fps.toFixed(1)} fps`,
    hw.torchOn ? 'Torch ON' : 'Torch OFF',
    hw.aeLocked ? 'AE Locked' : 'AE Auto',
    `${state.activeChannel.toUpperCase()} · ${roiTag}`,
    hw.usingRvfc ? 'HW Clock' : 'RAF Clock',
  ];
  els.hwTelemetry.textContent = parts.join(' · ');
  els.torchWarning.classList.toggle('hidden', Boolean(hw.torchOn || state.isSimulated));
}

function populateCameraSelector(cameras) {
  state.cameras = cameras;
  if (cameras.length <= 1) {
    els.lensRow.classList.add('hidden');
    els.btnSwitchLens.classList.add('hidden');
    return;
  }
  els.lensSelect.innerHTML = '';
  cameras.forEach((cam, idx) => {
    const opt = document.createElement('option');
    opt.value = cam.deviceId;
    opt.textContent = cam.label || `Rear lens ${idx + 1}`;
    if (cam.deviceId === state.selectedCameraId) opt.selected = true;
    els.lensSelect.appendChild(opt);
  });
  els.lensRow.classList.remove('hidden');
  els.btnSwitchLens.classList.remove('hidden');
}

function averageSelectedBlocks(frame, channel, indices) {
  const vals = channel === 'green' ? frame.blockGreen : frame.blockRed;
  const clips = channel === 'green' ? frame.blockGreenClip : frame.blockRedClip;
  if (!vals || !indices || indices.length === 0) {
    return {
      value: channel === 'green' ? frame.green : frame.red,
      clipPct: channel === 'green' ? frame.greenClipPct : frame.redClipPct,
    };
  }
  let vSum = 0;
  let cSum = 0;
  for (const idx of indices) {
    vSum += vals[idx];
    cSum += clips[idx];
  }
  return { value: vSum / indices.length, clipPct: cSum / indices.length };
}

function flashPulseDot() {
  els.pulseDot.classList.add('beat');
  setTimeout(() => els.pulseDot.classList.remove('beat'), 140);
}

function estimateLiveBpm() {
  const n = state.timestamps.length;
  if (n < 75) return null;
  const startIdx = Math.max(0, n - 180);
  const ts = state.timestamps.slice(startIdx);
  const vals = state.signalValues.slice(startIdx);
  const uniform = resampleCubicSpline(ts, vals, 100);
  if (uniform.values.length < 250) return null;
  const filtered = bandpassZeroPhase(uniform.values, 100, 0.5, 4.0);
  const { fiducialTimesMs } = detectFiducialsTI(filtered, 100, uniform.startMs);
  if (fiducialTimesMs.length < 3) return null;

  const latestBeat = fiducialTimesMs[fiducialTimesMs.length - 1];
  if (latestBeat > state.lastBeatFlashMs + 250) {
    state.lastBeatFlashMs = latestBeat;
    flashPulseDot();
  }

  const ibis = [];
  for (let i = 1; i < fiducialTimesMs.length; i++) {
    const d = fiducialTimesMs[i] - fiducialTimesMs[i - 1];
    if (d >= 350 && d <= 1600) ibis.push(d);
  }
  if (ibis.length < 2) return null;
  ibis.sort((a, b) => a - b);
  return Math.round(60000 / ibis[ibis.length >> 1]);
}

function finishRecording() {
  const recordStartMs = state.recordStartMs;
  const timestamps = state.timestamps;
  const values = state.signalValues;
  const clips = state.signalClips;
  const channel = state.activeChannel;
  const durationSec = state.durationSec;
  const posture = state.posture;

  const hwSnapshot = state.hw ? { torchOn: state.hw.torchOn, aeLocked: state.hw.aeLocked } : null;
  stopActiveCapture();

  // Keep up to PRE_PAD_MS of warm-up lead-in so zero-phase filtering has clean steady state at beat 1
  let sliceStart = 0;
  for (let i = 0; i < timestamps.length; i++) {
    if (timestamps[i] >= recordStartMs - PRE_PAD_MS) {
      sliceStart = i;
      break;
    }
  }
  let recStartIdx = 0;
  for (let i = 0; i < timestamps.length; i++) {
    if (timestamps[i] >= recordStartMs) {
      recStartIdx = i;
      break;
    }
  }

  const tsSlice = timestamps.slice(sliceStart);
  const valSlice = values.slice(sliceStart);
  const recTs = timestamps.slice(recStartIdx);
  const recVals = values.slice(recStartIdx);
  const recClips = clips.slice(recStartIdx);

  const recFrames = recTs.length;
  const recSpanMs = recFrames > 1 ? recTs[recFrames - 1] - recTs[0] : 1;
  const effectiveFps = recFrames > 1 ? ((recFrames - 1) * 1000) / recSpanMs : 0;
  const clipPct = recClips.length > 0 ? recClips.reduce((a, b) => a + b, 0) / recClips.length : 0;

  // Perfusion Index, SNR, Auto-Exposure steps, and camera frame-drop stutters over active window
  const { perfusionPct, snr } = computeSignalMetrics(recTs, recVals);
  const aeStepTimesMs = detectExposureSteps(recTs, recVals);
  const { dropTimesMs: frameDropTimesMs, jitterMs: frameJitterMs } = detectFrameDrops(recTs, 110);

  // Beer-Lambert optical density (-ln I) cancels multiplicative gain drift & is positive-systolic
  const odSlice = toOpticalDensity(valSlice);
  const uniform = resampleCubicSpline(tsSlice, odSlice, 250);
  const filtered = bandpassZeroPhase(uniform.values, 250, 0.5, 4.5);
  const { fiducialTimesMs: tiFiducials } = detectFiducialsTI(filtered, 250, uniform.startMs, {
    invert: false,
  });
  const refinedFiducials = refineFiducialsMatchedFilter(filtered, tiFiducials, 250, uniform.startMs, {
    invert: false,
  });

  const endCutMs = timestamps[timestamps.length - 1] - 250;
  const activeFiducials = refinedFiducials.filter((t) => t >= recordStartMs && t <= endCutMs);
  const { beatCorrelations, medianCorrelation } = computeTemplateSQI(
    filtered,
    activeFiducials,
    250,
    uniform.startMs,
    { invert: false }
  );

  const analysis = analyzeSession({
    fiducialTimesMs: activeFiducials,
    beatCorrelations,
    templateSqi: medianCorrelation,
    effectiveFps,
    clipPct,
    perfusionPct,
    snr,
    aeStepTimesMs,
    frameDropTimesMs,
    frameJitterMs,
    channel,
    durationSec,
  });

  const sessionRecord = {
    id: `${Date.now()}-${Math.floor(Math.random() * 1e5)}`,
    timestamp: Date.now(),
    posture,
    torchOn: hwSnapshot?.torchOn ?? null,
    aeLocked: hwSnapshot?.aeLocked ?? null,
    ...analysis,
    simulated: state.isSimulated,
    note: state.isSimulated ? 'Simulated self-test' : '',
  };

  // Persist real reliable & borderline readings only (never pollute personal baseline with simulated tests)
  if (sessionRecord.status !== 'unreliable' && !state.isSimulated) {
    storage.saveSession(sessionRecord);
  }

  state.lastResult = sessionRecord;
  state.capturePhase = 'result';
  renderResult(sessionRecord);
  showMeasurePanel('result');
  refreshBaselineChip();
}

function handleFrame(frame) {
  const t = frame.timestampMs;

  if (state.capturePhase === 'waiting') {
    els.contactDot.classList.toggle('on', frame.fingerPresent);
    if (frame.fingerPresent) {
      if (state.fingerStableSinceMs === null) state.fingerStableSinceMs = t;
      state.liveBuffer.push(frame.red);
      if (state.liveBuffer.length > LIVE_WINDOW_FRAMES) state.liveBuffer.shift();
      drawLiveWaveform(els.canvasLive, state.liveBuffer, 'warmup');

      if (t - state.fingerStableSinceMs >= 500) {
        state.capturePhase = 'warmup';
        state.warmupStartMs = t;
        state.warmupTimestamps = [];
        state.warmupRedBlocks = makeEmptyBlockGrid();
        state.warmupGreenBlocks = makeEmptyBlockGrid();
        els.phaseBadge.textContent = 'Warming up (5s)';
        els.phaseBadge.className = 'badge badge-info';
        els.coachText.textContent = 'Hold still — locking exposure & best capillary zone…';
      }
    } else {
      state.fingerStableSinceMs = null;
      els.phaseBadge.textContent = 'Waiting for finger';
      els.phaseBadge.className = 'badge badge-warn';
      els.coachText.textContent = 'Cover BOTH rear camera lens and flash lightly with your fingertip.';
      els.liveSignal.textContent = 'No contact';
      drawLiveWaveform(els.canvasLive, [], 'poor');
    }
    return;
  }

  // Handle finger loss during warmup or recording
  els.contactDot.classList.toggle('on', frame.fingerPresent);
  if (!frame.fingerPresent) {
    if (state.fingerLostSinceMs === null) state.fingerLostSinceMs = t;
    els.liveSignal.textContent = 'Lost';
    els.coachText.textContent = 'Finger lifted — cover both lens and flash lightly.';
    drawLiveWaveform(els.canvasLive, state.liveBuffer, 'poor');
    if (t - state.fingerLostSinceMs >= FINGER_LOSS_ABORT_MS) {
      resetBuffers();
      state.capturePhase = 'waiting';
      els.captureProgress.style.width = '0%';
      els.liveTimer.textContent = `${state.durationSec}s`;
      els.liveBpm.innerHTML = '-- <small>BPM</small>';
    }
    return;
  }
  state.fingerLostSinceMs = null;

  if (state.capturePhase === 'warmup') {
    state.warmupTimestamps.push(t);
    for (let b = 0; b < BLOCK_COUNT; b++) {
      state.warmupRedBlocks[b].values.push(frame.blockRed ? frame.blockRed[b] : frame.red);
      state.warmupRedBlocks[b].clipPcts.push(frame.blockRedClip ? frame.blockRedClip[b] : frame.redClipPct);
      state.warmupGreenBlocks[b].values.push(frame.blockGreen ? frame.blockGreen[b] : frame.green);
      state.warmupGreenBlocks[b].clipPcts.push(frame.blockGreenClip ? frame.blockGreenClip[b] : frame.greenClipPct);
    }

    state.liveBuffer.push(frame.red);
    if (state.liveBuffer.length > LIVE_WINDOW_FRAMES) state.liveBuffer.shift();

    const elapsed = t - state.warmupStartMs;
    const remSec = Math.max(0, Math.ceil((WARMUP_MS - elapsed) / 1000));
    els.liveTimer.textContent = `W${remSec}s`;
    els.liveSignal.textContent = frame.bothSaturated ? 'Press lighter' : 'Stabilizing';
    els.captureProgress.style.width = `${Math.min(100, (elapsed / WARMUP_MS) * 100)}%`;
    drawLiveWaveform(els.canvasLive, state.liveBuffer, frame.bothSaturated ? 'caution' : 'warmup');

    if (!state.aeLockedRequested && elapsed >= AE_LOCK_DELAY_MS) {
      state.aeLockedRequested = true;
      state.controller?.lockExposureNow();
    }

    if (elapsed >= WARMUP_MS) {
      // Score only the post-AE-lock tail (~4.1s) so pre-lock exposure ramps never spoof channel SNR
      const aeCutMs = state.warmupStartMs + AE_LOCK_DELAY_MS + 200;
      const postLockIdx = state.warmupTimestamps.findIndex((wt) => wt >= aeCutMs);
      const useSlice = postLockIdx > 0 && state.warmupTimestamps.length - postLockIdx >= 75;
      const scoreTs = useSlice ? state.warmupTimestamps.slice(postLockIdx) : state.warmupTimestamps;
      const sliceGrid = (grid) =>
        useSlice
          ? grid.map((b) => ({ values: b.values.slice(postLockIdx), clipPcts: b.clipPcts.slice(postLockIdx) }))
          : grid;

      // Lock the top non-saturated highest-SNR spatial blocks + channel for the entire recording
      let pick = selectBestSpatialBlocks(
        scoreTs,
        sliceGrid(state.warmupRedBlocks),
        sliceGrid(state.warmupGreenBlocks),
        8
      );
      if (useSlice && (pick.redScore ?? 0) <= 0 && (pick.greenScore ?? 0) <= 0) {
        pick = selectBestSpatialBlocks(
          state.warmupTimestamps,
          state.warmupRedBlocks,
          state.warmupGreenBlocks,
          8
        );
      }
      state.activeChannel = pick.channel;
      state.activeBlocks = pick.blockIndices;
      state.channelScores = {
        red: +(pick.redScore ?? 0).toFixed(2),
        green: +(pick.greenScore ?? 0).toFixed(2),
        redDc: Math.round(pick.redDc ?? 0),
        greenDc: Math.round(pick.greenDc ?? 0),
        roiBlocks: pick.blockIndices.length,
      };

      // Seed the recording buffer with the last PRE_PAD_MS of warm-up using the exact locked spatial mask
      const srcGrid = pick.channel === 'green' ? state.warmupGreenBlocks : state.warmupRedBlocks;
      state.timestamps = [];
      state.signalValues = [];
      state.signalClips = [];
      for (let i = 0; i < state.warmupTimestamps.length; i++) {
        if (state.warmupTimestamps[i] < t - PRE_PAD_MS) continue;
        let vSum = 0;
        let cSum = 0;
        for (const bIdx of pick.blockIndices) {
          vSum += srcGrid[bIdx].values[i];
          cSum += srcGrid[bIdx].clipPcts[i];
        }
        state.timestamps.push(state.warmupTimestamps[i]);
        state.signalValues.push(vSum / pick.blockIndices.length);
        state.signalClips.push(cSum / pick.blockIndices.length);
      }

      state.liveBuffer = state.signalValues.slice(-LIVE_WINDOW_FRAMES);
      state.capturePhase = 'recording';
      state.recordStartMs = t;
      els.phaseBadge.textContent = 'Recording';
      els.phaseBadge.className = 'badge badge-ok';
      els.coachText.textContent = 'Signal locked — stay still and breathe naturally.';
    }
    updateTelemetryText();
    return;
  }

  if (state.capturePhase === 'recording') {
    const sample = averageSelectedBlocks(frame, state.activeChannel, state.activeBlocks);
    state.timestamps.push(t);
    state.signalValues.push(sample.value);
    state.signalClips.push(sample.clipPct);

    state.liveBuffer.push(sample.value);
    if (state.liveBuffer.length > LIVE_WINDOW_FRAMES) state.liveBuffer.shift();

    const elapsed = t - state.recordStartMs;
    const targetMs = state.durationSec * 1000;
    const remSec = Math.max(0, Math.ceil((targetMs - elapsed) / 1000));
    els.liveTimer.textContent = `${remSec}s`;
    els.captureProgress.style.width = `${Math.min(100, (elapsed / targetMs) * 100)}%`;

    // Real-time motion, perfusion, and BPM check every ~750 ms
    if (t - state.lastLiveAssessMs >= 750) {
      state.lastLiveAssessMs = t;
      const winStart = Math.max(0, state.timestamps.length - 105);
      state.liveAssess = assessLiveWindow(
        state.timestamps.slice(winStart),
        state.signalValues.slice(winStart),
        sample.clipPct
      );
      const bpm = estimateLiveBpm();
      if (bpm) {
        state.liveBpm = bpm;
        els.liveBpm.innerHTML = `${bpm} <small>BPM</small>`;
      }
      updateTelemetryText();
    }

    let waveQuality = 'locked';
    if (frame.bothSaturated || state.liveAssess.status === 'saturated') {
      waveQuality = 'caution';
      els.liveSignal.textContent = 'Too bright';
      els.coachText.textContent = 'Slightly bright — lighten fingertip pressure slightly.';
    } else if (state.liveAssess.status === 'motion') {
      waveQuality = 'poor';
      els.liveSignal.textContent = 'Motion';
      els.coachText.textContent = 'Finger movement detected — hold completely still.';
    } else if (state.liveAssess.status === 'low_perfusion') {
      waveQuality = 'caution';
      els.liveSignal.textContent = 'Weak pulse';
      els.coachText.textContent = 'Blood flow looks squeezed — press much more lightly.';
    } else {
      waveQuality = 'locked';
      els.liveSignal.textContent = 'Locked';
      els.coachText.textContent = 'Signal locked — stay still and breathe naturally.';
    }

    drawLiveWaveform(els.canvasLive, state.liveBuffer, waveQuality);

    if (elapsed >= targetMs) {
      finishRecording();
    }
  }
}

async function beginCapture({ simulatedMode = null } = {}) {
  showError('');
  stopActiveCapture();
  resetBuffers();
  state.isSimulated = Boolean(simulatedMode);
  state.capturePhase = 'waiting';
  els.liveTimer.textContent = `${state.durationSec}s`;
  els.liveBpm.innerHTML = '-- <small>BPM</small>';
  els.liveSignal.textContent = 'Checking';
  els.captureProgress.style.width = '0%';
  els.phaseBadge.textContent = simulatedMode ? 'Running self-test' : 'Starting camera';
  els.phaseBadge.className = 'badge badge-info';
  els.coachText.textContent = simulatedMode
    ? 'Streaming synthetic 30 fps 4×4 PPG through the full DSP pipeline…'
    : 'Cover BOTH rear camera lens and flash lightly with your fingertip.';
  showMeasurePanel('capture');

  try {
    if (simulatedMode) {
      els.btnSwitchLens.classList.add('hidden');
      state.controller = startSimulatedCapture({
        mode: simulatedMode,
        durationSec: state.durationSec,
        speedup: 14,
        onFrame: handleFrame,
        onHardwareUpdate: (hw) => {
          state.hw = hw;
          updateTelemetryText();
        },
      });
      return;
    }

    state.controller = await startCameraCapture({
      videoEl: els.video,
      deviceId: state.selectedCameraId,
      onFrame: handleFrame,
      onHardwareUpdate: (hw) => {
        state.hw = hw;
        if (hw.fellBackFromStaleDevice) {
          state.selectedCameraId = hw.deviceId || '';
          storage.savePrefs({ cameraId: state.selectedCameraId });
        } else if (hw.deviceId) {
          state.selectedCameraId = hw.deviceId;
          storage.savePrefs({ cameraId: hw.deviceId });
        }
        updateTelemetryText();
      },
      onError: (err) => {
        stopActiveCapture();
        showMeasurePanel('idle');
        showError(err.message);
      },
    });

    const cameras = await listRearCameras();
    populateCameraSelector(cameras);
  } catch (err) {
    stopActiveCapture();
    showMeasurePanel('idle');
    showError(err?.message || 'Could not start rear camera. Check Chrome camera permission and HTTPS.');
  }
}

function renderResult(rec) {
  const base = computeBaseline(storage.listSessions(), { posture: rec.posture || state.posture });
  const postureLabel = rec.posture === 'lying' ? 'Lying' : 'Sitting';
  els.resultTime.textContent = `${new Date(rec.timestamp).toLocaleString()} · ${postureLabel}`;

  if (rec.status === 'reliable') {
    els.resultStatusBadge.textContent = 'Reliable Reading';
    els.resultStatusBadge.className = 'badge badge-ok';
  } else if (rec.status === 'borderline') {
    els.resultStatusBadge.textContent = 'Borderline Quality';
    els.resultStatusBadge.className = 'badge badge-warn';
  } else {
    els.resultStatusBadge.textContent = 'Unreliable — Rejected';
    els.resultStatusBadge.className = 'badge badge-error';
  }

  if (rec.simulated) {
    els.resultBaselinePill.textContent = 'Simulated · Not saved';
    els.resultBaselinePill.className = 'chip chip-muted';
  } else if (!rec.headlineAllowed) {
    els.resultBaselinePill.textContent = 'Not saved';
    els.resultBaselinePill.className = 'chip chip-error';
  } else if (rec.status === 'borderline') {
    els.resultBaselinePill.textContent = 'Excluded from baseline';
    els.resultBaselinePill.className = 'chip chip-warn';
  } else if (!base.ready) {
    els.resultBaselinePill.textContent = `Baseline ${base.daysCount}/3 days`;
    els.resultBaselinePill.className = 'chip chip-muted';
  } else {
    const band = base.classify(rec.rmssd);
    if (band === 'normal') {
      els.resultBaselinePill.textContent = 'Within your normal range';
      els.resultBaselinePill.className = 'chip chip-ok';
    } else if (band === 'above') {
      els.resultBaselinePill.textContent = 'Above your normal range';
      els.resultBaselinePill.className = 'chip chip-ok';
    } else {
      els.resultBaselinePill.textContent = 'Below your normal range';
      els.resultBaselinePill.className = 'chip chip-warn';
    }
  }

  els.resultHeadline.classList.toggle('hidden', !rec.headlineAllowed);
  els.resultSecondary.classList.toggle('hidden', !rec.headlineAllowed);
  els.resultNoteWrap.classList.toggle('hidden', !rec.headlineAllowed || Boolean(rec.simulated));
  els.resultRejected.classList.toggle('hidden', rec.headlineAllowed);
  els.resultCaution.classList.toggle('hidden', rec.status !== 'borderline');

  if (rec.headlineAllowed) {
    els.resRmssd.textContent = rec.rmssd.toFixed(1);
    els.resRmssdCi.textContent =
      rec.rmssdMarginMs > 0 ? `±${rec.rmssdMarginMs.toFixed(1)} ms (90% CI)` : '';
    els.resHr.textContent = rec.meanHr.toFixed(1);
    els.resLn.textContent = rec.lnRmssd.toFixed(2);
    els.resSdnn.textContent = `${rec.sdnn.toFixed(1)} ms`;
    els.resPnn50.textContent = `${rec.pnn50.toFixed(0)}%`;
    els.resBeats.textContent = `${rec.cleanBeatCount}/${rec.totalBeats}`;
    els.resultNoteInput.value = rec.note || '';
  } else {
    els.resRmssdCi.textContent = '';
    els.resultReasonsList.innerHTML = '';
    for (const reason of rec.reasons) {
      const li = document.createElement('li');
      li.textContent = reason;
      els.resultReasonsList.appendChild(li);
    }
  }

  if (rec.status === 'borderline') {
    els.resultCautionList.innerHTML = '';
    for (const reason of rec.reasons) {
      const li = document.createElement('li');
      li.textContent = reason;
      els.resultCautionList.appendChild(li);
    }
  }

  els.resSqi.textContent = `${(rec.templateSqi * 100).toFixed(0)}%`;
  els.resPerfusion.textContent = `${rec.perfusionPct.toFixed(2)}% · SNR ${rec.snr.toFixed(1)}`;
  els.resArtifacts.textContent = `${rec.artifactPct.toFixed(1)}% (${rec.artifactCount})`;
  els.resDrops.textContent = `${rec.frameDropCount ?? 0} drops · ±${(rec.frameJitterMs ?? 0).toFixed(1)} ms`;
  const torchTag = rec.torchOn === true ? ' · Torch ON' : rec.torchOn === false ? ' · Torch OFF' : '';
  els.resCapture.textContent = `${rec.effectiveFps.toFixed(1)} fps · ${rec.channel.toUpperCase()}${torchTag}`;

  requestAnimationFrame(() => {
    drawTachogram(els.canvasTachogram, rec.ibisMs, rec.flags);
  });
}

function renderHistory() {
  const sessions = storage.listSessions();
  const base = refreshBaselineChip();
  const pLabel = state.posture === 'lying' ? 'Lying' : 'Sitting';

  if (base.ready) {
    els.historyBaselineRange.textContent = `${Math.round(base.lowRmssd)}–${Math.round(base.highRmssd)} ms`;
    els.historyBaselineDesc.textContent = `7-day ${pLabel} normal range from ${base.daysCount} reliable days (mean ${base.meanRmssd.toFixed(1)} ms, ±0.5 SD on lnRMSSD).`;
  } else {
    els.historyBaselineRange.textContent = `${base.daysCount}/3 days`;
    els.historyBaselineDesc.textContent = `Complete ${base.daysNeeded} more reliable ${pLabel.toLowerCase()} day${base.daysNeeded === 1 ? '' : 's'} within 7 days to unlock your personal normal range.`;
  }

  requestAnimationFrame(() => {
    drawBaselineChart(els.canvasBaseline, sessions, base);
  });

  els.historyEmpty.classList.toggle('hidden', sessions.length > 0);
  els.historyList.innerHTML = '';

  for (const s of sessions) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history-item';

    const left = document.createElement('div');
    left.className = 'history-left';
    const dt = document.createElement('strong');
    dt.textContent = new Date(s.timestamp).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    const sub = document.createElement('span');
    sub.className = 'history-note';
    const postureTag = s.posture === 'lying' ? 'Lying' : 'Sitting';
    sub.textContent = s.note || `${postureTag} · SQI ${(s.templateSqi * 100).toFixed(0)}% · PI ${s.perfusionPct.toFixed(1)}%`;
    left.append(dt, sub);

    const right = document.createElement('div');
    right.className = 'history-right mono';
    const val = document.createElement('div');
    val.innerHTML = `<strong>${s.rmssd.toFixed(1)} ms</strong>`;
    const hr = document.createElement('div');
    hr.className = 'meta-text';
    hr.textContent = `${s.meanHr.toFixed(0)} BPM`;
    right.append(val, hr);

    btn.append(left, right);
    btn.addEventListener('click', () => openDetail(s.id));
    li.appendChild(btn);
    els.historyList.appendChild(li);
  }
}

function openDetail(id) {
  const s = storage.listSessions().find((x) => x.id === id);
  if (!s) return;
  state.detailSessionId = id;
  const postureLabel = s.posture === 'lying' ? 'Lying' : 'Sitting';
  els.detailDate.textContent = `${new Date(s.timestamp).toLocaleString()} · ${postureLabel}`;
  els.detRmssd.textContent = `${s.rmssd.toFixed(1)} ms`;
  els.detHr.textContent = `${s.meanHr.toFixed(1)} BPM`;
  els.detSdnn.textContent = `${s.sdnn.toFixed(1)} ms`;
  els.detPnn50.textContent = `${s.pnn50.toFixed(0)}%`;
  els.detQuality.textContent = `${s.status.toUpperCase()} · SQI ${(s.templateSqi * 100).toFixed(0)}% · PI ${s.perfusionPct.toFixed(2)}% · SNR ${s.snr.toFixed(1)} · Artifacts ${s.artifactPct.toFixed(1)}%`;
  els.detailNoteInput.value = s.note || '';
  els.detailDialog.showModal();
  requestAnimationFrame(() => {
    drawTachogram(els.canvasDetailTachogram, s.ibisMs, s.flags);
  });
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Event bindings
els.navBtns.forEach((btn) => {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
});

els.durBtns.forEach((btn) => {
  const dur = Number(btn.dataset.duration);
  btn.classList.toggle('active', dur === state.durationSec);
  btn.addEventListener('click', () => {
    state.durationSec = dur;
    storage.savePrefs({ durationSec: dur });
    els.durBtns.forEach((b) => b.classList.toggle('active', Number(b.dataset.duration) === dur));
  });
});

els.postureBtns.forEach((btn) => {
  const p = btn.dataset.posture;
  btn.classList.toggle('active', p === state.posture);
  btn.addEventListener('click', () => {
    state.posture = p;
    storage.savePrefs({ posture: p });
    els.postureBtns.forEach((b) => b.classList.toggle('active', b.dataset.posture === p));
    refreshBaselineChip();
  });
});

els.lensSelect.addEventListener('change', () => {
  state.selectedCameraId = els.lensSelect.value;
  storage.savePrefs({ cameraId: state.selectedCameraId });
});

els.btnSwitchLens.addEventListener('click', () => {
  if (state.cameras.length < 2) return;
  const idx = state.cameras.findIndex((c) => c.deviceId === state.selectedCameraId);
  const next = state.cameras[(idx + 1) % state.cameras.length];
  state.selectedCameraId = next.deviceId;
  storage.savePrefs({ cameraId: next.deviceId });
  els.lensSelect.value = next.deviceId;
  beginCapture();
});

els.btnStart.addEventListener('click', () => beginCapture());
els.btnStop.addEventListener('click', () => {
  stopActiveCapture();
  showMeasurePanel('idle');
});

els.btnMeasureAgain.addEventListener('click', () => showMeasurePanel('idle'));
els.btnViewHistory.addEventListener('click', () => setTab('history'));

els.btnCopyDebug.addEventListener('click', async () => {
  const r = state.lastResult;
  if (!r) return;
  const payload = JSON.stringify({
    v: '3.9',
    status: r.status,
    reasons: r.reasons,
    rmssd: +r.rmssd.toFixed(2),
    meanHr: +r.meanHr.toFixed(1),
    sqi: +(r.templateSqi * 100).toFixed(1),
    pi: +r.perfusionPct.toFixed(2),
    snr: +r.snr.toFixed(1),
    artPct: +r.artifactPct.toFixed(1),
    fps: +r.effectiveFps.toFixed(1),
    jitter: +r.frameJitterMs.toFixed(2),
    drops: r.frameDropCount,
    aeSteps: r.aeStepCount,
    ch: r.channel,
    chScores: state.channelScores || null,
    torch: r.torchOn,
    aeLock: r.aeLocked,
    ibis: r.ibisMs.slice(0, 80).map((x) => Math.round(x)),
    flags: r.flags.slice(0, 80),
  });
  try {
    await navigator.clipboard.writeText(payload);
    els.btnCopyDebug.textContent = 'Copied Debug Telemetry';
  } catch {
    els.btnCopyDebug.textContent = 'Copy Failed (check permissions)';
  }
  setTimeout(() => {
    els.btnCopyDebug.textContent = 'Copy Debug Telemetry';
  }, 1600);
});

els.btnSaveNote.addEventListener('click', () => {
  if (!state.lastResult || state.lastResult.simulated) return;
  storage.updateSessionNote(state.lastResult.id, els.resultNoteInput.value.trim());
  els.btnSaveNote.textContent = 'Saved';
  setTimeout(() => {
    els.btnSaveNote.textContent = 'Save';
  }, 1200);
});

els.btnExportCsv.addEventListener('click', () => {
  const sessions = storage.listSessions();
  if (sessions.length === 0) return;
  downloadFile(`honest-hrv-${new Date().toISOString().slice(0, 10)}.csv`, exportSessionsCsv(sessions), 'text/csv');
});

els.btnExportJson.addEventListener('click', () => {
  const sessions = storage.listSessions();
  if (sessions.length === 0) return;
  downloadFile(
    `honest-hrv-${new Date().toISOString().slice(0, 10)}.json`,
    exportSessionsJson(sessions),
    'application/json'
  );
});

els.btnSimClean.addEventListener('click', () => {
  setTab('measure');
  beginCapture({ simulatedMode: 'clean' });
});

els.btnSimNoisy.addEventListener('click', () => {
  setTab('measure');
  beginCapture({ simulatedMode: 'noisy' });
});

els.btnCloseDetail.addEventListener('click', () => els.detailDialog.close());

els.btnDetailSaveNote.addEventListener('click', () => {
  if (!state.detailSessionId) return;
  storage.updateSessionNote(state.detailSessionId, els.detailNoteInput.value.trim());
  renderHistory();
  els.detailDialog.close();
});

els.btnDetailDelete.addEventListener('click', () => {
  if (!state.detailSessionId) return;
  storage.deleteSession(state.detailSessionId);
  state.detailSessionId = null;
  els.detailDialog.close();
  renderHistory();
});

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

refreshBaselineChip();
showMeasurePanel('idle');
