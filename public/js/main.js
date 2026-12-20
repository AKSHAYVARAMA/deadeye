import { TacticalAudio } from "./audio.js";
import { FingerGunTracker } from "./handTracker.js";
import { RangeNetwork } from "./network.js";
import { RangeCanvas } from "./rangeCanvas.js";

const MAG_SIZE = 12;
const RELOAD_MS = 820;

const $ = (id) => document.getElementById(id);

// Elements
const canvasEl = $("range-canvas");
const hudEl = $("hud");
const overlayMenu = $("overlay-menu");
const overlayLobby = $("overlay-lobby");
const overlayResults = $("overlay-results");
const calloutEl = $("callout");
const calloutTitle = $("callout-title");
const calloutSub = $("callout-sub");

const inputName = $("input-name");
const inputCode = $("input-code");
const btnCreateRoom = $("btn-create-room");
const btnJoinRoom = $("btn-join-room");
const btnSolo = $("btn-solo");
const btnReady = $("btn-ready");
const btnLeaveRoom = $("btn-leave-room");
const btnCopyCode = $("btn-copy-code");
const btnCopyLink = $("btn-copy-link");
const btnRematch = $("btn-rematch");
const btnResultsLeave = $("btn-results-leave");
const btnReload = $("btn-reload");
const btnMute = $("btn-mute");
const btnExitMatch = $("btn-exit-match");

const netDot = $("net-dot");
const netStatus = $("net-status");
const menuError = $("menu-error");
const lobbyCodeEl = $("lobby-code");
const lobbyPlayersEl = $("lobby-players");
const lanHintEl = $("lan-hint");
const resultsTitleEl = $("results-title");
const resultsModeTag = $("results-mode-tag");
const resultsTableEl = $("results-table");

const hudMyName = $("hud-my-name");
const hudMyScore = $("hud-my-score");
const hudMySub = $("hud-my-sub");
const hudOppBox = $("hud-opp-box");
const hudOppName = $("hud-opp-name");
const hudOppScore = $("hud-opp-score");
const hudOppSub = $("hud-opp-sub");
const hudMode = $("hud-mode");
const hudTimer = $("hud-timer");
const ammoPipsEl = $("ammo-pips");
const ammoTextEl = $("ammo-text");

// Camera elements
const btnCamToggle = $("btn-cam-toggle");
const btnCamSettings = $("btn-cam-settings");
const camPreview = $("cam-preview");
const camDot = $("cam-dot");
const camLabel = $("cam-label");
const camStatusMsg = $("cam-status-msg");
const camSettingsPanel = $("cam-settings-panel");
const poseBadge = $("pose-badge");
const hammerFill = $("hammer-fill");
const optSens = $("opt-sens");
const optFlick = $("opt-flick");

// Subsystems
const audio = new TacticalAudio();
const range = new RangeCanvas(canvasEl);

// Local state
let screen = "menu"; // menu | lobby | playing | results
let selectedMode = "race";
let roomState = null;
let myReady = false;
let isSolo = false;
let cameraActive = false;
let serverInfo = null;

// Ammo / reload state
let ammo = MAG_SIZE;
let isReloading = false;
let reloadTimer = null;
let reloadStartTs = 0;

// Solo match state
let soloTimerId = null;
let soloSpawnId = null;
let soloEndsAt = 0;
let soloSeq = 0;
let soloStats = resetStats();
let localRaceTimerMs = 0;
let localRaceLastTs = 0;

// Callout auto-hide timer
let calloutTimeout = null;

function resetStats() {
  return { score: 0, hits: 0, shots: 0, headshots: 0, streak: 0, bestStreak: 0, penalties: 0 };
}

function getCallsign() {
  const cleaned = inputName.value.trim().toUpperCase().replace(/[^A-Z0-9 _-]/g, "").slice(0, 16);
  return cleaned || "VIPER-1";
}

