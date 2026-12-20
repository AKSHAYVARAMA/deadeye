/**
 * Realistic tactical indoor shooting range canvas renderer & target hit detector.
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export class RangeCanvas {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.width = 1280;
    this.height = 720;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.targets = new Map(); // id -> target obj
    this.decals = [];         // persistent backstop bullet holes
    this.particles = [];      // sparks, cardboard bits, smoke
    this.casings = [];        // ejected spinning brass
    this.popups = [];         // floating score texts
    this.hitAnimations = [];  // falling/knocked steel & fading claimed targets

    // Reticles (normalized 0..1)
    this.myAim = { x: 0.5, y: 0.5, active: true };
    this.oppAim = { x: 0.5, y: 0.5, active: false, name: "OPPONENT", targetX: 0.5, targetY: 0.5 };
    this.oppShotFlash = null;

    // Feedback juice
    this.recoil = 0;
    this.hitMarker = 0;
    this.hitMarkerColor = "#e6eaee";
    this.muzzleFlash = 0;
    this.reloading = false;
    this.reloadProgress = 0;
    this.duelBanner = null; // optional subtle range-floor light color ("wait" | "draw")
    this.gunPoseLocked = false;
    this.inputMode = "mouse"; // "camera" | "mouse"

    this.lastTs = performance.now();
    this.rafId = null;

    this._onResize = () => this.resize();
    window.addEventListener("resize", this._onResize);
    this.resize();
    this._startLoop();
  }

  destroy() {
    window.removeEventListener("resize", this._onResize);
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }

  resize() {
    const rect = this.canvas.parentElement?.getBoundingClientRect() || {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    this.width = Math.max(320, Math.floor(rect.width));
    this.height = Math.max(240, Math.floor(rect.height));
    this.canvas.width = Math.floor(this.width * this.dpr);
    this.canvas.height = Math.floor(this.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  setMyAim(nx, ny) {
    this.myAim.x = clamp(nx, 0, 1);
    this.myAim.y = clamp(ny, 0, 1);
    this.myAim.active = true;
  }

  setOpponentAim(nx, ny, name) {
    this.oppAim.targetX = clamp(nx, 0, 1);
    this.oppAim.targetY = clamp(ny, 0, 1);
    this.oppAim.active = true;
    if (name) this.oppAim.name = name;
  }

  clearOpponent() {
    this.oppAim.active = false;
  }

  setReloadState(active, progress = 0) {
    this.reloading = active;
    this.reloadProgress = clamp(progress, 0, 1);
  }

  setDuelLight(mode) {
    this.duelBanner = mode; // null | "wait" | "draw"
  }

  spawnTarget(t) {
    const now = performance.now();
    this.targets.set(t.id, {
      id: t.id,
      kind: t.kind || "silhouette",
      x: t.x,
      y: t.y,
      depth: t.depth || 0.9,
      vx: t.vx || 0,
      ttl: (t.ttl || 4.0) * 1000,
      spawnedAt: now,
      scaleIn: 0,
      wobble: 0,
    });
  }

  removeTarget(id, animate = false) {
    const t = this.targets.get(id);
    if (!t) return;
    if (animate) {
      this.hitAnimations.push({
        ...t,
        animTime: 0,
        duration: 420,
      });
    }
    this.targets.delete(id);
  }

  clearTargets() {
    this.targets.clear();
    this.hitAnimations = [];
  }

  clearDecals() {
    this.decals = [];
  }

  _targetRadiusPx(t) {
    const base = Math.min(this.width, this.height) * 0.085;
    return base * t.depth;
  }

  /**
   * Checks normalized aim point against active targets (front-most first).
   * Returns { targetId, zone, kind, x, y } or null on miss.
   */
  hitTest(nx, ny) {
    const px = nx * this.width;
    const py = ny * this.height;

    const list = Array.from(this.targets.values()).sort((a, b) => b.depth - a.depth);
    for (const t of list) {
      const tx = t.x * this.width;
      const ty = t.y * this.height;
      const r = this._targetRadiusPx(t);

      if (t.kind === "steel" || t.kind === "duel_plate") {
        const pr = t.kind === "duel_plate" ? r * 0.85 : r * 0.72;
        const dist = Math.hypot(px - tx, py - ty);
        if (dist <= pr * 1.08) {
          return { targetId: t.id, zone: dist <= pr * 0.35 ? "bullseye" : "steel", kind: t.kind, x: nx, y: ny };
        }
      } else {
        // Silhouette / mover / noshoot anatomy: head box + torso box
        const headX = tx;
        const headY = ty - r * 0.92;
        const headRx = r * 0.28;
        const headRy = r * 0.32;
        const dxH = (px - headX) / headRx;
        const dyH = (py - headY) / headRy;
        if (dxH * dxH + dyH * dyH <= 1.15) {
          return {
            targetId: t.id,
            zone: t.kind === "noshoot" ? "noshoot" : "headshot",
            kind: t.kind,
            x: nx,
            y: ny,
          };
        }

        // Torso bounding box
        const torsoW = r * 0.72;
        const torsoTop = ty - r * 0.56;
        const torsoBot = ty + r * 0.92;
        if (Math.abs(px - tx) <= torsoW && py >= torsoTop && py <= torsoBot) {
          const isAZone = Math.abs(px - tx) <= torsoW * 0.42 && py >= ty - r * 0.32 && py <= ty + r * 0.48;
          const zone = t.kind === "noshoot"
            ? "noshoot"
            : t.kind === "mover"
              ? "mover"
              : isAZone
                ? "bullseye"
                : "outer";
          return { targetId: t.id, zone, kind: t.kind, x: nx, y: ny };
        }
      }
    }
    return null;
  }

  triggerShotFX(nx, ny, isOpponent = false) {
    const px = nx * this.width;
    const py = ny * this.height;

    if (isOpponent) {
      this.oppShotFlash = { x: px, y: py, life: 1.0 };
      this._spawnSparks(px, py, "#90cdf4", 6);
      return;
    }

    this.recoil = Math.min(1.0, this.recoil + 0.85);
    this.muzzleFlash = 1.0;

    // Stamp bullet hole onto backstop
    this.decals.push({ x: nx, y: ny, r: 2.5 + Math.random() * 1.4, life: 1 });
    if (this.decals.length > 48) this.decals.shift();

    // Eject spinning brass casing
    this.casings.push({
      x: this.width * 0.58,
      y: this.height * 0.88,
      vx: 140 + Math.random() * 160,
      vy: -260 - Math.random() * 140,
      rot: Math.random() * Math.PI,
      vrot: 10 + Math.random() * 14,
      life: 1.8,
    });
  }

  triggerHitFX(nx, ny, zone, label, isMine = true) {
    const px = nx * this.width;
    const py = ny * this.height;

    if (isMine) {
      this.hitMarker = 1.0;
      this.hitMarkerColor =
        zone === "noshoot"
          ? "#ef5350"
          : zone === "headshot" || zone === "bullseye"
            ? "#ffd166"
            : "#6ee78b";
    }

    if (zone === "steel") {
      this._spawnSparks(px, py, "#ffd166", 18);
    } else if (zone === "noshoot") {
      this._spawnSparks(px, py, "#ef5350", 12);
    } else {
      this._spawnSparks(px, py, "#d9b99b", 10);
    }

    if (label) {
      this.popups.push({
        x: px,
        y: py - 14,
        text: label,
        color:
          zone === "noshoot"
            ? "#ff6b6b"
            : !isMine
              ? "#93c5fd"
              : zone === "headshot"
                ? "#ffd166"
                : "#86efac",
        life: 1.0,
        vy: -55,
      });
    }
  }

  _spawnSparks(px, py, color, count) {
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 70 + Math.random() * 240;
      this.particles.push({
        x: px,
        y: py,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 40,
        size: 1.8 + Math.random() * 2.5,
        color,
        life: 0.35 + Math.random() * 0.35,
        maxLife: 0.7,
      });
    }
  }

  _startLoop() {
    const tick = (ts) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - this.lastTs) / 1000));
      this.lastTs = ts;
      this._update(dt, ts);
      this._render(ts);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _update(dt, now) {
    this.recoil = Math.max(0, this.recoil - dt * 5.2);
    this.muzzleFlash = Math.max(0, this.muzzleFlash - dt * 11.0);
    this.hitMarker = Math.max(0, this.hitMarker - dt * 3.8);

    // Smooth opponent reticle
    this.oppAim.x += (this.oppAim.targetX - this.oppAim.x) * Math.min(1, dt * 16);
    this.oppAim.y += (this.oppAim.targetY - this.oppAim.y) * Math.min(1, dt * 16);

    if (this.oppShotFlash) {
      this.oppShotFlash.life -= dt * 5;
      if (this.oppShotFlash.life <= 0) this.oppShotFlash = null;
    }

    // Update targets
    for (const t of this.targets.values()) {
      t.scaleIn = Math.min(1, t.scaleIn + dt * 7.5);
      if (t.vx) {
        t.x += t.vx * dt;
        if (t.x < 0.16) {
          t.x = 0.16;
          t.vx = Math.abs(t.vx);
        } else if (t.x > 0.84) {
          t.x = 0.84;
          t.vx = -Math.abs(t.vx);
        }
      }
      t.remainingFrac = Math.max(0, 1 - (now - t.spawnedAt) / t.ttl);
    }

    // Knockdown animations
    this.hitAnimations = this.hitAnimations.filter((a) => {
      a.animTime += dt * 1000;
      return a.animTime < a.duration;
    });

    // Sparks
    this.particles = this.particles.filter((p) => {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 420 * dt;
      p.life -= dt;
      return p.life > 0;
    });

    // Brass casings
    this.casings = this.casings.filter((c) => {
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.vy += 760 * dt;
      c.rot += c.vrot * dt;
      if (c.y > this.height - 20) {
        c.y = this.height - 20;
        c.vy *= -0.35;
        c.vx *= 0.65;
        c.vrot *= 0.6;
      }
      c.life -= dt;
      return c.life > 0;
    });

    // Score popups
    this.popups = this.popups.filter((p) => {
      p.y += p.vy * dt;
      p.vy *= 0.94;
      p.life -= dt * 1.15;
      return p.life > 0;
    });
  }

  _render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    ctx.save();
    // Apply subtle vertical recoil kick to the scene
    const kickY = this.recoil * 9;
    const kickX = Math.sin(performance.now() * 0.08) * this.recoil * 2.5;
    ctx.translate(kickX, kickY);

    this._drawIndoorRange(ctx, w, h);
    this._drawDecals(ctx, w, h);

    // Draw knocked-down animations behind active targets
    for (const a of this.hitAnimations) {
      this._drawKnockedTarget(ctx, a);
    }

    // Draw active targets sorted back-to-front
    const sorted = Array.from(this.targets.values()).sort((a, b) => a.depth - b.depth);
    for (const t of sorted) {
      this._drawTarget(ctx, t);
    }

    this._drawParticles(ctx);
    this._drawCasings(ctx);
    this._drawOpponentShotFlash(ctx);
    this._drawPopups(ctx);

    ctx.restore();

    // Subtle muzzle flash illumination at bottom edge
    if (this.muzzleFlash > 0) {
      const grad = ctx.createRadialGradient(w * 0.5, h * 1.02, 10, w * 0.5, h * 0.92, h * 0.55);
      grad.addColorStop(0, `rgba(255, 210, 110, ${this.muzzleFlash * 0.28})`);
      grad.addColorStop(1, "rgba(255, 160, 40, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }

    // Reticles drawn un-shaken so aiming stays crystal clear
    if (this.oppAim.active) {
      this._drawOpponentReticle(ctx, this.oppAim.x * w, this.oppAim.y * h);
    }
    if (this.myAim.active) {
      this._drawMyReticle(ctx, this.myAim.x * w, this.myAim.y * h);
    }
  }

  _drawIndoorRange(ctx, w, h) {
    // Deep back wall base
    const backGrad = ctx.createLinearGradient(0, 0, 0, h);
    backGrad.addColorStop(0, "#101419");
    backGrad.addColorStop(0.55, "#192027");
    backGrad.addColorStop(1, "#0d1014");
    ctx.fillStyle = backGrad;
    ctx.fillRect(0, 0, w, h);

    // Backstop berm trapezoid
    const wallTop = h * 0.16;
    const wallBot = h * 0.78;
    const wallLeft = w * 0.08;
    const wallRight = w * 0.92;

    // Angled side walls with acoustic baffles
    ctx.fillStyle = "#14191f";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(wallLeft, wallTop);
    ctx.lineTo(wallLeft, wallBot);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(w, 0);
    ctx.lineTo(wallRight, wallTop);
    ctx.lineTo(wallRight, wallBot);
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();

    // Concrete ceiling perspective
    ctx.fillStyle = "#0e1216";
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(w, 0);
    ctx.lineTo(wallRight, wallTop);
    ctx.lineTo(wallLeft, wallTop);
    ctx.closePath();
    ctx.fill();

    // Recessed overhead range LED lights
    const lightTint =
      this.duelBanner === "draw"
        ? "rgba(92, 232, 130, 0.75)"
        : this.duelBanner === "wait"
          ? "rgba(239, 83, 80, 0.75)"
          : "rgba(245, 224, 180, 0.68)";

    [0.05, 0.105].forEach((ly, idx) => {
      const spread = idx === 0 ? 0.34 : 0.25;
      ctx.fillStyle = lightTint;
      ctx.fillRect(w * (0.5 - spread), h * ly, w * (spread * 2), idx === 0 ? 5 : 4);
      const glow = ctx.createLinearGradient(0, h * ly, 0, h * (ly + 0.22));
      glow.addColorStop(
        0,
        this.duelBanner === "draw"
          ? "rgba(92, 232, 130, 0.12)"
          : this.duelBanner === "wait"
            ? "rgba(239, 83, 80, 0.12)"
            : "rgba(255, 220, 150, 0.08)"
      );
      glow.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = glow;
      ctx.fillRect(w * (0.5 - spread * 1.2), h * ly, w * (spread * 2.4), h * 0.22);
    });

    // Armored steel backstop berm with faint chevron texture
    const bermGrad = ctx.createLinearGradient(0, wallTop, 0, wallBot);
    bermGrad.addColorStop(0, "#1d232a");
    bermGrad.addColorStop(0.7, "#161b20");
    bermGrad.addColorStop(1, "#111519");
    ctx.fillStyle = bermGrad;
    ctx.fillRect(wallLeft, wallTop, wallRight - wallLeft, wallBot - wallTop);

    // Subtle steel plate vertical seams
    ctx.strokeStyle = "rgba(255, 255, 255, 0.04)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) {
      const x = wallLeft + ((wallRight - wallLeft) / 6) * i;
      ctx.beginPath();
      ctx.moveTo(x, wallTop);
      ctx.lineTo(x, wallBot);
      ctx.stroke();
    }

    // Horizontal overhead target rail track
    ctx.strokeStyle = "#2f3842";
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.moveTo(wallLeft, wallTop + 14);
    ctx.lineTo(wallRight, wallTop + 14);
    ctx.stroke();

    // Rubberized backstop floor line
    ctx.fillStyle = "#181d22";
    ctx.beginPath();
    ctx.moveTo(wallLeft, wallBot);
    ctx.lineTo(wallRight, wallBot);
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fill();

    // Hazard stripe at base of backstop
    ctx.fillStyle = "rgba(217, 155, 38, 0.22)";
    ctx.fillRect(wallLeft, wallBot - 4, wallRight - wallLeft, 4);

    // Yardage lines on floor (25M / 15M / 10M)
    ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "right";
    [
      { frac: 0.82, label: "25M" },
      { frac: 0.88, label: "15M" },
      { frac: 0.94, label: "10M" },
    ].forEach((m) => {
      const t = (m.frac - wallBot / h) / (1 - wallBot / h);
      const lx = wallLeft * (1 - t);
      const rx = w - lx;
      ctx.strokeStyle = "rgba(230, 234, 238, 0.08)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(lx, h * m.frac);
      ctx.lineTo(rx, h * m.frac);
      ctx.stroke();
      ctx.fillStyle = "rgba(217, 155, 38, 0.45)";
      ctx.fillText(m.label, rx - 14, h * m.frac - 4);
    });

    // Subtle side wall lane stanchions
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 2;
    [0.03, 0.06].forEach((lx) => {
      ctx.beginPath();
      ctx.moveTo(w * lx, h * 0.08);
      ctx.lineTo(w * lx, h * 0.92);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(w * (1 - lx), h * 0.08);
      ctx.lineTo(w * (1 - lx), h * 0.92);
      ctx.stroke();
    });
  }

  _drawDecals(ctx, w, h) {
    for (const d of this.decals) {
      const x = d.x * w;
      const y = d.y * h;
      ctx.fillStyle = "rgba(8, 10, 12, 0.85)";
      ctx.beginPath();
      ctx.arc(x, y, d.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(180, 188, 196, 0.25)";
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }

  _drawTarget(ctx, t) {
    const x = t.x * this.width;
    const y = t.y * this.height;
    const r = this._targetRadiusPx(t);
    const scale = 0.15 + 0.85 * (1 - Math.pow(1 - t.scaleIn, 3));

    ctx.save();
    ctx.translate(x, y);
    ctx.scale(scale, scale);

    // Overhead hanger wire/rod to rail
    if (t.kind !== "steel" && t.kind !== "duel_plate") {
      ctx.strokeStyle = "rgba(120, 132, 145, 0.55)";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(0, -r * 1.18);
      ctx.lineTo(0, -(y - this.height * 0.16) / scale + 14);
      ctx.stroke();
      if (t.kind === "mover") {
        // Carrier clamp block
        ctx.fillStyle = "#3a4550";
        ctx.fillRect(-10, -r * 1.32, 20, 10);
      }
    }

    if (t.kind === "steel" || t.kind === "duel_plate") {
      const pr = t.kind === "duel_plate" ? r * 0.85 : r * 0.72;
      // Floor pedestal stand
      ctx.fillStyle = "#2b333b";
      ctx.fillRect(-pr * 0.18, pr * 0.7, pr * 0.36, pr * 0.9);
      ctx.fillRect(-pr * 0.55, pr * 1.5, pr * 1.1, pr * 0.16);

      // Subtle rim glow on duel plate
      if (t.kind === "duel_plate") {
        ctx.shadowColor = "rgba(255, 209, 102, 0.45)";
        ctx.shadowBlur = 18;
      }

      // Steel circular disc
      const g = ctx.createRadialGradient(-pr * 0.3, -pr * 0.3, pr * 0.1, 0, 0, pr);
      g.addColorStop(0, "#f5f7fa");
      g.addColorStop(0.55, t.kind === "duel_plate" ? "#f5c249" : "#cfd6de");
      g.addColorStop(1, "#6c757d");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, pr, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;

      ctx.strokeStyle = "#1c2228";
      ctx.lineWidth = 3;
      ctx.stroke();

      // Painted tactical center ring
      ctx.strokeStyle = t.kind === "duel_plate" ? "#1f2428" : "#d94436";
      ctx.lineWidth = Math.max(2, pr * 0.09);
      ctx.beginPath();
      ctx.arc(0, 0, pr * 0.42, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = "#d94436";
      ctx.beginPath();
      ctx.arc(0, 0, pr * 0.16, 0, Math.PI * 2);
      ctx.fill();
    } else if (t.kind === "noshoot") {
      // Clean white/blue no-shoot penalty silhouette
      this._silhouettePath(ctx, r);
      ctx.fillStyle = "#d8e2ec";
      ctx.fill();
      ctx.strokeStyle = "#2b6cb0";
      ctx.lineWidth = 3;
      ctx.stroke();

      // Bold red X + "NO" badge
      ctx.strokeStyle = "#c92a2a";
      ctx.lineWidth = Math.max(3, r * 0.11);
      ctx.beginPath();
      ctx.moveTo(-r * 0.34, -r * 0.2);
      ctx.lineTo(r * 0.34, r * 0.44);
      ctx.moveTo(r * 0.34, -r * 0.2);
      ctx.lineTo(-r * 0.34, r * 0.44);
      ctx.stroke();
    } else {
      // IPSC tactical kraft-cardboard silhouette (or mover)
      this._silhouettePath(ctx, r);
      const cg = ctx.createLinearGradient(-r, -r, r, r);
      if (t.kind === "mover") {
        cg.addColorStop(0, "#d4b483");
        cg.addColorStop(1, "#a47f4d");
      } else {
        cg.addColorStop(0, "#c8a97e");
        cg.addColorStop(1, "#9a7b52");
      }
      ctx.fillStyle = cg;
      ctx.fill();
      ctx.strokeStyle = "#3f3220";
      ctx.lineWidth = 2.5;
      ctx.stroke();

      // Perforated scoring rings (C-zone and A-zone)
      ctx.strokeStyle = "rgba(45, 34, 20, 0.45)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(-r * 0.45, -r * 0.42, r * 0.9, r * 1.08);
      ctx.setLineDash([]);

      // High-contrast A-Zone center box
      ctx.fillStyle = t.kind === "mover" ? "rgba(217, 68, 54, 0.78)" : "rgba(35, 30, 24, 0.22)";
      ctx.fillRect(-r * 0.28, -r * 0.30, r * 0.56, r * 0.72);
      ctx.strokeStyle = t.kind === "mover" ? "#ffd166" : "rgba(35, 30, 24, 0.55)";
      ctx.strokeRect(-r * 0.28, -r * 0.30, r * 0.56, r * 0.72);

      // Head A-zone indicator
      ctx.strokeStyle = "rgba(217, 68, 54, 0.75)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, -r * 0.92, r * 0.14, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Subtle lifetime decay bar under target
    if (t.remainingFrac !== undefined && t.kind !== "duel_plate") {
      const bw = r * 1.1;
      ctx.fillStyle = "rgba(0,0,0,0.5)";
      ctx.fillRect(-bw / 2, r * 1.06, bw, 4);
      ctx.fillStyle = t.remainingFrac < 0.3 ? "#ef5350" : "#d99b26";
      ctx.fillRect(-bw / 2, r * 1.06, bw * t.remainingFrac, 4);
    }

    ctx.restore();
  }

  _silhouettePath(ctx, r) {
    ctx.beginPath();
    // Head
    ctx.roundRect(-r * 0.25, -r * 1.22, r * 0.5, r * 0.56, r * 0.12);
    // Torso octagon
    ctx.moveTo(-r * 0.48, -r * 0.56);
    ctx.lineTo(r * 0.48, -r * 0.56);
    ctx.lineTo(r * 0.72, -r * 0.26);
    ctx.lineTo(r * 0.72, r * 0.76);
    ctx.lineTo(r * 0.54, r * 0.92);
    ctx.lineTo(-r * 0.54, r * 0.92);
    ctx.lineTo(-r * 0.72, r * 0.76);
    ctx.lineTo(-r * 0.72, -r * 0.26);
    ctx.closePath();
  }

  _drawKnockedTarget(ctx, a) {
    const p = a.animTime / a.duration;
    const x = a.x * this.width;
    const y = a.y * this.height;
    const r = this._targetRadiusPx(a);
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - p);
    ctx.translate(x, y + p * r * 0.85);
    ctx.scale(1, Math.max(0.12, 1 - p * 0.92));
    ctx.fillStyle = a.kind === "steel" || a.kind === "duel_plate" ? "#cfd6de" : "#b89668";
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.68, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  _drawParticles(ctx) {
    for (const p of this.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
    }
    ctx.globalAlpha = 1;
  }

  _drawCasings(ctx) {
    for (const c of this.casings) {
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(c.rot);
      ctx.globalAlpha = Math.min(1, c.life);
      ctx.fillStyle = "#e0b354";
      ctx.fillRect(-5, -2.2, 10, 4.4);
      ctx.fillStyle = "#9c7221";
      ctx.fillRect(-5, -2.2, 2.2, 4.4);
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  _drawOpponentShotFlash(ctx) {
    if (!this.oppShotFlash) return;
    const f = this.oppShotFlash;
    ctx.save();
    ctx.strokeStyle = `rgba(147, 197, 253, ${f.life})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(f.x, f.y, (1 - f.life) * 28 + 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  _drawPopups(ctx) {
    ctx.save();
    ctx.textAlign = "center";
    ctx.font = "700 16px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (const p of this.popups) {
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fillStyle = "rgba(0,0,0,0.65)";
      ctx.fillText(p.text, p.x + 1, p.y + 1);
      ctx.fillStyle = p.color;
      ctx.fillText(p.text, p.x, p.y);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  _drawOpponentReticle(ctx, x, y) {
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = "rgba(125, 195, 255, 0.55)";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(0, 0, 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "rgba(125, 195, 255, 0.7)";
    ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText(this.oppAim.name.slice(0, 10), 0, -20);
    ctx.restore();
  }

  _drawMyReticle(ctx, x, y) {
    const spread = 12 + this.recoil * 16;
    const isLocked = this.inputMode === "camera" && this.gunPoseLocked;
    const color = this.reloading
      ? "#f59e0b"
      : this.inputMode === "camera"
        ? isLocked
          ? "#6ee78b"
          : "#d99b26"
        : "#f0b429";

    ctx.save();
    ctx.translate(x, y);

    // Outer tactical circle
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(0, 0, spread, 0, Math.PI * 2);
    ctx.stroke();

    // Crosshair ticks
    const tick = 8;
    ctx.beginPath();
    ctx.moveTo(-spread - tick, 0);
    ctx.lineTo(-spread + 3, 0);
    ctx.moveTo(spread - 3, 0);
    ctx.lineTo(spread + tick, 0);
    ctx.moveTo(0, -spread - tick);
    ctx.lineTo(0, -spread + 3);
    ctx.moveTo(0, spread - 3);
    ctx.lineTo(0, spread + tick);
    ctx.stroke();

    // Center red-dot optic point
    ctx.fillStyle = this.reloading ? "#f59e0b" : "#ff4d4f";
    ctx.beginPath();
    ctx.arc(0, 0, 2.6, 0, Math.PI * 2);
    ctx.fill();

    // Reload ring around crosshair
    if (this.reloading) {
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, spread + 10, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * this.reloadProgress);
      ctx.stroke();
    }

    // Crisp X hit-marker confirmation
    if (this.hitMarker > 0) {
      ctx.strokeStyle = this.hitMarkerColor;
      ctx.globalAlpha = this.hitMarker;
      ctx.lineWidth = 2.4;
      const h1 = 6;
      const h2 = 16;
      ctx.beginPath();
      ctx.moveTo(-h2, -h2); ctx.lineTo(-h1, -h1);
      ctx.moveTo(h2, -h2);  ctx.lineTo(h1, -h1);
      ctx.moveTo(-h2, h2);  ctx.lineTo(-h1, h1);
      ctx.moveTo(h2, h2);   ctx.lineTo(h1, h1);
      ctx.stroke();
    }

    ctx.restore();
  }
}
