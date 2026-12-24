'use strict';
/**
 * HVNCViewer v3 — realtime screen streaming viewer.
 *
 * Pipeline:
 *   WS binary → 49B header → worker createImageBitmap() → latest-frame slot
 *   → requestAnimationFrame draw (desynchronized canvas)
 *
 * Improvements in v3:
 *   - Canvas resolution follows the actual decoded frame (no forced downscale).
 *   - Correct pointer → device coordinate mapping (zoom-safe, contain-safe).
 *   - Pointer-driven input: tap / long-press / drag-swipe with live gesture ring.
 *   - DOM HUD with FPS sparkline, latency, resolution, dropped frames — no longer
 *     burned into the video canvas.
 *   - FPS target selector (15/24/30/45) wired to the APK profile.
 *   - Adaptive quality tuned on FPS *and* end-to-end latency.
 *   - Stall watchdog: detects frozen stream and silently re-subscribes.
 *   - Mode: VNC (accessibility) | V2 (MediaProjection) | DUPLO | Ly (tree reader).
 */

// ── Inline DecodeWorker ────────────────────────────────────────────────────────
const _WORKER_SRC = `
self.onmessage = async ({ data: { seq, buf } }) => {
  try {
    const bmp = await createImageBitmap(
      new Blob([buf], { type: 'image/jpeg' }),
      { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }
    );
    self.postMessage({ seq, bmp }, [bmp]);
  } catch (e) {
    self.postMessage({ seq, err: 1 });
  }
};
`;

let _worker = null;
let _workerRef = 0;

function acquireWorker() {
  if (!_worker) {
    const blob = new Blob([_WORKER_SRC], { type: 'application/javascript' });
    _worker = new Worker(URL.createObjectURL(blob));
  }
  _workerRef++;
  return _worker;
}

function releaseWorker() {
  if (--_workerRef <= 0 && _worker) {
    _worker.terminate();
    _worker = null;
    _workerRef = 0;
  }
}

// ── FPS sparkline (dedicated canvas) ───────────────────────────────────────────
class FpsSparkline {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.maxFps = 30;
    this.history = [];
    this.len = 48;
    this._resize();
  }
  _resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.canvas.clientWidth || 88;
    const h = this.canvas.clientHeight || 22;
    if (this.canvas.width !== w * dpr) {
      this.canvas.width = w * dpr;
      this.canvas.height = h * dpr;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  push(fps) {
    this.history.push(Math.min(fps, this.maxFps));
    if (this.history.length > this.len) this.history.shift();
    this.draw();
  }
  draw() {
    const c = this.ctx;
    const w = this.canvas.clientWidth || 88;
    const h = this.canvas.clientHeight || 22;
    c.clearRect(0, 0, w, h);
    const n = this.history.length;
    if (!n) return;
    const step = w / this.len;
    const base = h - 2;
    // area fill
    c.beginPath();
    c.moveTo(0, base);
    for (let i = 0; i < n; i++) {
      const v = this.history[i] / this.maxFps;
      c.lineTo(i * step, base - v * (h - 4));
    }
    c.lineTo((n - 1) * step, base);
    c.closePath();
    c.fillStyle = 'rgba(61,220,151,.16)';
    c.fill();
    // line
    c.beginPath();
    for (let i = 0; i < n; i++) {
      const v = this.history[i] / this.maxFps;
      const x = i * step, y = base - v * (h - 4);
      i ? c.lineTo(x, y) : c.moveTo(x, y);
    }
    c.strokeStyle = '#3ddc97';
    c.lineWidth = 1.2;
    c.stroke();
  }
}