// Random default callsign saved in localStorage
try {
  const saved = localStorage.getItem("deadeye_callsign");
  inputName.value = saved || `SHOOTER-${Math.floor(10 + Math.random() * 89)}`;
} catch {
  inputName.value = "VIPER-1";
}
inputName.addEventListener("change", () => {
  try { localStorage.setItem("deadeye_callsign", getCallsign()); } catch {}
  if (net.connected) net.setName(getCallsign());
});

// Ammo pips UI init
function renderAmmo() {
  ammoPipsEl.innerHTML = "";
  for (let i = 0; i < MAG_SIZE; i++) {
    const pip = document.createElement("div");
    pip.className = "ammo-pip" + (i >= ammo ? " spent" : "");
    ammoPipsEl.appendChild(pip);
  }
  ammoTextEl.textContent = isReloading ? "RELOADING…" : `${ammo} / ${MAG_SIZE}`;
}
renderAmmo();

function startReload() {
  if (isReloading || ammo === MAG_SIZE || screen !== "playing") return;
  isReloading = true;
  reloadStartTs = performance.now();
  audio.playReload();
  renderAmmo();
  range.setReloadState(true, 0);

  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    ammo = MAG_SIZE;
    isReloading = false;
    reloadTimer = null;
    range.setReloadState(false, 0);
    renderAmmo();
  }, RELOAD_MS);
}

// Smooth reload ring updater
function updateLoop() {
  if (isReloading) {
    const p = Math.min(1, (performance.now() - reloadStartTs) / RELOAD_MS);
    range.setReloadState(true, p);
  }

  if (cameraActive) {
    range.gunPoseLocked = tracker.isGunPose;
    range.inputMode = tracker.hasHand ? "camera" : "mouse";
    if (tracker.hasHand) {
      poseBadge.textContent = tracker.isGunPose ? "GUN LOCK" : "HAND SEEN";
      poseBadge.classList.toggle("locked", tracker.isGunPose);
      const pct = Math.max(0, Math.min(100, Math.round((1 - Math.min(1, tracker.thumbRatio)) * 140)));
      hammerFill.style.width = `${pct}%`;
    } else {
      poseBadge.textContent = "NO HAND";
      poseBadge.classList.remove("locked");
      hammerFill.style.width = "0%";
    }
  } else {
    range.inputMode = "mouse";
  }

  // Smooth countdown readout during Race mode
  if (screen === "playing") {
    if (isSolo) {
      const rem = Math.max(0, (soloEndsAt - performance.now()) / 1000);
      hudTimer.textContent = rem.toFixed(1);
    } else if (roomState && roomState.mode === "race" && roomState.state === "playing") {
      const elapsed = performance.now() - localRaceLastTs;
      const rem = Math.max(0, (localRaceTimerMs - elapsed) / 1000);
      hudTimer.textContent = rem.toFixed(1);
    }
  }

  requestAnimationFrame(updateLoop);
}
requestAnimationFrame(updateLoop);

// Callout helper
function showCallout(title, sub = "", style = "", autoHideMs = 0) {
  if (calloutTimeout) {
    clearTimeout(calloutTimeout);
    calloutTimeout = null;
  }
  calloutTitle.textContent = title;
  calloutTitle.className = "callout-title" + (style ? ` ${style}` : "");
  calloutSub.textContent = sub;
  calloutEl.classList.remove("hidden");
  if (autoHideMs > 0) {
    calloutTimeout = setTimeout(() => {
      calloutEl.classList.add("hidden");
    }, autoHideMs);
  }
}

function hideCallout() {
  if (calloutTimeout) {
    clearTimeout(calloutTimeout);
    calloutTimeout = null;
  }
  calloutEl.classList.add("hidden");
}

function showError(msg) {
  menuError.textContent = msg;
  menuError.classList.remove("hidden");
  setTimeout(() => menuError.classList.add("hidden"), 5000);
}

