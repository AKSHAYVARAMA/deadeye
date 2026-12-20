"""
DEADEYE RANGE — Zero-dependency Python asyncio HTTP + WebSocket (RFC 6455) server.

Serves static frontend files from ./public and provides a real-time 1v1
multiplayer WebSocket server at /ws supporting shareable room codes,
synchronized TARGET RACE, and quick-draw DUEL modes.

Usage:
    python server.py
    python server.py --port 8080 --host 0.0.0.0
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import mimetypes
import os
import random
import socket
import string
import struct
import time
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
PUBLIC_DIR = (Path(__file__).resolve().parent / "public").resolve()
ROOM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")


def get_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"


def gen_code(length: int = 5) -> str:
    return "".join(random.choices(ROOM_ALPHABET, k=length))


# ---------------------------------------------------------------------------
# Minimal RFC 6455 WebSocket Connection
# ---------------------------------------------------------------------------

class WebSocketClient:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, client_id: str):
        self.reader = reader
        self.writer = writer
        self.id = client_id
        self.closed = False
        self.send_lock = asyncio.Lock()

        # Player metadata
        self.name = f"SHOOTER-{client_id[:3].upper()}"
        self.room_code: Optional[str] = None
        self.ready = False

        # Per-match stats
        self.score = 0
        self.hits = 0
        self.shots = 0
        self.headshots = 0
        self.streak = 0
        self.best_streak = 0
        self.penalties = 0
        self.rounds_won = 0
        self.reaction_times: List[int] = []
        self.cursor_x = 0.5
        self.cursor_y = 0.5

    def reset_match_stats(self) -> None:
        self.score = 0
        self.hits = 0
        self.shots = 0
        self.headshots = 0
        self.streak = 0
        self.best_streak = 0
        self.penalties = 0
        self.rounds_won = 0
        self.reaction_times = []

    def public_state(self) -> dict:
        acc = round((self.hits / self.shots) * 100) if self.shots > 0 else 0
        avg_rt = round(sum(self.reaction_times) / len(self.reaction_times)) if self.reaction_times else None
        return {
            "id": self.id,
            "name": self.name,
            "ready": self.ready,
            "score": self.score,
            "hits": self.hits,
            "shots": self.shots,
            "headshots": self.headshots,
            "accuracy": acc,
            "streak": self.streak,
            "bestStreak": self.best_streak,
            "penalties": self.penalties,
            "roundsWon": self.rounds_won,
            "avgReactionMs": avg_rt,
        }

    async def send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            return
        async with self.send_lock:
            if self.closed:
                return
            header = bytearray()
            header.append(0x80 | (opcode & 0x0F))
            length = len(payload)
            if length < 126:
                header.append(length)
            elif length < 65536:
                header.append(126)
                header.extend(struct.pack("!H", length))
            else:
                header.append(127)
                header.extend(struct.pack("!Q", length))
            try:
                self.writer.write(bytes(header) + payload)
                await self.writer.drain()
            except Exception:
                self.closed = True

    async def send_json(self, data: dict) -> None:
        raw = json.dumps(data, separators=(",", ":")).encode("utf-8")
        await self.send_frame(0x1, raw)

    async def read_frame(self) -> Optional[Tuple[int, bytes]]:
        try:
            head = await self.reader.readexactly(2)
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            return None

        b0, b1 = head[0], head[1]
        opcode = b0 & 0x0F
        masked = (b1 & 0x80) != 0
        length = b1 & 0x7F

        if length == 126:
            ext = await self.reader.readexactly(2)
            length = struct.unpack("!H", ext)[0]
        elif length == 127:
            ext = await self.reader.readexactly(8)
            length = struct.unpack("!Q", ext)[0]

        if length > 1_048_576:  # 1 MB guard
            return None

        mask_key = await self.reader.readexactly(4) if masked else b""
        payload = await self.reader.readexactly(length) if length > 0 else b""

        if masked and payload:
            payload = bytes(payload[i] ^ mask_key[i & 3] for i in range(len(payload)))

        return opcode, payload

    async def read_message(self) -> Optional[str]:
        chunks: List[bytes] = []
        current_opcode: Optional[int] = None

        while not self.closed:
            frame = await self.read_frame()
            if frame is None:
                return None
            opcode, payload = frame

            if opcode == 0x8:  # Close
                await self.send_frame(0x8, b"")
                self.closed = True
                return None
            elif opcode == 0x9:  # Ping
                await self.send_frame(0xA, payload)
                continue
            elif opcode == 0xA:  # Pong
                continue
            elif opcode in (0x1, 0x2):
                current_opcode = opcode
                chunks = [payload]
                # Simple non-fragmented frame check; we treat each text frame as complete
                # since browsers typically send unfragmented small JSON messages.
                if current_opcode == 0x1:
                    return payload.decode("utf-8", errors="ignore")
            elif opcode == 0x0 and current_opcode == 0x1:
                chunks.append(payload)
                if len(b"".join(chunks)) > 0:
                    return b"".join(chunks).decode("utf-8", errors="ignore")
        return None

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.writer.close()
            await self.writer.wait_closed()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Game Room State Machine
# ---------------------------------------------------------------------------

@dataclass
class Target:
    id: str
    kind: str  # "silhouette", "steel", "mover", "noshoot", "duel_plate"
    x: float   # normalized 0.14..0.86
    y: float   # normalized 0.28..0.72
    depth: float  # 0.72..1.05 (visual scale)
    vx: float = 0.0
    spawned_at: float = field(default_factory=time.time)
    ttl: float = 4.2
    owner_id: Optional[str] = None  # for duel lane-specific plates
    claimed: bool = False
    expires_at: float = 0.0

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "kind": self.kind,
            "x": round(self.x, 4),
            "y": round(self.y, 4),
            "depth": round(self.depth, 3),
            "vx": round(self.vx, 4),
            "ttl": round(self.ttl, 2),
            "ownerId": self.owner_id,
            "serverTime": round(time.time() * 1000),
        }


class Room:
    RACE_DURATION = 60.0
    DUEL_ROUNDS_TO_WIN = 3

    def __init__(self, code: str, mode: str = "race"):
        self.code = code
        self.mode = mode if mode in ("race", "duel") else "race"
        self.players: List[WebSocketClient] = []
        self.state = "lobby"  # lobby | countdown | playing | duel_wait | duel_draw | finished
        self.targets: Dict[str, Target] = {}
        self.loop_task: Optional[asyncio.Task] = None
        self.target_seq = 0
        self.match_ends_at = 0.0
        self.duel_round = 0
        self.duel_draw_at = 0.0
        self.created_at = time.time()

    def snapshot(self) -> dict:
        return {
            "type": "room_state",
            "code": self.code,
            "mode": self.mode,
            "state": self.state,
            "players": [p.public_state() for p in self.players],
            "duelRound": self.duel_round,
            "duelToWin": self.DUEL_ROUNDS_TO_WIN,
            "raceDuration": self.RACE_DURATION,
            "timeRemainingMs": max(0, int((self.match_ends_at - time.time()) * 1000))
            if self.state == "playing" and self.mode == "race"
            else 0,
        }

    async def broadcast(self, msg: dict, exclude: Optional[str] = None) -> None:
        tasks = [p.send_json(msg) for p in list(self.players) if p.id != exclude and not p.closed]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def broadcast_state(self) -> None:
        await self.broadcast(self.snapshot())

    def stop_loop(self) -> None:
        if self.loop_task and not self.loop_task.done():
            self.loop_task.cancel()
        self.loop_task = None

    def find_player(self, pid: str) -> Optional[WebSocketClient]:
        for p in self.players:
            if p.id == pid:
                return p
        return None

    def other_player(self, pid: str) -> Optional[WebSocketClient]:
        for p in self.players:
            if p.id != pid:
                return p
        return None

    async def add_player(self, client: WebSocketClient) -> bool:
        if len(self.players) >= 2:
            return False
        self.players.append(client)
        client.room_code = self.code
        client.ready = False
        await self.broadcast_state()
        return True

    async def remove_player(self, client: WebSocketClient) -> None:
        if client in self.players:
            self.players.remove(client)
        client.room_code = None
        client.ready = False
        self.stop_loop()
        self.targets.clear()
        if self.players:
            self.state = "lobby"
            for p in self.players:
                p.ready = False
            await self.broadcast({
                "type": "player_left",
                "name": client.name,
            })
            await self.broadcast_state()

    async def set_mode(self, mode: str) -> None:
        if self.state not in ("lobby", "finished"):
            return
        if mode in ("race", "duel"):
            self.mode = mode
            self.state = "lobby"
            for p in self.players:
                p.ready = False
            await self.broadcast_state()

    async def set_ready(self, client: WebSocketClient, ready: bool) -> None:
        if self.state not in ("lobby", "finished"):
            return
        client.ready = ready
        await self.broadcast_state()
        if len(self.players) == 2 and all(p.ready for p in self.players):
            self.start_match()

    def start_match(self) -> None:
        self.stop_loop()
        self.targets.clear()
        for p in self.players:
            p.reset_match_stats()
            p.ready = False
        self.duel_round = 0
        if self.mode == "race":
            self.loop_task = asyncio.create_task(self._run_race_loop())
        else:
            self.loop_task = asyncio.create_task(self._run_duel_loop())

    def _pick_spawn_xy(self, min_dist: float = 0.17) -> Tuple[float, float]:
        active = [t for t in self.targets.values() if not t.claimed]
        for _ in range(25):
            x = random.uniform(0.16, 0.84)
            y = random.uniform(0.32, 0.67)
            if all(((x - t.x) ** 2 + (y - t.y) ** 2) ** 0.5 >= min_dist for t in active):
                return x, y
        return random.uniform(0.16, 0.84), random.uniform(0.32, 0.67)

    async def _spawn_race_target(self) -> None:
        self.target_seq += 1
        tid = f"t{self.target_seq}"
        x, y = self._pick_spawn_xy()

        roll = random.random()
        if roll < 0.42:
            kind = "silhouette"
            depth = random.uniform(0.76, 1.02)
            vx = 0.0
            ttl = random.uniform(3.4, 4.6)
        elif roll < 0.68:
            kind = "steel"
            depth = random.uniform(0.78, 1.04)
            vx = 0.0
            ttl = random.uniform(2.8, 3.9)
        elif roll < 0.86:
            kind = "mover"
            depth = random.uniform(0.80, 0.96)
            x = random.uniform(0.22, 0.78)
            vx = random.choice([-1, 1]) * random.uniform(0.10, 0.18)
            ttl = random.uniform(4.2, 5.4)
        else:
            kind = "noshoot"
            depth = random.uniform(0.80, 0.98)
            vx = 0.0
            ttl = random.uniform(2.5, 3.4)

        now = time.time()
        target = Target(id=tid, kind=kind, x=x, y=y, depth=depth, vx=vx, spawned_at=now, ttl=ttl, expires_at=now + ttl)
        self.targets[tid] = target
        await self.broadcast({"type": "target_spawn", "target": target.to_dict()})

    async def _run_race_loop(self) -> None:
        try:
            self.state = "countdown"
            await self.broadcast_state()
            for n in (3, 2, 1):
                await self.broadcast({"type": "countdown", "value": n, "label": "MAKE READY" if n == 3 else "STANDBY"})
                await asyncio.sleep(0.9)
            await self.broadcast({"type": "countdown", "value": 0, "label": "FIRE!"})

            self.state = "playing"
            self.match_ends_at = time.time() + self.RACE_DURATION
            await self.broadcast_state()

            # Initial wave
            for _ in range(3):
                await self._spawn_race_target()

            next_spawn = time.time() + 0.85
            last_tick_broadcast = time.time()

            while time.time() < self.match_ends_at and len(self.players) == 2:
                now = time.time()

                # Expire old targets
                expired_ids = [tid for tid, t in self.targets.items() if not t.claimed and now >= t.expires_at]
                for tid in expired_ids:
                    del self.targets[tid]
                    await self.broadcast({"type": "target_expire", "targetId": tid})

                active_count = sum(1 for t in self.targets.values() if not t.claimed)
                elapsed = self.RACE_DURATION - (self.match_ends_at - now)
                # Slightly intensify spawn cadence as match progresses
                desired_active = 3 if elapsed < 25 else 4
                interval = 0.92 if elapsed < 25 else 0.72

                if active_count < desired_active and now >= next_spawn:
                    await self._spawn_race_target()
                    next_spawn = now + interval

                if now - last_tick_broadcast >= 0.5:
                    last_tick_broadcast = now
                    await self.broadcast({
                        "type": "timer",
                        "timeRemainingMs": max(0, int((self.match_ends_at - now) * 1000)),
                    })

                await asyncio.sleep(0.08)

            self.targets.clear()
            await self._finish_match()
        except asyncio.CancelledError:
            pass

    async def _run_duel_loop(self) -> None:
        try:
            while (
                len(self.players) == 2
                and all(p.rounds_won < self.DUEL_ROUNDS_TO_WIN for p in self.players)
            ):
                self.duel_round += 1
                self.targets.clear()
                self.state = "duel_wait"
                await self.broadcast_state()
                await self.broadcast({
                    "type": "duel_status",
                    "phase": "ready",
                    "round": self.duel_round,
                    "label": f"ROUND {self.duel_round} — HANDS CLEAR",
                })
                await asyncio.sleep(1.5)

                await self.broadcast({
                    "type": "duel_status",
                    "phase": "hold",
                    "round": self.duel_round,
                    "label": "WAIT FOR BUZZER...",
                })

                # Random suspense window before buzzer
                wait_time = random.uniform(1.8, 4.2)
                self._duel_round_winner: Optional[str] = None
                self._duel_false_start = False

                waited = 0.0
                while waited < wait_time:
                    if self._duel_false_start or len(self.players) < 2:
                        break
                    await asyncio.sleep(0.05)
                    waited += 0.05

                if self._duel_false_start:
                    await asyncio.sleep(2.0)
                    continue
                if len(self.players) < 2:
                    return

                # DRAW! Spawn one steel plate in the center-field for the duel
                self.state = "duel_draw"
                self.duel_draw_at = time.time()
                self.target_seq += 1
                tid = f"d{self.target_seq}"
                x = random.uniform(0.28, 0.72)
                y = random.uniform(0.36, 0.62)
                target = Target(
                    id=tid,
                    kind="duel_plate",
                    x=x,
                    y=y,
                    depth=random.uniform(0.84, 1.05),
                    ttl=8.0,
                    expires_at=time.time() + 8.0,
                )
                self.targets[tid] = target
                await self.broadcast({"type": "target_spawn", "target": target.to_dict()})
                await self.broadcast({
                    "type": "duel_status",
                    "phase": "draw",
                    "round": self.duel_round,
                    "label": "DRAW! FIRE!",
                })

                # Wait up to 8s for someone to hit the plate
                deadline = time.time() + 8.0
                while self._duel_round_winner is None and time.time() < deadline and len(self.players) == 2:
                    await asyncio.sleep(0.05)

                if self._duel_round_winner is None:
                    await self.broadcast({
                        "type": "duel_round_result",
                        "winnerId": None,
                        "winnerName": "TIME EXPIRED",
                        "reason": "timeout",
                        "round": self.duel_round,
                    })
                    self.targets.clear()
                await self.broadcast_state()
                await asyncio.sleep(2.2)

            await self._finish_match()
        except asyncio.CancelledError:
            pass

    async def handle_shot(self, shooter: WebSocketClient, data: dict) -> None:
        x = max(0.0, min(1.0, float(data.get("x", 0.5))))
        y = max(0.0, min(1.0, float(data.get("y", 0.5))))
        shooter.shots += 1

        # Broadcast raw shot visuals to opponent immediately
        await self.broadcast(
            {"type": "opponent_shot", "playerId": shooter.id, "x": x, "y": y},
            exclude=shooter.id,
        )

        if self.mode == "duel":
            if self.state == "duel_wait" and not getattr(self, "_duel_false_start", False):
                # Early shot penalty!
                self._duel_false_start = True
                opp = self.other_player(shooter.id)
                if opp:
                    opp.rounds_won += 1
                    opp.score += 100
                    await self.broadcast({
                        "type": "duel_round_result",
                        "winnerId": opp.id,
                        "winnerName": opp.name,
                        "reason": "false_start",
                        "offenderName": shooter.name,
                        "round": self.duel_round,
                    })
                    await self.broadcast_state()
                return

            if self.state != "duel_draw":
                return

            target_id = data.get("targetId")
            target = self.targets.get(target_id) if target_id else None
            if target and not target.claimed and self._duel_round_winner is None:
                target.claimed = True
                rt_ms = max(50, int((time.time() - self.duel_draw_at) * 1000))
                shooter.hits += 1
                shooter.reaction_times.append(rt_ms)
                shooter.rounds_won += 1
                shooter.score += 200
                self._duel_round_winner = shooter.id
                await self.broadcast({
                    "type": "target_hit",
                    "targetId": target.id,
                    "playerId": shooter.id,
                    "playerName": shooter.name,
                    "zone": "steel",
                    "points": 200,
                    "reactionMs": rt_ms,
                    "x": x,
                    "y": y,
                })
                await self.broadcast({
                    "type": "duel_round_result",
                    "winnerId": shooter.id,
                    "winnerName": shooter.name,
                    "reason": "hit",
                    "reactionMs": rt_ms,
                    "round": self.duel_round,
                })
                await self.broadcast_state()
            return

        # TARGET RACE hit validation
        if self.state != "playing":
            return

        target_id = data.get("targetId")
        zone = str(data.get("zone", "hit"))
        if not target_id or target_id not in self.targets:
            shooter.streak = 0
            await self.broadcast_state()
            return

        target = self.targets[target_id]
        if target.claimed:
            # Already claimed by opponent milliseconds earlier
            return

        if target.kind == "noshoot":
            target.claimed = True
            del self.targets[target_id]
            shooter.penalties += 1
            shooter.streak = 0
            shooter.score = max(0, shooter.score - 75)
            await self.broadcast({
                "type": "target_hit",
                "targetId": target.id,
                "playerId": shooter.id,
                "playerName": shooter.name,
                "zone": "noshoot",
                "points": -75,
                "x": x,
                "y": y,
            })
            await self.broadcast_state()
            return

        target.claimed = True
        del self.targets[target_id]
        shooter.hits += 1
        shooter.streak += 1
        shooter.best_streak = max(shooter.best_streak, shooter.streak)

        if target.kind in ("steel", "duel_plate"):
            zone = "bullseye" if zone == "bullseye" else "steel"
        elif target.kind == "mover":
            zone = "headshot" if zone == "headshot" else "mover"

        if zone == "headshot":
            pts = 150
            shooter.headshots += 1
        elif zone == "bullseye":
            pts = 120
        elif zone == "steel":
            pts = 100
        elif zone == "mover":
            pts = 135
        elif zone == "outer":
            pts = 60
        else:
            pts = 90

        # Streak multiplier bonus (+10% per consecutive hit up to +50%)
        bonus = min(50, (shooter.streak - 1) * 10)
        total_pts = pts + bonus
        shooter.score += total_pts

        await self.broadcast({
            "type": "target_hit",
            "targetId": target.id,
            "playerId": shooter.id,
            "playerName": shooter.name,
            "zone": zone,
            "points": total_pts,
            "streak": shooter.streak,
            "x": x,
            "y": y,
        })
        await self.broadcast_state()

    async def _finish_match(self) -> None:
        self.state = "finished"
        winner = None
        draw = False
        if len(self.players) == 2:
            p0, p1 = self.players[0], self.players[1]
            if self.mode == "duel":
                if p0.rounds_won > p1.rounds_won:
                    winner = p0
                elif p1.rounds_won > p0.rounds_won:
                    winner = p1
                else:
                    draw = True
            else:
                if p0.score > p1.score:
                    winner = p0
                elif p1.score > p0.score:
                    winner = p1
                else:
                    draw = True

        await self.broadcast({
            "type": "match_over",
            "mode": self.mode,
            "winnerId": winner.id if winner else None,
            "winnerName": winner.name if winner else ("DRAW" if draw else None),
            "players": [p.public_state() for p in self.players],
        })
        await self.broadcast_state()


# ---------------------------------------------------------------------------
# IRL Camera Laser Tag Room (2–8 players, real-life camera tag over /ws-tag)
# ---------------------------------------------------------------------------

TAG_PRESET_COLORS = [
    {"label": "RED", "hex": "#ef4444", "r": 239, "g": 68, "b": 68},
    {"label": "BLUE", "hex": "#3b82f6", "r": 59, "g": 130, "b": 246},
    {"label": "GREEN", "hex": "#22c55e", "r": 34, "g": 197, "b": 94},
    {"label": "YELLOW", "hex": "#eab308", "r": 234, "g": 179, "b": 8},
    {"label": "ORANGE", "hex": "#f97316", "r": 249, "g": 115, "b": 22},
    {"label": "MAGENTA", "hex": "#ec4899", "r": 236, "g": 72, "b": 153},
    {"label": "CYAN", "hex": "#06b6d4", "r": 6, "g": 182, "b": 212},
    {"label": "WHITE", "hex": "#e5e7eb", "r": 229, "g": 231, "b": 235},
]


class TagPlayer:
    def __init__(self, ws: WebSocketClient, color: dict, team: str):
        self.ws = ws
        self.id = ws.id
        self.name = ws.name
        self.color = color
        self.team = team  # "alpha" | "bravo"
        self.hp = 100
        self.alive = True
        self.respawn_at = 0.0
        self.shield_until = 0.0
        self.last_shot_at = 0.0
        self.kills = 0
        self.deaths = 0
        self.hits = 0
        self.shots = 0
        self.score = 0

    def reset_stats(self) -> None:
        self.hp = 100
        self.alive = True
        self.respawn_at = 0.0
        self.shield_until = 0.0
        self.kills = 0
        self.deaths = 0
        self.hits = 0
        self.shots = 0
        self.score = 0

    def to_dict(self) -> dict:
        now = time.time()
        acc = round((self.hits / self.shots) * 100) if self.shots > 0 else 0
        return {
            "id": self.id,
            "name": self.name,
            "color": self.color,
            "team": self.team,
            "hp": self.hp,
            "alive": self.alive,
            "respawnInMs": max(0, int((self.respawn_at - now) * 1000)) if not self.alive else 0,
            "shielded": now < self.shield_until,
            "kills": self.kills,
            "deaths": self.deaths,
            "hits": self.hits,
            "shots": self.shots,
            "accuracy": acc,
            "score": self.score,
        }


class TagRoom:
    MAX_PLAYERS = 8
    RESPAWN_SECS = 4.0
    SHIELD_SECS = 2.5

    def __init__(self, code: str, host_id: str, mode: str = "ffa", duration: int = 180):
        self.code = code
        self.host_id = host_id
        self.mode = mode if mode in ("ffa", "team") else "ffa"
        self.duration = duration if duration in (120, 180, 300) else 180
        self.state = "lobby"  # lobby | countdown | playing | finished
        self.players: List[TagPlayer] = []
        self.ends_at = 0.0
        self.loop_task: Optional[asyncio.Task] = None
        self.hit_seq = 0
        self.recent_hits: Dict[str, dict] = {}

    def find(self, pid: str) -> Optional[TagPlayer]:
        for p in self.players:
            if p.id == pid:
                return p
        return None

    def _pick_color(self) -> dict:
        used = {p.color.get("label") for p in self.players}
        for c in TAG_PRESET_COLORS:
            if c["label"] not in used:
                return dict(c)
        return dict(TAG_PRESET_COLORS[len(self.players) % len(TAG_PRESET_COLORS)])

    def _pick_team(self) -> str:
        alpha = sum(1 for p in self.players if p.team == "alpha")
        bravo = sum(1 for p in self.players if p.team == "bravo")
        return "alpha" if alpha <= bravo else "bravo"

    def snapshot(self) -> dict:
        now = time.time()
        return {
            "type": "tag_room_state",
            "code": self.code,
            "hostId": self.host_id,
            "mode": self.mode,
            "duration": self.duration,
            "state": self.state,
            "timeRemainingMs": max(0, int((self.ends_at - now) * 1000)) if self.state == "playing" else 0,
            "players": [p.to_dict() for p in self.players],
        }

    async def broadcast(self, msg: dict, exclude: Optional[str] = None) -> None:
        tasks = [p.ws.send_json(msg) for p in list(self.players) if p.id != exclude and not p.ws.closed]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def broadcast_state(self) -> None:
        await self.broadcast(self.snapshot())

    def stop_loop(self) -> None:
        if self.loop_task and not self.loop_task.done():
            self.loop_task.cancel()
        self.loop_task = None

    async def add_player(self, ws: WebSocketClient, custom_color: Optional[dict] = None) -> bool:
        if len(self.players) >= self.MAX_PLAYERS:
            return False
        color = self._sanitize_color(custom_color) if custom_color else self._pick_color()
        tp = TagPlayer(ws, color=color, team=self._pick_team())
        self.players.append(tp)
        ws.room_code = self.code
        await self.broadcast_state()
        return True

    async def remove_player(self, ws: WebSocketClient) -> None:
        tp = self.find(ws.id)
        if not tp:
            return
        self.players.remove(tp)
        ws.room_code = None
        if self.host_id == ws.id and self.players:
            self.host_id = self.players[0].id
        if not self.players:
            self.stop_loop()
            return
        await self.broadcast({"type": "tag_feed", "text": f"{tp.name} left the arena", "kind": "info"})
        await self.broadcast_state()

    def _sanitize_color(self, c: Optional[dict]) -> dict:
        if not isinstance(c, dict):
            return self._pick_color()
        r = max(0, min(255, int(c.get("r", 239))))
        g = max(0, min(255, int(c.get("g", 68))))
        b = max(0, min(255, int(c.get("b", 68))))
        label = str(c.get("label", "CUSTOM")).strip().upper()[:12] or "CUSTOM"
        hex_code = f"#{r:02x}{g:02x}{b:02x}"
        return {"label": label, "hex": hex_code, "r": r, "g": g, "b": b}

    async def start_match(self, requester_id: str) -> None:
        if requester_id != self.host_id or self.state not in ("lobby", "finished"):
            return
        if len(self.players) < 2:
            p = self.find(requester_id)
            if p:
                await p.ws.send_json({"type": "error", "message": "Need at least 2 players to start."})
            return
        self.stop_loop()
        self.recent_hits.clear()
        for p in self.players:
            p.reset_stats()
            p.shield_until = time.time() + 1.5
        self.loop_task = asyncio.create_task(self._run_loop())

    async def _run_loop(self) -> None:
        try:
            self.state = "countdown"
            await self.broadcast_state()
            for n in (3, 2, 1):
                await self.broadcast({"type": "tag_countdown", "value": n})
                await asyncio.sleep(0.95)
            await self.broadcast({"type": "tag_countdown", "value": 0})

            self.state = "playing"
            self.ends_at = time.time() + self.duration
            await self.broadcast_state()

            last_tick = time.time()
            while time.time() < self.ends_at and len(self.players) >= 1:
                now = time.time()
                state_dirty = False
                for p in self.players:
                    if not p.alive and now >= p.respawn_at:
                        p.alive = True
                        p.hp = 100
                        p.shield_until = now + self.SHIELD_SECS
                        await p.ws.send_json({"type": "tag_respawn"})
                        state_dirty = True

                # Expire contestable hit records after 6s
                old = [hid for hid, rec in self.recent_hits.items() if now - rec["at"] > 6.0]
                for hid in old:
                    del self.recent_hits[hid]

                if state_dirty or now - last_tick >= 1.0:
                    last_tick = now
                    await self.broadcast_state()

                await asyncio.sleep(0.2)

            self.state = "finished"
            await self.broadcast_state()
            await self.broadcast({
                "type": "tag_match_over",
                "mode": self.mode,
                "players": [p.to_dict() for p in self.players],
            })
        except asyncio.CancelledError:
            pass

    async def handle_shot(self, shooter_ws: WebSocketClient, data: dict) -> None:
        shooter = self.find(shooter_ws.id)
        if not shooter or self.state != "playing":
            return
        now = time.time()
        if not shooter.alive:
            return
        if now - shooter.last_shot_at < 0.22:
            return
        shooter.last_shot_at = now
        shooter.shots += 1

        target_id = data.get("targetId")
        victim = self.find(str(target_id)) if target_id else None
        if not victim or victim.id == shooter.id:
            await self.broadcast_state()
            return
        if self.mode == "team" and victim.team == shooter.team:
            await shooter.ws.send_json({"type": "tag_feed", "text": "FRIENDLY FIRE BLOCKED", "kind": "warn"})
            return
        if not victim.alive:
            return
        if now < victim.shield_until:
            await shooter.ws.send_json({"type": "tag_feed", "text": f"{victim.name} IS SHIELDED", "kind": "info"})
            return

        # Apply damage (tight color lock = critical hit)
        crit = bool(data.get("crit", False))
        dmg = 50 if crit else 34
        prev_hp = victim.hp
        victim.hp = max(0, victim.hp - dmg)
        eliminated = victim.hp == 0

        shooter.hits += 1
        pts = 150 if eliminated else (50 if crit else 35)
        shooter.score += pts
        if eliminated:
            shooter.kills += 1
            victim.deaths += 1
            victim.alive = False
            victim.respawn_at = now + self.RESPAWN_SECS

        # Optional small JPEG proof crop (guard against huge payloads)
        snapshot = data.get("snapshot")
        if isinstance(snapshot, str) and snapshot.startswith("data:image/jpeg;base64,") and len(snapshot) <= 32000:
            proof_img = snapshot
        else:
            proof_img = None

        self.hit_seq += 1
        hit_id = f"h{self.hit_seq}"
        self.recent_hits[hit_id] = {
            "at": now,
            "shooter_id": shooter.id,
            "victim_id": victim.id,
            "prev_hp": prev_hp,
            "pts": pts,
            "eliminated": eliminated,
            "contested": False,
        }

        await self.broadcast({
            "type": "tag_hit",
            "hitId": hit_id,
            "shooterId": shooter.id,
            "shooterName": shooter.name,
            "victimId": victim.id,
            "victimName": victim.name,
            "damage": dmg,
            "crit": crit,
            "eliminated": eliminated,
            "points": pts,
            "snapshot": proof_img,
            "victimHp": victim.hp,
            "respawnSecs": self.RESPAWN_SECS if eliminated else 0,
        })
        await self.broadcast_state()

    async def handle_contest(self, victim_ws: WebSocketClient, hit_id: str) -> None:
        rec = self.recent_hits.get(hit_id)
        if not rec or rec["contested"] or rec["victim_id"] != victim_ws.id:
            return
        if time.time() - rec["at"] > 5.0:
            return
        rec["contested"] = True
        shooter = self.find(rec["shooter_id"])
        victim = self.find(rec["victim_id"])
        if shooter:
            shooter.hits = max(0, shooter.hits - 1)
            shooter.score = max(0, shooter.score - rec["pts"])
            if rec["eliminated"]:
                shooter.kills = max(0, shooter.kills - 1)
        if victim:
            victim.hp = rec["prev_hp"]
            if rec["eliminated"]:
                victim.deaths = max(0, victim.deaths - 1)
                victim.alive = True
                victim.respawn_at = 0.0
                victim.shield_until = time.time() + 1.5
        await self.broadcast({
            "type": "tag_feed",
            "text": f"{victim.name if victim else 'PLAYER'} contested {shooter.name if shooter else ''}'s hit (reverted)",
            "kind": "warn",
        })
        await self.broadcast_state()


# ---------------------------------------------------------------------------
# Server Orchestrator
# ---------------------------------------------------------------------------

class GameServer:
    def __init__(self, host: str, port: int):
        self.host = host
        self.port = port
        self.rooms: Dict[str, Room] = {}
        self.tag_rooms: Dict[str, TagRoom] = {}
        self.clients: Dict[str, WebSocketClient] = {}

    def _new_room(self, mode: str) -> Room:
        for _ in range(50):
            code = gen_code(5)
            if code not in self.rooms:
                room = Room(code, mode=mode)
                self.rooms[code] = room
                return room
        code = gen_code(6)
        room = Room(code, mode=mode)
        self.rooms[code] = room
        return room

    def _cleanup_room(self, code: Optional[str]) -> None:
        if code and code in self.rooms:
            room = self.rooms[code]
            if not room.players:
                room.stop_loop()
                del self.rooms[code]

    async def handle_connection(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            raw_headers = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except Exception:
            writer.close()
            return

        header_text = raw_headers.decode("utf-8", errors="ignore")
        lines = header_text.split("\r\n")
        if not lines:
            writer.close()
            return

        parts = lines[0].split(" ")
        if len(parts) < 2:
            writer.close()
            return
        method, raw_path = parts[0], parts[1]
        parsed = urllib.parse.urlparse(raw_path)
        path = parsed.path

        headers: Dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        if path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
            await self._handle_ws(reader, writer, headers)
        elif path == "/ws-tag" and headers.get("upgrade", "").lower() == "websocket":
            await self._handle_ws_tag(reader, writer, headers)
        else:
            await self._handle_http(method, path, writer)

    async def _handle_http(self, method: str, path: str, writer: asyncio.StreamWriter) -> None:
        try:
            if path == "/health":
                body = json.dumps({"status": "ok", "activeRooms": len(self.rooms) + len(self.tag_rooms)}).encode("utf-8")
                await self._send_http(writer, "200 OK", "application/json", body, method == "HEAD")
                return

            if path == "/api/info":
                body = json.dumps({
                    "lanIp": get_lan_ip(),
                    "port": self.port,
                    "activeRooms": len(self.rooms) + len(self.tag_rooms),
                    "playersOnline": len(self.clients),
                }).encode("utf-8")
                await self._send_http(writer, "200 OK", "application/json", body, method == "HEAD")
                return

            rel = path.lstrip("/") or "index.html"
            candidate = (PUBLIC_DIR / rel).resolve()
            if os.path.commonpath([str(PUBLIC_DIR), str(candidate)]) != str(PUBLIC_DIR):
                await self._send_http(writer, "403 Forbidden", "text/plain", b"Forbidden", method == "HEAD")
                return

            if not candidate.is_file():
                await self._send_http(writer, "404 Not Found", "text/plain", b"Not Found", method == "HEAD")
                return

            ctype, _ = mimetypes.guess_type(str(candidate))
            if not ctype:
                ctype = "application/octet-stream"
            data = candidate.read_bytes()
            await self._send_http(writer, "200 OK", ctype, data, method == "HEAD")
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: str,
        ctype: str,
        body: bytes,
        head_only: bool = False,
    ) -> None:
        headers = (
            f"HTTP/1.1 {status}\r\n"
            f"Content-Type: {ctype}\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Cache-Control: no-store\r\n"
            f"X-Content-Type-Options: nosniff\r\n"
            f"Permissions-Policy: camera=(self), microphone=()\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("utf-8")
        writer.write(headers if head_only else headers + body)
        await writer.drain()

    async def _handle_ws(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: Dict[str, str],
    ) -> None:
        key = headers.get("sec-websocket-key")
        if not key:
            writer.close()
            return

        accept = base64.b64encode(hashlib.sha1((key + WS_MAGIC).encode("utf-8")).digest()).decode("utf-8")
        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode("utf-8")
        writer.write(response)
        await writer.drain()

        client_id = "".join(random.choices(string.ascii_lowercase + string.digits, k=8))
        client = WebSocketClient(reader, writer, client_id)
        self.clients[client_id] = client

        await client.send_json({"type": "welcome", "id": client_id, "name": client.name})

        try:
            while not client.closed:
                raw = await client.read_message()
                if raw is None:
                    break
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                await self._dispatch(client, msg)
        finally:
            old_room_code = client.room_code
            if old_room_code and old_room_code in self.rooms:
                await self.rooms[old_room_code].remove_player(client)
                self._cleanup_room(old_room_code)
            self.clients.pop(client_id, None)
            await client.close()

    async def _dispatch(self, client: WebSocketClient, msg: dict) -> None:
        mtype = msg.get("type")

        if mtype == "set_name":
            name = str(msg.get("name", "")).strip().upper()[:16]
            if name:
                client.name = name
                if client.room_code and client.room_code in self.rooms:
                    await self.rooms[client.room_code].broadcast_state()

        elif mtype == "create_room":
            if client.room_code and client.room_code in self.rooms:
                prev = client.room_code
                await self.rooms[prev].remove_player(client)
                self._cleanup_room(prev)
            name = str(msg.get("name", "")).strip().upper()[:16]
            if name:
                client.name = name
            mode = str(msg.get("mode", "race"))
            room = self._new_room(mode)
            await room.add_player(client)
            await client.send_json({"type": "room_joined", "code": room.code, "mode": room.mode})

        elif mtype == "join_room":
            code = str(msg.get("code", "")).strip().upper()
            name = str(msg.get("name", "")).strip().upper()[:16]
            if name:
                client.name = name
            room = self.rooms.get(code)
            if not room:
                await client.send_json({"type": "error", "message": f"Room '{code}' not found."})
                return
            if len(room.players) >= 2 and client not in room.players:
                await client.send_json({"type": "error", "message": f"Room '{code}' is already full."})
                return
            if client.room_code and client.room_code != code and client.room_code in self.rooms:
                prev = client.room_code
                await self.rooms[prev].remove_player(client)
                self._cleanup_room(prev)
            if client not in room.players:
                await room.add_player(client)
            await client.send_json({"type": "room_joined", "code": room.code, "mode": room.mode})

        elif mtype == "leave_room":
            code = client.room_code
            if code and code in self.rooms:
                await self.rooms[code].remove_player(client)
                self._cleanup_room(code)
            await client.send_json({"type": "room_left"})

        elif mtype == "set_mode":
            if client.room_code and client.room_code in self.rooms:
                await self.rooms[client.room_code].set_mode(str(msg.get("mode", "race")))

        elif mtype == "set_ready":
            if client.room_code and client.room_code in self.rooms:
                await self.rooms[client.room_code].set_ready(client, bool(msg.get("ready", True)))

        elif mtype == "cursor":
            room = self.rooms.get(client.room_code or "")
            if room:
                x = max(0.0, min(1.0, float(msg.get("x", 0.5))))
                y = max(0.0, min(1.0, float(msg.get("y", 0.5))))
                client.cursor_x, client.cursor_y = x, y
                await room.broadcast(
                    {"type": "opponent_cursor", "playerId": client.id, "x": round(x, 4), "y": round(y, 4)},
                    exclude=client.id,
                )

        elif mtype == "shot":
            room = self.rooms.get(client.room_code or "")
            if room:
                await room.handle_shot(client, msg)

        elif mtype == "ping":
            await client.send_json({"type": "pong", "t": msg.get("t")})

    def _new_tag_room(self, host_id: str, mode: str, duration: int) -> TagRoom:
        for _ in range(50):
            code = gen_code(5)
            if code not in self.rooms and code not in self.tag_rooms:
                room = TagRoom(code, host_id=host_id, mode=mode, duration=duration)
                self.tag_rooms[code] = room
                return room
        code = gen_code(6)
        room = TagRoom(code, host_id=host_id, mode=mode, duration=duration)
        self.tag_rooms[code] = room
        return room

    def _cleanup_tag_room(self, code: Optional[str]) -> None:
        if code and code in self.tag_rooms:
            room = self.tag_rooms[code]
            if not room.players:
                room.stop_loop()
                del self.tag_rooms[code]

    async def _handle_ws_tag(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        headers: Dict[str, str],
    ) -> None:
        key = headers.get("sec-websocket-key")
        if not key:
            writer.close()
            return
        accept = base64.b64encode(hashlib.sha1((key + WS_MAGIC).encode("utf-8")).digest()).decode("utf-8")
        response = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode("utf-8")
        writer.write(response)
        await writer.drain()

        client_id = "".join(random.choices(string.ascii_lowercase + string.digits, k=8))
        client = WebSocketClient(reader, writer, client_id)
        self.clients[client_id] = client
        await client.send_json({"type": "welcome", "id": client_id, "name": client.name})

        try:
            while not client.closed:
                raw = await client.read_message()
                if raw is None:
                    break
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                await self._dispatch_tag(client, msg)
        finally:
            old_code = client.room_code
            if old_code and old_code in self.tag_rooms:
                await self.tag_rooms[old_code].remove_player(client)
                self._cleanup_tag_room(old_code)
            self.clients.pop(client_id, None)
            await client.close()

    async def _dispatch_tag(self, client: WebSocketClient, msg: dict) -> None:
        mtype = msg.get("type")

        if mtype == "ping":
            await client.send_json({"type": "pong", "t": msg.get("t")})

        elif mtype == "create_tag_room":
            if client.room_code and client.room_code in self.tag_rooms:
                prev = client.room_code
                await self.tag_rooms[prev].remove_player(client)
                self._cleanup_tag_room(prev)
            name = str(msg.get("name", "")).strip().upper()[:16]
            if name:
                client.name = name
            mode = str(msg.get("mode", "ffa"))
            duration = int(msg.get("duration", 180))
            room = self._new_tag_room(client.id, mode=mode, duration=duration)
            await room.add_player(client, custom_color=msg.get("color"))
            await client.send_json({"type": "tag_room_joined", "code": room.code})

        elif mtype == "join_tag_room":
            code = str(msg.get("code", "")).strip().upper()
            name = str(msg.get("name", "")).strip().upper()[:16]
            if name:
                client.name = name
            room = self.tag_rooms.get(code)
            if not room:
                await client.send_json({"type": "error", "message": f"Arena '{code}' not found."})
                return
            if len(room.players) >= TagRoom.MAX_PLAYERS and not room.find(client.id):
                await client.send_json({"type": "error", "message": f"Arena '{code}' is full ({TagRoom.MAX_PLAYERS} max)."})
                return
            if client.room_code and client.room_code != code and client.room_code in self.tag_rooms:
                prev = client.room_code
                await self.tag_rooms[prev].remove_player(client)
                self._cleanup_tag_room(prev)
            if not room.find(client.id):
                await room.add_player(client, custom_color=msg.get("color"))
            await client.send_json({"type": "tag_room_joined", "code": room.code})

        elif mtype == "leave_tag_room":
            code = client.room_code
            if code and code in self.tag_rooms:
                await self.tag_rooms[code].remove_player(client)
                self._cleanup_tag_room(code)
            await client.send_json({"type": "tag_room_left"})

        elif mtype == "set_color":
            room = self.tag_rooms.get(client.room_code or "")
            if room:
                tp = room.find(client.id)
                if tp:
                    tp.color = room._sanitize_color(msg.get("color"))
                    await room.broadcast_state()

        elif mtype == "set_team":
            room = self.tag_rooms.get(client.room_code or "")
            if room and room.state == "lobby":
                tp = room.find(client.id)
                team = str(msg.get("team", "alpha"))
                if tp and team in ("alpha", "bravo"):
                    tp.team = team
                    await room.broadcast_state()

        elif mtype == "set_tag_settings":
            room = self.tag_rooms.get(client.room_code or "")
            if room and room.host_id == client.id and room.state in ("lobby", "finished"):
                mode = msg.get("mode")
                dur = msg.get("duration")
                if mode in ("ffa", "team"):
                    room.mode = mode
                if dur in (120, 180, 300):
                    room.duration = dur
                await room.broadcast_state()

        elif mtype == "start_tag_match":
            room = self.tag_rooms.get(client.room_code or "")
            if room:
                await room.start_match(client.id)

        elif mtype == "tag_shot":
            room = self.tag_rooms.get(client.room_code or "")
            if room:
                await room.handle_shot(client, msg)

        elif mtype == "tag_contest":
            room = self.tag_rooms.get(client.room_code or "")
            if room:
                await room.handle_contest(client, str(msg.get("hitId", "")))

    async def serve(self) -> None:
        server = await asyncio.start_server(self.handle_connection, self.host, self.port, reuse_address=True)
        lan = get_lan_ip()
        print("==================================================")
        print("  DEADEYE RANGE — Tactical Hand-Tracking Server")
        print("==================================================")
        print(f"  Local:   http://localhost:{self.port}")
        print(f"  LAN:     http://{lan}:{self.port}")
        print("  Press Ctrl+C to stop.")
        print("==================================================")
        async with server:
            await server.serve_forever()


def main() -> None:
    parser = argparse.ArgumentParser(description="DEADEYE RANGE multiplayer server")
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    args = parser.parse_args()

    if not PUBLIC_DIR.is_dir():
        raise SystemExit(f"Public directory not found: {PUBLIC_DIR}")

    srv = GameServer(args.host, args.port)
    try:
        asyncio.run(srv.serve())
    except KeyboardInterrupt:
        print("\nServer stopped.")


if __name__ == "__main__":
    main()
