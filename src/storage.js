/**
 * Local-only versioned persistence and CSV/JSON export.
 * Accepts an optional Storage adapter for deterministic unit testing.
 */

const SESSIONS_KEY = 'hrv_monitor_v1_sessions';
const PREFS_KEY = 'hrv_monitor_v1_prefs';
const MAX_SESSIONS = 365;

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Number.isFinite(raw.timestamp)) return null;
  return {
    id: String(raw.id || `${raw.timestamp}-${Math.floor(Math.random() * 1e6)}`),
    timestamp: raw.timestamp,
    status: raw.status === 'reliable' || raw.status === 'borderline' ? raw.status : 'unreliable',
    rmssd: Number.isFinite(raw.rmssd) ? raw.rmssd : 0,
    rmssdMarginMs: Number.isFinite(raw.rmssdMarginMs) ? raw.rmssdMarginMs : 0,
    lnRmssd: Number.isFinite(raw.lnRmssd) ? raw.lnRmssd : 0,
    sdnn: Number.isFinite(raw.sdnn) ? raw.sdnn : 0,
    pnn50: Number.isFinite(raw.pnn50) ? raw.pnn50 : 0,
    meanHr: Number.isFinite(raw.meanHr) ? raw.meanHr : 0,
    cleanBeatCount: Number.isFinite(raw.cleanBeatCount) ? raw.cleanBeatCount : 0,
    artifactPct: Number.isFinite(raw.artifactPct) ? raw.artifactPct : 0,
    templateSqi: Number.isFinite(raw.templateSqi) ? raw.templateSqi : 0,
    effectiveFps: Number.isFinite(raw.effectiveFps) ? raw.effectiveFps : 0,
    clipPct: Number.isFinite(raw.clipPct) ? raw.clipPct : 0,
    perfusionPct: Number.isFinite(raw.perfusionPct) ? raw.perfusionPct : 0,
    snr: Number.isFinite(raw.snr) ? raw.snr : 0,
    aeStepCount: Number.isFinite(raw.aeStepCount) ? raw.aeStepCount : 0,
    frameDropCount: Number.isFinite(raw.frameDropCount) ? raw.frameDropCount : 0,
    frameJitterMs: Number.isFinite(raw.frameJitterMs) ? raw.frameJitterMs : 0,
    posture: raw.posture === 'lying' ? 'lying' : 'sitting',
    channel: raw.channel === 'green' ? 'green' : 'red',
    durationSec: Number.isFinite(raw.durationSec) ? raw.durationSec : 60,
    ibisMs: Array.isArray(raw.ibisMs) ? raw.ibisMs.filter(Number.isFinite).map((v) => Math.round(v * 10) / 10) : [],
    flags: Array.isArray(raw.flags) ? raw.flags.map(String) : [],
    reasons: Array.isArray(raw.reasons) ? raw.reasons.map(String) : [],
    note: typeof raw.note === 'string' ? raw.note.slice(0, 200) : '',
  };
}

export function createStorage(store = globalThis.localStorage) {
  function readAll() {
    if (!store) return [];
    const parsed = safeJsonParse(store.getItem(SESSIONS_KEY), []);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(sanitizeSession)
      .filter(Boolean)
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  function writeAll(list) {
    if (!store) return;
    // Cap history at MAX_SESSIONS to stay comfortably below 5 MB localStorage quota
    const trimmed = list.slice(0, MAX_SESSIONS);
    store.setItem(SESSIONS_KEY, JSON.stringify(trimmed));
  }

  function readPrefs() {
    if (!store) return {};
    const parsed = safeJsonParse(store.getItem(PREFS_KEY), {});
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }

  function writePrefs(next) {
    if (!store) return;
    store.setItem(PREFS_KEY, JSON.stringify(next));
  }

  return {
    listSessions() {
      return readAll();
    },

    saveSession(session) {
      const clean = sanitizeSession(session);
      if (!clean) throw new Error('Invalid HRV session');
      const existing = readAll().filter((s) => s.id !== clean.id);
      existing.unshift(clean);
      existing.sort((a, b) => b.timestamp - a.timestamp);
      writeAll(existing);
      return clean;
    },

    updateSessionNote(id, note) {
      const list = readAll();
      const target = list.find((s) => s.id === id);
      if (!target) return null;
      target.note = String(note ?? '').slice(0, 200);
      writeAll(list);
      return target;
    },

    deleteSession(id) {
      const list = readAll().filter((s) => s.id !== id);
      writeAll(list);
    },

    getPrefs() {
      const p = readPrefs();
      return {
        cameraId: typeof p.cameraId === 'string' ? p.cameraId : '',
        durationSec: p.durationSec === 120 ? 120 : 60,
        posture: p.posture === 'lying' ? 'lying' : 'sitting',
      };
    },

    savePrefs(partial) {
      const next = { ...readPrefs(), ...partial };
      writePrefs(next);
      return next;
    },
  };
}

function csvEscape(val) {
  let str = String(val ?? '');
  if (/^[=+\-@]/.test(str)) str = `'${str}`;
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportSessionsCsv(sessions) {
  const header = [
    'timestamp_iso',
    'status',
    'rmssd_ms',
    'ln_rmssd',
    'sdnn_ms',
    'pnn50_pct',
    'mean_hr_bpm',
    'clean_beats',
    'artifact_pct',
    'template_sqi',
    'effective_fps',
    'clip_pct',
    'channel',
    'duration_sec',
    'posture',
    'perfusion_pct',
    'snr',
    'ae_steps',
    'rmssd_ci90_ms',
    'frame_drops',
    'frame_jitter_ms',
    'note',
  ];

  const rows = [header.join(',')];
  for (const s of sessions) {
    rows.push(
      [
        new Date(s.timestamp).toISOString(),
        s.status,
        s.rmssd.toFixed(2),
        s.lnRmssd.toFixed(4),
        s.sdnn.toFixed(2),
        s.pnn50.toFixed(1),
        s.meanHr.toFixed(1),
        s.cleanBeatCount,
        s.artifactPct.toFixed(1),
        s.templateSqi.toFixed(3),
        s.effectiveFps.toFixed(1),
        s.clipPct.toFixed(1),
        s.channel,
        s.durationSec,
        s.posture ?? 'sitting',
        (s.perfusionPct ?? 0).toFixed(2),
        (s.snr ?? 0).toFixed(1),
        s.aeStepCount ?? 0,
        (s.rmssdMarginMs ?? 0).toFixed(2),
        s.frameDropCount ?? 0,
        (s.frameJitterMs ?? 0).toFixed(2),
        s.note ?? '',
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  return `${rows.join('\n')}\n`;
}

export function exportSessionsJson(sessions) {
  return JSON.stringify(
    {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      sessions,
    },
    null,
    2
  );
}
