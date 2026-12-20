# DEADEYE RANGE

A realistic tactical indoor shooting-range web game with **webcam hand-tracking ("finger guns")** and real-time **1v1 multiplayer room codes**.

## Features

- **IRL Camera Laser Tag (`/tag.html`) — Play With Friends in Real Life**
  - Uses your phone's **rear camera** (with instant front/rear flip) as a live tactical optic.
  - **2–8 players** per arena in **Free-For-All** or **Team Battle (Alpha vs Bravo, friendly fire blocked)**.
  - **Smart Shirt / Vest Color Lock**: pick a color or tap **Sample Shirt** to calibrate your exact real-world clothing color under any lighting.
  - **Hit Proof + Honest Play**: each confirmed tag sends a tiny cropped reticle JPEG snapshot to the tagged player with haptic vibration and a 4-second **MISS?** contest button to revert accidental false-color hits.
  - Health (100 HP), critical locks (50 DMG), eliminations, 4s respawn timer + spawn shield, kill feed, and live scoreboard.
- **Webcam Finger-Gun Tracking (`/`)** (MediaPipe `HandLandmarker`)
  - Point your **index finger** to aim with speed-adaptive smoothing.
  - Tap your **thumb down** (hammer drop) toward your index knuckle to fire.
  - Hold an **open palm** briefly (or press `R` / right-click) to reload.
  - Optional upward **recoil flick** trigger and aim sensitivity slider in the camera gear menu.
  - Automatic **mouse/touch fallback** if no camera is attached or permission is denied.
- **Real-Time 1v1 Multiplayer** (zero-dependency Python `asyncio` HTTP + WebSocket server)
  - Shareable 5-character room codes.
  - **Target Race (60s)**: Both players shoot the same synchronized targets; fastest accurate hit claims the target.
  - **Quick-Draw Duel (First to 3)**: Wait for the buzzer — shooting early causes a false start; fastest hit on the steel plate wins the round and logs reaction time (ms).
  - Live opponent reticle overlay, hit validation, streak multipliers, and rematch flow.
- **Solo Practice Range** — test and calibrate your webcam tracking anytime without waiting for a second player.
- **Tactical Indoor Range Canvas & Procedural Web Audio**
  - IPSC cardboard silhouettes (headshot & A-zone scoring), reactive steel poppers, moving rail targets, and white/blue **No-Shoot** penalty targets.
  - Bullet-hole decals, muzzle flash, brass shell casings, sparks, synthesized gunshots, steel pings, dry-fire clicks, and reload sounds.

## Run Locally

Requires Python 3.10+ (no `pip install` packages needed):

```bash
python server.py
```

Open `http://localhost:8000` in your browser.

To test 1v1 multiplayer by yourself, open **two browser tabs** at `http://localhost:8000`, create a room in one tab, and join with the 5-character room code in the other.

> **Important note on webcam access over LAN/Internet:** Browsers allow `getUserMedia` webcam access on `http://localhost` automatically, but for other devices on your network or over the internet you must serve the site over **HTTPS** (e.g., via a tunnel such as Cloudflare Tunnel or ngrok). Players on plain HTTP LAN can still play using mouse/touch mode.

## Options

```bash
python server.py --host 0.0.0.0 --port 8080
```

## Deploy Globally (Public HTTPS + WebSockets)

Because browsers require **HTTPS** for webcam access outside `localhost`, deploying to a cloud host gives every player around the world full camera hand-tracking and real-time `wss://` multiplayer via shareable `https://your-site.com/?room=CODE` links.

### Option 1: Render (Free & Easiest — `render.yaml` included)
1. Push this folder to a GitHub repository.
2. Go to [render.com](https://render.com) → **New** → **Blueprint** (or **Web Service**).
3. Connect your GitHub repo — Render automatically detects `render.yaml`, sets the health check to `/health`, and starts `python server.py`.
4. Share your generated `https://deadeye-range.onrender.com` URL (or click **COPY LINK** inside any room lobby).

### Option 2: Railway / Any PaaS (`Procfile` included)
- Connect the GitHub repo; Railway automatically reads `PORT` and runs `web: python server.py`.

### Option 3: Docker (`Dockerfile` included)
```bash
docker build -t deadeye-range .
docker run -p 8000:8000 deadeye-range
```

### Option 4: Instant Test Link from Your PC (No Hosting Account)
1. Run `python server.py`.
2. In another terminal, install/run Cloudflare Tunnel:
   ```bash
   cloudflared tunnel --url http://localhost:8000
   ```
3. Share the generated `https://*.trycloudflare.com` URL with anyone globally (stays live while both terminals stay open).