// ── HVNCViewer ─────────────────────────────────────────────────────────────────
class HVNCViewer {
  /**
   * @param {HTMLElement} container
   * @param {string}      deviceId
   * @param {Function}    sendFn    — ws.sendJson(obj)
   * @param {{ frameW, frameH, screenW, screenH }} opts
   */
  constructor(container, deviceId, sendFn, opts = {}) {
    this.container = container;
    this.deviceId  = deviceId;
    this._send     = sendFn;

    this.frameW  = opts.frameW  ?? 360;
    this.frameH  = opts.frameH  ?? 720;
    this.screenW = opts.screenW ?? 1080;
    this.screenH = opts.screenH ?? 1920;

    this._zoom    = 1.0;
    this._quality = 62;
    this._fpsTarget = 30;
    this._mode    = 'vnc';   // 'vnc' | 'v2' | 'duplo' | 'radar'
    this._running = false;
    this._lyReader = null;

    // Frame pipeline
    this._pending    = null;
    this._seq        = 0;
    this._latestSeq  = -1;
    this._rafId      = null;
    this._drawing    = false;
    this._lastFrameAt = 0;
    this._starterAt   = 0;
    this._stallHits   = 0;

    // Metrics
    this._times      = [];
    this._latencies  = [];
    this._dropped    = 0;
    this._decoded    = 0;
    this._lastLatency = -1;

    // Quality adaptation
    this._stableLow   = 0;
    this._stableHigh  = 0;

    this._buildUI();

    // Worker
    this._worker = acquireWorker();
    this._worker.addEventListener('message', this._onWorkerMsg = ({ data }) => {
      if (data.err) { this._dropped++; return; }
      if (data.seq < this._latestSeq) { data.bmp.close(); this._dropped++; return; }
      this._latestSeq = data.seq;
      this._decoded++;
      if (this._pending) { this._pending.close(); this._dropped++; }
      this._pending = data.bmp;
    });

    // Input state
    this._down     = false;
    this._downAt   = 0;
    this._origin   = null;
    this._moved    = false;
    this._pointerId = null;
    this._pinch    = { dist: 0, active: false };
    this._cursor   = null;

    this._bindInput();

    this._rafId = requestAnimationFrame(this._loop = this._loop.bind(this));
    this._sparkTimer = setInterval(() => {
      this._sparkline.push(this.fps);
      this._updateHud();
      this._watchStall();
    }, 1000);
    this._qaTimer = setInterval(() => this._adaptQuality(), 1200);
    this._drawPlaceholder();
  }

