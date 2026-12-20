/**
 * Lightweight WebSocket client wrapper for DEADEYE RANGE multiplayer rooms.
 */

export class RangeNetwork {
  constructor(onMessage, onStatusChange) {
    this.onMessage = onMessage;
    this.onStatusChange = onStatusChange;
    this.ws = null;
    this.connected = false;
    this.playerId = null;
    this.playerName = "SHOOTER";
    this.lastCursorSentAt = 0;
    this.pingTimer = null;
    this.rttMs = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = 1200;
  }

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws`;
    this._setStatus("connecting");

    try {
      this.ws = new WebSocket(url);
    } catch {
      this._setStatus("offline");
      this._scheduleReconnect();
      return;
    }

    this.ws.addEventListener("open", () => {
      this.connected = true;
      this.reconnectDelayMs = 1200;
      this._setStatus("connected");
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.connected) this.send({ type: "ping", t: performance.now() });
      }, 4000);
    });

    this.ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "welcome") {
        this.playerId = msg.id;
        this.playerName = msg.name;
      } else if (msg.type === "pong" && typeof msg.t === "number") {
        this.rttMs = Math.round(performance.now() - msg.t);
        return;
      }
      if (this.onMessage) this.onMessage(msg);
    });

    this.ws.addEventListener("close", () => {
      this.connected = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this._setStatus("disconnected");
      this._scheduleReconnect();
    });

    this.ws.addEventListener("error", () => {
      this._setStatus("offline");
    });
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelayMs);
    this.reconnectDelayMs = Math.min(8000, Math.round(this.reconnectDelayMs * 1.5));
  }

  _setStatus(status) {
    if (this.onStatusChange) this.onStatusChange(status);
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  sendCursor(x, y) {
    const now = performance.now();
    if (now - this.lastCursorSentAt < 40) return; // ~25 Hz max
    this.lastCursorSentAt = now;
    this.send({ type: "cursor", x, y });
  }

  createRoom(name, mode) {
    this.send({ type: "create_room", name, mode });
  }

  joinRoom(code, name) {
    this.send({ type: "join_room", code, name });
  }

  leaveRoom() {
    this.send({ type: "leave_room" });
  }

  setMode(mode) {
    this.send({ type: "set_mode", mode });
  }

  setReady(ready) {
    this.send({ type: "set_ready", ready });
  }

  setName(name) {
    this.send({ type: "set_name", name });
  }

  sendShot({ x, y, targetId, zone }) {
    this.send({ type: "shot", x, y, targetId: targetId || null, zone: zone || "miss" });
  }
}
