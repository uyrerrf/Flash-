'use strict';
/**
 * LyReader v4 — professional accessibility-tree renderer.
 *
 * Renders the live Android accessibility hierarchy as a pixel-accurate,
 * interactive wireframe of the device screen.
 *
 * Highlights:
 *  - Accurate absolute-coordinate layout (device pixels → CSS pixels) with
 *    letterboxed device frame and DPI-crisp borders.
 *  - Semantic node painting: containers, text, buttons, inputs, toggles,
 *    sliders, checkboxes, scroll areas, keyboard keys, pattern lock, swipe hint.
 *  - Interactive: tap, long-press, drag-select, wheel scroll, keyboard input,
 *    inline text editing, pattern drawing, unlock swipe.
 *  - Professional HUD: live status, package, node count, latency/age, hover
 *    inspector tooltip, focus finder, "interactive only" filter.
 *  - Server-side polling via hierarchy_subscribe (no duplicate round trips).
 */

class LyReader {
  constructor(container, deviceId, sendFn, screenW = 1080, screenH = 1920) {
    this._container = container;
    this._deviceId  = deviceId;
    this._send      = sendFn;
    this._screenW   = screenW || 1080;
    this._screenH   = screenH || 1920;

    this._root       = null;
    this._package    = '';
    this._updatedAt  = 0;
    this._focused    = null;      // { key, node, el, inner }
    this._scale      = 1;
    this._ox         = 0;
    this._oy         = 0;
    this._layer      = null;
    this._deviceEl   = null;

    this._polling    = false;
    this._pollTimer  = null;
    this._refreshTimer = null;
    this._renderScheduled = false;

    this._interactiveOnly = false;
    this._showInspector   = true;
    this._hoverEl = null;

    this._lastTapAt = 0;

    this._injectStyle();
    this._build();
  }