  // ── UI ──────────────────────────────────────────────────────────────────────
  _buildUI() {
    this.container.innerHTML = `
    <div class="hv-root">
      <div class="hv-topbar">
        <div class="hv-modes">
          <button class="_hvmode active" data-mode="vnc"  >VNC</button>
          <button class="_hvmode"        data-mode="v2"   >V2</button>
          <button class="_hvmode"        data-mode="duplo">DUPLO</button>
          <button class="_hvmode hv-ly"  data-mode="radar" title="Ly screen reader">Ly</button>
        </div>
        <button class="hv-start" id="_hv_start">▶ START</button>
        <button class="hv-stop"  id="_hv_stop">⏹ STOP</button>
        <div class="hv-vsep"></div>
        <label class="hv-ctl">Q
          <input type="range" id="_hv_q" min="10" max="95" step="1" value="${this._quality}">
          <span id="_hv_ql">${this._quality}%</span>
        </label>
        <label class="hv-ctl">FPS
          <select id="_hv_fps">
            <option value="15">15</option>
            <option value="24">24</option>
            <option value="30" selected>30</option>
            <option value="45">45</option>
          </select>
        </label>
        <label class="hv-ctl">Z
          <input type="range" id="_hv_zoom" min="100" max="300" value="100" step="10">
          <span id="_hv_zl">100%</span>
        </label>
        <button class="hv-mini" id="_hv_zreset">1:1</button>
        <span style="flex:1"></span>
        <div class="hv-status" id="_hv_status">IDLE</div>
      </div>

      <div class="hv-gestures">
        <button class="_hvbtn" data-cmd="BACK">← Back</button>
        <button class="_hvbtn" data-cmd="HOME">⌂ Home</button>
        <button class="_hvbtn" data-cmd="RECENTS">⧉ Recents</button>
        <button class="_hvbtn" data-cmd="NOTIFICATIONS">🔔 Notifs</button>
        <button class="_hvbtn" data-cmd="QUICK_SETTINGS">⚙ QS</button>
        <div class="hv-vsep"></div>
        <button class="_hvbtn" data-cmd="WAKEUP">☀ Wake</button>
        <button class="_hvbtn" data-cmd="LOCK_DEVICE">🔒 Lock</button>
        <button class="_hvbtn" data-cmd="POWER_MENU">⏻ Power</button>
        <button class="_hvbtn" data-cmd="VOLUME_UP">🔊+</button>
        <button class="_hvbtn" data-cmd="VOLUME_DOWN">🔉−</button>
        <div class="hv-vsep"></div>
        <button class="_hvbtn" data-cmd="SNAP_SCREEN">📷 Snap</button>
        <button class="hv-mini" id="_hv_typebtn">⌨ Type</button>
        <button class="hv-mini" id="_hv_pastebtn">📋 Paste</button>
        <button class="hv-mini" id="_hv_hierarchybtn">🌳 Hier</button>
        <div class="hv-vsep"></div>
        <button class="hv-mini hv-accent-purple" id="_hv_restartbtn">↺ VNC Restart</button>
        <button class="hv-mini hv-accent-green"  id="_hv_refreshbtn">🔄 Refresh</button>
        <div class="hv-vsep"></div>
        <button class="hv-mini" id="_hv_touchtoggle">👁 Touches: OFF</button>
      </div>

      <div class="hv-stage">
        <div class="hv-canvas-wrap" id="_hv_wrap">
          <canvas id="_hv_cv" tabindex="0"></canvas>
          <div class="hv-hud" id="_hv_hud">
            <canvas class="hv-spark" id="_hv_spark" width="88" height="22"></canvas>
            <span id="_hv_hud_fps">0.0 fps</span>
            <span id="_hv_hud_lat">— ms</span>
            <span id="_hv_hud_res">—</span>
            <span id="_hv_hud_drop">0 drop</span>
          </div>
          <div class="hv-gesture-ring" id="_hv_ring"></div>
        </div>
        <div id="_hv_v2panel" class="hv-secondary">
          <canvas id="_hv_cv2" tabindex="0"></canvas>
        </div>
        <div id="_hv_radarpanel" class="hv-radar"></div>
      </div>
    </div>

    <style>
      .hv-root{display:flex;flex-direction:column;width:100%;height:100%;background:#05060d;
        font-family:'Inter','Segoe UI',system-ui,sans-serif;color:#c8d2e8;min-height:0}
      .hv-topbar,.hv-gestures{display:flex;align-items:center;gap:6px;padding:5px 10px;
        background:#0b0d18;border-bottom:1px solid #161a2c;flex-shrink:0;flex-wrap:wrap}
      .hv-gestures{background:#080a14}
      .hv-modes{display:flex;border:1px solid #1c2138;border-radius:7px;overflow:hidden}
      ._hvmode{background:none;border:none;color:#5a6584;padding:4px 11px;font-size:11px;
        font-weight:700;cursor:pointer;letter-spacing:.4px}
      ._hvmode.active{background:#1a2244;color:#7aa2ff}
      ._hvmode:hover:not(.active){background:#101426;color:#8c99bb}
      ._hvmode.hv-ly{color:#3ddc97}
      .hv-start,.hv-stop{border-radius:6px;padding:4px 14px;font-size:12px;font-weight:700;
        cursor:pointer;letter-spacing:.3px}
      .hv-start{background:#10301f;border:1px solid #3ddc97;color:#3ddc97}
      .hv-start:hover{background:#164a2f}
      .hv-stop{background:#2c0d10;border:1px solid #e05c5c;color:#e05c5c}
      .hv-stop:hover{background:#43151a}
      .hv-ctl{display:flex;align-items:center;gap:5px;font-size:10px;color:#5c6784}
      .hv-ctl input[type=range]{width:82px;accent-color:#7aa2ff}
      .hv-ctl select{background:#0e1220;border:1px solid #1c2138;color:#9bb0e0;border-radius:4px;
        font-size:10px;padding:2px 3px;outline:none}
      .hv-mini{background:#111629;border:1px solid #1e2540;color:#8b98b8;border-radius:5px;
        padding:3px 9px;font-size:10px;cursor:pointer;transition:all .12s}
      .hv-mini:hover{background:#1a2242;color:#c2d0f2;border-color:#33407a}
      .hv-accent-purple{border-color:#5b45c9;color:#9d8cff}
      .hv-accent-green{border-color:#1f6b48;color:#3ddc97}
      .hv-vsep{width:1px;height:18px;background:#181d33;margin:0 2px}
      .hv-status{font-size:10px;color:#556080;background:#0d1020;border:1px solid #181d33;
        border-radius:5px;padding:2px 9px;letter-spacing:.6px}
      ._hvbtn{background:#0e1324;border:1px solid #1a2038;color:#7f8dae;border-radius:5px;
        padding:2px 8px;font-size:10px;cursor:pointer;transition:all .12s}
      ._hvbtn:hover{background:#182040;color:#c0cfef;border-color:#2e3a70}
      .hv-stage{flex:1;min-height:0;display:flex;align-items:stretch;justify-content:center;
        position:relative;overflow:hidden;background:#05060d}
      .hv-canvas-wrap{position:relative;flex:1;display:flex;align-items:center;justify-content:center;
        overflow:hidden;padding:6px;min-width:0}
      #_hv_cv{max-width:100%;max-height:100%;object-fit:contain;cursor:crosshair;outline:none;
        user-select:none;touch-action:none;transform-origin:center center;
        box-shadow:0 0 0 1px #1a1f36,0 14px 48px rgba(0,0,0,.6);border-radius:4px;background:#000}
      .hv-hud{position:absolute;left:12px;top:12px;display:flex;align-items:center;gap:8px;
        padding:4px 8px;border-radius:8px;background:rgba(7,9,18,.72);
        border:1px solid rgba(110,140,255,.16);backdrop-filter:blur(6px);pointer-events:none;
        font-size:10px;color:#8ea0c6;letter-spacing:.3px}
      .hv-spark{width:88px;height:22px;display:block}
      #_hv_hud_fps{color:#3ddc97;font-weight:700;min-width:52px}
      .hv-gesture-ring{position:absolute;width:34px;height:34px;border-radius:50%;
        border:2px solid rgba(255,90,90,.9);box-shadow:0 0 18px rgba(255,60,60,.45);
        transform:translate(-50%,-50%);pointer-events:none;opacity:0;transition:opacity .12s}
      .hv-gesture-ring.on{opacity:1}
      .hv-secondary{flex:1;display:none;align-items:center;justify-content:center;overflow:hidden;
        border-left:1px solid #161a2c}
      #_hv_cv2{max-width:100%;max-height:100%;object-fit:contain;cursor:crosshair;outline:none;
        user-select:none;touch-action:none;background:#000}
      .hv-radar{flex:1;display:none;position:relative;overflow:hidden;border-left:1px solid #161a2c;min-width:0}
    </style>`;

    const q = s => this.container.querySelector(s);
    this.rootEl   = q('.hv-root');
    this.canvas   = q('#_hv_cv');
    this.canvas2  = q('#_hv_cv2');
    this.wrapEl   = q('#_hv_wrap');
    this.ringEl   = q('#_hv_ring');
    this.hudEl    = q('#_hv_hud');
    this.ctx      = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.ctx2     = this.canvas2.getContext('2d', { alpha: false, desynchronized: true });
    this._sparkline = new FpsSparkline(q('#_hv_spark'));

    this._hudFps  = q('#_hv_hud_fps');
    this._hudLat  = q('#_hv_hud_lat');
    this._hudRes  = q('#_hv_hud_res');
    this._hudDrop = q('#_hv_hud_drop');

    this.canvas.width  = this.frameW;
    this.canvas.height = this.frameH;
    this.canvas2.width = this.frameW;
    this.canvas2.height = this.frameH;

    this._bindToolbar();
  }

