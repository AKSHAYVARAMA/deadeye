import { TacticalAudio } from "./audio.js";

const PRESET_COLORS = [
  { label: "RED", hex: "#ef4444", r: 239, g: 68, b: 68 },
  { label: "BLUE", hex: "#3b82f6", r: 59, g: 130, b: 246 },
  { label: "GREEN", hex: "#22c55e", r: 34, g: 197, b: 94 },
  { label: "YELLOW", hex: "#eab308", r: 234, g: 179, b: 8 },
  { label: "ORANGE", hex: "#f97316", r: 249, g: 115, b: 22 },
  { label: "MAGENTA", hex: "#ec4899", r: 236, g: 72, b: 153 },
  { label: "CYAN", hex: "#06b6d4", r: 6, g: 182, b: 212 },
  { label: "WHITE", hex: "#e5e7eb", r: 229, g: 231, b: 235 },
];

const MAG_SIZE = 10;
const RELOAD_MS = 900;

const $ = (id) => document.getElementById(id);

const video = $("camera");
const camFallbackMsg = $("cam-fallback-msg");
const captureCanvas = $("capture-canvas");
const captureCtx = captureCanvas.getContext("2d", { willReadFrequently: true });

const optic = $("optic");
const opticRing = $("optic-ring");
const lockTag = $("lock-tag");
const hitMarker = $("hit-marker");
const hitVignette = $("hit-vignette");
const muzzleFlash = $("muzzle-flash");

const hud = $("hud");
const hudHpLabel = $("hud-hp-label");
const hudHpFill = $("hud-hp-fill");
const hudShield = $("hud-shield");
const hudMode = $("hud-mode");
const hudTimer = $("hud-timer");
const hudKills = $("hud-kills");
const hudScore = $("hud-score");
const ammoVal = $("ammo-val");
const killFeed = $("kill-feed");
const countdownEl = $("countdown");

const proofToast = $("proof-toast");
const proofImg = $("proof-img");
const proofText = $("proof-text");
const proofSub = $("proof-sub");
const btnContest = $("btn-contest");

const respawnOverlay = $("respawn-overlay");
const respawnBy = $("respawn-by");
const respawnCount = $("respawn-count");

const overlayMenu = $("overlay-menu");
const overlayLobby = $("overlay-lobby");
const overlayResults = $("overlay-results");
const scoreboardModal = $("scoreboard-modal");
const scoreboardList = $("scoreboard-list");
const resultsList = $("results-list");
const resultsTitle = $("results-title");

const inputName = $("input-name");
const inputCode = $("input-code");
const colorSwatchesEl = $("color-swatches");
const myColorChip = $("my-color-chip");
const netDot = $("net-dot");
const netStatus = $("net-status");
const menuError = $("menu-error");

const lobbyCodeEl = $("lobby-code");
const lobbyLinkHint = $("lobby-link-hint");
const lobbyPlayersEl = $("lobby-players");
const btnStartMatch = $("btn-start-match");
const btnLobbyTeam = $("btn-lobby-team");
const hostSettings = $("host-settings");

const sampleOverlay = $("sample-overlay");
const sampleSwatch = $("sample-swatch");
const sampleHex = $("sample-hex");

const audio = new TacticalAudio();

// State
let ws = null;
let myId = null;
let roomState = null;
let selectedMode = "ffa";
let selectedColor = { ...PRESET_COLORS[Math.floor(Math.random() * 6)] };
let facingMode = "environment"; // rear camera by default for IRL play
let camStream = null;
let camActive = false;

let screen = "menu"; // menu | lobby | playing | results
let samplingMode = false;
let sampledColor = { ...selectedColor };

let ammo = MAG_SIZE;
let reloading = false;
let currentLock = null; // { player, ratio, crit }
let lastHitIdForContest = null;
let proofHideTimer = null;
let respawnInterval = null;
let timerRemainingMs = 0;
let timerSyncedAt = 0;

// ---------------------------------------------------------------------------
// Helpers: Color Conversion (RGB -> HSV) & Matching
// ---------------------------------------------------------------------------

function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return { h, s, v: max };
}

function hueDist(h1, h2) {
  const d = Math.abs(h1 - h2);
  return Math.min(d, 360 - d);
}