  // ── CSS (injected once) ─────────────────────────────────────────────────────
  _injectStyle() {
    if (document.getElementById('ly-reader-style')) return;
    const css = `
    .ly-root{position:relative;width:100%;height:100%;overflow:hidden;background:
      radial-gradient(1200px 600px at 50% -10%,#141a33 0%,#07080f 55%,#04040a 100%);
      font-family:'Inter','Segoe UI',system-ui,-apple-system,'Helvetica Neue',sans-serif;
      color:#c9d3ea;user-select:none;outline:none}
    .ly-stage{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
    .ly-stage::before{content:'';position:absolute;inset:0;pointer-events:none;
      background-image:linear-gradient(rgba(90,110,180,.05) 1px,transparent 1px),
                       linear-gradient(90deg,rgba(90,110,180,.05) 1px,transparent 1px);
      background-size:28px 28px;mask-image:radial-gradient(ellipse at center,#000 55%,transparent 100%)}
    .ly-device{position:absolute;border-radius:18px;background:#0a0b14;
      box-shadow:0 0 0 1px rgba(120,150,255,.22),0 18px 60px rgba(0,0,0,.65),
                 inset 0 0 0 1px rgba(255,255,255,.03);overflow:hidden}
    .ly-screen{position:absolute;inset:0;background:#05060b;overflow:hidden}
    .ly-layer{position:absolute;inset:0}
    .ly-hud{position:absolute;top:8px;left:8px;right:8px;display:flex;align-items:center;gap:8px;
      padding:5px 10px;border-radius:9px;background:rgba(8,10,20,.78);
      border:1px solid rgba(110,140,255,.18);backdrop-filter:blur(8px);
      font-size:10px;letter-spacing:.4px;z-index:50;pointer-events:none}
    .ly-badge{display:inline-flex;align-items:center;gap:5px;font-weight:800;
      font-size:10px;letter-spacing:1.6px;color:#7aa2ff}
    .ly-dot{width:6px;height:6px;border-radius:50%;background:#3ddc97;
      box-shadow:0 0 8px #3ddc97;animation:lyPulse 1.6s ease-in-out infinite}
    @keyframes lyPulse{0%,100%{opacity:1}50%{opacity:.35}}
    .ly-hud .ly-sep{width:1px;height:12px;background:rgba(120,150,255,.2)}
    .ly-hud .ly-meter{color:#8fa0c8}
    .ly-hud .ly-meter b{color:#cdd8f5;font-weight:600}
    .ly-hud .ly-spacer{flex:1}
    .ly-toggle{pointer-events:auto;cursor:pointer;border:1px solid rgba(110,140,255,.22);
      background:rgba(18,22,40,.9);color:#8ea3d6;border-radius:6px;padding:2px 8px;
      font-size:10px;letter-spacing:.3px;font-weight:600;transition:all .15s}
    .ly-toggle:hover{border-color:#5e83ff;color:#cfe0ff;background:rgba(40,60,130,.55)}
    .ly-toggle.on{background:rgba(46,74,180,.65);border-color:#7092ff;color:#e6efff}
    .ly-empty{position:absolute;inset:0;display:flex;flex-direction:column;gap:10px;
      align-items:center;justify-content:center;color:#4c5a80;font-size:11px;letter-spacing:2px}
    .ly-empty .ly-ring{width:46px;height:46px;border-radius:14px;
      border:1px solid rgba(110,140,255,.35);display:flex;align-items:center;justify-content:center;
      color:#6b86c8;font-size:20px;box-shadow:inset 0 0 22px rgba(60,90,190,.25)}
    .ly-tip{position:absolute;z-index:60;pointer-events:none;display:none;max-width:260px;
      border-radius:10px;padding:8px 10px;background:rgba(9,12,22,.95);
      border:1px solid rgba(110,140,255,.25);box-shadow:0 12px 36px rgba(0,0,0,.6);
      font-size:10px;line-height:1.45;color:#c7d3f0}
    .ly-tip b{color:#8fb0ff;font-weight:600}
    .ly-tip code{color:#9be3b6;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:9.5px;word-break:break-all}

    /* Node primitives */
    .ly-n{position:absolute;box-sizing:border-box;overflow:hidden;border-radius:4px;transition:background .12s,box-shadow .12s,opacity .12s}
    .ly-n-container{border:1px solid rgba(96,120,200,.13)}
    .ly-n-text{display:flex;align-items:center;padding:0 3px;color:#aebbe0}
    .ly-n-text span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%}
    .ly-n-click{cursor:pointer;background:rgba(46,66,140,.16);border:1px solid rgba(110,140,255,.42)}
    .ly-n-click:hover{background:rgba(64,94,200,.32);border-color:#86a6ff;box-shadow:0 0 0 1px rgba(110,140,255,.4)}
    .ly-n-click.primary{background:linear-gradient(180deg,rgba(64,96,214,.34),rgba(38,58,140,.30));border-color:rgba(120,150,255,.6)}
    .ly-n-click.disabled{opacity:.4;cursor:default}
    .ly-n-edit{cursor:text;background:rgba(10,30,22,.88);border:1px solid rgba(61,220,151,.45);
      display:flex;align-items:center;padding:0 6px;border-radius:4px}
    .ly-n-edit.focused{border-color:#3ddc97;box-shadow:0 0 0 3px rgba(61,220,151,.16)}
    .ly-n-edit span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%;color:#bfe9d3}
    .ly-n-edit.focused span{color:#eafff5}
    .ly-caret{display:inline-block;width:1.5px;height:1em;background:#3ddc97;vertical-align:-2px;
      margin-left:1px;animation:lyBlink 1s steps(1) infinite}
    @keyframes lyBlink{50%{opacity:0}}
    .ly-n-focus{outline:1.5px solid rgba(122,162,255,.75);outline-offset:1px}
    .ly-n-badge{position:absolute;right:2px;top:2px;font-size:8px;color:#90a6df;
      background:rgba(8,10,20,.85);border-radius:3px;padding:0 3px;pointer-events:none}
    .ly-scrollbar{position:absolute;right:2px;top:4px;bottom:4px;width:2px;background:rgba(120,150,255,.08);border-radius:2px}
    .ly-scrollbar i{position:absolute;display:block;width:100%;height:26%!important;background:rgba(130,160,255,.42);border-radius:2px}
    .ly-switch{position:absolute;right:3px;top:50%;transform:translateY(-50%);width:28px;height:16px;
      border-radius:9px;background:rgba(80,95,140,.4);border:1px solid rgba(120,150,255,.3)}
    .ly-switch::after{content:'';position:absolute;top:1.5px;left:2px;width:11px;height:11px;border-radius:50%;
      background:#8ea3d6;transition:all .15s}
    .ly-switch.on{background:rgba(61,220,151,.35);border-color:#3ddc97}
    .ly-switch.on::after{left:13px;background:#3ddc97}
    .ly-slider{position:absolute;left:4px;right:4px;bottom:4px;height:3px;border-radius:2px;background:rgba(120,150,255,.22)}
    .ly-slider i{position:absolute;height:100%;background:#7aa2ff;border-radius:2px}
    .ly-check{position:absolute;left:2px;top:50%;transform:translateY(-50%);width:13px;height:13px;
      border:1.5px solid rgba(120,150,255,.55);border-radius:3px}
    .ly-check.on{background:#3ddc97;border-color:#3ddc97;box-shadow:0 0 8px rgba(61,220,151,.5)}
    .ly-check.on::after{content:'';position:absolute;left:3px;top:0px;width:4px;height:8px;
      border:solid #05130c;border-width:0 2px 2px 0;transform:rotate(45deg)}
    .ly-key{position:absolute;display:flex;align-items:center;justify-content:center;cursor:pointer;
      background:linear-gradient(180deg,rgba(34,44,84,.85),rgba(20,26,52,.9));
      border:1px solid rgba(110,140,255,.3);border-radius:6px;color:#c6d4f5;font-weight:600;
      box-shadow:0 1px 0 rgba(255,255,255,.05);touch-action:manipulation}
    .ly-key:hover{background:linear-gradient(180deg,rgba(56,76,146,.95),rgba(30,40,84,.95));border-color:#86a6ff}
    .ly-key:active{transform:translateY(1px);background:rgba(70,100,220,.6)}
    .ly-n-pin{position:absolute;display:flex;align-items:center;justify-content:center;cursor:pointer;
      border-radius:50%;background:rgba(22,30,60,.85);border:1px solid rgba(110,140,255,.35);color:#cfe0ff;font-weight:700}
    .ly-pattern{position:absolute;cursor:crosshair}
    .ly-swipe{position:absolute;display:flex;align-items:center;justify-content:center;cursor:ns-resize;
      border:1px dashed rgba(110,140,255,.35);border-radius:10px;color:#7f93c4;font-size:10px;letter-spacing:1.4px;
      background:rgba(30,40,84,.18)}
    `;
    const style = document.createElement('style');
    style.id = 'ly-reader-style';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ── DOM scaffold ────────────────────────────────────────────────────────────
  _build() {
    this._container.innerHTML = '';
    this._container.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;';

    this._rootEl = document.createElement('div');
    this._rootEl.className = 'ly-root';
    this._rootEl.tabIndex = 0;
    this._container.appendChild(this._rootEl);

    const stage = document.createElement('div');
    stage.className = 'ly-stage';
    this._rootEl.appendChild(stage);
    this._stage = stage;

    this._deviceEl = document.createElement('div');
    this._deviceEl.className = 'ly-device';
    stage.appendChild(this._deviceEl);

    const screen = document.createElement('div');
    screen.className = 'ly-screen';
    this._deviceEl.appendChild(screen);

    this._layer = document.createElement('div');
    this._layer.className = 'ly-layer';
    screen.appendChild(this._layer);

    // Empty state
    this._empty = document.createElement('div');
    this._empty.className = 'ly-empty';
    this._empty.innerHTML = `<div class="ly-ring">◎</div><div>LY READER · AWAITING TREE</div>`;
    this._layer.appendChild(this._empty);

    // HUD
    this._hud = document.createElement('div');
    this._hud.className = 'ly-hud';
    this._hud.innerHTML = `
      <span class="ly-badge"><span class="ly-dot"></span>LY</span>
      <span class="ly-sep"></span>
      <span class="ly-meter" id="ly_pkg">—</span>
      <span class="ly-sep"></span>
      <span class="ly-meter"><b id="ly_count">0</b> nodes</span>
      <span class="ly-sep"></span>
      <span class="ly-meter" id="ly_age">—</span>
      <span class="ly-spacer"></span>
      <button class="ly-toggle" id="ly_only" title="Show only interactive nodes">INTERACTIVE</button>
      <button class="ly-toggle on" id="ly_insp" title="Hover inspector">INSPECT</button>`;
    this._rootEl.appendChild(this._hud);

    this._pkgEl   = this._hud.querySelector('#ly_pkg');
    this._countEl = this._hud.querySelector('#ly_count');
    this._ageEl   = this._hud.querySelector('#ly_age');
    this._onlyBtn = this._hud.querySelector('#ly_only');
    this._inspBtn = this._hud.querySelector('#ly_insp');

    this._onlyBtn.addEventListener('click', () => {
      this._interactiveOnly = !this._interactiveOnly;
      this._onlyBtn.classList.toggle('on', this._interactiveOnly);
      if (this._rootElData) this._render();
    });
    this._inspBtn.addEventListener('click', () => {
      this._showInspector = !this._showInspector;
      this._inspBtn.classList.toggle('on', this._showInspector);
      if (!this._showInspector) this._tip.style.display = 'none';
    });

    // Tooltip
    this._tip = document.createElement('div');
    this._tip.className = 'ly-tip';
    this._rootEl.appendChild(this._tip);

    // Hidden text input for IME/typing
    this._input = document.createElement('input');
    this._input.type = 'text';
    this._input.autocomplete = 'off';
    this._input.spellcheck = false;
    this._input.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:1px;opacity:0;';
    this._rootEl.appendChild(this._input);
    this._bindInput();

    this._rootEl.addEventListener('keydown', e => this._onKeydown(e));
    this._rootEl.addEventListener('contextmenu', e => e.preventDefault());

    // age ticker
    this._ageTimer = setInterval(() => this._updateAge(), 500);

    // resize observer
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(() => this.onResize());
      this._ro.observe(this._container);
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────────
  update(data) {
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
    if (!data) return;
    const payload = data.hierarchy ? data : (data.data && data.data.hierarchy ? data.data : data);
    const hier = payload.hierarchy || payload;
    if (!hier) return;

    this._rootElData = hier;
    this._root = hier;

    if (payload.package) this._package = String(payload.package);
    else if (hier.windowPackage) this._package = String(hier.windowPackage);

    const rb = hier.bounds || {};
    if (rb.w > 0) this._screenW = rb.w;
    if (rb.h > 0) this._screenH = rb.h;

    this._updatedAt = performance.now();
    this._empty.style.display = 'none';
    this._render();
    this._updateHud();
    this._updateAge();
  }

  startPolling(ms = 700) {
    if (this._polling) return;
    this._polling = true;
    // Server-side polling — avoids one WS round trip per poll per operator
    this._send({ type: 'hierarchy_subscribe', devId: this._deviceId, interval: Math.max(250, ms | 0) });
    // Ask once immediately so the first frame is fast
    this._requestHierarchy();
  }

  stopPolling() {
    if (!this._polling) return;
    this._polling = false;
    this._send({ type: 'hierarchy_unsubscribe', devId: this._deviceId });
    clearTimeout(this._refreshTimer);
  }

  destroy() {
    this.stopPolling();
    clearInterval(this._ageTimer);
    clearTimeout(this._refreshTimer);
    if (this._ro) { try { this._ro.disconnect(); } catch {} }
    this._container.innerHTML = '';
  }

  onResize() {
    if (this._root) this._render();
  }

  // ── Rendering ───────────────────────────────────────────────────────────────
  _scheduleRender() {
    if (this._renderScheduled) return;
    this._renderScheduled = true;
    requestAnimationFrame(() => {
      this._renderScheduled = false;
      if (this._root) this._render();
    });
  }

  _render() {
    const root = this._rootElData || this._root;
    if (!root) return;

    const cw = this._rootEl.clientWidth  || 360;
    const ch = this._rootEl.clientHeight || 640;
    const hudH = 26;
    const pad = 10;
    const availW = Math.max(50, cw - pad * 2);
    const availH = Math.max(50, ch - pad * 2 - hudH);

    const sw = this._screenW || 1080;
    const sh = this._screenH || 1920;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const scale = Math.min(availW / sw, availH / sh);
    const devW = Math.round(sw * scale);
    const devH = Math.round(sh * scale);
    const ox = Math.round((cw - devW) / 2);
    const oy = Math.round((ch - devH) / 2);

    this._deviceEl.style.left   = ox + 'px';
    this._deviceEl.style.top    = oy + 'px';
    this._deviceEl.style.width  = devW + 'px';
    this._deviceEl.style.height = devH + 'px';

    this._layer.innerHTML = '';
    this._nodes = [];
    this._hoverEl = null;
    this._focused = null;
    this._scale = scale;

    // Walk and paint
    this._walk(root, sw, sh, 0);

    // Keep track of the last focus candidate so the hidden input keeps routing text
    if (this._pendingFocusKey) {
      const hit = this._nodes.find(n => n.key === this._pendingFocusKey);
      if (hit && hit.node.editable) {
        this._focused = hit;
        hit.el.classList.add('focused');
      }
      this._pendingFocusKey = null;
    }
  }

  _walk(node, sw, sh, depth) {
    if (!node) return;
    const b = node.bounds;

    if (b && b.w > 0 && b.h > 0 && b.x + b.w > 0 && b.y + b.h > 0 && b.x < sw && b.y < sh) {
      const el = this._paintNode(node, b, sw, sh, depth);
      if (el) this._layer.appendChild(el);
    }
    const kids = node.children || [];
    for (let i = 0; i < kids.length; i++) this._walk(kids[i], sw, sh, depth + 1);
  }

  _nodeKey(node, b) {
    return (node.id || node.class || '') + '|' + (node.text || node.desc || '').slice(0, 24) + '|' +
      Math.round(b.x) + ',' + Math.round(b.y) + ',' + Math.round(b.w) + ',' + Math.round(b.h);
  }

  _paintNode(node, b, sw, sh, depth) {
    const scale = this._scale;
    const cls   = (node.class || '').toLowerCase();
    const text  = (node.text || node.desc || node.hint || node.tooltip || '').toString();
    const shortCls = (node.class || '').split('.').pop() || 'View';

    const isEditable = !!(node.editable || cls.includes('edittext') || cls.includes('autocompletetextview'));
    const isClickable = !!(node.clickable || cls.includes('button')) && !isEditable;
    const isKeyboard = !!(node.isKeyboard || node.isKeyboardKey);
    const isKey = !!node.isKeyboardKey;
    const isPin = !!node.isPinDigit;
    const isSwitch = cls.includes('switch') || cls.includes('togglebutton');
    const isCheckbox = cls.includes('checkbox') || cls.includes('checkedtextview');
    const isSeekBar = cls.includes('seekbar') || cls.includes('progressbar');
    const isScrollable = !!node.scrollable;
    const hasText = text && text.length > 0;
    const enabled = node.enabled !== false;
    const checked = !!node.checked;

    // Filter mode
    if (this._interactiveOnly && !(isClickable || isEditable || isScrollable || isKey || isPin || isSwitch || isCheckbox)) {
      return null;
    }

    if (node.isPatternLock && node.patternGrid) return this._paintPattern(node, b, sw, sh);
    if (node.isSwipeUnlock && node.swipeHint)   return this._paintSwipeHint(node, b, sw, sh);
    if (isKey) return this._paintKey(node, b, sw, sh, text);
    if (isPin) return this._paintPin(node, b, sw, sh, text);

    const lx = Math.round(b.x * scale);
    const ly = Math.round(b.y * scale);
    const lw = Math.max(1, Math.round(b.w * scale));
    const lh = Math.max(1, Math.round(b.h * scale));
    const fs = Math.max(7, Math.min(14, lh * 0.46, lw / Math.max(3, Math.min(text.length || 3, 18)) * 1.5));

    // Skip invisible containers that are noise
    if (!hasText && !isClickable && !isEditable && !isScrollable && !isSwitch && !isCheckbox && !isSeekBar) {
      const minSide = Math.round(70 * scale);
      if (lw < minSide && lh < minSide) return null;
    }

    const div = document.createElement('div');
    div.className = 'ly-n';
    div.style.left = lx + 'px';
    div.style.top = ly + 'px';
    div.style.width = lw + 'px';
    div.style.height = lh + 'px';
    div.style.zIndex = String(1 + depth);

    let inner = null;

    if (isEditable) {
      div.className = 'ly-n ly-n-edit' + (node.focused ? ' focused' : '');
      div.style.fontSize = fs + 'px';
      const span = document.createElement('span');
      let disp = text;
      if (node.password && text) disp = '●'.repeat(Math.min(text.length, 28));
      if (node.focused && !disp) span.innerHTML = '<i class="ly-caret"></i>';
      else span.textContent = disp;
      div.appendChild(span);
      inner = span;
      div.addEventListener('click', e => { e.stopPropagation(); this._tapNode(node, sw, sh); this._focusField(node, div, span); });

    } else if (isClickable) {
      const prim = cls.includes('button') || cls.includes('btn') || node.id?.includes(':id/button');
      div.className = 'ly-n ly-n-click' + (prim ? ' primary' : '') + (enabled ? '' : ' disabled');
      if (hasText) {
        div.style.display = 'flex';
        div.style.alignItems = 'center';
        div.style.justifyContent = 'center';
        const span = document.createElement('span');
        span.style.cssText = `font-size:${fs}px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 3px;text-align:center;color:${prim ? '#e6eeff' : '#b6c6ea'}`;
        span.textContent = text;
        div.appendChild(span);
      }
      if (isSwitch || isCheckbox) {
        const swEl = document.createElement('div');
        swEl.className = 'ly-switch' + (checked ? ' on' : '');
        div.appendChild(swEl);
      }
      if (enabled) this._bindTap(div, node, sw, sh);
    } else if (hasText) {
      div.className = 'ly-n ly-n-text';
      const span = document.createElement('span');
      span.style.fontSize = fs + 'px';
      span.textContent = text;
      div.appendChild(span);
      if (isSwitch || isCheckbox) {
        const swEl = document.createElement('div');
        swEl.className = 'ly-switch' + (checked ? ' on' : '');
        div.appendChild(swEl);
      }
    } else if (isSwitch || isCheckbox) {
      div.className = 'ly-n ly-n-click';
      const swEl = document.createElement('div');
      swEl.className = (isSwitch ? 'ly-switch' : 'ly-check') + (checked ? ' on' : '');
      div.appendChild(swEl);
      if (enabled) this._bindTap(div, node, sw, sh);
    } else if (isSeekBar) {
      div.className = 'ly-n';
      const bar = document.createElement('div');
      bar.className = 'ly-slider';
      const fill = document.createElement('i');
      fill.style.width = Math.max(0, Math.min(100, Number(node.progress ?? 50))) + '%';
      bar.appendChild(fill);
      div.appendChild(bar);
    } else {
      div.className = 'ly-n ly-n-container';
    }

    if (node.focused && !isEditable) div.classList.add('ly-n-focus');

    // Scroll indicator
    if (isScrollable) {
      const bar = document.createElement('div');
      bar.className = 'ly-scrollbar';
      const thumb = document.createElement('i');
      thumb.style.height = '30%';
      thumb.style.top = '0%';
      bar.appendChild(thumb);
      div.appendChild(bar);
      this._bindScroll(div, node, sw, sh);
    }

    // Hover inspector + node bookkeeping
    this._registerNode({ node, el: div, inner, key: this._nodeKey(node, b), cls: shortCls, text });

    return div;
  }

  _registerNode(entry) {
    this._nodes.push(entry);
    entry.el.addEventListener('mousemove', e => this._showTip(e, entry));
    entry.el.addEventListener('mouseleave', () => { this._tip.style.display = 'none'; });
  }

  _showTip(e, entry) {
    if (!this._showInspector) return;
    const n = entry.node, b = n.bounds || {};
    const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const flags = [
      n.clickable && 'clickable', n.editable && 'editable', n.scrollable && 'scrollable',
      n.checked && 'checked', n.focused && 'focused', n.password && 'password',
      n.enabled === false && 'disabled',
    ].filter(Boolean).join(' · ');

    this._tip.innerHTML =
      `<div style="margin-bottom:3px"><b>${esc(entry.cls)}</b></div>` +
      (entry.text ? `<div style="margin-bottom:3px;color:#dbe4ff">${esc(entry.text.slice(0, 120))}</div>` : '') +
      (n.id ? `<div><code>${esc(n.id)}</code></div>` : '') +
      `<div style="color:#7f90b8;margin-top:3px">${Math.round(b.x)},${Math.round(b.y)} · ${Math.round(b.w)}×${Math.round(b.h)}</div>` +
      (flags ? `<div style="color:#89a6f0;margin-top:2px">${esc(flags)}</div>` : '');

    this._tip.style.display = 'block';
    const rootRect = this._rootEl.getBoundingClientRect();
    const x = e.clientX - rootRect.left + 14;
    const y = e.clientY - rootRect.top + 12;
    this._tip.style.left = Math.min(x, rootRect.width - 270) + 'px';
    this._tip.style.top  = Math.min(y, rootRect.height - 110) + 'px';
  }

  // ── Special node painters ───────────────────────────────────────────────────
  _paintPattern(node, b, sw, sh) {
    const scale = this._scale;
    const lx = Math.round(b.x * scale), ly = Math.round(b.y * scale);
    const lw = Math.max(1, Math.round(b.w * scale)), lh = Math.max(1, Math.round(b.h * scale));
    const div = document.createElement('div');
    div.className = 'ly-pattern';
    div.style.cssText = `left:${lx}px;top:${ly}px;width:${lw}px;height:${lh}px;z-index:5;`;

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', lw); svg.setAttribute('height', lh);
    svg.style.cssText = 'position:absolute;inset:0;overflow:visible;';
    const dots = [];
    for (const pt of (node.patternGrid || [])) {
      const cx = (pt.x - b.x) * scale, cy = (pt.y - b.y) * scale, r = Math.max(4, (pt.r || 20) * scale);
      const c = document.createElementNS(svgNS, 'circle');
      c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', r);
      c.setAttribute('fill', 'rgba(44,60,120,.4)');
      c.setAttribute('stroke', '#6f8cff'); c.setAttribute('stroke-width', '1');
      svg.appendChild(c);
      dots.push({ el: c, px: pt.x, py: pt.y, cx, cy });
    }
    const line = document.createElementNS(svgNS, 'polyline');
    line.setAttribute('fill', 'none'); line.setAttribute('stroke', '#3ddc97');
    line.setAttribute('stroke-width', '2.5'); line.setAttribute('stroke-linecap', 'round'); line.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(line);
    div.appendChild(svg);

    let dragging = false, path = [];
    const hit = (ev) => {
      const r = div.getBoundingClientRect();
      const px = ev.clientX - r.left, py = ev.clientY - r.top;
      for (const d of dots) {
        if (Math.hypot(px - d.cx, py - d.cy) < Math.max(18, d.r + 10) && !path.find(p => p.x === d.px && p.y === d.py)) return d;
      }
      return null;
    };
    const paintPath = () => {
      line.setAttribute('points', path.map(p => {
        const d = dots.find(dd => dd.px === p.x && dd.py === p.y);
        return d ? `${d.cx},${d.cy}` : '';
      }).join(' '));
    };
    div.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      dragging = true; path = [];
      dots.forEach(d => { d.el.setAttribute('fill', 'rgba(44,60,120,.4)'); d.el.setAttribute('stroke', '#6f8cff'); });
      const h = hit(ev);
      if (h) { path.push({ x: h.px, y: h.py }); h.el.setAttribute('fill', 'rgba(61,220,151,.35)'); h.el.setAttribute('stroke', '#3ddc97'); paintPath(); }
    });
    div.addEventListener('pointermove', ev => {
      if (!dragging) return;
      const h = hit(ev);
      if (h) {
        path.push({ x: h.px, y: h.py });
        h.el.setAttribute('fill', 'rgba(61,220,151,.35)'); h.el.setAttribute('stroke', '#3ddc97');
        paintPath();
        if (navigator.vibrate) try { navigator.vibrate(8); } catch {}
      }
    });
    const finish = () => {
      if (!dragging) return;
      dragging = false;
      if (path.length >= 2) {
        for (let i = 0; i < path.length - 1; i++) {
          const p1 = path[i], p2 = path[i + 1];
          setTimeout(() => {
            this._send({ type: 'cmd', target: this._deviceId, cmd: 'SWIPE',
              args: { x1: p1.x / sw, y1: p1.y / sh, x2: p2.x / sw, y2: p2.y / sh, duration: 90 } });
          }, i * 110);
        }
        this._scheduleRefresh(500 + path.length * 110);
      }
    };
    div.addEventListener('pointerup', finish);
    div.addEventListener('pointercancel', finish);
    return div;
  }

