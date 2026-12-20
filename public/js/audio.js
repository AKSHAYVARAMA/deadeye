/**
 * Procedural Web Audio tactical sound engine.
 * Synthesizes realistic indoor range gunshots, steel pings, reloads,
 * brass clinks, paper thuds, and shot-timer buzzers.
 */

export class TacticalAudio {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.noiseBuffer = null;
    this.reverbBuffer = null;
  }

  unlock() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this._buildNoiseBuffer();
      this._buildIndoorReverb();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
  }

  _buildNoiseBuffer() {
    const sampleRate = this.ctx.sampleRate;
    const length = sampleRate * 1.5;
    const buffer = this.ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = buffer;
  }

  _buildIndoorReverb() {
    const sampleRate = this.ctx.sampleRate;
    const length = Math.floor(sampleRate * 0.55);
    const impulse = this.ctx.createBuffer(2, length, sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const decay = Math.pow(1 - i / length, 2.8);
        data[i] = (Math.random() * 2 - 1) * decay * 0.45;
      }
    }
    this.reverbBuffer = impulse;
  }

  _ready() {
    if (this.muted) return false;
    if (!this.ctx) this.unlock();
    return Boolean(this.ctx && this.ctx.state !== "suspended");
  }

  playShot(isOpponent = false) {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const vol = isOpponent ? 0.22 : 0.72;

    // Main transient noise crack
    const noise = this.ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(isOpponent ? 900 : 1250, now);
    bp.frequency.exponentialRampToValueAtTime(280, now + 0.14);
    bp.Q.value = 0.7;

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

    noise.connect(bp);
    bp.connect(gain);
    gain.connect(this.ctx.destination);

    // Indoor range slap echo
    if (this.reverbBuffer) {
      const rev = this.ctx.createConvolver();
      rev.buffer = this.reverbBuffer;
      const revGain = this.ctx.createGain();
      revGain.gain.value = isOpponent ? 0.15 : 0.34;
      gain.connect(rev);
      rev.connect(revGain);
      revGain.connect(this.ctx.destination);
    }

    noise.start(now);
    noise.stop(now + 0.18);

    // Low-end muzzle thump
    const osc = this.ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(isOpponent ? 130 : 165, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.085);

    const oscGain = this.ctx.createGain();
    oscGain.gain.setValueAtTime(vol * 0.85, now);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.095);

    osc.connect(oscGain);
    oscGain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.1);

    // Subtle brass casing clink shortly after
    if (!isOpponent) {
      this._scheduleBrassClink(now + 0.42 + Math.random() * 0.18);
    }
  }

  _scheduleBrassClink(t) {
    const osc = this.ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(4200 + Math.random() * 600, t);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.035, t);
    g.gain.exponentialRampToValueAtTime(0.0005, t + 0.06);
    osc.connect(g);
    g.connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + 0.07);
  }

  playSteelPing() {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const freqs = [1680, 2540, 3810];
    freqs.forEach((f, idx) => {
      const osc = this.ctx.createOscillator();
      osc.type = idx === 0 ? "triangle" : "sine";
      osc.frequency.setValueAtTime(f + (Math.random() - 0.5) * 40, now);
      osc.frequency.exponentialRampToValueAtTime(f * 0.96, now + 0.45);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(idx === 0 ? 0.22 : 0.09 / idx, now);
      g.gain.exponentialRampToValueAtTime(0.0008, now + (idx === 0 ? 0.48 : 0.3));
      osc.connect(g);
      g.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.52);
    });
  }

  playPaperHit(isHeadshot = false) {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const noise = this.ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const lp = this.ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.setValueAtTime(isHeadshot ? 1800 : 750, now);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.28, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

    noise.connect(lp);
    lp.connect(g);
    g.connect(this.ctx.destination);
    noise.start(now);
    noise.stop(now + 0.09);

    if (isHeadshot) {
      const chime = this.ctx.createOscillator();
      chime.type = "sine";
      chime.frequency.setValueAtTime(880, now);
      chime.frequency.setValueAtTime(1320, now + 0.045);
      const cg = this.ctx.createGain();
      cg.gain.setValueAtTime(0.16, now);
      cg.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
      chime.connect(cg);
      cg.connect(this.ctx.destination);
      chime.start(now);
      chime.stop(now + 0.26);
    }
  }

  playPenalty() {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(170, now);
    osc.frequency.linearRampToValueAtTime(115, now + 0.35);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.2, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
    osc.connect(g);
    g.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.4);
  }

  playDryFire() {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.type = "square";
    osc.frequency.setValueAtTime(1400, now);
    osc.frequency.exponentialRampToValueAtTime(300, now + 0.025);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.16, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
    osc.connect(g);
    g.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.035);
  }

  playReload() {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const clicks = [
      { t: 0.0, f: 520, d: 0.05 },   // mag out
      { t: 0.28, f: 380, d: 0.06 },  // mag seat
      { t: 0.56, f: 880, d: 0.09 },  // slide rack
    ];
    clicks.forEach((c) => {
      const osc = this.ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(c.f, now + c.t);
      osc.frequency.exponentialRampToValueAtTime(c.f * 0.55, now + c.t + c.d);
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.22, now + c.t);
      g.gain.exponentialRampToValueAtTime(0.001, now + c.t + c.d);
      osc.connect(g);
      g.connect(this.ctx.destination);
      osc.start(now + c.t);
      osc.stop(now + c.t + c.d + 0.02);
    });
  }

  playBeep(high = false) {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(high ? 1480 : 660, now);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.2, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + (high ? 0.28 : 0.14));
    osc.connect(g);
    g.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
  }

  playTimerBuzzer() {
    if (!this._ready()) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.type = "square";
    osc.frequency.setValueAtTime(2480, now);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.18, now);
    g.gain.setValueAtTime(0.18, now + 0.24);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
    osc.connect(g);
    g.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.34);
  }
}