  _bindToolbar() {
    const c = this.container;
    const q = s => c.querySelector(s);

    c.querySelectorAll('._hvmode').forEach(btn => {
      btn.addEventListener('click', () => {
        const wasRunning = this._running;
        if (wasRunning) this.stop();
        this._mode = btn.dataset.mode;
        c.querySelectorAll('._hvmode').forEach(b => b.classList.toggle('active', b === btn));

        const v2   = q('#_hv_v2panel');
        const radar = q('#_hv_radarpanel');
        const wrap = q('#_hv_wrap');
        v2.style.display = 'none';
        radar.style.display = 'none';
        wrap.style.display = 'flex';

        if (this._mode === 'duplo') {
          v2.style.display = 'flex';
        } else if (this._mode === 'radar') {
          wrap.style.display = 'none';
          radar.style.display = 'block';
          this._ensureLyReader(radar);
        }
        this._drawPlaceholder();
        if (wasRunning) setTimeout(() => this.start(), 150);
      });
    });

    q('#_hv_start').addEventListener('click', () => this.start());
    q('#_hv_stop').addEventListener('click', () => this.stop());

    const qSl = q('#_hv_q'), qLb = q('#_hv_ql');
    qSl.value = this._quality;
    qLb.textContent = this._quality + '%';
    qSl.addEventListener('input', () => {
      this._quality = parseInt(qSl.value, 10);
      qLb.textContent = this._quality + '%';
      if (this._running) this._cmd('SET_SILENT_VNC_QUALITY', { quality: this._quality, fps: this._fpsTarget });
    });

    const fpsSel = q('#_hv_fps');
    fpsSel.value = String(this._fpsTarget);
    fpsSel.addEventListener('change', () => {
      this._fpsTarget = parseInt(fpsSel.value, 10);
      if (this._running) this._cmd('SET_SILENT_VNC_QUALITY', { quality: this._quality, fps: this._fpsTarget });
    });

    const zSl = q('#_hv_zoom'), zLb = q('#_hv_zl');
    zSl.addEventListener('input', () => {
      this._zoom = parseInt(zSl.value, 10) / 100;
      zLb.textContent = zSl.value + '%';
      this._applyZoom();
    });
    q('#_hv_zreset').addEventListener('click', () => {
      this._zoom = 1; zSl.value = 100; zLb.textContent = '100%'; this._applyZoom();
    });

    c.querySelectorAll('._hvbtn').forEach(btn => {
      btn.addEventListener('click', () => this._cmd(btn.dataset.cmd, {}));
    });

    q('#_hv_typebtn').addEventListener('click', () => {
      const text = prompt('Type text to inject:');
      if (text) this._cmd('TYPE', { text });
    });

    q('#_hv_pastebtn').addEventListener('click', () => {
      const send = t => { if (t) { this._cmd('SET_CLIPBOARD', { text: t }); setTimeout(() => this._cmd('TYPE', { text: t }), 90); } };
      if (navigator.clipboard?.readText) {
        navigator.clipboard.readText().then(send).catch(() => {
          const t = prompt('Paste text (clipboard denied):');
          send(t);
        });
      } else {
        send(prompt('Paste text:'));
      }
    });

    q('#_hv_hierarchybtn').addEventListener('click', () => this._cmd('REQUEST_HIERARCHY', {}));

    q('#_hv_restartbtn').addEventListener('click', () => {
      this._cmd('FORCE_RESTART_VNC', {});
      const wasRunning = this._running;
      if (wasRunning) this.stop();
      setTimeout(() => { if (wasRunning) this.start(); }, 600);
    });

    q('#_hv_refreshbtn').addEventListener('click', () => {
      const wasRunning = this._running;
      if (wasRunning) { this.stop(); setTimeout(() => this.start(), 250); }
      else this.start();
    });

    let touchVisible = false;
    const touchBtn = q('#_hv_touchtoggle');
    touchBtn.addEventListener('click', () => {
      touchVisible = !touchVisible;
      touchBtn.textContent = `👁 Touches: ${touchVisible ? 'ON' : 'OFF'}`;
      touchBtn.style.color = touchVisible ? '#3ddc97' : '';
      this._cmd('TOGGLE_TOUCH_VISIBILITY', { visible: touchVisible });
    });
  }