  _paintSwipeHint(node, b, sw, sh) {
    const scale = this._scale;
    const div = document.createElement('div');
    div.className = 'ly-swipe';
    div.style.cssText = `left:${Math.round(b.x * scale)}px;top:${Math.round(b.y * scale)}px;` +
      `width:${Math.max(1, Math.round(b.w * scale))}px;height:${Math.max(1, Math.round(b.h * scale))}px;z-index:5;`;
    div.textContent = '↑ SWIPE TO UNLOCK';
    div.addEventListener('click', () => {
      const h = node.swipeHint;
      this._send({ type: 'cmd', target: this._deviceId, cmd: 'SWIPE',
        args: { x1: h.sx / sw, y1: h.sy / sh, x2: h.ex / sw, y2: h.ey / sh, duration: 260 } });
      this._scheduleRefresh(450);
    });
    return div;
  }

  _paintKey(node, b, sw, sh, text) {
    const scale = this._scale;
    const lx = Math.round(b.x * scale), ly = Math.round(b.y * scale);
    const lw = Math.max(1, Math.round(b.w * scale)), lh = Math.max(1, Math.round(b.h * scale));
    const fs = Math.max(8, Math.min(14, lh * 0.5), Math.min(14, lw / Math.max(1, text.length) * 1.2));

    const div = document.createElement('div');
    div.className = 'ly-key';
    div.style.cssText = `left:${lx}px;top:${ly}px;width:${lw}px;height:${lh}px;font-size:${fs}px;z-index:6;`;
    if (text) {
      const allow = lw > lh * 1.9 ? 6 : 3;
      div.textContent = text.length <= allow ? text : text.slice(0, allow);
    }

    const special = {
      '⌫': '\b', 'del': '\b', 'delete': '\b', 'backspace': '\b',
      '↵': '\n', 'enter': '\n', 'return': '\n', '⏎': '\n',
      'space': ' ', ' ': ' ',
    };
    const lower = (text || '').toLowerCase();
    const specialText = lower in special ? special[lower] : null;
    const typeText = (text.length === 1 && text.trim().length === 1) ? text : specialText;

    let down = false;
    const release = (fire) => {
      if (!fire) return;
      if (typeText !== null) {
        this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: typeText } });
        this._echoType(typeText);
      } else {
        this._tapNode(node, sw, sh);
      }
      this._scheduleRefresh(320);
    };
    div.addEventListener('pointerdown', e => { e.preventDefault(); down = true; }, { passive: false });
    div.addEventListener('pointerup', e => { e.preventDefault(); const f = down; down = false; release(f); }, { passive: false });
    div.addEventListener('pointerleave', () => { down = false; });
    div.addEventListener('pointercancel', () => { down = false; });
    return div;
  }

  _echoType(text) {
    if (!this._focused || !this._focused.inner) return;
    const el = this._focused.inner;
    let cur = el.textContent.replace('█', '');
    if (text === '\b') cur = cur.slice(0, -1);
    else if (text === '\n') cur = cur; // keep
    else cur += text;
    el.textContent = cur;
  }

  _paintPin(node, b, sw, sh, text) {
    const scale = this._scale;
    const lx = Math.round(b.x * scale), ly = Math.round(b.y * scale);
    const lw = Math.max(1, Math.round(b.w * scale)), lh = Math.max(1, Math.round(b.h * scale));
    const div = document.createElement('div');
    div.className = 'ly-n-pin';
    div.style.cssText = `left:${lx}px;top:${ly}px;width:${lw}px;height:${lh}px;font-size:${Math.max(10, lh * 0.45)}px;`;
    div.textContent = text;
    this._bindTap(div, node, sw, sh);
    return div;
  }

  // ── Interaction helpers ─────────────────────────────────────────────────────
  _bindTap(div, node, sw, sh) {
    let downAt = 0;
    let longTimer = null;
    div.addEventListener('pointerdown', e => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      downAt = performance.now();
      div.style.filter = 'brightness(1.35)';
      longTimer = setTimeout(() => {
        longTimer = null;
        div.style.filter = '';
        const c = this._center(node, sw, sh);
        this._send({ type: 'cmd', target: this._deviceId, cmd: 'LONG_PRESS', args: c });
        this._scheduleRefresh(450);
      }, 550);
      setTimeout(() => { try { div.setPointerCapture(e.pointerId); } catch {} }, 0);
    }, { passive: false });
    const cancel = () => {
      if (longTimer) { clearTimeout(longTimer); longTimer = null; }
      div.style.filter = '';
    };
    div.addEventListener('pointerup', e => {
      e.preventDefault();
      if (longTimer) { clearTimeout(longTimer); longTimer = null; }
      div.style.filter = '';
      if (performance.now() - downAt < 600) {
        this._tapNode(node, sw, sh, this._center(node, sw, sh));
      }
    }, { passive: false });
    div.addEventListener('pointercancel', cancel);
    div.addEventListener('pointerleave', cancel);
  }

  _center(node, sw, sh) {
    const bc = node.bounds || { x: 0, y: 0, w: 0, h: 0 };
    return {
      x: Math.max(0, Math.min(1, (bc.x + bc.w / 2) / sw)),
      y: Math.max(0, Math.min(1, (bc.y + bc.h / 2) / sh)),
    };
  }

  _tapNode(node, sw, sh, explicit) {
    if (performance.now() - this._lastTapAt < 60) return; // debounce double fires
    this._lastTapAt = performance.now();
    const c = explicit || this._center(node, sw, sh);
    this._send({ type: 'cmd', target: this._deviceId, cmd: 'TAP', args: { x: c.x, y: c.y } });
    this._scheduleRefresh(280);
  }

  _bindScroll(div, node, sw, sh) {
    div.addEventListener('wheel', e => {
      e.stopPropagation();
      e.preventDefault();
      const bc = node.bounds;
      const cx = (bc.x + bc.w / 2) / sw;
      const cy = (bc.y + bc.h / 2) / sh;
      const delta = Math.max(-0.45, Math.min(0.45, (e.deltaY / 500)));
      this._send({ type: 'cmd', target: this._deviceId, cmd: 'SWIPE',
        args: { x1: cx, y1: cy, x2: cx, y2: Math.max(0.01, Math.min(0.99, cy - delta)), duration: 180 } });
      this._scheduleRefresh(240);
    }, { passive: false });
  }

  _focusField(node, div, inner) {
    if (this._focused && this._focused.el !== div) this._focused.el.classList.remove('focused');
    this._focused = { node, el: div, inner };
    div.classList.add('focused');
    this._input.value = '';
    setTimeout(() => { try { this._input.focus({ preventScroll: true }); } catch {} }, 60);
  }

  _bindInput() {
    let composing = false;
    this._input.addEventListener('compositionstart', () => { composing = true; });
    this._input.addEventListener('compositionend', () => {
      composing = false;
      const v = this._input.value;
      if (!v) return;
      this._input.value = '';
      this._dispatchType(v);
    });
    this._input.addEventListener('input', () => {
      if (composing) return;
      const v = this._input.value;
      if (!v) return;
      this._input.value = '';
      this._dispatchType(v);
    });
    this._input.addEventListener('keydown', e => {
      if (e.key === 'Backspace') {
        e.preventDefault();
        this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: '\b' } });
        this._echoType('\b');
        this._scheduleRefresh(300);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: '\n' } });
        this._scheduleRefresh(300);
      }
    });
  }

  _dispatchType(val) {
    if (this._focused && this._focused.inner) {
      const cur = this._focused.inner.textContent + val;
      this._focused.inner.innerHTML = '';
      this._focused.inner.textContent = cur;
      this._focused.inner.appendChild(this._caret());
    }
    this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: val } });
    this._scheduleRefresh(320);
  }

  _caret() {
    const c = document.createElement('i');
    c.className = 'ly-caret';
    return c;
  }

  _onKeydown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (this._focused) return; // focused input handles typing
    if (e.key === 'Backspace') { e.preventDefault(); this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: '\b' } }); this._scheduleRefresh(300); return; }
    if (e.key === 'Enter')     { e.preventDefault(); this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: '\n' } }); this._scheduleRefresh(300); return; }
    if (e.key === 'Escape')    { this._send({ type: 'cmd', target: this._deviceId, cmd: 'BACK', args: {} }); this._scheduleRefresh(350); return; }
    if (e.key.length === 1)    { this._send({ type: 'cmd', target: this._deviceId, cmd: 'TYPE', args: { text: e.key } }); this._scheduleRefresh(300); }
  }

  // ── Polling helpers ─────────────────────────────────────────────────────────
  _scheduleRefresh(ms = 300) {
    clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(() => this._requestHierarchy(), ms);
  }

  _requestHierarchy() {
    this._send({ type: 'cmd', target: this._deviceId, cmd: 'REQUEST_HIERARCHY', args: {}, silent: true });
  }

  // ── HUD ─────────────────────────────────────────────────────────────────────
  _updateHud() {
    const root = this._rootElData;
    let count = 0;
    const walk = n => { if (!n) return; count++; (n.children || []).forEach(walk); };
    walk(root);
    this._countEl.textContent = String(count);
    this._pkgEl.textContent = this._package ? this._package.split('.').slice(-2).join('.') : '—';
  }

  _updateAge() {
    if (!this._ageEl) return;
    if (!this._updatedAt) { this._ageEl.textContent = '—'; return; }
    const age = Math.max(0, Math.round((performance.now() - this._updatedAt) / 1000 * 10) / 10);
    this._ageEl.textContent = age < 60 ? `${age.toFixed(1)}s ago` : `${Math.round(age / 60)}m ago`;
  }
}
