/**
 * MediaPipe HandLandmarker "Finger Gun" tracking engine.
 *
 * - Aims using mirrored index fingertip mapped from a comfortable central camera box
 *   so players can reach all corners of the range without leaving frame.
 * - Fires on THUMB HAMMER DROP (tapping thumb down toward index knuckle)
 *   and optionally on a sharp upward RECOIL FLICK.
 * - Reloads by holding an OPEN PALM briefly (or pressing R / clicking Reload).
 */

const MEDIAPIPE_ESM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs";
const MEDIAPIPE_WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm";
const HAND_MODEL_URL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export class FingerGunTracker {
  constructor({ videoEl, overlayEl, onAim, onFire, onReloadGesture, onStatus }) {
    this.video = videoEl;
    this.overlay = overlayEl;
    this.ctx = overlayEl.getContext("2d");
    this.onAim = onAim;
    this.onFire = onFire;
    this.onReloadGesture = onReloadGesture;
    this.onStatus = onStatus;

    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this.rafId = null;
    this.lastVideoTime = -1;

    // Smoothed aim state
    this.aimX = 0.5;
    this.aimY = 0.5;
    this.rawPrevX = 0.5;
    this.rawPrevY = 0.5;
    this.hasHand = false;
    this.isGunPose = false;

    // Trigger & hammer hysteresis
    this.thumbBaseline = 0.85;
    this.prevThumbRatio = 0.85;
    this.hammerCocked = true;
    this.lastShotMs = 0;
    this.shotCooldownMs = 190;
    this.flickTriggerEnabled = false;
    this.sensitivity = 1.0;

    // Open-palm reload timer
    this.openPalmSince = 0;
    this.reloadProgress = 0;
    this.reloadCooldownUntil = 0;

    // Diagnostic telemetry for UI
    this.thumbRatio = 0;
    this.flashFrames = 0;
  }

  setFlickTrigger(enabled) {
    this.flickTriggerEnabled = Boolean(enabled);
  }

  setSensitivity(mult) {
    this.sensitivity = clamp(Number(mult) || 1, 0.65, 1.5);
  }

  async start() {
    if (this.running) return true;
    this._status("loading", "Loading webcam & hand tracker…");

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._status("error", "Camera API unavailable in this browser. Using mouse mode.");
      return false;
    }

    try {
      // Request webcam stream first so user gets immediate permission prompt
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
      this.video.srcObject = this.stream;
      await this.video.play();
    } catch (err) {
      this._status("error", `Camera blocked or missing (${err.name || "Error"}). Mouse mode active.`);
      return false;
    }

    // Load MediaPipe HandLandmarker lazily
    if (!this.landmarker) {
      try {
        this._status("loading", "Initializing MediaPipe hand model…");
        const mp = await import(MEDIAPIPE_ESM_URL);
        const vision = await mp.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
        try {
          this.landmarker = await mp.HandLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: HAND_MODEL_URL,
              delegate: "GPU",
            },
            runningMode: "VIDEO",
            numHands: 1,
            minHandDetectionConfidence: 0.5,
            minHandPresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          });
        } catch {
          // Fallback to CPU delegate if WebGL/GPU delegate fails
          this.landmarker = await mp.HandLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: HAND_MODEL_URL,
              delegate: "CPU",
            },
            runningMode: "VIDEO",
            numHands: 1,
            minHandDetectionConfidence: 0.5,
            minHandPresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          });
        }
      } catch (err) {
        console.error("HandLandmarker init failed:", err);
        this.stop();
        this._status("error", "Could not load hand-tracking model (check internet). Mouse mode active.");
        return false;
      }
    }

    this.running = true;
    this.lastVideoTime = -1;
    this._status("active", "Hand tracking live — point index finger, tap thumb to shoot!");
    this._loop();
    return true;
  }

  stop() {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.video.srcObject = null;
    this.hasHand = false;
    this.isGunPose = false;
    this.ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    this._status("off", "Camera tracking off — mouse mode active");
  }

  _status(state, message) {
    if (this.onStatus) this.onStatus(state, message);
  }

  _loop() {
    if (!this.running) return;
    const now = performance.now();

    if (this.video.readyState >= 2 && this.video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = this.video.currentTime;

      if (this.overlay.width !== this.video.videoWidth || this.overlay.height !== this.video.videoHeight) {
        this.overlay.width = this.video.videoWidth || 320;
        this.overlay.height = this.video.videoHeight || 240;
      }

      let results = null;
      try {
        results = this.landmarker.detectForVideo(this.video, now);
      } catch {
        // Ignore transient timestamp glitches
      }

      this._drawClear();
      if (results && results.landmarks && results.landmarks.length > 0) {
        const lm = results.landmarks[0];
        this.hasHand = true;
        this._processHand(lm, now);
        this._drawSkeleton(lm);
      } else {
        this.hasHand = false;
        this.isGunPose = false;
        this.openPalmSince = 0;
        this.reloadProgress = 0;
      }
    }

    if (this.flashFrames > 0) this.flashFrames--;
    this.rafId = requestAnimationFrame(() => this._loop());
  }

  _processHand(lm, now) {
    const wrist = lm[0];
    const thumbTip = lm[4];
    const thumbIP = lm[3];
    const indexMCP = lm[5];
    const indexPIP = lm[6];
    const indexTip = lm[8];
    const middleMCP = lm[9];
    const middlePIP = lm[10];
    const middleTip = lm[12];
    const ringPIP = lm[14];
    const ringTip = lm[16];
    const pinkyPIP = lm[18];
    const pinkyTip = lm[20];

    const palmSize = Math.max(0.05, dist2D(wrist, middleMCP));

    // Check finger extensions (tip farther from wrist than PIP)
    const indexExt = dist2D(wrist, indexTip) > dist2D(wrist, indexPIP) * 1.12;
    const middleExt = dist2D(wrist, middleTip) > dist2D(wrist, middlePIP) * 1.09;
    const ringExt = dist2D(wrist, ringTip) > dist2D(wrist, ringPIP) * 1.07;
    const pinkyExt = dist2D(wrist, pinkyTip) > dist2D(wrist, pinkyPIP) * 1.06;

    // Open palm reload gesture (all 4 fingers clearly extended)
    const isOpenPalm = indexExt && middleExt && ringExt && pinkyExt;
    if (isOpenPalm && now > this.reloadCooldownUntil) {
      if (!this.openPalmSince) this.openPalmSince = now;
      this.reloadProgress = clamp((now - this.openPalmSince) / 420, 0, 1);
      if (this.reloadProgress >= 1) {
        this.openPalmSince = 0;
        this.reloadProgress = 0;
        this.reloadCooldownUntil = now + 1200;
        if (this.onReloadGesture) this.onReloadGesture();
      }
      this.isGunPose = false;
      return;
    } else {
      this.openPalmSince = 0;
      this.reloadProgress = 0;
    }

    // Gun posture: index extended, ring & pinky curled (middle can be curled or slightly relaxed)
    this.isGunPose = indexExt && !ringExt && !pinkyExt;

    // Aim point: use mirrored index tip blended slightly toward index PIP for stability
    const rawX = 1 - (indexTip.x * 0.78 + indexPIP.x * 0.22);
    const rawY = indexTip.y * 0.78 + indexPIP.y * 0.22;

    // Map comfortable inner camera region to full screen range (0..1)
    const marginX = 0.20 / this.sensitivity;
    const marginY = 0.20 / this.sensitivity;
    const mappedX = clamp((rawX - marginX) / (1 - marginX * 2), 0, 1);
    const mappedY = clamp((rawY - marginY) / (1 - marginY * 2), 0, 1);

    // Speed-adaptive exponential smoothing: steady when aiming carefully, snappy when flicking
    const delta = Math.hypot(mappedX - this.aimX, mappedY - this.aimY);
    const alpha = clamp(0.18 + delta * 1.9, 0.18, 0.62);
    this.aimX += (mappedX - this.aimX) * alpha;
    this.aimY += (mappedY - this.aimY) * alpha;

    if (this.isGunPose || indexExt) {
      if (this.onAim) this.onAim(this.aimX, this.aimY);
    }

    // --- Trigger 1: Thumb Hammer Drop ---
    // Distance from thumb tip to index knuckle (MCP) normalized by palm size
    const thumbToKnuckle = dist2D(thumbTip, indexMCP) / palmSize;
    // Also consider thumb tip relative vertical height vs thumb IP
    const thumbDropVel = this.prevThumbRatio - thumbToKnuckle;
    this.thumbRatio = thumbToKnuckle;

    // Slowly track upper baseline when hammer is cocked (thumb lifted up)
    if (thumbToKnuckle > 0.68 && thumbToKnuckle > this.thumbBaseline * 0.92) {
      this.thumbBaseline = this.thumbBaseline * 0.9 + thumbToKnuckle * 0.1;
    }

    const canShoot = (now - this.lastShotMs) > this.shotCooldownMs;
    const thumbHighThreshold = Math.max(0.58, this.thumbBaseline * 0.78);
    const thumbDropThreshold = Math.max(0.46, this.thumbBaseline * 0.65);

    if (thumbToKnuckle > thumbHighThreshold) {
      this.hammerCocked = true;
    }

    // Detect sharp thumb drop OR crossing threshold while cocked
    let fired = false;
    if (this.isGunPose && canShoot && this.hammerCocked) {
      const crossedDown = thumbToKnuckle < thumbDropThreshold && thumbDropVel > 0.035;
      const sharpTap = thumbDropVel > 0.145 && thumbToKnuckle < 0.74;
      if (crossedDown || sharpTap) {
        fired = true;
        this.hammerCocked = false;
      }
    }

    // --- Trigger 2: Optional upward recoil flick ---
    const vy = this.rawPrevY - mappedY; // positive = moved UP quickly
    if (!fired && this.flickTriggerEnabled && this.isGunPose && canShoot && vy > 0.115 && delta < 0.35) {
      fired = true;
    }

    this.prevThumbRatio = thumbToKnuckle;
    this.rawPrevX = mappedX;
    this.rawPrevY = mappedY;

    if (fired) {
      this.lastShotMs = now;
      this.flashFrames = 4;
      if (this.onFire) this.onFire(this.aimX, this.aimY);
    }
  }

  _drawClear() {
    this.ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  _drawSkeleton(lm) {
    const ctx = this.ctx;
    const w = this.overlay.width;
    const h = this.overlay.height;

    const pt = (i) => ({ x: (1 - lm[i].x) * w, y: lm[i].y * h });

    const color = this.flashFrames > 0
      ? "#ffd166"
      : this.isGunPose
        ? "#6ee78b"
        : "#d99b26";

    ctx.save();
    // Draw subtle active aim box
    const mx = (0.20 / this.sensitivity) * w;
    const my = (0.20 / this.sensitivity) * h;
    ctx.strokeStyle = "rgba(217, 155, 38, 0.25)";
    ctx.lineWidth = 1;
    ctx.strokeRect(mx, my, w - mx * 2, h - my * 2);

    // Draw finger chains
    const chains = [
      [0, 1, 2, 3, 4],     // thumb (hammer)
      [0, 5, 6, 7, 8],     // index (barrel)
      [5, 9, 10, 11, 12],  // middle
      [9, 13, 14, 15, 16], // ring
      [13, 17, 18, 19, 20],// pinky
      [0, 17],
    ];

    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    chains.forEach((chain, ci) => {
      ctx.strokeStyle = ci === 1 ? color : ci === 0 ? "#f5c249" : "rgba(230,234,238,0.4)";
      ctx.beginPath();
      chain.forEach((idx, j) => {
        const p = pt(idx);
        if (j === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();
    });

    // Muzzle dot on index tip
    const tip = pt(8);
    ctx.fillStyle = this.flashFrames > 0 ? "#fff3b0" : color;
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, this.flashFrames > 0 ? 11 : 5, 0, Math.PI * 2);
    ctx.fill();

    // Thumb hammer dot
    const th = pt(4);
    ctx.fillStyle = this.hammerCocked ? "#f5c249" : "#ef5350";
    ctx.beginPath();
    ctx.arc(th.x, th.y, 4.5, 0, Math.PI * 2);
    ctx.fill();

    // Reload progress arc if open palm detected
    if (this.reloadProgress > 0) {
      const mid = pt(9);
      ctx.strokeStyle = "#f5c249";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(mid.x, mid.y, 26, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * this.reloadProgress);
      ctx.stroke();
    }

    ctx.restore();
  }
}