function colorMatchScore(pixelHsv, targetHsv) {
  // Low saturation (white/grey) matching
  if (targetHsv.s < 0.22) {
    const dv = Math.abs(pixelHsv.v - targetHsv.v);
    if (pixelHsv.s < 0.25 && dv < 0.24) return 1 - dv / 0.24;
    return 0;
  }
  if (pixelHsv.s < 0.24 || pixelHsv.v < 0.16) return 0;
  const hd = hueDist(pixelHsv.h, targetHsv.h);
  if (hd > 24) return 0;
  return (1 - hd / 24) * Math.min(1, pixelHsv.s * 1.4);
}

function rgbToHex(r, g, b) {
  return "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}

function formatTime(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function getName() {
  return inputName.value.trim().toUpperCase().replace(/[^A-Z0-9 _-]/g, "").slice(0, 16) || "TAGGER";
}

try {
  inputName.value = localStorage.getItem("deadeye_callsign") || `PLAYER-${Math.floor(10 + Math.random() * 89)}`;
} catch {
  inputName.value = "TAGGER-1";
}
inputName.addEventListener("change", () => {
  try { localStorage.setItem("deadeye_callsign", getName()); } catch {}
});

function showError(msg) {
  menuError.textContent = msg;
  menuError.classList.remove("hidden");
  setTimeout(() => menuError.classList.add("hidden"), 4500);
}

function addFeed(text, kind = "info") {
  const el = document.createElement("div");
  el.className = "feed-item" + (kind === "warn" ? " warn" : "");
  el.textContent = text;
  killFeed.prepend(el);
  while (killFeed.children.length > 4) killFeed.lastChild.remove();
  setTimeout(() => el.remove(), 5000);
}

// ---------------------------------------------------------------------------
// Camera Control
// ---------------------------------------------------------------------------

async function startCamera(desiredFacing = facingMode) {
  stopCamera();
  facingMode = desiredFacing;
  if (!navigator.mediaDevices?.getUserMedia) {
    camFallbackMsg.textContent = "Camera unavailable (HTTPS required on phones).";
    return false;
  }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    video.srcObject = camStream;
    video.classList.toggle("mirrored", facingMode === "user");
    await video.play();
    camActive = true;
    $("btn-enable-cam").textContent = "CAM LIVE";
    return true;
  } catch (err) {
    camActive = false;
    camFallbackMsg.textContent = `Camera blocked (${err.name || "Error"}). Ensure HTTPS & allow permission.`;
    return false;
  }
}

function stopCamera() {
  if (camStream) {
    camStream.getTracks().forEach((t) => t.stop());
    camStream = null;
  }
  video.srcObject = null;
  camActive = false;
}

function captureCenterCrop(size = 160) {
  if (!camActive || video.readyState < 2) return false;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const cropSide = Math.min(vw, vh) * 0.42;
  const sx = (vw - cropSide) / 2;
  const sy = (vh - cropSide) / 2;
  if (captureCanvas.width !== size) {
    captureCanvas.width = size;
    captureCanvas.height = size;
  }
  captureCtx.save();
  if (facingMode === "user") {
    captureCtx.translate(size, 0);
    captureCtx.scale(-1, 1);
  }
  captureCtx.drawImage(video, sx, sy, cropSide, cropSide, 0, 0, size, size);
  captureCtx.restore();
  return true;
}

function getCenterAverageRgb() {
  if (!captureCenterCrop(80)) return null;
  const img = captureCtx.getImageData(26, 26, 28, 28).data;
  let r = 0, g = 0, b = 0, count = 0;
  for (let i = 0; i < img.length; i += 4) {
    r += img[i]; g += img[i + 1]; b += img[i + 2]; count++;
  }
  return {
    r: Math.round(r / count),
    g: Math.round(g / count),
    b: Math.round(b / count),
  };
}

// Live optic scanning loop (color lock + sampler preview)
setInterval(() => {
  if (!camActive) return;

  if (samplingMode) {
    const avg = getCenterAverageRgb();
    if (avg) {
      const hex = rgbToHex(avg.r, avg.g, avg.b);
      sampledColor = { label: "CUSTOM", hex, ...avg };
      sampleSwatch.style.background = hex;
      sampleHex.textContent = hex.toUpperCase();
    }
    return;
  }

  if (screen !== "playing" || !roomState || roomState.state !== "playing") {
    currentLock = null;
    opticRing.classList.remove("locked");
    lockTag.classList.add("hidden");
    return;
  }

  if (!captureCenterCrop(96)) return;
  const me = roomState.players.find((p) => p.id === myId);
  const candidates = roomState.players.filter((p) => {
    if (p.id === myId || !p.alive || p.shielded) return false;
    if (roomState.mode === "team" && me && p.team === me.team) return false;
    return true;
  });

  if (!candidates.length) {
    currentLock = null;
    opticRing.classList.remove("locked");
    lockTag.classList.add("hidden");
    return;
  }

  // Inspect inner reticle circle (center 36x36 of 96x96 crop)
  const data = captureCtx.getImageData(30, 30, 36, 36).data;
  const totalPixels = 36 * 36;
  const candHsv = candidates.map((p) => ({
    player: p,
    hsv: rgbToHsv(p.color.r, p.color.g, p.color.b),
    score: 0,
  }));

  for (let i = 0; i < data.length; i += 4) {
    const phsv = rgbToHsv(data[i], data[i + 1], data[i + 2]);
    for (const c of candHsv) {
      c.score += colorMatchScore(phsv, c.hsv);
    }
  }

  let best = null;
  for (const c of candHsv) {
    const ratio = c.score / totalPixels;
    if (!best || ratio > best.ratio) {
      best = { player: c.player, ratio, crit: ratio >= 0.42 };
    }
  }

  if (best && best.ratio >= 0.16) {
    currentLock = best;
    opticRing.classList.add("locked");
    lockTag.textContent = best.crit ? `CRIT: ${best.player.name}` : `LOCK: ${best.player.name}`;
    lockTag.classList.remove("hidden");
  } else {
    currentLock = null;
    opticRing.classList.remove("locked");
    lockTag.classList.add("hidden");
  }
}, 90);

// Smooth match timer readout
setInterval(() => {
  if (screen === "playing" && roomState && roomState.state === "playing") {
    const rem = Math.max(0, timerRemainingMs - (performance.now() - timerSyncedAt));
    hudTimer.textContent = formatTime(rem);
  }
}, 250);

// ---------------------------------------------------------------------------
// Color Picker & Sampler UI
// ---------------------------------------------------------------------------

function renderSwatches() {
  colorSwatchesEl.innerHTML = "";
  PRESET_COLORS.forEach((c) => {
    const b = document.createElement("button");
    b.className = "swatch" + (selectedColor.hex.toLowerCase() === c.hex.toLowerCase() ? " active" : "");
    b.style.background = c.hex;
    b.title = c.label;
    b.addEventListener("click", () => {
      selectedColor = { ...c };
      renderSwatches();
      updateMyColorChip();
      if (roomState) send({ type: "set_color", color: selectedColor });
    });
    colorSwatchesEl.appendChild(b);
  });
  updateMyColorChip();
}

function updateMyColorChip() {
  myColorChip.style.background = selectedColor.hex;
}

renderSwatches();

async function openSampler() {
  audio.unlock();
  if (!camActive) {
    await startCamera("environment");
  }
  samplingMode = true;
  overlayMenu.classList.add("hidden");
  overlayLobby.classList.add("hidden");
  optic.classList.remove("hidden");
  sampleOverlay.classList.remove("hidden");
}

function closeSampler(apply) {
  samplingMode = false;
  sampleOverlay.classList.add("hidden");
  if (apply && sampledColor) {
    selectedColor = { ...sampledColor };
    renderSwatches();
    if (roomState) send({ type: "set_color", color: selectedColor });
  }
  if (screen === "menu") {
    overlayMenu.classList.remove("hidden");
    optic.classList.add("hidden");
  } else if (screen === "lobby") {
    overlayLobby.classList.remove("hidden");
    optic.classList.add("hidden");
  }
}

$("btn-sample-open").addEventListener("click", openSampler);
$("btn-lobby-sample").addEventListener("click", openSampler);
$("btn-sample-confirm").addEventListener("click", () => closeSampler(true));
$("btn-sample-cancel").addEventListener("click", () => closeSampler(false));

// ---------------------------------------------------------------------------
// Shooting & Reload
// ---------------------------------------------------------------------------

function updateAmmoUI() {
  ammoVal.textContent = reloading ? "RLD" : String(ammo);
}

function reload() {
  if (reloading || ammo === MAG_SIZE) return;
  reloading = true;
  audio.playReload();
  updateAmmoUI();
  setTimeout(() => {
    ammo = MAG_SIZE;
    reloading = false;
    updateAmmoUI();
  }, RELOAD_MS);
}

function fire() {
  audio.unlock();
  if (screen !== "playing" || !roomState || roomState.state !== "playing") return;
  const me = roomState.players.find((p) => p.id === myId);
  if (me && !me.alive) return;
  if (reloading) return;

  if (ammo <= 0) {
    audio.playDryFire();
    reload();
    return;
  }

  ammo -= 1;
  updateAmmoUI();
  audio.playShot(false);
  navigator.vibrate?.(35);

  // Recoil & muzzle flash
  opticRing.classList.add("recoil");
  muzzleFlash.classList.add("active");
  setTimeout(() => {
    opticRing.classList.remove("recoil");
    muzzleFlash.classList.remove("active");
  }, 85);

  let snapshot = null;
  if (currentLock && captureCenterCrop(120)) {
    try {
      snapshot = captureCanvas.toDataURL("image/jpeg", 0.52);
      if (snapshot.length > 31000) snapshot = null;
    } catch {}
  }

  send({
    type: "tag_shot",
    targetId: currentLock ? currentLock.player.id : null,
    crit: currentLock ? currentLock.crit : false,
    snapshot,
  });

  if (ammo === 0) setTimeout(reload, 250);
}

$("btn-fire").addEventListener("pointerdown", (e) => {
  e.preventDefault();
  e.stopPropagation();
  fire();
});

// Tapping the live camera feed also fires!
video.addEventListener("pointerdown", () => {
  if (screen === "playing" && !samplingMode) fire();
});

$("btn-reload").addEventListener("click", reload);
$("btn-flip-cam").addEventListener("click", () => {
  startCamera(facingMode === "environment" ? "user" : "environment");
});

// ---------------------------------------------------------------------------
// WebSocket Multiplayer (/ws-tag)
// ---------------------------------------------------------------------------

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws-tag`);

  ws.addEventListener("open", () => {
    netDot.className = "dot ok";
    netStatus.textContent = "Connected to IRL Tag server";
    $("btn-create").disabled = false;
    $("btn-join").disabled = false;
  });

  ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleMessage(msg);
  });

  ws.addEventListener("close", () => {
    netDot.className = "dot err";
    netStatus.textContent = "Reconnecting…";
    setTimeout(connect, 1800);
  });
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

setInterval(() => {
  send({ type: "ping", t: performance.now() });
}, 4000);

function setScreen(next) {
  screen = next;
  overlayMenu.classList.toggle("hidden", next !== "menu");
  overlayLobby.classList.toggle("hidden", next !== "lobby");
  overlayResults.classList.toggle("hidden", next !== "results");
  hud.classList.toggle("hidden", next !== "playing");
  optic.classList.toggle("hidden", next !== "playing" && !samplingMode);
}

function handleMessage(msg) {
  switch (msg.type) {
    case "welcome":
      myId = msg.id;
      break;

    case "error":
      showError(msg.message || "Error");
      break;

    case "tag_room_joined":
      lobbyCodeEl.textContent = msg.code;
      lobbyLinkHint.textContent = `${location.origin}/tag.html?room=${msg.code}`;
      setScreen("lobby");
      break;

    case "tag_room_left":
      roomState = null;
      setScreen("menu");
      break;

    case "tag_room_state":
      roomState = msg;
      timerRemainingMs = msg.timeRemainingMs;
      timerSyncedAt = performance.now();
      renderRoomState(msg);
      break;

    case "tag_countdown":
      if (msg.value > 0) {
        audio.playBeep(false);
        countdownEl.textContent = String(msg.value);
        countdownEl.classList.remove("hidden");
      } else {
        audio.playTimerBuzzer();
        countdownEl.textContent = "GO!";
        setTimeout(() => countdownEl.classList.add("hidden"), 700);
      }
      break;

    case "tag_feed":
      addFeed(msg.text, msg.kind);
      break;

    case "tag_hit":
      handleTagHit(msg);
      break;

    case "tag_respawn":
      if (respawnInterval) clearInterval(respawnInterval);
      respawnOverlay.classList.add("hidden");
      audio.playBeep(true);
      navigator.vibrate?.(100);
      break;

    case "tag_match_over":
      audio.playTimerBuzzer();
      respawnOverlay.classList.add("hidden");
      renderScoreboard(msg.players, resultsList, msg.mode);
      const top = [...msg.players].sort((a, b) => b.score - a.score)[0];
      resultsTitle.textContent = top ? `${top.name} WINS!` : "MATCH COMPLETE";
      setScreen("results");
      break;
  }
}

function handleTagHit(msg) {
  const isShooter = msg.shooterId === myId;
  const isVictim = msg.victimId === myId;

  if (isShooter) {
    audio.playSteelPing();
    hitMarker.classList.remove("hidden");
    setTimeout(() => hitMarker.classList.add("hidden"), 180);
    navigator.vibrate?.(msg.eliminated ? [50, 30, 90] : 40);
    addFeed(
      msg.eliminated
        ? `ELIMINATED ${msg.victimName}! (+${msg.points})`
        : `HIT ${msg.victimName} -${msg.damage}`,
      "info"
    );
  } else if (isVictim) {
    audio.playPenalty();
    hitVignette.classList.add("active");
    setTimeout(() => hitVignette.classList.remove("active"), 380);
    navigator.vibrate?.(msg.eliminated ? [220, 100, 220] : [140]);

    // Show proof photo toast + 4s MISS? contest button
    lastHitIdForContest = msg.hitId;
    proofText.textContent = msg.eliminated ? `OUT! BY ${msg.shooterName}` : `HIT BY ${msg.shooterName}`;
    proofSub.textContent = `-${msg.damage} HP • ${msg.victimHp} LEFT`;
    if (msg.snapshot) {
      proofImg.src = msg.snapshot;
      proofImg.classList.remove("hidden");
    } else {
      proofImg.classList.add("hidden");
    }
    btnContest.classList.remove("hidden");
    proofToast.classList.remove("hidden");
    if (proofHideTimer) clearTimeout(proofHideTimer);
    proofHideTimer = setTimeout(() => {
      proofToast.classList.add("hidden");
      lastHitIdForContest = null;
    }, 4500);

    if (msg.eliminated) {
      let left = Math.ceil(msg.respawnSecs || 4);
      respawnBy.textContent = `by ${msg.shooterName}`;
      respawnCount.textContent = String(left);
      respawnOverlay.classList.remove("hidden");
      if (respawnInterval) clearInterval(respawnInterval);
      respawnInterval = setInterval(() => {
        left -= 1;
        respawnCount.textContent = String(Math.max(0, left));
        if (left <= 0) clearInterval(respawnInterval);
      }, 1000);
    }
  } else {
    addFeed(
      msg.eliminated
        ? `${msg.shooterName} eliminated ${msg.victimName}`
        : `${msg.shooterName} tagged ${msg.victimName}`,
      "info"
    );
  }
}

function renderRoomState(rs) {
  const isHost = rs.hostId === myId;
  btnStartMatch.disabled = !isHost || rs.players.length < 2;
  btnStartMatch.textContent = isHost
    ? (rs.players.length < 2 ? "WAIT FOR PLAYERS…" : "START MATCH")
    : "HOST STARTS…";

  hostSettings.style.display = isHost ? "flex" : "none";
  document.querySelectorAll(".dur-btn").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.dur) === rs.duration);
  });

  btnLobbyTeam.classList.toggle("hidden", rs.mode !== "team");

  if (rs.state === "lobby") {
    if (screen !== "lobby" && !samplingMode) setScreen("lobby");
    lobbyPlayersEl.innerHTML = "";
    rs.players.forEach((p) => {
      const row = document.createElement("div");
      row.className = "p-row";
      const teamLabel = rs.mode === "team" ? ` • ${p.team.toUpperCase()}` : "";
      row.innerHTML = `
        <div class="p-left">
          <span class="color-chip" style="background:${p.color.hex}"></span>
          <div>
            <div><strong>${p.name}</strong>${p.id === myId ? " (YOU)" : ""}</div>
            <div class="p-meta">${p.color.label}${teamLabel}${p.id === rs.hostId ? " • HOST" : ""}</div>
          </div>
        </div>
        <span class="p-meta">${p.color.hex.toUpperCase()}</span>
      `;
      lobbyPlayersEl.appendChild(row);
    });
    return;
  }

  if (rs.state === "countdown" || rs.state === "playing") {
    if (screen !== "playing") {
      ammo = MAG_SIZE;
      reloading = false;
      updateAmmoUI();
      setScreen("playing");
      if (!camActive) startCamera(facingMode);
    }
    hudMode.textContent = rs.mode === "team" ? "TEAM TAG" : "FFA TAG";
    const me = rs.players.find((p) => p.id === myId);
    if (me) {
      hudHpLabel.textContent = `HP ${me.hp}`;
      hudHpFill.style.width = `${me.hp}%`;
      hudHpFill.style.background = me.hp > 55 ? "#4ade80" : me.hp > 25 ? "#f59e0b" : "#ef4444";
      hudShield.classList.toggle("hidden", !me.shielded);
      hudKills.textContent = String(me.kills);
      hudScore.textContent = String(me.score);
      if (me.alive) respawnOverlay.classList.add("hidden");
    }
    if (!scoreboardModal.classList.contains("hidden")) {
      renderScoreboard(rs.players, scoreboardList, rs.mode);
    }
  }
}

function renderScoreboard(players, container, mode) {
  container.innerHTML = "";
  const sorted = [...players].sort((a, b) => b.score - a.score);
  sorted.forEach((p, idx) => {
    const row = document.createElement("div");
    row.className = "p-row";
    const teamTag = mode === "team" ? ` [${p.team.toUpperCase()}]` : "";
    row.innerHTML = `
      <div class="p-left">
        <span class="color-chip" style="background:${p.color.hex}"></span>
        <div>
          <strong>#${idx + 1} ${p.name}</strong>${teamTag}
          <div class="p-meta">K ${p.kills} / D ${p.deaths} • ACC ${p.accuracy}%</div>
        </div>
      </div>
      <strong>${p.score}</strong>
    `;
    container.appendChild(row);
  });
}

// ---------------------------------------------------------------------------
// Button Wiring
// ---------------------------------------------------------------------------

document.querySelectorAll(".mode-opt").forEach((b) => {
  b.addEventListener("click", () => {
    selectedMode = b.dataset.mode;
    document.querySelectorAll(".mode-opt").forEach((x) => x.classList.toggle("active", x === b));
  });
});

document.querySelectorAll(".dur-btn").forEach((b) => {
  b.addEventListener("click", () => {
    send({ type: "set_tag_settings", duration: Number(b.dataset.dur) });
  });
});

$("btn-enable-cam").addEventListener("click", () => {
  audio.unlock();
  startCamera(facingMode);
});

$("btn-create").addEventListener("click", async () => {
  audio.unlock();
  if (!camActive) startCamera(facingMode);
  send({ type: "create_tag_room", name: getName(), mode: selectedMode, duration: 180, color: selectedColor });
});

$("btn-join").addEventListener("click", () => {
  audio.unlock();
  const code = inputCode.value.trim().toUpperCase();
  if (!code) {
    showError("Enter an arena code to join.");
    return;
  }
  if (!camActive) startCamera(facingMode);
  send({ type: "join_tag_room", code, name: getName(), color: selectedColor });
});

$("btn-copy-code").addEventListener("click", () => {
  navigator.clipboard?.writeText(lobbyCodeEl.textContent.trim()).catch(() => {});
  $("btn-copy-code").textContent = "COPIED";
  setTimeout(() => ($("btn-copy-code").textContent = "CODE"), 1200);
});

$("btn-copy-link").addEventListener("click", () => {
  const link = `${location.origin}/tag.html?room=${encodeURIComponent(lobbyCodeEl.textContent.trim())}`;
  navigator.clipboard?.writeText(link).catch(() => {});
  $("btn-copy-link").textContent = "COPIED!";
  setTimeout(() => ($("btn-copy-link").textContent = "INVITE LINK"), 1200);
});

$("btn-lobby-team").addEventListener("click", () => {
  const me = roomState?.players.find((p) => p.id === myId);
  const next = me && me.team === "alpha" ? "bravo" : "alpha";
  send({ type: "set_team", team: next });
});

btnStartMatch.addEventListener("click", () => {
  audio.unlock();
  send({ type: "start_tag_match" });
});

$("btn-leave").addEventListener("click", () => send({ type: "leave_tag_room" }));
$("btn-hud-exit").addEventListener("click", () => send({ type: "leave_tag_room" }));
$("btn-results-exit").addEventListener("click", () => send({ type: "leave_tag_room" }));

$("btn-play-again").addEventListener("click", () => {
  if (roomState && roomState.hostId === myId) {
    send({ type: "start_tag_match" });
  } else {
    setScreen("lobby");
  }
});

$("btn-scoreboard").addEventListener("click", () => {
  if (roomState) renderScoreboard(roomState.players, scoreboardList, roomState.mode);
  scoreboardModal.classList.remove("hidden");
});
$("btn-close-board").addEventListener("click", () => scoreboardModal.classList.add("hidden"));

btnContest.addEventListener("click", () => {
  if (lastHitIdForContest) {
    send({ type: "tag_contest", hitId: lastHitIdForContest });
    proofToast.classList.add("hidden");
    lastHitIdForContest = null;
  }
});

// Pre-fill room code from ?room=CODE invite link
try {
  const r = new URLSearchParams(location.search).get("room");
  if (r) inputCode.value = r.trim().toUpperCase().slice(0, 6);
} catch {}

connect();