function setScreen(next) {
  screen = next;
  overlayMenu.classList.toggle("hidden", next !== "menu");
  overlayLobby.classList.toggle("hidden", next !== "lobby");
  overlayResults.classList.toggle("hidden", next !== "results");
  hudEl.classList.toggle("hidden", next !== "playing");
  if (next !== "playing") {
    range.setDuelLight(null);
    hideCallout();
  }
}

// ---------------------------------------------------------------------------
// Shooting Handler (shared by Mouse & Finger-Gun Camera!)
// ---------------------------------------------------------------------------

function fireAt(nx, ny) {
  audio.unlock();
  if (screen !== "playing") return;
  if (isReloading) return;

  if (ammo <= 0) {
    audio.playDryFire();
    startReload();
    return;
  }

  // In multiplayer Race, only fire during countdown? Allow practice shots or block during wait!
  if (!isSolo && roomState && roomState.mode === "race" && roomState.state === "countdown") {
    return;
  }

  ammo -= 1;
  renderAmmo();
  audio.playShot(false);
  range.setMyAim(nx, ny);
  range.triggerShotFX(nx, ny, false);

  const hit = range.hitTest(nx, ny);

  if (isSolo) {
    soloStats.shots += 1;
    if (hit) {
      range.removeTarget(hit.targetId, true);
      if (hit.kind === "noshoot") {
        soloStats.penalties += 1;
        soloStats.streak = 0;
        soloStats.score = Math.max(0, soloStats.score - 75);
        audio.playPenalty();
        range.triggerHitFX(nx, ny, "noshoot", "-75 NO-SHOOT", true);
      } else {
        soloStats.hits += 1;
        soloStats.streak += 1;
        soloStats.bestStreak = Math.max(soloStats.bestStreak, soloStats.streak);
        let pts = 90;
        let lbl = "+90";
        if (hit.zone === "headshot") {
          soloStats.headshots += 1;
          pts = 150;
          lbl = "HEADSHOT";
          audio.playPaperHit(true);
        } else if (hit.zone === "steel" || hit.kind === "steel") {
          pts = 100;
          lbl = "STEEL";
          audio.playSteelPing();
        } else if (hit.zone === "mover") {
          pts = 135;
          lbl = "MOVER";
          audio.playPaperHit(false);
        } else if (hit.zone === "bullseye") {
          pts = 120;
          lbl = "A-ZONE";
          audio.playPaperHit(false);
        } else {
          pts = 60;
          lbl = "HIT";
          audio.playPaperHit(false);
        }
        const bonus = Math.min(50, (soloStats.streak - 1) * 10);
        soloStats.score += pts + bonus;
        range.triggerHitFX(nx, ny, hit.zone, `+${pts + bonus} ${lbl}`, true);
      }
    } else {
      soloStats.streak = 0;
    }
    updateSoloHud();
  } else {
    net.sendShot({
      x: nx,
      y: ny,
      targetId: hit ? hit.targetId : null,
      zone: hit ? hit.zone : "miss",
    });
  }

  // Auto-reload when magazine hits empty
  if (ammo === 0 && screen === "playing") {
    setTimeout(() => {
      if (ammo === 0 && !isReloading && screen === "playing") startReload();
    }, 260);
  }
}

// ---------------------------------------------------------------------------
// Mouse & Touch Fallback Controls
// ---------------------------------------------------------------------------

canvasEl.addEventListener("pointermove", (e) => {
  // Let camera take priority when it actively sees a hand
  if (cameraActive && tracker.hasHand) return;
  const rect = canvasEl.getBoundingClientRect();
  const nx = (e.clientX - rect.left) / rect.width;
  const ny = (e.clientY - rect.top) / rect.height;
  range.setMyAim(nx, ny);
  if (!isSolo && screen === "playing") net.sendCursor(nx, ny);
});

