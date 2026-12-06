/**
 * Android Chrome rear-camera PPG capture engine (v2):
 * - Stale deviceId OverconstrainedError fallback + multi-lens enumeration
 * - Post-play() OEM-compatible torch activation + delayed AE/AWB lock after finger lands
 * - Hardware frame timestamps via requestVideoFrameCallback
 * - Single-pass 4x4 spatial grid (16 blocks of 16x16 px) non-saturated R & G extraction
 * - Screen Wake Lock + guaranteed cleanup on stop or tab backgrounding
 * - Built-in simulated PPG driver (same 16-block contract) for testing/diagnostics
 */

const ROI_SIZE = 64;
const GRID_DIM = 4;
const BLOCK_COUNT = GRID_DIM * GRID_DIM;
const BLOCK_PX = ROI_SIZE / GRID_DIM; // 16

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Single-pass 4x4 spatial grid ROI extraction (4,096 pixels).
 * Computes per-block non-saturated R/G averages and clip %, plus aggregate finger-contact stats.
 */
function extractRoiGridStats(data) {
  const rSum = new Float64Array(BLOCK_COUNT);
  const rCnt = new Uint16Array(BLOCK_COUNT);
  const rAll = new Float64Array(BLOCK_COUNT);
  const gSum = new Float64Array(BLOCK_COUNT);
  const gCnt = new Uint16Array(BLOCK_COUNT);
  const gAll = new Float64Array(BLOCK_COUNT);
  const rClip = new Uint16Array(BLOCK_COUNT);
  const gClip = new Uint16Array(BLOCK_COUNT);

  let totalRAll = 0;
  let totalRSum = 0;
  let totalRCnt = 0;
  let totalGAll = 0;
  let totalGSum = 0;
  let totalGCnt = 0;
  let totalBAll = 0;
  let totalRClip = 0;
  let totalGClip = 0;
  let totalDark = 0;

  for (let y = 0; y < ROI_SIZE; y++) {
    const by = (y / BLOCK_PX) | 0;
    const rowOffset = y * ROI_SIZE;
    for (let x = 0; x < ROI_SIZE; x++) {
      const bx = (x / BLOCK_PX) | 0;
      const bIdx = by * GRID_DIM + bx;
      const pIdx = (rowOffset + x) * 4;

      const r = data[pIdx];
      const g = data[pIdx + 1];
      const b = data[pIdx + 2];

      rAll[bIdx] += r;
      gAll[bIdx] += g;
      totalRAll += r;
      totalGAll += g;
      totalBAll += b;

      if (r >= 251) {
        rClip[bIdx]++;
        totalRClip++;
      } else if (r >= 5) {
        rSum[bIdx] += r;
        rCnt[bIdx]++;
        totalRSum += r;
        totalRCnt++;
      }

      if (g >= 251) {
        gClip[bIdx]++;
        totalGClip++;
      } else if (g >= 5) {
        gSum[bIdx] += g;
        gCnt[bIdx]++;
        totalGSum += g;
        totalGCnt++;
      }

      if (r < 20) totalDark++;
    }
  }

  const pxPerBlock = BLOCK_PX * BLOCK_PX;
  const blockRed = new Float32Array(BLOCK_COUNT);
  const blockGreen = new Float32Array(BLOCK_COUNT);
  const blockRedClip = new Float32Array(BLOCK_COUNT);
  const blockGreenClip = new Float32Array(BLOCK_COUNT);

  for (let b = 0; b < BLOCK_COUNT; b++) {
    blockRed[b] = rCnt[b] > pxPerBlock * 0.05 ? rSum[b] / rCnt[b] : rAll[b] / pxPerBlock;
    blockGreen[b] = gCnt[b] > pxPerBlock * 0.05 ? gSum[b] / gCnt[b] : gAll[b] / pxPerBlock;
    blockRedClip[b] = (rClip[b] / pxPerBlock) * 100;
    blockGreenClip[b] = (gClip[b] / pxPerBlock) * 100;
  }

  const totalPx = ROI_SIZE * ROI_SIZE;
  const rMeanAll = totalRAll / totalPx;
  const gMeanAll = totalGAll / totalPx;
  const bMeanAll = totalBAll / totalPx;

  const red = totalRCnt > totalPx * 0.05 ? totalRSum / totalRCnt : rMeanAll;
  const green = totalGCnt > totalPx * 0.05 ? totalGSum / totalGCnt : gMeanAll;
  const redClipPct = (totalRClip / totalPx) * 100;
  const greenClipPct = (totalGClip / totalPx) * 100;
  const darkPct = (totalDark / totalPx) * 100;

  // Under a white LED flash, a covered fingertip transmits strong red light and absorbs blue.
  const fingerPresent =
    rMeanAll >= 85 &&
    darkPct < 45 &&
    rMeanAll > bMeanAll * 1.38 &&
    rMeanAll - bMeanAll >= 32;

  const bothSaturated = redClipPct > 45 && greenClipPct > 45;

  return {
    red,
    green,
    redClipPct,
    greenClipPct,
    darkPct,
    rMeanAll,
    fingerPresent,
    bothSaturated,
    blockRed,
    blockGreen,
    blockRedClip,
    blockGreenClip,
  };
}