  _ensureLyReader(panel) {
    if (!this._lyReader && typeof LyReader !== 'undefined') {
      this._lyReader = new LyReader(panel, this.deviceId, obj => this._send(obj), this.screenW, this.screenH);
    }
  }

  _applyZoom() {
    this.canvas.style.transform = `scale(${this._zoom})`;
  }

  // ── Start / stop ────────────────────────────────────────────────────────────
  start() {
    if (this._running) return;
    this._running = true;
    this._stallHits = 0;
    this._starterAt = performance.now();
    this._setStatus('LIVE', '#3ddc97');

    switch (this._mode) {
      case 'vnc':
        this._sendOp({ type: 'vnc_subscribe', devId: this.deviceId, quality: this._quality });
        this._cmd('SET_SILENT_VNC_QUALITY', { quality: this._quality, fps: this._fpsTarget });
        break;
      case 'v2':
        this._sendOp({ type: 'vnc_v2_subscribe', devId: this.deviceId, quality: this._quality });
        break;
      case 'duplo':
        this._sendOp({ type: 'vnc_subscribe',    devId: this.deviceId, quality: this._quality });
        this._sendOp({ type: 'vnc_v2_subscribe', devId: this.deviceId, quality: this._quality });
        break;
      case 'radar':
        this._ensureLyReader(this.container.querySelector('#_hv_radarpanel'));
        if (this._lyReader) this._lyReader.startPolling(700);
        else this._send({ type: 'cmd', target: this.deviceId, cmd: 'REQUEST_HIERARCHY', args: {} });
        break;
    }
  }

  stop() {
    if (!this._running) return;
    this._running = false;
    this._setStatus('IDLE', '#556080');

    switch (this._mode) {
      case 'vnc':
        this._sendOp({ type: 'vnc_unsubscribe', devId: this.deviceId });
        break;
      case 'v2':
        this._sendOp({ type: 'vnc_v2_unsubscribe', devId: this.deviceId });
        break;
      case 'duplo':
        this._sendOp({ type: 'vnc_unsubscribe',    devId: this.deviceId });
        this._sendOp({ type: 'vnc_v2_unsubscribe', devId: this.deviceId });
        break;
      case 'radar':
        if (this._lyReader) this._lyReader.stopPolling();
        break;
    }
    this._drawPlaceholder();
  }

  _setStatus(label, color) {
    const el = this.container.querySelector('#_hv_status');
    if (el) { el.textContent = label; el.style.color = color; el.style.borderColor = color + '55'; }
  }

