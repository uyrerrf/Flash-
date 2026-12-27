'use strict';
const router = require('express').Router();
const tg = require('../core/telegram');

// GET /api/settings/telegram — current config + recent delivery log
router.get('/', async (req, res) => {
  try {
    const cfg  = await tg.getConfig();
    const log  = await tg.recentLog(30);
    res.json({ ...cfg, log });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/settings/telegram — save config (partial merge ok)
router.post('/', async (req, res) => {
  try {
    const b = req.body || {};
    const patch = {};
    if (b.enabled  !== undefined) patch.enabled = !!b.enabled;
    if (b.silent   !== undefined) patch.silent  = !!b.silent;
    if (b.token    !== undefined) {
      const t = String(b.token).trim();
      // Basic format sanity: <digits>:<token>. Allow empty to clear.
      if (t && !/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(t)) {
        return res.status(400).json({ error: 'Invalid bot token format (expected 123456789:AA...)' });
      }
      patch.token = t;
    }
    if (b.chat_id !== undefined) {
      const c = String(b.chat_id).trim();
      if (c && !/^-?\d{5,}$/.test(c) && !/^@[A-Za-z0-9_]{4,}$/.test(c)) {
        return res.status(400).json({ error: 'Invalid chat ID (use -100…, numeric id, or @channel)' });
      }
      patch.chat_id = c;
    }
    if (b.prefix !== undefined) patch.prefix = String(b.prefix || '');
    if (b.events && typeof b.events === 'object') patch.events = b.events;

    const cfg = await tg.saveConfig(patch);
    res.json({ ok: true, ...cfg });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/settings/telegram/test — send a test message now
router.post('/test', async (req, res) => {
  try {
    const r = await tg.sendTest();
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/settings/telegram/discover — auto-detect chat IDs from getUpdates
router.post('/discover', async (req, res) => {
  try {
    const r = await tg.discoverChats();
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/settings/telegram/log
router.get('/log', async (req, res) => {
  try { res.json(await tg.recentLog(req.query.limit)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
