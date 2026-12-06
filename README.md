# Honest HRV — Android Camera-PPG Monitor (PWA)

An honest, offline-first, zero-dependency Heart Rate Variability (HRV) monitor built for **Chrome on Android** using only your phone's rear camera and LED flash.

## Why It's Honest & Accurate
- **4×4 Spatial Adaptive ROI (16 blocks):** Locks onto the top 4 highest-SNR, non-saturated capillary blocks across Red and Green during the 5-second warm-up (avoiding off-center flash glare and dark fingertip edges).
- **Beer-Lambert Optical Density (`-ln I`):** Converts multiplicative LED/auto-exposure gain drift into additive low-frequency drift removed by our zero-phase Butterworth bandpass filter (`0.5–4.5 Hz`).
- **250 Hz Cubic Spline + 2-Pass Matched-Filter Beat Timing:** Uses true hardware frame timestamps (`requestVideoFrameCallback`), initial Intersecting Tangent (TI) lock, and 2-pass cross-correlation template alignment for sub-millisecond timing even on weak/noisy 30 fps or 24 fps low-light Android cameras.
- **Strict Fail-Closed Quality Gate:** Classifies artifacts with Lipponen & Tarvainen (2019) adaptive thresholds, Auto-Exposure step masking, camera frame-drop masking, single-cycle pulse asymmetry checks, and physiological Perfusion Index (`0.12%–22%`) + SNR gates. Refuses to display a fake HRV score when a recording is noisy.
- **Transparent Metrics & Local Baseline:** Reports `RMSSD ± 90% CI`, `ln(RMSSD)`, `SDNN`, `pNN50`, `Mean HR`, `Waveform SQI`, `Perfusion/SNR`, `Frame Drops/Jitter`, interactive Beat-to-Beat Tachogram, posture-consistent (`Lying`/`Sitting`) 7-day rolling personal baseline, and CSV/JSON export. 100% on-device—no cloud, no accounts.

## Run on Your Android Phone (GitHub Pages)
Android Chrome requires `https://` to access the rear camera and flash:
1. In your GitHub repo, go to **Settings → Pages → Build and deployment → Source: Deploy from a branch**, select **`main`** and **`/ (root)`**, and click **Save**.
2. Open the `https://<your-username>.github.io/<repo-name>/` URL in **Chrome on Android**.
3. Tap Chrome's menu (`⋮`) → **Add to Home Screen** to install it as a standalone offline app.

## Run Automated Tests Locally
Requires Node.js 22+ (zero npm dependencies):
```bash
node --test tests/*.test.js
```

> **Disclaimer:** For personal wellness and trend tracking only—not a medical device.
