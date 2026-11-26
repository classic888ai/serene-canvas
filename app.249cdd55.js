/* Serene Canvas — paint-by-number engine for adults 50+.
   Forked from Sparkle Pixels; architecture: SPEC.md §5 (layered canvas,
   mask-reveal artwork). Storage keys keep the sp_ prefix for continuity. */

'use strict';

// ---------------------------------------------------------------- constants
const APP_VERSION = '1.3.0';
let restoring = false;   // suppress pagehide saves while restoring a backup
const CP = 24;                 // art pixels per cell
const COIN_REWARD = 5;         // coins per completed picture
const UNLOCKS = { bomb: 3, brush: 5 };   // imagesCompleted gates
// First-session on-ramp: until a player has finished this many paintings they
// are steered into the tiny 'starter' paintings and given a short daily.
// (Ads are a separate rule: MONETIZATION.interstitial.firstAdAtPainting.)
const NEW_PLAYER_UNTIL = 2;

// ---------------------------------------------------------------- monetization knobs
// EVERY monetization number lives here, so a later remote config.json
// (docs/LIVEOPS_TOP_PLAN.md 3.1) can override them without touching logic.
// Overrides go through applyMonetizationKnobs(), which maps knob names onto
// these fields and CLAMPS each value to a safe range.
// Owner's rules: players see ads unless they finish the painting; ads on
// entering AND exiting a painting (and Next); no cooldown between ads; a
// video unlocks a painting for the visit; a FINISHED painting is unlocked
// for good; anyone who dislikes ads can pay to remove them.
const MONETIZATION = {
  interstitial: {
    enabled: true,
    onOpen: true,           // entering a painting
    onExit: true,           // leaving a painting
    onNext: true,           // "Next painting" on the win panel
    firstAdAtPainting: 3,   // owner: paintings 1 and 2 are ad-free; the first possible
                            // interstitial is ENTERING the 3rd distinct painting (clamped 1-10)
    bounceSeconds: 20,      // enter + exit of the SAME painting within this many seconds = one ad
  },
  // One-time welcome offer (second Play product, same entitlement).
  // DISABLED pending owner approval: the code stays, it simply never shows.
  offer: {
    enabled: false,
    afterPaintings: 3,      // eligible once this many paintings are finished...
    fromSession: 3,         // ...and from this app launch on
    windowHours: 72,        // it may appear for this long after first becoming eligible
  },
  // "Go ad-free" sheet (docs/UPSELL_DESIGN.md). Automatic triggers only ever
  // fire in the gallery; Upsell.open() (the player's own tap) ignores the caps.
  upsell: {
    enabled: true,
    minPaintings: 3,        // never before the player has ENTERED this many paintings
                            // (also never below interstitial.firstAdAtPainting)
    afterAds: 3,            // T1: shown ads this visit
    afterAdsReturning: 2,   // T1 for players with >= returningAds lifetime ads
    returningAds: 6,
    lockedTap: 2,           // T2: nth locked tap of the visit
    finishMinDays: 1,       // T3: days since install
    gapHours: 24,
    backoffAfter: 3, backoffDays: 7,
    longBackoffAfter: 6, longBackoffDays: 30,
    variant: 'A',           // 'A' | 'B' | 'split' (by install id)
    bundle: true,           // two-tier sheet; still needs Play to have priced remove_ads_bundle
  },
};
const MONETIZATION_KNOBS = {   // knob name -> [section, field, kind, min, max]
  'ads.inter.enabled':              ['interstitial', 'enabled', 'bool'],
  'ads.inter.on_open':              ['interstitial', 'onOpen', 'bool'],
  'ads.inter.on_exit':              ['interstitial', 'onExit', 'bool'],
  'ads.inter.on_next':              ['interstitial', 'onNext', 'bool'],
  'ads.inter.first_ad_at_painting': ['interstitial', 'firstAdAtPainting', 'num', 1, 10],
  'offers.welcome.enabled':         ['offer', 'enabled', 'bool'],
  'offers.welcome.after_paintings': ['offer', 'afterPaintings', 'num', 1, 20],
  'offers.welcome.from_session':    ['offer', 'fromSession', 'num', 1, 20],
  'offers.welcome.window_h':        ['offer', 'windowHours', 'num', 24, 168],
  'upsell.enabled':                 ['upsell', 'enabled', 'bool'],
  'upsell.min_paintings':           ['upsell', 'minPaintings', 'num', 3, 20],
  'upsell.after_ads':               ['upsell', 'afterAds', 'num', 2, 8],
  'upsell.after_ads_returning':     ['upsell', 'afterAdsReturning', 'num', 2, 8],
  'upsell.locked_tap':              ['upsell', 'lockedTap', 'num', 2, 5],
  'upsell.finish_min_days':         ['upsell', 'finishMinDays', 'num', 0, 14],
  'upsell.gap_h':                   ['upsell', 'gapHours', 'num', 24, 336],
  'upsell.backoff_days':            ['upsell', 'backoffDays', 'num', 7, 60],
  'upsell.variant':                 ['upsell', 'variant', 'enum', ['A', 'B', 'split']],
};
function applyMonetizationKnobs(knobs) {
  if (!knobs || typeof knobs !== 'object') return;
  for (const name in MONETIZATION_KNOBS) {
    if (!(name in knobs)) continue;
    const [sec, field, kind, lo, hi] = MONETIZATION_KNOBS[name];
    const v = knobs[name];
    if (kind === 'bool') { if (typeof v === 'boolean') MONETIZATION[sec][field] = v; }
    else if (kind === 'enum') { if (lo.includes(v)) MONETIZATION[sec][field] = v; }   // lo = allowed list
    else if (typeof v === 'number' && isFinite(v)) {
      MONETIZATION[sec][field] = Math.min(hi, Math.max(lo, v));
    }
  }
}
// cached remote config (written by the future RemoteConfig loader), applied
// synchronously at boot; absent today, so this is a no-op
try { applyMonetizationKnobs((JSON.parse(localStorage.getItem('sp_config') || 'null') || {}).knobs); }
catch { /* no config: baked defaults */ }
// After the starters, a new player is led through one small 'bridge_*' painting
// (~1,800 cells, 5-8 min, in the homes shelf) before the big catalog, until
// they have finished this many paintings. Bridges are free for those players.
const BRIDGE_UNTIL = 5;
const isBridge = (l) => l.id.startsWith('bridge_');
const STARTING_PROFILE = {
  coins: 30,
  imagesCompleted: 0,
  ftueDone: false,
  removeAds: false,   // one-time IAP (either product): no banner + whole catalog forever
  boosters: { bucket: 3, bomb: 1, brush: 1, hint: 3 },
  opens: 0,               // app launches — gates the one-time reminder ask
  askedReminders: false,
  seenUnlockExplainer: false,   // explain the ad trade once, then get out of the way
  // "Go ad-free" sheet pacing + attribution (Upsell, docs/UPSELL_DESIGN.md)
  upsell: { shownAt: 0, shows: 0, dismissStreak: 0, totalAds: 0, last: null, pending: null },
  // no-ads bundle: purchase tokens whose coins/tools were already granted, and when a bundle purchase last began
  iap: { bundleGranted: [], bundleStart: 0 },
  settings: { sparkle: true, sound: true, haptics: true, fillSound: 'soft', bigNumbers: false,
              revealStyle: 'painting',   // 'painting' = true art | 'shimmer' = glitter pixels
              reminders: false, reminderTime: 'morning' },
};
const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

// ---- icons: Phosphor (MIT), one inline <symbol> sprite in index.html -------
// icon('check') -> Bold weight, icon('lock-simple-fill') -> Fill weight.
// Colour comes from currentColor, size from the .ic CSS (1em by default).
const ICON_NS = 'http://www.w3.org/2000/svg';
function icon(name, cls) {
  const s = document.createElementNS(ICON_NS, 'svg');
  s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(ICON_NS, 'use');
  u.setAttribute('href', '#i-' + name);
  s.appendChild(u);
  return s;
}
// the coin PNG the toolbar already uses, sized to sit in a line of text
function coinImg() {
  const i = document.createElement('img');
  i.className = 'coin'; i.src = 'icons/tools/coin.png'; i.alt = '';
  i.width = 16; i.height = 16;
  return i;
}

// ---------------------------------------------------------------- shims
// Placeholder integration seams: swap internals for real SDKs at store time
// (Sentry / Firebase / PostHog) without touching call sites.
// Events buffer locally (sp_events) exactly as before; when a PostHog key
// is present they also flush upstream in batches. Empty key = pure no-op,
// so this ships dark and lights up the moment the owner pastes the key from
// posthog.com project settings. Distinct id is a random install id — no
// personal data, resettable by clearing app storage.
const POSTHOG_KEY = 'phc_trHgp5XnTJ4taEJSA3LvwDEUcuwgeTdJUNj5N4nY29Pn';   // public project key (Cozy Home project), safe to ship
const POSTHOG_HOST = 'https://us.i.posthog.com';
const Analytics = {
  _installId: null,
  track(event, props = {}) {
    try {
      const q = loadJSON('sp_events', []);
      q.push({ e: event, p: props, c: this.context(), t: Date.now() });
      localStorage.setItem('sp_events', JSON.stringify(q.slice(-200)));
    } catch { /* analytics must never break the game */ }
  },
  // Funnel context stamped on every event AT THE TIME it happened (events are
  // buffered and may be sent days later). No personal data: language,
  // version, platform and the player's own progress counters only.
  context() {
    try {
      const inst = profile.installedAt || Date.now();
      return {
        app_version: APP_VERSION, platform: IS_NATIVE ? 'android' : 'web',
        lang: window.LANG || 'en',
        images_completed: profile.imagesCompleted || 0,
        opens: profile.opens || 0,
        days_since_install: Math.floor((Date.now() - inst) / 86400000),
        ads_removed: !!profile.removeAds,
        reminders_on: !!(profile.settings && profile.settings.reminders),
      };
    } catch { return {}; }
  },
  flush() {
    // The web demo (GitHub Pages / dev preview) never sends: it would mix
    // site visitors into the player funnel. Native app only.
    Telemetry.beforeFlush();
    if (!POSTHOG_KEY || !IS_NATIVE || !navigator.onLine) return;
    let q;
    try { q = loadJSON('sp_events', []); } catch { return; }
    const pending = q.filter((ev) => !ev.s);
    if (!pending.length) return;
    if (!this._installId) {
      try {
        this._installId = localStorage.getItem('sp_install')
          || (Math.random().toString(36).slice(2) + Date.now().toString(36));
        localStorage.setItem('sp_install', this._installId);
      } catch { this._installId = 'anon'; }
    }
    const batch = pending.slice(0, 50).map((ev) => ({
      event: ev.e,
      properties: { ...ev.c, ...ev.p, distinct_id: this._installId },
      timestamp: new Date(ev.t).toISOString(),
    }));
    // keepalive lets the hide-flush finish after the app is backgrounded
    fetch(POSTHOG_HOST + '/batch/', {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: POSTHOG_KEY, batch }),
    }).then((r) => {
      if (!r.ok) return;
      try {                         // mark sent instead of deleting — the
        const q2 = loadJSON('sp_events', []);   // buffer stays a local debug log
        let n = batch.length;
        for (const ev of q2) { if (!ev.s && n > 0) { ev.s = 1; n--; } }
        localStorage.setItem('sp_events', JSON.stringify(q2));
      } catch { /* ignore */ }
    }).catch(() => { /* offline or blocked — retry next flush */ });
  },
};
document.addEventListener('visibilitychange',
  () => { if (document.hidden) { Telemetry.onHide(); Analytics.flush(); } });
// ---------------------------------------------------------------- telemetry
// Crash / error / performance signals, all riding the Analytics buffer so
// the native-only send rule and the 200-event cap apply unchanged. Every
// entry point is wrapped: telemetry must never throw into the game.
// $exception events follow PostHog Error Tracking's schema ($exception_list
// with a raw stacktrace). Only the app's own script basenames are kept.
const Telemetry = {
  sid: Math.random().toString(36).slice(2, 8),   // session id, memory only
  seen: new Set(),            // fingerprints already sent this session
  sent: 0,                    // $exception events sent this session
  MAX_EXC: 20,
  per: null,                  // counters for the current foreground period
  lt: { n: 0, ms: 0, max: 0, rn: 0, rms: 0 },   // long tasks (r* = reported)
  screenName: 'gallery', levelId: null,
  jank: null, jankDone: new Set(), lastDraw: 0,
  lvl: null,                  // in-flight level_load measurement
  firstInputSent: false,

  _resetPeriod() {
    this.per = { t0: Date.now(), levels: 0, cells: 0, errors: 0, lt0: this.lt.n, ltms0: this.lt.ms };
  },
  _base(url) {
    try { return String(url || '').split(/[?#]/)[0].split('/').pop() || '(inline)'; }
    catch { return '(unknown)'; }
  },
  _scrub(s) {   // keep messages short, drop URLs/paths down to a file name
    return String(s == null ? '' : s)
      .replace(/(?:https?|file|capacitor|content):\/\/[^\s)'"]+/g, (m) => this._base(m))
      .slice(0, 200);
  },
  _frames(stack) {
    const out = [];
    for (const line of String(stack || '').split('\n').slice(0, 60)) {
      let m = line.match(/^\s*at (?:async )?(?:(.*?) \()?(.+?):(\d+):(\d+)\)?\s*$/)   // V8
        || line.match(/^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/);                            // Gecko/WebKit
      if (!m) continue;
      out.push({
        filename: this._base(m[2]), function: (m[1] || '?').slice(0, 80),
        lineno: +m[3], colno: +m[4], in_app: true,
      });
    }
    return out.reverse();     // PostHog wants the top of the stack LAST
  },
  _hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  },
  // err: Error | {message} | any; opts: {handled, mechanism, file, line, col}
  exception(err, opts = {}) {
    try {
      this.per && this.per.errors++;
      const type = String((err && err.name) || opts.type || 'Error').slice(0, 60);
      const value = this._scrub(err && err.message != null ? err.message : err);
      let frames = this._frames(err && err.stack);
      if (!frames.length && opts.file) {
        frames = [{ filename: this._base(opts.file), function: '?',
                    lineno: opts.line | 0, colno: opts.col | 0, in_app: true }];
      }
      const top = frames[frames.length - 1];
      const fp = this._hash(type + '|' + value + '|' +
        (top ? top.filename + ':' + top.function + ':' + top.lineno : ''));
      if (this.seen.has(fp) || this.sent >= this.MAX_EXC) return;
      this.seen.add(fp); this.sent++;
      Analytics.track('$exception', {
        $exception_list: [{
          type, value,
          mechanism: { handled: !!opts.handled, synthetic: !!opts.synthetic },
          stacktrace: { type: 'raw', frames },
        }],
        $exception_type: type, $exception_message: value,
        $exception_level: 'error',
        $exception_fingerprint: fp,
        $exception_handled: !!opts.handled,
        mechanism: opts.mechanism || 'onerror',
        screen: this.screenName, level_id: this.levelId, sid: this.sid,
      });
    } catch { /* never throw */ }
  },

  // ---- session lifecycle ------------------------------------------------
  _flag() {
    try {
      localStorage.setItem('sp_session_open', JSON.stringify({
        t: Date.now(), v: APP_VERSION, screen: this.screenName, level: this.levelId }));
    } catch { /* ignore */ }
  },
  boot() {
    try {
      this._resetPeriod();
      const prev = loadJSON('sp_session_open', null);
      if (prev) {   // never cleared = process died in the foreground
        Analytics.track('abnormal_exit', {
          last_screen: prev.screen || null, last_level: prev.level || null,
          prev_version: prev.v || null,
          secs_since_flag: prev.t ? Math.round((Date.now() - prev.t) / 1000) : null,
        });
      }
      this._flag();
      const ua = navigator.userAgent || '';
      const mc = ua.match(/Chrome\/(\d+)/), ma = ua.match(/Android (\d+)/);
      return {
        chrome: mc ? +mc[1] : null, android: ma ? +ma[1] : null,
        webview: /; wv\)/.test(ua), mem_gb: navigator.deviceMemory || null,
        cores: navigator.hardwareConcurrency || null,
      };
    } catch { return null; }
  },
  onHide() {
    try {
      try { localStorage.removeItem('sp_session_open'); } catch { /* ignore */ }
      this._flushJank(true);
      const p = this.per;
      if (p && Date.now() - p.t0 >= 1000) {
        Analytics.track('session_end', {
          duration_s: Math.round((Date.now() - p.t0) / 1000), levels_opened: p.levels,
          cells_filled: p.cells, errors: p.errors,
          long_tasks: this.lt.n - p.lt0, long_task_ms: Math.round(this.lt.ms - p.ltms0),
          screen: this.screenName,
        });
      }
    } catch { /* ignore */ }
  },
  onShow() { try { this._resetPeriod(); this._flag(); } catch { /* ignore */ } },
  screen(name) { try { this.screenName = name; if (name !== 'game') this.levelId = null; this._flag(); } catch { /* ignore */ } },
  beforeFlush() {     // report long-task deltas; no event when nothing new
    try {
      const n = this.lt.n - this.lt.rn;
      if (n > 0) {
        Analytics.track('long_tasks', { count: n, total_ms: Math.round(this.lt.ms - this.lt.rms), max_ms: Math.round(this.lt.max) });
        this.lt.rn = this.lt.n; this.lt.rms = this.lt.ms; this.lt.max = 0;
      }
    } catch { /* ignore */ }
  },

  // ---- performance ------------------------------------------------------
  galleryReady() {      // first gallery render = app_ready
    try {
      if (this._ready) return; this._ready = true;
      Analytics.track('app_ready', { ms_gallery: Math.round(performance.now()) });   // since timeOrigin
    } catch { /* ignore */ }
  },
  firstInput() {
    try {
      if (this.firstInputSent) return; this.firstInputSent = true;
      Analytics.track('first_input', { ms: Math.round(performance.now()) });
    } catch { /* ignore */ }
  },
  onOpen(level) {
    try {
      this.levelId = level.id; this.screenName = 'game'; this._flag();
      this.per && this.per.levels++;
      this._flushJank(true);
      this.lvl = { id: level.id, t0: performance.now(), frame: null, art: 'none', done: false,
                   cells: level.palette.reduce((s, c) => s + c.count, 0), w: level.width, h: level.height };
      const img = level.art && typeof artImages !== 'undefined' ? artImages.get(level.id) : null;
      if (level.art && profile.settings.revealStyle === 'painting')
        this.lvl.art = (img && img.complete && img.naturalWidth) ? 'cached' : 'pending';
    } catch { /* ignore */ }
  },
  frameDrawn() {        // called from render after the first draw of a level
    try {
      const L = this.lvl;
      if (!L || L.done || L.frame != null || !G.level || G.level.id !== L.id) return;
      requestAnimationFrame(() => {     // next frame start ~ this one presented
        try {
          L.frame = Math.round(performance.now() - L.t0);
          if (L.art !== 'pending') this._sendLevel();
          else setTimeout(() => this._sendLevel(), 8000);   // art never came
        } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
  },
  artLoaded(level, ok) {
    try {
      const L = this.lvl;
      if (!L || L.done || L.id !== level.id || L.art !== 'pending') return;
      L.art = ok ? 'loaded' : 'failed'; L.artMs = Math.round(performance.now() - L.t0);
      if (L.frame != null) this._sendLevel();
    } catch { /* ignore */ }
  },
  _sendLevel() {
    const L = this.lvl;
    if (!L || L.done) return;
    L.done = true;
    Analytics.track('level_load', {
      id: L.id, ms: L.frame, ms_art: L.artMs == null ? null : L.artMs,
      art: L.art === 'pending' ? 'timeout' : L.art, cells: L.cells, w: L.w, h: L.h,
    });
  },
  // jank sampler: starts at the first cell painted on a level (once per level
  // per session), records gaps between consecutive DRAWN frames for 10 s.
  onFill() {
    try {
      if (this.jank || !G.level || this.jankDone.has(G.level.id)) return;
      this.jankDone.add(G.level.id);
      this.jank = { id: G.level.id, cells: G.totalCells, t0: performance.now(), d: [] };
    } catch { /* ignore */ }
  },
  drawn(now) {          // called from render once per drawn frame
    try {
      const prev = this.lastDraw; this.lastDraw = now;
      const J = this.jank;
      if (!J || !prev) return;
      const d = now - prev;
      if (d > 0 && d < 1000) J.d.push(d);   // longer gaps = idle/background
      if (now - J.t0 >= 10000) this._flushJank(false);
    } catch { /* ignore */ }
  },
  _flushJank(partial) {
    const J = this.jank;
    if (!J) return;
    this.jank = null;
    if (J.d.length < (partial ? 30 : 10)) return;   // too few drawn frames to mean anything
    const s = J.d.slice().sort((a, b) => a - b);
    Analytics.track('paint_jank', {
      id: J.id, cells: J.cells, frames: s.length,
      long_frames: s.filter((x) => x > 50).length,
      p95_ms: Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]),
      window_s: Math.round((performance.now() - J.t0) / 1000), partial: !!partial,
    });
  },
};
try {
  if (typeof PerformanceObserver !== 'undefined' &&
      (PerformanceObserver.supportedEntryTypes || []).includes('longtask')) {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        Telemetry.lt.n++; Telemetry.lt.ms += e.duration;
        if (e.duration > Telemetry.lt.max) Telemetry.lt.max = e.duration;
      }
    }).observe({ type: 'longtask', buffered: true });
  }
  const _fi = () => Telemetry.firstInput();
  addEventListener('pointerdown', _fi, { capture: true, once: true });
  addEventListener('keydown', _fi, { capture: true, once: true });
} catch { /* ignore */ }
document.addEventListener('visibilitychange', () => { if (!document.hidden) Telemetry.onShow(); });
addEventListener('pagehide', () => { try { localStorage.removeItem('sp_session_open'); } catch { /* ignore */ } });
// Ad integration: Google AdMob via the Capacitor community plugin on native
// builds; a placeholder bar on plain web. Call sites are final either way.
// TEST ad unit IDs (Google's public ones) — swap for real units + the real
// APPLICATION_ID in AndroidManifest before release (docs/PLAY_SUBMISSION.md).
// AdMob IDs. Two different kinds, easy to confuse:
//   "~" = APP id   → AndroidManifest meta-data (runbook §2), not used here
//   "/" = AD UNIT  → the ids below
const ADMOB = {
  appId: 'ca-app-pub-6843582433295495~6377380669',      // manifest, not code
  banner: {
    id: 'ca-app-pub-6843582433295495/6356099282',       // LIVE
    testing: false,
  },
  rewarded: {
    id: 'ca-app-pub-6843582433295495/2438135651',       // LIVE
    testing: false,
  },
  interstitial: {
    id: 'ca-app-pub-6843582433295495/3768288338',       // LIVE
    testing: false,
  },
};
const ADMOB_TEST_PREFIX = 'ca-app-pub-3940256099942544/';
const ADMOB_TEST_IDS = {                     // Google's public test units
  banner: 'ca-app-pub-3940256099942544/6300978111',
  rewarded: 'ca-app-pub-3940256099942544/5224354917',
  interstitial: 'ca-app-pub-3940256099942544/1033173712',
};
// One ad unit per PLACEMENT, so AdMob reports show which placement earns.
// Until the owner creates the new units, every placement falls back to the
// LIVE unit of its kind in ADMOB above (kept exactly as shipped), so this
// restructure changes nothing on the wire by itself.
//   TODO(owner): in AdMob create these units (same app) and paste each id
//   into `id` below. Leave null to keep using the fallback.
//     interstitial_exit    interstitial, "Exit"    (leaving a painting)
//     interstitial_next    interstitial, "Next"    (Next painting from the win panel)
//     rewarded_unlock      rewarded,     "Unlock"  (watch to keep a painting)
//     rewarded_booster     rewarded,     "Booster" (shop: coins and boosters)
const AD_PLACEMENTS = {
  banner:              { kind: 'banner',       id: null },   // TODO(owner): optional, banner stays on the live unit
  // AdMob units created 2026-11-21 (app Cozy Home: Color by Number).
  // interstitial_exit also serves the ENTRY ad: enter and exit alternate, so
  // sharing one preloaded unit avoids a reload (and a missed fill) each time.
  interstitial_exit:   { kind: 'interstitial', id: 'ca-app-pub-6843582433295495/9304448759' },  // serene_interstitial_exit
  interstitial_next:   { kind: 'interstitial', id: 'ca-app-pub-6843582433295495/3581348786' },  // serene_interstitial_next
  rewarded_unlock:     { kind: 'rewarded',     id: 'ca-app-pub-6843582433295495/6131278471' },  // serene_rewarded_unlock
  rewarded_booster:    { kind: 'rewarded',     id: 'ca-app-pub-6843582433295495/9878951793' },  // serene_rewarded_booster
};
// which placement a rewarded `kind` (see showRewarded callers) belongs to
const rewardedPlacement = (kind) => (kind === 'unlock' ? 'rewarded_unlock' : 'rewarded_booster');

// Interstitial policy. These numbers are the difference between revenue and
// a suspension, so they live together with the reasoning.
//
// Play's Better Ads Experiences policy allows interstitials only at NATURAL
// BREAKS, and the examples Google gives are end-of-level and end-of-chapter
// — i.e. AFTER the thing the player asked for, not in front of it. An ad on
// entry is the more aggressive placement: it delays the tap that was just
// made. It is not forbidden (a level boundary is a break either way), but it
// is the side of the line that gets looked at, so it is capped hard here.
// Non-opt-in interstitials must also be closeable within 15s — AdMob's own
// creatives handle that; do not build a custom one.
//
// Rewarded ads are OPT-IN and exempt from all of this. The unlock flow is
// untouched.
//
// Every guard below fails OPEN: an interstitial must never be the reason a
// player cannot paint.
const INTERSTITIAL = MONETIZATION.interstitial;   // numbers live in MONETIZATION at the top

// DEV SWITCH — set true while testing on an emulator or a debug build.
// Real ads usually will NOT appear during development: AdMob withholds
// live ads from emulators (they look like invalid traffic), and a newly
// created ad unit can take hours before it serves anything. A blank
// banner in those conditions means "no ad was returned", not "broken".
// Test ads always fill, so this is how you prove the wiring works.
// MUST be false for the release build.
const FORCE_TEST_ADS = false;
// `what` is a placement name (AD_PLACEMENTS) or a bare kind ('banner' etc).
function adUnit(what) {
  const pl = AD_PLACEMENTS[what];
  const kind = pl ? pl.kind : what;
  const u = ADMOB[kind];
  const id = (pl && pl.id) || u.id;                  // fallback: the live unit of this kind
  if (!FORCE_TEST_ADS) return { id, isTesting: u.testing };
  // swap in the matching TEST unit — never request a live unit with
  // isTesting set, which would log impressions against real inventory
  return { id: ADMOB_TEST_IDS[kind] || id, isTesting: true };
}
const CAP = window.Capacitor;
const IS_NATIVE = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform());
function admobPlugin() {
  try {
    return (CAP.Plugins && CAP.Plugins.AdMob) ||
      (CAP.registerPlugin && CAP.registerPlugin('AdMob')) || null;
  } catch { return null; }
}

function AdMobEvents(plugin, name, fn) { return plugin.addListener(name, fn); }

const Ads = {
  bannerOn: false,
  rewardedReady: false,
  interstitialReady: false,
  _lastInterstitialAt: 0,
  _rewardedUnit: null,        // ad unit id currently preloaded (units can differ per placement)
  _interstitialUnit: null,
  _lastAdPlacement: null,
  _lastAdLevelId: null,
  _plugin: null,

  async init() {
    if (profile.removeAds) return;      // paid: no banner, ever
    if (!IS_NATIVE) { this._webBanner(); return; }
    try {
      const AdMob = this._plugin = admobPlugin();
      if (!AdMob) { this._webBanner(); return; }
      // Google UMP consent BEFORE any ad request. Fail-open: a consent
      // error or timeout never blocks the app (the SDK then requests ads
      // per its own consent handling).
      await this._consent(AdMob);
      // per-unit isTesting below is the right granularity; initializing
      // globally for testing would force test ads over the live banner
      await AdMob.initialize({ initializeForTesting: false });
      if (ADMOB.rewarded.id.startsWith(ADMOB_TEST_PREFIX)) {
        Analytics.track('admob_rewarded_is_test_unit', {});
      }
      // adaptive banner pinned to the OS bottom — visible on every screen;
      // the layout just reserves space via --ad-h / html.has-ad
      AdMob.addListener('bannerAdSizeChanged', (info) => {
        // height 0 = no banner on screen (failed load / removed): give the
        // space back so sheets and the palette do not leave a blank gap
        if (info && info.height) this._reserve(info.height);
        else this._unreserve();
      });
      const bu = adUnit('banner');
      await AdMob.showBanner({
        adId: bu.id, adSize: 'ADAPTIVE_BANNER',
        position: 'BOTTOM_CENTER', isTesting: bu.isTesting,
      });
      // no space is reserved until the size event reports a loaded banner
      $('adBanner').style.display = 'none';   // native view replaces the slot
      this._prepareRewarded();
      this._prepareInterstitial();
    } catch { this._webBanner(); }    // ad failure must never break the app
  },
  consentStatus: null,                 // last UMP status, drives the Settings row
  consentFormAvailable: false,
  async _consent(AdMob) {
    try {
      const timeout = new Promise((_, no) => setTimeout(() => no(new Error('consent timeout')), 10000));
      const info = await Promise.race([AdMob.requestConsentInfo({}), timeout]);
      this.consentStatus = info && info.status;
      this.consentFormAvailable = !!(info && info.isConsentFormAvailable);
      if (this.consentStatus === 'REQUIRED' && this.consentFormAvailable) {
        const r = await AdMob.showConsentForm();     // waits for the player's choice
        if (r && r.status) this.consentStatus = r.status;
      }
    } catch { /* fail open */ }
    syncPrivacyRow();
  },
  // @capacitor-community/admob 6.2 has no privacyOptionsRequirementStatus,
  // so "required" is read from the status: shown only where consent applies
  // (REQUIRED / OBTAINED, i.e. EEA/UK etc.) and a form is configured.
  privacyChoicesApply() {
    return IS_NATIVE && this.consentFormAvailable &&
      (this.consentStatus === 'REQUIRED' || this.consentStatus === 'OBTAINED');
  },
  async reopenConsent() {
    try {
      const r = await this._plugin.showConsentForm();
      if (r && r.status) this.consentStatus = r.status;
    } catch { toast('Privacy choices are unavailable right now'); }
    syncPrivacyRow();
  },
  _reserve(h) {
    this.bannerOn = true;
    document.documentElement.style.setProperty('--ad-h', h + 'px');
    document.documentElement.classList.add('has-ad');
  },
  _unreserve() {
    document.documentElement.classList.remove('has-ad');
    document.documentElement.style.removeProperty('--ad-h');
  },
  _webBanner() {
    // plain web (GitHub Pages / dev): keep the reserved placeholder bar
    this._reserve(54);
    $('adBanner').classList.add('on');
  },
  hideBanner() {
    // remove-ads purchase: drop the reserved space and any native banner
    this.bannerOn = false;
    document.documentElement.classList.remove('has-ad');
    $('adBanner').classList.remove('on');
    if (IS_NATIVE && this._plugin) {
      this._plugin.removeBanner().catch(() => {});
    }
  },
  // `placement` picks the ad unit (AD_PLACEMENTS). Preload defaults to the
  // placement most likely to be needed next; showRewarded/showInterstitial
  // re-prepare when a different unit is wanted. With the fallback ids every
  // placement shares one unit, so this is exactly the old single preload.
  async _prepareRewarded(placement = 'rewarded_unlock') {
    try {
      const ru = adUnit(placement);
      await this._plugin.prepareRewardVideoAd(
        { adId: ru.id, isTesting: ru.isTesting });
      this._rewardedUnit = ru.id;
      this.rewardedReady = true;
    } catch { this.rewardedReady = false; this._rewardedUnit = null; }
  },
  async _prepareInterstitial(placement = 'interstitial_exit') {
    if (profile.removeAds) return;
    try {
      const iu = adUnit(placement);
      await this._plugin.prepareInterstitial({ adId: iu.id, isTesting: iu.isTesting });
      this._interstitialUnit = iu.id;
      this.interstitialReady = true;
    } catch { this.interstitialReady = false; this._interstitialUnit = null; }
  },
  // ALWAYS calls done(), on every path. An interstitial is a tax on a tap
  // the player already made; if anything at all goes wrong — no plugin, no
  // fill, offline, a throw inside the plugin — they paint immediately. The
  // rewarded flow can afford to refuse (the player is buying something with
  // their attention); this one cannot.
  async showInterstitial(placement, done, levelId) {
    const go = () => { try { done(); } catch { /* never strand the player */ } };
    if (profile.removeAds) return go();
    if (!IS_NATIVE || !this._plugin || !navigator.onLine) return go();
    const unitName = placement === 'next' ? 'interstitial_next' : 'interstitial_exit';
    // a different unit than the preloaded one: load it first, but never let
    // that wait strand the player (fail open to the old behaviour: just go)
    if (this._interstitialUnit !== adUnit(unitName).id) {
      await Promise.race([this._prepareInterstitial(unitName), new Promise((r) => setTimeout(r, 4000))]);
      if (this._interstitialUnit !== adUnit(unitName).id) return go();
    }
    Analytics.track('interstitial_start', { placement, unit: unitName, painting_n: paintingCount(levelId) });
    let handles = [];
    const cleanup = () => {
      for (const h of handles) { try { h.remove(); } catch { /* gone */ } }
      handles = [];
    };
    let settled = false;
    const finish = (why) => {
      if (settled) return;
      settled = true;
      cleanup();
      Analytics.track('interstitial_done', { placement, unit: unitName, why });
      this._lastInterstitialAt = Date.now();
      this._lastAdPlacement = placement;
      this._lastAdLevelId = levelId || null;
      try { Upsell.onAdDone(why); } catch { /* counting must never block the player */ }
      this._prepareInterstitial(unitName);   // single use, same as rewarded
      go();
    };
    // addListener resolves a HANDLE, not the handle itself (Capacitor 6) —
    // the same trap that leaked listeners in the rewarded flow.
    try {
      handles = await Promise.all([
        AdMobEvents(this._plugin, 'interstitialAdDismissed', () => finish('dismissed')),
        AdMobEvents(this._plugin, 'interstitialAdFailedToShow', () => finish('failed')),
      ]);
    } catch { /* listeners unavailable; the promise below still settles */ }
    // Watchdog: if neither the promise nor a listener reports back, the
    // player is staring at their own tap doing nothing. 8s then proceed.
    const watchdog = setTimeout(() => finish('timeout'), 8000);
    try {
      await this._plugin.showInterstitial();
      finish('shown');
    } catch {
      Analytics.track('interstitial_nofill', { placement, unit: unitName });
      finish('nofill');
    } finally { clearTimeout(watchdog); }
  },
  // Should this open / exit / next pay a toll? Every rule fails CLOSED here
  // (no ad), because an ad is only ever a bonus. Order: switches, first-ad
  // gate, bounce.
  // Owner's rule: a new player's first two paintings are completely ad-free
  // (entering AND leaving); the first possible interstitial is entering their
  // 3rd DISTINCT painting. Re-opening painting 1 does not count. `levelId` is
  // the painting being entered ('open' / 'next') or left ('exit').
  interstitialDue(placement, levelId) {
    const M = MONETIZATION.interstitial;
    if (profile.removeAds || !M.enabled) return false;
    const on = { open: M.onOpen, exit: M.onExit, next: M.onNext };
    if (!on[placement]) return false;
    if (paintingCount(levelId) < M.firstAdAtPainting) return false;
    // collapse an enter/exit pair on the same painting when the player
    // bounced straight back out
    if (placement === 'exit' && this._lastAdPlacement === 'open'
        && levelId && this._lastAdLevelId === levelId
        && Date.now() - (this._lastInterstitialAt || 0) < M.bounceSeconds * 1000) {
      return false;
    }
    return true;
  },
  async showRewarded(kind, onReward) {
    const placement = rewardedPlacement(kind);
    Analytics.track('rewarded_start', { kind, placement });
    // Grant EXACTLY once. Both the showRewardVideoAd() promise and the
    // Dismissed listener can legitimately fire for one view, and leaked
    // listeners from earlier views used to fire too — so the guard is what
    // makes "one video, one reward" true rather than hoped for.
    let granted = false;
    // onReward gets { filled }: false = the "no video, on us" fail-open path
    // (nothing was watched), which callers must not treat as a permanent win
    const grant = (filled = true) => {
      if (granted) return;
      granted = true;
      try { onReward({ filled }); } catch { /* grant must not crash */ }
      Analytics.track('rewarded_done', { kind, placement, filled });
    };
    // OFFLINE vs NO-FILL are different failures and must be handled
    // differently. Offline is the player's own network: refuse, or
    // airplane mode becomes a free-unlock cheat. No-fill is OUR supply
    // problem — see the catch below.
    if (!navigator.onLine) {
      Analytics.track('rewarded_offline', { kind, placement });
      toast('You’re offline. Reconnect to watch a video');
      return;
    }
    if (IS_NATIVE && this._plugin) {
      const AdMob = this._plugin;
      // a different unit than the preloaded one: load it first (the old
      // single-unit setup never takes this branch)
      if (this._rewardedUnit !== adUnit(placement).id) await this._prepareRewarded(placement);
      let earned = false;
      let handles = [];
      const cleanup = () => {
        for (const h of handles) { try { h.remove(); } catch { /* gone */ } }
        handles = [];
      };
      // addListener resolves a HANDLE in Capacitor 6 — it is not the handle
      // itself. The old code called .remove() on the returned Promise, which
      // threw into a swallowing catch, so no listener was ever removed. Every
      // view leaked two, and each leaked Dismissed listener re-ran an older
      // closure on the next dismissal — silently multiplying rewards.
      try {
        handles = await Promise.all([
          AdMob.addListener('onRewardedVideoAdReward', () => { earned = true; }),
          AdMob.addListener('onRewardedVideoAdDismissed', () => {
            // Fallback path: the player closed the ad. If the reward event
            // arrived first this still pays out; grant() dedupes.
            if (earned) grant();
            else toast('Watch to the end to earn the reward');
            cleanup();
            this._prepareRewarded();      // preload the next one
          }),
        ]);
      } catch { /* listeners unavailable; the promise below still pays */ }
      try {
        // v6 resolves this WITH the reward item once the reward is earned.
        // That is the authoritative signal and the one the old code ignored:
        // it waited only for Dismissed, so any flow where Dismissed did not
        // arrive paid nothing at all despite a fully watched video.
        await AdMob.showRewardVideoAd();
        earned = true;
        grant();
        // A rewarded ad is SINGLE USE — the loaded ad is consumed by showing
        // it, and the next show fails until another is prepared. The old code
        // only re-prepared inside the Dismissed handler, the very handler
        // that was not firing, so a player got exactly one video per launch
        // and every later attempt found an empty slot.
        this._prepareRewarded();
      } catch {
        cleanup();
        // We are online but AdMob has nothing to serve. An unfilled
        // impression earns exactly nothing, so refusing the player costs
        // goodwill and gains no revenue — FAIL OPEN and let them paint.
        Analytics.track('rewarded_nofill', { kind, placement });
        toast('No video available right now, this one’s on us');
        grant(false);
        this._prepareRewarded();
      }
      return;
    }
    // web placeholder: simulate a short ad then grant
    toast('Ad playing… (placeholder)');
    setTimeout(grant, 1200);
  },
};

// In-app purchase seam: remove_ads_forever ($4.99 US; the store sets the real
// price per country) — no banner + the whole
// catalog unlocked permanently. Rewarded videos REMAIN available after
// purchase (bonus boosters are always ad-earned). On native this becomes
// Google Play Billing (docs/PLAY_SUBMISSION.md §IAP); the web/dev build
// grants directly as a placeholder.
// LAUNCH BUILD SHIPS WITHOUT IN-APP PURCHASE — ads only. Every purchase
// surface is removed from the DOM at boot (applyIapVisibility). Flip this
// to true and wire Play Billing (docs/PLAY_SUBMISSION.md §2b) to bring the
// $4.99 remove-ads back; the IAP object and profile.removeAds handling
// below stay intact so that is a one-line change.
// TRUE from build 13. The product does not exist in Play Console yet, and
// that is fine: cordova-plugin-purchase fetches it at RUNTIME, so the moment
// `remove_ads_forever` is created and ACTIVATED the app starts selling it —
// no further build. Until then the Buy button reports "unavailable", which
// is why build 13 goes to INTERNAL TESTING and is not promoted to
// production until the product is live and a test purchase has gone through.
const IAP_ENABLED = true;

// Google Play Billing, direct — no third-party service, no extra account.
// cordova-plugin-purchase v13 talks to Play Billing itself and exposes the
// global CdvPurchase once Cordova's bridge has loaded (Capacitor injects
// that on native builds only).
//
// Product id must match the one created in Play Console EXACTLY, and it is
// permanent there.
const IAP_PRODUCT = 'remove_ads_forever';
// Welcome offer: a SECOND one-time (non-consumable) product that grants the
// exact same entitlement at a lower price. Create it in Play Console as
// `remove_ads_forever_welcome`; until it exists and is active the offer
// simply never shows (see Offer below). Either product means "owner".
const IAP_PRODUCT_WELCOME = 'remove_ads_forever_welcome';
// No-ads bundle: a THIRD one-time (non-consumable) product, $7.99 in the US. Same entitlement
// (profile.removeAds) as the other two, plus 500 coins and 2 each of Bucket/Hint/Bomb/Brush that
// the APP grants once, keyed to the purchase token (Play cannot hold consumables inside a
// non-consumable). Create it in Play Console as `remove_ads_bundle`; until it exists and has a
// price, Billing.bundlePrice stays null and the sheet shows the single plain offer.
const IAP_PRODUCT_BUNDLE = 'remove_ads_bundle';
const BUNDLE_COINS = 500, BUNDLE_TOOLS = 2;
const IAP_PRODUCTS = [IAP_PRODUCT, IAP_PRODUCT_WELCOME, IAP_PRODUCT_BUNDLE];

// Play is the source of truth for whether ads are off — never localStorage
// alone. profile.removeAds is a CACHE so the app can boot ad-free offline;
// store.owned() overwrites it on every launch. That is what makes
// reinstall-restore work (a reinstall wipes localStorage) and what makes a
// refund actually re-lock the app.
const Billing = {
  ready: false,
  _store: null,
  async init() {
    if (!IAP_ENABLED || !IS_NATIVE) return;
    try {
      const CP = await this._waitForBridge();
      if (!CP) return;
      const { store, ProductType, Platform } = CP;
      this._store = store;
      store.register(IAP_PRODUCTS.map((id) => ({
        id,
        type: ProductType.NON_CONSUMABLE,
        platform: Platform.GOOGLE_PLAY,
      })));
      // No receipt validator configured, so approved transactions are
      // finished directly. finish() is the ACKNOWLEDGEMENT Google requires
      // within 3 days — skip it and Play silently refunds the purchase.
      store.when()
        .approved((t) => {
          try { IAP.onApproved(t); } catch { /* the entitlement below still applies */ }
          try { t.finish(); } catch { /* retried next launch */ }
        })
        .finished(() => this.refresh())
        .productUpdated(() => this.refresh());
      store.error(() => { /* never surface raw store errors to a painter */ });
      await store.initialize([Platform.GOOGLE_PLAY]);
      this.ready = true;
      this.refresh();
    } catch { this.ready = false; }
  },
  // Cordova's bridge is not up at script-eval time; poll briefly rather than
  // racing it. Native only, so this never delays the web build.
  _waitForBridge(tries = 40) {
    return new Promise((resolve) => {
      const tick = (n) => {
        if (window.CdvPurchase && window.CdvPurchase.store) return resolve(window.CdvPurchase);
        if (n <= 0) return resolve(null);
        setTimeout(() => tick(n - 1), 250);
      };
      tick(tries);
    });
  },
  // Runs on launch and after every store event. Grants on a fresh device
  // AND revokes after a refund — the revoke half is the one that is easy to
  // forget and the one Play checks for.
  refresh() {
    if (!this._store) return;
    let owns = false;
    // either product is the same entitlement (a missing/unknown product
    // reports not-owned; it must not hide ownership of the other one)
    try {
      for (const id of IAP_PRODUCTS) {
        try { if (this._store.owned(id)) owns = true; } catch { /* not registered */ }
      }
    } catch { return; }
    if (owns !== !!profile.removeAds) {
      profile.removeAds = owns;
      saveNow();
      if (owns) { Ads.hideBanner(); }
      // a purchase the player just made (this visit, <10 min ago) is a
      // purchase, not a sync: emit iap_done and say thank you. A launch-time
      // restore or a refund stays a quiet iap_sync.
      const p = IAP._pending;
      if (owns && p && Date.now() - p.at < 600000) {
        IAP._pending = null;
        this.loadPrice();
        syncOwnedUI();
        IAP.onPurchased(p.sku, p);
        return;
      }
      Analytics.track('iap_sync', { owns });
    }
    this.loadPrice();
    syncOwnedUI();
  },
  // Show PLAY's localized price, never a hardcoded dollar string — a euro
  // buyer seeing "$4.99" next to a euro charge is both wrong and a listing
  // problem. The constant in IAP.PRICE is only an offline fallback.
  loadPrice() {
    const priceOf = (id) => {
      try {
        const p = this._store && this._store.get(id);
        const offer = p && p.getOffer && p.getOffer();
        const phase = offer && offer.pricingPhases && offer.pricingPhases[0];
        return (phase && phase.price) || null;
      } catch { return null; }
    };
    const reg = priceOf(IAP_PRODUCT);
    if (reg) { IAP.PRICE = reg; this.priceLoaded = true; }
    this.welcomePrice = priceOf(IAP_PRODUCT_WELCOME);   // null = product not in the store (yet)
    this.bundlePrice = priceOf(IAP_PRODUCT_BUNDLE);     // null = not created / not active yet: the bundle hides itself
  },
  bundlePrice: null,
  welcomePrice: null,
  priceLoaded: false,       // Play's own localized price has arrived (the upsell waits for it)
  // the welcome product exists in the store and has a localized price
  welcomeAvailable() { return !!(this.ready && this.welcomePrice); },
  buy(productId = IAP_PRODUCT) {
    if (!this.ready) { IAP._pending = null; toast('Purchases are unavailable right now'); return; }
    try {
      const p = this._store.get(productId);
      const offer = p && p.getOffer && p.getOffer();
      if (!offer) { IAP._pending = null; profile.iap.bundleStart = 0; toast('Purchases are unavailable right now'); return; }
      // grant happens via the approved/finished chain; order() RESOLVES with
      // an error object (it does not reject) when the player backs out or
      // the store refuses
      Promise.resolve(offer.order()).then((err) => {
        if (!err || !err.code) return;
        const cancelled = !!(window.CdvPurchase && window.CdvPurchase.ErrorCode
          && err.code === window.CdvPurchase.ErrorCode.PAYMENT_CANCELLED);
        Analytics.track(cancelled ? 'iap_cancel' : 'iap_fail',
          Object.assign({ sku: productId, tier: IAP.tierOf(productId) }, IAP.attribution((IAP._pending || {}).src)));
        IAP._pending = null;
        if (productId === IAP_PRODUCT_BUNDLE) profile.iap.bundleStart = 0;
        profile.upsell.pending = null;
      }).catch(() => { IAP._pending = null; });
    } catch {
      IAP._pending = null;
      Analytics.track('iap_fail', { sku: productId, tier: IAP.tierOf(productId) });
      toast('Purchase could not be completed');
    }
  },
  async restore() {
    if (!this.ready) { toast('Could not reach the store'); return; }
    try {
      await this._store.restorePurchases();
      this.refresh();
      toast(profile.removeAds ? 'Purchase restored. Thank you.'
                              : 'No earlier purchase found on this Google account');
    } catch { toast('Could not reach the store'); }
  },
};

const IAP = {
  PRICE: '$4.99',   // offline fallback only; Play's localized price replaces it (Billing.loadPrice)
  owned() { return !!profile.removeAds; },
  _pending: null,   // { sku, at, src } for the purchase in flight (memory only)
  // `src` = which surface started it: upsell | unlock_sheet | shop | settings | offer
  buy(productId = IAP_PRODUCT, src) {
    if (this.owned()) { toast('Already unlocked, thank you!'); return; }
    src = src || 'other';
    this._pending = { sku: productId, at: Date.now(), src };
    if (productId === IAP_PRODUCT_BUNDLE) { profile.iap.bundleStart = Date.now(); saveNow(); }   // lets a late approval still grant
    Analytics.track('iap_start', Object.assign({ sku: productId, src, tier: this.tierOf(productId) }, this.attribution(src)));
    if (IS_NATIVE) {
      Billing.buy(productId);
      return;
    }
    this.grant(productId);   // web/dev placeholder — the store build charges first
    const p = this._pending; this._pending = null;
    this.onPurchased(productId, p);
  },
  // the entitlement alone (no UI)
  grant(productId = IAP_PRODUCT) {
    profile.removeAds = true;
    if (productId === IAP_PRODUCT_BUNDLE) this.grantBundle('web_' + Date.now().toString(36), false);   // web/dev placeholder
    saveNow();
  },
  tierOf(id) { return id === IAP_PRODUCT_BUNDLE ? 'bundle' : 'plain'; },
  // Play approved a transaction (a purchase OR a restore). Coins and tools are granted only for a
  // bundle purchase begun on this device in the last 3 days, once per purchase token. A restore, or
  // a reinstall that kept the profile, brings back no ads and nothing else.
  onApproved(t) {
    const ids = ((t && t.products) || []).map((x) => x.id);
    if (!ids.includes(IAP_PRODUCT_BUNDLE)) return;
    const token = (t.nativePurchase && t.nativePurchase.purchaseToken) || t.transactionId || null;
    if (!token) return;
    const started = profile.iap.bundleStart || 0;
    if (!profile.iap.bundleGranted.includes(token) && started && Date.now() - started < 3 * 864e5) {
      this.grantBundle(token, false);
    } else if (!profile.iap.bundleGranted.includes(token)) {
      Analytics.track('bundle_granted', { coins: 0, tools: 0, restore: true });
    }
  },
  grantBundle(token, restore) {
    if (profile.iap.bundleGranted.includes(token)) return false;
    profile.iap.bundleGranted.push(token);
    profile.iap.bundleStart = 0;
    profile.coins += BUNDLE_COINS;
    for (const k of ['bucket', 'hint', 'bomb', 'brush']) profile.boosters[k] = (profile.boosters[k] || 0) + BUNDLE_TOOLS;
    try { updateCoinUI(); updateToolButtons(); updateShopUI(); } catch { /* UI not ready */ }
    saveNow();                                   // a grant must survive the app closing right after
    Analytics.track('bundle_granted', { coins: BUNDLE_COINS, tools: BUNDLE_TOOLS * 4, restore: !!restore });
    return true;
  },
  // Which sheet earned this purchase? A purchase started FROM the upsell sheet
  // carries its trigger and variant (assisted: false). One started anywhere
  // else within 72 h of a sheet shown carries that sheet's (assisted: true).
  attribution(src) {
    const U = profile.upsell || {};
    const now = Date.now();
    const pend = U.pending, last = U.last;
    if (src === 'upsell' && pend) {
      return { upsell_trigger: pend.trigger, upsell_variant: pend.variant, assisted: false,
               hours_since_upsell: last ? Math.round((now - last.at) / 36e5) : null };
    }
    if (last && now - last.at < 72 * 36e5) {
      return { upsell_trigger: last.trigger, upsell_variant: last.variant, assisted: true,
               hours_since_upsell: Math.round((now - last.at) / 36e5) };
    }
    return { upsell_trigger: null, upsell_variant: null, assisted: false, hours_since_upsell: null };
  },
  // Every successful purchase ends here (web placeholder and Play alike).
  onPurchased(productId = IAP_PRODUCT, pending) {
    const src = (pending && pending.src) || 'other';
    const attr = this.attribution(src);
    Analytics.track('iap_done', Object.assign({ sku: productId, src, tier: this.tierOf(productId) }, attr));
    Ads.hideBanner();
    syncOwnedUI();
    if ($('gallery').classList.contains('active')) buildGallery();   // Watch pills go at once
    Upsell.thanks(attr, productId === IAP_PRODUCT_BUNDLE);
    profile.upsell.pending = null;
    saveNow();
  },
};
function syncOwnedUI() {
  syncAdFreeBtn();
  const owned = IAP.owned();
  for (const id of ['setBuyAll', 'shopBuyAll']) {
    const b = $(id);
    if (b) { b.textContent = owned ? tr('Owned') : IAP.PRICE; b.disabled = owned; }
  }
  // Settings > Purchases: owners get the single owned row, no restore
  if ($('rowGoAdFree')) {
    $('rowGoAdFree').style.display = owned ? 'none' : '';
    $('rowOwned').style.display = owned ? '' : 'none';
    $('rowRestorePurchase').style.display = (owned || !IS_NATIVE) ? 'none' : '';
  }
  Upsell.syncPrice();
  // unlockBuyAll carries the price inside a sentence, so it was the one
  // button syncOwnedUI never touched — it would have kept showing the
  // hardcoded fallback after Play returned a different (or localized)
  // price. Rebuilt from IAP.PRICE like the others.
  const u = $('unlockBuyAll');
  if (u) {
    if (owned) u.replaceChildren(icon('check'), document.createTextNode(' ' + tr('You own every painting')));
    else u.textContent = tr('Unlock everything · {price}', { price: IAP.PRICE });
    u.disabled = owned;
  }
}
// ---------------------------------------------------------------- welcome offer
// ONE calm sheet, ONCE per install: a one-time "everything unlocked, no ads"
// at the store's own (lower) price, via the second Play product. Shown after
// the 3rd finished painting, from the 3rd launch on, inside a 72 h window that
// starts the first moment it could show. Never over another sheet, a win
// panel, an ad or an ask; no countdown, no struck-through price, no repeat.
// If the product is not in the store (not created yet, unfetched, offline)
// Billing.welcomeAvailable() is false and nothing ever appears.
const Offer = {
  _timer: null,
  _live: false,
  _bought: false,
  eligible() {
    const O = MONETIZATION.offer;
    if (!O.enabled || profile.removeAds) return false;          // owners never see it
    if (profile.welcomeOffer && profile.welcomeOffer.shownAt) return false;   // once, ever
    return (profile.imagesCompleted || 0) >= O.afterPaintings
      && (profile.opens || 0) >= O.fromSession;
  },
  // Returns true when the sheet is scheduled (so the caller skips other asks).
  maybeShow(delay = 900) {
    if (!this.eligible() || !Billing.welcomeAvailable()) return false;
    const w = profile.welcomeOffer = profile.welcomeOffer || {};
    if (!w.since) { w.since = Date.now(); saveSoon(); }          // the 72 h clock starts here
    if (Date.now() - w.since > MONETIZATION.offer.windowHours * 3600000) return false;
    if (this._timer) return true;
    this._timer = setTimeout(() => { this._timer = null; this._open(); }, delay);
    return true;
  },
  _open() {
    if (!this.eligible() || !Billing.welcomeAvailable()) return;
    // never stacked: any open sheet, the win panel, or a non-gallery screen
    // means "not now" (a later calm moment inside the window retries)
    if (document.querySelector('.sheet-wrap.open, #winOverlay.open')) return;
    if (!$('gallery').classList.contains('active')) return;
    profile.welcomeOffer.shownAt = Date.now();
    saveNow();
    this._live = true; this._bought = false;
    $('offerBuy').textContent = tr('Get it for {price}', { price: Billing.welcomePrice });
    $('offerSheet').classList.add('open');
    Analytics.track('offer_shown', { sku: IAP_PRODUCT_WELCOME });
  },
};
if ($('offerSheet')) {
  $('offerBuy').addEventListener('click', () => {
    Offer._bought = true;
    Analytics.track('offer_buy', { sku: IAP_PRODUCT_WELCOME });
    closeSheet($('offerSheet'));
    IAP.buy(IAP_PRODUCT_WELCOME, 'offer');
  });
  $('offerNo').addEventListener('click', () => closeSheet($('offerSheet')));
  // every other way out (backdrop, close button, back gesture) counts as a dismiss too
  new MutationObserver(() => {
    if ($('offerSheet').classList.contains('open') || !Offer._live) return;
    Offer._live = false;
    if (!Offer._bought) Analytics.track('offer_dismiss', { sku: IAP_PRODUCT_WELCOME });
  }).observe($('offerSheet'), { attributes: true, attributeFilter: ['class'] });
}
// ---------------------------------------------------------------- go ad-free sheet
// ONE calm sheet for the one-time "remove ads, open every painting" purchase
// (docs/UPSELL_DESIGN.md). Three automatic moments, all in the gallery and
// never over a painting: after the 3rd shown ad of a visit (T1 after_ad), on
// the 2nd locked painting tapped in a visit (T2 locked, next to the video
// option) and after a finished painting from day 2 (T3 after_finish).
// Hard caps: 1 automatic sheet per visit, 1 per 24 h, 7 days apart after 3
// dismissals in a row, 30 days after 6. Never for owners, never before the
// player has ENTERED the painting where ads start, never while painting or
// over another sheet / rating card / replay. Every guard fails CLOSED (no
// sheet); every purchase path fails OPEN (the player can always paint).
//
// Upsell.open(trigger) is the player's own tap (the persistent "Go ad-free"
// button, Settings): it ignores the caps and never counts as a dismissal.
const UPSELL_COLLAGE = ['dusk_cottage', 'bridge_lighthouse', 'cat_window'];
const Upsell = {
  visit: { ads: 0, lockedTaps: 0, shown: false, skipped: {} },
  _timer: null,
  _live: null,            // { trigger, variant, auto, openedAt, levelId, bought, watched, how }
  _hiddenAt: 0,
  _startLevel: null,      // locked context: the painting to open after the thank-you
  _testRestore: false,    // QA seam: show the Restore link on the web build too
  // two tiers need Play to have priced BOTH products (a typed-in price is never shown)
  bundleOn() {
    return !!(MONETIZATION.upsell.bundle !== false && IAP_ENABLED && !profile.removeAds
      && Billing.priceLoaded && Billing.bundlePrice);
  },
  daysSinceInstall() { return Math.floor((Date.now() - (profile.installedAt || Date.now())) / 864e5); },
  // 'A' | 'B' from the knob; 'split' = parity of the install id
  variant() {
    const v = MONETIZATION.upsell.variant;
    if (v !== 'split') return v === 'B' ? 'B' : 'A';
    let id = 'anon';
    try { id = localStorage.getItem('sp_install') || id; } catch { /* storage blocked */ }
    let h = 0;
    for (let i = 0; i < id.length; i++) h += id.charCodeAt(i);
    return h % 2 ? 'B' : 'A';
  },
  gapMs() {
    const U = MONETIZATION.upsell, n = profile.upsell.dismissStreak || 0;
    if (n >= U.longBackoffAfter) return U.longBackoffDays * 864e5;
    if (n >= U.backoffAfter) return U.backoffDays * 864e5;
    return U.gapHours * 36e5;
  },
  // Guards 1-6 and 8 of the spec. Returns a reason string or null.
  blocked() {
    const U = MONETIZATION.upsell;
    if (!IAP_ENABLED || !U.enabled || profile.removeAds) return 'off';
    // match the ad rule: no sheet before the painting where ads start
    if (paintingCount() < Math.max(U.minPaintings, MONETIZATION.interstitial.firstAdAtPainting)) return 'new_player';
    if (!navigator.onLine) return 'offline';
    if (IS_NATIVE && !(Billing.ready && Billing.priceLoaded)) return 'billing';
    const w = profile.welcomeOffer;
    if ((Offer.eligible() && Billing.welcomeAvailable())
        || (w && w.shownAt && Date.now() - w.shownAt < 864e5)) return 'welcome_offer';
    if (this.visit.shown) return 'cap_visit';
    if (Date.now() - (profile.upsell.shownAt || 0) < this.gapMs()) {
      return (profile.upsell.dismissStreak || 0) >= U.backoffAfter ? 'backoff' : 'cap_day';
    }
    return null;
  },
  // Guard 7: nothing else is on screen or due. `anyScreen` (T2) accepts the
  // search and wall screens too, since the player tapped a card there.
  quiet(anyScreen) {
    if (document.querySelector('.sheet-wrap.open, #winOverlay.open, #replayOverlay.open')) return false;
    if (anyScreen ? $('game').classList.contains('active') : !$('gallery').classList.contains('active')) return false;
    if (Date.now() - (Review._askedAt || 0) < 60000) return false;   // Google's card is invisible to us
    return true;
  },
  skip(trigger, reason) {
    if (reason === 'off' || this.visit.skipped[reason]) return;
    this.visit.skipped[reason] = true;
    Analytics.track('upsell_skipped', { trigger, reason });
  },
  // test seam as well as the real hook: called from Ads.showInterstitial finish()
  onAdDone(why) {
    if (why !== 'shown' && why !== 'dismissed') return;
    this.visit.ads++;
    profile.upsell.totalAds = (profile.upsell.totalAds || 0) + 1;
    saveSoon();
  },
  // The player has just arrived in the gallery from a painting. ctx = { finished, level }:
  // `finished` means "this arrival follows the win panel" (T3 candidate).
  onGalleryArrive(ctx) {
    ctx = ctx || {};
    const U = MONETIZATION.upsell, v = this.visit;
    let trigger = null;
    if (ctx.finished && this.daysSinceInstall() >= U.finishMinDays) trigger = 'after_finish';
    else if (v.ads >= U.afterAds || (v.ads >= U.afterAdsReturning && profile.upsell.totalAds >= U.returningAds)) trigger = 'after_ad';
    if (!trigger) return false;
    const why = this.blocked();
    if (why) { this.skip(trigger, why); return false; }
    clearTimeout(this._timer);
    const level = ctx.level || null;
    // re-checks every guard when it fires; a player who has tapped on is left alone
    this._timer = setTimeout(() => { this._timer = null; this._open(trigger, level, true, false); }, 700);
    return true;
  },
  // T2. Returns true when the sheet took the tap (the video is its second button).
  onLockedTap(level) {
    if (this.visit.lockedTaps < MONETIZATION.upsell.lockedTap) return false;
    return this._open('locked', level, true, true);
  },
  // The player's own tap: no caps, no dismissal count, still never for owners.
  open(trigger) {
    if (!IAP_ENABLED || profile.removeAds) return false;
    if ($('upsellSheet').classList.contains('open')) return true;
    return this._open(trigger === 'settings' ? 'settings' : 'chip', null, false, false);
  },
  _collageLevels() {
    const has = (l) => l && l.art;
    const out = UPSELL_COLLAGE.map((id) => LEVELS.find((l) => l.id === id)).filter(has);
    for (const l of LEVELS) {
      if (out.length >= 3) break;
      if (has(l) && l.cat !== 'myphotos' && !out.includes(l)) out.push(l);
    }
    return out.slice(0, 3);
  },
  _fillCollage(box) {
    box.replaceChildren();
    const ls = this._collageLevels();
    box.className = 'up-hero ' + (ls.length >= 3 ? 'trio' : 'one');
    for (const l of ls) box.appendChild(this._img(l.art, () => {}));
  },
  _img(src, onerror) {
    const im = new Image();
    im.alt = ''; im.loading = 'eager'; im.decoding = 'async';
    im.onerror = onerror;
    im.src = src;
    return im;
  },
  // hero art: the painting itself for locked / after_finish (with a name chip),
  // else the three-painting collage; any failure falls back to the collage
  _hero(trigger, level) {
    const box = $('upHero');
    const single = (trigger === 'locked' || trigger === 'after_finish') && level && level.art;
    if (!single) { this._fillCollage(box); return 'collage'; }
    box.replaceChildren();
    box.className = 'up-hero one';
    box.appendChild(this._img(level.art, () => { if (this._live) this._fillCollage(box); }));
    const tag = el('div', 'up-tag');
    tag.id = 'upTag';
    const ico = trigger === 'locked'
      ? '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>'
      : '<path d="m5 12.5 4.5 4.5L19 7.5"/>';
    tag.innerHTML = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + ico + '</svg>';
    tag.appendChild(el('span', '', trigger === 'locked' ? tr(level.name)
      : tr('{name}, finished', { name: tr(level.name) })));
    box.appendChild(tag);
    return level.id;
  },
  // "Unlock everything <dot> $4.99" with the dot dimmed, from the store price
  _label(btn) {
    const full = tr('Unlock everything · {price}', { price: IAP.PRICE });
    const i = full.lastIndexOf(IAP.PRICE);
    btn.replaceChildren();
    if (i < 0) { btn.textContent = full; return; }
    const head = full.slice(0, i).replace(/[\s·]+$/, '');
    btn.appendChild(el('span', '', head));
    btn.appendChild(el('span', 'pr', '·'));
    btn.appendChild(el('span', '', IAP.PRICE));
  },
  // price (and the "{n}" counts) follow Play's price the moment it arrives
  syncPrice() {
    if ($('upBuy')) this._label($('upBuy'));
    if ($('upBuyPlain')) $('upBuyPlain').textContent = IAP.PRICE;
    if ($('upBuyBundle')) $('upBuyBundle').textContent = Billing.bundlePrice || '';
    if (profile.removeAds && $('upsellSheet') && $('upsellSheet').classList.contains('open')) {
      if (this._live) this._live.how = 'owned';
      closeSheet($('upsellSheet'));
    }
  },
  // the two-tier body: tool tiles (names and pictures are the app's own) and the sub line
  _fillTiers() {
    const box = $('upBundleTools');
    if (!box.children.length) {
      for (const k of ['bucket', 'hint', 'bomb', 'brush']) {
        const t = el('div', 't'), m = BOOSTER_META[k];
        t.setAttribute('role', 'img'); t.setAttribute('aria-label', tr(m.label) + ' ×' + BUNDLE_TOOLS);
        const im = new Image(); im.alt = ''; im.src = 'icons/tools/' + m.img + '.png';
        t.append(im, el('b', '', '×' + BUNDLE_TOOLS));
        box.appendChild(t);
      }
    }
    $('upBundleCoins').textContent = BUNDLE_COINS;
    $('upBundleSub').textContent = tr('No ads, {coins} coins, {n} of each tool', { coins: BUNDLE_COINS, n: BUNDLE_TOOLS });
  },
  _copy(trigger, variant, n) {
    const B = variant === 'B';
    if (trigger === 'after_ad') return B
      ? [tr('Your whole studio, no ads'), tr('Every painting, open for good, for one payment.')]
      : [tr('Prefer to paint without breaks?'), tr('One purchase turns the ads off and opens every painting.')];
    if (trigger === 'locked') return B
      ? [tr('Every painting, open for good'), tr('One payment opens every painting. Or watch a short video for this one.')]
      : [tr('Unlock every painting at once'), tr('Or watch a short video to paint this one today.')];
    if (trigger === 'after_finish') return B
      ? [tr('Another one for your gallery'), tr('Open every painting and paint without ads.')]
      : [tr('Loved that one?'), tr('Open every painting and paint without ads.')];
    return [tr('Paint without ads'), tr('Pay once. No subscription, nothing renews.')];   // chip, settings: one name, both sheets
  },
  _open(trigger, level, auto, relaxed) {
    if (auto) {
      const why = this.blocked() || (this.quiet(relaxed) ? null : 'busy');
      if (why) { this.skip(trigger, why); return false; }
    } else if (!IAP_ENABLED || profile.removeAds) return false;
    const U = profile.upsell;
    const variant = (trigger === 'chip' || trigger === 'settings') ? 'A' : this.variant();   // the manual copy is A
    const [head, sub] = this._copy(trigger, variant, 0);
    const two = this.bundleOn();
    const heroId = this._hero(trigger, level);
    this._live = { trigger, variant, auto, openedAt: Date.now(), levelId: level ? level.id : null,
                   bought: false, watched: false, how: null };
    $('upTitle').textContent = head;
    $('upSub').textContent = sub;
    // v3 layout always (brick-red price button); without the priced bundle the bundle card is hidden
    $('upsellSheet').firstElementChild.classList.add('two');
    $('upsellSheet').firstElementChild.classList.toggle('single', !two);
    $('upTiers').hidden = false;
    if (two) this._fillTiers();
    this.syncPrice();
    $('upWatch').hidden = trigger !== 'locked';
    $('upLegal').textContent = two
      ? tr('One-time payments through Google Play. Both turn the ads off and open every painting for good.')
      : trigger === 'locked'
      ? tr('Finish a painting and it stays open for good, with or without the purchase.')
      : tr('One payment through Google Play. Nothing renews.');
    $('upRestore').hidden = auto || !(IS_NATIVE || this._testRestore);
    if (auto) { U.shownAt = Date.now(); U.shows = (U.shows || 0) + 1; }
    U.last = { trigger, variant, at: Date.now() };
    this.visit.shown = true;
    saveNow();
    $('upsellSheet').classList.add('open');
    Analytics.track('upsell_shown', {
      trigger, variant, auto, hero: heroId, visit_ads: this.visit.ads, total_ads: U.totalAds || 0,
      locked_taps: this.visit.lockedTaps, shows: U.shows || 0, dismiss_streak: U.dismissStreak || 0,
      price: IAP.PRICE, sheet: two ? 'v3_two_tier' : 'v1', tiers: two ? [IAP_PRODUCT_BUNDLE, IAP_PRODUCT] : [IAP_PRODUCT],
    });
    return true;
  },
  // ---- thank-you (called from IAP.onPurchased) ----
  thanks(attr, bundle) {
    attr = attr || {};
    const open = [...document.querySelectorAll('.sheet-wrap.open')];
    open.forEach((w) => closeSheet(w));
    const show = () => {
      this._fillCollage($('thanksHero'));
      $('thanksSub').textContent = tr('The ads are off and every painting is open, for good.')
        + (bundle ? ' ' + tr('{coins} coins and {n} of each tool are in your bag.', { coins: BUNDLE_COINS, n: BUNDLE_TOOLS }) : '');
      $('thanksSheet').classList.add('open');
      Analytics.track('upsell_thanks', { trigger: attr.upsell_trigger || null, variant: attr.upsell_variant || null });
    };
    // a sheet that was just closed hands its history entry back first
    setTimeout(show, 380);
  },
  _closeThanks() {
    closeSheet($('thanksSheet'));
    const level = this._startLevel;
    this._startLevel = null;
    pendingUnlock = null;
    if (level) openLevel(level, { noAd: true });
  },
};
// the replay's rain bed never plays into a hidden app
document.addEventListener('visibilitychange', () => { if (document.hidden) Sound.bedStop(); });
// a new visit starts when the app returns after 30 minutes or more away
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { Upsell._hiddenAt = Date.now(); return; }
  if (Upsell._hiddenAt && Date.now() - Upsell._hiddenAt >= 30 * 60000) {
    Upsell.visit = { ads: 0, lockedTaps: 0, shown: false, skipped: {} };
  }
  Upsell._hiddenAt = 0;
});
if ($('upsellSheet')) {
  const upBuy = (sku) => {
    const L = Upsell._live;
    if (!L) return;
    L.bought = true;
    const U = profile.upsell;
    U.dismissStreak = 0;                       // interest, even if Google's sheet is then backed out of
    U.pending = { trigger: L.trigger, variant: L.variant, at: Date.now() };
    Analytics.track('upsell_buy', { trigger: L.trigger, variant: L.variant, sku, tier: IAP.tierOf(sku),
      secs: Math.round((Date.now() - L.openedAt) / 1000) });
    Upsell._startLevel = L.trigger === 'locked' ? pendingUnlock : null;
    saveNow();
    closeSheet($('upsellSheet'));
    IAP.buy(sku, 'upsell');
  };
  $('upBuy').addEventListener('click', () => upBuy(IAP_PRODUCT));
  // the price buttons, and the whole card / bar, start the purchase
  $('upBuyBundle').addEventListener('click', (e) => { e.stopPropagation(); upBuy(IAP_PRODUCT_BUNDLE); });
  $('upBundle').addEventListener('click', () => upBuy(IAP_PRODUCT_BUNDLE));
  $('upBuyPlain').addEventListener('click', (e) => { e.stopPropagation(); upBuy(IAP_PRODUCT); });
  $('upPlain').addEventListener('click', () => upBuy(IAP_PRODUCT));
  $('upWatch').addEventListener('click', () => {
    const L = Upsell._live;
    const level = pendingUnlock;
    if (!L || !level) return;
    L.watched = true;
    Analytics.track('upsell_watch', { trigger: 'locked', variant: L.variant, id: level.id });
    closeSheet($('upsellSheet'));
    startUnlock(level);
  });
  $('upNo').addEventListener('click', () => {
    if (Upsell._live) Upsell._live.how = 'not_now';
    closeSheet($('upsellSheet'));
  });
  $('upRestore').addEventListener('click', () => {
    if (Upsell._live) Upsell._live.how = 'restore';
    closeSheet($('upsellSheet'));
    Billing.restore();
  });
  // every way out of the sheet lands here: Not now, backdrop, Android Back.
  // Created before the sheet-history observer, so dataset.fromPop is still set.
  new MutationObserver(() => {
    const sh = $('upsellSheet');
    const L = Upsell._live;
    if (sh.classList.contains('open') || !L) return;
    Upsell._live = null;
    if (L.bought || L.watched || L.how === 'owned' || L.how === 'restore') return;
    if (L.trigger === 'locked') pendingUnlock = null;          // nothing left pending
    const how = L.how || (sh.dataset.fromPop === '1' ? 'back' : 'backdrop');
    if (L.auto) { profile.upsell.dismissStreak = (profile.upsell.dismissStreak || 0) + 1; saveNow(); }
    Analytics.track('upsell_dismiss', { trigger: L.trigger, variant: L.variant, how,
      secs: Math.round((Date.now() - L.openedAt) / 1000) });
  }).observe($('upsellSheet'), { attributes: true, attributeFilter: ['class'] });
  $('thanksOk').addEventListener('click', () => Upsell._closeThanks());
  new MutationObserver(() => {      // backdrop / Back: no painting is opened
    if (!$('thanksSheet').classList.contains('open')) Upsell._startLevel = null;
  }).observe($('thanksSheet'), { attributes: true, attributeFilter: ['class'] });
}
// the web build (GitHub Pages, dev preview) has no notification plugin, so
// hide the controls rather than offer a switch that does nothing
function syncPrivacyRow() {
  const r = $('rowPrivacy');
  if (r) r.style.display = Ads.privacyChoicesApply() ? '' : 'none';
}
function applyReminderVisibility() {
  if (Notify.available()) return;
  for (const id of ['rowReminders', 'rowReminderTime']) {
    const row = $(id);
    if (row) row.remove();
  }
}

// strip every purchase surface when IAP is off, so nothing advertises a
// product the store build cannot sell
function applyIapVisibility() {
  if (IAP_ENABLED) return;
  for (const id of ['setBuyAll', 'shopBuyAll', 'unlockBuyAll']) {
    const b = $(id);
    if (!b) continue;
    const row = b.closest('.row');
    (row || b).remove();
  }
  for (const id of ['rowPurchasesHead', 'rowRestorePurchase', 'rowOwned']) { const r = $(id); if (r) r.remove(); }
}

// ---------------------------------------------------------------- reminders
// Local notifications via @capacitor/local-notifications. No server, no
// network, nothing collected — so unlike analytics this needs no privacy
// policy or Data Safety change.
//
// The design does the work here, not the plugin:
//  * ONE note a day, never more, and NEVER on a day you already opened the
//    app — every launch cancels the pending series and re-schedules from
//    TOMORROW, so the reminder only ever reaches someone who is away.
//  * Copy names the actual painting waiting that morning (the rotation is
//    deterministic, so future days are knowable today).
//  * No streaks, no loss framing, no urgency — the brief forbids it, and
//    this audience is the one most likely to uninstall over nagging.
//  * Inexact alarms only. Exact alarms need a restricted Android
//    permission and Play justification; a gentle reminder does not.
const REMINDER_DAYS = 14;          // rolling window, topped up each launch
const REMINDER_ID_BASE = 8100;
const REMINDER_COPY = [
  { t: "Today's painting is ready", b: '{name}, whenever you’d like to sit down.' },
  { t: 'A quiet moment?',           b: "Today's painting is {name}." },
  { t: "Today's painting: {name}",  b: 'A few unhurried minutes, whenever it suits you.' },
  { t: 'Your canvas is waiting',    b: '{name} is today’s picture. No rush at all.' },
  { t: 'Something new to paint',    b: 'Today it’s {name}. Take your time.' },
  { t: 'A painting for today',      b: '{name}. It’ll keep until you’re ready.' },
  { t: 'Ready when you are',        b: "Today's painting is {name}." },
  { t: "Today's picture: {name}",   b: 'A calm few minutes, whenever you like.' },
  { t: 'Your studio is open',       b: '{name} is waiting. No hurry.' },
  { t: 'A little color today?',     b: "Today's painting is {name}." },
  { t: "Today's painting: {name}",  b: 'Still here whenever you’d like to paint.' },
  { t: 'A quiet corner awaits',     b: '{name} is today’s picture.' },
  { t: 'Whenever you’re ready', b: "Today's painting is {name}. Take your time." },
  { t: 'A painting for today',      b: '{name}. No rush, it’ll keep.' },
];

// Used instead of REMINDER_COPY on a day a new painting is released. Same
// tone: an invitation, never urgency, never a streak.
const REMINDER_DROP_COPY = [
  { t: 'A new painting has arrived', b: '{name} is new today. Whenever you’d like a look.' },
  { t: 'Something new in the studio', b: '{name} just arrived. No rush at all.' },
  { t: 'Today’s painting is brand new', b: '{name}: a quiet few minutes, whenever it suits you.' },
];

const Notify = {
  plugin() {
    try {
      return (CAP.Plugins && CAP.Plugins.LocalNotifications) ||
        (CAP.registerPlugin && CAP.registerPlugin('LocalNotifications')) || null;
    } catch { return null; }
  },
  available() { return IS_NATIVE && !!this.plugin(); },

  // Soft-ask first: only raise the OS prompt after the player has said yes
  // in our own words. Android grants that prompt once — spending it on a
  // "no" is unrecoverable.
  async enable() {
    const LN = this.plugin();
    if (!LN) return false;
    try {
      let perm = await LN.checkPermissions();
      if (perm.display !== 'granted') perm = await LN.requestPermissions();
      if (perm.display !== 'granted') {
        toast('Reminders are off in your device settings');
        return false;
      }
      profile.settings.reminders = true;
      saveNow();
      await this.reschedule();
      Analytics.track('reminders_on', {});
      return true;
    } catch { return false; }
  },
  async disable() {
    profile.settings.reminders = false;
    saveNow();
    await this.clear();
    Analytics.track('reminders_off', {});
  },
  async clear() {
    const LN = this.plugin();
    if (!LN) return;
    try {
      const pending = await LN.getPending();
      const list = (pending && pending.notifications) || [];
      if (list.length) await LN.cancel({ notifications: list.map((n) => ({ id: n.id })) });
    } catch { /* never fatal */ }
  },
  copyFor(k, dayNumber) {
    // a scheduled drop that day (known from the cached catalog even though the
    // painting itself is not in LEVELS yet) is named, with its own copy
    const drop = DROP_META[dateOfDay(dayNumber)];
    const c = drop ? REMINDER_DROP_COPY[(k - 1) % REMINDER_DROP_COPY.length]
                   : REMINDER_COPY[(k - 1) % REMINDER_COPY.length];   // already translated by applyLocale()
    const id = drop ? drop.id : dailyLevelIdFor(dayNumber);
    const lvl = id && LEVELS.find((l) => l.id === id);
    const name = drop ? drop.name : lvl ? lvl.name : tr('a new painting');
    return { title: c.t.replace('{name}', name), body: c.b.replace('{name}', name),
             kind: drop ? 'drop' : 'daily', levelId: id || null };
  },
  async reschedule() {
    if (!this.available() || !profile.settings.reminders) return;
    const LN = this.plugin();
    try {
      await this.clear();          // opening the app pushes the series back
      const hour = profile.settings.reminderTime === 'evening' ? 19 : 10;
      const today = localDayNumber();
      const notifications = [];
      for (let k = 1; k <= REMINDER_DAYS; k++) {
        const at = new Date();
        at.setDate(at.getDate() + k);
        at.setHours(hour, 0, 0, 0);
        const c = this.copyFor(k, today + k);
        notifications.push({
          id: REMINDER_ID_BASE + k, title: c.title, body: c.body,
          extra: { k, kind: c.kind, levelId: c.levelId },   // read back by notif_open
          schedule: { at },        // inexact by design
        });
      }
      // a seasonal collection opening is worth its own note
      for (const ev of EVENTS) {
        const start = Date.parse(ev.start);
        const days = Math.round((start - Date.now()) / 86400000);
        if (days < 1 || days > REMINDER_DAYS) continue;
        if (!LEVELS.some((l) => l.cat === ev.cat)) continue;
        const at = new Date(start);
        at.setHours(hour, 0, 0, 0);
        notifications.push({
          id: REMINDER_ID_BASE + 100 + days,
          title: ev.label,
          body: tr('A limited collection is here.'),
          extra: { k: days, kind: 'collection', levelId: null },
          schedule: { at },
        });
      }
      await LN.schedule({ notifications });
    } catch { /* reminders must never break the app */ }
  },
};

// ---------------------------------------------------------------- return tracking
// session_start fires on a cold start and when the app comes back after >= 30 minutes in the
// background; notif_open when a reminder is tapped (the tap lands on Home with that painting
// first). Both ride the Analytics buffer. docs/RETENTION_PLAN.md build 18 item 1.
const Return = {
  AWAY_MS: 30 * 60000, hiddenAt: 0, pending: null,
  _send(via, hoursAway) {
    this.pending = null;
    const prev = this.prevOpen;
    Analytics.track('session_start', {
      via, hours_away: hoursAway == null ? null : Math.round(hoursAway * 10) / 10,
      days_since_last_open: prev ? Math.floor((Date.now() - prev) / 86400000) : null,
    });
    profile.lastOpenAt = Date.now();
  },
  // short delay so a notification tap that launched/resumed the app can relabel it via='notif'
  queue(via, hoursAway) {
    if (this.pending) return;
    this.pending = { via, hoursAway, t: setTimeout(() => this._send(this.pending.via, this.pending.hoursAway), 700) };
  },
  hide() { if (!this.hiddenAt) this.hiddenAt = Date.now(); profile.lastOpenAt = Date.now(); saveNow(true); },
  show() {
    const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = 0;
    if (away >= this.AWAY_MS) {
      homeInvalidate();                              // a new visit: re-deal the Home order
      HG.viewedChips && HG.viewedChips.clear();
      this.prevOpen = Date.now() - away;
      this.queue('resume', away / 3600000);
    }
  },
  notif(extra) {
    try {
      const x = extra || {};
      Analytics.track('notif_open', { k: x.k == null ? null : x.k, kind: x.kind || null, level_id: x.levelId || null });
      if (this.pending) { clearTimeout(this.pending.t); this._send('notif', this.pending.hoursAway); }
      if (x.levelId && LEVELS.some((l) => l.id === x.levelId)) {
        homeFocusId = x.levelId; homeInvalidate(); homeChip = 'all'; homeState = null;
        const active = document.querySelector('.screen.active');
        if (active && active.id === 'game') saveNow(true);
        if (!active || active.id !== 'gallery') showScreen('gallery'); else buildGallery();
        if (HG.ready) homeScrollTo(0);
      }
    } catch { /* telemetry must never break the app */ }
  },
  init() {
    this.prevOpen = profile.lastOpenAt || 0;
    this.queue('cold', this.prevOpen ? (Date.now() - this.prevOpen) / 3600000 : null);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.hide(); else this.show(); });
    // registered before any await so a launching tap is not missed
    try {
      const LN = Notify.plugin();
      if (IS_NATIVE && LN && LN.addListener) {
        LN.addListener('localNotificationActionPerformed', (a) => {
          const n = (a && a.notification) || {};
          this.notif(n.extra);
        });
      }
    } catch { /* no plugin on web */ }
  },
};

function bufferError(entry) {
  if (!entry.u) {     // handled errors from catch blocks (unhandled ones are sent by the listeners below)
    const m = String(entry.m || ''), i = m.indexOf(': ');
    Telemetry.exception({ name: 'HandledError', message: m }, { handled: true, mechanism: i > 0 ? m.slice(0, i) : 'bufferError', type: 'HandledError' });
  }
  delete entry.u;
  try {
    const errs = loadJSON('sp_errors', []);
    errs.push(Object.assign({ t: Date.now() }, entry));
    localStorage.setItem('sp_errors', JSON.stringify(errs.slice(-20)));
  } catch { /* ditto */ }
}
addEventListener('error', (e) => {
  bufferError({ m: String(e.message), s: `${e.filename || ''}:${e.lineno || 0}`, u: 1 });
  Telemetry.exception(e.error || { name: 'Error', message: e.message },
    { handled: false, mechanism: 'onerror', file: e.filename, line: e.lineno, col: e.colno });
});
addEventListener('unhandledrejection', (e) => {
  bufferError({ m: 'unhandledrejection: ' + String(e.reason && e.reason.message || e.reason), u: 1 });
  const r = e.reason;
  Telemetry.exception(r instanceof Error ? r : { name: 'UnhandledRejection', message: r },
    { handled: false, mechanism: 'onunhandledrejection', type: 'UnhandledRejection' });
});

// ---------------------------------------------------------------- storage
function loadJSON(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
const profile = Object.assign({}, STARTING_PROFILE, loadJSON('sp_profile', {}));
profile.boosters = Object.assign({}, STARTING_PROFILE.boosters, profile.boosters);
profile.settings = Object.assign({}, STARTING_PROFILE.settings, profile.settings);
// retired themes (kawaii-era jackpot/slime) fall back to the calm default
if (!['soft', 'music', 'bowl', 'pop', 'tap', 'drop', 'keys'].includes(profile.settings.fillSound)) {
  profile.settings.fillSound = 'bowl';
}
if (!['painting', 'shimmer'].includes(profile.settings.revealStyle)) {
  profile.settings.revealStyle = 'painting';
}
profile.removeAds = !!profile.removeAds;
profile.upsell = Object.assign({}, STARTING_PROFILE.upsell, profile.upsell);
profile.iap = Object.assign({}, STARTING_PROFILE.iap, profile.iap);
if (!Array.isArray(profile.iap.bundleGranted)) profile.iap.bundleGranted = [];
profile.levelOpens = profile.levelOpens || 0;
// Distinct paintings the player has ever opened (drives the first-ad rule).
// Players from before this build are seeded from the paintings they have
// saved progress for, so nobody gets a fresh ad-free window.
if (!Array.isArray(profile.openedIds)) {
  profile.openedIds = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('sp_prog_')) profile.openedIds.push(k.slice(8));
    }
  } catch { /* storage blocked */ }
}
// store-review pacing (Review.maybeAsk): players asked under the old ladder
// start their 30-day gap now
if (profile.reviewAsks && !profile.reviewLastAt) profile.reviewLastAt = Date.now();
function paintingCount(plusId) {
  const n = profile.openedIds.length;
  return n + (plusId && !profile.openedIds.includes(plusId) ? 1 : 0);
}
profile.seenUnlockExplainer = !!profile.seenUnlockExplainer;
delete profile.unlocked;   // retired pre-release model (permanent ad unlocks)
delete profile.keepUnlocked;   // retired in build 18 (video unlocks are per visit again)
// finished paintings: id -> timestamp, never cleared (a refund of remove-ads
// must not relock what was earned by finishing)
if (!profile.finishedUnlocked || typeof profile.finishedUnlocked !== 'object' || Array.isArray(profile.finishedUnlocked)) {
  profile.finishedUnlocked = {};
}
// dark mode: first run follows the device preference, then the toggle rules
if (profile.settings.dark === undefined) {
  profile.settings.dark = matchMedia('(prefers-color-scheme: dark)').matches;
}
function applyTheme() {
  const dark = !!profile.settings.dark;
  document.documentElement.classList.toggle('dark', dark);
  const sd = $('setDark'); if (sd) sd.classList.toggle('on', dark);
  const t = $('darkToggle');
  if (t) {
    t.classList.toggle('on', dark);
    t.querySelector('i').replaceChildren(icon(dark ? 'moon' : 'sun'));
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? '#131418' : '#ffffff';
  // Native status bar icons: LIGHT style = dark icons for a light page, and
  // vice versa. No-op unless the @capacitor/status-bar plugin is installed.
  try {
    const SB = IS_NATIVE && CAP.Plugins && CAP.Plugins.StatusBar;
    if (SB) SB.setStyle({ style: dark ? 'DARK' : 'LIGHT' });
  } catch { /* cosmetic only */ }
  if (typeof resizeBoard === 'function' && board) resizeBoard();   // rebuild canvas wash
}

// ---- fill order (for the colouring replay) ---------------------------------
// The order cells were painted is stored with the progress record as `o`:
// zigzag-varint DELTAS between consecutive cell indices, base64. Flood fills
// and brush strokes move to a neighbouring cell, so most deltas are +-1 or
// +-W (one byte); a 7,000-cell painting lands around 10 KB. `sy` counts the
// leading entries that were SYNTHESISED (cells painted before this build,
// whose real order was never recorded).
// A pleasing order for paintings whose real one was never recorded: colour by
// colour, the largest colour first, each colour rippling outward from the
// middle of the picture (a touch of hash jitter keeps the edge organic).
function synthOrder(cells, W, idxs) {
  const H = cells.length / W, cx = W / 2, cy = H / 2;
  const cnt = {};
  for (const i of idxs) cnt[cells[i]] = (cnt[cells[i]] || 0) + 1;
  const key = (i) => {
    const dx = (i % W) + 0.5 - cx, dy = ((i / W) | 0) + 0.5 - cy;
    const h = ((Math.imul(i, 2654435761) >>> 0) % 1000) / 1000;
    return Math.hypot(dx, dy) + h * 2.2;
  };
  return idxs.map((i) => ({ i, c: cells[i], k: key(i) }))
    .sort((a, b) => (cnt[b.c] - cnt[a.c]) || (a.c - b.c) || (a.k - b.k))
    .map((e) => e.i);
}

let saveTimer = null, progTimer = null;
const PROG_EVERY_MS = 2000;   // progress is written at most this often while painting (and at once on leaving)
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}
// the progress record for the open painting (bit-packed fill mask, order, camera)
function progRecord() {
  return {
    v: G.level.artV || 1, fb: G.done ? null : Engine.packBits(G.filled), fc: G.filledCount, done: !!G.done,
    o: Engine.orderToBytes(G.filledList), sy: G.synthN || 0, ts: Date.now(), sel: G.selected,
    cam: { z: G.zoom, x: G.panX, y: G.panY }, st: stopIndexAt(G.zoom), pg: palPageNow(),
  };
}
function saveProgress(final) {
  if (!G.level || restoring || !G.cells) return;
  clearTimeout(progTimer); progTimer = null;
  try { Engine.Prog.save(G.level.id, progRecord(), !!final); }
  catch (e) { bufferError({ m: 'saveProgress: ' + e.message }); }
}
function saveNow(final) {   // final === true: leaving or finishing, write progress now and keep an emergency copy
  clearTimeout(saveTimer);
  if (restoring) return;
  try {   // storage can throw (quota, private mode) — never crash the game
    localStorage.setItem('sp_profile', JSON.stringify(profile));
  } catch (e) { bufferError({ m: 'saveNow: ' + e.message }); }
  if (G.level && G.cells) {
    const since = Date.now() - Engine.Prog.lastWrite;
    if (final === true || since >= PROG_EVERY_MS) saveProgress(final === true);
    else if (!progTimer) progTimer = setTimeout(() => saveProgress(false), PROG_EVERY_MS - since);
  }
}
addEventListener('pagehide', () => saveNow(true));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    saveNow(true);
    if (Sound.ctx && Sound.ctx.state === 'running') Sound.ctx.suspend();
  } else if (Sound.ctx && Sound.ctx.state === 'suspended') {
    Sound.ctx.resume();
  }
});

// the saved record for a painting, or null; a record made on another art version (a re-cut grid) never loads
function progFor(level) {
  const r = Engine.Prog.get(level.id);
  if (!r) return null;
  if (((r.v | 0) || 1) !== ((level.artV | 0) || 1)) return null;
  return r;
}
function levelProgressSummary(level) {
  const p = progFor(level);
  const total = level.palette.reduce((s, c) => s + c.count, 0);
  return { pct: p ? p.fc / total : 0, done: !!(p && p.done), ts: (p && p.ts) || 0 };
}
// Difficulty pill: a three-dot meter plus the word (no emoji).
// Six sizes from the pixel count (docs/painting_v2/DESIGN.md 11): Nook, Cottage, Farmhouse, Manor, Estate, Castle.
// Bigger house, longer painting; never a word that warns. One step down when the painting is mostly big flat areas.
const TIER_NAMES = ['Nook', 'Cottage', 'Farmhouse', 'Manor', 'Estate', 'Castle'];
const levelPixels = (l) => l._px || (l._px = l.palette.reduce((s, c) => s + c.count, 0));
function levelAreas(l) {
  if (l._areas != null) return l._areas;
  try { l._areas = Engine.buildAreaIndex(decodeCells(l.cells), l.width, l.height).n; }
  catch { l._areas = Math.round(levelPixels(l) / 70); }
  return l._areas;
}
function tierNo(l) {
  if (l._tier) return l._tier;
  const px = levelPixels(l);
  let t = px <= 600 ? 1 : px <= 2500 ? 2 : px <= 6000 ? 3 : px <= 12000 ? 4 : px <= 24000 ? 5 : 6;
  if (t > 1 && levelAreas(l) / px * 1000 < 8) t--;
  return (l._tier = t);
}
const TIER_DE = { Farmhouse: 'Bauernhaus' };   // S11: the tier is not the Farmhouse category (both read Landhaus)
const tierName = (l) => { const n = TIER_NAMES[tierNo(l) - 1]; return window.LANG === 'de' && TIER_DE[n] ? TIER_DE[n] : tr(n); };
// minutes = (pixels x 0.40 s + areas x 3 s) / 60: a relaxed 2.5 cells a second plus a moment per area
const levelMinutes = (l) => (levelPixels(l) * 0.4 + levelAreas(l) * 3) / 60;
const locNum = (n) => { try { return n.toLocaleString(window.LANG && window.LANG !== 'en' ? window.LANG : undefined); } catch { return String(n); } };
function timeLabel(min, cap) {   // cap: the sentence-start form ("About 1.5 hours")
  const K = (k) => tr(cap ? k.charAt(0).toUpperCase() + k.slice(1) : k);
  if (min < 4) return tr(cap ? 'About {n} min' : 'about {n} min', { n: Math.max(2, Math.round(min)) });
  if (min < 55) return tr(cap ? 'About {n} min' : 'about {n} min', { n: Math.max(5, Math.round(min / 5) * 5) });
  if (min < 80) return K('about an hour');
  if (min < 150) return tr(cap ? 'About {n} hours' : 'about {n} hours', { n: locNum(Math.round(min / 30) / 2) });
  const lo = Math.max(2, Math.round(min / 60 - 0.5));
  return tr('{n} to {m} hours, over as many sittings as you like', { n: lo, m: lo + 1 });
}
function compactTime(min) {   // "15 min", "1.5 h", "3+ h": the card chip's time
  if (min < 55) return tr('{n} min', { n: Math.max(2, min < 4 ? Math.round(min) : Math.round(min / 5) * 5) });
  if (min < 150) return tr('{n} hr', { n: locNum(Math.max(1, Math.round(min / 30) / 2)) });
  return tr('{n} hr', { n: locNum(Math.max(2, Math.round(min / 60 - 0.5))) + '+' });
}
function sizeBadge(l) {   // six small squares filled to the tier, then the name: sage, never red or amber
  const b = el('span', 'hg-size'), t = tierNo(l);
  for (let k = 1; k <= 6; k++) b.appendChild(el('i', k <= t ? 'on' : ''));
  b.appendChild(document.createTextNode(tierName(l)));
  return b;
}
// the default "next painting": the ramp of docs 11.3, one size down after two abandoned paintings
function rampNext() {
  const ic = profile.imagesCompleted;
  let want = ic <= 2 ? 2 : ic <= 4 ? 3 : ic <= 6 ? 4 : ic === 7 ? 5 : (ic % 2 ? 5 : 4);
  const started = LEVELS.map((l) => ({ l, s: levelProgressSummary(l) })).filter((e) => !e.s.done && e.s.pct > 0).sort((a, b) => b.s.ts - a.s.ts);
  if (started.length >= 2 && started[0].s.pct < 0.3 && started[1].s.pct < 0.3) want = Math.max(1, want - 1);
  const open = LEVELS.filter((l) => { const s = levelProgressSummary(l); return !s.done && s.pct === 0 && !isLocked(l) && l.cat !== 'myphotos' && !isLesson(l); });
  return open.map((l) => ({ l, d: Math.abs(tierNo(l) - want) })).sort((a, b) => a.d - b.d)[0]?.l || null;
}

// The daily rotation is a pure function of the day number, so FUTURE days
// are computable now — which is what lets a reminder scheduled a week out
// name the actual painting waiting that morning.
// Scheduled drops (catalog.json `scheduled`): a new painting released on a
// device-local calendar date. DROP_META holds {id, name} per date for the
// reminders; the level itself only joins LEVELS once its date has come.
const DROP_META = {};                      // 'YYYY-MM-DD' -> { id, name }
const NEW_DROP_DAYS = 7;                   // the "New" badge lasts this long
function localDateStr(d) {
  d = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// Day number of a LOCAL calendar date (UTC-midnight count of its Y-M-D), so
// the rotation, the pin and the drop calendar all flip at local midnight.
function localDayNumber(d) {
  d = d || new Date();
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
}
function dateOfDay(dayNumber) { return new Date(dayNumber * 86400000).toISOString().slice(0, 10); }
// The painting released on that day, if it has already joined LEVELS.
function releasedDropFor(dayNumber) {
  const m = DROP_META[dateOfDay(dayNumber)];
  return m && LEVELS.some((l) => l.id === m.id) ? m.id : null;
}
function isNewDrop(level) {
  if (!level || !level.drop) return false;
  const age = localDayNumber() - Math.floor(Date.parse(level.drop + 'T00:00:00Z') / 86400000);
  return age >= 0 && age < NEW_DROP_DAYS;
}
function dailyLevelIdFor(dayNumber) {
  // A drop released that day IS the daily; otherwise the rotation below.
  const drop = releasedDropFor(dayNumber);
  if (drop) return drop;
  // Starters have their own shelf and are never the daily, so the rotation
  // for everyone else is exactly what it was before they existed.
  // Drops are excluded: they have their own day, and letting them into the
  // pool would shift the rotation (index = day % pool.length) for everyone.
  let pool = LEVELS.filter((l) => l.cat !== 'myphotos' && l.cat !== 'starter' && !isBridge(l) && !l.drop);
  if (profile.imagesCompleted < NEW_PLAYER_UNTIL) {
    // A brand-new player's first daily should be a short one (the whole
    // catalog is 3,000-8,500 cells, ~15-60 min). The pin below still holds
    // it for the day; they get the full rotation once past onboarding.
    const small = pool.filter((l) => l.palette.reduce((s, c) => s + c.count, 0) <= 4000);
    if (small.length) pool = small;
  }
  if (!pool.length) return null;
  return pool[((dayNumber % pool.length) + pool.length) % pool.length].id;
}
function dailyLevelId() {
  // PINNED per day. dailyLevelIdFor indexes into the level pool, so the
  // remote catalog growing mid-session would remap today's free painting
  // out from under whoever is painting it. First computation of a given
  // day wins and is stored; merges only affect FUTURE days. One exception:
  // a drop that arrives (live fetch) after the pin was set takes over only
  // while the pinned painting is untouched, so nobody loses progress.
  const day = localDayNumber();
  const key = 'sp_daily_' + day;
  try {
    const pinned = localStorage.getItem(key);
    if (pinned && LEVELS.some((l) => l.id === pinned)) {
      const drop = releasedDropFor(day);
      if (!drop || drop === pinned) return pinned;
      const l = LEVELS.find((x) => x.id === pinned);
      const ps = levelProgressSummary(l);
      if (ps.pct > 0 || ps.done) return pinned;
      localStorage.setItem(key, drop);
      return drop;
    }
    const id = dailyLevelIdFor(day);
    if (id) localStorage.setItem(key, id);
    localStorage.removeItem('sp_daily_' + (day - 1));   // yesterday's pin
    return id;
  } catch { return dailyLevelIdFor(day); }
}
// "Today" for the home grid and hero: a new player's TODAY is the next painted starter or bridge
// (never a flat vector picture on the very first screen); everyone else keeps the daily pick.
function todayLevelId() {
  const st = profile.imagesCompleted < BRIDGE_UNTIL ? nextStarter() : null;
  return st ? st.id : dailyLevelId();
}
// The painting a new player should open next, only while they are still in
// onboarding. Under NEW_PLAYER_UNTIL finished: the first untouched starter.
// Then, until BRIDGE_UNTIL: the smallest untouched bridge_* painting, so the
// jump from a 1,000-cell starter to the 3,000+ catalog has a middle step.
// Null for everyone else.
function nextStarter() {
  const done = profile.imagesCompleted;
  if (done >= BRIDGE_UNTIL) return null;
  const untouched = (l) => {
    const ps = levelProgressSummary(l);
    return !ps.done && ps.pct === 0;
  };
  if (done < NEW_PLAYER_UNTIL) return LEVELS.find((l) => l.cat === 'starter' && untouched(l)) || null;
  // Hand-ordered by how pleasant they are to paint, not by size: the
  // greenhouse is the smallest but its 1-cell glass lines are fiddly, so it
  // goes last. Any bridge not listed falls in after these, in catalog order.
  const ORDER = ['bridge_bakery', 'bridge_lighthouse', 'bridge_greenhouse'];
  const rank = (l) => { const i = ORDER.indexOf(l.id); return i < 0 ? ORDER.length : i; };
  return LEVELS.filter((l) => isBridge(l) && untouched(l))
    .sort((a, b) => rank(a) - rank(b))[0] || null;
}
const CATS = {
  myphotos:   { label: 'My Photos',   bg: '#f2ede4' },
  // Order here IS the shelf + circle order, AND it feeds the free-set
  // allocator (buildFreeSet weights depth by shelf rank), so the top of
  // this list gets both the attention and the free paintings.
  //
  // Ordered for the HOUSE audience, on evidence: the store experiment put
  // the house listing 2.25x ahead on install clicks. That sample is too
  // small to be significant alone, but it agrees with the visitor drop that
  // followed the kawaii rename, and 132 of the 219 paintings are
  // houses/rooms/florals. Whatever the listing promises must be the first
  // thing inside the app — an install that lands on a kawaii shelf after
  // tapping a cottage icon is a bounce.
  //
  // The cottagecore shelves lead as a block: the house, the rooms in it,
  // the farmhouse, then the plants and still lifes on its shelves. Kawaii
  // keeps its shelf but stops leading.
  homes:      { label: 'Homes',       bg: '#f5f0e8' },
  cats:       { label: 'Cats',        bg: '#f4efe9' },
  interiors:  { label: 'Interiors',   bg: '#f3eee8' },
  farmhouse:  { label: 'Farmhouse',   bg: '#f2efe7' },
  botanical:  { label: 'Botanical',   bg: '#edf2ec' },
  stilllife:  { label: 'Still Life',  bg: '#f2eee9' },
  flowers:    { label: 'Flowers',     bg: '#f6eef0' },
  landscapes: { label: 'Landscapes',  bg: '#eef2ea' },
  coastal:    { label: 'Coastal',     bg: '#eaf0f3' },
  birds:      { label: 'Birds',       bg: '#edf1ea' },
  pets:       { label: 'Pets',        bg: '#f4efe9' },
  animals:    { label: 'Animals',     bg: '#f0ede6' },
  mandalas:   { label: 'Mandalas',    bg: '#efe9f2' },
  kawaii:     { label: 'Kawaii',      bg: '#f7eef3' },
  // Seasonal shelves. Safe to declare with no paintings — buildGallery
  // filters to categories that HAVE levels, so these stay invisible until
  // the remote catalog drops art into them, then appear WITHOUT an app
  // update. Their events below are dormant on the same rule.
  christmas:  { label: 'Christmas',   bg: '#eef2ec' },
  easter:     { label: 'Easter',      bg: '#f6f0e8' },
  mothersday: { label: "Mother's Day", bg: '#f6eef2' },
  autumn:     { label: 'Autumn',      bg: '#f5efe6' },
  zodiac:     { label: 'Zodiac',      bg: '#eaeaf2' },
  cnyzodiac:  { label: 'Chinese Zodiac', bg: '#f4ebe8' },
  // Tiny first paintings. LAST on purpose: buildFreeSet weights shelves by
  // their position here, so adding it anywhere earlier would reshuffle which
  // existing paintings are free. buildGallery floats it to the top while
  // the player is new.
  starter:    { label: 'Quick Starts', bg: '#eef2ea' },

};

// Limited-time events: add an entry + a themed pack (cat) and the lobby
// grows a countdown shelf + hero slide automatically while it's live.
// Lunar New Year: seeded several years ahead so this needs no code change
// each January. Windows open ~2 weeks before the new year and close after
// the Lantern Festival (15 days after). The label names that year's animal,
// so the shelf renames itself automatically.
const EVENTS = [
  { id: 'lny2027', label: 'Year of the Goat', cat: 'cnyzodiac',
    start: '2027-01-23', end: '2027-02-21' },   // new year Feb 6 2027
  { id: 'lny2028', label: 'Year of the Monkey', cat: 'cnyzodiac',
    start: '2028-01-12', end: '2028-02-10' },   // new year Jan 26 2028
  { id: 'lny2029', label: 'Year of the Rooster', cat: 'cnyzodiac',
    start: '2029-01-30', end: '2029-02-28' },   // new year Feb 13 2029
  { id: 'lny2030', label: 'Year of the Dog', cat: 'cnyzodiac',
    start: '2030-01-20', end: '2030-02-18' },   // new year Feb 3 2030
  // US-calendar holidays for the 50+ audience. Short, specific events are
  // listed before the long autumn season so they win when windows overlap.
  { id: 'xmas2026', label: 'Christmas Paintings', cat: 'christmas',
    start: '2026-12-01', end: '2026-12-26' },
  // New Year: the Homes shelf is the product, so it gets its own 28-day slot
  // between Christmas and Lunar New Year (a Play event needs matching in-app
  // content for its whole run).
  { id: 'newyear2027', label: 'New Year Homes', cat: 'homes',
    start: '2026-12-26', end: '2027-01-23' },
  { id: 'xmas2027', label: 'Christmas Paintings', cat: 'christmas',
    start: '2027-12-01', end: '2027-12-26' },
  { id: 'xmas2028', label: 'Christmas Paintings', cat: 'christmas',
    start: '2028-12-01', end: '2028-12-26' },
  { id: 'easter2027', label: 'Easter Paintings', cat: 'easter',
    start: '2027-03-08', end: '2027-04-04' },   // Easter Mar 28 2027; 28 days to match a Play event
  { id: 'easter2028', label: 'Easter Paintings', cat: 'easter',
    start: '2028-04-02', end: '2028-04-16' },   // Easter Apr 16 2028
  { id: 'easter2029', label: 'Easter Paintings', cat: 'easter',
    start: '2029-03-18', end: '2029-04-01' },   // Easter Apr 1 2029
  { id: 'mday2027', label: "For Mother's Day", cat: 'mothersday',
    start: '2027-04-13', end: '2027-05-10' },   // 2nd Sunday May 9 2027; 28 days
  { id: 'mday2028', label: "For Mother's Day", cat: 'mothersday',
    start: '2028-05-01', end: '2028-05-15' },   // May 14 2028
  { id: 'fall2026', label: 'Autumn Colors', cat: 'autumn',
    start: '2026-09-22', end: '2026-11-30' },
  { id: 'fall2027', label: 'Autumn Colors', cat: 'autumn',
    start: '2027-09-22', end: '2027-11-30' },
];
// ---- localization -----------------------------------------------------------
// Painting names, shelf names, event names and reminder copy are data, not DOM,
// so they are translated once here. The English name is kept (nameEn) so
// search still finds a painting by either spelling.
// dates follow the APP language (Settings > Language), not just the phone's
window.DATE_LOCALE = { es: 'es', pt: 'pt-BR', de: 'de-DE', fr: 'fr-FR', it: 'it-IT', ja: 'ja-JP' }[window.LANG];
function localizeLevel(l) {
  if (!l || l.nameEn) return l;
  l.nameEn = l.name;
  l.name = (l.names && l.names[window.LANG]) || tr(l.name);   // drops carry their own translations
  return l;
}
function applyLocale() {
  if (window.LANG === 'en') { LEVELS.forEach((l) => { l.nameEn = l.name; }); return; }
  LEVELS.forEach(localizeLevel);
  for (const k in CATS) { CATS[k].labelEn = CATS[k].label; CATS[k].label = tr(CATS[k].label); }
  EVENTS.forEach((e) => { e.label = tr(e.label); });
  REMINDER_COPY.concat(REMINDER_DROP_COPY).forEach((c) => { c.t = tr(c.t); c.b = tr(c.b); });
}
applyLocale();

// player-created levels (photo import) — same shape as shipped levels
const MAX_USER_LEVELS = 20;
function loadUserLevels() {
  const ul = loadJSON('sp_user_levels', []);
  if (!Array.isArray(ul)) return;
  for (const lv of ul) {
    try {
      if (lv && lv.id && lv.id.startsWith('user_') && lv.width > 0 && lv.height > 0 &&
          Array.isArray(lv.palette) && typeof lv.cells === 'string' &&
          decodeCells(lv.cells).length === lv.width * lv.height) {
        lv.cat = 'myphotos';
        if (/^My Photo \d+$/.test(lv.name)) lv.name = tr('My Photo {n}', { n: lv.name.slice(9) });
        LEVELS.push(lv);
      }
    } catch { /* skip corrupt entries */ }
  }
}
function userLevelCount() { return LEVELS.filter((l) => l.cat === 'myphotos').length; }
function deleteUserLevel(id) {
  if (!confirm(tr('Delete this picture and its progress?'))) return;
  const ul = loadJSON('sp_user_levels', []).filter((l) => l && l.id !== id);
  try { localStorage.setItem('sp_user_levels', JSON.stringify(ul)); } catch { /* ignore */ }
  Engine.Prog.remove(id);
  const i = LEVELS.findIndex((l) => l.id === id);
  if (i >= 0) LEVELS.splice(i, 1);
  thumbCache.clear();
  homeInvalidate();
  Analytics.track('photo_delete', {});
  buildGallery();
}

function activeEvent() {
  const now = Date.now();
  return EVENTS.find((e) =>
    now >= Date.parse(e.start) && now < Date.parse(e.end) &&
    LEVELS.some((l) => l.cat === e.cat)) || null;
}
function eventDaysLeft(e) {
  return Math.max(1, Math.ceil((Date.parse(e.end) - Date.now()) / 86400000));
}

// ---------------------------------------------------------------- helpers
function decodeCells(b64) {
  return Engine.cellsDecode(b64);   // RLE ("R1:") or legacy one-byte-per-cell; corrupt data gives an empty array
}
function hexRGB(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function luminance(hex) {
  const [r, g, b] = hexRGB(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}
// Ghost-grey mapping for UNFILLED cells at working zoom. Widened from
// 244-t*60 (spread 54): at that range the board's structure was invisible
// while zoomed in — sky, hills and walls all read as the same pale wash.
// The floor stays at 148 ON PURPOSE: number ink must clear contrast on
// every unfilled cell, and mid-greys are where no single ink works. At a
// 148 floor, a dark ink still reads everywhere (verified ≥3:1 across all
// 76 palettes); numberInkFor() picks the darker ink for the darker cells.
// The zoomed-OUT view is a different layer (previewCanvas, spread 152)
// and was never washed out — do not "fix" it.
function ghostGray(hex) {
  return Math.round(242 - (1 - luminance(hex)) * 94);
}
// PAPER-WHITE unpainted cells (docs/PACKAGING_V2.md): every unfilled cell is bright paper with a
// 7% tint of its own colour (237 to 255 per channel, never darker), a light warm hairline, and
// ONE dark number ink. #605c68 on the darkest possible paper (237) is 5.1:1, above AA 4.5:1
// (checked across every palette entry in the shipped catalog by pipeline/qa_white_cells.py).
const PAPER_TINT = 0.07;
const CELL_INK = '#605c68';
const CELL_LINE = '#d4d0ca';          // warm light grey hairline between unpainted cells
const CELL_SELECT = '#5f6670';        // selected colour: deep slate; white numerals 5.9:1 on it
function paperRGB(hex) {
  const [r, g, b] = hexRGB(hex), k = PAPER_TINT;
  return [Math.round(255 * (1 - k) + r * k), Math.round(255 * (1 - k) + g * k), Math.round(255 * (1 - k) + b * k)];
}
function numberInkFor(v) {
  // Two inks because one cannot span the widened ghost range. Thresholds
  // and values are VERIFIED, not chosen: worst-case contrast across every
  // palette entry in the shipped catalog is 3.23:1 (>=3:1 large-text AA).
  // The old single ink #7a7a82 measured 2.57:1 at the boundary cells.
  return v < 200 ? '#2e2e33' : '#6a6a72';
}
function grayFor(hex) {
  const v = ghostGray(hex);
  return `rgb(${v},${v},${v})`;
}
function textColorOn(hex) { return luminance(hex) > 0.62 ? '#3a3a3f' : '#fff'; }
function shade(hex, f) {
  const [r, g, b] = hexRGB(hex);
  return `rgb(${(r * f) | 0},${(g * f) | 0},${(b * f) | 0})`;
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = (k) => 1 - Math.pow(1 - k, 3);
// cell-number size as a fraction of cell width; "Larger numbers" is the
// 50+ accessibility setting (Settings sheet)
const numberScale = () => (profile.settings.bigNumbers ? 0.66 : 0.54);   // 10.8 / 13.2 px at the 20 px opening zoom

// ---------------------------------------------------------------- sound
// ASMR-style fill sound: a soft water-droplet tone layered with a whisper of
// filtered noise, subtle stereo drift, and a generated reverb tail. Chained
// fills climb a major-pentatonic ladder so drag-painting plays a tiny melody.
// Fill-sound themes (profile.settings.fillSound), ranked by ASMR popularity
// research: 'pop' = real bubble-pop recordings (Mixkit, free license) — the
// dominant satisfying-game sound; 'tap' = synthesized soft wood tap (the #2
// ASMR trigger); 'drop' = the synthesized water droplet.
const POP_FILES = ['sounds/pop_1.mp3', 'sounds/pop_2.mp3', 'sounds/pop_3.mp3', 'sounds/pop_4.mp3'];
const PENTATONIC = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24];
// 'soft' theme: real CC0 recordings (docs/sound_qa/ASMR_SOUNDS.md). Mono AAC,
// decoded once and cached; any failure falls back to the synth sounds.
const ASMR_DIR = 'sounds/asmr/';
const ASMR_GROUPS = {
  tap: 8, sweep: 4, chime: 4, finale: 3,
};
const ASMR_NAME = {
  tap: (n) => `tap_0${n}`, sweep: (n) => `sweep_0${n}`,
  chime: (n) => `chime_color_0${n}`, finale: (n) => `finale_0${n}`,
};
const Sound = {
  ctx: null, master: null, wet: null, noiseBuf: null,
  popBufs: [], popLoading: false,
  asmr: { tap: [], sweep: [], chime: [], finale: [], bed: null },
  asmrStarted: false, bedLoading: false, bedSrc: null, bedGain: null, bedOn: false,
  voices: { tap: 0, sweep: 0 }, _lastTapAt: 0, _lastSweepAt: 0, _lastChimeAt: 0,
  _lastTap: -1, _lastSweep: -1, _chimeN: 0, _duckTimer: 0,
  combo: 0, lastTick: 0,
  ac() {
    if (!this.ctx) {
      const ac = this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -22; comp.knee.value = 18;
      comp.ratio.value = 8; comp.attack.value = 0.002; comp.release.value = 0.12;
      comp.connect(ac.destination);
      this.master = ac.createGain();
      this.master.gain.value = 0.9;
      this.master.connect(comp);
      // lush reverb: convolver fed a generated exponential-decay noise impulse
      // (long tail — the music direction wants taps "drenched in reverb")
      const dur = 2.4, len = (ac.sampleRate * dur) | 0;
      const ir = ac.createBuffer(2, len, ac.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const d = ir.getChannelData(ch);
        for (let i = 0; i < len; i++)
          d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2);
      }
      const conv = ac.createConvolver();
      conv.buffer = ir;
      this.wet = ac.createGain();
      this.wet.gain.value = 0.35;
      // highpass after the convolver: the noise-based IR has low-frequency
      // energy that reads as buzz/rumble — keep only the airy top of the tail
      const wetHP = ac.createBiquadFilter();
      wetHP.type = 'highpass'; wetHP.frequency.value = 280; wetHP.Q.value = 0.6;
      this.wet.connect(conv);
      conv.connect(wetHP);
      wetHP.connect(this.master);
      // cached noise source material for the tactile "paper" layer
      const nb = ac.createBuffer(1, ac.sampleRate * 0.15, ac.sampleRate);
      const nd = nb.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
      this.noiseBuf = nb;
      this.loadPops();
      if (profile.settings.fillSound === 'soft') this.loadAsmr();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  },
  loadPops() {
    if (this.popLoading || this.popBufs.length) return;
    this.popLoading = true;
    POP_FILES.forEach((url, i) =>
      fetch(url)
        .then((r) => r.arrayBuffer())
        .then((ab) => this.ctx.decodeAudioData(ab))
        .then((buf) => { this.popBufs[i] = buf; })
        .catch(() => {}));   // fetch failure → droplet fallback keeps playing
  },
  // ---- 'soft' theme (real recordings) ----
  _decode(url) {
    return fetch(url).then((r) => { if (!r.ok) throw new Error(url); return r.arrayBuffer(); })
      .then((ab) => this.ctx.decodeAudioData(ab));
  },
  // taps, sweeps and chimes first, then the finales; the rain bed waits for
  // the first replay. Idempotent; a failed file simply stays missing.
  loadAsmr() {
    if (this.asmrStarted || !this.ctx) return;
    this.asmrStarted = true;
    const jobs = (groups) => groups.flatMap((g) => Array.from({ length: ASMR_GROUPS[g] }, (_, k) =>
      this._decode(ASMR_DIR + ASMR_NAME[g](k + 1) + '.m4a')
        .then((b) => { this.asmr[g][k] = b; }).catch(() => {})));
    Promise.all(jobs(['tap', 'sweep', 'chime'])).then(() => jobs(['finale'])).catch(() => {});
  },
  loadBed() {
    if (this.bedLoading || this.asmr.bed || !this.ctx) return;
    this.bedLoading = true;
    this._decode(ASMR_DIR + 'bed_rain.m4a').then((b) => { this.asmr.bed = b; })
      .catch(() => { this.bedLoading = false; });
  },
  softReady(group) { return this.asmr[group].some(Boolean); },
  // one sample through the shared master + a light reverb send. Voice caps are
  // enforced by the callers; voices[group] is released when the source ends.
  _voice(buf, o) {
    const ac = this.ctx, src = ac.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = o.rate || 1;
    const g = ac.createGain();
    g.gain.value = o.gain;
    let tail = g;
    if (o.pan && ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = o.pan;
      g.connect(p); tail = p;
    }
    tail.connect(this.master);
    if (o.send) { const s = ac.createGain(); s.gain.value = o.send; g.connect(s).connect(this.wet); }
    src.connect(g);
    if (o.group) {
      this.voices[o.group]++;
      src.onended = () => { this.voices[o.group] = Math.max(0, this.voices[o.group] - 1); };
    }
    src.start(ac.currentTime);
    return src;
  },
  // no immediate repeat; weights default to 1 (tap_08, the brightest, at 0.5)
  _pick(group, last, weights) {
    const bufs = this.asmr[group], idx = [];
    bufs.forEach((b, i) => { if (b) idx.push(i); });
    if (!idx.length) return -1;
    const pool = idx.length > 1 ? idx.filter((i) => i !== last) : idx;
    let tot = 0;
    for (const i of pool) tot += (weights && weights[i]) || 1;
    let r = Math.random() * tot;
    for (const i of pool) { r -= (weights && weights[i]) || 1; if (r <= 0) return i; }
    return pool[pool.length - 1];
  },
  soft(combo, o) {
    this.ac();
    this.loadAsmr();
    if (!this.softReady('tap')) { this.pop(combo); return; }   // not decoded yet: old path
    const now = performance.now();
    if (now - this._lastTapAt < 55 || this.voices.tap >= 6) return;
    this._lastTapAt = now;
    const i = this._pick('tap', this._lastTap, [1, 1, 1, 1, 1, 1, 1, 0.5]);
    this._lastTap = i;
    // gentle ladder: at most ~6 semitones (not the +24 pentatonic range, which
    // turns these short samples into chirps)
    const rate = Math.pow(2, PENTATONIC[Math.min(combo, 5)] / 12 * 0.55) * (0.97 + Math.random() * 0.06);
    this._voice(this.asmr.tap[i], {
      gain: (o && o.gain) || 0.9, rate, pan: (Math.random() - 0.5) * 0.5, send: 0.06, group: 'tap' });
  },
  // brush sweep for a flood / bucket / bomb fill. Returns true if a sample played.
  sweep() {
    if (!profile.settings.sound || profile.settings.fillSound !== 'soft') return false;
    try {
      this.ac();
      this.loadAsmr();
      if (!this.softReady('sweep')) return false;
      const now = performance.now();
      if (now - this._lastSweepAt < 250 || this.voices.sweep >= 2) return true;
      this._lastSweepAt = now;
      const i = this._pick('sweep', this._lastSweep);
      this._lastSweep = i;
      this._voice(this.asmr.sweep[i], { gain: 0.8, rate: 0.97 + Math.random() * 0.06,
        pan: (Math.random() - 0.5) * 0.3, send: 0.1, group: 'sweep' });
      return true;
    } catch (e) { bufferError({ m: 'Sound.sweep: ' + e.message }); return false; }
  },
  // colour complete: chime_color_01 is the standard, 02..04 come in on every
  // fifth completion in turn. Never within 400 ms of the previous chime.
  chime() {
    if (!this.softReady('chime')) return false;
    const now = performance.now();
    if (now - this._lastChimeAt < 400) return true;
    this._lastChimeAt = now;
    this._chimeN++;
    let k = 0;
    if (this._chimeN % 5 === 0) k = 1 + ((this._chimeN / 5 - 1) % 3);
    if (!this.asmr.chime[k]) k = 0;
    const buf = this.asmr.chime[k] || this.asmr.chime.find(Boolean);
    this._voice(buf, { gain: 1.0, send: 0.25 });
    return true;
  },
  finale() {
    const buf = this.asmr.finale[0] || this.asmr.finale.find(Boolean);
    if (!buf) return false;
    this._voice(buf, { gain: 1.0, send: 0.2 });   // force-play: ignores the voice caps
    if (this.bedOn && this.bedGain) {   // duck the rain under it, restore after 3 s
      const t = this.ctx.currentTime;
      this.bedGain.gain.setTargetAtTime(0.2, t, 0.3);
      clearTimeout(this._duckTimer);
      this._duckTimer = setTimeout(() => {
        try { if (this.bedOn && this.bedGain) this.bedGain.gain.setTargetAtTime(0.5, this.ctx.currentTime, 0.6); } catch { /* ignore */ }
      }, 3000);
    }
    return true;
  },
  // rain bed: replay only, soft-theme only, honours the sound setting
  bedStart() {
    try {
      if (!profile.settings.sound || profile.settings.fillSound !== 'soft' || this.bedOn) return;
      const ac = this.ac();
      this.loadBed();
      if (!this.asmr.bed) { setTimeout(() => { if (Replay.playing) this.bedStart(); }, 600); return; }
      const src = ac.createBufferSource();
      src.buffer = this.asmr.bed; src.loop = true;
      const g = ac.createGain();
      g.gain.value = 0.0001;
      src.connect(g).connect(this.master);
      const t = ac.currentTime;
      src.start(t);
      g.gain.setTargetAtTime(0.5, t, 1.2);
      this.bedSrc = src; this.bedGain = g; this.bedOn = true;
    } catch (e) { bufferError({ m: 'Sound.bedStart: ' + e.message }); }
  },
  bedStop() {
    if (!this.bedOn) return;
    this.bedOn = false;
    clearTimeout(this._duckTimer);
    try {
      const src = this.bedSrc, g = this.bedGain, t = this.ctx.currentTime;
      g.gain.setTargetAtTime(0, t, 1.5);
      src.stop(t + 7);
    } catch { /* ignore */ }
    this.bedSrc = this.bedGain = null;
  },
  // real bubble-pop sample: random variation, combo raises pitch slightly
  pop(combo) {
    const ac = this.ac();
    const bufs = this.popBufs.filter(Boolean);
    if (!bufs.length) {      // samples not ready yet — droplet fallback
      this.drop(392 * Math.pow(2, PENTATONIC[combo] / 12), { pan: (Math.random() - 0.5) * 0.5 });
      return;
    }
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    // variation 4 (soap-bubble "blub-pop") is a rare treat, not the staple
    src.buffer = Math.random() < 0.12 && bufs.length > 3
      ? bufs[3] : bufs[(Math.random() * Math.min(3, bufs.length)) | 0];
    src.playbackRate.value = (1 + combo * 0.03) * (0.94 + Math.random() * 0.12);
    const g = ac.createGain();
    g.gain.value = 0.5;
    let tail = g;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = (Math.random() - 0.5) * 0.5;
      g.connect(p); tail = p;
    }
    tail.connect(this.master);
    const send = ac.createGain();   // pops sound best fairly dry — light reverb
    send.gain.value = 0.12;
    g.connect(send).connect(this.wet);
    src.connect(g);
    src.start(t);
  },
  // singing-bowl: one pentatonic note with warm harmonic partials, long
  // sung decay, drenched in reverb — the "harmonious ASMR" theme
  bowl(n) {
    if (!profile.settings.sound) return;
    const now = performance.now();
    if (now - (this._lastBowl || 0) < 70) return;
    this._lastBowl = now;
    const ac = this.ac(), t = ac.currentTime;
    const PENT = [0, 2, 4, 7, 9];
    const idx = ((n || 1) - 1) % 15;
    const f = 261.63 * Math.pow(2, (PENT[idx % 5] + 12 * Math.floor(idx / 5)) / 12);
    const out = ac.createGain();
    let tail = out;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = (Math.random() - 0.5) * 0.6;
      out.connect(p); tail = p;
    }
    tail.connect(this.master);
    const wetS = ac.createGain();
    wetS.gain.value = 0.9;
    out.connect(wetS);
    wetS.connect(this.wet);
    // bowl partials: slightly sharp octave + twelfth give the metallic "sing"
    const partials = [[1, 0.09, 2.4], [2.004, 0.028, 1.6], [3.011, 0.012, 0.9]];
    for (const [ratio, gain, dur] of partials) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = 'sine';
      o.frequency.value = f * ratio;
      o.detune.value = (Math.random() - 0.5) * 5;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(out);
      o.start(t); o.stop(t + dur + 0.1);
    }
  },

  // slot-machine payout: bright metallic ding climbing a major arpeggio,
  // with a little coin-cascade flourish every 5th chained fill
  jackpot(combo) {
    if (!profile.settings.sound) return;
    const ac = this.ac(), t = ac.currentTime;
    const ARP = [0, 4, 7, 12, 16, 19, 24, 28, 31, 36, 40, 43, 48, 52, 55];
    const ding = (semis, when, gain) => {
      const f = 1046.5 * Math.pow(2, semis / 12);   // C6 base — casino bright
      const out = ac.createGain();
      let tail = out;
      if (ac.createStereoPanner) {
        const p = ac.createStereoPanner();
        p.pan.value = (Math.random() - 0.5) * 0.5;
        out.connect(p); tail = p;
      }
      tail.connect(this.master);
      const wetS = ac.createGain();
      wetS.gain.value = 0.25;                        // dings stay crisp
      out.connect(wetS);
      wetS.connect(this.wet);
      const o1 = ac.createOscillator(), g1 = ac.createGain();
      o1.type = 'triangle'; o1.frequency.value = f;
      g1.gain.setValueAtTime(0.0001, t + when);
      g1.gain.exponentialRampToValueAtTime(gain, t + when + 0.004);
      g1.gain.exponentialRampToValueAtTime(0.0001, t + when + 0.34);
      o1.connect(g1).connect(out);
      o1.start(t + when); o1.stop(t + when + 0.4);
      const o2 = ac.createOscillator(), g2 = ac.createGain();
      o2.type = 'square'; o2.frequency.value = f * 2;
      g2.gain.setValueAtTime(0.0001, t + when);
      g2.gain.exponentialRampToValueAtTime(gain * 0.18, t + when + 0.003);
      g2.gain.exponentialRampToValueAtTime(0.0001, t + when + 0.09);
      o2.connect(g2).connect(out);
      o2.start(t + when); o2.stop(t + when + 0.12);
    };
    ding(ARP[Math.min(combo, ARP.length - 1)], 0, 0.075);
    if (combo > 0 && combo % 5 === 0) {              // payout flourish
      ding(ARP[(combo + 2) % ARP.length], 0.05, 0.05);
      ding(ARP[(combo + 4) % ARP.length], 0.1, 0.045);
      ding(ARP[(combo + 7) % ARP.length], 0.15, 0.04);
    }
  },

  // mechanical-keyboard "thock": felt-damped thump + lowpassed key noise
  keys(combo) {
    if (!profile.settings.sound) return;
    const ac = this.ac(), t = ac.currentTime;
    const out = ac.createGain();
    let tail = out;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = (Math.random() - 0.5) * 0.7;
      out.connect(p); tail = p;
    }
    tail.connect(this.master);
    const f = (95 + combo * 4) * (0.92 + Math.random() * 0.16);
    const o = ac.createOscillator(), og = ac.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(f * 1.8, t);
    o.frequency.exponentialRampToValueAtTime(f, t + 0.015);
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.14, t + 0.003);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
    o.connect(og).connect(out);
    o.start(t); o.stop(t + 0.09);
    const n = ac.createBufferSource(), nf = ac.createBiquadFilter(), ng = ac.createGain();
    n.buffer = this.noiseBuf;
    nf.type = 'lowpass';
    nf.frequency.value = 1100 + Math.random() * 500;
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.055, t + 0.002);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
    n.connect(nf).connect(ng).connect(out);
    n.start(t); n.stop(t + 0.07);
  },

  // slime squelch: bandpass noise sweeping down + wobbly low blip
  slime(combo) {
    if (!profile.settings.sound) return;
    const ac = this.ac(), t = ac.currentTime;
    const out = ac.createGain();
    let tail = out;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = (Math.random() - 0.5) * 0.6;
      out.connect(p); tail = p;
    }
    tail.connect(this.master);
    const wetS = ac.createGain();
    wetS.gain.value = 0.2;
    out.connect(wetS);
    wetS.connect(this.wet);
    const n = ac.createBufferSource(), nf = ac.createBiquadFilter(), ng = ac.createGain();
    n.buffer = this.noiseBuf;
    nf.type = 'bandpass'; nf.Q.value = 2.2;
    const startF = 1200 + Math.random() * 600 + combo * 40;
    nf.frequency.setValueAtTime(startF, t);
    nf.frequency.exponentialRampToValueAtTime(280, t + 0.11);
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.10, t + 0.008);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
    n.connect(nf).connect(ng).connect(out);
    n.start(t); n.stop(t + 0.16);
    const o = ac.createOscillator(), og = ac.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(230 * (0.9 + Math.random() * 0.2), t);
    o.frequency.exponentialRampToValueAtTime(130, t + 0.09);
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.06, t + 0.01);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
    o.connect(og).connect(out);
    o.start(t); o.stop(t + 0.13);
  },

  // synthesized soft wood tap: low thump + tiny filtered click
  tap(combo) {
    if (!profile.settings.sound) return;
    const ac = this.ac(), t = ac.currentTime;
    const out = ac.createGain();
    let tail = out;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = (Math.random() - 0.5) * 0.6;
      out.connect(p); tail = p;
    }
    tail.connect(this.master);
    const o = ac.createOscillator(), og = ac.createGain();
    o.type = 'sine';
    const f = (170 + combo * 9) * (0.95 + Math.random() * 0.1);
    o.frequency.setValueAtTime(f * 1.6, t);
    o.frequency.exponentialRampToValueAtTime(f, t + 0.02);
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.16, t + 0.004);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    o.connect(og).connect(out);
    o.start(t); o.stop(t + 0.12);
    const n = ac.createBufferSource(), nf = ac.createBiquadFilter(), ng = ac.createGain();
    n.buffer = this.noiseBuf;
    nf.type = 'bandpass';
    nf.frequency.value = 1700 + Math.random() * 900;
    nf.Q.value = 1.4;
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.05, t + 0.003);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
    n.connect(nf).connect(ng).connect(out);
    n.start(t); n.stop(t + 0.06);
  },
  // voice: soft sine droplet with a gentle downward glide + noise whisper
  drop(freq, { gain = 0.09, dur = 0.22, pan = 0, when = 0, noise = 0.018 } = {}) {
    if (!profile.settings.sound) return;
    const ac = this.ac(), t = ac.currentTime + when;
    const out = ac.createGain();
    let tail = out;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = pan;
      out.connect(p); tail = p;
    }
    tail.connect(this.master);
    out.connect(this.wet);

    const o = ac.createOscillator(), og = ac.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(freq * 1.10, t);                 // tiny glide down = "bloop"
    o.frequency.exponentialRampToValueAtTime(freq, t + 0.05);
    o.detune.value = (Math.random() - 0.5) * 14;                // organic, never identical
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(gain, t + 0.008);      // soft attack, no click
    og.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(og).connect(out);
    o.start(t); o.stop(t + dur + 0.05);

    if (noise > 0) {                                            // paper-touch whisper
      const n = ac.createBufferSource(), nf = ac.createBiquadFilter(), ng = ac.createGain();
      n.buffer = this.noiseBuf;
      nf.type = 'bandpass';
      nf.frequency.value = 2800 + Math.random() * 1800;
      nf.Q.value = 0.8;
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(noise, t + 0.005);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
      n.connect(nf).connect(ng).connect(out);
      n.start(t); n.stop(t + 0.1);
    }
  },
  preview(n) {
    // selecting a swatch plays its note — color-switching joins the song
    try {
      if (!profile.settings.sound) return;
      const th = profile.settings.fillSound;
      if (th === 'music') Music.note(n);
      else if (th === 'bowl') { this._lastBowl = 0; this.bowl(n); }
      else if (th === 'soft') this.soft(Math.max(0, ((n || 1) - 1) % 6), { gain: 0.5 });
      else {
        const PENT = [0, 2, 4, 7, 9];
        const idx = ((n || 1) - 1) % 15;
        this.drop(261.63 * Math.pow(2, (PENT[idx % 5] + 12 * ((idx / 5) | 0)) / 12),
          { gain: 0.05, dur: 0.18 });
      }
    } catch { /* preview must never throw */ }
  },
  tick(n, opts) {
    const now = performance.now();
    this.combo = now - this.lastTick < 350 ? Math.min(this.combo + 1, PENTATONIC.length - 1) : 0;
    this.lastTick = now;
    try {   // audio failure (unsupported ctx, decode issues) must never crash play
      if (profile.settings.sound) {
        const theme = profile.settings.fillSound;
        if (theme === 'music') Music.note(n || G.selected);
        else if (theme === 'soft') this.soft(this.combo);
        else if (theme === 'bowl') this.bowl(n || G.selected);
        else if (theme === 'jackpot') this.jackpot(this.combo);
        else if (theme === 'keys') this.keys(this.combo);
        else if (theme === 'slime') this.slime(this.combo);
        else if (theme === 'tap') this.tap(this.combo);
        else if (theme === 'drop')
          this.drop(392 * Math.pow(2, PENTATONIC[this.combo] / 12), { pan: (Math.random() - 0.5) * 0.5 });
        else this.pop(this.combo);
      }
    } catch (e) { bufferError({ m: 'Sound.tick: ' + e.message }); }
    try { if (!(opts && opts.quiet) && profile.settings.haptics && navigator.vibrate) navigator.vibrate(6); } catch { /* optional */ }
  },
  error() { this.drop(147, { gain: 0.07, dur: 0.16, noise: 0.01 }); },
  colorDone() {
    try {
      if (profile.settings.sound && profile.settings.fillSound === 'soft' && this.ctx && this.chime()) return;
    } catch (e) { bufferError({ m: 'Sound.chime: ' + e.message }); }
    this.drop(587, { gain: 0.08 });
    this.drop(784, { gain: 0.08, when: 0.09 });
    this.drop(1175, { gain: 0.06, when: 0.18, dur: 0.4 });
  },
  resolve() {
    // ceremony finale in the player's own sound language
    try {
      const th = profile.settings.fillSound;
      if (th === 'soft' && profile.settings.sound && this.ctx && this.finale()) return;
      if (th === 'music' || th === 'drop' || th === 'soft') {
        [0, 4, 7, 12].forEach((st, i) =>
          this.drop(261.63 * Math.pow(2, st / 12), { gain: 0.1, dur: 0.9, when: i * 0.13 }));
      } else if (th === 'bowl') {
        [0, 4, 7].forEach((st, i) => setTimeout(() => {
          this._lastBowl = 0;   // bypass throttle for the chord
          this.bowl(1 + [0, 2, 3][i]);
        }, i * 160));
      } else {
        this.win();
      }
    } catch { /* never crash the ceremony */ }
  },
  win() {
    [392, 494, 587, 784, 988].forEach((f, i) =>
      this.drop(f, { gain: 0.09, dur: 0.5, when: i * 0.12, pan: (i % 2) * 0.5 - 0.25 }));
  },
  whoosh() {
    for (let i = 0; i < 6; i++)
      this.drop(440 + i * 110, { gain: 0.035, dur: 0.3, when: i * 0.045, noise: 0.012, pan: i / 6 - 0.5 });
  },
};

// ---------------------------------------------------------------- music
// Ambient-synthesizer sound direction: a soft evolving background pad drifts
// between root and fifth; every palette number is a note of the C-major
// pentatonic scale, triggered as the player paints — the player co-creates
// the melody. Mallet-soft voices, drenched in the shared reverb.
const Music = {
  pad: null, chordTimer: null, chordIdx: 0, lastNote: 0,
  // root–fifth drones inside C major: C(1)+G(5), then G+D — "intervals 1 and 5".
  // Voiced from C4 up: anything droning below ~G3 reads as electrical hum.
  CHORDS: [
    [261.63, 392.00, 523.25],   // C4 · G4 · C5
    [196.00, 293.66, 392.00],   // G3 · D4 · G4
  ],
  active() { return profile.settings.sound && profile.settings.fillSound === 'music'; },

  start() {
    if (this.pad || !this.active()) return;
    try { this._start(); } catch (e) { this.pad = null; bufferError({ m: 'Music.start: ' + e.message }); }
  },
  _start() {
    const ac = Sound.ac();
    const out = ac.createGain();
    out.gain.value = 0.0001;
    // highpass kills any sub-rumble; lowpass keeps the top soft
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 150; hp.Q.value = 0.5;
    const filt = ac.createBiquadFilter();
    filt.type = 'lowpass'; filt.frequency.value = 900; filt.Q.value = 0.3;
    out.connect(hp);
    hp.connect(filt);
    filt.connect(Sound.master);
    // NO reverb send for the pad: convolving a sustained drone with the
    // noise-based IR produces constant broadband buzz. The pad is dry —
    // it IS the ambience; only the percussive notes get the reverb tail.

    // slow undulation: LFO breathes the filter cutoff over ~20s cycles
    const lfo = ac.createOscillator(), lfoGain = ac.createGain();
    lfo.frequency.value = 0.05;
    lfoGain.gain.value = 260;
    lfo.connect(lfoGain).connect(filt.frequency);
    lfo.start();

    const gains = [0.22, 0.18, 0.06];
    const types = ['sine', 'sine', 'triangle'];
    const oscs = this.CHORDS[0].map((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = types[i]; o.frequency.value = f;
      o.detune.value = (Math.random() - 0.5) * 4;   // gentle; wide detune throbs
      g.gain.value = gains[i];
      o.connect(g).connect(out);
      o.start();
      return o;
    });
    out.gain.setTargetAtTime(0.04, ac.currentTime, 2.5);   // slow fade-in

    this.pad = { out, oscs, lfo };
    this.chordIdx = 0;
    this.chordTimer = setInterval(() => {                   // drift I to V
      if (!this.pad) return;
      this.chordIdx = 1 - this.chordIdx;
      const t = Sound.ctx.currentTime;
      this.CHORDS[this.chordIdx].forEach((f, i) =>
        this.pad.oscs[i].frequency.setTargetAtTime(f, t, 4.5));
    }, 19000);
  },

  stop() {
    if (!this.pad) return;
    clearInterval(this.chordTimer);
    const { out, oscs, lfo } = this.pad;
    this.pad = null;
    out.gain.setTargetAtTime(0.0001, Sound.ctx.currentTime, 0.6);
    setTimeout(() => {
      oscs.forEach((o) => { try { o.stop(); } catch { /* already stopped */ } });
      try { lfo.stop(); } catch { /* already stopped */ }
    }, 3000);
  },

  // soft mallet/bell note for palette number n (1-based), C-major pentatonic
  note(n) {
    if (!this.active()) return;
    const now = performance.now();
    if (now - this.lastNote < 45) return;   // fast drags → gentle glissando, not machine-gun
    this.lastNote = now;
    const ac = Sound.ac();
    const PENT = [0, 2, 4, 7, 9];
    const idx = ((n || 1) - 1) % 15;
    const semis = PENT[idx % 5] + 12 * Math.floor(idx / 5);
    const f = 261.63 * Math.pow(2, semis / 12);   // C4 upward, region-stable

    const t = ac.currentTime;
    const out = ac.createGain();
    let tail = out;
    if (ac.createStereoPanner) {
      const p = ac.createStereoPanner();
      p.pan.value = (Math.random() - 0.5) * 0.7;
      out.connect(p); tail = p;
    }
    tail.connect(Sound.master);
    const wetS = ac.createGain();
    wetS.gain.value = 0.95;                        // drenched
    out.connect(wetS);
    wetS.connect(Sound.wet);

    // fundamental: soft mallet — fast attack, long singing decay
    const o1 = ac.createOscillator(), g1 = ac.createGain();
    o1.type = 'sine'; o1.frequency.value = f;
    o1.detune.value = (Math.random() - 0.5) * 6;
    g1.gain.setValueAtTime(0.0001, t);
    g1.gain.exponentialRampToValueAtTime(0.11, t + 0.006);
    g1.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
    o1.connect(g1).connect(out);
    o1.start(t); o1.stop(t + 1.7);

    // strike partial: brief inharmonic shimmer that says "mallet on bell"
    const o2 = ac.createOscillator(), g2 = ac.createGain();
    o2.type = 'sine'; o2.frequency.value = f * 2.99;
    g2.gain.setValueAtTime(0.0001, t);
    g2.gain.exponentialRampToValueAtTime(0.022, t + 0.004);
    g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    o2.connect(g2).connect(out);
    o2.start(t); o2.stop(t + 0.35);
  },
};

// ---------------------------------------------------------------- game state
const G = {
  level: null, cells: null, filled: null,
  filledList: [],            // filled cell indices IN FILL ORDER (also twinkle sampling)
  synthN: 0,                 // leading filledList entries whose real order is unknown
  perColor: [], filledCount: 0, totalCells: 0, done: false,
  selected: 1,
  zoom: 1, panX: 0, panY: 0, minZoom: 0.2, maxZoom: 4,
  fx: [], twinkles: [],
  armed: null,               // 'bucket' | 'bomb' | 'eraser' | 'brush'
  brushStroke: false,
  camAnim: null, shine: null, inputLocked: false,
  ceremonyTimers: [],
  replay: null, wayfind: null,
  lastPointer: null,
  board: null,               // Engine.Board: chunked tile renderer, area index, far canvas
};

const board = $('board');
const ctx = board.getContext('2d', { alpha: false });   // opaque = faster compositing
let dpr = 1, vw = 0, vh = 0, boardRect = { left: 0, top: 0, width: 0, height: 0 };
let needRender = true;   // idle-skip: draw only when something changed/animates
let bgGrad = null;       // soft pastel wash behind the grid (frosted UI blurs it)

function resizeBoard() {
  // cap at 2x: 3x devices push ~2.25x more pixels for imperceptible gain
  dpr = Math.min(devicePixelRatio || 1, 2);
  needRender = true;
  const win = $('boardWin');   // the canvas is the board window only: header and tray sit outside it
  vw = win.clientWidth || innerWidth; vh = win.clientHeight || innerHeight;
  board.width = Math.round(vw * dpr); board.height = Math.round(vh * dpr);
  boardRect = board.getBoundingClientRect();
  bgGrad = ctx.createLinearGradient(0, 0, vw * 0.3, vh);
  if (profile.settings.dark) {
    bgGrad.addColorStop(0, '#191a20');
    bgGrad.addColorStop(0.5, '#141519');
    bgGrad.addColorStop(1, '#14171c');
  } else {
    bgGrad.addColorStop(0, '#f8f7f1');
    bgGrad.addColorStop(0.5, '#ffffff');
    bgGrad.addColorStop(1, '#f1f4ec');
  }
  if (G.level && G.board) refit();
}
function refit() {   // the window changed size: the fitted picture follows it
  const { width: W, height: H } = G.level, was = G.zoom <= G.minZoom * 1.001;
  G.fitZ = Math.min((vw - 16) / (W * CP), (vh - 16) / (H * CP));
  G.minZoom = G.fitZ; G.maxZoom = Math.max(48 / CP, G.fitZ);
  if (was) G.zoom = G.fitZ;
  clampCamera();
}
addEventListener('resize', () => { resizeBoard(); if (G.level) clampCamera(); });
addEventListener('scinsets', () => { resizeBoard(); if (G.level) clampCamera(); });   // native edge-to-edge insets changed

// ---------------------------------------------------------------- level setup
// ---- rewarded catalog gate: the newest half of each shelf is ad-locked.
// One rewarded video opens one painting FOR THIS SESSION (relocks on next
// launch unless the player finishes it, or buys remove-ads once to open
// everything forever). A FINISHED painting is unlocked for good
// (profile.finishedUnlocked, also derived from saved progress `done`, so
// paintings finished before this build count). The daily picture and the
// player's own photos are always free.
const sessionUnlocks = new Set();   // level ids, this visit only

// remember a finished painting as permanently open (survives a replay reset)
function keepFinished(id) {
  if (!id || profile.finishedUnlocked[id]) return;
  profile.finishedUnlocked[id] = Date.now();
}

// Share of the catalog behind a rewarded video. Tune this one number.
const LOCKED_SHARE = 0.8;

// Which paintings are free is decided once, deterministically, from the
// level ids — so it is scattered rather than "the back half of each shelf",
// but STABLE: a painting that was free yesterday is free today. (True
// per-launch randomness would relock things people had just played.)
// The first painting on every shelf is always free, so no shelf greets you
// with a wall, and the remaining free slots are drawn with a bias toward
// the front — browsing starts easy and ad-walled pieces appear deeper in.
let freeSet = null;
function hashId(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}
function buildFreeSet() {
  const pool = LEVELS.filter((l) => l.cat !== 'myphotos' && l.cat !== 'starter' && !isBridge(l));
  const byCat = {};
  for (const l of pool) (byCat[l.cat] = byCat[l.cat] || []).push(l);
  const free = new Set();
  // The guaranteed-free opener of each shelf is its EASIEST painting, not
  // its first. A brand-new player's first tap should be a quick win — the
  // on-ramp — and picking by score (cells x colours, same math as
  // tierFor) works on every client: remote-merged levels compete on score
  // no matter where the merge appended them.
  const scoreOf = (l) => l.palette.reduce((s, c) => s + c.count, 0) * l.palette.length;
  for (const cat in byCat) {
    let best = byCat[cat][0];
    for (const l of byCat[cat]) if (scoreOf(l) < scoreOf(best)) best = l;
    free.add(best.id);
  }
  const target = Math.max(free.size, Math.round(pool.length * (1 - LOCKED_SHARE)));
  // Spend the remaining slots where they are actually SEEN. Weighting by
  // depth alone (i * k) fills index-1 of every shelf before index-2 of any,
  // which spreads the free paintings so thin that the top shelf gets its
  // opener and nothing else — the first thing a new player sees is one
  // painting and a row of Watch badges. Multiplying depth by shelf rank
  // makes depth cheap at the top and expensive at the bottom, so the
  // shelves above the fold get a real free run and the niche shelves at
  // the bottom keep just their opener. Same global 80%, better front door.
  const order = Object.keys(CATS).filter((c) => c !== 'myphotos');
  const rankOf = (c) => (order.indexOf(c) < 0 ? order.length : order.indexOf(c));
  const rest = [];
  for (const cat in byCat) {
    byCat[cat].forEach((l, i) => {
      if (!free.has(l.id)) {
        rest.push({ id: l.id, k: i * (1 + rankOf(cat)) * 1000 + hashId(l.id) % 1000 });
      }
    });
  }
  rest.sort((a, b) => a.k - b.k);        // shallow + high on the page wins
  for (const r of rest) {
    if (free.size >= target) break;
    free.add(r.id);
  }
  freeSet = free;
}
function isLocked(level) {
  if (profile.removeAds) return false;
  if (level.cat === 'myphotos') return false;              // your own photos
  if (level.cat === 'starter') return false;               // the first-session quick win
  // Bridges are free through onboarding, and for anyone who already began one.
  if (isBridge(level) && (profile.imagesCompleted < BRIDGE_UNTIL
      || levelProgressSummary(level).pct > 0)) return false;
  if (sessionUnlocks.has(level.id)) return false;
  if (level.id === dailyLevelId()) return false;           // daily always free
  if (!freeSet) buildFreeSet();
  if (freeSet.has(level.id)) return false;
  // finished paintings stay open for good (checked last: only would-be-locked
  // paintings pay the cheap saved-progress lookup)
  if (profile.finishedUnlocked[level.id] || levelProgressSummary(level).done) return false;
  return true;
}

// Badge for an ad-gated painting: green play button + "Watch". Says what
// you CAN do (watch a short video and paint it), not what you can't.
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  return n;
}
// Replay glyph: a counter-clockwise arrow around a play triangle
function replayIcon(px) {
  const svg = svgEl('svg', { viewBox: '0 0 24 24', width: px, height: px, fill: 'none',
    stroke: 'currentColor', 'stroke-width': '2.2', 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  svg.appendChild(svgEl('path', { d: 'M4 12a8 8 0 1 0 2.6-5.9' }));
  svg.appendChild(svgEl('path', { d: 'M4 4v4.5h4.5' }));
  svg.appendChild(svgEl('path', { d: 'M10.5 9.5v5l4-2.5z', fill: 'currentColor', 'stroke-width': '1.4' }));
  return svg;
}
function watchPill() {
  const pill = el('span', 'watch-pill');
  pill.appendChild(icon('play-circle-fill'));
  pill.appendChild(document.createTextNode('Watch'));
  return pill;
}

let pendingUnlock = null;

// The unlock sheet is the one place the app genuinely needs a connection.
// Everything else — painting, the gallery, imported photos — works offline
// off the service-worker cache, so say that rather than implying the whole
// app is down.
function applyUnlockConnectivity() {
  const offline = !navigator.onLine;
  $('unlockCopy').textContent = offline
    ? 'You’re offline right now. Reconnect to watch a short video and open this one. Everything already open still paints just fine.'
    : 'Watch a short video to paint it during this visit. Finish it and it’s yours to keep.';
  const btn = $('unlockWatch');
  $('unlockWatchTxt').textContent = tr(offline ? 'No connection' : 'Watch and paint');
  btn.disabled = offline;
}
for (const evt of ['online', 'offline']) {
  addEventListener(evt, () => {
    if ($('unlockSheet').classList.contains('open')) applyUnlockConnectivity();
  });
}

// The rewarded flow, once the player has agreed to the trade.
function startUnlock(level) {
  if (!level) return;
  toast('Loading your video…');
  Ads.showRewarded('unlock', () => {
    sessionUnlocks.add(level.id);       // this visit only — relocks next launch unless finished
    // `kept` is true only for a painting the player has finished
    Analytics.track('unlock_done', { id: level.id, kept: !!levelProgressSummary(level).done, placement: 'rewarded_unlock' });
    toast(tr('{name} is open. Enjoy your visit', { name: level.name }));
    openLevel(level, { noAd: true });   // they just watched one
  });
}

function offerUnlock(level) {
  Upsell.visit.lockedTaps++;
  // Explain the trade ONCE. After that the green play Watch badge on the card
  // is the affordance — re-showing this sheet on every unlock would be
  // friction on 80% of the catalog. Offline still gets the sheet, because
  // there the player needs telling why nothing will happen.
  if (profile.seenUnlockExplainer && navigator.onLine) {
    pendingUnlock = level;
    // 2nd+ locked tap of the visit: the "Go ad-free" sheet, video as its second button
    if (Upsell.onLockedTap(level)) return;
    startUnlock(level);
    return;
  }
  pendingUnlock = level;
  const cv = $('unlockThumb');
  cv.width = level.width; cv.height = level.height;
  drawThumb(cv, level, true);                  // colour thumbnail (instant, from the cells) ...
  const tu = thumbOf(level);                   // ... then the painted 384 px WebP when there is one
  if (tu) {
    const im = new Image();
    im.onload = () => {
      if (pendingUnlock !== level) return;
      cv.width = 320; cv.height = 320;
      const c2 = cv.getContext('2d'), sc = Math.max(320 / im.naturalWidth, 320 / im.naturalHeight);
      c2.drawImage(im, (320 - im.naturalWidth * sc) / 2, (320 - im.naturalHeight * sc) / 2, im.naturalWidth * sc, im.naturalHeight * sc);
    };
    im.src = tu;
  }
  $('unlockTitle').textContent = level.name;
  applyUnlockConnectivity();
  $('unlockSheet').classList.add('open');
  Analytics.track('unlock_offer', { id: level.id, offline: !navigator.onLine });
}

function noteRepaint(levels) {   // remember the paintings whose unfinished progress an art swap is about to restart
  try {
    for (const lv of levels) {
      const rec = Engine.Prog.mem.get(lv.id);
      if (rec && !rec.done && (((rec.v | 0) || 1) !== ((lv.artV | 0) || 1))) {
        const a = profile.repaintedIds || (profile.repaintedIds = []);
        if (!a.includes(lv.id)) a.push(lv.id);
        saveSoon();
      }
    }
  } catch { /* never block boot */ }
}
function openLevel(level, opts) {
  leaveWinState();
  if (isLocked(level)) { offerUnlock(level); return; }
  // The interstitial gate lives HERE, not at the twelve call sites, so a
  // new way of opening a painting cannot silently skip it — or silently
  // double it. opts.noAd is for the paths where an ad would be wrong:
  // straight after a rewarded video (back-to-back ads is the clearest
  // policy problem there is) and after a deliberate reset.
  if (!(opts && opts.noAd) && Ads.interstitialDue('open', level.id)) {
    Ads.showInterstitial('open', () => openLevel(level, { noAd: true }), level.id);
    return;
  }
  profile.levelOpens = (profile.levelOpens || 0) + 1;
  if (profile.repaintedIds && profile.repaintedIds.includes(level.id)) {   // a remote art swap restarted this painting: say so once
    profile.repaintedIds = profile.repaintedIds.filter((x) => x !== level.id);
    setTimeout(() => toast(tr('This painting has been repainted in more detail. It starts fresh.')), 900);
  }
  // the welcome painting is a lesson: it counts for neither the ad rule nor the review ask
  if (!isLesson(level) && !profile.openedIds.includes(level.id)) profile.openedIds.push(level.id);
  setLessonMode(isLesson(level) && !profile.welcomeDone);
  $('game').classList.toggle('lesson', isLesson(level));
  Telemetry.onOpen(level);
  if (G.level && G.cells && G.level.id !== level.id) saveProgress(false);   // the painting we are leaving
  G.level = level;
  G.cells = decodeCells(level.cells);
  const W = level.width, H = level.height;
  G.totalCells = level.palette.reduce((s, c) => s + c.count, 0);

  // restore progress — treat saved data as untrusted: any corruption falls
  // back to a fresh grid, and counts are ALWAYS recomputed from the cells
  const saved = progFor(level);
  G.filled = saved ? Engine.Prog.filledArray(saved, G.cells) : null;
  if (!G.filled || G.filled.length !== W * H) G.filled = new Uint8Array(W * H);
  G.done = !!(saved && saved.done);
  G.filledList = [];
  G.perColor = new Array(level.palette.length + 1).fill(0);
  G.filledCount = 0;
  for (let i = 0; i < G.filled.length; i++) {
    if (!G.filled[i]) continue;
    if (!G.cells[i]) { G.filled[i] = 0; continue; }   // heal orphan fills
    G.filledList.push(i);
    G.filledCount++;
    G.perColor[G.cells[i]]++;
  }
  // restore the recorded fill order; cells without one (painted before the
  // order was recorded) go first, in a synthesised order
  {
    const seen = new Uint8Array(G.filled.length), rec = [];
    for (const i of saved && saved.o ? Engine.orderFromBytes(saved.o, G.filled.length) : []) {
      if (i >= 0 && i < seen.length && G.filled[i] && !seen[i]) { seen[i] = 1; rec.push(i); }
    }
    const rest = G.filledList.filter((i) => !seen[i]);
    const lead = rest.length ? synthOrder(G.cells, W, rest) : [];
    G.synthN = lead.length + Math.min(rec.length, Math.max(0, (saved && saved.sy | 0) || 0));
    G.filledList = lead.concat(rec);
  }

  buildBoard();
  Object.assign(G, { pat: null, wrongN: 0, colourN: 0, findList: null, lastCells: null, frameKey: '', frameA: -1, frameBox: null,
    open: null, diveIdleAt: 0, fling: null, glass: null, glassTool: false, edge: null, hintDive: false, wayfind: null, wayfindHit: null });
  $('btnGlass').classList.remove('on'); closeMore(); coach('');
  $('gName').textContent = level.name;
  buildPalette();
  // resume where the player left off (selected colour)
  if (saved && !G.done && saved.sel && G.perColor[saved.sel] < level.palette[saved.sel - 1].count) {
    selectColor(saved.sel);
  } else {
    autoSelectColor(true);
  }
  G.fx = []; G.twinkles = [];
  G.armed = null; G.brushStroke = false; G.camAnim = null; G.shine = null;
  G.inputLocked = false;
  applyGameClasses();
  showScreen('game');
  resizeBoard();       // the canvas is the board window: measure it now that the screen is showing

  // camera. The painting opens as the WHOLE PICTURE (finished, in colour, for 1.2 s), then dives in to paint
  // (docs/painting_v2/DESIGN.md 5.2). A resumed painting restores its saved view and colour with no beat.
  {
    const cam = camFor(fitPx(), W / 2, H / 2);
    G.zoom = cam.z; G.panX = cam.x; G.panY = cam.y;
    if (saved && !G.done && saved.cam && G.filledCount > 0) {
      G.zoom = saved.cam.z; G.panX = saved.cam.x; G.panY = saved.cam.y;
      clampCamera();
    } else {
      G.open = isLesson(level) ? null : { t0: performance.now() };   // the welcome screen already showed the picture
      if (!isLesson(level) && tierNo(level) >= 4) {
        const k = level.palette.length, px = levelPixels(level);
        coach([tierName(level) + ' · ' + tr('{n} pixels', { n: locNum(px) }) + ' · ' + tr('{k} colours', { k }), timeLabel(levelMinutes(level), true) + '. ' + tr('Saves by itself') + '.'], 5200);
        Analytics.track('long_caption_shown', { skipped: false });
      }
    }
    turnToColour(G.selected);
    if (saved && saved.pg > 0) { $('palette').scrollLeft = saved.pg * $('palette').clientWidth; }
    G.palPageSeen = palPageNow();
  }
  updateToolButtons(); updateCoinUI(); updateProgressBar();
  refreshLast(); drawMini(performance.now(), true);
  needRender = true;
  G.openedAt = Date.now();
  Analytics.track('level_start', { id: level.id, pct: G.filledCount / G.totalCells, tier: tierNo(level) });
  if (G.filledCount > 0 && !G.done) Analytics.track('resume', { pct: Math.round((G.filledCount / G.totalCells) * 100), days_since: 0, source: 'reopen' });
  FTUE.start();
  applyGameClasses();
}

function updateProgressBar() {
  $('lvlProgress').firstElementChild.style.width =
    G.totalCells ? `${(G.filledCount / G.totalCells) * 100}%` : '0%';
  $('gMeta').textContent = G.totalCells ? `${tierName(G.level)} · ${Math.floor((G.filledCount / G.totalCells) * 100)}%` : '';
  updateBoardLabel();
}
// S12 (docs DESIGN 14): the board and the tiles have names for a screen reader. The board's label changes on a colour change and every 5%.
function updateBoardLabel(force) {
  if (!G.level || !G.totalCells) return;
  const pct = Math.floor((G.filledCount / G.totalCells) * 100), bucket = Math.floor(pct / 5), key = G.level.id + ':' + bucket + ':' + G.selected;
  if (!force && key === G._boardLabelKey) return;
  G._boardLabelKey = key;
  $('board').setAttribute('role', 'img');
  $('board').setAttribute('aria-label', tr('{name}, {n}% painted', { name: G.level.name, n: bucket * 5 }) + (G.selected ? ', ' + tr('colour {n} selected', { n: G.selected }) : ''));
}
function tileLabel(b, n) {
  const p = G.level && G.level.palette[n - 1]; if (!p) return;
  const left = p.count - G.perColor[n];
  b.setAttribute('aria-label', left <= 0 ? tr('Colour {n}, done', { n }) : tr('Colour {n}, {left} left', { n, left: locNum(left) }) + (G.selected === n ? ', ' + tr('selected') : ''));
}

// The renderer for the open painting: chunked 32x32-cell tiles, one far canvas, an area index.
// No full-size layers: memory does not grow with the board (Engine.Board, docs/painting_v2/DESIGN.md 13).
function buildBoard() {
  const { width: W, height: H, palette } = G.level;
  if (G.level.art) loadLevelArt(G.level);
  G.board = new Engine.Board({
    W, H, cells: G.cells, mask: G.filled, palette, makeCanvas,
    art: artStyle() === 'painting' ? artReady() : null,
  });
  if (document.fonts && document.fonts.load) {
    document.fonts.load('700 20px Figtree').then(() => { if (G.board) { G.board.dropAtlases(); needRender = true; } }).catch(() => {});
  }
}

// ---- reveal styles: 'painting' uncovers the true source artwork;
// ---- 'shimmer' uncovers flat quantized color dressed in glitter
const artImages = new Map();   // level.id → Image (or null after load error)
function loadLevelArt(level) {
  if (!level.art || artImages.has(level.id)) return;
  const img = new Image();
  if (level.remote) img.crossOrigin = 'anonymous';
  img.onload = () => {
    Telemetry.artLoaded(level, true);
    if (G.level && G.level.id === level.id) applyRevealStyle();
    // upgrade any waiting promo thumbs IN PLACE — no gallery rebuild, so
    // the hero carousel never resets mid-animation
    document.querySelectorAll(`canvas[data-art-pending="${level.id}"]`)
      .forEach((cv) => drawPromoThumb(cv, level));
  };
  img.onerror = () => { artImages.set(level.id, null); Telemetry.artLoaded(level, false); };   // shimmer fallback
  img.src = level.art;
  artImages.set(level.id, img);
}

// Promo surfaces (hero carousel, category circles, finished cards, win
// panel) show the REAL painting when the reveal style is 'painting' — the
// artwork is the product for this audience. Unfinished shelf cards keep the
// quantized B&W progress-map mechanic ("my color spreads over the photo").
// `size` = backing-store width for surfaces drawn large (hero banner, full-screen
// view, share image): the 360 default is only crisp up to ~130 css px on a 2.75x phone.
// Remembered on the canvas so the late-art upgrade redraws at the same size.
function drawPromoThumb(cv, level, size) {
  if (size) cv.dataset.artSize = size;
  if (profile.settings.revealStyle === 'painting' && level.art) {
    const img = artImages.get(level.id);
    if (img && img.complete && img.naturalWidth) {
      const S = Math.min(+cv.dataset.artSize || 360, img.naturalWidth);   // never upscale past the source
      cv.width = S;
      cv.height = Math.max(1, Math.round(S * level.height / level.width));
      const c = cv.getContext('2d');
      c.imageSmoothingEnabled = true;
      c.imageSmoothingQuality = 'high';
      c.drawImage(img, 0, 0, cv.width, cv.height);
      cv.style.imageRendering = 'auto'; // override the pixelated thumb CSS
      delete cv.dataset.artPending;
      return;
    }
    cv.dataset.artPending = level.id;   // loadLevelArt upgrades it in place
    loadLevelArt(level);
  }
  drawThumb(cv, level, true);           // quantized fallback / shimmer style
}
function artReady() {
  const img = G.level && artImages.get(G.level.id);
  return (img && img.complete && img.naturalWidth) ? img : null;
}
function artStyle() {
  return profile.settings.revealStyle === 'painting' && artReady()
    ? 'painting' : 'shimmer';
}

// the reveal style (true art or flat colour) changed, or the art finished loading
function applyRevealStyle() {
  if (!G.level || !G.board) return;
  G.board.setArt(artStyle() === 'painting' ? artReady() : null); needRender = true;
  needRender = true;
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

// ---------------------------------------------------------------- palette: square tiles in pages (docs 9)
function palLayout() { const small = innerHeight < 780; return { cols: 6, rows: small ? 1 : 2 }; }   // 6 tiles of 50 px fit a 360 px phone: a 6-colour lesson never pages
function activeColours() {
  const keep = profile.settings.keepDone;
  return G.level.palette.filter((p) => p.count && (keep || G.perColor[p.n] < p.count));
}
function makeTile(p) {
  const b = el('button', 'swatch');
  b.dataset.n = p.n;
  tileLabel(b, p.n);
  if (G.pat && G.pat[p.n]) b.classList.add('pat' + G.pat[p.n]);
  const core = el('div', 'core', String(p.n));
  core.style.background = p.hex;
  const ink = textColorOn(p.hex);
  b.style.color = core.style.color = ink;
  b.appendChild(core);
  const ring = el('div', 'ring');
  ring.style.setProperty('--rf', ink);
  ring.style.setProperty('--rt', ink === '#fff' ? 'rgba(255,255,255,.18)' : 'rgba(36,38,31,.18)');
  b.appendChild(ring);
  b.appendChild(el('span', 'left'));
  // a long press shows the exact count, with the locale's thousands separators
  let t = 0, shown = false;
  b.addEventListener('pointerdown', () => { shown = false; clearTimeout(t); t = setTimeout(() => { shown = true; showPalTip(b, p.n); }, 450); });
  const stop = () => { clearTimeout(t); if (shown) setTimeout(() => $('palTip').classList.remove('on'), 1400); };
  b.addEventListener('pointerup', stop); b.addEventListener('pointercancel', stop); b.addEventListener('pointerleave', () => clearTimeout(t));
  b.addEventListener('click', () => { if (shown) { shown = false; return; } Sound.ac(); selectColor(p.n); Sound.preview(p.n); });
  return b;
}
function showPalTip(b, n) {
  const left = G.level.palette[n - 1].count - G.perColor[n];
  const r = b.getBoundingClientRect(), tip = $('palTip');
  let loc; try { loc = window.LANG && window.LANG !== 'en' ? window.LANG : undefined; } catch { loc = undefined; }
  tip.textContent = tr('{n} to go', { n: left.toLocaleString(loc) });
  tip.style.left = Math.min(innerWidth - 60, Math.max(60, r.left + r.width / 2)) + 'px'; tip.style.top = (r.top - 8) + 'px';
  tip.classList.add('on'); Haptic.go(10);
}
function buildPalette(keepPage) {
  const pal = $('palette'), prev = pal.scrollLeft;
  pal.replaceChildren();
  if (!keepPage || !G.pat) G.pat = computePatterns(G.level);
  const L = palLayout(), per = L.cols * L.rows, list = activeColours();
  G.palPer = per; G.palPages = Math.max(1, Math.ceil(list.length / per));
  for (let k = 0; k < G.palPages; k++) {
    const pg = el('div', 'palpage'); pg.style.setProperty('--pcols', L.cols);
    for (const c of list.slice(k * per, (k + 1) * per)) pg.appendChild(makeTile(c));
    pal.appendChild(pg);
  }
  for (const c of list) updateSwatch(c.n);
  if (G.selected) { const t = document.querySelector(`.swatch[data-n="${G.selected}"]`); if (t) t.classList.add('sel'); }
  if (keepPage) pal.scrollLeft = Math.min(prev, Math.max(0, (G.palPages - 1) * pal.clientWidth));
  updatePalMeta();
}
function palPageNow() { const pal = $('palette'); return pal.clientWidth ? Math.round(pal.scrollLeft / pal.clientWidth) : 0; }
function updatePalMeta() {
  const dots = $('palDots'), n = G.palPages || 1;
  if (dots.childElementCount !== n) { dots.replaceChildren(); for (let k = 0; k < n; k++) dots.appendChild(el('i')); }
  const cur = palPageNow();
  [...dots.children].forEach((d, k) => d.classList.toggle('on', k === cur));
  dots.style.visibility = n > 1 ? 'visible' : 'hidden';
  const done = G.level.palette.filter((p) => p.count && G.perColor[p.n] >= p.count).length;
  $('palDone').textContent = done ? tr('{n} done', { n: done }) : '';
}
$('palette').addEventListener('scroll', () => {
  if (!G.level) return;
  const k = palPageNow();
  if (k !== G.palPageSeen) { G.palPageSeen = k; updatePalMeta(); Analytics.track('palette_page', { page: k, pages: G.palPages }); }
}, { passive: true });
function turnToColour(n) {
  const tiles = [...document.querySelectorAll('.swatch')], k = tiles.findIndex((t) => +t.dataset.n === n);
  if (k < 0) return;
  const pal = $('palette'), page = Math.floor(k / (G.palPer || 12));
  if (page !== palPageNow()) pal.scrollTo({ left: page * pal.clientWidth, behavior: REDUCED_MOTION ? 'auto' : 'smooth' });
}
function updateSwatch(n) {
  const b = document.querySelector(`.swatch[data-n="${n}"]`);
  if (!b || !G.level) return;
  const p = G.level.palette[n - 1];
  if (!p || !p.count) return;
  const have = G.perColor[n], left = p.count - have, done = left <= 0;
  if (left <= 20 || (left & 7) === 0) tileLabel(b, n);   // not on every cell of a big colour
  b.querySelector('.ring').style.setProperty('--pct', Math.round((have / p.count) * 100) + '%');
  const wasDone = b.classList.contains('done');
  b.classList.toggle('done', done);
  const core = b.querySelector('.core');
  if (done) { if (!core.querySelector('.ic')) core.replaceChildren(icon('check')); }
  else if (core.firstElementChild || core.textContent !== String(p.n)) core.textContent = p.n;
  const lb = b.querySelector('.left');
  if (lb) lb.textContent = !done && left <= 20 ? tr('{n} to go', { n: left }) : '';   // a number only when 20 or fewer remain
  b.classList.toggle('nocount', done || left > 20);
  if (done && !wasDone) {
    if (profile.settings.keepDone) { updatePalMeta(); return; }
    b.classList.add('leaving');
    setTimeout(() => { if (G.level) buildPalette(true); }, 340);   // the finished tile leaves and the rest close up
  }
}
function selectColor(n) {
  G.selected = n;
  if (G.board) G.board.setSelected(n);
  needRender = true;
  document.querySelectorAll('.swatch').forEach((s) => { s.classList.toggle('sel', +s.dataset.n === n); tileLabel(s, +s.dataset.n); });
  updateBoardLabel();
  turnToColour(n);
  if (G.level) { refreshLast(); drawMini(performance.now(), true); }
}
function visibleRange() {
  const { width: W, height: H } = G.level, px = CP * G.zoom;
  return { x0: Math.max(0, Math.floor(-G.panX / px)), y0: Math.max(0, Math.floor(-G.panY / px)),
    x1: Math.min(W - 1, Math.floor((vw - G.panX) / px)), y1: Math.min(H - 1, Math.floor((vh - G.panY) / px)) };
}
// next colour: the unfinished colour with most unpainted cells in the window right now, else the lowest number
function autoSelectColor(initial) {
  const pal = G.level.palette, un = pal.filter((p) => p.count && G.perColor[p.n] < p.count);
  if (!un.length) return false;
  let pick = un[0].n;
  if (!initial && G.board) {
    const v = visibleRange(), W = G.level.width, cnt = new Int32Array(pal.length + 1);
    for (let y = v.y0; y <= v.y1; y++) for (let x = v.x0; x <= v.x1; x++) { const i = y * W + x, c = G.cells[i]; if (c && !G.filled[i]) cnt[c]++; }
    let bc = 0; for (const p of un) if (cnt[p.n] > bc) { bc = cnt[p.n]; pick = p.n; }
  }
  selectColor(pick);
  return true;
}
// a wrong number never buzzes or flashes red: the cell nudges, the colour's own tile bobs once
function wrongTap(i) {
  const n = G.cells[i];
  G.fx.push({ kind: 'nudge', i, t0: performance.now() });
  const t = document.querySelector(`.swatch[data-n="${n}"]`);
  if (t) { t.classList.remove('bob'); void t.offsetWidth; t.classList.add('bob'); setTimeout(() => t.classList.remove('bob'), 520); }
  else { const d = $('palDots'); d.classList.remove('pulse'); void d.offsetWidth; d.classList.add('pulse'); }
  if ((G.wrongN = (G.wrongN || 0) + 1) <= 20) Analytics.track('wrong_tap', { cell_px: Math.round(G.zoom * CP), n_in_painting: G.wrongN });
  needRender = true;
}

// ---------------------------------------------------------------- fill / erase
function fillCell(i, opts = {}) {
  if (i < 0 || i >= G.cells.length || G.filled[i] || !G.cells[i]) return false;
  G.filled[i] = 1;
  G.filledList.push(i);
  G.filledCount++;
  const n = G.cells[i];
  G.perColor[n]++;
  Telemetry.per && Telemetry.per.cells++;
  Telemetry.onFill();
  G.board.fill(i);
  const nowT = performance.now();
  if (opts.drag) { G.fx.push({ kind: 'sheen', i, t0: nowT }); Haptic.tick(4, 70); }
  else G.fx.push({ kind: 'pop', i, t0: nowT + (opts.delay || 0) });
  if (G.fx.length > 80) G.fx.splice(0, G.fx.length - 80);
  const ai = G.board.areas.areaOf[i];
  if (ai >= 0 && G.board.areaLeft[ai] === 0 && G.board.areas.size[ai] >= 4 && !opts.batch) {   // a connected patch is finished
    G.fx.push({ kind: 'areaSweep', a: ai, t0: nowT });
    if (nowT - (G.lastSweepAt || 0) > 250) { G.lastSweepAt = nowT; if (!opts.quiet) Sound.sweep(); }
    Haptic.go(10);
  }
  if (n === G.selected) refreshLast();
  needRender = true;
  if (!opts.quiet) Sound.tick(n);
  if (!profile.firstFillAt) {      // activation: the very first cell ever painted
    profile.firstFillAt = Date.now();
    Analytics.track('first_fill', { id: G.level && G.level.id });
  }
  if (!opts.batch) {   // flood fills batch the UI refresh (rippleFill)
    updateSwatch(n);
    updateProgressBar();
    FTUE.onFill();
  }
  if (G.perColor[n] >= G.level.palette[n - 1].count && !opts.suppressAdvance) {
    Sound.colorDone(); Haptic.go(15);
    G.fx.push({ kind: 'colourSweep', t0: nowT });
    G.colourN = (G.colourN || 0) + 1;
    Analytics.track('colour_done', { n, order: G.colourN, s: Math.round((Date.now() - (G.openedAt || Date.now())) / 1000) });
    if (!autoSelectColor(false)) onLevelComplete();
    else if (G.colourN <= 3) coach(tr('Next: the {n}s', { n: G.selected }), 2000);
  } else if (G.filledCount >= G.totalCells) {
    onLevelComplete();
  }
  saveSoon();
  return true;
}
function eraseCell(i) {
  if (i < 0 || i >= G.cells.length || !G.filled[i]) return false;
  G.filled[i] = 0;
  const li = G.filledList.indexOf(i);
  if (li >= 0) { G.filledList.splice(li, 1); if (li < G.synthN) G.synthN--; }
  G.filledCount--;
  const n = G.cells[i];
  G.perColor[n]--;
  G.board.erase(i);
  needRender = true;
  updateSwatch(n);
  updateProgressBar();
  saveSoon();
  return true;
}

// ---------------------------------------------------------------- FTUE
// First-time tutorial: hand points at a real paintable cell, hints advance
// on fill milestones (tap → drag → pinch), then never shows again.
const FTUE = {
  active: false, step: 0, fills: 0, frame: 0,
  start() {
    if (profile.ftueDone || G.done || G.filledCount > 0 || !isLesson(G.level)) return;
    this.active = true; this.step = 1; this.fills = 0;
    $('ftue').classList.add('on');
    $('game').classList.add('ftue-on');       // tools + zoom buttons hide while the first cells are learned
    $('ftueHand').style.display = '';
    this.say(tr('Tap a {n}', { n: G.selected }));
    this.lastFillAt = performance.now(); this.demo = 0; Analytics.track('teach_step', { step: 'tap' });
    Analytics.track('ftue_start', {});
  },
  say(msg) {
    const m = $('ftueMsg');
    m.textContent = msg;
    m.style.bottom = '14px';   // the lowest line of the board window; the tray is outside it
  },
  onFill() {
    if (!this.active) return;
    this.fills++;
    if (this.step === 1 && this.fills >= 3) {
      this.step = 2;
      this.say(tr('Now slide across')); Analytics.track('teach_step', { step: 'slide' });
    } else if (this.step === 2 && this.fills >= 12) {
      this.step = 3;
      $('ftueHand').style.display = 'none';
      this.end();
    }
    this.lastFillAt = performance.now();
  },
  end() {
    if (!this.active) return;
    this.active = false;
    $('ftue').classList.remove('on');
    $('game').classList.remove('ftue-on');
    profile.ftueDone = true;
    saveSoon();
    Analytics.track('teach_done', { fills: this.fills, ms: Math.round(performance.now() - (G.firstTapAt || performance.now())) });
  },
  // called from the render loop: keep the hand over a real target cell
  positionHand() {
    if (!this.active || this.step >= 3 || (++this.frame % 20)) return;
    if (this.demo < 3 && performance.now() - this.lastFillAt > 6000 && !gesture) { this.demo++; this.lastFillAt = performance.now(); Analytics.track('teach_demo', { n: this.demo }); const d = G.board && (() => { let b = -1; for (let i = 0; i < G.cells.length; i++) if (G.cells[i] === G.selected && !G.filled[i]) { b = i; break; } return b; })(); if (d >= 0) fillCell(d, { touch: true }); }
    const W = G.level.width;
    const cx = (vw / 2 - G.panX) / G.zoom / CP, cy = (vh / 2 - G.panY) / G.zoom / CP;
    let best = -1, bestD = Infinity;
    for (let i = 0; i < G.cells.length; i++) {
      if (G.cells[i] !== G.selected || G.filled[i]) continue;
      const d = Math.hypot(i % W - cx, ((i / W) | 0) - cy);
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best < 0) return;
    const sx = ((best % W) + 0.5) * CP * G.zoom + G.panX;
    const sy = (((best / W) | 0) + 0.5) * CP * G.zoom + G.panY;
    const hand = $('ftueHand');
    hand.style.left = clamp(sx, 20, vw - 40) + 'px';
    hand.style.top = clamp(sy, vh * 0.2, vh * 0.72) + 'px';
  },
};

function floodFill(start) {
  const { width: W, height: H } = G.level;
  const n = G.cells[start];
  if (!n || G.filled[start]) return 0;
  const seen = new Uint8Array(G.cells.length);
  const stack = [start];
  const hits = [];
  while (stack.length) {
    const i = stack.pop();
    if (seen[i] || G.cells[i] !== n || G.filled[i]) continue;
    seen[i] = 1; hits.push(i);
    const x = i % W, y = (i / W) | 0;
    if (x > 0) stack.push(i - 1);
    if (x < W - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - W);
    if (y < H - 1) stack.push(i + W);
  }
  rippleFill(hits, start);
  return hits.length;
}
function rippleFill(indices, origin) {
  const W = G.level.width;
  const ox = origin % W, oy = (origin / W) | 0;
  indices.sort((a, b) =>
    (Math.hypot(a % W - ox, ((a / W) | 0) - oy)) - (Math.hypot(b % W - ox, ((b / W) | 0) - oy)));
  if (!Sound.sweep()) Sound.whoosh();
  indices.forEach((i, k) => fillCell(i, {
    quiet: true, batch: true, delay: Math.min(k * 9, 600),
    suppressAdvance: k < indices.length - 1,
  }));
  // one UI refresh for the whole flood instead of N
  for (const p of G.level.palette) updateSwatch(p.n);
  updateProgressBar();
  FTUE.onFill();
}

// ---------------------------------------------------------------- tools
function updateToolButtons() {
  const b = profile.boosters, ic = profile.imagesCompleted;
  // owning one (e.g. from a rewarded video) unlocks the tool early
  const cfg = [
    ['btnBucket', 'bucket', true],
    ['btnHint', 'hint', true],
    ['btnBomb', 'bomb', ic >= UNLOCKS.bomb || b.bomb > 0],
    ['btnBrush', 'brush', ic >= UNLOCKS.brush || b.brush > 0],
  ];
  for (const [id, key, unlocked] of cfg) {
    const btn = $(id);
    const badge = btn.querySelector('.badge, .lock');
    if (!unlocked) {
      badge.className = 'lock'; badge.replaceChildren(icon('lock-simple-fill'));
      btn.classList.add('dim');
    } else {
      badge.className = 'badge'; badge.textContent = b[key];
      btn.classList.toggle('dim', b[key] === 0);
    }
    btn.classList.toggle('armed', G.armed === key);
  }
  $('btnEraser').classList.toggle('armed', G.armed === 'eraser');
  const gate = ic >= 1 || b.bucket > 3 || b.hint > 3 || (G.level && G.level.cat !== 'starter') || profile.openedIds.length > 3;   // painting 3 and on
  $('btnBucket').style.display = $('btnHint').style.display = gate ? '' : 'none';
  $('btnMore').style.display = (gate || b.bomb > 0 || b.brush > 0) ? '' : 'none';
  $('btnMore').classList.toggle('armed', G.armed === 'bomb' || G.armed === 'brush' || G.armed === 'eraser');
}
function armTool(key) {
  const ic = profile.imagesCompleted;
  if (key === 'bomb' && ic < UNLOCKS.bomb && profile.boosters.bomb === 0) {
    toast(tr('Paint {n} more picture(s) to unlock THE BOMB, or grab one with a video', { n: UNLOCKS.bomb - ic }));
    openStore(); return;
  }
  if (key === 'brush' && ic < UNLOCKS.brush && profile.boosters.brush === 0) {
    toast(tr('Paint {n} more picture(s) to unlock the Brush, or grab one with a video', { n: UNLOCKS.brush - ic }));
    openStore(); return;
  }
  if (key !== 'eraser' && profile.boosters[key] === 0) { openStore(); return; }
  G.armed = G.armed === key ? null : key;
  if (G.armed === 'hint') { useHint(); G.armed = null; }
  updateToolButtons();
  const ARM_COACH = { bucket: 'Tap an area to fill it', bomb: 'Tap to clear a circle of cells', brush: 'Drag to paint any colour', eraser: 'Tap cells to take the paint off' };
  if (G.armed && ARM_COACH[G.armed]) coach(tr(ARM_COACH[G.armed]), 0, () => { G.armed = null; updateToolButtons(); coach(''); });
  else if (!G.armed) coach('');
}
function useHint() {
  if (profile.boosters.hint <= 0) { openStore(); return; }
  const { width: W } = G.level;
  // nearest unfilled cell of the selected color to the viewport center
  const cx = (vw / 2 - G.panX) / G.zoom / CP, cy = (vh / 2 - G.panY) / G.zoom / CP;
  let best = -1, bestD = Infinity;
  for (let i = 0; i < G.cells.length; i++) {
    if (G.cells[i] !== G.selected || G.filled[i]) continue;
    const d = Math.hypot(i % W - cx, ((i / W) | 0) - cy);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best < 0) return;
  profile.boosters.hint--;
  Analytics.track('booster_used', { kind: 'hint' });
  updateToolButtons(); saveSoon();
  const bx = (best % W + 0.5) * CP, by = (((best / W) | 0) + 0.5) * CP;
  const z = Math.max(G.zoom, 26 / CP);
  flyCamera(z, vw / 2 - bx * z, vh * 0.42 - by * z, 500, () => {
    G.fx.push({ kind: 'pulse', i: best, t0: performance.now() });
    setTimeout(() => fillCell(best), 250);
  });
}
function useBucketAt(i) {
  if (!G.cells[i] || G.filled[i]) { toast('Tap a numbered cell to fill its region'); return; }
  profile.boosters.bucket--;
  Analytics.track('booster_used', { kind: 'bucket' });
  G.armed = null;
  floodFill(i);
  updateToolButtons(); saveSoon();
}
function useBombAt(i) {
  const { width: W, height: H } = G.level;
  const bx = i % W, by = (i / W) | 0, R = 4;
  const hits = [];
  for (let y = Math.max(0, by - R); y <= Math.min(H - 1, by + R); y++)
    for (let x = Math.max(0, bx - R); x <= Math.min(W - 1, bx + R); x++) {
      const j = y * W + x;
      if (G.cells[j] && !G.filled[j] && Math.hypot(x - bx, y - by) <= R + 0.4) hits.push(j);
    }
  if (!hits.length) return;
  profile.boosters.bomb--;
  Analytics.track('booster_used', { kind: 'bomb' });
  G.armed = null;
  Sound.drop(90, { gain: 0.2, dur: 0.4 });
  rippleFill(hits, i);
  updateToolButtons(); saveSoon();
}

// ---------------------------------------------------------------- camera
function clampCamera(loose) {
  G.zoom = clamp(G.zoom, G.minZoom, G.maxZoom);
  const c = clampPan(G.zoom, G.panX, G.panY, loose);
  G.panX = c.x; G.panY = c.y;
}
function flyCamera(z, px, py, dur, cb, io) {
  G.camAnim = {
    t0: performance.now(), dur,
    from: { z: G.zoom, x: G.panX, y: G.panY },
    to: { z, x: px, y: py }, cb, io,
  };
}
function stepCamera(now) {
  const a = G.camAnim;
  if (!a) return;
  const k = (a.io ? easeIO : ease)(clamp((now - a.t0) / a.dur, 0, 1));
  G.zoom = a.from.z + (a.to.z - a.from.z) * k;
  G.panX = a.from.x + (a.to.x - a.from.x) * k;
  G.panY = a.from.y + (a.to.y - a.from.y) * k;
  needRender = true;
  if (now - a.t0 >= a.dur) { G.camAnim = null; a.cb && a.cb(); }
}

// ================================================================ Painting v2 (build 19)
// docs/painting_v2/DESIGN.md: the board is a window, zoom stops, the dive, the glass, the mini
// picture, Find, rings, palette pages. Everything here is free: no booster, coin or ad is touched.
const easeIO = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const msFor = (ms) => (REDUCED_MOTION ? 120 : ms);
const DIVE_MS = 450;
const paintPx = () => (profile.settings.bigNumbers ? 28 : 24);
const fitPx = () => G.fitZ * CP;
const bpt = (e) => ({ x: e.clientX - boardRect.left, y: e.clientY - boardRect.top });

// zoom stops in px per cell, ascending: Picture (fitted), 8, 16, Paint, 40. A stop at or below the fitted size is skipped.
function stopList() {
  const out = [fitPx()];
  for (const s of [8, 16, paintPx(), 40]) if (s > out[out.length - 1] * 1.15) out.push(s);
  return out;
}
function stopIndexAt(z) {
  const px = z * CP, st = stopList();
  let k = 0; for (let i = 0; i < st.length; i++) if (px >= st[i] * 0.94) k = i;
  return k;
}
const REST_MARGIN = 24, BAND = 24;   // B6: at rest the board's edge may sit 24 px inside the window; a finger may pull a further 24 px (rubber band)
function clampPan(z, x, y, loose) {
  const { width: W, height: H } = G.level;
  const aw = W * CP * z, ah = H * CP * z, m = REST_MARGIN, b = loose ? BAND : 0;
  return {
    x: aw <= vw - 15.9 ? (vw - aw) / 2 : clamp(x, vw - m - b - aw, m + b),
    y: ah <= vh - 15.9 ? (vh - ah) / 2 : clamp(y, vh - m - b - ah, m + b),
  };
}
function settleCamera(dur) {   // ease the board back inside the rest limit after a finger let go past it
  if (!G.level) return false;
  const c = clampPan(G.zoom, G.panX, G.panY);
  if (Math.abs(c.x - G.panX) < 0.5 && Math.abs(c.y - G.panY) < 0.5) return false;
  flyCamera(G.zoom, c.x, c.y, REDUCED_MOTION ? 60 : (dur || 160), null, false);
  return true;
}
function camFor(px, cx, cy) {       // zoom px per cell with world-cell point (cx, cy) at the window centre
  const z = Math.max(G.minZoom, Math.min(G.maxZoom, px / CP));
  const c = clampPan(z, vw / 2 - cx * CP * z, vh / 2 - cy * CP * z);
  return { z, x: c.x, y: c.y };
}
function flyToCell(i, px, dur, cb) {
  const W = G.level.width, c = camFor(px, (i % W) + 0.5, ((i / W) | 0) + 0.5);
  flyCamera(c.z, c.x, c.y, dur, cb, true);
}
function flyToPicture(dur) {
  const c = camFor(fitPx(), G.level.width / 2, G.level.height / 2);
  flyCamera(c.z, c.x, c.y, dur == null ? msFor(DIVE_MS) : dur, null, true);
}
const viewCentreCells = () => ({ x: (vw / 2 - G.panX) / G.zoom / CP, y: (vh / 2 - G.panY) / G.zoom / CP });

// ---- the area index drives Find, the edge arrow and the dive
function nearestGroups(n, cx, cy) {
  const A = G.board.areas, L = G.board.areaLeft, out = [];
  for (const a of A.byColor[n] || []) {
    if (L[a] <= 0) continue;
    const x0 = A.bbox[a * 4], y0 = A.bbox[a * 4 + 1], x1 = A.bbox[a * 4 + 2], y1 = A.bbox[a * 4 + 3];
    out.push({ a, left: L[a], d: Math.hypot(Math.max(x0 - cx, 0, cx - x1), Math.max(y0 - cy, 0, cy - y1)) });
  }
  return out.sort((p, q) => p.d - q.d);
}
function areaTargetCell(a, cx, cy) {   // an unpainted cell of area a nearest (cx, cy) in cells
  const W = G.level.width, A = G.board.areas, b = A.bbox;
  let best = -1, bd = Infinity;
  for (let y = b[a * 4 + 1]; y <= b[a * 4 + 3]; y++) for (let x = b[a * 4]; x <= b[a * 4 + 2]; x++) {
    const i = y * W + x;
    if (A.areaOf[i] !== a || G.filled[i]) continue;
    const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}
function largestGroup(n) {
  const L = G.board.areaLeft; let best = -1, bl = 0;
  for (const a of G.board.areas.byColor[n] || []) if (L[a] > bl) { bl = L[a]; best = a; }
  return best;
}
function diveDefault(dur) {   // dive to the largest unpainted area of the selected colour
  if (!G.level || G.done) return;
  const a = largestGroup(G.selected); if (a < 0) return;
  const A = G.board.areas, W = G.level.width;
  const i = areaTargetCell(a, (A.bbox[a * 4] + A.bbox[a * 4 + 2]) / 2, (A.bbox[a * 4 + 1] + A.bbox[a * 4 + 3]) / 2);
  if (i >= 0) flyToCell(i, paintPx(), dur == null ? msFor(DIVE_MS) : dur);
  G.diveIdleAt = 0; G.open = null; G.frameA = -1;
}
function diveAt(sx, sy) {     // the double tap: dive around the tapped point
  const W = G.level.width, H = G.level.height;
  const wx = clamp((sx - G.panX) / G.zoom / CP, 0, W - 1), wy = clamp((sy - G.panY) / G.zoom / CP, 0, H - 1);
  const c = camFor(paintPx(), wx, wy);
  flyCamera(c.z, c.x, c.y, msFor(DIVE_MS), null, true);
  G.diveIdleAt = 0; G.open = null;
  Analytics.track('dbl_tap', { to: 'paint' });
}
function useFind() {   // free, unlimited: fly to the nearest group of the colour, then the next nearest on each press
  if (!G.level || G.done || G.inputLocked) return;
  const now = performance.now();
  if (!G.findList || now - (G.findAt || 0) > 6000 || G.findSel !== G.selected) {
    const c = viewCentreCells();
    G.findList = nearestGroups(G.selected, c.x, c.y).map((g) => g.a); G.findIdx = -1;
  }
  const live = G.findList.filter((a) => G.board.areaLeft[a] > 0);
  if (!live.length) return;
  G.findList = live; G.findIdx = (G.findIdx + 1) % live.length; G.findAt = now; G.findSel = G.selected;
  const c = viewCentreCells(), i = areaTargetCell(live[G.findIdx], c.x, c.y);
  if (i < 0) return;
  const W = G.level.width, cur = G.zoom * CP, tpx = Math.max(cur >= paintPx() ? cur : paintPx(), paintPx());
  const dist = Math.hypot(((i % W) - c.x) * cur, (((i / W) | 0) - c.y) * cur);
  flyToCell(i, tpx, msFor(Math.min(700, 350 + 0.25 * dist)), () => { G.fx.push({ kind: 'pulse', i, t0: performance.now() }); needRender = true; });
  G.diveIdleAt = 0; G.open = null;
  Analytics.track('find_used', { left: G.totalCells - G.filledCount, groups_cycled: G.findIdx });
}

// ---- haptics: the Capacitor plugin when present (short buzzes do not fire on some Android motors), vibrate otherwise
const Haptic = {
  go(ms) {
    if (!profile.settings.haptics) return;
    try {
      const h = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
      if (h && h.impact) { h.impact({ style: ms >= 10 ? 'MEDIUM' : 'LIGHT' }); return; }
      if (navigator.vibrate) navigator.vibrate(ms);
    } catch { /* optional */ }
  },
  _t: 0,
  tick(ms, minGap) { const n = performance.now(); if (n - this._t < (minGap || 70)) return; this._t = n; this.go(ms); },
};

// ---- last cells: with 8 or fewer left every one of them rings itself
function refreshLast() {
  G.lastCells = null;
  const n = G.selected, p = G.level && G.level.palette[n - 1];
  if (!p) return;
  const left = p.count - G.perColor[n];
  if (left <= 0 || left > 8) return;
  const out = [];
  for (let i = 0; i < G.cells.length && out.length < 9; i++) if (G.cells[i] === n && !G.filled[i]) out.push(i);
  G.lastCells = out;
}
function drawRings(now) {
  if (!G.lastCells || !G.lastCells.length) return;
  const W = G.level.width, px = CP * G.zoom, pulse = REDUCED_MOTION ? 0 : ((now % 2000) / 2000);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const i of G.lastCells) {
    const cx = ((i % W) + 0.5) * px + G.panX, cy = (((i / W) | 0) + 0.5) * px + G.panY;
    if (cx < -30 || cy < -30 || cx > vw + 30 || cy > vh + 30) continue;
    const r = Math.max(px * 0.62, 9);
    ctx.lineWidth = 3; ctx.strokeStyle = '#6b8f71';
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.stroke();
    ctx.lineWidth = 2; ctx.strokeStyle = `rgba(107,143,113,${0.5 * (1 - pulse)})`;
    ctx.beginPath(); ctx.arc(cx, cy, r + 4 + pulse * 10, 0, 7); ctx.stroke();
  }
  ctx.setTransform(G.zoom * dpr, 0, 0, G.zoom * dpr, G.panX * dpr, G.panY * dpr);
  needRender = true;
}

// ---- the magnifying glass: hold anywhere, or the Glass button for the whole picture (docs 7.3)
function glassMode() { return profile.settings.glassMode || 'hold'; }
function openGlass(how, x, y) {
  if (glassMode() === 'off' && how === 'hold') return;
  if (G.zoom * CP >= 40 && how === 'hold') return;   // Close needs no lens
  if (!G.glass) { G.glassT0 = performance.now(); Analytics.track('glass_open', { how, cell_px: Math.round(G.zoom * CP) }); }
  G.glass = { x, y, how, painted: 0 };
  needRender = true;
}
function closeGlass() { G.glass = null; needRender = true; }
function glassCell() { return G.glass ? cellAt(G.glass.x, G.glass.y) : -1; }
function drawGlass(now) {
  const g = G.glass; if (!g) return;
  const i = cellAt(g.x, g.y); if (i < 0) return;
  const W = G.level.width, R = vw < 380 ? 60 : 70, cs = profile.settings.bigNumbers ? 44 : 40;
  let lx = g.x, ly = g.y - 118;
  const side = profile.settings.lefty ? -1 : 1;
  if (ly - R < 6) { ly = clamp(g.y - 20, R + 6, vh - R - 6); lx = g.x + side * (R + 48); if (lx > vw - R - 6 || lx < R + 6) lx = g.x - side * (R + 48); }
  lx = clamp(lx, R + 6, vw - R - 6); ly = clamp(ly, R + 6, vh - R - 6);
  const wcx = (g.x - G.panX) / G.zoom / CP, wcy = (g.y - G.panY) / G.zoom / CP;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.3)'; ctx.shadowBlur = 14; ctx.shadowOffsetY = 4;
  ctx.beginPath(); ctx.arc(lx, ly, R + 2, 0, 7); ctx.fillStyle = '#fff'; ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.beginPath(); ctx.arc(lx, ly, R, 0, 7); ctx.clip();
  ctx.fillStyle = '#fbfaf6'; ctx.fillRect(lx - R, ly - R, R * 2, R * 2);
  const H = G.level.height, rc = Math.ceil(R / cs) + 1;
  const cx0 = Math.floor(wcx) - rc, cx1 = Math.floor(wcx) + rc, cy0 = Math.floor(wcy) - rc, cy1 = Math.floor(wcy) + rc;
  for (let y = Math.max(0, cy0); y <= Math.min(H - 1, cy1); y++) for (let x = Math.max(0, cx0); x <= Math.min(W - 1, cx1); x++) {
    G.board.drawCell(ctx, y * W + x, lx + (x - wcx) * cs, ly + (y - wcy) * cs, cs, true, profile.settings.bigNumbers);
  }
  const fx = lx + (Math.floor(wcx) - wcx) * cs, fy = ly + (Math.floor(wcy) - wcy) * cs;
  ctx.lineWidth = 2.5; ctx.strokeStyle = '#2f2f33'; ctx.strokeRect(fx + 1, fy + 1, cs - 2, cs - 2);
  ctx.restore();
  ctx.beginPath(); ctx.arc(lx, ly, R, 0, 7); ctx.lineWidth = 5; ctx.strokeStyle = '#B08A4A'; ctx.stroke();
  ctx.beginPath(); ctx.arc(lx, ly, R - 6, Math.PI * 1.05, Math.PI * 1.4); ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.stroke();
  ctx.setTransform(G.zoom * dpr, 0, 0, G.zoom * dpr, G.panX * dpr, G.panY * dpr);
  needRender = true;
}
function setGlassTool(on) {
  if (!G.level || on === !!G.glassTool) return;
  G.glassTool = on;
  $('btnGlass').classList.toggle('on', on);
  if (on) {
    const c = viewCentreCells();
    G.glassBack = { x: c.x, y: c.y };
    const fp = fitPx(), tpx = fp >= 6 ? fp : 8;
    const cam = camFor(tpx, c.x, c.y);
    if (fp >= 6) flyToPicture(); else flyCamera(cam.z, cam.x, cam.y, msFor(DIVE_MS), null, true);
    coach(tr('Slide the glass, tap to paint'), 0);
    G.diveIdleAt = 0; G.open = null;
  } else {
    closeGlass(); coach('');
    const b = G.glassBack; if (b) { const c = camFor(paintPx(), b.x, b.y); flyCamera(c.z, c.x, c.y, msFor(DIVE_MS), null, true); }
  }
}

// ---- one-line coach pill inside the board window (the only text ever drawn over cells)
let coachTimer = 0;
function coach(msg, ms, onCancel, kind) {   // msg: a string or an array of lines; Cancel is its own chip on the right
  const c = $('coach'); clearTimeout(coachTimer);
  G.coachKind = kind || null;
  if (!msg) { c.classList.remove('on'); return; }
  const t = el('span', 'ctext');
  (Array.isArray(msg) ? msg : [msg]).forEach((ln) => t.appendChild(el('span', 'cline', ln)));
  c.replaceChildren(t);
  if (onCancel) { const b = el('button', 'cchip', tr('Cancel')); b.addEventListener('click', onCancel); c.appendChild(b); }
  c.classList.add('on');
  if (ms) coachTimer = setTimeout(() => { c.classList.remove('on'); G.coachKind = null; }, ms);
}

// ---- the mini picture in the header (docs 5.3): painted, where the colour remains, and where you are
const MINI = { last: 0, blocks: 24, mw: 0, mh: 0 };
function drawMini(now, force) {
  const cv = $('miniPic');
  if (!cv.offsetParent || !G.board) return;
  if (!force && now - MINI.last < 250) return;
  MINI.last = now;
  const c = cv.getContext('2d'), S = cv.width, { width: W, height: H } = G.level, sc = S / Math.max(W, H);
  const mw = W * sc, mh = H * sc, ox = (S - mw) / 2, oy = (S - mh) / 2;
  MINI.mw = mw; MINI.mh = mh; MINI.ox = ox; MINI.oy = oy;
  c.clearRect(0, 0, S, S);
  c.fillStyle = '#f4f2ec'; c.fillRect(0, 0, S, S);
  c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'medium';
  c.drawImage(G.board.far, 0, 0, G.board.far.width, G.board.far.height, ox, oy, mw, mh);
  // one dot per block where the selected colour remains (every cell when few are left)
  const n = G.selected, left = G.level.palette[n - 1] ? G.level.palette[n - 1].count - G.perColor[n] : 0;
  if (n && left > 0) {
    const B = MINI.blocks, bw = W / B, bh = H / B, hit = new Uint8Array(B * B);
    for (let i = 0; i < G.cells.length; i++) if (G.cells[i] === n && !G.filled[i]) hit[Math.min(B - 1, ((i / W / bh) | 0)) * B + Math.min(B - 1, (i % W / bw) | 0)] = 1;
    c.fillStyle = '#2f2f33';
    const r = left <= 8 ? 3 : 1.3;
    for (let k = 0; k < hit.length; k++) if (hit[k]) {
      const x = ox + ((k % B) + 0.5) * mw / B, y = oy + (((k / B) | 0) + 0.5) * mh / B;
      c.beginPath(); c.arc(x, y, r, 0, 7); c.fill();
    }
  }
  // the view frame: red with a white keyline, never smaller than 6 px
  const px = CP * G.zoom;
  let fx = ox + (-G.panX / px) * sc * CP / CP * 1, fy = oy + (-G.panY / px) * sc;
  let fw = (vw / px) * sc, fh = (vh / px) * sc;
  fx = ox + (-G.panX / px) * sc; fy = oy + (-G.panY / px) * sc;
  if (fw < 6) { fx -= (6 - fw) / 2; fw = 6; } if (fh < 6) { fy -= (6 - fh) / 2; fh = 6; }
  const x0 = Math.max(ox, fx), y0 = Math.max(oy, fy), x1 = Math.min(ox + mw, fx + fw), y1 = Math.min(oy + mh, fy + fh);
  if (x1 > x0 && y1 > y0 && (x1 - x0 < mw - 1 || y1 - y0 < mh - 1)) {
    c.lineWidth = 4; c.strokeStyle = '#fff'; c.strokeRect(x0, y0, x1 - x0, y1 - y0);
    c.lineWidth = 2; c.strokeStyle = '#d6453b'; c.strokeRect(x0, y0, x1 - x0, y1 - y0);
  }
}
function wireMini() {
  const cv = $('miniPic'); let drag = null, lastTap = 0;
  const toCell = (e) => {
    const r = cv.getBoundingClientRect(), S = cv.width, sc = S / Math.max(G.level.width, G.level.height);
    const k = S / r.width, mx = (e.clientX - r.left) * k, my = (e.clientY - r.top) * k;
    return { x: clamp((mx - MINI.ox) / sc, 0, G.level.width - 1), y: clamp((my - MINI.oy) / sc, 0, G.level.height - 1) };
  };
  cv.addEventListener('pointerdown', (e) => { if (!G.level) return; cv.setPointerCapture(e.pointerId); drag = { x0: e.clientX, y0: e.clientY, moved: false }; G.diveIdleAt = 0; G.open = null; });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > 4) drag.moved = true;
    if (drag.moved) { const p = toCell(e), c = camFor(G.zoom * CP, p.x, p.y); G.camAnim = null; G.zoom = c.z; G.panX = c.x; G.panY = c.y; needRender = true; drawMini(performance.now(), true); }
  });
  cv.addEventListener('pointerup', (e) => {
    if (!drag) return; const d = drag; drag = null;
    if (d.moved) return;
    const now = performance.now(), p = toCell(e);
    if (now - lastTap < 320) { const c = camFor(paintPx(), p.x, p.y); flyCamera(c.z, c.x, c.y, msFor(DIVE_MS), null, true); lastTap = 0; }
    else { flyToPicture(); lastTap = now; }
  });
  cv.addEventListener('pointercancel', () => { drag = null; });
}

// ---- colours that look alike: CIE Lab distance under 7 gets a quiet pattern (docs 9)
function labOf(hex) {
  const [r, g, b] = hexRGB(hex).map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047, y = r * 0.2126 + g * 0.7152 + b * 0.0722, z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
function computePatterns(level) {
  const P = level.palette, K = P.length, pat = new Array(K + 1).fill(0);
  if (profile.settings.patterns) { for (let n = 1; n <= K; n++) pat[n] = (n % 4) + 1; return pat; }
  const lab = P.map((p) => labOf(p.hex)), par = P.map((_, i) => i);
  const find = (i) => (par[i] === i ? i : (par[i] = find(par[i])));
  for (let i = 0; i < K; i++) for (let j = i + 1; j < K; j++) {
    const d = Math.hypot(lab[i][0] - lab[j][0], lab[i][1] - lab[j][1], lab[i][2] - lab[j][2]);
    if (d < 7) par[find(i)] = find(j);
  }
  for (const pr of level.sim || []) if (pr && pr.length === 2 && pr[0] >= 1 && pr[1] >= 1 && pr[0] <= K && pr[1] <= K) par[find(pr[0] - 1)] = find(pr[1] - 1);
  const groups = new Map();
  for (let i = 0; i < K; i++) { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); }
  for (const g of groups.values()) if (g.length > 1) g.forEach((i, k) => { pat[i + 1] = (k % 4) + 1; });
  return pat;
}

// ---------------------------------------------------------------- input
const pointers = new Map();
let gesture = null;   // {mode:'pending'|'pan'|'paint'|'pinch'|'erase'|'brush'|'glass', ...}
let lastTapAt = 0, lastTapPos = null;

function cellAt(sx, sy) {
  const wx = (sx - G.panX) / G.zoom / CP, wy = (sy - G.panY) / G.zoom / CP;
  const { width: W, height: H } = G.level;
  const x = Math.floor(wx), y = Math.floor(wy);
  if (x < 0 || y < 0 || x >= W || y >= H) return -1;
  return y * W + x;
}
// the unpainted cell of the selected colour at a screen point; reach > 0 forgives a near miss (docs 7.1):
// nearest lit centre within `reach` px
function litCellNear(sx, sy, reach) {
  const px = CP * G.zoom, { width: W, height: H } = G.level, sel = G.selected;
  const wx = (sx - G.panX) / px, wy = (sy - G.panY) / px, cx = Math.floor(wx), cy = Math.floor(wy);
  if (cx >= 0 && cy >= 0 && cx < W && cy < H) { const u = cy * W + cx; if (G.cells[u] === sel && !G.filled[u]) return u; }
  if (!reach) return -1;
  const r = Math.ceil(reach / px) + 1;
  let best = -1, bd = reach;
  for (let y = Math.max(0, cy - r); y <= Math.min(H - 1, cy + r); y++) for (let x = Math.max(0, cx - r); x <= Math.min(W - 1, cx + r); x++) {
    const i = y * W + x; if (G.cells[i] !== sel || G.filled[i]) continue;
    const d = Math.hypot((x + 0.5 - wx) * px, (y + 0.5 - wy) * px);
    if (d <= bd) { bd = d; best = i; }
  }
  return best;
}
const tapReach = () => Math.min(18, Math.max(0.75 * CP * G.zoom, 12));
const dragReach = () => Math.max(0.5 * CP * G.zoom, 9);
const canTouchPaint = () => G.armed === null && CP * G.zoom >= 14;

function armHold(g) {
  clearTimeout(g.holdT);
  if (glassMode() === 'off' || G.glassTool) return;
  g.holdT = setTimeout(() => {
    if (gesture !== g || pointers.size !== 1 || !(g.mode === 'pending' || g.mode === 'paint')) return;
    if (G.armed !== null || G.zoom * CP >= 40) return;
    g.mode = 'glass'; g.fromHold = true;
    openGlass('hold', g.lx, g.ly);
  }, 250);
}
function paintFromTouch(g) {
  if (gesture !== g || pointers.size !== 1 || g.mode === 'pinch' || g.lit == null) return;
  const i = g.lit;
  if (G.filled[i] || G.cells[i] !== G.selected) return;
  g.mode = 'paint'; g.painted = true; g.lastCell = i;
  fillCell(i, { touch: true });
  if (glassMode() === 'always' && G.zoom * CP < 40) openGlass('always', g.lx, g.ly);
}
function paintAlong(g, x, y) {   // drag paints lit cells only, along the path and within reach of it
  const dx = x - g.lx, dy = y - g.ly, n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 3)), reach = dragReach();
  for (let s = 1; s <= n; s++) {
    const sx = g.lx + dx * s / n, sy = g.ly + dy * s / n, i = litCellNear(sx, sy, reach);
    if (i >= 0) fillCell(i, { drag: true });
  }
  g.lx = x; g.ly = y;
}

board.addEventListener('pointerdown', (e) => {
  if (G.inputLocked) return;
  boardRect = board.getBoundingClientRect();
  board.setPointerCapture(e.pointerId);
  const p = bpt(e);
  pointers.set(e.pointerId, { x: p.x, y: p.y });
  Sound.ac();
  G.diveIdleAt = 0; G.open = null; G.fling = null; G.camAnim = null;
  if (pointers.size === 2) {
    if (gesture) { clearTimeout(gesture.holdT); clearTimeout(gesture.paintT); }
    closeGlass();
    const [p1, p2] = [...pointers.values()];
    gesture = {
      mode: 'pinch',
      baseDist: Math.hypot(p1.x - p2.x, p1.y - p2.y),
      baseZoom: G.zoom,
      baseMid: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
      basePan: { x: G.panX, y: G.panY },
      stop: stopIndexAt(G.zoom), zl: Math.log(G.zoom), zv: 0, zt: performance.now(),
    };
  } else if (pointers.size === 1) {
    const g = gesture = {
      mode: 'pending', id: e.pointerId, sx: p.x, sy: p.y, lx: p.x, ly: p.y, t0: performance.now(),
      lastCell: cellAt(p.x, p.y), painted: false, lit: null, vx: 0, vy: 0, mt: performance.now(),
    };
    G.lastPointer = p;
    if (G.glassTool && G.armed === null) { g.mode = 'glass'; openGlass('tool', p.x, p.y); return; }
    armHold(g);
    if (canTouchPaint()) {
      const i = litCellNear(p.x, p.y, tapReach());
      if (i >= 0) {
        g.lit = i;
        if (i !== cellAt(p.x, p.y) && Math.random() < 0.1) Analytics.track('near_miss', { cell_px: Math.round(G.zoom * CP) });
        g.paintT = setTimeout(() => paintFromTouch(g), 40);   // paint on touch; a second finger inside 40 ms makes it a pinch
      }
    }
  }
});

board.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId) || G.inputLocked) return;
  needRender = true;
  const pt = bpt(e), p = pointers.get(e.pointerId);
  p.x = pt.x; p.y = pt.y;
  G.lastPointer = pt;
  if (!gesture) return;
  const now = performance.now();

  if (gesture.mode === 'pinch' && pointers.size === 2) {
    const [p1, p2] = [...pointers.values()];
    const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);
    const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
    const z = clamp(gesture.baseZoom * (dist / gesture.baseDist), G.minZoom, G.maxZoom);
    const wx = (gesture.baseMid.x - gesture.basePan.x) / gesture.baseZoom;
    const wy = (gesture.baseMid.y - gesture.basePan.y) / gesture.baseZoom;
    const lz = Math.log(z), dt = Math.max(1, now - gesture.zt);
    gesture.zv = 0.7 * gesture.zv + 0.3 * ((lz - gesture.zl) / dt); gesture.zl = lz; gesture.zt = now;
    if (z !== G.zoom) G.pinchZoomT = now;   // S3: while the zoom is moving the board draws from held tiles
    G.zoom = z;
    G.panX = mid.x - wx * z;
    G.panY = mid.y - wy * z;
    clampCamera(true);
    const s = stopIndexAt(z);
    if (s !== gesture.stop) {      // a small tick as each zoom stop passes, higher going in, lower going out
      gesture.stop = s; Haptic.tick(4, 60); Sound.ac();
    }
    G.pinchMid = mid; drawMini(now);
    return;
  }

  const g = gesture;
  if (g.mode === 'pending') {
    const moved = Math.hypot(pt.x - g.sx, pt.y - g.sy);
    if (moved > 6) {
      clearTimeout(g.holdT);
      if (G.armed === 'eraser') g.mode = 'erase';
      else if (G.armed === 'brush' && profile.boosters.brush > 0) {
        profile.boosters.brush--; G.brushStroke = true; g.mode = 'brush';
        updateToolButtons(); saveSoon();
      } else if (g.lit != null && G.armed === null) {
        clearTimeout(g.paintT); paintFromTouch(g);
        if (g.mode !== 'paint') g.mode = 'paint';
      } else {
        g.mode = 'pan';
      }
      g.px = g.sx; g.py = g.sy;
    } else return;
  }

  if (g.mode === 'pan') {
    const dt = Math.max(1, now - g.mt);
    g.vx = 0.7 * g.vx + 0.3 * ((pt.x - g.px) / dt); g.vy = 0.7 * g.vy + 0.3 * ((pt.y - g.py) / dt); g.mt = now;
    G.panX += pt.x - g.px; G.panY += pt.y - g.py;
    g.px = pt.x; g.py = pt.y;
    clampCamera(true);
  } else if (g.mode === 'paint') {
    paintAlong(g, pt.x, pt.y);
    armHold(g);
    if (G.glass) { G.glass.x = pt.x; G.glass.y = pt.y; }
    G.edge = edgePush(pt);
  } else if (g.mode === 'glass') {
    if (G.glass) { G.glass.x = pt.x; G.glass.y = pt.y; }
    if (G.armed === null) paintAlong(g, pt.x, pt.y);
    G.edge = g.fromHold ? edgePush(pt) : null;
  } else if (g.mode === 'erase' || g.mode === 'brush') {
    const cur = cellAt(pt.x, pt.y);
    strokeCells(g.lastCell, cur, g.mode);
    g.lastCell = cur;
  }
});

function edgePush(pt) {   // a painting finger within 36 px of the window edge scrolls the board under it
  const m = 36, dx = pt.x < m ? 1 : pt.x > vw - m ? -1 : 0, dy = pt.y < m ? 1 : pt.y > vh - m ? -1 : 0;
  return dx || dy ? { dx, dy } : null;
}

function strokeCells(from, to, mode) {
  const { width: W } = G.level;
  const cellsOnLine = [];
  if (from < 0 && to < 0) return;
  if (from < 0) cellsOnLine.push(to);
  else if (to < 0 || from === to) cellsOnLine.push(from);
  else {
    let x0 = from % W, y0 = (from / W) | 0;
    const x1 = to % W, y1 = (to / W) | 0;
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      cellsOnLine.push(y0 * W + x0);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }
  for (const i of cellsOnLine) {
    if (i < 0) continue;
    if (mode === 'erase') eraseCell(i);
    else if (mode === 'brush') { if (G.cells[i] && !G.filled[i]) fillCell(i); }
    else if (G.cells[i] === G.selected && !G.filled[i]) fillCell(i);
  }
}

function snapZoom(z) {   // within 12% of a stop rests on it
  const px = z * CP;
  for (const s of stopList()) if (Math.abs(Math.log(px / s)) < Math.log(1.12)) return s / CP;
  return z;
}
function endPointer(e) {
  const wasPinch = gesture && gesture.mode === 'pinch';
  const g0 = gesture;
  pointers.delete(e.pointerId);
  if (wasPinch && pointers.size === 1) {
    const [rem] = [...pointers.values()];
    // release: within 12% of a stop it rests there and the momentum is dropped (S3); otherwise keep the pinch's
    // velocity for ~180 ms, then rest on a stop when near one. Either way the board settles inside the rest limit.
    let tz = G.zoom;
    const near = snapZoom(G.zoom);
    if (near !== G.zoom) tz = near;
    else if (!REDUCED_MOTION) tz = clamp(G.zoom * Math.exp(clamp(g0.zv, -0.004, 0.004) * 90), G.minZoom, G.maxZoom);
    const sz = snapZoom(tz);
    if (Math.abs(Math.log(sz / G.zoom)) > 0.002) {
      const m = G.pinchMid || { x: vw / 2, y: vh / 2 };
      const wx = (m.x - G.panX) / G.zoom, wy = (m.y - G.panY) / G.zoom;
      const c = clampPan(sz, m.x - wx * sz, m.y - wy * sz);
      flyCamera(sz, c.x, c.y, REDUCED_MOTION ? 60 : (sz === tz ? 180 : 160), null, true);
    } else settleCamera();
    gesture = { mode: 'pan', px: rem.x, py: rem.y, lastCell: -1, vx: 0, vy: 0, mt: performance.now(), lx: rem.x, ly: rem.y };
    return;
  }
  if (pointers.size > 0) return;
  const g = gesture; gesture = null;
  if (g) { clearTimeout(g.holdT); clearTimeout(g.paintT); }
  G.edge = null;
  const pt = bpt(e), now = performance.now();

  if (g && g.mode === 'glass') {
    if (G.armed === null && g.lit == null) { const i = litCellNear(pt.x, pt.y, 0); if (i >= 0) fillCell(i, { touch: true }); }
    if (G.glass) Analytics.track('glass_close', { how: G.glass.how, ms_open: Math.round(now - (G.glassT0 || now)) });
    closeGlass();
  } else if (g && g.mode === 'paint') {
    closeGlass();
  } else if (g && g.mode === 'pending' && !G.inputLocked) {
    if (g.lit != null && G.armed === null && !G.filled[g.lit] && G.cells[g.lit] === G.selected) {
      // B4: the touch found a lit cell in reach, so this is a paint even if the finger lifted before the 40 ms timer
      clearTimeout(g.paintT); fillCell(g.lit, { touch: true }); lastTapAt = 0;
    } else if (lastTapPos && now - lastTapAt < 300 && Math.hypot(pt.x - lastTapPos.x, pt.y - lastTapPos.y) < 30 && !(g.painted)) {
      lastTapAt = 0; handleDoubleTap(pt.x, pt.y);
    } else {
      lastTapAt = now; lastTapPos = pt;
      handleTap(g.lastCell, pt);
    }
  } else if (g && g.mode === 'pan') {
    if (!settleCamera() && !REDUCED_MOTION) {
      const sp = Math.hypot(g.vx || 0, g.vy || 0);
      if (sp > 0.35 && now - g.mt < 80) G.fling = { vx: g.vx * 1.6, vy: g.vy * 1.6 };
    }
  }
  if (g && g.mode === 'brush') G.brushStroke = false;
  if (!G.fling) G.diveIdleAt = G.open ? 0 : (G.zoom * CP < 14 && !G.glassTool ? performance.now() + 4000 : 0);
}
board.addEventListener('pointerup', endPointer);
board.addEventListener('pointercancel', endPointer);

board.addEventListener('wheel', (e) => {   // desktop testing convenience
  e.preventDefault();
  needRender = true;
  boardRect = board.getBoundingClientRect();
  const p = bpt(e);
  const z = clamp(G.zoom * (e.deltaY < 0 ? 1.12 : 0.89), G.minZoom, G.maxZoom);
  const wx = (p.x - G.panX) / G.zoom, wy = (p.y - G.panY) / G.zoom;
  G.zoom = z;
  G.panX = p.x - wx * z; G.panY = p.y - wy * z;
  clampCamera();
}, { passive: false });
document.addEventListener('gesturestart', (e) => e.preventDefault());

function handleDoubleTap(x, y) {
  if (G.armed !== null) return;
  if (G.zoom * CP >= paintPx() * 0.8) { flyToPicture(); Analytics.track('dbl_tap', { to: 'picture' }); }
  else diveAt(x, y);
}
function handleTap(i, pt) {
  const p = pt || G.lastPointer || { x: 0, y: 0 };
  if (G.wayfindHit && Math.abs(p.x - G.wayfindHit.x) <= G.wayfindHit.w / 2 + 6 && Math.abs(p.y - G.wayfindHit.y) <= G.wayfindHit.h / 2 + 6) {
    Analytics.track('arrow_used', { left: G.totalCells - G.filledCount });
    flyToCell(G.wayfindHit.i, Math.max(G.zoom * CP, paintPx()), msFor(Math.min(700, 350 + 0.25 * Math.hypot(G.wayfindHit.x - vw / 2, G.wayfindHit.y - vh / 2))));
    return;
  }
  if (G.frameBox && G.armed === null && G.zoom * CP < 14 &&
      p.x >= G.frameBox.x && p.x <= G.frameBox.x + G.frameBox.w && p.y >= G.frameBox.y && p.y <= G.frameBox.y + G.frameBox.h) { diveDefault(); return; }
  if (i < 0) return;
  if (G.armed === 'bucket') { useBucketAt(i); return; }
  if (G.armed === 'bomb') { useBombAt(i); return; }
  if (G.armed === 'eraser') { eraseCell(i); return; }
  if (G.armed === 'brush') {
    if (G.cells[i] && !G.filled[i] && profile.boosters.brush > 0) {
      profile.boosters.brush--; fillCell(i); updateToolButtons(); saveSoon();
    }
    return;
  }
  if (!G.cells[i] || G.filled[i]) return;
  if (G.cells[i] === G.selected) { if (G.zoom * CP >= 8) fillCell(i); }
  else if (G.zoom * CP >= 14) wrongTap(i);
}


// ================================================================ First session (docs/first_session/DESIGN.md)
const lessonLevel = () => LEVELS.find((l) => l.id === 'welcome_door');
const isLesson = (l) => !!(l && l.lesson);
function shouldWelcome() {
  return !!lessonLevel() && !profile.welcomeDone && !profile.imagesCompleted && !profile.openedIds.length &&
    !homeFocusId && !LEVELS.some((l) => levelProgressSummary(l).pct > 0);
}
// no ad strip before the first win (web placeholder and native banner alike)
function setLessonMode(on) {
  document.documentElement.classList.toggle('lesson', !!on);
  try {
    const P = IS_NATIVE && Ads._plugin;
    if (P) { if (on) P.hideBanner().catch(() => {}); else if (Ads.bannerOn) P.resumeBanner().catch(() => {}); }
  } catch { /* ads must never break the app */ }
}
function showWelcome() {
  if (!shouldWelcome()) return false;
  profile.firstOpenSeen = true;
  setLessonMode(true);
  showScreen('welcome');
  const t0 = performance.now();
  if (!profile.firstOpenAt) { profile.firstOpenAt = Date.now(); Analytics.track('first_open', { w: innerWidth, h: innerHeight }); }
  Analytics.track('first_screen_shown', { ms_since_launch: Math.round(t0) });
  $('wlStart').onclick = () => {
    Analytics.track('first_tap', { ms_since_shown: Math.round(performance.now() - t0) });
    G.firstTapAt = performance.now();
    openLevel(lessonLevel(), { noAd: true });
  };
  addEventListener('pagehide', () => { if ($('welcome').classList.contains('active')) Analytics.track('first_open_bounce', { ms: Math.round(performance.now() - t0) }); }, { once: true });
  return true;
}
// the win screen for the welcome painting: one main button, three more, tomorrow's painting with a bell
function setupLessonWin() {
  const p = $('winPanel');
  p.classList.add('lesson');
  p.querySelector('h2').textContent = tr('You painted this');
  p.querySelector('.about-p').textContent = tr('{name} is in your gallery', { name: G.level.name });
  const cot = LEVELS.find((l) => l.id === 'starter_cottage') || nextStarter();
  $('winPaint').querySelector('.wp-name').textContent = cot ? cot.name : '';
  $('winPaint').querySelector('.wp-sub').textContent = tr('The whole house this time');
  $('winPaint').querySelector('.wp-go').textContent = tr('Paint');
  $('winPaint').onclick = () => { if (cot) { Analytics.track('second_start', { id: cot.id, source: 'next', rank: 0, s_since_first_finish: Math.round((Date.now() - (G.finishedAt || Date.now())) / 1000) }); leaveWelcomeWin(() => openLevel(cot, { noAd: true })); } };
  const more = LEVELS.filter((l) => l.cat === 'starter' && l.id !== 'welcome_door' && (!cot || l.id !== cot.id)).slice(0, 3);
  const row = p.querySelector('.wm-row'); row.replaceChildren();
  for (const l of more) {
    const b = el('button'); b.setAttribute('aria-label', l.name);
    const im = el('img'); im.src = thumbOf(l); im.alt = ''; b.appendChild(im);
    b.onclick = () => { Analytics.track('second_start', { id: l.id, source: 'more', rank: more.indexOf(l) + 1, s_since_first_finish: Math.round((Date.now() - (G.finishedAt || Date.now())) / 1000) }); leaveWelcomeWin(() => openLevel(l, { noAd: true })); };
    row.appendChild(b);
  }
  const tm = LEVELS.find((l) => l.id === dailyLevelIdFor(Math.floor(Date.now() / 86400000) + 1));
  $('wtText').textContent = tm ? tr('Tomorrow: {name}', { name: tm.name }) + '. ' + tr('A new painting every day') : tr('A new painting every day');
  $('wtBell').hidden = !Notify.available();
  $('wtBell').onclick = () => { Analytics.track('notif_teaser_tap', {}); Analytics.track('notif_prime_shown', { source: 'bell' }); $('remindAsk').classList.add('open'); };
  Analytics.track('notif_teaser_shown', { id: tm && tm.id });
  Analytics.track('next_offer_shown', { next: cot && cot.id, more: more.map((l) => l.id) });
}
function leaveWelcomeWin(go) {
  leaveWinState();
  go();
}

// ---------------------------------------------------------------- completion
function leaveWinState() {
  // Rendering stops outside the game, so no animation or delayed panel work may survive an exit.
  _ceremonyDone = true;
  clearTimeout(G.ceremonyWd); G.ceremonyWd = 0;
  G.ceremonyTimers.forEach((timer) => clearTimeout(timer)); G.ceremonyTimers = [];
  clearTimeout(Review._winTimer); Review._winTimer = 0;
  G.shine = null;
  G.camAnim = null;
  if (G.replay) {
    G.replay = null;
    G.board.setMask(G.filled);
  }
  needRender = true;
  $('game').classList.remove('celebrating');
  $('winOverlay').classList.remove('open');
}
function onLevelComplete() {
  if (G.done) return;
  G.done = true;
  G.inputLocked = true;
  G.armed = null;
  _ceremonyDone = false;
  $('game').classList.add('celebrating');   // tools, palette and top bar fade out for the reveal
  FTUE.end();
  Analytics.track('level_complete', { id: G.level.id, cells: G.totalCells });
  G.finishedAt = Date.now();
  if (isLesson(G.level)) { profile.welcomeDone = true; profile.ftueDone = true; }
  else profile.imagesCompleted++;
  Analytics.track('first_finish', { id: G.level.id, s_since_first_tap: Math.round((performance.now() - (G.firstTapAt || performance.now())) / 1000),
    s_since_open: Math.round((Date.now() - (G.openedAt || Date.now())) / 1000), cells: G.totalCells, wrong_taps: G.wrongN || 0 });
  keepFinished(G.level.id);
  // Did this painting COMPLETE its shelf? Computed now (while this level's
  // progress record is being written) and shown after the win panel closes,
  // so the trophy never fights the win panel for attention.
  _pendingSetAward = checkSetComplete(G.level);
  profile.coins += COIN_REWARD;
  let msg = tr('+{n} earned', { n: COIN_REWARD });
  if (!isLesson(G.level) && profile.imagesCompleted === UNLOCKS.bomb) { profile.boosters.bomb += 2; msg += ' · Bomb unlocked!'; }
  if (!isLesson(G.level) && profile.imagesCompleted === UNLOCKS.brush) { profile.boosters.brush += 2; msg += ' · Brush unlocked!'; }
  $('winReward').replaceChildren(coinImg(), document.createTextNode(' ' + msg));
  updateCoinUI(); saveNow(true);

  const { width: W, height: H } = G.level;
  // fit the whole picture (full width minus 24 px) into the space ABOVE where the win panel will sit
  if (isLesson(G.level)) setupLessonWin();   // S10: the lesson's content decides the panel height, so build it before measuring
  const ov = $('winOverlay'); ov.style.visibility = 'hidden'; ov.style.display = 'flex';
  const panelH = $('winPanel').offsetHeight || vh * 0.36;   // measured for real (the overlay is display:none until the panel opens)
  ov.style.display = ''; ov.style.visibility = '';
  const availH = Math.max(vh * 0.4, vh - panelH - 12);
  const fitZ = Math.min((vw - 24) / (W * CP), (availH - 16) / (H * CP));
  flyCamera(fitZ, (vw - W * CP * fitZ) / 2, 8 + (availH - 16 - H * CP * fitZ) / 2, 700, () => {
    startReplay();
  });
  // end-to-end watchdog: camera fly + replay both ride rAF, which throttled
  // tabs suspend — whatever stalls, the panel must appear. B5: once only, and only for THIS painting.
  const lvWatch = G.level;
  clearTimeout(G.ceremonyWd);
  G.ceremonyWd = setTimeout(() => {
    G.ceremonyWd = 0;
    if (G.level !== lvWatch || !G.done || _ceremonyDone) return;
    if ($('winOverlay').classList.contains('open')) return;
    if (G.camAnim) { G.camAnim.cb = null; G.camAnim = null; }
    if (G.replay) { stepReplay(Infinity); return; }   // finishes → panel
    // replay never started: restore the full reveal and close out
    G.board.setMask(G.filled); needRender = true;
    finishCeremony();
  }, 6000);
}

// Ceremony act I: wipe the color and repaint it as a fast timelapse — the
// picture wakes from B&W to full sparkle in ~3 seconds, color by color.
function startReplay() {
  const order = [...G.filledList].sort((a, b) =>
    (G.cells[a] - G.cells[b]) || (a - b));
  G.replayMask = new Uint8Array(G.filled.length);      // the board shows this mask while the timelapse runs
  G.board.setMask(G.replayMask); needRender = true;
  G.replay = { queue: order, k: 0, perFrame: Math.max(4, Math.ceil(order.length / 170)) };
  needRender = true;
}
function stepReplay(count) {
  const r = G.replay;
  if (!r) return;
  const end = Math.min(r.queue.length, r.k + count);
  for (; r.k < end; r.k++) {
    const i = r.queue[r.k];
    G.replayMask[i] = 1; G.board.markPainted(i);
  }
  needRender = true;
  if (r.k >= r.queue.length) {
    G.replay = null;
    G.board.setMask(G.filled); needRender = true;
    finishCeremony();
  }
}
let _ceremonyDone = false;
function finishCeremony() {
  if (_ceremonyDone || !G.done || !$('game').classList.contains('active')) return;
  _ceremonyDone = true;
  clearTimeout(G.ceremonyWd); G.ceremonyWd = 0;
  G.shine = { t0: performance.now(), dur: 1800 };   // one slow, soft sweep of light
  Sound.resolve();
  if (!isLesson(G.level)) {   // B2: the lesson panel rewrote these two lines; a normal win puts its own words back
    const wp = $('winPanel'); wp.classList.remove('lesson');
    wp.querySelector('h2').textContent = tr('Beautiful!');
    wp.querySelector('.about-p').textContent = tr('Now hanging in your gallery');
  }
  // win panel thumb: the character takes a bow (sprite frames if it has them)
  const cv = $('winThumb');
  if (cv) {
    cv.width = G.level.width; cv.height = G.level.height;
    drawPromoThumb(cv, G.level);
    if (G.level.anim && G.level.anim.length) {
      if (!G.level._animCells) G.level._animCells = G.level.anim.map(decodeCells);
      const f1 = G.level._animCells[0];
      if (f1 && f1.length === G.level.width * G.level.height) {
        [f1, null, f1, null, f1, null].forEach((frame, k) =>
          G.ceremonyTimers.push(setTimeout(() => {
            try { drawThumb(cv, G.level, true, frame || undefined); } catch { /* cosmetic */ }
          }, 700 + k * 420)));
      }
    }
  }
  G.ceremonyTimers.push(setTimeout(() => $('winOverlay').classList.add('open'), 600));
  if (!isLesson(G.level)) Review.armWin();
}
// ---------------------------------------------------------------- render loop
function stepFling(dt) {
  const f = G.fling; if (!f) return;
  G.panX += f.vx * dt; G.panY += f.vy * dt;
  const k = Math.pow(0.5, dt / 90);      // half-life 90 ms: a brisk flick travels about a window and stops in ~400 ms
  f.vx *= k; f.vy *= k;
  const before = G.panX + ',' + G.panY;
  clampCamera();
  if (Math.hypot(f.vx, f.vy) < 0.03 || before !== G.panX + ',' + G.panY) {
    G.fling = null;
    if (G.zoom * CP < 14 && !G.open && !G.glassTool && !gesture) G.diveIdleAt = performance.now() + 4000;
  }
  needRender = true;
}
function stepEdge(dt) {   // a painting finger near the window edge scrolls the board under it (up to 6 cells a second)
  if (!G.edge || !gesture || !(gesture.mode === 'paint' || gesture.mode === 'glass')) return;
  const v = 6 * CP * G.zoom * dt / 1000;
  G.panX += G.edge.dx * v; G.panY += G.edge.dy * v;
  clampCamera();
  if (G.lastPointer && G.armed === null) { gesture.lx = G.lastPointer.x - G.edge.dx * 2; gesture.ly = G.lastPointer.y - G.edge.dy * 2; paintAlong(gesture, G.lastPointer.x, G.lastPointer.y); }
  needRender = true;
}
function stepOpening(now) {
  if (G.coachKind === 'dive' && G.zoom * CP >= 14) coach('');   // S8: the hint goes as soon as the dive is made

  if (G.open && now - G.open.t0 >= 1700) {
    G.open = null;
    if (profile.imagesCompleted < 3 && G.zoom * CP < 14) diveDefault();   // paintings 1 to 3 dive at once
    else if (G.zoom * CP < 14) G.diveIdleAt = now + 4000;
  }
  if (G.diveIdleAt && now >= G.diveIdleAt && !gesture && !G.camAnim && !G.glassTool && !topOpenSheet()) { G.diveIdleAt = 0; diveDefault(); }
}

function render(now) {
  requestAnimationFrame(render);
  if (document.hidden) return;   // battery: no drawing in background
  if (!$('game').classList.contains('active') || !G.level) return;
  const dt = Math.min(48, now - (G.lastFrameT || now)); G.lastFrameT = now;
  stepCamera(now); stepFling(dt); stepEdge(dt); stepOpening(now);
  FTUE.positionHand();

  // idle skip: keep the last frame unless something moved or animates
  const animating = G.camAnim || G.fx.length || G.shine ||
    G.replay || FTUE.active || G.armed === 'bucket' || G.armed === 'bomb' || G.open || G.fling || G.glass || G.edge ||
    G.diveIdleAt || (G.lastCells && G.lastCells.length) || G.frameBox ||
    (profile.settings.sparkle && !REDUCED_MOTION && G.filledList.length > 0 &&
     artStyle() === 'shimmer');
  if (!needRender && !animating) return;
  needRender = false;
  Telemetry.drawn(now || performance.now());
  Telemetry.frameDrawn();
  if (G.replay) stepReplay(G.replay.perFrame);

  const { width: W, height: H } = G.level;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const px = CP * G.zoom;   // on-screen cell size
  {   // the wash only where the board does not cover (a full-screen gradient costs several ms a frame)
    ctx.fillStyle = bgGrad || '#fff';
    const bx0 = Math.max(0, G.panX), by0 = Math.max(0, G.panY);
    const bx1 = Math.min(vw, G.panX + W * px), by1 = Math.min(vh, G.panY + H * px);
    if (bx1 <= bx0 || by1 <= by0) ctx.fillRect(0, 0, vw, vh);
    else {
      if (by0 > 0) ctx.fillRect(0, 0, vw, by0);
      if (by1 < vh) ctx.fillRect(0, by1, vw, vh - by1);
      if (bx0 > 0) ctx.fillRect(0, by0, bx0, by1 - by0);
      if (bx1 < vw) ctx.fillRect(bx1, by0, vw - bx1, by1 - by0);
    }
  }
  // The board draws itself in screen space: far canvas when zoomed right out, otherwise 32x32-cell
  // tiles (paper, hairlines, the lit colour and the painting) with numbers blitted from a digit atlas.
  const vis = G.board.draw(ctx, { px, ox: G.panX, oy: G.panY }, dpr, { x: 0, y: 0, w: vw, h: vh },
    { bigNumbers: !!profile.settings.bigNumbers, freeze: !!(gesture && gesture.mode === 'pinch' && now - (G.pinchZoomT || 0) < 80) });
  if (vis.needMore) needRender = true;          // tiles still arriving: keep drawing next frame
  const x0 = vis.x0, y0 = vis.y0, x1 = vis.x1, y1 = vis.y1;
  const anySelectedVisible = vis.anySelectedVisible;
  // opening: the finished picture in full colour for 1.2 s, then it settles into the working state over 500 ms
  if (G.open) {
    const k = now - G.open.t0, a = k < 1200 ? 1 : 1 - (k - 1200) / 500;
    ctx.globalAlpha = clamp(a, 0, 1);
    ctx.drawImage(G.board.finishedCanvas(), G.panX, G.panY, W * px, H * px);
    ctx.globalAlpha = 1;
  }
  drawDiveFrame(now, px);
  ctx.setTransform(G.zoom * dpr, 0, 0, G.zoom * dpr, G.panX * dpr, G.panY * dpr);

  drawFx(now, W);
  drawTwinkles(now, W, H, x0, y0, x1, y1);
  drawShine(now, W, H);
  if (G.armed === 'bucket' || G.armed === 'bomb') drawToolCursor();
  drawRings(now);
  drawWayfinder(now, anySelectedVisible);
  drawGlass(now);
  drawMini(now);
}

// the frame that marks the largest area of the colour at the whole-picture view; tap it to dive
function drawDiveFrame(now, px) {
  G.frameBox = null;
  if (px >= 14 || G.open || G.camAnim || G.glassTool || G.done || G.inputLocked) return;
  const key = G.selected + ':' + G.filledCount;
  if (G.frameKey !== key) { G.frameKey = key; G.frameA = largestGroup(G.selected); }
  const a = G.frameA; if (a == null || a < 0 || G.board.areaLeft[a] <= 0) return;
  const bb = G.board.areas.bbox;
  let x = G.panX + bb[a * 4] * px, y = G.panY + bb[a * 4 + 1] * px;
  let w = (bb[a * 4 + 2] - bb[a * 4] + 1) * px, h = (bb[a * 4 + 3] - bb[a * 4 + 1] + 1) * px;
  const minS = 30; if (w < minS) { x -= (minS - w) / 2; w = minS; } if (h < minS) { y -= (minS - h) / 2; h = minS; }
  x -= 3; y -= 3; w += 6; h += 6;
  const pulse = REDUCED_MOTION ? 1 : 0.65 + 0.35 * Math.sin(now / 320);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineWidth = 5; ctx.strokeStyle = `rgba(255,255,255,${pulse})`; ctx.strokeRect(x, y, w, h);
  ctx.lineWidth = 2.5; ctx.strokeStyle = `rgba(47,47,51,${pulse})`; ctx.strokeRect(x, y, w, h);
  G.frameBox = { x, y, w, h };
  if (!G.hintDive && w < vw && G.zoom * CP < 14) { G.hintDive = true; coach(tr('Double tap to dive in'), 4000, null, 'dive'); }
}

// Wayfinding: when no cell of the colour is inside the window, a pill on the window's edge points the way
// (colour chip and "more"); tapping it flies to the nearest group. The window has no overlays, so it is never hidden.
function drawWayfinder(now, anySelectedVisible) {
  G.wayfindHit = null;
  if (anySelectedVisible || G.inputLocked || G.replay || G.open || G.glassTool) { G.wayfind = null; return; }
  const p = G.level.palette[G.selected - 1];
  if (!p || G.perColor[G.selected] >= p.count) { G.wayfind = null; return; }
  if (!G.wayfind || G.wayfind.sel !== G.selected || now - G.wayfind.t > 300) {
    const c = viewCentreCells(), gs = nearestGroups(G.selected, c.x, c.y);
    if (!gs.length) { G.wayfind = null; return; }
    const i = areaTargetCell(gs[0].a, c.x, c.y);
    if (i < 0) { G.wayfind = null; return; }
    G.wayfind = { i, t: now, sel: G.selected };
  }
  const W = G.level.width, ti = G.wayfind.i, px = CP * G.zoom;
  const tx = ((ti % W) + 0.5) * px + G.panX, ty = (((ti / W) | 0) + 0.5) * px + G.panY;
  const ccx = vw / 2, ccy = vh / 2, dx = tx - ccx, dy = ty - ccy;
  const PW = 100, PH = 36, mx = PW / 2 + 8, my = PH / 2 + 8;
  const k = Math.min(
    dx > 0 ? (vw - mx - ccx) / dx : dx < 0 ? (mx - ccx) / dx : 1e9,
    dy > 0 ? (vh - my - ccy) / dy : dy < 0 ? (my - ccy) / dy : 1e9);
  const ax = ccx + dx * k, ay = ccy + dy * k;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const pulse = REDUCED_MOTION ? 1 : 1 + Math.sin(now / 260) * 0.04;
  ctx.save();
  ctx.translate(ax, ay); ctx.scale(pulse, pulse);
  ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2;
  ctx.fillStyle = 'rgba(47,47,51,.94)';
  ctx.beginPath(); ctx.roundRect(-PW / 2, -PH / 2, PW, PH, PH / 2); ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = p.hex; ctx.beginPath(); ctx.arc(-PW / 2 + 19, 0, 10, 0, 7); ctx.fill();
  ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.font = '700 13px Figtree, system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(tr('more'), -PW / 2 + 36, 1);
  ctx.save(); ctx.translate(PW / 2 - 16, 0); ctx.rotate(Math.atan2(dy, dx));
  ctx.beginPath(); ctx.moveTo(7, 0); ctx.lineTo(-4, -6); ctx.lineTo(-4, 6); ctx.closePath(); ctx.fill(); ctx.restore();
  ctx.restore();
  G.wayfindHit = { x: ax, y: ay, i: ti, w: PW, h: PH };
  ctx.setTransform(G.zoom * dpr, 0, 0, G.zoom * dpr, G.panX * dpr, G.panY * dpr);
  needRender = true;
}

function drawFx(now, W) {
  const tint = (i) => G.board.paper[G.cells[i] - 1];
  for (let k = G.fx.length - 1; k >= 0; k--) {
    const f = G.fx[k];
    const t = now - f.t0;
    if (t < 0) continue;
    const x = (f.i % W) * CP, y = ((f.i / W) | 0) * CP;
    if (f.kind === 'pop') {          // the cell inks in: 0.82 to 1 in 140 ms with a 4% overshoot, one soft ring that fades in 260 ms
      if (t >= 260) { G.fx.splice(k, 1); continue; }
      const k1 = Math.min(1, t / 140);
      const s = 0.82 + 0.18 * ease(k1) + 0.04 * Math.sin(Math.PI * k1);
      const off = (CP * (s - 1)) / 2;
      if (t < 140) {
        ctx.fillStyle = tint(f.i); ctx.fillRect(x, y, CP, CP);
        G.board.drawCell(ctx, f.i, x - off, y - off, CP * s, false);
      }
      if (!REDUCED_MOTION) {
        const r1 = t / 260;
        ctx.strokeStyle = `rgba(107,143,113,${0.5 * (1 - r1)})`; ctx.lineWidth = 2 / G.zoom;
        ctx.beginPath(); ctx.arc(x + CP / 2, y + CP / 2, CP * (0.45 + 0.55 * r1), 0, 7); ctx.stroke();
      }
    } else if (f.kind === 'sheen') {  // drag: the newest cells carry a white sheen that fades in 220 ms
      if (t >= 220) { G.fx.splice(k, 1); continue; }
      ctx.globalAlpha = 0.5 * (1 - t / 220); ctx.fillStyle = '#fff'; ctx.fillRect(x, y, CP, CP); ctx.globalAlpha = 1;
    } else if (f.kind === 'nudge') {  // a wrong number: the cell nudges 2 px and settles (160 ms); no red, no sound
      if (t >= 160) { G.fx.splice(k, 1); continue; }
      const jx = (REDUCED_MOTION ? 0 : Math.sin((t / 160) * Math.PI * 2)) * 2 / G.zoom;
      ctx.fillStyle = tint(f.i); ctx.fillRect(x, y, CP, CP);
      G.board.drawCell(ctx, f.i, x + jx, y, CP, CP * G.zoom >= 15, profile.settings.bigNumbers);
    } else if (f.kind === 'areaSweep') {   // a connected patch finished: one light sweep across it, 300 ms
      if (t >= 300) { G.fx.splice(k, 1); continue; }
      const bb = G.board.areas.bbox, a = f.a, bx = bb[a * 4] * CP, by = bb[a * 4 + 1] * CP;
      const bw = (bb[a * 4 + 2] - bb[a * 4] + 1) * CP, bh = (bb[a * 4 + 3] - bb[a * 4 + 1] + 1) * CP, kk = t / 300;
      const gx = bx + (kk * 1.5 - 0.25) * bw;
      const g = ctx.createLinearGradient(gx - bw * 0.25, by, gx + bw * 0.25, by + bh * 0.3);
      g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(0.5, 'rgba(255,255,255,.55)'); g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.save(); ctx.beginPath(); ctx.rect(bx, by, bw, bh); ctx.clip(); ctx.fillStyle = g; ctx.fillRect(bx, by, bw, bh); ctx.restore();
    } else if (f.kind === 'colourSweep') {  // a colour finished: a sweep of light across the window, 400 ms
      if (t >= 400) { G.fx.splice(k, 1); continue; }
      const kk = t / 400, sx = (kk * 1.4 - 0.2) * vw;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const g = ctx.createLinearGradient(sx - 90, 0, sx + 90, vh * 0.4);
      g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(0.5, 'rgba(255,255,255,.5)'); g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, vw, vh);
      ctx.setTransform(G.zoom * dpr, 0, 0, G.zoom * dpr, G.panX * dpr, G.panY * dpr);
    } else if (f.kind === 'pulse') {
      const k1 = t / 600;
      if (k1 >= 1) { G.fx.splice(k, 1); continue; }
      ctx.strokeStyle = `rgba(107,143,113,${1 - k1})`;
      ctx.lineWidth = 3 / G.zoom;
      const r = CP * (0.5 + k1 * 1.6);
      ctx.beginPath();
      ctx.arc(x + CP / 2, y + CP / 2, r, 0, 7);
      ctx.stroke();
    }
  }
}

function drawTwinkles(now, W, H, x0, y0, x1, y1) {
  // painting mode reveals real art — ambient glitter would sit on top of it
  if (!profile.settings.sparkle || REDUCED_MOTION || artStyle() === 'painting') {
    G.twinkles.length = 0; return;
  }
  // keep ~35 alive, spawned over visible *filled* cells
  if (G.twinkles.length < 35 && G.filledList.length > 0) {
    for (let s = 0; s < 3; s++) {
      const i = G.filledList[(Math.random() * G.filledList.length) | 0];
      const cx = i % W, cy = (i / W) | 0;
      if (cx < x0 || cx > x1 || cy < y0 || cy > y1) continue;
      G.twinkles.push({
        x: (cx + Math.random()) * CP, y: (cy + Math.random()) * CP,
        t0: now, dur: 500 + Math.random() * 900,
        r: (0.1 + Math.random() * 0.22) * CP,
      });
    }
  }
  for (let k = G.twinkles.length - 1; k >= 0; k--) {
    const tw = G.twinkles[k];
    const k1 = (now - tw.t0) / tw.dur;
    if (k1 >= 1) { G.twinkles.splice(k, 1); continue; }
    const a = Math.sin(k1 * Math.PI);
    const r = tw.r * (0.5 + a * 0.5);
    ctx.globalAlpha = a * 0.9;
    ctx.fillStyle = '#fff';
    ctx.beginPath();                                  // 4-point star
    ctx.moveTo(tw.x, tw.y - r); ctx.quadraticCurveTo(tw.x, tw.y, tw.x + r, tw.y);
    ctx.quadraticCurveTo(tw.x, tw.y, tw.x, tw.y + r);
    ctx.quadraticCurveTo(tw.x, tw.y, tw.x - r, tw.y);
    ctx.quadraticCurveTo(tw.x, tw.y, tw.x, tw.y - r);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
}

function drawShine(now, W, H) {
  if (!G.shine) return;
  const k = (now - G.shine.t0) / G.shine.dur;
  if (k >= 1) { G.shine = null; return; }
  const aw = W * CP, ah = H * CP;
  const pos = -0.4 + k * 1.8;
  const g = ctx.createLinearGradient(aw * (pos - 0.25), 0, aw * (pos + 0.25), ah * 0.35);
  g.addColorStop(0, 'rgba(255,255,255,0)');
  g.addColorStop(0.5, 'rgba(255,255,255,.55)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, aw, ah); ctx.clip();
  ctx.fillStyle = g; ctx.fillRect(0, 0, aw, ah);
  ctx.restore();
}

function drawToolCursor() {
  if (!G.lastPointer) return;
  const i = cellAt(G.lastPointer.x, G.lastPointer.y);
  if (i < 0) return;
  const W = G.level.width;
  const x = (i % W) * CP, y = ((i / W) | 0) * CP;
  ctx.strokeStyle = '#6b8f71';
  ctx.lineWidth = 3.5 / G.zoom;
  const pad = CP * 0.18;
  ctx.strokeRect(x - pad, y - pad, CP + pad * 2, CP + pad * 2);
}

// ---------------------------------------------------------------- gallery
// Set while navigating in RESPONSE to a back press, so we adjust the UI
// without touching the history we are already being popped out of.
let _navFromPop = false;
function showScreen(name) {
  if (name !== 'game' && $('game').classList.contains('active')) leaveWinState();
  if (name !== 'gallery' && HG.ready && $('gallery').classList.contains('active')) {
    homeState = { top: HG.scroll.scrollTop, chip: homeChip };   // display:none drops scrollTop; put it back on return
    saveHomeState(); homeReportDepth();
  }
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(name).classList.add('active');
  // Android's back button must leave a painting, not the app. The lobby is
  // home; every other screen keeps exactly ONE history entry so back lands
  // there. Without an entry to pop, Android does not fire popstate at all —
  // it just closes the app, which is what happened from inside a painting.
  if (!_navFromPop) {
    if (name === 'gallery') {
      if (history.state && history.state.screen) {   // leaving via the UI:
        _sheetPopSuppress++;                          // consume our entry so
        history.back();                               // back is not a no-op
      }
    } else if (!(history.state && history.state.screen)) {
      history.pushState({ screen: name }, '');        // one entry, not one per hop
    }
  }
  Telemetry.screen(name);
  if (name === 'gallery') { buildGallery(); Music.stop(); }
  else if (name === 'wall') { buildWall(); Music.stop(); }
  else if (name === 'search') {
    Music.stop();
    $('searchInput').value = '';
    runSearch('');
    setTimeout(() => $('searchInput').focus(), 80);
  }
  else if (name === 'game') Music.start();
}
// ---------------------------------------------------------------- Home: one grid of every painting
// Spec docs/HOME_GRID_DESIGN_V2.md (option C). The lobby (hero, daily gift, category circles)
// sits above ONE virtual grid: a small pool of square picture cards recycled over fixed
// geometry, so 260+ paintings cost ~20 DOM cards. Cards show the 384 px WebP thumbnail of the
// finished painting (pipeline/make_thumbs.py); the full art loads only when a painting opens.
const HOME_PAD = 12, HOME_GAP = 8, HOME_OVER = 2;
const HOME_CHIPS_H = 56, HOME_BREAK_H = 92, HOME_BREAK_FIRST = 4, HOME_BREAK_EVERY = 4, HOME_BREAK_MAX = 4;
const HOME_SEASONAL = ['christmas', 'easter', 'mothersday', 'autumn', 'cnyzodiac'];
const HOME_DEAL_START = { kawaii: 1, zodiac: 2, seasonalOff: 3, rest: 1 };   // round a category joins the "All" deal
// "All" leads with the house-themed shelves; these four flat-art shelves live only under their own chips
const HOME_ALL_LEAD = ['homes', 'interiors', 'farmhouse', 'landscapes', 'coastal'];
const HOME_ALL_OFF = ['kawaii', 'zodiac', 'cnyzodiac', 'mandalas'];
let homeChip = 'all';
let homeOrder = {};            // chip -> [ids]: order frozen for the visit
let homeState = null;          // { top, chip } saved when a painting opens
let homeFocusId = null;        // a tapped reminder's painting: first in All and in the hero
try {                          // an Android process kill during a painting returns to the same place
  const s = JSON.parse(sessionStorage.getItem('sp_home') || 'null');
  if (s && Date.now() - s.ts < 30 * 60000) { homeState = { top: s.top, chip: s.chip }; homeChip = s.chip || 'all'; homeOrder = s.order || {}; }
} catch { /* storage blocked */ }
function saveHomeState() {
  try { sessionStorage.setItem('sp_home', JSON.stringify({ ts: Date.now(), top: homeState && homeState.top, chip: homeChip, order: homeOrder })); } catch { /* ignore */ }
}
// 384 px card thumbnail; falls back to the full art (remote paintings without a thumbBase)
function thumbOf(l) {
  if (l.thumb) return l.thumb;
  if (!l.art) return null;
  const m = /^art\/([^/]+)\.jpg$/.exec(l.art);
  return m ? 'art/t/' + m[1] + '.webp' : l.art;
}
function domColorOf(l) { return l._dom || (l._dom = l.palette.reduce((m, c) => (c.count > m.count ? c : m)).hex); }

const HG = {
  ready: false, cols: 2, card: 0, rowH: 0, top: 0, items: [], pool: [], bound: new Map(),
  breaks: [], breakEls: [], sum: new Map(), daily: null, ev: null, raf: 0,
  maxRow: 0, viewedChips: new Set(), enterAt: 0, firstShown: false, shownChip: null,
};
const hgSum = (l) => { let s = HG.sum.get(l.id); if (!s) HG.sum.set(l.id, s = levelProgressSummary(l)); return s; };
const hgScore = (l) => l.palette.reduce((s, c) => s + c.count, 0) * l.palette.length;

// Within one category: in progress (latest first), untouched (open before Watch, easiest first), finished last.
function homeCatOrder(list) {
  const e = list.map((l) => ({ l, s: hgSum(l) }));
  const rank = (x) => (x.s.done ? 2 : x.s.pct > 0 ? 0 : 1);
  e.sort((a, b) => rank(a) - rank(b) || b.s.ts - a.s.ts
    || (isLocked(a.l) ? 1 : 0) - (isLocked(b.l) ? 1 : 0) || hgScore(a.l) - hgScore(b.l));
  return e.map((x) => x.l);
}
// "All": a reminder's painting, in progress, today's painting, onboarding, new drops, the live
// event, everything else dealt one per category per round, finished paintings last.
function homeAllOrder() {
  const out = [], seen = new Set();
  const push = (l) => { if (l && !seen.has(l.id)) { seen.add(l.id); out.push(l); } };
  const untouched = (l) => { const s = hgSum(l); return !s.done && s.pct === 0; };
  const focus = homeFocusId && LEVELS.find((l) => l.id === homeFocusId);
  if (focus) push(focus);
  LEVELS.filter((l) => { const s = hgSum(l); return !s.done && s.pct > 0; }).sort((a, b) => hgSum(b).ts - hgSum(a).ts).forEach(push);
  const d = HG.daily && LEVELS.find((l) => l.id === HG.daily);
  if (d && !hgSum(d).done) push(d);
  if (profile.imagesCompleted < NEW_PLAYER_UNTIL) LEVELS.filter((l) => l.cat === 'starter' && untouched(l)).forEach(push);
  else if (profile.imagesCompleted < BRIDGE_UNTIL) LEVELS.filter((l) => isBridge(l) && untouched(l)).forEach(push);
  LEVELS.filter((l) => isNewDrop(l) && untouched(l)).forEach(push);
  const ev = HG.ev;
  // the live event's untouched paintings come AFTER the first eight cards (painted onboarding art leads)
  const evFresh = ev ? homeCatOrder(LEVELS.filter((l) => l.cat === ev.cat && !hgSum(l).done && !seen.has(l.id))) : [];
  const evSet = new Set(evFresh.map((l) => l.id));
  const dealCats = Object.keys(CATS).filter((c) => c !== 'myphotos' && !HOME_ALL_OFF.includes(c))
    .sort((a, b) => (HOME_ALL_LEAD.includes(a) ? HOME_ALL_LEAD.indexOf(a) : 99) - (HOME_ALL_LEAD.includes(b) ? HOME_ALL_LEAD.indexOf(b) : 99));
  const queues = dealCats.map((cat) => {
    const start = cat === 'starter' ? 99 : HOME_SEASONAL.includes(cat) && !(ev && ev.cat === cat) ? HOME_DEAL_START.seasonalOff
      : HOME_ALL_LEAD.includes(cat) ? 0 : HOME_DEAL_START.rest;
    return { start, q: homeCatOrder(LEVELS.filter((l) => l.cat === cat && !seen.has(l.id) && !evSet.has(l.id) && !hgSum(l).done)) };
  });
  for (let round = 0, left = true; left; round++) {
    left = false;
    for (const c of queues) {
      if (!c.q.length) continue;
      left = true;
      if (round >= c.start || queues.every((o) => !o.q.length || o.start > round)) push(c.q.shift());
    }
  }
  LEVELS.filter((l) => hgSum(l).done).sort((a, b) => hgSum(b).ts - hgSum(a).ts).forEach(push);
  LEVELS.filter((l) => !HOME_ALL_OFF.includes(l.cat) || evSet.has(l.id)).forEach(push);
  if (evFresh.length) {
    const rest = out.filter((l) => !evSet.has(l.id));
    rest.splice(Math.min(8, rest.length), 0, ...evFresh);
    return rest;
  }
  return out;
}
// the front door to the long paintings (Estate and Castle): a chip and a hero slide, present only while any exist
const bigLevels = () => LEVELS.filter((l) => l.cat !== 'myphotos' && tierNo(l) >= 5).sort((a, b) => levelPixels(a) - levelPixels(b));
function homeItemsFor(chip) {
  let ids = homeOrder[chip];
  if (!ids) {
    if (chip === 'big') ids = bigLevels().map((l) => l.id); else
    if (chip === 'myphotos') ids = ['+create'].concat(homeCatOrder(LEVELS.filter((l) => l.cat === 'myphotos')).map((l) => l.id));
    else if (chip === 'all') ids = homeAllOrder().map((l) => l.id);
    else ids = homeCatOrder(LEVELS.filter((l) => l.cat === chip)).map((l) => l.id);
    homeOrder[chip] = ids;
  }
  const byId = new Map(LEVELS.map((l) => [l.id, l]));
  return ids.map((id) => (id === '+create' ? { create: true } : byId.get(id) ? { l: byId.get(id) } : null)).filter(Boolean);
}
function homeInvalidate() { homeOrder = {}; try { sessionStorage.removeItem('sp_home'); } catch { /* ignore */ } }

function homeCols() {
  const w = $('homeScroll').clientWidth || innerWidth;
  return w >= 840 ? 4 : w >= 600 ? 3 : 2;
}
const homeAnchor = () => Math.max(0, HG.grid.offsetTop - HOME_CHIPS_H - 8);
const homeBreaksBefore = (row) => (HG.breaks.length ? Math.min(HG.breaks.length, Math.max(0, Math.floor((row - HOME_BREAK_FIRST) / HOME_BREAK_EVERY) + 1)) : 0);
const homeRowY = (row) => row * HG.rowH + homeBreaksBefore(row) * (HOME_BREAK_H + HOME_GAP);
const homeRowAt = (y) => { let r = Math.max(0, Math.floor(y / HG.rowH)); while (r > 0 && homeRowY(r) > y) r--; return r; };
const homeRows = () => Math.ceil(HG.items.length / HG.cols);

function homeCollections() {
  if (homeChip !== 'all') return [];
  const out = [], ev = HG.ev;
  const add = (cat, label, sub) => {
    const ls = LEVELS.filter((l) => l.cat === cat && thumbOf(l));
    if (ls.length >= 3 && !out.some((o) => o.cat === cat)) out.push({ cat, label, sub: sub || '', arts: ls.slice(0, 3) });
  };
  if (ev) add(ev.cat, ev.label, tr('Ends in {n} days', { n: eventDaysLeft(ev) }));
  ['homes', 'cats', 'interiors', 'farmhouse', 'coastal'].forEach((c) => add(c, CATS[c].label));
  return out.slice(0, HOME_BREAK_MAX);
}
function homeBuildBreaks() {
  for (const n of HG.breakEls) n.remove();
  HG.breakEls = []; HG.breaks = homeCollections();
  HG.breaks.forEach((c, i) => {
    const b = el('button', 'hg-break');
    b.setAttribute('aria-label', c.sub ? c.label + ', ' + c.sub : c.label);
    const fan = el('span', 'fan');
    for (const l of c.arts) { const im = new Image(); im.alt = ''; im.decoding = 'async'; im.src = thumbOf(l); fan.appendChild(im); }
    const tx = el('span', 'tx');
    tx.append(el('span', 'ov', 'Collection'), el('b', '', c.label));
    if (c.sub) tx.appendChild(el('span', 'sb', c.sub));
    const go = el('span', 'go'); go.appendChild(icon('caret-left'));
    b.append(fan, tx, go);
    b.addEventListener('click', () => { Analytics.track('home_collection_tap', { cat: c.cat, pos: i }); setHomeChip(c.cat, 'banner'); });
    HG.grid.appendChild(b); HG.breakEls.push(b);
  });
}

function homeMakeCard() {
  const b = el('button', 'hg-card');
  b.setAttribute('role', 'listitem'); b.hidden = true;
  const im = new Image(); im.alt = ''; im.decoding = 'async'; im.draggable = false;
  im.addEventListener('load', () => { if (im.getAttribute('src')) im.classList.add('on'); });
  im.addEventListener('error', () => { const fb = im.dataset.fb; if (fb) { im.dataset.fb = ''; im.src = fb; } });
  const tag = el('span', 'hg-tag'), watch = el('span', 'hg-watch'), prog = el('span', 'hg-prog'), done = el('span', 'hg-done');
  watch.append(el('i'), document.createTextNode('Watch'));
  const ring = svgEl('svg', { viewBox: '0 0 20 20' });
  ring.append(svgEl('circle', { class: 'tr', cx: 10, cy: 10, r: 7 }), svgEl('circle', { class: 'fi', cx: 10, cy: 10, r: 7, 'stroke-dasharray': 44 }));
  const pct = el('span');
  prog.append(ring, pct);
  done.appendChild(icon('check'));
  const del = el('span', 'hg-del'); del.setAttribute('role', 'button'); del.setAttribute('aria-label', 'Delete'); del.appendChild(icon('x'));
  del.addEventListener('click', (e) => { e.stopPropagation(); const it = HG.items[b._.idx]; if (it && it.l) deleteUserLevel(it.l.id); });
  const size = el('span', 'hg-sizew');
  b.append(im, tag, watch, prog, done, del, size);
  b._ = { size, im, tag, watch, prog, done, del, pct, ring: ring.lastChild, cv: null, idx: -1 };
  b.addEventListener('click', () => homeOpenCard(b));
  HG.grid.appendChild(b);
  return b;
}
function homeStateOf(l) { const s = hgSum(l); return s.done ? 'done' : s.pct > 0 ? 'progress' : isLocked(l) ? 'locked' : 'open'; }
function homePlace(b, idx) {
  b.style.transform = `translate3d(${(idx % HG.cols) * (HG.card + HOME_GAP)}px,${homeRowY(Math.floor(idx / HG.cols))}px,0)`;
}
function homeBind(b, idx) {
  const it = HG.items[idx], d = b._;
  d.idx = idx; HG.bound.set(idx, b); homePlace(b, idx); b.hidden = false;
  b.setAttribute('aria-setsize', HG.items.length); b.setAttribute('aria-posinset', idx + 1);
  d.im.classList.remove('on'); d.im.removeAttribute('src'); d.im.dataset.fb = '';
  d.tag.hidden = d.watch.hidden = d.prog.hidden = d.done.hidden = d.del.hidden = true;
  if (d.cv) d.cv.style.display = 'none';
  d.im.style.display = '';
  const extra = b.querySelector(':scope > .hg-cr');
  if (extra) extra.remove();
  if (it.create) {
    b.className = 'hg-card create'; b.style.backgroundColor = '';
    d.im.style.display = 'none';
    const cr = el('span', 'hg-cr'); cr.style.display = 'contents';
    cr.append(icon('camera', 'xl'), el('span', '', 'New from photo'));
    b.appendChild(cr);
    b.setAttribute('aria-label', tr('New from photo'));
    b.removeAttribute('data-state');
    return;
  }
  const l = it.l, s = hgSum(l), st = homeStateOf(l);
  b.className = 'hg-card'; b.dataset.id = l.id; b.dataset.state = st;
  const pctN = Math.max(1, Math.round(s.pct * 100));
  b.setAttribute('aria-label', st === 'done' ? tr('{name}, finished', { name: l.name })
    : st === 'progress' ? tr('{name}, {n}% painted', { name: l.name, n: pctN })
    : st === 'locked' ? tr('{name}, watch a video to paint', { name: l.name }) : l.name);
  if (st !== 'done') {
    if (l.id === HG.daily) { d.tag.hidden = false; d.tag.className = 'hg-tag today'; d.tag.textContent = tr('Today'); }
    else if (isNewDrop(l)) { d.tag.hidden = false; d.tag.className = 'hg-tag'; d.tag.textContent = tr('New'); }
    else if (HG.ev && HG.ev.cat === l.cat && homeChip === 'all') { d.tag.hidden = false; d.tag.className = 'hg-tag event'; d.tag.textContent = CATS[l.cat].label; }
  }
  if (st === 'locked') d.watch.hidden = false;
  if (st === 'progress') { d.prog.hidden = false; d.pct.textContent = pctN + '%'; d.ring.setAttribute('stroke-dashoffset', (44 * (1 - s.pct)).toFixed(1)); }
  if (st === 'done') d.done.hidden = false;
  if (l.cat === 'myphotos') d.del.hidden = false;
  d.size.replaceChildren();
  let stw = 0; if (st === 'locked') stw = 80; else if (st === 'progress') stw = 68;
  b.style.setProperty('--stw', stw + 'px');
  if (l.cat !== 'myphotos') {
    const mins = levelMinutes(l), left = st === 'progress' ? mins * (1 - s.pct) : mins;
    let tt = st === 'done' ? '' : st === 'progress' ? tr('About {n} minutes left', { n: Math.max(1, Math.round(left)) }) : timeLabel(mins);
    if (st === 'progress' && left >= 60) tt = timeLabel(left);
    if (tierNo(l) >= 5 && st !== 'done') tt += ' \u00b7 ' + tr('{n} pixels', { n: levelPixels(l).toLocaleString() });
    const chip = el('span', 'hg-size'), tn = tierNo(l);
    for (let k = 1; k <= 6; k++) chip.appendChild(el('i', k <= tn ? 'on' : ''));
    const ct = st === 'done' ? '' : compactTime(left);
    const tight = stw > 0 && HG.card < 180;   // narrow card with a state pill: the chip keeps the time only
    chip.appendChild(el('span', 'hg-nm', tight && ct ? ct : tierName(l) + (ct ? ' \u00b7 ' + ct : '')));
    d.size.appendChild(chip);
    b.classList.toggle('hg-tight', tight);
    b.setAttribute('aria-label', b.getAttribute('aria-label') + ', ' + tierName(l) + (tt ? ', ' + tt : ''));
  }
  const src = thumbOf(l);
  if (src) {
    // the card sits on the painting's dominant colour until the picture decodes: colour, never grey boxes
    b.style.backgroundColor = domColorOf(l);
    if (l.art && src !== l.art) d.im.dataset.fb = l.art;
    d.im.src = src;
  } else {                                   // your own photo: drawn from its cells, in colour
    b.style.backgroundColor = '';
    d.im.style.display = 'none';
    if (!d.cv) { d.cv = document.createElement('canvas'); b.insertBefore(d.cv, d.im); }
    d.cv.width = l.width; d.cv.height = l.height; d.cv.style.display = '';
    drawThumb(d.cv, l, true);
  }
}
function homeLayout() {
  const w = HG.grid.clientWidth; if (!w) return false;
  HG.cols = homeCols();
  HG.card = (w - HOME_GAP * (HG.cols - 1)) / HG.cols; HG.rowH = HG.card + HOME_GAP; HG.top = HG.grid.offsetTop;
  const rows = homeRows();
  while (HG.breaks.length && HOME_BREAK_FIRST + (HG.breaks.length - 1) * HOME_BREAK_EVERY >= rows) { HG.breaks.pop(); HG.breakEls.pop().remove(); }
  HG.grid.style.height = Math.max(0, homeRowY(rows - 1) + HG.rowH - HOME_GAP) + 'px';
  HG.breakEls.forEach((n, i) => { n.style.transform = `translate3d(0,${homeRowY(HOME_BREAK_FIRST + i * HOME_BREAK_EVERY) - HOME_BREAK_H - HOME_GAP}px,0)`; });
  const need = (Math.ceil(HG.scroll.clientHeight / HG.rowH) + 1 + HOME_OVER * 2) * HG.cols;
  while (HG.pool.length < need) HG.pool.push(homeMakeCard());
  for (const b of HG.pool) { b.style.width = b.style.height = HG.card + 'px'; }
  for (const [idx, b] of HG.bound) homePlace(b, idx);
  return true;
}
function homeUpdate() {
  if (!HG.rowH) return;
  const st = HG.scroll.scrollTop, vh = HG.scroll.clientHeight, rows = homeRows(), n = HG.items.length;
  const stuck = st >= homeAnchor() - 1 && st > 0;
  if (stuck !== HG.chips.classList.contains('stuck')) {
    HG.chips.classList.toggle('stuck', stuck);
    if (stuck) HG.chips.removeAttribute('inert'); else HG.chips.setAttribute('inert', '');
  }
  if (!n) return;
  const r0 = Math.max(0, homeRowAt(st - HG.top) - HOME_OVER);
  const r1 = Math.min(rows - 1, homeRowAt(st + vh - HG.top) + HOME_OVER);
  const i0 = r0 * HG.cols, i1 = Math.min(n - 1, r1 * HG.cols + HG.cols - 1);
  const free = [];
  for (const [idx, b] of HG.bound) if (idx < i0 || idx > i1) { HG.bound.delete(idx); b._.idx = -1; free.push(b); }
  for (const b of HG.pool) if (b._.idx === -1 && !free.includes(b)) free.push(b);
  for (let i = i0; i <= i1; i++) if (!HG.bound.has(i)) { const b = free.pop(); if (!b) break; homeBind(b, i); }
  for (const b of free) b.hidden = true;
  const seen = Math.min(rows - 1, homeRowAt(st + vh - HG.top));
  if (seen > HG.maxRow) HG.maxRow = seen;
  if (!HG.viewedChips.has(homeChip) && st + vh - HG.top > HG.rowH * 0.5) {
    HG.viewedChips.add(homeChip);
    let whole = 0;
    if (!HG.firstShown) { HG.firstShown = true; for (const [idx, b] of HG.bound) if (HG.grid.offsetTop + homeRowY(Math.floor(idx / HG.cols)) + HG.card <= vh && !b.hidden) whole++; }
    Analytics.track('home_grid_view', { chip: homeChip, items: n, layout: 'c', cols: HG.cols, cards_first_screen: whole || undefined });
  }
}
function homeReportDepth() {
  if (!HG.ready || !HG.shownChip || !HG.enterAt) return;
  Analytics.track('home_grid_depth', { chip: HG.shownChip, max_row: HG.maxRow, rows: homeRows(), ms: Date.now() - HG.enterAt });
  HG.enterAt = 0;
}
function homeOnScroll() { if (!HG.raf) HG.raf = requestAnimationFrame(() => { HG.raf = 0; homeUpdate(); }); }
function homeMount() {
  if (HG.ready) return;
  HG.scroll = $('homeScroll'); HG.chips = $('homeChips');
  const host = $('shelves');
  HG.grid = el('div', 'hg-grid'); HG.grid.setAttribute('role', 'list'); HG.grid.setAttribute('aria-label', 'Paintings');
  HG.end = el('div', 'hg-end', 'New paintings arrive every week');
  host.append(HG.grid, HG.end);
  HG.chips.setAttribute('inert', '');
  HG.scroll.addEventListener('scroll', homeOnScroll, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    let lw = 0, lh = 0;
    new ResizeObserver(() => {
      const w = HG.scroll.clientWidth, h = HG.scroll.clientHeight;
      if (!w || (w === lw && h === lh)) return;
      lw = w; lh = h;
      if (HG.items.length || HG.ready) { homeReset(); }
    }).observe(HG.scroll);
  }
  HG.ready = true;
}
// rebuild items for the current chip and rebind every card (scroll position untouched)
function homeReset() {
  for (const [, b] of HG.bound) { b._.idx = -1; b.hidden = true; }
  HG.bound.clear();
  HG.items = homeItemsFor(homeChip);
  homeBuildBreaks();
  if (homeLayout()) homeUpdate();
}
function homeShow() {
  HG.sum.clear(); HG.daily = todayLevelId(); HG.ev = activeEvent();
  HG.shownChip = homeChip; HG.maxRow = 0; HG.enterAt = Date.now();
  homeReset();
}
function homeScrollTo(top) { HG.scroll.scrollTop = top; homeUpdate(); }

function buildHomeChips() {
  const box = $('homeChips');
  box.replaceChildren();
  const ev = activeEvent();
  const cats = Object.keys(CATS).filter((c) => c !== 'myphotos' && LEVELS.some((l) => l.cat === c));
  if (ev && !cats.includes(ev.cat)) cats.unshift(ev.cat);
  else if (ev) { cats.splice(cats.indexOf(ev.cat), 1); cats.unshift(ev.cat); }
  // new players: the tiny Quick Starts chip leads (above a live event too); afterwards it goes last
  const sh = cats.indexOf('starter');
  if (sh >= 0) {
    cats.splice(sh, 1);
    if (profile.imagesCompleted < NEW_PLAYER_UNTIL) cats.unshift('starter'); else cats.push('starter');
  }
  const list = ['all', ...(bigLevels().length ? ['big'] : []), ...cats, 'myphotos'];
  for (const c of list) {
    const b = el('button', 'hg-chip');
    b.dataset.cat = c;
    b.appendChild(document.createTextNode(c === 'all' ? tr('All') : c === 'big' ? tr('Big paintings') : CATS[c].label));
    if (ev && c === ev.cat) b.appendChild(el('i', 'dot'));
    b.setAttribute('aria-pressed', c === homeChip ? 'true' : 'false');
    b.classList.toggle('on', c === homeChip);
    b.addEventListener('click', () => setHomeChip(c, 'chip'));
    box.appendChild(b);
  }
  for (const n of $('catCircles').children) n.classList.toggle('on', n.dataset.cat === homeChip);
}
function setHomeChip(id, source) {
  if (!HG.ready) return;
  const anchor = homeAnchor();
  if (id === homeChip && (source === 'chip' || source === 'circle')) {
    if (id === 'all' && source === 'chip') { delete homeOrder.all; HG.sum.clear(); HG.daily = todayLevelId(); homeReset(); }
    if (HG.scroll.scrollTop > anchor || source === 'circle') homeScrollTo(anchor);
    return;
  }
  const from = homeChip;
  homeReportDepth();
  homeChip = id;
  for (const n of $('homeChips').children) {
    const on = n.dataset.cat === id;
    n.classList.toggle('on', on); n.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (on && n.scrollIntoView) n.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
  for (const n of $('catCircles').children) n.classList.toggle('on', n.dataset.cat === id);
  HG.shownChip = id; HG.maxRow = 0; HG.enterAt = Date.now();
  homeReset();
  const a2 = homeAnchor();
  if (source !== 'chip' || HG.scroll.scrollTop > a2) homeScrollTo(a2);   // the grid starts right under the chips
  Analytics.track('home_chip', { chip: id, from, source, items: HG.items.length });
  saveHomeState();
}

function homeOpenCard(b) {
  const it = HG.items[b._.idx];
  if (!it) return;
  if (it.create) {
    if (userLevelCount() >= MAX_USER_LEVELS) { toast(tr('Photo shelf is full ({n}). Delete one to make room', { n: MAX_USER_LEVELS })); return; }
    $('photoFile').click();
    return;
  }
  const l = it.l, st = b.dataset.state || homeStateOf(l);
  Analytics.track('home_card_open', {
    id: l.id, cat: l.cat, pos: b._.idx, row: Math.floor(b._.idx / HG.cols), chip: homeChip,
    state: st, locked: st === 'locked',
  });
  openWithTransition(l, b);
}
// the card changed (progress, finish): rebind just that one
function homeRefreshCard(id) {
  if (!HG.ready) return;
  HG.sum.delete(id);
  for (const [idx, b] of HG.bound) if (HG.items[idx] && HG.items[idx].l && HG.items[idx].l.id === id) homeBind(b, idx);
}

// The remove-ads button (markup + look: ADFREE BUTTON block in index.html)
// S2: what Home holds back from a new player (docs/first_session/DESIGN.md 4): the remove-ads pill until an ad has been shown,
// the coin pill until a first painting is finished (or an ad or the shop was met), the gift strip until day 2 / 3 paintings
const adSeen = () => ((profile.upsell && profile.upsell.totalAds) || 0) > 0;
const coinsMeaningful = () => profile.imagesCompleted >= 1 || adSeen() || !!profile.shopOpened;
function syncAdFreeBtn() {
  const b = $('btnAdFree');
  if (b) b.hidden = !IAP_ENABLED || !!profile.removeAds || !(adSeen() || profile.imagesCompleted >= 3);
  const gc = $('galleryCoins'); if (gc) gc.hidden = !coinsMeaningful();
  fitTopBar();
}
// The search WORD gives way first: when the field is narrower than icon + word + padding, it
// becomes a 40 dp round icon (docs/ADS_BUTTON_V2.md 3.3). Checked on load, resize and locale.
function fitTopBar() {
  const b = $('btnSearch');
  if (!b) return;
  b.classList.remove('icon-only');
  const w = b.clientWidth, sp = b.querySelector('span');
  if (!w || !sp) return;
  if (w < 12 + 19 + 8 + sp.scrollWidth + 6) b.classList.add('icon-only');
}
function wireAdFreeBtn() {
  $('btnAdFree').addEventListener('click', () => {
    Analytics.track('upsell_chip_tap', {
      look: 'v3_pill', pulsed: false, label: $('btnAdFree').textContent.trim(),
      search_icon_only: $('btnSearch').classList.contains('icon-only'),
      visit_ads: Upsell.visit.ads, total_ads: (profile.upsell && profile.upsell.totalAds) || 0,
    });
    Upsell.open('chip');
  });
  fitTopBar();
  addEventListener('resize', fitTopBar);
}

function buildGallery() {
  $('galleryCoinCount').textContent = profile.coins;
  syncAdFreeBtn();
  const keep = HG.ready ? HG.scroll.scrollTop : 0;
  HG.sum.clear();
  buildHero();
  buildGiftStrip();
  buildCatCircles();
  buildHomeChips();
  homeMount();
  const restore = homeState; homeState = null;
  if (restore && restore.chip && restore.chip !== homeChip && (restore.chip === 'all' || CATS[restore.chip])) { homeChip = restore.chip; buildHomeChips(); }
  homeShow();
  if (restore && typeof restore.top === 'number') homeScrollTo(restore.top);
  else if (keep) homeScrollTo(keep);
}

// ---- shared-element transition: the card art grows into the painting
function openWithTransition(level, cardEl) {
  if (level.art && !isLocked(level)) loadLevelArt(level);   // the full art starts now; cards only hold the thumbnail
  const cv = cardEl && (cardEl.querySelector('img.on') || cardEl.querySelector('canvas'));
  if (REDUCED_MOTION || !cv) { openLevel(level); return; }
  try {
    const isImg = cv.tagName === 'IMG';
    const r = cv.getBoundingClientRect();
    let ghost;
    if (isImg) { ghost = new Image(); ghost.src = cv.currentSrc || cv.src; }
    else { ghost = makeCanvas(cv.width, cv.height); ghost.getContext('2d').drawImage(cv, 0, 0); }
    const dark = !!profile.settings.dark;
    ghost.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;` +
      `width:${r.width}px;height:${r.height}px;z-index:99;pointer-events:none;` +
      (isImg ? 'border-radius:18px;' : 'image-rendering:pixelated;') + 'object-fit:cover;' +
      'transition:all .38s cubic-bezier(.3,.8,.3,1);';
    const veil = el('div');
    veil.style.cssText = 'position:fixed;inset:0;z-index:98;opacity:0;' +
      `pointer-events:none;transition:opacity .34s;background:${dark ? '#141519' : '#fff'};`;
    document.body.append(veil, ghost);
    const ratio = isImg ? 1 : cv.height / cv.width;
    requestAnimationFrame(() => {
      const tw = Math.min(vw * 0.78, 330);
      const th = tw * ratio;
      ghost.style.left = `${(vw - tw) / 2}px`;
      ghost.style.top = `${vh * 0.4 - th / 2}px`;
      ghost.style.width = `${tw}px`;
      ghost.style.height = `${th}px`;
      if (isImg) ghost.style.borderRadius = '0';
      veil.style.opacity = '1';
    });
    setTimeout(() => openLevel(level), 300);
    setTimeout(() => {
      ghost.style.transition = 'opacity .26s';
      veil.style.transition = 'opacity .3s';
      ghost.style.opacity = '0';
      veil.style.opacity = '0';
    }, 430);
    setTimeout(() => { ghost.remove(); veil.remove(); }, 800);
  } catch { openLevel(level); }
}

// own rAF scroll animation: scrollTo({behavior:'smooth'}) is unreliable
// across engines (silently no-ops in some), so we ease it ourselves
function animateScroll(elm, to, dur = 450) {
  if (REDUCED_MOTION) { elm.scrollTop = to; return; }
  const from = elm.scrollTop, t0 = performance.now();
  let finished = false;
  const step = (now) => {
    const k = clamp((now - t0) / dur, 0, 1);
    elm.scrollTop = from + (to - from) * ease(k);
    if (k < 1) requestAnimationFrame(step);
    else finished = true;
  };
  requestAnimationFrame(step);
  // rAF is suspended in hidden/throttled tabs — guarantee arrival regardless
  setTimeout(() => { if (!finished) elm.scrollTop = to; }, dur + 120);
}

// daily gift: the SHEIN-style promo strip, wired to real coins (+5/day)
const STREAK_REWARDS = [5, 6, 7, 8, 9, 10, 12];   // day 1..7+, capped
function streakRewardFor(count) {
  return STREAK_REWARDS[Math.min(Math.max(count, 1) - 1, STREAK_REWARDS.length - 1)];
}
// One missed day in any 7 keeps the streak (a "rest day"); two in a row, or a second one inside
// the same 7 days, restarts it. docs/RETENTION_PLAN.md build 18 item 2.
function giftStreakState(today) {
  const last = profile.lastGiftDay | 0;
  const gap = last ? today - last : 99;
  const missed = last + 1;
  const restOk = !profile.restDay || missed - profile.restDay >= 7;
  const alive = gap <= 1 || (gap === 2 && restOk);
  return { last, gap, alive, restPending: gap === 2 && restOk };
}
function buildGiftStrip() {
  let strip = $('giftStrip');
  if (!strip) {
    strip = el('div'); strip.id = 'giftStrip';
    $('heroWrap').after(strip);
  }
  strip.replaceChildren();
  const today = Math.floor(Date.now() / 86400000);
  strip.hidden = profile.imagesCompleted < 3 && Math.floor((profile.installedAt || Date.now()) / 86400000) === today;   // held back until day 2 or 3 finished paintings
  const claimed = profile.lastGiftDay === today;
  const st = giftStreakState(today);
  const alive = st.alive;
  const streak = alive ? (profile.streakCount || 0) : 0;
  const nextReward = streakRewardFor(streak + 1);
  const restShown = alive && !!profile.restDay && today - profile.restDay < 7;
  const restJustUsed = claimed && profile.restDay === today - 1;

  { const g = el('span', 'giftic'); g.appendChild(icon('gift-fill')); strip.appendChild(g); }
  const grow = el('span', 'grow');
  grow.appendChild(el('span', '', claimed ? 'See you tomorrow' : 'Daily gift ready'));
  if (restJustUsed) grow.appendChild(el('span', 'fire rest', 'Rest day used, streak kept'));
  else if (streak > 1) {
    const fire = el('span', 'fire');
    fire.appendChild(icon('flame'));
    fire.appendChild(document.createTextNode(tr('{n}-day streak', { n: streak })));
    grow.appendChild(fire);
  }
  strip.appendChild(grow);

  // trailing-7-days calendar dots, streak-filled up to the last claim; the rest day is a leaf
  const dots = el('span', 'dots');
  const anchor = claimed ? today : profile.lastGiftDay;
  const span = Math.min(streak + (restShown ? 1 : 0), 7);
  for (let d = 6; d >= 0; d--) {
    const day = today - d;
    const inSpan = alive && day <= anchor && day > anchor - span;
    const isRest = restShown && day === profile.restDay && inSpan;
    dots.appendChild(el('i', isRest ? 'rest' : inSpan ? 'on' : ''));
  }
  strip.appendChild(dots);

  const btn = el('button');
  if (claimed) btn.appendChild(icon('check'));
  else { btn.appendChild(document.createTextNode(`+${nextReward} `)); btn.appendChild(coinImg()); }
  btn.disabled = claimed;
  btn.addEventListener('click', () => {
    if (profile.lastGiftDay === today) return;
    const g = giftStreakState(today);
    let restUsed = false;
    if (g.gap === 1) profile.streakCount = (profile.streakCount || 0) + 1;
    else if (g.alive && g.restPending) { profile.streakCount = (profile.streakCount || 0) + 1; profile.restDay = g.last + 1; restUsed = true; }
    else profile.streakCount = 1;
    profile.lastGiftDay = today;
    const reward = streakRewardFor(profile.streakCount);
    profile.coins += reward;
    updateCoinUI(); saveSoon();
    Analytics.track('gift_claim', { streak: profile.streakCount, reward, rest_used: restUsed });
    Sound.colorDone();
    {
      const msg = document.createDocumentFragment();
      msg.appendChild(document.createTextNode(`+${reward} `));
      msg.appendChild(coinImg());
      msg.appendChild(document.createTextNode(' ' + (restUsed ? tr('Rest day used, streak kept')
        : profile.streakCount > 1 ? tr('{n}-day streak!', { n: profile.streakCount }) : tr('See you tomorrow!'))));
      toast(msg);
    }
    buildGiftStrip();
  });
  strip.appendChild(btn);
}

// Small painted circle for a shelf: the same art as its category circle,
// rendered once per shelf and reused as an <img> (no emoji, no new art).
function catDot(cat, px) {
  const d = el('i', 'cdot');
  d.style.width = d.style.height = px + 'px';
  d.style.background = (CATS[cat] && CATS[cat].bg) || 'var(--chipbg)';
  const sample = LEVELS.find((l) => l.cat === cat && thumbOf(l));
  if (sample) { const im = new Image(); im.alt = ''; im.decoding = 'async'; im.src = thumbOf(sample); d.appendChild(im); }
  return d;
}
// painting name, with a Phosphor tick in front once it is finished
function levelName(level, done) {
  const nm = el('div', 'nm');
  if (done) nm.appendChild(icon('check', 'tick'));
  nm.appendChild(document.createTextNode(level.name));
  return nm;
}

// circular category quick-nav: a tap selects that category and brings the grid to the top
function buildCatCircles() {
  let rowEl = $('catCircles');
  if (!rowEl) {
    rowEl = el('div'); rowEl.id = 'catCircles';
    $('giftStrip').after(rowEl);
  }
  rowEl.replaceChildren();
  for (const cat of Object.keys(CATS).filter((c) =>
      c !== 'myphotos' && LEVELS.some((l) => l.cat === c))) {
    const sample = LEVELS.find((l) => l.cat === cat && thumbOf(l)) || LEVELS.find((l) => l.cat === cat);
    const btn = el('button', 'ccirc');
    btn.dataset.cat = cat;
    const cir = el('div', 'cir');
    cir.style.background = CATS[cat].bg;
    if (thumbOf(sample)) { const im = new Image(); im.alt = ''; im.decoding = 'async'; im.src = thumbOf(sample); cir.appendChild(im); }
    else { const cv = makeCanvas(sample.width, sample.height); drawThumb(cv, sample, true); cir.appendChild(cv); }
    btn.appendChild(cir);
    btn.appendChild(el('div', 'lbl', CATS[cat].label));
    btn.addEventListener('click', () => setHomeChip(cat, 'circle'));
    rowEl.appendChild(btn);
  }
  // trailing nav circle: the player's own photos
  const pbtn = el('button', 'ccirc');
  pbtn.dataset.cat = 'myphotos';
  const pcir = el('div', 'cir');
  pcir.style.background = 'var(--chipbg)';
  pcir.appendChild(icon('camera', 'xl'));
  pbtn.appendChild(pcir);
  pbtn.appendChild(el('div', 'lbl', 'My Photos'));
  pbtn.addEventListener('click', () => setHomeChip('myphotos', 'circle'));
  rowEl.appendChild(pbtn);
}

// hero carousel: auto-rotating promo slides (continue / daily / featured pack)
let heroTimer = null, heroIdx = 0;
function buildHero() {
  const wrap = $('heroWrap');
  wrap.replaceChildren();
  clearInterval(heroTimer);
  heroIdx = 0;

  const slides = [];
  const summaries = LEVELS.map((l) => ({ l, s: levelProgressSummary(l) }));

  // 0. limited event: always first while live
  const ev0 = activeEvent();
  if (ev0 && profile.imagesCompleted >= 2) {   // S2: no event slide before 2 finished paintings
    const evLvls = LEVELS.filter((l) => l.cat === ev0.cat);
    slides.push({
      kind: 'event', cls: 'hero-pack', label: 'LIMITED EVENT', ico: 'clock', name: ev0.label,
      sub: tr('A limited collection, ends in {n} days', { n: eventDaysLeft(ev0) }),
      go: 'Play now', arts: evLvls.slice(0, 3).length >= 2 ? evLvls.slice(0, 3) : [evLvls[0]],
      onTap: () => setHomeChip(ev0.cat, 'hero'),
    });
  }

  // 1. Continue: most recently painted, unfinished
  const started = summaries.filter((e) => !e.s.done && e.s.pct > 0);
  started.sort((a, b) => b.s.ts - a.s.ts);
  const resume = started[0];
  let resumeSlide = null;
  if (resume) {
    slides.push(resumeSlide = {
      kind: 'continue', cls: 'hero-continue', label: 'CONTINUE PAINTING', name: resume.l.name,
      sub: tr('{n}% painted', { n: Math.max(1, Math.round(resume.s.pct * 100)) }) + ' · ' + (levelMinutes(resume.l) * (1 - resume.s.pct) >= 60 ? timeLabel(levelMinutes(resume.l) * (1 - resume.s.pct)) : tr('About {n} minutes left', { n: Math.max(1, Math.round(levelMinutes(resume.l) * (1 - resume.s.pct))) }))
        + (((progFor(resume.l) || {}).sel) ? ' · ' + tr('you were on the {n}s', { n: progFor(resume.l).sel }) : ''),
      go: 'Resume', arts: [resume.l],
      onTap: () => { Analytics.track('resume', { pct: Math.round(resume.s.pct * 100), days_since: Math.floor((Date.now() - resume.s.ts) / 864e5), source: 'continue' }); openLevel(resume.l); },
    });
  }

  // 1b. Big paintings: the front door to the long ones, after two finished paintings
  const bigs = bigLevels();
  if (bigs.length && profile.imagesCompleted >= 2) {
    slides.push({
      kind: 'big', cls: 'hero-pack', label: tr('BIG PAINTINGS'), name: tr('Big paintings'),
      sub: tr('Long, detailed paintings'), go: 'Browse', arts: bigs.slice(0, 3),
      onTap: () => setHomeChip('big', 'hero'),
    });
  }

  // 2. Today's picture
  const daily = LEVELS.find((l) => l.id === todayLevelId());
  if (daily) {
    const ds = levelProgressSummary(daily);
    slides.push({
      kind: 'today', cls: 'hero-daily', label: daily.drop ? 'NEW TODAY' : "TODAY'S PICTURE",
      name: daily.name,
      sub: daily.drop ? 'Fresh from the studio today' : 'New paintings keep arriving',
      go: ds.done ? 'Done' : ds.pct > 0 ? 'Resume' : 'Play', goIco: ds.done ? 'check' : null,
      arts: [daily], onTap: () => openLevel(daily),
    });
  }

  // 3. Almost done: highest-progress unfinished (skip if it IS the resume)
  const almost = [...started].sort((a, b) => b.s.pct - a.s.pct)[0];
  if (almost && (!resume || almost.l.id !== resume.l.id) && almost.s.pct >= 0.3) {
    slides.push({
      kind: 'almost', cls: 'hero-continue', label: 'SO CLOSE!', name: almost.l.name,
      sub: tr('{n}% done, nearly finished', { n: Math.round(almost.s.pct * 100) }),
      go: 'Finish it', arts: [almost.l],
      onTap: () => openLevel(almost.l),
    });
  }

  // 4. Featured collection: rotates daily through the well-stocked shelves
  // (was hardcoded to Flowers back when that was the only full shelf)
  let featuredCat = null;
  // The feature banner is the first thing a new install sees, so the
  // rotation pool excludes the shelves that would contradict the listing.
  // Zodiac and Chinese Zodiac are big enough to pass the >=3 test and were
  // winning odd days — a cottage icon that opens onto an Aries banner is
  // the same mismatch the shelf order was reordered to fix. They stay in
  // the library; they just do not get to be the shop window.
  const OFF_BRAND_HERO = ['myphotos', 'zodiac', 'cnyzodiac', 'kawaii', 'starter'];
  const featurable = Object.keys(CATS).filter((c) =>
    !OFF_BRAND_HERO.includes(c) && LEVELS.filter((l) => l.cat === c).length >= 3);
  if (featurable.length) {
    // The feature slot leans HOUSE, for the same reason the shelf order
    // does: it is the first thing a new install sees and it should confirm
    // they opened the app the listing sold them. Odd days still rotate the
    // whole catalog, so nothing gets buried.
    const day = Math.floor(Date.now() / 86400000);
    const houseFirst = ['homes', 'interiors', 'farmhouse'].filter(
      (c) => LEVELS.filter((l) => l.cat === c).length >= 3);
    featuredCat = (day % 2 === 0 && houseFirst.length)
      ? houseFirst[Math.floor(day / 2) % houseFirst.length]
      : featurable[day % featurable.length];
    const fl = LEVELS.filter((l) => l.cat === featuredCat);
    slides.push({
      kind: 'featured', cls: 'hero-pack',
      label: tr('FEATURED COLLECTION'),
      name: CATS[featuredCat].label,
      sub: 'A collection to lose yourself in', go: 'Explore',
      arts: [fl[1], fl[0], fl[2]].filter(Boolean),
      onTap: () => setHomeChip(featuredCat, 'hero'),
    });
  }

  // 5. Category spotlight, rotating daily through the OTHER categories
  const others = Object.keys(CATS).filter((c) =>
    c !== featuredCat && c !== 'myphotos' && c !== 'starter' && LEVELS.some((l) => l.cat === c));
  if (others.length) {
    const cat = others[Math.floor(Date.now() / 86400000) % others.length];
    const catLvls = LEVELS.filter((l) => l.cat === cat);
    slides.push({
      kind: 'spotlight', cls: 'hero-daily', label: tr('COLLECTION'),
      name: CATS[cat].label,
      sub: 'Something quiet to paint',
      go: 'Browse', arts: catLvls.slice(0, 3), onTap: () => setHomeChip(cat, 'hero'),
    });
  }

  // 6. Start something new: a fresh untouched picture
  // Prefer an untouched HOUSE picture — same reason as the feature slot.
  const freshAll = summaries.filter((e) => !e.s.done && e.s.pct === 0 && e.l.cat !== 'myphotos');
  const HOUSEY = ['homes', 'interiors', 'farmhouse', 'botanical', 'stilllife'];
  const freshHouse = freshAll.filter((e) => HOUSEY.includes(e.l.cat));
  const fresh = freshHouse.length ? freshHouse : freshAll;
  if (fresh.length) {
    const pick = fresh[Math.floor(Date.now() / 86400000 * 7) % fresh.length];
    slides.push({
      kind: 'fresh', cls: 'hero-pack', label: 'START SOMETHING NEW', name: pick.l.name,
      sub: 'Untouched and waiting for color', go: 'Start',
      arts: [pick.l], onTap: () => openLevel(pick.l),
    });
  }

  // S5: a painting in progress leads Home; the event follows it
  if (resumeSlide) { const k = slides.indexOf(resumeSlide); if (k > 0) { slides.splice(k, 1); slides.unshift(resumeSlide); } }

  // New player: steer the very first tap into a tiny starter painting. It
  // leads the carousel (after Continue, if they already have a painting open).
  const st = nextStarter();
  if (st) {
    const first = profile.imagesCompleted === 0 && !resume;
    slides.splice(first || !resumeSlide ? 0 : slides.indexOf(resumeSlide) + 1, 0, {
      kind: first ? 'first' : 'starter', cls: 'hero-pack',
      label: first ? tr('YOUR FIRST PAINTING') : tr('QUICK PAINTING'),
      name: st.name,
      sub: first ? timeLabel(levelMinutes(st)) : 'Small and quick, finished in minutes', go: 'Start',
      arts: [st], onTap: () => openLevel(st),
    });
    // the same painting is not both "Your first painting" and "Today's picture"
    for (let i = slides.length - 1; i >= 0; i--) if (slides[i].kind === 'today' && slides[i].arts[0] && slides[i].arts[0].id === st.id && slides.some((x) => x.kind === 'first' || x.kind === 'starter')) slides.splice(i, 1);
  }

  // a tapped reminder lands here with its painting first
  const fl = homeFocusId && LEVELS.find((l) => l.id === homeFocusId);
  if (fl && !levelProgressSummary(fl).done) {
    for (let i = slides.length - 1; i >= 0; i--) if (slides[i].arts.length === 1 && slides[i].arts[0].id === fl.id) slides.splice(i, 1);
    slides.unshift({
      kind: 'today', cls: 'hero-daily', label: fl.drop ? 'NEW TODAY' : "TODAY'S PICTURE", name: fl.name,
      sub: fl.drop ? 'Fresh from the studio today' : 'New paintings keep arriving',
      go: 'Play', arts: [fl], onTap: () => openLevel(fl),
    });
  }
  if (!slides.length) return;

  const car = el('div'); car.id = 'heroCar';
  const track = el('div'); track.id = 'heroTrack';
  for (const sl of slides) {
    const sbtn = el('button', 'hero-slide ' + sl.cls);
    // full-bleed art: 1\u20133 paintings split the banner width and cover their
    // share, so the slide is filled edge to edge at any viewport size
    const bg = el('div', 'hero-bg');
    // one painting fills the banner (full art, loaded for the first two slides only); two or
    // three share it (384 px thumbnails). Paintings with no art (own photos) are drawn from cells.
    for (const lv of sl.arts.slice(0, 3)) {
      const t = thumbOf(lv);
      if (!t) { const c = makeCanvas(lv.width, lv.height); drawThumb(c, lv, true); bg.appendChild(c); continue; }
      const im = new Image(); im.alt = ''; im.decoding = 'async';
      im.dataset.src = sl.arts.length === 1 ? (lv.art || t) : t;
      bg.appendChild(im);
    }
    sbtn.appendChild(bg);
    const info = el('div', 'hero-info');
    const lab = el('div', 'hero-label');
    if (sl.ico) lab.appendChild(icon(sl.ico));
    lab.appendChild(document.createTextNode(sl.label));
    info.appendChild(lab);
    info.appendChild(el('div', 'hero-name', sl.name));
    info.appendChild(el('div', 'hero-sub', sl.sub));
    const go = el('div', 'hero-go');
    if (sl.goIco) go.appendChild(icon(sl.goIco));
    go.appendChild(document.createTextNode(sl.go));
    info.appendChild(go);
    sbtn.appendChild(info);
    sbtn.addEventListener('click', () => {
      Analytics.track('home_hero_tap', { slide: sl.kind, pos: slides.indexOf(sl) });
      sl.onTap();
    });
    track.appendChild(sbtn);
  }
  car.appendChild(track);
  const dots = el('div'); dots.id = 'heroDots';
  slides.forEach(() => dots.appendChild(el('i')));
  car.appendChild(dots);
  wrap.appendChild(car);

  const hydrate = (i) => track.children[i % slides.length].querySelectorAll('img[data-src]').forEach((im) => { im.src = im.dataset.src; im.removeAttribute('data-src'); });
  const setIdx = (i) => {
    heroIdx = i % slides.length;
    hydrate(heroIdx); hydrate(heroIdx + 1);
    track.style.transform = `translateX(-${heroIdx * 100}%)`;
    [...dots.children].forEach((d, k) => d.classList.toggle('on', k === heroIdx));
  };
  setIdx(0);
  if (slides.length > 1 && !REDUCED_MOTION) {
    // a brand-new player stays on "Your first painting" until painting 1 starts (swiping still works)
    const pinFirst = slides[0] && slides[0].kind === 'first';
    heroTimer = setInterval(() => {
      if (document.hidden || !$('gallery').classList.contains('active')) return;
      if (profile.imagesCompleted < 2) return;
      if (slides[heroIdx] && slides[heroIdx].kind === 'continue') return;   // S5: Continue stays put
      if (pinFirst && heroIdx === 0 && profile.imagesCompleted === 0 && !LEVELS.some((l) => levelProgressSummary(l).pct > 0)) return;
      setIdx(heroIdx + 1);
    }, 4600);
  }
}

const thumbCache = new Map();
function drawThumb(cv, level, colored, cellsOverride) {
  if (!cellsOverride) {
    // cache full renders (per-cell loops are the gallery's hot path);
    // key includes fill count so progress patches invalidate naturally
    const saved = progFor(level);
    const key = `${level.id}|${colored ? 'c' : 'p'}|${saved ? saved.fc || 0 : 0}`;
    let src = thumbCache.get(key);
    if (!src) {
      src = makeCanvas(level.width, level.height);
      drawThumbRaw(src, level, colored);
      if (thumbCache.size > 220) thumbCache.clear();
      thumbCache.set(key, src);
    }
    const c = cv.getContext('2d');
    c.clearRect(0, 0, cv.width, cv.height);
    c.drawImage(src, 0, 0);
    return;
  }
  drawThumbRaw(cv, level, colored, cellsOverride);
}
function drawThumbRaw(cv, level, colored, cellsOverride) {
  // colored=true → full color (done pictures, promo cards).
  // otherwise: B&W image, with the player's actual painted cells in color —
  // the lobby doubles as a progress map ("my color spreads over the photo").
  // cellsOverride: an animation frame's cells (same grid + palette).
  const c = cv.getContext('2d');
  const cells = cellsOverride || decodeCells(level.cells);
  let filled = null;
  if (!colored) {
    const f = Engine.Prog.filledArray(progFor(level), cells);
    if (f && f.length === cells.length) filled = f;
  }
  // raw pixel buffer: one putImageData instead of a fillRect per cell
  if (!cells.length) return;   // corrupt data → keep the canvas blank
  const W = level.width;
  const rgb = level.palette.map((p) => hexRGB(p.hex));
  const bw = level.palette.map((p) =>
    Math.round(96 + luminance(p.hex) * 140));   // wide-range B&W
  const img = c.createImageData(W, cells.length / W);
  const d = img.data;
  for (let i = 0; i < cells.length; i++) {
    const n = cells[i];
    if (!n) continue;
    const o = i * 4;
    if (colored || (filled && filled[i])) {
      const p = rgb[n - 1];
      d[o] = p[0]; d[o + 1] = p[1]; d[o + 2] = p[2];
    } else {
      d[o] = d[o + 1] = d[o + 2] = bw[n - 1];
    }
    d[o + 3] = 255;
  }
  c.putImageData(img, 0, 0);
}

// ---------------------------------------------------------------- search
// Searches are logged to the local Analytics buffer. The valuable signal
// is the EMPTY ones: "nine people searched 'butterfly' and found nothing"
// is a direct instruction to the art pipeline. Logging is debounced so a
// query is recorded once the player stops typing, not per keystroke, and
// nothing leaves the device today.
let searchTimer = null;

// "butterfly" must find a painting keyworded "butterflies" — a plain
// substring test cannot bridge singular and plural, so try both forms.
function queryForms(s) {
  const v = new Set([s]);
  if (s.endsWith('y')) v.add(s.slice(0, -1) + 'ies');
  if (s.endsWith('ies')) v.add(s.slice(0, -3) + 'y');
  if (s.endsWith('es')) v.add(s.slice(0, -2));
  if (s.endsWith('s')) v.add(s.slice(0, -1)); else v.add(s + 's');
  return [...v];
}

// Relevance: 0 a word of the title starts with the query, 1 the shelf name matches,
// 2 a whole keyword matches, 3 any other substring (title, keywords). "cat" gives cats first.
function matchLevels(q) {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const forms = queryForms(s);
  const hit = (hay) => forms.some((f) => hay.includes(f));
  const out = [];
  LEVELS.forEach((l, idx) => {
    const cat = (CATS[l.cat] && CATS[l.cat].label) || '';
    const catEn = (CATS[l.cat] && CATS[l.cat].labelEn) || '';
    const names = [l.name, l.nameEn || ''].map((x) => x.toLowerCase());
    const kw = (l.kw || '').toLowerCase();
    let rank = -1;
    if (names.some((n) => n.split(/[^\p{L}\p{N}]+/u).some((w) => forms.some((f) => w.startsWith(f))))) rank = 0;
    else if (hit(cat.toLowerCase()) || hit(catEn.toLowerCase())) rank = 1;
    else if (kw.split(/[^\p{L}\p{N}]+/u).some((w) => forms.includes(w))) rank = 2;
    else if (names.some(hit) || hit(kw)) rank = 3;
    if (rank >= 0) out.push({ l, rank, idx });
  });
  return out.sort((a, b) => a.rank - b.rank || a.idx - b.idx).map((x) => x.l);
}

function runSearch(q) {
  const body = $('searchBody');
  body.replaceChildren();
  $('searchBox').classList.toggle('has-text', !!q.trim());

  if (!q.trim()) {                       // resting state: browse by shelf
    body.appendChild(el('div', 'hint', 'Browse by collection'));
    const chips = el('div', 'scat-chips');
    for (const cat of Object.keys(CATS)) {
      const n = LEVELS.filter((l) => l.cat === cat).length;
      if (!n) continue;
      const c = el('button', 'scat-chip');
      c.appendChild(catDot(cat, 24));
      c.appendChild(document.createTextNode(CATS[cat].label));
      c.addEventListener('click', () => {
        showScreen('gallery');
        setHomeChip(cat, 'search');
      });
      chips.appendChild(c);
    }
    body.appendChild(chips);
    return;
  }

  const hits = matchLevels(q);
  if (!hits.length) {
    const empty = el('div');
    empty.id = 'searchEmpty';
    { const big = el('div', 'big'); big.appendChild(icon('magnifying-glass')); empty.appendChild(big); }
    empty.appendChild(el('p', 'about-p', tr('No paintings match “{q}”.', { q: q.trim() })));
    empty.appendChild(el('p', 'about-p', 'Try a colour, a place, or a season.'));
    body.appendChild(empty);
  } else {
    const grid = el('div', 'sr-grid');
    for (const level of hits) {
      const st = homeStateOf(level), sm = hgSum(level);
      const card = el('button', 'sr-card');
      card.setAttribute('aria-label', level.name);
      const face = el('span', 'sr-face');
      const src = thumbOf(level);
      if (src) {
        face.style.backgroundColor = domColorOf(level);
        const im = new Image(); im.alt = ''; im.decoding = 'async'; im.src = src;
        if (level.art && src !== level.art) im.onerror = () => { im.onerror = null; im.src = level.art; };
        face.appendChild(im);
      } else {
        const cv = makeCanvas(level.width, level.height);
        drawThumb(cv, level, true);
        face.appendChild(cv);
      }
      if (st === 'locked') { const w = el('span', 'hg-watch'); w.append(el('i'), document.createTextNode('Watch')); face.appendChild(w); }
      if (st === 'progress') {
        const pr = el('span', 'hg-prog'), pc = Math.max(1, Math.round(sm.pct * 100));
        const ring = svgEl('svg', { viewBox: '0 0 20 20' });
        ring.append(svgEl('circle', { class: 'tr', cx: 10, cy: 10, r: 7 }),
          svgEl('circle', { class: 'fi', cx: 10, cy: 10, r: 7, 'stroke-dasharray': 44, 'stroke-dashoffset': (44 * (1 - sm.pct)).toFixed(1) }));
        pr.append(ring, el('span', '', pc + '%')); face.appendChild(pr);
      }
      if (st === 'done') { const d = el('span', 'hg-done'); d.appendChild(icon('check')); face.appendChild(d); }
      card.append(face, el('span', 'sr-nm', level.name));
      card.addEventListener('click', () => openLevel(level));
      grid.appendChild(card);
    }
    body.appendChild(grid);
  }

  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    Analytics.track('search', { q: q.trim().slice(0, 40), hits: hits.length });
    if (!hits.length) Analytics.track('search_empty', { q: q.trim().slice(0, 40) });
  }, 700);
}

$('btnSearch').addEventListener('click', () => showScreen('search'));
$('btnSearchBack').addEventListener('click', () => showScreen('gallery'));
$('searchInput').addEventListener('input', (e) => runSearch(e.target.value));
$('searchClear').addEventListener('click', () => {
  $('searchInput').value = '';
  runSearch('');
  $('searchInput').focus();
});

// ---------------------------------------------------------------- my gallery
// Finished paintings hung on a wall — the "I'd hang this" promise made
// literal. Promo art (the real painting) in a gilded frame and cream mat,
// newest first, with a museum placard underneath.
function prettyDate(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleDateString(window.DATE_LOCALE,
      { year: 'numeric', month: 'long', day: 'numeric' });
  } catch { return ''; }
}

function buildWall() {
  const grid = $('wallGrid');
  grid.replaceChildren();
  const done = LEVELS
    .map((l) => ({ l, s: levelProgressSummary(l) }))
    .filter((e) => e.s.done)
    .sort((a, b) => b.s.ts - a.s.ts);

  $('wallCount').textContent = done.length
    ? (done.length === 1 ? tr('1 painting') : tr('{n} paintings', { n: done.length }))
    : 'Nothing hung yet';

  // earned collection badges — permanent trophies above the wall
  let sets = $('wallSets');
  if (!sets) {
    sets = el('div'); sets.id = 'wallSets';
    grid.parentNode.insertBefore(sets, grid);
  }
  sets.replaceChildren();
  const earned = Object.keys(profile.setsEarned || {})
    .filter((c) => CATS[c]).sort((a, b) => profile.setsEarned[a] - profile.setsEarned[b]);
  for (const c of earned) {
    const chip = el('span', 'setbadge');
    chip.appendChild(catDot(c, 22));
    chip.appendChild(el('b', '', CATS[c].label));
    sets.appendChild(chip);
  }
  sets.style.display = earned.length ? '' : 'none';

  if (!done.length) {
    const empty = el('div');
    empty.id = 'wallEmpty';
    empty.appendChild(el('div', 'ghost-frame'));
    empty.appendChild(el('p', 'about-p', 'Your finished paintings will hang here.'));
    empty.appendChild(el('p', 'about-p', 'Complete one to begin your collection.'));
    grid.appendChild(empty);
    return;
  }

  for (const { l, s } of done) {
    const piece = el('button', 'artpiece');
    const frame = el('div', 'artframe');
    const mat = el('div', 'artmat');
    const cv = makeCanvas(l.width, l.height);
    drawPromoThumb(cv, l);              // the real artwork, not the grid
    mat.appendChild(cv);
    frame.appendChild(mat);
    piece.appendChild(frame);
    const placard = el('div', 'artplacard');
    placard.appendChild(el('div', 'nm', l.name));
    placard.appendChild(el('div', 'dt', prettyDate(s.ts)));
    piece.appendChild(placard);
    piece.addEventListener('click', () => openArtView(l, s.ts));
    const rb = el('span', 'artreplay');
    rb.setAttribute('role', 'button');
    rb.setAttribute('aria-label', tr('Watch replay'));
    rb.appendChild(replayIcon(16));
    rb.addEventListener('click', (e) => { e.stopPropagation(); Replay.open(l, 'wall'); });
    frame.appendChild(rb);
    grid.appendChild(piece);
  }
}

let artViewLevel = null;
function openArtView(level, ts) {
  artViewLevel = level;
  const cv = $('artViewCanvas');
  cv.width = level.width; cv.height = level.height;   // sized before fallback
  drawPromoThumb(cv, level, 1024);
  $('artViewName').textContent = level.name;
  $('artViewDate').textContent = ts ? tr('Finished {date}', { date: prettyDate(ts) }) : '';
  $('artView').classList.add('open');
  Analytics.track('wall_view', { id: level.id });
}

// Share any finished painting (the win panel shares the live board instead)
function shareArtwork(level) {
  if (!level) return;
  const S = 1200;
  const h = Math.max(1, Math.round(S * level.height / level.width));
  const out = makeCanvas(S, h + 100);
  const o = out.getContext('2d');
  o.fillStyle = '#fbfaf6';
  o.fillRect(0, 0, out.width, out.height);
  const src = makeCanvas(level.width, level.height);
  drawPromoThumb(src, level, S);
  o.imageSmoothingEnabled = true;
  o.imageSmoothingQuality = 'high';
  o.drawImage(src, 0, 0, S, h);
  o.fillStyle = '#6b8f71';
  o.font = '700 40px Georgia, serif';
  o.textAlign = 'center';
  o.fillText('Cozy Homes', S / 2, h + 64);
  out.toBlob(async (blob) => {
    if (!blob) return;
    const file = new File([blob], 'serene-canvas.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: level.name }); } catch {}
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'serene-canvas.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    Analytics.track('wall_share', { id: level.id });
  });
}

$('btnWall').addEventListener('click', () => showScreen('wall'));
$('btnWallBack').addEventListener('click', () => showScreen('gallery'));
$('artViewClose').addEventListener('click', () => $('artView').classList.remove('open'));
$('artViewShare').addEventListener('click', () => shareArtwork(artViewLevel));

// ---------------------------------------------------------------- photo import
// Turns any photo into a playable level ENTIRELY on-device: median-cut
// quantization + 4x majority pooling + despeckle — the Python pipeline
// (pipeline/make_levels.py) ported to canvas. The photo never leaves the phone.
const PhotoImport = {
  SIZES: { easy: { dim: 44, k: 12 }, classic: { dim: 64, k: 14 }, epic: { dim: 84, k: 16 } },
  draft: null,   // { img, size, level }

  async fromFile(file) {
    try {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.src = url;                       // <img> decode auto-applies EXIF orientation
      await img.decode();
      URL.revokeObjectURL(url);
      this.draft = { img, size: 'classic' };
      this.process();
      document.querySelectorAll('#photoSizes .chip').forEach((c) =>
        c.classList.toggle('on', c.dataset.ps === 'classic'));
      $('photoSheet').classList.add('open');
      Analytics.track('photo_pick', {});
    } catch (e) {
      bufferError({ m: 'photo load: ' + e.message });
      toast("Couldn't read that photo. Try another?");
    }
  },

  process() {
    const { img, size } = this.draft;
    const { dim, k } = this.SIZES[size];
    const t = performance.now();
    this.draft.level = this.quantize(img, dim, k);
    if (performance.now() - t > 250) Analytics.track('photo_slow', { ms: Math.round(performance.now() - t) });
    // preview at native cell resolution, CSS-upscaled pixelated
    const lv = this.draft.level;
    const pv = $('photoPreview');
    pv.width = lv.width; pv.height = lv.height;
    drawThumbRaw(pv, lv, true);
    pv.style.aspectRatio = `${lv.width} / ${lv.height}`;
    $('photoStats').textContent =
      `${lv.width}\u00D7${lv.height}, ${lv.palette.length} colors, ` +
      tr('{n} cells', { n: lv.palette.reduce((a, b) => a + b.count, 0).toLocaleString() });
  },

  quantize(img, maxDim, k) {
    const OS = 4;
    const scale = maxDim / Math.max(img.naturalWidth, img.naturalHeight);
    const gw = Math.max(8, Math.round(img.naturalWidth * scale));
    const gh = Math.max(8, Math.round(img.naturalHeight * scale));
    const hw = gw * OS, hh = gh * OS;

    // progressive downscale: halve repeatedly (single giant drawImage steps
    // box-filter with directional artifacts = the "smearing")
    let src = img, sw = img.naturalWidth, sh = img.naturalHeight;
    while (sw / 2 > hw && sh / 2 > hh) {
      const step = makeCanvas(Math.round(sw / 2), Math.round(sh / 2));
      const sx2 = step.getContext('2d');
      sx2.imageSmoothingEnabled = true;
      sx2.imageSmoothingQuality = 'high';
      sx2.drawImage(src, 0, 0, step.width, step.height);
      src = step; sw = step.width; sh = step.height;
    }
    const c = makeCanvas(hw, hh);
    const cx = c.getContext('2d', { willReadFrequently: true });
    cx.imageSmoothingEnabled = true;
    cx.imageSmoothingQuality = 'high';
    cx.filter = 'blur(0.6px) saturate(1.12) contrast(1.04)';   // fuse JPEG noise, gentle pop
    cx.drawImage(src, 0, 0, hw, hh);
    const px = cx.getImageData(0, 0, hw, hh).data;
    const nPx = hw * hh;

    // 1. median cut for the initial palette
    let box = new Array(nPx);
    for (let i = 0, j = 0; i < px.length; i += 4, j++)
      box[j] = (px[i] << 16) | (px[i + 1] << 8) | px[i + 2];
    let boxes = [box], _mc = 0;
    while (boxes.length < k) {
      if (++_mc > 100) break;   // safety: median cut is bounded by k anyway
      boxes.sort((a, b) => b.length - a.length);
      const big = boxes[0];
      if (big.length < 8) break;
      const mins = [255, 255, 255], maxs = [0, 0, 0];
      for (const v of big) {
        const r = v >> 16, g = (v >> 8) & 255, b2 = v & 255;
        if (r < mins[0]) mins[0] = r; if (r > maxs[0]) maxs[0] = r;
        if (g < mins[1]) mins[1] = g; if (g > maxs[1]) maxs[1] = g;
        if (b2 < mins[2]) mins[2] = b2; if (b2 > maxs[2]) maxs[2] = b2;
      }
      const ranges = [maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]];
      const ch = ranges.indexOf(Math.max(...ranges));
      const shift = ch === 0 ? 16 : ch === 1 ? 8 : 0;
      big.sort((a, b) => ((a >> shift) & 255) - ((b >> shift) & 255));
      const mid = big.length >> 1;
      boxes = boxes.slice(1);
      boxes.push(big.slice(0, mid), big.slice(mid));
    }
    let palette = boxes.filter((b) => b.length).map((b) => {
      let r = 0, g = 0, b2 = 0;
      for (const v of b) { r += v >> 16; g += (v >> 8) & 255; b2 += v & 255; }
      return [r / b.length, g / b.length, b2 / b.length];
    });

    // 2. k-means refinement (2 rounds) — median-cut centroids drift muddy on
    // photos; Lloyd steps sharpen them noticeably
    const assign = new Uint8Array(nPx);
    const nearest = (r, g, b2) => {
      let best = 0, bd = Infinity;
      for (let pi = 0; pi < palette.length; pi++) {
        const d = (r - palette[pi][0]) ** 2 + (g - palette[pi][1]) ** 2 + (b2 - palette[pi][2]) ** 2;
        if (d < bd) { bd = d; best = pi; }
      }
      return best;
    };
    // k-means centroids: 2 refine rounds on a sampled subset (fast + stable)
    const STRIDE = nPx > 40000 ? 3 : 1;
    for (let round = 0; round < 2; round++) {
      const sums = palette.map(() => [0, 0, 0, 0]);
      for (let j = 0; j < nPx; j += STRIDE) {
        const o = j * 4;
        const best = nearest(px[o], px[o + 1], px[o + 2]);
        const su = sums[best];
        su[0] += px[o]; su[1] += px[o + 1]; su[2] += px[o + 2]; su[3]++;
      }
      palette = palette.map((old, pi) => {
        const su = sums[pi];
        return su[3] ? [su[0] / su[3], su[1] / su[3], su[2] / su[3]] : old;
      });
    }
    palette = palette.map((p2) => p2.map(Math.round));
    // final full-resolution assignment (every subpixel) for the majority vote
    for (let j = 0; j < nPx; j++) {
      const o = j * 4;
      assign[j] = nearest(px[o], px[o + 1], px[o + 2]);
    }

    // 3. per-cell MAJORITY VOTE of subpixel assignments — averaging RGB then
    // snapping created edge halos + gradient salt-and-pepper (the "grain")
    let cells = new Uint8Array(gw * gh);
    const votes = new Uint16Array(palette.length);
    for (let cy = 0; cy < gh; cy++) for (let cx2 = 0; cx2 < gw; cx2++) {
      votes.fill(0);
      for (let sy = 0; sy < OS; sy++) for (let sx = 0; sx < OS; sx++)
        votes[assign[(cy * OS + sy) * hw + cx2 * OS + sx]]++;
      let best = 0;
      for (let pi = 1; pi < votes.length; pi++) if (votes[pi] > votes[best]) best = pi;
      cells[cy * gw + cx2] = best + 1;
    }

    // 4. merge near-identical palette entries
    const remap = new Array(palette.length + 1).fill(0).map((_, i) => i);
    for (let i = 0; i < palette.length; i++) for (let j = i + 1; j < palette.length; j++) {
      if (remap[j + 1] !== j + 1) continue;
      const d = Math.hypot(palette[i][0] - palette[j][0], palette[i][1] - palette[j][1], palette[i][2] - palette[j][2]);
      if (d < 16) remap[j + 1] = remap[i + 1];
    }
    cells = cells.map((v) => remap[v]);

    // 5. one 3x3 mode-smoothing pass: kills residual speckle, preserves edges
    const smoothed = new Uint8Array(cells);
    const counts9 = {};
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      const i = y * gw + x;
      const me = cells[i];
      let meCount = 0;
      for (const key in counts9) delete counts9[key];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const v = cells[ny * gw + nx];
        counts9[v] = (counts9[v] || 0) + 1;
        if (v === me) meCount++;
      }
      if (meCount <= 2) {   // isolated: adopt the neighborhood's majority
        let top = me, tc = 0;
        for (const key in counts9) if (counts9[key] > tc) { tc = counts9[key]; top = +key; }
        smoothed[i] = top;
      }
    }
    cells = smoothed;

    // 6. despeckle: absorb regions under 4 cells into their dominant neighbor
    const seen = new Uint8Array(cells.length);
    for (let start2 = 0; start2 < cells.length; start2++) {
      if (seen[start2]) continue;
      const color = cells[start2];
      const region = [start2], queue = [start2];
      seen[start2] = 1;
      while (queue.length) {
        const i = queue.pop();
        const x = i % gw, y = (i / gw) | 0;
        for (const nb of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, y > 0 ? i - gw : -1, y < gh - 1 ? i + gw : -1]) {
          if (nb >= 0 && !seen[nb] && cells[nb] === color) { seen[nb] = 1; region.push(nb); queue.push(nb); }
        }
      }
      if (region.length < 4) {
        const border = {};
        for (const i of region) {
          const x = i % gw, y = (i / gw) | 0;
          for (const nb of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, y > 0 ? i - gw : -1, y < gh - 1 ? i + gw : -1]) {
            if (nb >= 0 && cells[nb] !== color) border[cells[nb]] = (border[cells[nb]] || 0) + 1;
          }
        }
        const top = Object.entries(border).sort((a, b) => b[1] - a[1])[0];
        if (top) for (const i of region) cells[i] = +top[0];
      }
    }

    // 7. renumber by count desc, drop unused
    const counts = {};
    for (const v of cells) counts[v] = (counts[v] || 0) + 1;
    const order = Object.keys(counts).map(Number).sort((a, b) => counts[b] - counts[a]);
    const newN = {};
    order.forEach((old, i) => { newN[old] = i + 1; });
    cells = cells.map((v) => newN[v]);
    const palOut = order.map((old, i) => ({
      n: i + 1,
      hex: '#' + palette[old - 1].map((v) => v.toString(16).padStart(2, '0')).join(''),
      count: counts[old],
    }));

    let bin = '';
    for (let i = 0; i < cells.length; i += 8192) bin += String.fromCharCode(...cells.slice(i, i + 8192));
    return { id: 'draft', name: 'My Photo', cat: 'myphotos', width: gw, height: gh, palette: palOut, cells: btoa(bin) };
  },

  create() {
    const lv = this.draft && this.draft.level;
    if (!lv) return;
    const n = userLevelCount() + 1;
    lv.id = 'user_' + Date.now().toString(36);
    lv.name = tr('My Photo {n}', { n });
    const ul = loadJSON('sp_user_levels', []);
    ul.push(lv);
    try {
      localStorage.setItem('sp_user_levels', JSON.stringify(ul));
    } catch (e) {
      bufferError({ m: 'photo save: ' + e.message });
      toast('Not enough space to save. Delete an old photo picture?');
      return;
    }
    LEVELS.push(lv);
    homeInvalidate();
    $('photoSheet').classList.remove('open');
    this.draft = null;
    Analytics.track('photo_create', { cells: lv.palette.reduce((a, b) => a + b.count, 0) });
    toast('Added to My Photos');
    openLevel(lv);
  },
};

$('photoFile').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (f) PhotoImport.fromFile(f);
});
document.querySelectorAll('#photoSizes .chip').forEach((c) =>
  c.addEventListener('click', () => {
    if (!PhotoImport.draft) return;
    PhotoImport.draft.size = c.dataset.ps;
    document.querySelectorAll('#photoSizes .chip').forEach((x) =>
      x.classList.toggle('on', x === c));
    PhotoImport.process();
    Sound.ac();
  }));
$('photoCreate').addEventListener('click', () => PhotoImport.create());

// ---------------------------------------------------------------- lobby life
// Attention wiggles: every few seconds ONE random on-screen unfinished card
// does a little jiggle — an invitation, never a chorus.
let lastWiggled = null;
function scheduleWiggle() {
  setTimeout(() => {
    scheduleWiggle();
    if (document.hidden || REDUCED_MOTION) return;
    if (!$('gallery').classList.contains('active')) return;
    const candidates = [...document.querySelectorAll('#shelves .hg-card:not([data-state="done"]):not(.create)')]
      .filter((c) => {
        const r = c.getBoundingClientRect();
        return r.bottom > 90 && r.top < innerHeight - 30;
      })
      .filter((c) => c !== lastWiggled);
    if (!candidates.length) return;
    const pick = candidates[(Math.random() * candidates.length) | 0];
    lastWiggled = pick;
    pick.classList.add('wiggle');
    setTimeout(() => pick.classList.remove('wiggle'), 1600);
    // characters with generated sprite frames really move (tongue/wink/wave)
  }, 2200 + Math.random() * 2200);   // organic, not metronomic
}
scheduleWiggle();

function playThumbAnim(card, lv, done) {
  const cv = card.querySelector('canvas');
  if (!cv) return;
  if (!lv._animCells) lv._animCells = lv.anim.map(decodeCells);
  const f1 = lv._animCells[0];
  if (!f1 || f1.length !== lv.width * lv.height) return;
  // two-beat loop: frame → base → frame → base (wag-wag / wink-wink)
  [f1, null, f1, null].forEach((frame, k) =>
    setTimeout(() => {
      try { drawThumb(cv, lv, done, frame || undefined); } catch { /* cosmetic */ }
    }, 160 + k * 470));
}

// ---------------------------------------------------------------- UI wiring
function toast(msg, ms = 2200) {
  const t = $('toast');
  if (msg && msg.nodeType) t.replaceChildren(msg); else t.textContent = tr(msg);
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), ms);
}
function updateCoinUI() {
  $('coinCount').textContent = profile.coins;
  $('galleryCoinCount').textContent = profile.coins;
}
// ---- inventory + reward feedback -----------------------------------------
// The shop used to print a hardcoded "×1" beside every item. It read as an
// inventory count but was static markup, so watching a video changed nothing
// visible anywhere in the lobby — the reward WAS granted, it just had no way
// of showing. updateToolButtons() only writes the in-level toolbar badges,
// which you cannot see from the shop.
const BOOSTER_META = {
  bucket: { img: 'bucket', label: 'Bucket' },
  hint:   { img: 'wand',   label: 'Hint' },
  bomb:   { img: 'bomb',   label: 'Bomb' },
  brush:  { img: 'brush',  label: 'Brush' },
  coins:  { img: 'coin',   label: 'Coins' },
};
// Reward-sheet hero: the tool's own toolbar PNG, or a Phosphor glyph.
function setRewardIcon(kind) {
  const box = $('rewardIcon');
  const meta = BOOSTER_META[kind];
  if (meta) {
    const im = document.createElement('img');
    im.src = `icons/tools/${meta.img}.png`; im.alt = '';
    box.replaceChildren(im);
  } else box.replaceChildren(icon(kind === 'trophy' ? 'trophy-fill' : 'gift-fill'));
  box.classList.toggle('glyph', !meta);
}

function updateShopUI() {
  document.querySelectorAll('[data-own]').forEach((el) => {
    const n = profile.boosters[el.dataset.own] || 0;
    el.textContent = n ? tr('{n} in your kit', { n }) : tr('none yet');
    el.classList.toggle('zero', n === 0);
  });
}

// One place that grants, updates every surface, persists, and confirms.
function grantReward(kind, amount = 1) {
  const meta = BOOSTER_META[kind] || { label: kind };
  let total;
  if (kind === 'coins') {
    profile.coins += amount;
    total = `${profile.coins} coins total`;
  } else {
    profile.boosters[kind] = (profile.boosters[kind] || 0) + amount;
    total = tr('{n} in your kit', { n: profile.boosters[kind] });
  }
  updateCoinUI(); updateToolButtons(); updateShopUI();
  saveNow();          // persist immediately — not saveSoon(); a reward must
                      // survive the player closing the app straight after
  setRewardIcon(kind);
  $('rewardTitle').textContent = `+${amount} ${meta.label}`;
  $('rewardSub').textContent = kind === 'coins'
    ? 'Added to your balance' : 'Added to your painting kit';
  $('rewardTotal').textContent = total;
  $('rewardSheet').classList.add('open');
}

if ($('rewardOk')) {
  $('rewardOk').addEventListener('click',
    () => $('rewardSheet').classList.remove('open'));
}

function openStore() { updateShopUI(); $('storeSheet').classList.add('open'); }

function leavePainting() {
  saveNow(true);                   // before the ad, never after
  const id = G.level && G.level.id;
  // where people give up: progress and time on the painting at exit
  Analytics.track('level_exit', {
    id, done: !!G.done, cells: G.totalCells,
    pct: G.totalCells ? Math.round(100 * G.filledCount / G.totalCells) : 0,
    secs: G.openedAt ? Math.round((Date.now() - G.openedAt) / 1000) : null,
  });
  const lvl = G.level;
  const arrive = () => { showScreen('gallery'); Upsell.onGalleryArrive({ finished: false, level: lvl }); };
  if (Ads.interstitialDue('exit', id)) Ads.showInterstitial('exit', arrive, id);
  else arrive();
}
$('btnBack').addEventListener('click', leavePainting);
$('btnSettings').addEventListener('click', () => {
  syncSettingToggles();
  $('settingsSheet').classList.add('open');
});
$('coinPill').addEventListener('click', () => { profile.shopOpened = true; openStore(); });
$('btnBucket').addEventListener('click', () => armTool('bucket'));
$('btnHint').addEventListener('click', () => armTool('hint'));
$('btnBomb').addEventListener('click', () => armTool('bomb'));
$('btnBrush').addEventListener('click', () => armTool('brush'));
$('btnEraser').addEventListener('click', () => armTool('eraser'));
$('darkToggle').addEventListener('click', () => {
  profile.settings.dark = !profile.settings.dark;
  applyTheme();
  saveSoon();
});

// Backdrop tap goes through closeSheet() like every other close path. Doing
// classList.remove() directly left the sheet's history entry behind, so the
// next back press was silently eaten popping a dead entry.
document.querySelectorAll('.sheet-wrap').forEach((w) =>
  w.addEventListener('click', (e) => { if (e.target === w) closeSheet(w); }));

// ---- sheets must always be escapable ------------------------------------
// Backdrop-tap used to be the ONLY way out of a sheet. That fails whenever
// the sheet is tall enough to cover the backdrop (Settings, 855px on a
// 412x915 Pixel 7) and it is an invisible affordance even when it works.
// Two additions: a real close button on every sheet, and Android's back
// gesture closing the top sheet rather than leaving the app.
document.querySelectorAll('.sheet-wrap').forEach((w) => {
  const panel = w.querySelector('.sheet');
  if (!panel || panel.querySelector('.sheet-close') || panel.classList.contains('nox')) return;
  const btn = el('button', 'sheet-close');
  btn.appendChild(icon('x'));
  btn.setAttribute('aria-label', 'Close');
  btn.addEventListener('click', () => closeSheet(w));
  panel.insertBefore(btn, panel.firstChild);
});

// One history entry per open sheet, so the hardware/gesture back button
// pops the sheet. The app declares enableOnBackInvokedCallback="false", so
// back arrives here as a normal popstate.
let _sheetPopSuppress = 0;
// Open ORDER, which is not DOM order. Querying `.sheet-wrap.open` and taking
// the last match returns the last in the document — so with the reward card
// (declared early) stacked over the shop (declared later), back closed the
// shop and left the card floating. Track the order things actually opened.
const _sheetStack = [];
function topOpenSheet() {
  for (let i = _sheetStack.length - 1; i >= 0; i--) {
    const w = document.getElementById(_sheetStack[i]);
    if (w && w.classList.contains('open')) return w;
  }
  return null;
}
// Closing is just removing the class. History is reconciled centrally by the
// observer below, because there are a dozen places that close a sheet
// directly and any new one would otherwise silently desync history again.
function closeSheet(w) { w.classList.remove('open'); }
(function trackSheetHistory() {
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      const w = m.target;
      const open = w.classList.contains('open');
      if (open === (w.dataset.wasOpen === '1')) continue;   // class churn
      w.dataset.wasOpen = open ? '1' : '0';
      if (open) {
        _sheetStack.push(w.id);
        history.pushState({ sheet: w.id }, '');
      } else {
        const i = _sheetStack.lastIndexOf(w.id);
        if (i >= 0) _sheetStack.splice(i, 1);
        // Consume this sheet's history entry however it was closed (close button,
        // backdrop, "Got it", or any of the direct classList.remove call
        // sites. Skipped when the close came FROM a back press, where the
        // browser has already popped the entry for us.
        const fromPop = w.dataset.fromPop === '1';
        delete w.dataset.fromPop;
        if (!fromPop && history.state && history.state.sheet === w.id) {
          _sheetPopSuppress++;
          history.back();
        }
      }
    }
  });
  document.querySelectorAll('.sheet-wrap, #replayOverlay').forEach((w) => {
    w.dataset.wasOpen = w.classList.contains('open') ? '1' : '0';
    obs.observe(w, { attributes: true, attributeFilter: ['class'] });
  });
  // Back order: top sheet first, then out of any screen to the lobby, and
  // only then let Android close the app.
  addEventListener('popstate', () => {
    if (_sheetPopSuppress > 0) { _sheetPopSuppress--; return; }
    const w = topOpenSheet();
    if (w) {
      // Marked on the ELEMENT, not a plain flag: MutationObserver callbacks
      // are microtasks, so a flag set and cleared around this line would
      // already read false by the time the observer runs.
      w.dataset.fromPop = '1';
      w.classList.remove('open');
      return;
    }
    const active = document.querySelector('.screen.active');
    if (active && active.id !== 'gallery') {
      const home = () => {
        _navFromPop = true;
        showScreen('gallery');
        _navFromPop = false;
      };
      if (active.id === 'game' && $('winOverlay').classList.contains('open')) {
        $('btnHome').click();
        return;
      }
      if (active.id === 'game') {
        saveNow(true);                          // never lose a painting to a back press
        const gid = G.level && G.level.id;
        const glvl = G.level;
        const arrive = () => { home(); Upsell.onGalleryArrive({ finished: false, level: glvl }); };
        if (Ads.interstitialDue('exit', gid)) { Ads.showInterstitial('exit', arrive, gid); return; }
        arrive();
        return;
      }
      home();
    }
  });
})();

document.querySelectorAll('[data-buy]').forEach((b) =>
  b.addEventListener('click', () => {
    const what = b.dataset.buy;
    Analytics.track('shop_buy', { what });
    const cost = +b.dataset.cost;
    if (profile.coins < cost) { toast("A few more coins and it's yours"); return; }
    profile.coins -= cost;
    grantReward(what);          // handles inventory, every UI, save, confirm
  }));

// Watch-a-video buttons in the shop. "Free coins" used to sit on the
// data-buy path with a `what === 'ad'` branch that granted 15 coins WITHOUT
// showing an ad, and toasted "(ad placeholder)" in production — giving away
// the reward and earning nothing. It now goes through the same rewarded flow
// as everything else.
document.querySelectorAll('[data-adget]').forEach((b) =>
  b.addEventListener('click', () => {
    const kind = b.dataset.adget;
    Ads.showRewarded(kind, () => grantReward(kind, kind === 'coins' ? 15 : 1));
  }));

function syncSettingToggles() {
  $('setSound').classList.toggle('on', profile.settings.sound);
  $('setHaptics').classList.toggle('on', profile.settings.haptics);
  $('setSparkle').classList.toggle('on', profile.settings.sparkle);
  $('setBigNums').classList.toggle('on', profile.settings.bigNumbers);
  $('setDark').classList.toggle('on', !!profile.settings.dark);
  $('setLefty').classList.toggle('on', !!profile.settings.lefty);
  $('setPatterns').classList.toggle('on', !!profile.settings.patterns);
  $('setKeepDone').classList.toggle('on', !!profile.settings.keepDone);
  $('setGlassMode').textContent = glassModeLabel();
  if (G.level) applyGameClasses();
  document.querySelectorAll('.chip[data-fs]').forEach((c) =>
    c.classList.toggle('on', c.dataset.fs === profile.settings.fillSound));
  document.querySelectorAll('.chip[data-rs]').forEach((c) =>
    c.classList.toggle('on', c.dataset.rs === profile.settings.revealStyle));
  const rem = $('setReminders');
  if (rem) rem.classList.toggle('on', profile.settings.reminders);
  document.querySelectorAll('.chip[data-rt]').forEach((c) =>
    c.classList.toggle('on', c.dataset.rt === profile.settings.reminderTime));
  // the time choice only means something once reminders are on
  const timeRow = $('rowReminderTime');
  if (timeRow) timeRow.style.display = profile.settings.reminders ? '' : 'none';
}
if ($('setReminders')) {
  $('setReminders').addEventListener('click', async () => {
    if (profile.settings.reminders) await Notify.disable();
    else await Notify.enable();
    syncSettingToggles();
  });
}
document.querySelectorAll('.chip[data-rt]').forEach((c) =>
  c.addEventListener('click', () => {
    profile.settings.reminderTime = c.dataset.rt;
    saveNow();
    syncSettingToggles();
    Notify.reschedule();
  }));

// One-time soft ask, right after the player's FIRST finished painting is
// closed (the moment of most goodwill; most installs never reach a third
// launch). Never on top of the store-review prompt, a trophy, an ad or any
// open sheet: callers skip it when they raised one of those, and a skipped
// ask is simply retried after the next completion or at the next launch,
// because askedReminders is only set once the sheet is actually shown.
// Returns TRUE when it scheduled its sheet (the moment is taken: no other ask).
function maybeAskReminders() {
  if (profile.askedReminders || profile.settings.reminders) return false;
  if ((profile.imagesCompleted < 1 && !profile.welcomeDone) || !Notify.available()) return false;
  setTimeout(() => {
    if (document.querySelector('.sheet-wrap.open, #winOverlay.open')) return;
    if (profile.askedReminders) return;
    profile.askedReminders = true;
    saveNow();
    $('remindAsk').classList.add('open');
  }, 900);
  return true;
}
$('remindYes').addEventListener('click', async () => {
  $('remindAsk').classList.remove('open');
  await Notify.enable();
  syncSettingToggles();
});
$('remindNo').addEventListener('click', () => {
  $('remindAsk').classList.remove('open');
  Analytics.track('reminders_declined', {});
});
document.querySelectorAll('.chip[data-rs]').forEach((c) =>
  c.addEventListener('click', () => {
    profile.settings.revealStyle = c.dataset.rs;
    syncSettingToggles(); saveSoon();
    if (G.level) {
      if (G.level.art) loadLevelArt(G.level);   // may still be in flight
      applyRevealStyle();                        // falls back until it lands
    }
  }));
document.querySelectorAll('.chip[data-fs]').forEach((c) =>
  c.addEventListener('click', () => {
    profile.settings.fillSound = c.dataset.fs;
    syncSettingToggles(); saveSoon();
    if (c.dataset.fs === 'music' && $('game').classList.contains('active')) Music.start();
    else if (c.dataset.fs !== 'music') Music.stop();
    Sound.combo = 0; Sound.lastTick = 0;   // clean single-note preview
    Sound.tick(G.selected || 1);
  }));
for (const [id, key] of [['setSound', 'sound'], ['setHaptics', 'haptics'],
                         ['setSparkle', 'sparkle'], ['setBigNums', 'bigNumbers'], ['setDark', 'dark'],
                         ['setLefty', 'lefty'], ['setPatterns', 'patterns'], ['setKeepDone', 'keepDone']]) {
  $(id).addEventListener('click', () => {
    profile.settings[key] = !profile.settings[key];
    if (key === 'sound' && !profile.settings.sound) Sound.bedStop();
    if (key === 'dark') applyTheme();
    if ((key === 'patterns' || key === 'keepDone') && G.level) { G.pat = null; buildPalette(); }
    syncSettingToggles(); saveSoon();
    needRender = true;   // bigNumbers changes the canvas number font
  });
}
// ---- language picker (the app follows the phone by default) ----------------
(function initLangPicker() {
  const sel = $('setLang');
  if (!sel) return;
  let saved = 'auto';
  try { saved = localStorage.getItem('sp_lang') || 'auto'; } catch { /* storage blocked */ }
  const opts = [['auto', 'Automatic'], ...Object.entries(window.LANG_NAMES)];
  for (const [v, label] of opts) {
    const o = document.createElement('option');
    o.value = v; o.textContent = v === 'auto' ? tr(label) : label;   // language names stay in their own language
    sel.appendChild(o);
  }
  sel.value = saved;
  sel.addEventListener('change', () => {
    try {
      if (sel.value === 'auto') localStorage.removeItem('sp_lang'); else localStorage.setItem('sp_lang', sel.value);
    } catch { /* storage blocked */ }
    location.reload();
  });
})();
$('setReset').addEventListener('click', () => {
  if (!G.level || !confirm(tr('Reset this picture? All progress on it will be lost.'))) return;
  Engine.Prog.remove(G.level.id);
  $('settingsSheet').classList.remove('open');
  openLevel(G.level, { noAd: true });
});

$('btnHome').addEventListener('click', () => {
  leaveWinState();
  let celebrating = !!_pendingSetAward;
  if (_pendingSetAward) { showSetAward(_pendingSetAward); _pendingSetAward = null; }
  else if (Review.maybeAsk('home_tap') || Review.recent()) celebrating = true;
  // No ad on top of a trophy or a rating prompt — those are the two moments
  // that earn reviews, and an interstitial over them trades a rating for a
  // fraction of a cent.
  const wid = G.level && G.level.id;
  const wlvl = G.level;
  // The welcome offer, the reminder ask and the "Go ad-free" sheet never share
  // a moment, and none of them sits on a trophy or a rating prompt.
  const arrive = () => {
    showScreen('gallery');
    if (!celebrating && !Offer.maybeShow() && !maybeAskReminders()) {
      Upsell.onGalleryArrive({ finished: true, level: wlvl });
    }
  };
  if (!celebrating && Ads.interstitialDue('exit', wid)) Ads.showInterstitial('exit', arrive, wid);
  else arrive();
});
$('btnNext').addEventListener('click', () => {
  leaveWinState();
  let reviewShown = false;
  let celebrating = !!_pendingSetAward;
  if (_pendingSetAward) { showSetAward(_pendingSetAward); _pendingSetAward = null; }
  else if (Review.maybeAsk('next_tap')) { celebrating = true; reviewShown = true; }
  else if (Review.recent()) celebrating = true;
  // new players go on to the next tiny starter, not the first big painting
  const next = nextStarter() || rampNext() || LEVELS.find((l) => !levelProgressSummary(l).done);
  if (next) {
    // End of a level IS the natural break Google names, so this placement
    // is the safe one. It still goes through the same caps — and, as on the
    // Home button, never over a trophy or a rating prompt.
    if (!celebrating && Ads.interstitialDue('next', next.id)) Ads.showInterstitial('next', () => openLevel(next, { noAd: true }), next.id);
    else if (reviewShown) Review.afterCard(() => openLevel(next, { noAd: true }));   // not under Google's card
    else { openLevel(next, { noAd: celebrating }); if (!celebrating) maybeAskReminders(); }
  }
  else { toast('Every painting finished, beautifully done. New collections soon.'); showScreen('gallery'); }
});
$('btnShare').addEventListener('click', async () => {
  const artCv = G.board.makeArtCanvas(2400);
  const K = artCv.width / (G.level.width * CP);               // share image scale, 1 up to a 2,400 px picture
  const out = makeCanvas(artCv.width, artCv.height + Math.round(80 * K));
  const o = out.getContext('2d');
  o.fillStyle = '#fff'; o.fillRect(0, 0, out.width, out.height);
  o.drawImage(artCv, 0, 0);
  o.fillStyle = '#6b8f71';
  o.font = `700 ${CP * 1.6 * K}px Georgia, serif`;
  o.textAlign = 'center';
  o.fillText('Cozy Homes', out.width / 2, out.height - CP * K);
  out.toBlob(async (blob) => {
    const file = new File([blob], 'serene-canvas.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'Cozy Home' }); } catch {}
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'serene-canvas.png';
      a.click();
    }
  });
});

// ---------------------------------------------------------------- boot
if (typeof LEVELS === 'undefined' || !LEVELS.length) {
  document.body.replaceChildren(
    el('div', '', 'Could not load the picture catalog. Please reload.'));
  throw new Error('levels.js missing or empty');
}
applyTheme();

// ---- collection sets: finish every painting on a shelf --------------------
// The 50+ audience skews completionist; a set award turns "I painted one"
// into "I am working through the Birds". Earned sets persist so the trophy
// shows exactly once, and My Gallery wears the badges permanently.
let _pendingSetAward = null;
function checkSetComplete(level) {
  const cat = level.cat;
  if (!cat || cat === 'myphotos') return null;
  if ((profile.setsEarned || {})[cat]) return null;
  const shelf = LEVELS.filter((l) => l.cat === cat);
  // the level being completed right now counts — its record just saved
  if (!shelf.length || !shelf.every((l) =>
    l.id === level.id || levelProgressSummary(l).done)) return null;
  profile.setsEarned = profile.setsEarned || {};
  profile.setsEarned[cat] = Date.now();
  Analytics.track('set_complete', { cat, size: shelf.length });
  saveNow();
  return cat;
}
function showSetAward(cat) {
  const meta = CATS[cat];
  if (!meta) return;
  setRewardIcon('trophy');
  $('rewardTitle').textContent = tr('{name} Collection', { name: meta.label });
  $('rewardSub').textContent = 'Every painting on this shelf, finished';
  $('rewardTotal').replaceChildren(catDot(cat, 22), document.createTextNode(tr('Set complete: badge earned')));
  $('rewardSheet').classList.add('open');
}

// ---- store review ask -----------------------------------------------------
// Native Play in-app review, asked at the moment of highest goodwill: the
// player has just finished a painting and closed the win panel. Play's API
// decides whether a dialog actually appears and self-throttles, so the
// ladder here only bounds how often we ASK. Never on the web build.
const Review = {
  // Completions that trigger an ask. The first lands after the 1st or 2nd
  // painting (the notification soft-ask owns completion 1, see
  // maybeAskReminders); if the moment at 2 is taken by a trophy or an open
  // sheet the ask simply fires at the next completion, never later than the
  // 3rd in practice. Google allows roughly one dialog a month, so every ask
  // after the first also waits MIN_GAP_DAYS since the previous one.
  LADDER: [2, 8, 20],
  MIN_GAP_DAYS: 30,
  _plugin: null,
  _askedAt: 0,                             // when the card was last requested (this session)
  init() {
    if (!IS_NATIVE) return;
    try {
      const reg = CAP && CAP.Plugins;
      this._plugin = (reg && (reg.InAppReview || reg.RateApp)) || null;
    } catch { this._plugin = null; }
  },
  // Returns TRUE when a rating prompt was actually raised, so callers can
  // avoid stacking anything on top of it (an ad, the reminder ask).
  due() {
    if (!this._plugin) return false;
    const due = this.LADDER[profile.reviewAsks || 0];
    if (due === undefined || profile.imagesCompleted < due) return false;
    return Date.now() - (profile.reviewLastAt || 0) >= this.MIN_GAP_DAYS * 864e5;
  },
  recent() { return Date.now() - this._askedAt < 60000; },
  // Win-panel ask: the panel has been up for DWELL_MS, nothing is moving (the
  // light sweep is over) and the player has not touched anything for QUIET_MS. Retries a few
  // times, then gives up quietly (the Home / Next tap path stays as the fallback).
  DWELL_MS: 1400, QUIET_MS: 700,
  armWin() {
    clearTimeout(this._winTimer);
    if (!this.due()) return;
    let tries = 0;
    const tick = () => {
      const live = $('winOverlay').classList.contains('open') && !document.hidden && document.hasFocus();
      if (!live || ++tries > 6) return;
      const calm = !G.shine && Date.now() - (this._lastTouch || 0) > this.QUIET_MS;
      if (!calm) { this._winTimer = setTimeout(tick, 500); return; }
      if (!this.maybeAsk('win_panel')) this._winTimer = setTimeout(tick, 500);
    };
    this._winTimer = setTimeout(tick, 600 + 450 + this.DWELL_MS);   // panel delay + slide-in + dwell
  },
  maybeAsk(where) {
    if (!this.due()) return false;
    const asked = profile.reviewAsks || 0;
    const due = this.LADDER[asked];
    // never over another sheet (trophy, reminder ask, store, replay...)
    if (document.querySelector('.sheet-wrap.open, #replayOverlay.open')) return false;
    profile.reviewAsks = asked + 1;
    profile.reviewLastAt = Date.now();
    saveNow();
    Analytics.track('review_asked', { at: due, completions: profile.imagesCompleted, where: where || 'tap' });
    this._askedAt = Date.now();
    // The patched plugin (patches/) resolves when Google's flow ends, so this
    // event marks the card closing (or never showing: ms then is tiny).
    const t0 = Date.now();
    try {
      Promise.resolve(this._plugin.requestReview())
        .then(() => Analytics.track('review_flow_done', { where: where || 'tap', ms: Date.now() - t0, ok: true }))
        .catch(() => Analytics.track('review_flow_done', { where: where || 'tap', ms: Date.now() - t0, ok: false }));
    } catch { /* silently skip */ }
    return true;
  },
  // (Before the plugin patch) requestReview() resolved immediately while Google's card was still coming
  // up, so "Next" used to open the next painting underneath it. Run `go`
  // once at least ~1.5 s have passed AND the app is foreground again (the
  // card takes the WebView out of focus while it is up). Fail-safe: a hard
  // ceiling releases it whatever the visibility events did.
  afterCard(go) {
    let done = false, paused = false;
    const finish = () => {
      if (done) return;
      done = true;
      document.removeEventListener('pause', onPause); document.removeEventListener('resume', onResume);
      clearTimeout(none); clearTimeout(cap);
      try { go(); } catch { /* never strand the player */ }
    };
    const onPause = () => { paused = true; };          // the card took the screen
    const onResume = () => { if (paused) finish(); };  // the player dismissed it
    document.addEventListener('pause', onPause); document.addEventListener('resume', onResume);
    const none = setTimeout(() => { if (!paused) finish(); }, 900);   // no card (quota, no Play): do not wait
    const cap = setTimeout(finish, 120000);
  },
};

// ---- colouring replay -------------------------------------------------------
// A full-screen timelapse of one painting colouring itself in, from the grey
// numbered grid to the finished art, in the order the player really painted
// it (progress record `o`) or, for paintings finished before the order was
// recorded, a synthesised colour-by-colour sweep (synthOrder). Always 6-9 s
// (shorter with reduced motion) however big the painting: the cells revealed
// per frame scale with its size. One canvas, drawn incrementally: each frame
// copies only the newly revealed cells from a pre-masked artwork layer, and
// never repaints the whole picture.
const Replay = {
  S: 0, W: 0, H: 0, n: 0,
  level: null, order: [], cells: null, source: '', legacy: false,
  base: null, art: null, raf: 0, t0: 0, dur: 7000, k: 0, playing: false,
  lastTick: 0, frameDeltas: [], _lastFrame: 0, _timers: [],

  // the order cells were painted: recorded when we have it, topped up with a
  // synthesised sweep for any cell the record misses (so the end is always
  // the complete picture)
  loadOrder(level, live) {
    const W = level.width;
    const cells = (G.level && G.level.id === level.id && G.cells) ? G.cells : decodeCells(level.cells);
    let rec = [], sy = 0;
    if (live && G.level && G.level.id === level.id) {
      rec = G.filledList.slice(); sy = G.synthN || 0;
    } else {
      const sv = progFor(level);
      if (sv && sv.o) { rec = Engine.orderFromBytes(sv.o, cells.length); sy = (sv.sy | 0) || 0; }
    }
    const seen = new Uint8Array(cells.length), good = [];
    for (const i of rec) {
      if (i >= 0 && i < cells.length && cells[i] && !seen[i]) { seen[i] = 1; good.push(i); }
    }
    const rest = [];
    for (let i = 0; i < cells.length; i++) if (cells[i] && !seen[i]) rest.push(i);
    const legacy = good.length === 0 || sy >= good.length * 0.9;
    return { order: good.concat(rest.length ? synthOrder(cells, W, rest) : []), legacy, cells };
  },

  // resolves once the painting's art image is usable (or after a short wait,
  // then the flat colours stand in)
  whenArt(level) {
    return new Promise((res) => {
      if (!level.art || profile.settings.revealStyle !== 'painting') return res(null);
      loadLevelArt(level);
      const img = artImages.get(level.id);
      if (img === null) return res(null);
      const ok = () => img.complete && img.naturalWidth;
      if (ok()) return res(img);
      const done = () => res(ok() ? img : null);
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', () => res(null), { once: true });
      setTimeout(done, 2500);
    });
  },

  async open(level, source, live) {
    if (!level || this.playing && this.level === level && this.source === source) return;
    this.stop();
    const ov = $('replayOverlay');
    this.level = level; this.source = source || 'wall';
    const lo = this.loadOrder(level, !!live);
    this.order = lo.order; this.cells = lo.cells; this.legacy = lo.legacy;
    this.W = level.width; this.H = level.height; this.n = this.order.length;
    if (!this.n) return;
    $('replayName').textContent = level.name;
    ov.classList.remove('finished');
    ov.classList.add('open');
    Analytics.track('replay_view', { id: level.id, source: this.source, legacy: this.legacy });
    const img = await this.whenArt(level);
    if (!ov.classList.contains('open') || this.level !== level) return;   // closed while waiting
    this.build(img);
    this.start();
  },

  build(img) {
    const { W, H } = this, level = this.level;
    const dprR = Math.min(devicePixelRatio || 1, 2);
    const maxW = Math.min(innerWidth - 32, 560);
    const maxH = Math.max(120, innerHeight - 230);
    const cssW = Math.max(60, Math.min(maxW, maxH * W / H));
    const cssH = cssW * H / W;
    const S = Math.max(2, Math.min(CP, Math.floor(Math.min(W * CP, cssW * dprR) / W)));
    this.S = S;
    const cv = $('replayCanvas');
    cv.width = W * S; cv.height = H * S;
    const st = $('replayStage');
    st.style.width = cssW + 'px'; st.style.height = cssH + 'px';

    // layer 1: ghost greys (+ grid and numbers when the cells are big enough
    // on screen to read them — small paintings)
    const rgb = level.palette.map((p) => hexRGB(p.hex));
    const paper = level.palette.map((p) => paperRGB(p.hex));   // same paper-white cells as the board
    const tiny = makeCanvas(W, H), tc = tiny.getContext('2d');
    const gi = tc.createImageData(W, H), ci = tc.createImageData(W, H);
    for (let i = 0; i < this.cells.length; i++) {
      const c = this.cells[i], o = i * 4;
      if (!c) { gi.data[o] = gi.data[o + 1] = gi.data[o + 2] = 255; gi.data[o + 3] = 255; continue; }
      const pp = paper[c - 1];
      gi.data[o] = pp[0]; gi.data[o + 1] = pp[1]; gi.data[o + 2] = pp[2]; gi.data[o + 3] = 255;
      const r = rgb[c - 1];
      ci.data[o] = r[0]; ci.data[o + 1] = r[1]; ci.data[o + 2] = r[2]; ci.data[o + 3] = 255;
    }
    const base = this.base = makeCanvas(W * S, H * S), b = base.getContext('2d');
    tc.putImageData(gi, 0, 0);
    b.imageSmoothingEnabled = false;
    b.drawImage(tiny, 0, 0, W * S, H * S);
    if (cssW / W >= 12) {
      b.strokeStyle = CELL_LINE; b.lineWidth = Math.max(1, S / 24);
      b.beginPath();
      for (let x = 0; x <= W; x++) { b.moveTo(x * S, 0); b.lineTo(x * S, H * S); }
      for (let y = 0; y <= H; y++) { b.moveTo(0, y * S); b.lineTo(W * S, y * S); }
      b.stroke();
      b.textAlign = 'center'; b.textBaseline = 'middle';
      b.font = `600 ${S * 0.5}px -apple-system, sans-serif`;
      for (let i = 0; i < this.cells.length; i++) {
        const c = this.cells[i];
        if (!c) continue;
        b.fillStyle = CELL_INK;
        b.fillText(c, ((i % W) + 0.5) * S, (((i / W) | 0) + 0.54) * S);
      }
    }

    // layer 2: the artwork, masked to the painting's shape. The real art in
    // 'painting' reveal mode (as in the game), flat colours otherwise.
    const art = this.art = makeCanvas(W * S, H * S), a = art.getContext('2d');
    if (img) {
      a.imageSmoothingEnabled = true; a.imageSmoothingQuality = 'high';
      a.drawImage(img, 0, 0, W * S, H * S);
      tc.putImageData(ci, 0, 0);
      a.globalCompositeOperation = 'destination-in';
      a.imageSmoothingEnabled = false;
      a.drawImage(tiny, 0, 0, W * S, H * S);
      a.globalCompositeOperation = 'source-over';
    } else {
      tc.putImageData(ci, 0, 0);
      a.imageSmoothingEnabled = false;
      a.drawImage(tiny, 0, 0, W * S, H * S);
    }
  },

  start() {
    cancelAnimationFrame(this.raf);
    this._timers.forEach(clearTimeout); this._timers = [];
    const ov = $('replayOverlay');
    ov.classList.remove('finished');
    $('replayHint').textContent = tr('Tap to skip');
    const ctx2 = $('replayCanvas').getContext('2d');
    ctx2.globalCompositeOperation = 'source-over';
    ctx2.drawImage(this.base, 0, 0);
    this.k = 0; this.playing = true; this.lastTick = 0;
    this.frameDeltas = []; this._lastFrame = 0;
    // 6 s for a small painting up to 9 s for a big one; calm and short when
    // the player asks for reduced motion
    this.dur = REDUCED_MOTION ? 2500 : 6000 + 3000 * clamp((this.n - 400) / 6600, 0, 1);
    $('replayBar').firstElementChild.style.width = '0%';
    this.t0 = 0;
    this.raf = requestAnimationFrame((t) => this.frame(t));
    Sound.bedStart();
  },

  frame(now) {
    if (!this.playing) return;
    if (!$('replayOverlay').classList.contains('open')) { this.stop(); return; }
    if (!this.t0) this.t0 = now;
    if (this._lastFrame) {
      this.frameDeltas.push(now - this._lastFrame);
      if (this.frameDeltas.length > 900) this.frameDeltas.shift();
    }
    this._lastFrame = now;
    const t = Math.min(1, (now - this.t0) / this.dur);
    // ease in and out: starts slow, accelerates, settles at the end
    const p = REDUCED_MOTION ? t : 0.5 - 0.5 * Math.cos(Math.PI * t);
    const target = t >= 1 ? this.n : Math.min(this.n, Math.round(p * this.n));
    this.draw(target);
    $('replayBar').firstElementChild.style.width = (100 * this.k / this.n) + '%';
    if (this.k >= this.n) { this.finish(true); return; }
    this.raf = requestAnimationFrame((tt) => this.frame(tt));
  },

  // copy cells [k, target) from the artwork layer onto the display canvas
  draw(target) {
    if (target <= this.k) return;
    const c = $('replayCanvas').getContext('2d');
    const { S, W } = this;
    for (let k = this.k; k < target; k++) {
      const i = this.order[k], x = (i % W) * S, y = ((i / W) | 0) * S;
      c.drawImage(this.art, x, y, S, S, x, y, S, S);
    }
    // soft ticks, rate-limited, in the player's own sound theme (Sound.tick
    // honours the sound setting); no haptics for a timelapse
    const nowT = performance.now();
    if (profile.settings.fillSound === 'soft' && target - this.k >= 4) {
      // a fast batch of cells: one brush sweep (rate-limited) instead of a tap
      if (!Sound.sweep()) Sound.tick(this.cells[this.order[target - 1]], { quiet: true });
    } else if (nowT - this.lastTick > 110) {
      this.lastTick = nowT;
      Sound.tick(this.cells[this.order[target - 1]], { quiet: true });
    }
    this.k = target;
  },

  skip() {
    if (!this.playing) return;
    cancelAnimationFrame(this.raf);
    Analytics.track('replay_skip', { id: this.level.id, source: this.source,
      pct: Math.round(100 * this.k / this.n) });
    this.draw(this.n);
    this.finish(false);
  },

  finish(natural) {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    $('replayBar').firstElementChild.style.width = '100%';
    $('replayOverlay').classList.add('finished');
    if (natural) {
      Analytics.track('replay_complete', { id: this.level.id, source: this.source,
        ms: Math.round(performance.now() - (this.t0 || 0)) });
      Sound.resolve();
      if (!REDUCED_MOTION) this.sparkle();
    }
    Sound.bedStop();
  },

  // a gentle shine sweep and a few twinkles over the finished painting
  sparkle() {
    const st = $('replayStage'), sh = $('replayShine');
    sh.classList.remove('go'); void sh.offsetWidth; sh.classList.add('go');
    const made = [];
    for (let k = 0; k < 14; k++) {
      const sp = el('i', 'rp-spark');
      sp.style.left = (6 + Math.random() * 88) + '%';
      sp.style.top = (6 + Math.random() * 88) + '%';
      sp.style.animationDelay = (Math.random() * 0.7) + 's';
      st.appendChild(sp); made.push(sp);
    }
    this._timers.push(setTimeout(() => made.forEach((m) => m.remove()), 2000));
  },

  stop() {
    this.playing = false;
    Sound.bedStop();
    cancelAnimationFrame(this.raf);
    this._timers.forEach(clearTimeout); this._timers = [];
    document.querySelectorAll('#replayStage .rp-spark').forEach((m) => m.remove());
  },
  close() {
    this.stop();
    $('replayOverlay').classList.remove('open');
    this.base = this.art = null;       // free the two work canvases
  },
};
$('replayStage').addEventListener('click', () => Replay.skip());
$('replayClose').addEventListener('click', () => Replay.close());
$('replayShare').addEventListener('click', () => { if (Replay.level) shareArtwork(Replay.level); });
$('replayAgain').addEventListener('click', () => {
  if (!Replay.level) return;
  Analytics.track('replay_view', { id: Replay.level.id, source: 'again', legacy: Replay.legacy });
  Replay.start();
});
$('btnReplay').addEventListener('click', () => {
  if (G.level) Replay.open(G.level, 'win', true);
});
$('artViewReplay').addEventListener('click', () => {
  if (artViewLevel) Replay.open(artViewLevel, 'wall_view');
});

// ---- remote catalog: the daily-drop engine --------------------------------
// The APK ships a bundled levels.js; this fetches catalog.json from the
// Pages deploy and merges levels the bundle has never heard of. Rules that
// keep it safe:
//   * ADD only, never replace — replacing a level changes its cells and
//     silently invalidates saved progress (sp_prog_<id> has no version).
//   * unknown categories are skipped (no shelf to render them on) — the
//     holiday cats above exist precisely so their drops are known.
//   * cached catalog applies SYNCHRONOUSLY at boot, before the first
//     buildGallery, so a session never changes shape midway; a live fetch
//     may merge later but only ever adds, and the daily is pinned.
//   * remote art needs crossOrigin: shareArtwork exports the canvas, and
//     a tainted canvas would break sharing for every remote painting.
const RemoteCatalog = {
  URL: 'https://classic888ai.github.io/serene-canvas/catalog.json',
  applied: new Set(),
  // Dev/QA only: on a plain-web localhost page, ?catalog=<url> points the
  // feed at a local test catalog. Never active in the APK (IS_NATIVE) or on
  // the deployed site (not localhost).
  feedUrl() {
    try {
      if (!IS_NATIVE && /^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
        const q = new URLSearchParams(location.search).get('catalog');
        if (q) return q;
      }
    } catch { /* fall through */ }
    return this.URL;
  },
  // One level record -> LEVELS, with every guard. Shared by `levels` and by
  // released `scheduled` entries. Returns true when it was added.
  addLevel(lv, cat, have) {
    try {
      // a remote record with a HIGHER artV replaces the bundled painting (the big re-cuts, DESIGN 13 item 15)
      const cur = lv && lv.id && LEVELS.findIndex((l) => l.id === lv.id);
      if (cur >= 0 && (lv.artV | 0) > (LEVELS[cur].artV | 0) && !this.applied.has(lv.id) && CATS[lv.cat] &&
          typeof lv.cells === 'string' && decodeCells(lv.cells).length === lv.width * lv.height && cat.artBase && lv.art) {
        lv.art = cat.artBase + lv.id + '.jpg'; lv.remote = 1;
        if (cat.thumbBase) lv.thumb = cat.thumbBase + lv.id + '.webp'; else lv.thumb = cat.artBase + 't/' + lv.id + '.webp';
        localizeLevel(lv);
        LEVELS[cur] = lv; this.applied.add(lv.id);
        noteRepaint([lv]); Engine.migrateArt([lv], Engine.Prog);
        return true;
      }
      if (!lv || !lv.id || have.has(lv.id) || this.applied.has(lv.id)) return false;
      if (!CATS[lv.cat]) return false;                   // no shelf for it
      if (!(lv.width > 0) || !(lv.height > 0)) return false;
      if (typeof lv.cells !== 'string' ||
          decodeCells(lv.cells).length !== lv.width * lv.height) return false;
      if (lv.art && cat.artBase) {
        lv.art = cat.artBase + lv.id + '.jpg'; lv.remote = 1;
        // 384 px card thumbnail (pipeline/make_thumbs.py), resolved like `art`: an entry that declares
        // a thumb lives at <artBase>t/<id>.webp unless the catalog gives a thumbBase
        if (cat.thumbBase) lv.thumb = cat.thumbBase + lv.id + '.webp';
        else if (lv.thumb) lv.thumb = cat.artBase + 't/' + lv.id + '.webp';
      }
      localizeLevel(lv);
      LEVELS.push(lv);
      this.applied.add(lv.id);
      have.add(lv.id);
      return true;
    } catch { return false; }                            // one bad record must not sink the drop
  },
  // `scheduled` (build 17+; build 16 reads only `levels`): entries carry a
  // device-local release date "drop". Before it the painting is NOT in
  // LEVELS; only its name is remembered so reminders can announce it.
  mergeScheduled(cat, have) {
    let added = 0;
    if (!cat || !Array.isArray(cat.scheduled)) return 0;
    const today = localDateStr();
    for (const lv of cat.scheduled) {
      try {
        if (!lv || !lv.id || !/^\d{4}-\d{2}-\d{2}$/.test(lv.drop || '')) continue;
        if (lv.drop <= today) {
          if (this.addLevel(lv, cat, have)) added++;
        }
        if (lv.drop >= today && CATS[lv.cat] && !DROP_META[lv.drop]) {
          const nm = (lv.names && lv.names[window.LANG]) || tr(lv.name);
          DROP_META[lv.drop] = { id: lv.id, name: nm };
        }
      } catch { /* skip the bad entry */ }
    }
    return added;
  },
  merge(cat, live) {
    if (!cat) return 0;
    const have = new Set(LEVELS.map((l) => l.id));
    let added = 0;
    for (const lv of (Array.isArray(cat.levels) ? cat.levels : [])) {
      if (this.addLevel(lv, cat, have)) added++;
    }
    added += this.mergeScheduled(cat, have);
    if (live && Array.isArray(cat.scheduled)) Notify.reschedule();   // name the drops in the reminders
    if (added) {
      freeSet = null;                                    // re-deal the free slots
      homeInvalidate();                                  // new paintings join the Home order
      if (live) {
        const active = document.querySelector('.screen.active');
        if (active && active.id === 'gallery') buildGallery();
        toast(added === 1 ? tr('1 new painting arrived') : tr('{n} new paintings arrived', { n: added }));
      }
      Analytics.track('catalog_merged', { n: added, live: !!live });
    }
    return added;
  },
  boot() {
    try {                                     // cached copy, synchronous
      const c = localStorage.getItem('sp_catalog');
      if (c) this.merge(JSON.parse(c), false);
    } catch { /* corrupt cache = ignore */ }
    this.refresh();
  },
  async refresh() {
    if (!navigator.onLine) return;
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 6000);
      const r = await fetch(this.feedUrl(), { signal: ctrl.signal, cache: 'no-store' });
      if (!r.ok) return;
      const text = await r.text();
      const cat = JSON.parse(text);
      try {
        const prev = localStorage.getItem('sp_catalog_v');
        if (text.length < 3000000) {          // stay far from the quota
          localStorage.setItem('sp_catalog', text);
          localStorage.setItem('sp_catalog_v', String(cat.version || ''));
        }
        if (prev === String(cat.version || '')) return;   // nothing new
      } catch { /* quota — still merge this session */ }
      this.merge(cat, true);
    } catch { Analytics.track('catalog_fetch_fail', {}); }
  },
};

// Boot waits (briefly) for the progress store: saved paintings live in IndexedDB and every
// screen that shows progress reads them synchronously afterwards.
function startApp() {
  try { noteRepaint(LEVELS.filter((l) => l.artV)); Analytics.track('art_migrated', Engine.migrateArt(LEVELS.filter((l) => l.artV), Engine.Prog)); } catch { /* never block boot */ }
  loadUserLevels();
  RemoteCatalog.boot();
  resizeBoard();
  wireAdFreeBtn();
  buildGallery();
  Telemetry.galleryReady();
  // warm the painting-reveal art in idle time: promo thumbs upgrade once and
  // level opens skip the flat placeholder flash
  setTimeout(() => {
    // only the painting the player is most likely to open next; the grid uses 384 px thumbnails,
    // loading all ~260 full-size images here cost ~40 MB of downloads and decodes
    if (profile.settings.revealStyle === 'painting') {
      const next = LEVELS.filter((l) => l.art).map((l) => ({ l, s: levelProgressSummary(l) }))
        .filter((e) => !e.s.done && e.s.pct > 0).sort((a, b) => b.s.ts - a.s.ts)[0];
      if (next) loadLevelArt(next.l);
    }
  }, 900);
  updateCoinUI();
  Ads.init();   // AdMob on native builds, placeholder bar on plain web
  Review.init();
  addEventListener('pointerdown', () => { Review._lastTouch = Date.now(); }, { capture: true, passive: true });
  // Ask Play what this user owns, every launch. This is the restore path:
  // a reinstall wipes localStorage, so without it a paying customer comes
  // back to ads — the single most common cause of a one-star "I paid and
  // the ads came back" review.
  Billing.init();
  syncOwnedUI();
  applyIapVisibility();
  applyReminderVisibility();
  // launching pushes the reminder series back to tomorrow, so a reminder
  // only ever reaches someone who has been away
  profile.opens = (profile.opens || 0) + 1;
  if (!profile.installedAt) profile.installedAt = Date.now();
  saveNow();
  // app_open is the retention backbone (day-N return = an app_open with
  // days_since_install N). Flush soon after launch and once a minute while
  // visible, so a short session is not lost if the app is killed.
  const _wv = Telemetry.boot();   // may emit abnormal_exit for the PREVIOUS run first
  Analytics.track('app_open', { first: profile.opens === 1, webview_info: _wv });
  setTimeout(() => Analytics.flush(), 4000);
  setInterval(() => { if (!document.hidden) Analytics.flush(); }, 60000);
  Notify.reschedule();
  Return.init();
  // Native crash/ANR/OOM/renderer reports -> PostHog (Java side: docs/NATIVE_CRASH_CAPTURE.md)
  (async () => {
    try {
      const P = IS_NATIVE && window.Capacitor && window.Capacitor.Plugins.SCNative;
      if (!P) return;
      const { json } = await P.getPendingExits();
      const list = JSON.parse(json || '[]');
      if (!list.length) return;
      for (const r of list) {
        const { exc, ...p } = r;                       // p carries app_version of the dead process
        Analytics.track('native_exit', p);
        if (exc) Analytics.track('$exception', { ...exc, source: 'native', reason: r.reason });
      }
      // events are now in the localStorage buffer, so acking before the network send is safe
      await P.ackExits({ upToTs: Math.max(...list.map((r) => r.ts_exit)) });
    } catch (e) { /* telemetry must never break the game */ }
  })();
  if (!showWelcome()) { maybeAskReminders(); Offer.maybeShow(1500); }    // retry inside the 72 h window; yields to any sheet already open
  requestAnimationFrame(render);
}
Engine.Prog.init(1500).then(startApp, startApp);
if ('serviceWorker' in navigator) {
  addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    let hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) $('updateBar').classList.add('show');
      hadController = true;
    });
  });
}
$('updateBar').addEventListener('click', () => location.reload());

// zoom buttons: step-zoom around the board's visual center
function zoomBy(factor) {
  const cx = vw / 2, cy = vh / 2;
  const z = clamp(G.zoom * factor, G.minZoom, G.maxZoom);
  const wx = (cx - G.panX) / G.zoom, wy = (cy - G.panY) / G.zoom;
  G.zoom = z;
  G.panX = cx - wx * z;
  G.panY = cy - wy * z;
  clampCamera();
  needRender = true;
}
$('btnZoomIn').addEventListener('click', () => { Sound.ac(); zoomBy(1.45); });
$('btnZoomOut').addEventListener('click', () => { Sound.ac(); zoomBy(1 / 1.45); });

// ---- painting v2 wiring: rail, more menu, header, settings, window size
function applyGameClasses() {
  const g = $('game');
  g.classList.toggle('lefty', !!profile.settings.lefty);
  g.classList.toggle('bigzoom', !!profile.settings.bigNumbers);
  g.classList.toggle('has-mini', (profile.welcomeDone || profile.imagesCompleted >= 1) && !FTUE.active);   // S1: the lesson itself never shows it (CSS), painting 2 does
}
function closeMore() { $('moreMenu').classList.remove('open'); $('btnMore').classList.remove('on'); }
$('btnFind').addEventListener('click', () => { Sound.ac(); useFind(); });
$('btnGlass').addEventListener('click', () => { Sound.ac(); setGlassTool(!G.glassTool); });
$('btnMore').addEventListener('click', () => {
  Sound.ac();
  const m = $('moreMenu'), open = !m.classList.contains('open');
  m.classList.toggle('open', open); $('btnMore').classList.toggle('on', open);
});
document.addEventListener('pointerdown', (e) => {
  if (!$('moreMenu').classList.contains('open')) return;
  if (!e.target.closest('#moreMenu') && !e.target.closest('#btnMore')) closeMore();
}, true);
$('moreMenu').addEventListener('click', () => closeMore());
$('btnFind').classList.toggle('free', true);
new ResizeObserver(() => { if (G.level && $('game').classList.contains('active')) { resizeBoard(); drawMini(performance.now(), true); } }).observe($('boardWin'));
wireMini();
const GLASS_MODES = ['hold', 'always', 'off'];
const glassModeLabel = () => ({ hold: tr('Hold'), always: tr('Always while painting'), off: tr('Off') }[glassMode()]);
$('setGlassMode').addEventListener('click', () => {
  profile.settings.glassMode = GLASS_MODES[(GLASS_MODES.indexOf(glassMode()) + 1) % 3];
  syncSettingToggles(); saveSoon();
});


$('setAbout').textContent = 'v' + APP_VERSION;   // Settings row follows the real version
// ---- backup & restore (Settings) — progress is precious, protect it
$('setAbout').addEventListener('click', () => {
  $('aboutVersion').textContent = tr('Version {v}', { v: APP_VERSION });
  $('settingsSheet').classList.remove('open');
  $('aboutSheet').classList.add('open');
});
$('setBackup').addEventListener('click', () => {
  try {
    const data = { v: 1, at: Date.now(), profile: localStorage.getItem('sp_profile') || '{}', prog: {} };
    Object.assign(data.prog, Engine.Prog.exportAll());          // every painting, compact format
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    // Filename only — restore validates STRUCTURE (v/profile/prog and the
    // sp_prog_ key prefix), never the name or any brand string, so backups
    // written under the old app name still restore after the rebrand.
    const file = new File([blob], 'kawaii-color-backup.json', { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: 'Cozy Home backup' }).catch(() => {});
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'serene-canvas-backup.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
    Analytics.track('backup', {});
    toast('Backup saved, keep it somewhere cozy');
  } catch (e) {
    bufferError({ m: 'backup: ' + e.message });
    toast('Backup hit a snag. Try once more?');
  }
});
$('unlockWatch').addEventListener('click', () => {
  const level = pendingUnlock;
  if (!level) return;
  $('unlockSheet').classList.remove('open');
  // they have now seen and accepted the trade — don't explain it again
  profile.seenUnlockExplainer = true;
  saveNow();
  startUnlock(level);
});
// guarded: applyIapVisibility() has already stripped these from the DOM
// when IAP_ENABLED is false, and it runs earlier in the boot block
if ($('unlockBuyAll')) {
  $('unlockBuyAll').addEventListener('click', () => {
    $('unlockSheet').classList.remove('open');
    IAP.buy(IAP_PRODUCT, 'unlock_sheet');
  });
}
if ($('setBuyAll')) {
  $('setBuyAll').addEventListener('click', (e) => { e.stopPropagation(); IAP.buy(IAP_PRODUCT, 'settings'); });
  // the row body (not the price button) opens the sheet the player asked about
  $('rowGoAdFree').addEventListener('click', () => Upsell.open('settings'));
  $('setRestorePurchase').addEventListener('click', () => Billing.restore());
}
if ($('shopBuyAll')) $('shopBuyAll').addEventListener('click', () => IAP.buy(IAP_PRODUCT, 'shop'));
$('unlockLater').addEventListener('click', () => {
  pendingUnlock = null;
  $('unlockSheet').classList.remove('open');
});

// ---- feedback. No backend: a pre-addressed mail draft the player can
// edit or delete freely. The app has been buffering runtime errors to
// sp_errors all along with nothing reading them — attaching the last few
// turns "it stopped working" into something diagnosable, while staying
// visible and removable so nothing is sent behind the player's back.
const SUPPORT_EMAIL = 'support@printabledrops.com';   // keep in sync with privacy.html
function feedbackDraft() {
  const done = LEVELS.filter((l) => levelProgressSummary(l).done).length;
  const errs = loadJSON('sp_errors', []).slice(-3)
    .map((e) => String(e.m || '').slice(0, 120));
  return [
    'What happened, or what would you like to see?',
    '',
    '',
    '-----',
    'These lines help us find the problem. Delete them if you prefer.',
    `App ${APP_VERSION} · ${IS_NATIVE ? 'Android' : 'web'}`,
    `Screen ${innerWidth}×${innerHeight}`,
    `Paintings finished: ${done} of ${LEVELS.length}`,
    errs.length ? `Recent errors: ${errs.join(' | ')}` : 'No recent errors',
  ].join('\n');
}
$('setFeedback').addEventListener('click', () => {
  Analytics.track('feedback_open', {});
  const url = 'mailto:' + SUPPORT_EMAIL +
    '?subject=' + encodeURIComponent('Cozy Homes feedback') +
    '&body=' + encodeURIComponent(feedbackDraft());
  try {
    location.href = url;
  } catch {
    toast(tr('Email us at {email}', { email: SUPPORT_EMAIL }));
  }
});

$('setPrivacy').addEventListener('click', () => Ads.reopenConsent());
$('setRestore').addEventListener('click', () => $('restoreFile').click());
$('restoreFile').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!data || data.v !== 1 || typeof data.profile !== 'string') throw new Error('bad format');
    if (!confirm(tr('Restore this backup? It replaces the progress on this device.'))) return;
    JSON.parse(data.profile);                             // must be valid JSON
    localStorage.setItem('sp_profile', data.profile);
    for (const [k, v] of Object.entries(data.prog || {})) {
      if (k.startsWith('sp_prog_') && typeof v === 'string' && k.length < 64) {
        JSON.parse(v);                                    // validate each record
        localStorage.setItem(k, v);
      }
    }
    restoring = true;                                     // pagehide must not re-save old state
    location.reload();
  } catch (err) {
    bufferError({ m: 'restore: ' + err.message });
    toast("That file doesn't look like a backup file");
  }
});