  // ── Frame intake ────────────────────────────────────────────────────────────
  onFrame(jpegBuf, serverTs, isV2 = false) {
    const now = performance.now();

    if (isV2) {
      if (this._mode !== 'duplo') return;
      if (this._v2Busy) return;                 // don't pile decodes on V2 path
      this._v2Busy = true;
      createImageBitmap(new Blob([jpegBuf], { type: 'image/jpeg' }),
        { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
        .then(bmp => {
          if (this.canvas2.width !== bmp.width || this.canvas2.height !== bmp.height) {
            this.canvas2.width  = bmp.width;
            this.canvas2.height = bmp.height;
          }
          this.ctx2.drawImage(bmp, 0, 0);
          bmp.close();
        })
        .catch(() => {})
        .finally(() => { this._v2Busy = false; });
      return;
    }

    // latency (server ts is set at hub forward time)
    if (serverTs > 0) {
      const lat = Date.now() - serverTs;
      if (lat >= 0 && lat < 10000) {
        this._latencies.push(lat);
        if (this._latencies.length > 40) this._latencies.shift();
        this._lastLatency = Math.round(this._latencies.reduce((a, b) => a + b, 0) / this._latencies.length);
      }
    }

    this._lastFrameAt = now;
    this._times.push(now);
    if (this._times.length > 90) this._times.shift();

    // Decode off-thread; sequence numbering keeps only the newest result.
    const seq = ++this._seq;
    this._worker.postMessage({ seq, buf: jpegBuf }, [jpegBuf]);
  }

  // ── Render loop ─────────────────────────────────────────────────────────────
  _loop() {
    this._rafId = requestAnimationFrame(this._loop);
    if (!this._pending) return;

    const bmp = this._pending;
    this._pending = null;

    if (this.canvas.width !== bmp.width || this.canvas.height !== bmp.height) {
      this.canvas.width  = bmp.width;
      this.canvas.height = bmp.height;
      this.frameW = bmp.width;
      this.frameH = bmp.height;
      this._hudRes.textContent = `${bmp.width}×${bmp.height}`;
    }

    this.ctx.drawImage(bmp, 0, 0);
    bmp.close();
  }

  // ── Metrics ─────────────────────────────────────────────────────────────────
  get fps() {
    const t = this._times;
    if (t.length < 2) return 0;
    const span = t[t.length - 1] - t[0];
    return span > 0 ? (t.length - 1) / (span / 1000) : 0;
  }

  _updateHud() {
    const fps = this.fps;
    this._hudFps.textContent = `${fps.toFixed(1)} fps`;
    this._hudFps.style.color = fps >= 12 ? '#3ddc97' : fps >= 5 ? '#e0b84a' : '#e05c5c';
    this._hudLat.textContent = this._lastLatency >= 0 ? `${this._lastLatency} ms` : '— ms';
    this._hudLat.style.color = this._lastLatency >= 0 && this._lastLatency < 120 ? '#8ea0c6'
      : this._lastLatency >= 0 && this._lastLatency < 300 ? '#e0b84a' : '#e05c5c';
    this._hudDrop.textContent = `${this._dropped} drop`;
  }

  _watchStall() {
    if (!this._running || this._mode === 'radar') return;
    const since = performance.now() - Math.max(this._lastFrameAt, this._starterAt);
    if (since > 4000) {
      this._stallHits++;
      this._setStatus('STALLED', '#e0b84a');
      // Re-subscribe once per ~4s (max 3 attempts), then leave to the operator
      if (this._stallHits <= 3) {
        if (this._mode === 'vnc') {
          this._sendOp({ type: 'vnc_subscribe', devId: this.deviceId, quality: this._quality });
        } else if (this._mode === 'v2') {
          this._sendOp({ type: 'vnc_v2_subscribe', devId: this.deviceId, quality: this._quality });
        } else if (this._mode === 'duplo') {
          this._sendOp({ type: 'vnc_subscribe', devId: this.deviceId, quality: this._quality });
          this._sendOp({ type: 'vnc_v2_subscribe', devId: this.deviceId, quality: this._quality });
        }
        this._starterAt = performance.now();
      }
    } else if (this._running && this._stallHits > 0 && since < 2000) {
      this._stallHits = 0;
      this._setStatus('LIVE', '#3ddc97');
    }
  }

  // ── Adaptive quality ────────────────────────────────────────────────────────
  _adaptQuality() {
    if (!this._running || this._mode === 'radar') return;
    const fps = this.fps;
    if (fps === 0) { this._stableLow = this._stableHigh = 0; return; }
    const lat = this._lastLatency;

    const bad  = fps < Math.max(5, this._fpsTarget * 0.35) || (lat > 350);
    const good = fps > Math.max(14, this._fpsTarget * 0.75) && (lat < 0 || lat < 140);

    if (bad)       { this._stableLow++;  this._stableHigh = 0; }
    else if (good) { this._stableHigh++; this._stableLow  = 0; }
    else           { this._stableLow = this._stableHigh = 0; }

    if (this._stableLow >= 3 && this._quality > 15) {
      this._quality = Math.max(15, this._quality - 8);
      this._applyQualityChange();
      this._stableLow = 0;
    } else if (this._stableHigh >= 5 && this._quality < 85) {
      this._quality = Math.min(85, this._quality + 4);
      this._applyQualityChange();
      this._stableHigh = 0;
    }
  }

  _applyQualityChange() {
    const sl = this.container.querySelector('#_hv_q');
    const lb = this.container.querySelector('#_hv_ql');
    if (sl) sl.value = this._quality;
    if (lb) lb.textContent = this._quality + '%';
    if (this._running && this._mode !== 'radar') {
      this._cmd('SET_SILENT_VNC_QUALITY', { quality: this._quality, fps: this._fpsTarget });
    }
  }

  // ── Coordinate mapping (zoom-safe, contain-safe) ─────────────────────────────
  _mapCoords(clientX, clientY) {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0.5, y: 0.5 };
    return {
      x: Math.max(0, Math.min(1, (clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (clientY - r.top) / r.height)),
    };
  }

  _cmd(cmd, args = {}) {
    this._send({ type: 'cmd', target: this.deviceId, cmd, args });
  }

  _sendOp(obj) { this._send(obj); }

  // ── Input ───────────────────────────────────────────────────────────────────
  _bindInput() {
    const c = this.canvas;
    const SWIPE_THRESHOLD = 0.03;   // 3% of screen
    const LONG_PRESS_MS = 520;

    const placeRing = (clientX, clientY, active) => {
      const wr = this.wrapEl.getBoundingClientRect();
      this.ringEl.style.left = (clientX - wr.left) + 'px';
      this.ringEl.style.top  = (clientY - wr.top) + 'px';
      this.ringEl.classList.toggle('on', !!active);
    };

    c.addEventListener('pointerdown', e => {
      if (e.pointerType === 'touch' && e.isPrimary === false) return;
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      c.focus();
      this._down = true;
      this._pointerId = e.pointerId;
      this._downAt = performance.now();
      this._origin = this._mapCoords(e.clientX, e.clientY);
      this._moved = false;
      this._cursor = this._origin;
      c.setPointerCapture?.(e.pointerId);
      placeRing(e.clientX, e.clientY, true);
    }, { passive: false });

    c.addEventListener('pointermove', e => {
      this._cursor = this._mapCoords(e.clientX, e.clientY);
      if (!this._down) return;
      const cur = this._cursor;
      const dist = Math.hypot(cur.x - this._origin.x, cur.y - this._origin.y);
      if (dist > SWIPE_THRESHOLD) this._moved = true;
      placeRing(e.clientX, e.clientY, true);
    });

    const finish = (e) => {
      if (!this._down) return;
      this._down = false;
      this.ringEl.classList.remove('on');
      const up = e.clientX != null ? this._mapCoords(e.clientX, e.clientY) : this._cursor;
      const dur = performance.now() - this._downAt;
      const dx = up.x - this._origin.x;
      const dy = up.y - this._origin.y;
      const moved = Math.hypot(dx, dy) >= SWIPE_THRESHOLD;

      if (!moved) {
        if (dur >= LONG_PRESS_MS) {
          this._cmd('LONG_PRESS', { x: this._origin.x, y: this._origin.y });
        } else {
          this._cmd('TAP', { x: this._origin.x, y: this._origin.y });
        }
      } else {
        this._cmd('SWIPE', {
          x1: this._origin.x, y1: this._origin.y,
          x2: up.x, y2: up.y,
          duration: Math.max(70, Math.min(Math.round(dur), 1200)),
        });
      }
    };
    c.addEventListener('pointerup', finish);
    c.addEventListener('pointercancel', () => { this._down = false; this.ringEl.classList.remove('on'); });

    c.addEventListener('contextmenu', e => {
      e.preventDefault();
      const p = this._mapCoords(e.clientX, e.clientY);
      this._cmd('LONG_PRESS', { x: p.x, y: p.y });
    });

    // Scroll → swipe (normalized, clamped)
    c.addEventListener('wheel', e => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        this._setZoom(this._zoom * (e.deltaY < 0 ? 1.1 : 0.9));
        return;
      }
      const p = this._mapCoords(e.clientX, e.clientY);
      const delta = Math.max(-0.4, Math.min(0.4, e.deltaY / 600));
      this._cmd('SWIPE', {
        x1: p.x, y1: p.y,
        x2: p.x, y2: Math.max(0.01, Math.min(0.99, p.y - delta)),
        duration: 160,
      });
    }, { passive: false });

    // Two-finger pinch zoom (tablets)
    c.addEventListener('touchstart', e => {
      if (e.touches.length === 2) {
        this._pinch.active = true;
        this._pinch.dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
      }
    }, { passive: false });
    c.addEventListener('touchmove', e => {
      if (!this._pinch.active || e.touches.length !== 2) return;
      e.preventDefault();
      const d = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      if (this._pinch.dist > 0) this._setZoom(this._zoom * (d / this._pinch.dist));
      this._pinch.dist = d;
    }, { passive: false });
    c.addEventListener('touchend', () => { this._pinch.active = false; });

    // Keyboard
    c.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey) {
        switch (e.key.toLowerCase()) {
          case 'h': this._cmd('HOME', {}); return;
          case 'b': this._cmd('BACK', {}); return;
          case 'r': this._cmd('RECENTS', {}); return;
          case 'c': this._cmd('LOCK_DEVICE', {}); return;
          case 's': this.start(); return;
          case 'q': this.stop(); return;
          case 'v':
            navigator.clipboard?.readText?.().then(t => {
              if (t) { this._cmd('SET_CLIPBOARD', { text: t }); setTimeout(() => this._cmd('TYPE', { text: t }), 90); }
            }).catch(() => {});
            return;
        }
      }
      switch (e.key) {
        case 'Escape':    this._cmd('BACK', {}); return;
        case 'F1':        this._cmd('HOME', {}); return;
        case 'F2':        this._cmd('RECENTS', {}); return;
        case 'F3':        this._cmd('QUICK_SETTINGS', {}); return;
        case 'F5':        this._cmd('FORCE_RESTART_VNC', {}); return;
        case 'Tab':       e.preventDefault(); this._cmd('TYPE', { text: '\t' }); return;
        case 'Backspace': e.preventDefault(); this._cmd('TYPE', { text: '\b' }); return;
        case 'Enter':     e.preventDefault(); this._cmd('TYPE', { text: '\n' }); return;
        case 'Delete':    e.preventDefault(); this._cmd('TYPE', { text: '\x7f' }); return;
        case 'ArrowUp':    e.preventDefault(); this._cmd('SWIPE', { x1: .5, y1: .66, x2: .5, y2: .28, duration: 190 }); return;
        case 'ArrowDown':  e.preventDefault(); this._cmd('SWIPE', { x1: .5, y1: .28, x2: .5, y2: .66, duration: 190 }); return;
        case 'ArrowLeft':  e.preventDefault(); this._cmd('SWIPE', { x1: .78, y1: .5, x2: .2, y2: .5, duration: 190 }); return;
        case 'ArrowRight': e.preventDefault(); this._cmd('SWIPE', { x1: .2, y1: .5, x2: .78, y2: .5, duration: 190 }); return;
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        this._cmd('TYPE', { text: e.key });
      }
    });
  }

  _setZoom(z) {
    this._zoom = Math.max(1, Math.min(3, z));
    this._applyZoom();
    const sl = this.container.querySelector('#_hv_zoom');
    const lb = this.container.querySelector('#_hv_zl');
    if (sl) sl.value = Math.round(this._zoom * 100);
    if (lb) lb.textContent = Math.round(this._zoom * 100) + '%';
  }

  // ── Placeholder ─────────────────────────────────────────────────────────────
  _drawPlaceholder() {
    const c = this.ctx;
    const w = this.canvas.width, h = this.canvas.height;
    c.fillStyle = '#05060d';
    c.fillRect(0, 0, w, h);
    c.strokeStyle = '#1c2340';
    c.lineWidth = 1.5;
    c.beginPath();
    if (c.roundRect) c.roundRect(w / 2 - 80, h / 2 - 120, 160, 240, 16);
    else c.rect(w / 2 - 80, h / 2 - 120, 160, 240);
    c.stroke();
    c.fillStyle = '#3d4c76';
    c.font = 'bold 12px ui-monospace,monospace';
    c.textAlign = 'center';
    c.fillText('Press ▶ START', w / 2, h / 2 + 6);
    c.font = '10px ui-monospace,monospace';
    c.fillStyle = '#2a3352';
    c.fillText(`Mode: ${this._mode.toUpperCase()}`, w / 2, h / 2 + 26);
    c.textAlign = 'left';
  }

  // ── Ly bridge ───────────────────────────────────────────────────────────────
  onHierarchy(data) {
    if (this._mode !== 'radar') return;
    this._ensureLyReader(this.container.querySelector('#_hv_radarpanel'));
    if (this._lyReader) this._lyReader.update(data);
  }

  onResize() {
    if (this._lyReader) this._lyReader.onResize();
  }

  // ── Cleanup ─────────────────────────────────────────────────────────────────
  destroy() {
    this.stop();
    if (this._lyReader) { this._lyReader.destroy(); this._lyReader = null; }
    cancelAnimationFrame(this._rafId);
    clearInterval(this._qaTimer);
    clearInterval(this._sparkTimer);
    if (this._pending) { this._pending.close(); this._pending = null; }
    try { this._worker.removeEventListener('message', this._onWorkerMsg); } catch {}
    releaseWorker();
  }
}