canvasEl.addEventListener("pointerdown", (e) => {
  if (e.button === 2) {
    startReload();
    return;
  }
  if (screen !== "playing") return;
  const rect = canvasEl.getBoundingClientRect();
  const nx = (e.clientX - rect.left) / rect.width;
  const ny = (e.clientY - rect.top) / rect.height;
  fireAt(nx, ny);
});

canvasEl.addEventListener("contextmenu", (e) => e.preventDefault());

window.addEventListener("keydown", (e) => {
  if (e.key === "r" || e.key === "R") {
    startReload();
  } else if (e.key === " " && screen === "playing") {
    e.preventDefault();
    fireAt(range.myAim.x, range.myAim.y);
  }
});

// ---------------------------------------------------------------------------
// Hand Tracker Setup
// ---------------------------------------------------------------------------

const tracker = new FingerGunTracker({
  videoEl: $("webcam"),
  overlayEl: $("webcam-overlay"),
  onAim: (nx, ny) => {
    range.setMyAim(nx, ny);
    if (!isSolo && screen === "playing") net.sendCursor(nx, ny);
  },
  onFire: (nx, ny) => {
    fireAt(nx, ny);
  },
  onReloadGesture: () => {
    startReload();
  },
  onStatus: (state, msg) => {
    camStatusMsg.textContent = msg;
    camDot.className = "dot" + (state === "active" ? " ok" : state === "loading" ? " warn" : state === "error" ? " err" : "");
    if (state === "active") {
      cameraActive = true;
      camPreview.classList.remove("hidden");
      btnCamToggle.textContent = "STOP CAM";
      camLabel.textContent = "CAM LIVE";
    } else if (state === "loading") {
      camPreview.classList.remove("hidden");
      btnCamToggle.textContent = "LOADING…";
    } else {
      cameraActive = false;
      camPreview.classList.add("hidden");
      btnCamToggle.textContent = "ENABLE CAM";
      camLabel.textContent = "CAMERA TRACKER";
    }
  },
});

btnCamToggle.addEventListener("click", async () => {
  audio.unlock();
  if (cameraActive) {
    tracker.stop();
  } else {
    btnCamToggle.disabled = true;
    await tracker.start();
    btnCamToggle.disabled = false;
  }
});

btnCamSettings.addEventListener("click", () => {
  camSettingsPanel.classList.toggle("hidden");
});

optSens.addEventListener("input", () => {
  tracker.setSensitivity(parseFloat(optSens.value));
});

optFlick.addEventListener("change", () => {
  tracker.setFlickTrigger(optFlick.checked);
});

// ---------------------------------------------------------------------------
// Solo Practice Range
// ---------------------------------------------------------------------------

function stopSolo() {
  if (soloTimerId) clearTimeout(soloTimerId);
  if (soloSpawnId) clearInterval(soloSpawnId);
  soloTimerId = null;
  soloSpawnId = null;
  isSolo = false;
}

function startSoloRange() {
  audio.unlock();
  stopSolo();
  isSolo = true;
  soloStats = resetStats();
  ammo = MAG_SIZE;
  isReloading = false;
  renderAmmo();
  range.clearTargets();
  range.clearDecals();
  range.clearOpponent();

  hudOppBox.classList.add("hidden");
  hudMode.textContent = "SOLO PRACTICE";
  hudMyName.textContent = getCallsign();
  updateSoloHud();
  setScreen("playing");

  showCallout("RANGE HOT", "60 SECOND DRILL", "draw", 1300);
  audio.playTimerBuzzer();

  soloEndsAt = performance.now() + 60000;
  for (let i = 0; i < 3; i++) spawnSoloTarget();

  soloSpawnId = setInterval(() => {
    if (screen !== "playing" || !isSolo) return;
    const now = performance.now();
    for (const [id, t] of range.targets.entries()) {
      if (now - t.spawnedAt >= t.ttl) {
        range.removeTarget(id, false);
      }
    }
    if (range.targets.size < 3) spawnSoloTarget();
  }, 320);

  soloTimerId = setTimeout(finishSoloRange, 60000);
}