/**
 * Lists rear-facing cameras available to Chrome Android (call after camera permission is granted).
 */
export async function listRearCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  const videos = devices.filter((d) => d.kind === 'videoinput');
  const rear = videos.filter((d) => !/front|user|selfie/i.test(d.label));
  const chosen = rear.length > 0 ? rear : videos;
  return chosen.map((d, idx) => ({
    deviceId: d.deviceId,
    label: d.label || `Rear camera ${idx + 1}`,
  }));
}

function waitFirstFrame(videoEl, timeoutMs = 200) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    if (typeof videoEl.requestVideoFrameCallback === 'function') {
      try {
        videoEl.requestVideoFrameCallback(() => {
          clearTimeout(timer);
          finish();
        });
      } catch {
        // timeout fallback handles it
      }
    }
  });
}

/**
 * Starts live rear-camera PPG capture on Android Chrome.
 */
export async function startCameraCapture({ videoEl, deviceId = '', onFrame, onHardwareUpdate, onError }) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Camera API unavailable. Open this app in Chrome on Android over HTTPS.');
  }

  const baseConstraints = {
    width: { ideal: 320, max: 640 },
    height: { ideal: 240, max: 480 },
    frameRate: { ideal: 60, min: 24 },
  };

  let stream;
  let fellBackFromStaleDevice = false;

  if (deviceId) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { ...baseConstraints, deviceId: { exact: deviceId } },
        audio: false,
      });
    } catch (err) {
      // Chrome rotates deviceIds across sessions/updates; recover seamlessly instead of failing
      if (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError') {
        fellBackFromStaleDevice = true;
        stream = await navigator.mediaDevices.getUserMedia({
          video: { ...baseConstraints, facingMode: { ideal: 'environment' } },
          audio: false,
        });
      } else {
        throw err;
      }
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { ...baseConstraints, facingMode: { ideal: 'environment' } },
      audio: false,
    });
  }

  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No rear video track found.');
  }

  videoEl.srcObject = stream;
  videoEl.muted = true;
  videoEl.playsInline = true;
  await videoEl.play();
  // Wait for first decoded frame before querying capabilities (required on several Android OEMs for torch)
  await waitFirstFrame(videoEl, 200);

  const hw = {
    torchOn: false,
    torchSupported: false,
    aeLocked: false,
    awbLocked: false,
    afLocked: false,
    usingRvfc: typeof videoEl.requestVideoFrameCallback === 'function',
    reportedFps: track.getSettings?.().frameRate || 30,
    deviceId: track.getSettings?.().deviceId || (fellBackFromStaleDevice ? '' : deviceId),
    label: track.label || 'Rear camera',
    fellBackFromStaleDevice,
  };

  let caps = {};
  try {
    caps = track.getCapabilities ? track.getCapabilities() : {};
  } catch {
    caps = {};
  }

  if (caps.torch) {
    hw.torchSupported = true;
    try {
      await track.applyConstraints({ advanced: [{ torch: true }] });
      hw.torchOn = true;
    } catch {
      hw.torchOn = false;
    }
  }

  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('manual')) {
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'manual' }] });
      hw.afLocked = true;
    } catch {
      hw.afLocked = false;
    }
  }

  // Keep screen awake during measurement
  let wakeLock = null;
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    wakeLock = null;
  }

  const roiCanvas = document.createElement('canvas');
  roiCanvas.width = ROI_SIZE;
  roiCanvas.height = ROI_SIZE;
  const ctx = roiCanvas.getContext('2d', { willReadFrequently: true });

  let stopped = false;
  let rvfcId = null;
  let rafId = null;
  let lastTimestampMs = -Infinity;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rvfcId !== null && typeof videoEl.cancelVideoFrameCallback === 'function') {
      try {
        videoEl.cancelVideoFrameCallback(rvfcId);
      } catch {
        // ignore
      }
    }
    if (rafId !== null) cancelAnimationFrame(rafId);
    document.removeEventListener('visibilitychange', onVisibility);

    if (hw.torchOn) {
      try {
        track.applyConstraints({ advanced: [{ torch: false }] }).catch(() => {});
      } catch {
        // ignore
      }
    }
    stream.getTracks().forEach((t) => t.stop());
    videoEl.srcObject = null;

    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  };

  const onVisibility = () => {
    if (document.hidden && !stopped) {
      stop();
      onError?.(new Error('Recording stopped because the app moved to the background.'));
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  // Lock exposure & white balance AFTER finger has landed and AE has adapted to fingertip luminance
  const lockExposureNow = async () => {
    if (stopped) return hw;
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('manual') && !hw.aeLocked) {
      try {
        await track.applyConstraints({ advanced: [{ exposureMode: 'manual' }] });
        hw.aeLocked = true;
      } catch {
        hw.aeLocked = false;
      }
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('manual') && !hw.awbLocked) {
      try {
        await track.applyConstraints({ advanced: [{ whiteBalanceMode: 'manual' }] });
        hw.awbLocked = true;
      } catch {
        hw.awbLocked = false;
      }
    }
    onHardwareUpdate?.({ ...hw });
    return hw;
  };

  const processCurrentFrame = (timestampMs) => {
    if (stopped) return;
    if (videoEl.readyState < 2 || videoEl.videoWidth === 0) return;
    if (timestampMs <= lastTimestampMs + 1) return;
    lastTimestampMs = timestampMs;

    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const cropW = Math.max(16, Math.floor(vw * 0.65));
    const cropH = Math.max(16, Math.floor(vh * 0.65));
    const sx = Math.floor((vw - cropW) / 2);
    const sy = Math.floor((vh - cropH) / 2);

    ctx.drawImage(videoEl, sx, sy, cropW, cropH, 0, 0, ROI_SIZE, ROI_SIZE);
    const img = ctx.getImageData(0, 0, ROI_SIZE, ROI_SIZE);
    const stats = extractRoiGridStats(img.data);

    onFrame({
      timestampMs,
      ...stats,
    });
  };

  if (hw.usingRvfc) {
    const onVideoFrame = (_now, metadata) => {
      if (stopped) return;
      const ts =
        Number.isFinite(metadata?.mediaTime) && metadata.mediaTime > 0
          ? metadata.mediaTime * 1000
          : Number.isFinite(metadata?.presentationTime)
            ? metadata.presentationTime
            : performance.now();
      processCurrentFrame(ts);
      rvfcId = videoEl.requestVideoFrameCallback(onVideoFrame);
    };
    rvfcId = videoEl.requestVideoFrameCallback(onVideoFrame);
  } else {
    const loop = (now) => {
      if (stopped) return;
      processCurrentFrame(now);
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
  }

  onHardwareUpdate?.({ ...hw });

  return {
    stop,
    lockExposureNow,
    getHardwareInfo: () => ({ ...hw }),
  };
}

/**
 * Simulated 16-block PPG stream matching the exact startCameraCapture contract.
 * Modes: 'clean' (physiological 30fps pulse), 'noisy' (intermittent motion bursts), 'shake' (symmetric vibration).
 */
export function startSimulatedCapture({
  mode = 'clean',
  durationSec = 60,
  speedup = 14,
  onFrame,
  onHardwareUpdate,
}) {
  const hw = {
    torchOn: true,
    torchSupported: true,
    aeLocked: true,
    awbLocked: true,
    afLocked: true,
    usingRvfc: true,
    reportedFps: 30,
    deviceId: 'simulated',
    label: mode === 'noisy' ? 'Simulated motion' : 'Simulated 30 fps pulse',
  };
  onHardwareUpdate?.({ ...hw });

  let s = (mode === 'noisy' ? 99 : 42) >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const totalSimMs = (durationSec + 8) * 1000;
  const beats = [400];
  let bt = 400;
  while (bt < totalSimMs) {
    const rsa = 48 * Math.sin(2 * Math.PI * 0.21 * (bt / 1000));
    const micro = (rand() - 0.5) * 8;
    bt += clamp(900 + rsa + micro, 480, 1400);
    beats.push(bt);
  }

  let simT = 0;
  let beatCursor = 0;
  let stopped = false;

  const pulseShape = (u) => {
    if (u <= 0 || u > 900) return 0;
    const x = u / 55;
    const sys = x * x * Math.exp(2 - x) * 0.65;
    const d = (u - 290) / 70;
    return sys + 0.28 * Math.exp(-0.5 * d * d);
  };

  const framesPerTick = Math.max(1, Math.round((30 * speedup) / 60));
  const timer = setInterval(() => {
    for (let step = 0; step < framesPerTick; step++) {
      if (stopped) return;
      while (beatCursor < beats.length - 1 && beats[beatCursor] < simT - 950) beatCursor++;
      let vol = 0;
      for (let i = beatCursor; i < beats.length; i++) {
        const u = simT - beats[i];
        if (u < 0) break;
        vol += pulseShape(u);
      }
      const drift = 5 * Math.sin(2 * Math.PI * 0.2 * (simT / 1000));
      const noise = (rand() - 0.5) * (mode === 'noisy' ? 5.0 : 0.25);

      let motion = 0;
      if (mode === 'noisy' && ((simT > 12000 && simT < 26000) || (simT > 34000 && simT < 50000))) {
        motion = 20 * Math.sin(2 * Math.PI * 2.6 * (simT / 1000)) + (rand() - 0.5) * 14;
      } else if (mode === 'shake') {
        motion = 14 * Math.sin(2 * Math.PI * 1.9 * (simT / 1000));
        vol = 0;
      }

      const red = clamp(188 - 4.5 * vol + drift + noise + motion, 0, 255);
      const green = clamp(112 - 2.6 * vol + drift * 0.5 + noise * 0.8 + motion * 0.8, 0, 255);

      // Populate realistic 4x4 grid (top row slightly glared near LED, bottom corners dimmer, center crisp)
      const blockRed = new Float32Array(BLOCK_COUNT);
      const blockGreen = new Float32Array(BLOCK_COUNT);
      const blockRedClip = new Float32Array(BLOCK_COUNT);
      const blockGreenClip = new Float32Array(BLOCK_COUNT);
      for (let b = 0; b < BLOCK_COUNT; b++) {
        if (b < 4) {
          blockRed[b] = clamp(red + 68, 0, 255);
          blockGreen[b] = clamp(green + 30, 0, 255);
          blockRedClip[b] = 55;
          blockGreenClip[b] = 4;
        } else if (b === 12 || b === 15) {
          blockRed[b] = clamp(red * 0.2, 0, 255);
          blockGreen[b] = clamp(green * 0.2, 0, 255);
          blockRedClip[b] = 0;
          blockGreenClip[b] = 0;
        } else {
          blockRed[b] = red;
          blockGreen[b] = green;
          blockRedClip[b] = 0.4;
          blockGreenClip[b] = 0;
        }
      }

      onFrame({
        timestampMs: simT,
        red,
        green,
        redClipPct: 14,
        greenClipPct: 1,
        darkPct: 0,
        rMeanAll: red,
        fingerPresent: true,
        bothSaturated: false,
        blockRed,
        blockGreen,
        blockRedClip,
        blockGreenClip,
      });

      simT += 33.333 + (rand() - 0.5) * 3.0;
      if (simT > totalSimMs) {
        clearInterval(timer);
        return;
      }
    }
  }, 16);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    lockExposureNow: async () => hw,
    getHardwareInfo: () => ({ ...hw }),
  };
}