function spawnSoloTarget() {
  soloSeq += 1;
  const roll = Math.random();
  let kind = "silhouette";
  let vx = 0;
  let ttl = 4.2;
  if (roll < 0.42) {
    kind = "silhouette";
  } else if (roll < 0.68) {
    kind = "steel";
    ttl = 3.5;
  } else if (roll < 0.87) {
    kind = "mover";
    vx = (Math.random() < 0.5 ? -1 : 1) * (0.1 + Math.random() * 0.08);
    ttl = 4.8;
  } else {
    kind = "noshoot";
    ttl = 2.8;
  }
  range.spawnTarget({
    id: `s${soloSeq}`,
    kind,
    x: 0.17 + Math.random() * 0.66,
    y: 0.34 + Math.random() * 0.32,
    depth: 0.78 + Math.random() * 0.24,
    vx,
    ttl,
  });
}

function updateSoloHud() {
  const acc = soloStats.shots > 0 ? Math.round((soloStats.hits / soloStats.shots) * 100) : 0;
  hudMyScore.textContent = String(soloStats.score);
  hudMySub.textContent = `ACC ${acc}% • x${soloStats.streak}`;
}

function finishSoloRange() {
  stopSolo();
  audio.playTimerBuzzer();
  const acc = soloStats.shots > 0 ? Math.round((soloStats.hits / soloStats.shots) * 100) : 0;
  resultsModeTag.textContent = "SOLO PRACTICE COMPLETE";
  resultsTitleEl.textContent = `${soloStats.score} PTS`;
  resultsTableEl.innerHTML = `
    <div class="result-card winner">
      <div class="rc-name">${getCallsign()}</div>
      <div class="rc-metric"><span>SCORE</span><strong>${soloStats.score}</strong></div>
      <div class="rc-metric"><span>ACCURACY</span><strong>${acc}%</strong></div>
      <div class="rc-metric"><span>HEADSHOTS</span><strong>${soloStats.headshots}</strong></div>
      <div class="rc-metric"><span>STREAK</span><strong>${soloStats.bestStreak}</strong></div>
    </div>
  `;
  btnRematch.textContent = "RUN AGAIN";
  setScreen("results");
}

// ---------------------------------------------------------------------------
// Multiplayer Networking
// ---------------------------------------------------------------------------

const net = new RangeNetwork(onServerMessage, onNetStatus);
net.connect();

fetch("/api/info")
  .then((r) => r.json())
  .then((info) => { serverInfo = info; })
  .catch(() => {});

function onNetStatus(status) {
  if (status === "connected") {
    netDot.className = "dot ok";
    netStatus.textContent = "Connected to DEADEYE range server";
    btnCreateRoom.disabled = false;
    btnJoinRoom.disabled = false;
  } else if (status === "connecting") {
    netDot.className = "dot warn";
    netStatus.textContent = "Connecting to range server…";
  } else {
    netDot.className = "dot err";
    netStatus.textContent = "Server offline — Solo Practice still works!";
    btnCreateRoom.disabled = true;
    btnJoinRoom.disabled = true;
  }
}

function onServerMessage(msg) {
  switch (msg.type) {
    case "error":
      showError(msg.message || "Server error");
      break;

    case "room_joined":
      isSolo = false;
      myReady = false;
      lobbyCodeEl.textContent = msg.code;
      {
        const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname);
        if (isLocal && serverInfo && serverInfo.lanIp && serverInfo.lanIp !== "127.0.0.1") {
          lanHintEl.textContent = `Same Wi-Fi: http://${serverInfo.lanIp}:${serverInfo.port}/?room=${msg.code}`;
        } else {
          lanHintEl.textContent = `Invite link: ${window.location.origin}/?room=${msg.code}`;
        }
      }
      setScreen("lobby");
      break;

    case "room_left":
      roomState = null;
      range.clearOpponent();
      range.clearTargets();
      setScreen("menu");
      break;

    case "room_state":
      roomState = msg;
      handleRoomState(msg);
      break;

    case "countdown":
      if (msg.value > 0) {
        audio.playBeep(false);
        showCallout(String(msg.value), msg.label, "warn");
      } else {
        audio.playTimerBuzzer();
        showCallout("FIRE!", "RACE FOR TARGETS", "draw", 900);
      }
      break;

    case "timer":
      localRaceTimerMs = msg.timeRemainingMs;
      localRaceLastTs = performance.now();
      break;

    case "duel_status":
      if (msg.phase === "ready") {
        range.setDuelLight("wait");
        showCallout(`ROUND ${msg.round}`, "HANDS CLEAR", "hold");
      } else if (msg.phase === "hold") {
        range.setDuelLight("wait");
        showCallout("STANDBY…", "WAIT FOR THE BUZZER", "hold");
      } else if (msg.phase === "draw") {
        ammo = MAG_SIZE;
        isReloading = false;
        renderAmmo();
        range.setDuelLight("draw");
        audio.playTimerBuzzer();
        showCallout("DRAW!", "HIT THE STEEL PLATE", "draw", 950);
      }
      break;

    case "duel_round_result": {
      range.setDuelLight(null);
      range.clearTargets();
      if (msg.reason === "false_start") {
        audio.playPenalty();
        showCallout("FALSE START!", `${msg.offenderName} shot early — point to ${msg.winnerName}`, "hold", 2100);
      } else if (msg.reason === "timeout") {
        showCallout("TIME OUT", "No hits registered", "", 1900);
      } else {
        const isMe = msg.winnerId === net.playerId;
        showCallout(
          isMe ? "ROUND WON!" : "OUTDRAWN",
          `${msg.winnerName} • ${msg.reactionMs} ms`,
          isMe ? "draw" : "hold",
          2100
        );
      }
      break;
    }

    case "target_spawn":
      range.spawnTarget(msg.target);
      break;

    case "target_expire":
      range.removeTarget(msg.targetId, false);
      break;

    case "target_hit": {
      const isMine = msg.playerId === net.playerId;
      range.removeTarget(msg.targetId, true);
      if (msg.zone === "noshoot") {
        audio.playPenalty();
      } else if (msg.zone === "steel") {
        audio.playSteelPing();
      } else {
        audio.playPaperHit(msg.zone === "headshot");
      }
      const label = isMine
        ? (msg.points >= 0 ? `+${msg.points} ${msg.zone.toUpperCase()}` : `${msg.points} NO-SHOOT`)
        : `${msg.playerName.slice(0, 8)} HIT`;
      range.triggerHitFX(msg.x, msg.y, msg.zone, label, isMine);
      break;
    }

    case "opponent_cursor":
      range.setOpponentAim(msg.x, msg.y, findOpponentName());
      break;

    case "opponent_shot":
      audio.playShot(true);
      range.triggerShotFX(msg.x, msg.y, true);
      break;

    case "player_left":
      range.clearOpponent();
      range.clearTargets();
      showCallout("OPPONENT LEFT", `${msg.name} disconnected`, "hold", 2000);
      break;

    case "match_over":
      showMatchResults(msg);
      break;
  }
}

function findOpponentName() {
  if (!roomState) return "OPPONENT";
  const opp = roomState.players.find((p) => p.id !== net.playerId);
  return opp ? opp.name : "OPPONENT";
}

function handleRoomState(rs) {
  // Update lobby mode switch highlight
  document.querySelectorAll(".mode-switch").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === rs.mode);
  });

  if (rs.state === "lobby") {
    range.clearTargets();
    if (screen !== "results") {
      setScreen("lobby");
    }
    const me = rs.players.find((p) => p.id === net.playerId);
    myReady = Boolean(me && me.ready);
    btnReady.textContent = myReady ? "CANCEL READY" : "READY UP";
    btnReady.disabled = rs.players.length < 2;

    lobbyPlayersEl.innerHTML = "";
    for (let i = 0; i < 2; i++) {
      const p = rs.players[i];
      const div = document.createElement("div");
      if (p) {
        div.className = "player-slot" + (p.ready ? " ready" : "");
        div.innerHTML = `
          <div class="slot-name">${p.name}${p.id === net.playerId ? " (YOU)" : ""}</div>
          <div class="slot-status">${p.ready ? "READY TO FIRE" : "WAITING"}</div>
        `;
      } else {
        div.className = "player-slot empty";
        div.textContent = "WAITING FOR OPPONENT…";
      }
      lobbyPlayersEl.appendChild(div);
    }
    if (rs.players.length < 2) range.clearOpponent();
    return;
  }

  if (["countdown", "playing", "duel_wait", "duel_draw"].includes(rs.state)) {
    if (screen !== "playing") {
      ammo = MAG_SIZE;
      isReloading = false;
      renderAmmo();
      range.clearDecals();
      setScreen("playing");
    }
    hudOppBox.classList.remove("hidden");
    hudMode.textContent = rs.mode === "duel" ? `DUEL • FIRST TO ${rs.duelToWin}` : "TARGET RACE";
    if (rs.mode === "race" && rs.state === "playing") {
      localRaceTimerMs = rs.timeRemainingMs;
      localRaceLastTs = performance.now();
    } else if (rs.mode === "duel") {
      hudTimer.textContent = `R${rs.duelRound}`;
    }

    const me = rs.players.find((p) => p.id === net.playerId);
    const opp = rs.players.find((p) => p.id !== net.playerId);
    if (me) {
      hudMyName.textContent = me.name;
      hudMyScore.textContent = rs.mode === "duel" ? String(me.roundsWon) : String(me.score);
      hudMySub.textContent = rs.mode === "duel"
        ? (me.avgReactionMs ? `AVG ${me.avgReactionMs}ms` : "READY")
        : `ACC ${me.accuracy}% • x${me.streak}`;
    }
    if (opp) {
      hudOppName.textContent = opp.name;
      hudOppScore.textContent = rs.mode === "duel" ? String(opp.roundsWon) : String(opp.score);
      hudOppSub.textContent = rs.mode === "duel"
        ? (opp.avgReactionMs ? `AVG ${opp.avgReactionMs}ms` : "READY")
        : `ACC ${opp.accuracy}% • x${opp.streak}`;
    }
  }
}

function showMatchResults(msg) {
  audio.playTimerBuzzer();
  resultsModeTag.textContent = msg.mode === "duel" ? "QUICK-DRAW DUEL COMPLETE" : "TARGET RACE COMPLETE";
  if (msg.winnerId === null) {
    resultsTitleEl.textContent = "DRAW";
  } else if (msg.winnerId === net.playerId) {
    resultsTitleEl.textContent = "VICTORY";
  } else {
    resultsTitleEl.textContent = "DEFEAT";
  }

  resultsTableEl.innerHTML = "";
  const sorted = [...msg.players].sort((a, b) =>
    msg.mode === "duel" ? b.roundsWon - a.roundsWon : b.score - a.score
  );
  sorted.forEach((p) => {
    const row = document.createElement("div");
    row.className = "result-card" + (p.id === msg.winnerId ? " winner" : "");
    row.innerHTML = `
      <div class="rc-name">${p.name}${p.id === net.playerId ? " (YOU)" : ""}</div>
      <div class="rc-metric"><span>${msg.mode === "duel" ? "ROUNDS" : "SCORE"}</span><strong>${msg.mode === "duel" ? p.roundsWon : p.score}</strong></div>
      <div class="rc-metric"><span>ACC</span><strong>${p.accuracy}%</strong></div>
      <div class="rc-metric"><span>${msg.mode === "duel" ? "AVG DRAW" : "HEADSHOTS"}</span><strong>${msg.mode === "duel" ? (p.avgReactionMs ? p.avgReactionMs + "ms" : "—") : p.headshots}</strong></div>
      <div class="rc-metric"><span>BEST STK</span><strong>${p.bestStreak}</strong></div>
    `;
    resultsTableEl.appendChild(row);
  });

  btnRematch.textContent = "READY FOR REMATCH";
  setScreen("results");
}

// ---------------------------------------------------------------------------
// Button Wiring
// ---------------------------------------------------------------------------

document.querySelectorAll(".mode-opt").forEach((btn) => {
  btn.addEventListener("click", () => {
    selectedMode = btn.dataset.mode;
    document.querySelectorAll(".mode-opt").forEach((b) => b.classList.toggle("active", b === btn));
  });
});

document.querySelectorAll(".mode-switch").forEach((btn) => {
  btn.addEventListener("click", () => {
    net.setMode(btn.dataset.mode);
  });
});

btnCreateRoom.addEventListener("click", () => {
  audio.unlock();
  net.createRoom(getCallsign(), selectedMode);
});

btnJoinRoom.addEventListener("click", () => {
  audio.unlock();
  const code = inputCode.value.trim().toUpperCase();
  if (!code) {
    showError("Enter a room code to join.");
    return;
  }
  net.joinRoom(code, getCallsign());
});

inputCode.addEventListener("keydown", (e) => {
  if (e.key === "Enter") btnJoinRoom.click();
});

btnSolo.addEventListener("click", startSoloRange);

btnReady.addEventListener("click", () => {
  audio.unlock();
  net.setReady(!myReady);
});

btnCopyCode.addEventListener("click", () => {
  const code = lobbyCodeEl.textContent.trim();
  navigator.clipboard?.writeText(code).catch(() => {});
  btnCopyCode.textContent = "COPIED!";
  setTimeout(() => (btnCopyCode.textContent = "COPY CODE"), 1200);
});

btnCopyLink.addEventListener("click", () => {
  const code = lobbyCodeEl.textContent.trim();
  const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname);
  const base =
    isLocal && serverInfo && serverInfo.lanIp && serverInfo.lanIp !== "127.0.0.1"
      ? `http://${serverInfo.lanIp}:${serverInfo.port}`
      : window.location.origin;
  const link = `${base}/?room=${encodeURIComponent(code)}`;
  navigator.clipboard?.writeText(link).catch(() => {});
  btnCopyLink.textContent = "LINK COPIED!";
  setTimeout(() => (btnCopyLink.textContent = "COPY LINK"), 1200);
});

// Pre-fill room code if user opened a shared invite link (?room=XXXXX)
try {
  const urlRoom = new URLSearchParams(window.location.search).get("room");
  if (urlRoom) {
    inputCode.value = urlRoom.trim().toUpperCase().slice(0, 6);
    inputCode.focus();
  }
} catch {}

btnLeaveRoom.addEventListener("click", () => {
  net.leaveRoom();
});

btnRematch.addEventListener("click", () => {
  audio.unlock();
  if (!roomState) {
    startSoloRange();
    return;
  }
  net.setReady(true);
  setScreen("lobby");
});

btnResultsLeave.addEventListener("click", () => {
  stopSolo();
  if (roomState) {
    net.leaveRoom();
  } else {
    setScreen("menu");
  }
});

btnExitMatch.addEventListener("click", () => {
  stopSolo();
  if (roomState) {
    net.leaveRoom();
  } else {
    range.clearTargets();
    setScreen("menu");
  }
});

btnReload.addEventListener("click", startReload);

btnMute.addEventListener("click", () => {
  audio.setMuted(!audio.muted);
  btnMute.textContent = audio.muted ? "SFX OFF" : "SFX ON";
});
