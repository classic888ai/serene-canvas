/* Home grid prototype: the lobby top (hero, daily gift, category circles) with a sticky chip
   row and ONE vertical 2-column grid of every painting below it.
   Spec: docs/HOME_GRID_DESIGN.md. Standalone on purpose: it reads levels.js and art/ and
   nothing else, keeps its demo progress in memory (it never touches the app's sp_* storage),
   and is not loaded by index.html.

   Options come from window.HG_BOOT (mockup pages) or the query string:
     state=new|returning|owner   ads=a|b|c   chip=<cat>   scroll=grid|<px>
     sheet=1   status=1   clean=1   now=<ISO date>   base=<path to web/>
     layout=a|b|c   (docs/HOME_GRID_DESIGN_V2.md; c is the recommended one and the default)
       a  square picture-only cards, 16 px side gutters, 10 px gaps, the full lobby top
       b  bigger cards: 12 px gutters, 8 px gaps, a name + status caption under each picture
       c  12 px gutters, 8 px gaps, picture-only, compact lobby top, chips only once stuck,
          a collection banner after rows 2, 6, 10, 14
     thumb=art|page   art (default) = every card shows the finished painting in colour;
                      page = the v1 grey colouring page with the player's partial colours
     banner=1         reserve the 54 px bottom ad banner (what a free player has from painting 3) */
(function () {
  'use strict';
  const BOOT = window.HG_BOOT || {};
  const QS = new URLSearchParams(location.search);
  const opt = (k, d) => (BOOT[k] !== undefined ? BOOT[k] : (QS.get(k) !== null ? QS.get(k) : d));
  const BASE = opt('base', '');
  const NOW = opt('now', null) ? new Date(opt('now')) : new Date();
  const CLEAN = !!opt('clean', '');
  const LAYOUTS = {
    a: { pad: 16, gap: 10, r: 16, cap: 0, compact: false, breakers: false },
    b: { pad: 12, gap: 8, r: 18, cap: 52, compact: false, breakers: false },
    c: { pad: 12, gap: 8, r: 18, cap: 0, compact: true, breakers: true },
  };
  const LAYOUT = LAYOUTS[String(opt('layout', 'c'))] ? String(opt('layout', 'c')) : 'c';
  const L = LAYOUTS[LAYOUT];
  const THUMB = String(opt('thumb', 'art')) === 'page' ? 'page' : 'art';
  const CHIPS_H = 56, BREAK_H = 92, BREAK_EVERY = 4, BREAK_FIRST = 2, BREAK_MAX = 4;
  const LV = (typeof LEVELS !== 'undefined' ? LEVELS : []);

  // ---------------------------------------------------------------- copy (every string = one i18n key)
  const T = {
    search: 'Search', gallery: 'My Gallery', ads: 'ADS', adsAria: 'Remove ads',
    all: 'All', myPhotos: 'My Photos', newFromPhoto: 'New from photo',
    tagNew: 'New', tagToday: 'Today', watch: 'Watch',
    capDone: 'Finished', capProg: '{n}% painted', capLocked: 'Watch to paint', capOpen: '{cat} · {n} colours',
    brkOver: 'Collection', brkSub: '{n} paintings', brkEvent: 'Ends in {n} days',
    gift: 'Daily gift', giftDone: 'Back tomorrow',
    end: 'New paintings arrive every week',
    hFirst: 'Your first painting', hFirstSub: 'Small and quick, finished in minutes', hStart: 'Start',
    hContinue: 'Continue painting', hContinueSub: '{n}% painted', hResume: 'Resume',
    hToday: "Today's painting", hTodaySub: 'Open for everyone today', hPaint: 'Paint',
    hEvent: 'Limited collection', hEventSub: 'Ends in {n} days', hSee: 'See all',
    hFeat: 'Featured collection', hFeatSub: '{n} paintings', hBrowse: 'Browse',
    sheetH: 'Go ad-free', sheetSub: 'One purchase turns the ads off and opens every painting.',
    b1: 'No ads, ever', b1s: 'No banners, no videos between paintings',
    b2: 'All {n} paintings open', b2s: 'And every new one we add',
    b3: 'One-time purchase', b3s: 'Pay once, yours to keep. No subscription.',
    buy: 'Unlock everything', notNow: 'Not now',
    legal: 'One payment through Google Play. Nothing renews.', restore: 'Restore purchase',
  };
  const tr = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v && v[k] !== undefined ? v[k] : ''));
  const PRICE = '$4.99';          // the app shows Play's localized price

  // ---------------------------------------------------------------- catalogue rules (mirrors app.js)
  const CATS = [['homes', 'Homes'], ['cats', 'Cats'], ['interiors', 'Interiors'], ['farmhouse', 'Farmhouse'],
    ['botanical', 'Botanical'], ['stilllife', 'Still Life'], ['flowers', 'Flowers'], ['landscapes', 'Landscapes'],
    ['coastal', 'Coastal'], ['birds', 'Birds'], ['pets', 'Pets'], ['animals', 'Animals'], ['mandalas', 'Mandalas'],
    ['kawaii', 'Kawaii'], ['christmas', 'Christmas'], ['easter', 'Easter'], ['mothersday', "Mother's Day"],
    ['autumn', 'Autumn'], ['zodiac', 'Zodiac'], ['cnyzodiac', 'Chinese Zodiac'], ['starter', 'Quick Starts']];
  const CAT_LABEL = Object.fromEntries(CATS);
  const CAT_RANK = Object.fromEntries(CATS.map((c, i) => [c[0], i]));
  const EVENTS = [
    { id: 'fall2026', label: 'Autumn Colors', cat: 'autumn', start: '2026-09-22', end: '2026-11-30' },
    { id: 'xmas2026', label: 'Christmas Paintings', cat: 'christmas', start: '2026-12-01', end: '2026-12-26' },
    { id: 'newyear2027', label: 'New Year Homes', cat: 'homes', start: '2026-12-26', end: '2027-01-23' },
  ];
  const SEASONAL = ['christmas', 'easter', 'mothersday', 'autumn', 'cnyzodiac'];
  // "All" deals one painting per category per round. A category joins the deal at this round,
  // so the first screens stay on the house promise and off-season shelves do not lead.
  const DEAL_START = { kawaii: 1, zodiac: 2, seasonalOff: 3 };
  const NEW_PLAYER_UNTIL = 2, BRIDGE_UNTIL = 5, LOCKED_SHARE = 0.8, NEW_DROP_DAYS = 7;
  const isBridge = (l) => l.id.startsWith('bridge_');
  const hashId = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };
  const dayNumber = () => Math.floor(Date.UTC(NOW.getFullYear(), NOW.getMonth(), NOW.getDate()) / 86400000);
  const totalOf = (l) => l._t || (l._t = l.palette.reduce((s, c) => s + c.count, 0));
  const scoreOf = (l) => totalOf(l) * l.palette.length;
  const byId = new Map(LV.map((l) => [l.id, l]));
  const art = (l) => BASE + l.art;
  const activeEvent = () => EVENTS.find((e) => NOW >= new Date(e.start) && NOW < new Date(e.end) && LV.some((l) => l.cat === e.cat)) || null;
  const eventDaysLeft = (e) => Math.max(1, Math.ceil((new Date(e.end) - NOW) / 86400000));
  // Mockups only (HG_BOOT.sample = [[id, 'progress:62' | 'done' | 'new' | 'locked' | 'open'], ...]): pins these
  // paintings to the front of "All" in the given states so one screenshot can show every card state.
  const SAMPLE = Array.isArray(BOOT.sample) ? BOOT.sample : [];
  const FORCE = new Map(SAMPLE.map(([id, st]) => [id, String(st).split(':')[0]]));
  const isNewDrop = (l) => {
    if (FORCE.get(l.id) === 'new') return true;
    if (!l.drop) return false;
    const age = dayNumber() - Math.floor(Date.parse(l.drop + 'T00:00:00Z') / 86400000);
    return age >= 0 && age < NEW_DROP_DAYS;
  };

  // ---------------------------------------------------------------- demo player state (memory only)
  const S = { mode: 'new', coins: 30, completed: 0, prog: new Map(), gift: false, adsLook: 'a' };
  function seed(mode) {
    S.mode = mode; S.prog.clear(); S.gift = false;
    if (mode === 'new') { S.coins = 30; S.completed = 0; return; }
    S.coins = 137;
    const pick = (cat, n, skip) => LV.filter((l) => l.cat === cat).slice(skip || 0, (skip || 0) + n);
    const done = [...pick('starter', 2), ...pick('homes', 3), ...pick('cats', 2, 1), ...pick('flowers', 1), ...pick('coastal', 1, 2), ...pick('interiors', 1)];
    done.forEach((l, i) => S.prog.set(l.id, { pct: 1, done: true, ts: 1000 - i }));
    const part = [['homes', 4, 0.62], ['cats', 4, 0.31], ['botanical', 1, 0.12], ['landscapes', 2, 0.86]];
    part.forEach(([cat, idx, pct], i) => {
      const l = LV.filter((x) => x.cat === cat)[idx];
      if (l) setProgress(l, pct, 2000 - i);
    });
    S.completed = done.length;
    SAMPLE.forEach(([id, st], i) => {
      const l = byId.get(id), [k, n] = String(st).split(':'); if (!l) return;
      if (k === 'progress') setProgress(l, (Number(n) || 50) / 100, 3000 - i);
      else if (k === 'done') S.prog.set(id, { pct: 1, done: true, ts: 900 - i });
      else S.prog.delete(id);
    });
  }
  const progOf = (l) => S.prog.get(l.id) || { pct: 0, done: false, ts: 0 };
  const cellsOf = (l) => {
    if (l._c) return l._c;
    const bin = atob(l.cells), a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return (l._c = a);
  };
  // Demo progress: whole colours finished one after another (how people actually paint),
  // the last one part-way. The app has the real mask in sp_prog_<id>.f instead.
  function setProgress(l, pct, ts) {
    const cells = cellsOf(l), total = totalOf(l), want = Math.round(total * Math.min(1, pct));
    const order = l.palette.map((p) => p.n).sort((a, b) => hashId(l.id + a) - hashId(l.id + b));
    const full = new Set(); let have = 0, partN = 0, partLeft = 0;
    for (const n of order) {
      const c = l.palette.find((p) => p.n === n).count;
      if (have + c <= want) { full.add(n); have += c; } else { partN = n; partLeft = want - have; break; }
    }
    const f = new Uint8Array(cells.length); let fc = 0;
    for (let i = 0; i < cells.length; i++) {
      const n = cells[i];
      if (!n) continue;
      if (full.has(n) || (n === partN && partLeft-- > 0)) { f[i] = 1; fc++; }
    }
    const done = fc >= total;
    S.prog.set(l.id, { pct: fc / total, done, ts: ts || Date.now(), f: done ? null : f });
    if (done) S.completed++;
  }

  let freeSet = null;
  function buildFreeSet() {                      // same allocation as app.js buildFreeSet
    const pool = LV.filter((l) => l.cat !== 'starter' && !isBridge(l));
    const byCat = {};
    for (const l of pool) (byCat[l.cat] = byCat[l.cat] || []).push(l);
    const free = new Set();
    for (const cat in byCat) free.add(byCat[cat].reduce((b, l) => (scoreOf(l) < scoreOf(b) ? l : b)).id);
    const target = Math.max(free.size, Math.round(pool.length * (1 - LOCKED_SHARE)));
    const rest = [];
    for (const cat in byCat) byCat[cat].forEach((l, i) => { if (!free.has(l.id)) rest.push({ id: l.id, k: i * (1 + (CAT_RANK[cat] || 0)) * 1000 + hashId(l.id) % 1000 }); });
    rest.sort((a, b) => a.k - b.k);
    for (const r of rest) { if (free.size >= target) break; free.add(r.id); }
    freeSet = free;
  }
  function dailyId() {
    let pool = LV.filter((l) => l.cat !== 'starter' && !isBridge(l) && !l.drop);
    if (S.completed < NEW_PLAYER_UNTIL) { const small = pool.filter((l) => totalOf(l) <= 4000); if (small.length) pool = small; }
    return pool.length ? pool[dayNumber() % pool.length].id : null;
  }
  function isLocked(l) {
    if (S.mode !== 'owner' && FORCE.get(l.id) === 'locked') return true;
    if (FORCE.has(l.id)) return false;
    if (S.mode === 'owner' || l.cat === 'starter') return false;
    const p = progOf(l);
    if (isBridge(l) && (S.completed < BRIDGE_UNTIL || p.pct > 0)) return false;
    if (l.id === dailyId()) return false;
    if (!freeSet) buildFreeSet();
    return !freeSet.has(l.id) && !p.done;
  }

  // ---------------------------------------------------------------- grid order
  // Within one category: in progress (latest first), untouched (open ones first, then easiest
  // first), finished last. This is today's shelf order, unchanged.
  function catOrder(list) {
    const e = list.map((l) => ({ l, p: progOf(l) }));
    const rank = (x) => (x.p.done ? 2 : x.p.pct > 0 ? 0 : 1);
    e.sort((a, b) => rank(a) - rank(b) || b.p.ts - a.p.ts || (isLocked(a.l) ? 1 : 0) - (isLocked(b.l) ? 1 : 0) || scoreOf(a.l) - scoreOf(b.l));
    return e.map((x) => x.l);
  }
  // "All": 1 in progress, 2 today's painting, 3 onboarding (starters, then bridges), 4 new drops,
  // 5 the live event, 6 everything else dealt round-robin across categories, 7 finished.
  function allOrder() {
    const out = [], seen = new Set();
    const push = (l) => { if (l && !seen.has(l.id)) { seen.add(l.id); out.push(l); } };
    const untouched = (l) => { const p = progOf(l); return !p.done && p.pct === 0; };
    LV.filter((l) => { const p = progOf(l); return !p.done && p.pct > 0; }).sort((a, b) => progOf(b).ts - progOf(a).ts).forEach(push);
    const d = byId.get(dailyId()); if (d && !progOf(d).done) push(d);
    if (S.completed < NEW_PLAYER_UNTIL) LV.filter((l) => l.cat === 'starter' && untouched(l)).forEach(push);
    else if (S.completed < BRIDGE_UNTIL) LV.filter((l) => isBridge(l) && untouched(l)).forEach(push);
    LV.filter((l) => isNewDrop(l) && untouched(l)).forEach(push);
    const ev = activeEvent();
    if (ev) catOrder(LV.filter((l) => l.cat === ev.cat && !progOf(l).done)).forEach(push);
    const queues = CATS.map(([cat]) => {
      const start = cat === 'starter' ? 99 : SEASONAL.includes(cat) && !(ev && ev.cat === cat) ? DEAL_START.seasonalOff : (DEAL_START[cat] || 0);
      return { start, q: catOrder(LV.filter((l) => l.cat === cat && !seen.has(l.id) && !progOf(l).done)) };
    });
    for (let round = 0, left = true; left; round++) {
      left = false;
      for (const c of queues) {
        if (!c.q.length) continue;
        left = true;
        if (round >= c.start || queues.every((o) => !o.q.length || o.start > round)) push(c.q.shift());
      }
    }
    LV.filter((l) => progOf(l).done).sort((a, b) => progOf(b).ts - progOf(a).ts).forEach(push);
    LV.forEach(push);
    return out;
  }
  function itemsFor(chip) {
    if (chip === 'all' && SAMPLE.length) {
      const front = SAMPLE.map(([id]) => byId.get(id)).filter(Boolean), ids = new Set(front.map((l) => l.id));
      return [...front, ...allOrder().filter((l) => !ids.has(l.id))].map((l) => ({ l }));
    }
    if (chip === 'all') return allOrder().map((l) => ({ l }));
    if (chip === 'myphotos') return [{ create: true }];
    return catOrder(LV.filter((l) => l.cat === chip)).map((l) => ({ l }));
  }

  // ---------------------------------------------------------------- thumbnails
  // One renderer for every not-finished card. Unpainted cells: a high-key grey wash of the
  // picture with a crisp outline wherever the number changes (a clean colouring page, the
  // same data as the in-game board). Painted cells: the player's real palette colour.
  const PAPER = 0xFFF9FBFB;                       // ABGR, = #FBFBF9
  const LINE = [84, 88, 80];
  const palOf = (l) => {
    if (l._p) return l._p;
    const c = new Uint32Array(l.palette.length + 2), g = new Uint32Array(l.palette.length + 2), e = new Uint32Array(l.palette.length + 2);
    for (const p of l.palette) {
      const r = parseInt(p.hex.slice(1, 3), 16), gg = parseInt(p.hex.slice(3, 5), 16), b = parseInt(p.hex.slice(5, 7), 16);
      const lum = (0.299 * r + 0.587 * gg + 0.114 * b) / 255;
      const v = Math.round(192 + 60 * Math.pow(lum, 0.75));             // 192..252: light, never muddy
      c[p.n] = (255 << 24) | (b << 16) | (gg << 8) | r;
      g[p.n] = (255 << 24) | ((v - 3) << 16) | (v << 8) | (v - 1);
      const k = 0.5, m = (x, y) => Math.round(x * (1 - k) + y * k);    // outline = the wash pulled toward ink
      e[p.n] = (255 << 24) | (m(v - 3, LINE[2]) << 16) | (m(v, LINE[1]) << 8) | m(v - 1, LINE[0]);
    }
    return (l._p = { c, g, e });
  };
  const idCache = new Map();
  function drawPage(cv, l, s, filled, full) {
    const W = l.width, cells = cellsOf(l), H = cells.length / W, cw = W * s, ch = H * s;
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    const ctx = cv.getContext('2d');
    const key = cw + 'x' + ch;
    let img = idCache.get(key);
    if (!img) { img = ctx.createImageData(cw, ch); idCache.set(key, img); }
    const px = new Uint32Array(img.data.buffer), pal = palOf(l);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x, n = cells[i];
        const on = full || (filled && filled[i]);
        const col = n ? (on ? pal.c[n] : pal.g[n]) : PAPER;
        let right = false, down = false;
        if (!full) {
          if (x < W - 1 && cells[i + 1] !== n) right = !(on && filled && filled[i + 1]);
          if (y < H - 1 && cells[i + W] !== n) down = !(on && filled && filled[i + W]);
        }
        const edge = n ? (on ? pal.e[n] : pal.e[n]) : 0xFFC9CDC6;
        const x0 = x * s;
        for (let dy = 0; dy < s; dy++) {
          let o = (y * s + dy) * cw + x0;
          const lastRow = down && dy === s - 1;
          for (let dx = 0; dx < s; dx++) px[o++] = (lastRow || (right && dx === s - 1)) ? edge : col;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  // ---------------------------------------------------------------- DOM helpers
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const ICON = {
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
    frame: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m4 16 4.500-4.500 3.500 3.500 3-3 5 5"/><circle cx="15.500" cy="9" r="1.2"/>',
    gift: '<rect x="4" y="9" width="16" height="11" rx="2"/><path d="M3 9h18M12 9v11"/><path d="M12 9C9 9 7.500 7.800 7.500 6.300 7.500 5 8.500 4 9.700 4 11.400 4 12 6 12 9Zm0 0c3 0 4.500-1.200 4.500-2.700C16.500 5 15.500 4 14.300 4 12.600 4 12 6 12 9Z"/>',
    check: '<path d="m5 12.500 4.500 4.500L19 7.500"/>',
    camera: '<path d="M4 8.500A1.500 1.500 0 0 1 5.500 7H8l1.500-2.500h5L16 7h2.500A1.500 1.500 0 0 1 20 8.500v9a1.500 1.500 0 0 1-1.500 1.500h-13A1.500 1.500 0 0 1 4 17.500Z"/><circle cx="12" cy="13" r="3.400"/>',
    back: '<path d="M14.500 5.500 8 12l6.500 6.500"/>',
    noads: '<circle cx="12" cy="12" r="9"/><path d="M5.700 5.700l12.600 12.600"/>',
    frames: '<rect x="3" y="7" width="15" height="13" rx="2"/><path d="M7 4h12a2 2 0 0 1 2 2v10"/><path d="m3 17 4.200-4.200 3 3 2.600-2.600L18 18"/>',
    infin: '<path d="M7.500 9a3 3 0 1 0 0 6c2 0 3.200-1.600 4.500-3s2.500-3 4.500-3a3 3 0 1 1 0 6c-2 0-3.200-1.600-4.500-3S9.500 9 7.500 9Z"/>',
  };
  const icon = (name) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'hg-i'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = ICON[name].replace(/(\d)\.(\d)00\b/g, '$1.$2'); return s; };
  const AD_ROUND = '<svg viewBox="0 0 26 26" aria-hidden="true"><circle cx="13" cy="13" r="10.6" fill="none" stroke="#24261F" stroke-width="1.8"/>' +
    '<text x="13" y="16.2" text-anchor="middle" font-family="Figtree,system-ui,sans-serif" font-weight="800" font-size="8.6" letter-spacing=".3" fill="#24261F">AD</text>' +
    '<path d="M5.500 20.500 20.500 5.500" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/><path d="M5.500 20.500 20.500 5.500" stroke="#C1663F" stroke-width="1.8" stroke-linecap="round"/></svg>';

  const events = [];
  function track(name, props) { events.push({ name, props: props || {}, t: Math.round(performance.now()) }); if (!CLEAN) console.debug('[track]', name, props || {}); }

  // ---------------------------------------------------------------- build the screen
  const shell = document.getElementById('hgShell');
  const R = {};
  let chip = 'all', chipCats = [];

  function buildShell() {
    shell.replaceChildren();
    shell.className = 'hg-l-' + LAYOUT + (L.compact ? ' hg-compact' : '') + (THUMB === 'art' ? ' hg-art' : '') + (opt('banner', '') ? ' hg-has-ad' : '');
    shell.style.setProperty('--hg-pad', L.pad + 'px'); shell.style.setProperty('--hg-gap', L.gap + 'px');
    shell.style.setProperty('--hg-r', L.r + 'px'); shell.style.setProperty('--hg-cap', L.cap + 'px');
    if (opt('status', '')) {
      const st = el('div', 'hg-status');
      st.innerHTML = '<span>10:41</span><span class="r"><i style="width:15px;height:10px;clip-path:polygon(0 100%,100% 0,100% 100%)"></i><i style="width:14px;height:10px;border-radius:7px 7px 2px 2px"></i><i style="width:22px;height:11px;border-radius:3px"></i></span>';
      shell.appendChild(st);
    }
    const top = el('header', 'hg-top');
    const search = el('button', 'hg-search'); search.append(icon('search'), el('span', '', T.search)); search.setAttribute('aria-label', T.search);
    search.onclick = () => toast('Search opens here');
    const wall = el('button', 'hg-ibtn'); wall.append(icon('frame')); wall.setAttribute('aria-label', T.gallery);
    wall.onclick = () => toast('My Gallery opens here');
    R.noads = el('button', 'hg-noads'); R.noads.id = 'btnAdFree'; R.noads.setAttribute('aria-label', T.adsAria);
    R.noads.onclick = () => { track('ads_btn_tap', { look: S.adsLook }); openSheet(); };
    R.coins = el('div', 'hg-coins'); R.coins.append(el('i', 'hg-coin'), el('span', '', ''));
    top.append(search, wall, R.noads, R.coins);

    R.scroll = el('div'); R.scroll.id = 'hgScroll';
    R.hero = el('section', 'hg-hero');
    R.gift = el('div', 'hg-gift');
    R.circles = el('div', 'hg-circles');
    R.sentinel = el('div', 'hg-sentinel');
    R.chips = el('nav', 'hg-chips'); R.chips.setAttribute('aria-label', 'Categories');
    R.grid = el('div', 'hg-grid'); R.grid.setAttribute('role', 'list');
    R.end = el('div', 'hg-end', T.end);
    // Compact lobby (layout c): the chip row is not in the flow. It is a bar under the top bar
    // that appears once the category circles have scrolled away, so it costs no height above the fold.
    if (L.compact) { R.scroll.append(R.hero, R.gift, R.circles, R.sentinel, R.grid, R.end); R.chips.classList.add('float'); }
    else R.scroll.append(R.hero, R.gift, R.circles, R.sentinel, R.chips, R.grid, R.end);

    R.scrim = el('div', 'hg-scrim'); R.scrim.onclick = closeSheet;
    R.sheet = el('div', 'hg-sheet'); R.sheet.setAttribute('role', 'dialog'); R.sheet.setAttribute('aria-label', T.sheetH);
    R.paint = el('div', 'hg-paint');
    R.toast = el('div', 'hg-toast');
    R.body = el('div', 'hg-bodywrap'); R.body.append(R.scroll); if (L.compact) R.body.append(R.chips);
    shell.append(top, R.body, R.paint, R.scrim, R.sheet, R.toast);
    if (opt('banner', '')) shell.appendChild(el('div', 'hg-adbanner', 'Ad banner · 54 px'));
    if (!CLEAN) shell.appendChild(buildDemo());

    R.scroll.addEventListener('scroll', onScroll, { passive: true });
    if (!L.compact) new IntersectionObserver((es) => R.chips.classList.toggle('stuck', !es[0].isIntersecting && es[0].boundingClientRect.top < es[0].rootBounds.top + 2),
      { root: R.scroll, threshold: 0 }).observe(R.sentinel);
    new ResizeObserver(() => { layout(); update(); }).observe(R.scroll);
  }

  function renderTop() {
    R.coins.lastChild.textContent = S.coins;
    R.noads.hidden = S.mode === 'owner';
    R.noads.className = 'hg-noads ' + S.adsLook;
    if (S.adsLook === 'a') R.noads.textContent = T.ads;
    else if (S.adsLook === 'b') R.noads.innerHTML = AD_ROUND;
    else { R.noads.replaceChildren(el('span', '', 'AD')); }
  }

  function heroSlides() {
    const out = [], ev = activeEvent();
    const started = LV.filter((l) => { const p = progOf(l); return !p.done && p.pct > 0; }).sort((a, b) => progOf(b).ts - progOf(a).ts);
    if (S.completed < NEW_PLAYER_UNTIL && !started.length) {
      const st = LV.find((l) => l.cat === 'starter' && progOf(l).pct === 0);
      if (st) out.push({ k: 'first', over: T.hFirst, name: st.name, sub: T.hFirstSub, go: T.hStart, arts: [st], tap: () => openCard(st, -1, 'hero') });
    }
    if (started[0]) out.push({ k: 'continue', over: T.hContinue, name: started[0].name, sub: tr(T.hContinueSub, { n: Math.max(1, Math.round(progOf(started[0]).pct * 100)) }), go: T.hResume, arts: [started[0]], tap: () => openCard(started[0], -1, 'hero') });
    const d = byId.get(dailyId());
    if (d) out.push({ k: 'today', over: T.hToday, name: d.name, sub: T.hTodaySub, go: T.hPaint, arts: [d], tap: () => openCard(d, -1, 'hero') });
    if (ev) { const ls = LV.filter((l) => l.cat === ev.cat); out.push({ k: 'event', over: T.hEvent, name: ev.label, sub: tr(T.hEventSub, { n: eventDaysLeft(ev) }), go: T.hSee, arts: ls.slice(0, 3), tap: () => setChip(ev.cat, 'hero') }); }
    const house = ['homes', 'interiors', 'farmhouse'], fc = house[dayNumber() % house.length], fl = LV.filter((l) => l.cat === fc);
    if (fl.length >= 3) out.push({ k: 'featured', over: T.hFeat, name: CAT_LABEL[fc], sub: tr(T.hFeatSub, { n: fl.length }), go: T.hBrowse, arts: [fl[1], fl[0], fl[2]], tap: () => setChip(fc, 'hero') });
    return out;
  }
  function renderHero() {
    const slides = heroSlides();
    const track_ = el('div', 'hg-hero-track'), dots = el('div', 'hg-dots');
    slides.forEach((s, i) => {
      const b = el('button', 'hg-slide'); b.setAttribute('aria-label', s.over + ': ' + s.name);
      const a = el('div', 'art');
      s.arts.forEach((l) => { const im = el('img'); im.alt = ''; im.decoding = 'async'; if (i) im.loading = 'lazy'; im.src = art(l); a.appendChild(im); });
      const cap = el('div', 'cap'), tx = el('div', 'tx');
      tx.append(el('div', 'hg-over', s.over), el('h2', '', s.name), el('div', 'sub', s.sub));
      cap.append(tx, el('span', 'hg-go', s.go));
      b.append(a, cap); b.onclick = () => { track('home_hero_tap', { slide: s.k, pos: i }); s.tap(); };
      track_.appendChild(b); dots.appendChild(el('i', i ? '' : 'on'));
    });
    track_.addEventListener('scroll', () => {
      const i = Math.round(track_.scrollLeft / Math.max(1, track_.clientWidth));
      [...dots.children].forEach((d, k) => d.classList.toggle('on', k === i));
    }, { passive: true });
    R.hero.replaceChildren(track_, dots);
    const n = Number(opt('slide', 0)); if (n) requestAnimationFrame(() => { track_.scrollLeft = n * track_.clientWidth; });
  }
  function renderGift() {
    const btn = el('button'); btn.disabled = S.gift;
    if (S.gift) btn.append(icon('check')); else btn.append(document.createTextNode('+5'), el('i', 'hg-coin'));
    btn.onclick = () => { S.gift = true; S.coins += 5; renderTop(); renderGift(); };
    const ic = el('span', 'ic'); ic.append(icon('gift'));
    const dots = el('span', 'dots'); const streak = S.mode === 'new' ? 0 : 3;
    for (let i = 0; i < 7; i++) dots.appendChild(el('i', i < streak + (S.gift ? 1 : 0) ? 'on' : ''));
    R.gift.replaceChildren(ic, el('b', '', S.gift ? T.giftDone : T.gift), dots, btn);
  }
  function renderCircles() {
    R.circles.replaceChildren();
    for (const cat of chipCats) {
      const sample = LV.find((l) => l.cat === cat);
      const b = el('button', 'hg-circ' + (chip === cat ? ' on' : '')); b.dataset.cat = cat;
      const c = el('div', 'c'); const im = el('img'); im.alt = ''; im.loading = 'lazy'; im.decoding = 'async'; im.src = art(sample); c.appendChild(im);
      b.append(c, el('span', '', CAT_LABEL[cat])); b.onclick = () => setChip(cat, 'circle');
      R.circles.appendChild(b);
    }
    const p = el('button', 'hg-circ' + (chip === 'myphotos' ? ' on' : '')); const pc = el('div', 'c'); pc.append(icon('camera'));
    p.append(pc, el('span', '', T.myPhotos)); p.onclick = () => setChip('myphotos', 'circle'); R.circles.appendChild(p);
  }
  function renderChips() {
    R.chips.replaceChildren();
    const ev = activeEvent();
    const mk = (id, label) => {
      const b = el('button', 'hg-chip' + (chip === id ? ' on' : '')); b.dataset.cat = id; b.setAttribute('aria-pressed', chip === id);
      b.appendChild(document.createTextNode(label));
      if (ev && ev.cat === id) b.appendChild(el('i', 'dot'));
      b.onclick = () => setChip(id, 'chip'); R.chips.appendChild(b);
    };
    mk('all', T.all); chipCats.forEach((c) => mk(c, CAT_LABEL[c])); mk('myphotos', T.myPhotos);
  }
  function computeChipCats() {
    const ev = activeEvent();
    let cats = CATS.map((c) => c[0]).filter((c) => LV.some((l) => l.cat === c));
    if (ev) cats = [ev.cat, ...cats.filter((c) => c !== ev.cat)];
    const st = cats.indexOf('starter');
    if (st >= 0) { cats.splice(st, 1); if (S.completed < NEW_PLAYER_UNTIL) cats.unshift('starter'); else cats.push('starter'); }
    chipCats = cats;
  }

  // ---------------------------------------------------------------- virtual grid (fixed geometry, pooled cards)
  const GAP = L.gap, OVER = 2;
  // Where "the grid starts": the scroll position that puts the first row right under the chips.
  const anchorTop = () => (L.compact ? Math.max(0, R.grid.offsetTop - CHIPS_H - 8) : R.sentinel.offsetTop + 1);   // the sentinel, not the sticky chips: a stuck element reports its stuck offset
  // Collection banners (layout c, chip All): one fixed-height row after grid rows 2, 6, 10, 14.
  const breaksBefore = (row) => (V.breaks.length ? Math.min(V.breaks.length, Math.max(0, Math.floor((row - BREAK_FIRST) / BREAK_EVERY) + 1)) : 0);
  const rowY = (row) => row * V.rowH + breaksBefore(row) * (BREAK_H + GAP);
  const rowAt = (y) => { let r = Math.max(0, Math.floor(y / V.rowH)); while (r > 0 && rowY(r) > y) r--; return r; };
  function collections() {
    if (!L.breakers || chip !== 'all') return [];
    const ev = activeEvent(), out = [];
    const add = (cat, label, sub) => { const ls = LV.filter((l) => l.cat === cat); if (ls.length >= 3 && !out.some((o) => o.cat === cat)) out.push({ cat, label, sub: sub || tr(T.brkSub, { n: ls.length }), arts: ls.slice(0, 3) }); };
    if (ev) add(ev.cat, ev.label, tr(T.brkEvent, { n: eventDaysLeft(ev) }));
    ['homes', 'cats', 'interiors', 'farmhouse', 'coastal'].forEach((c) => add(c, CAT_LABEL[c]));
    return out.slice(0, BREAK_MAX);
  }
  function buildBreaks() {
    for (const n of V.breakEls) n.remove();
    V.breakEls = []; V.breaks = collections();
    V.breaks.forEach((c, i) => {
      const b = el('button', 'hg-break'); b.setAttribute('aria-label', c.label + ', ' + c.sub);
      const fan = el('span', 'fan'); c.arts.forEach((l) => { const im = el('img'); im.alt = ''; im.loading = 'lazy'; im.decoding = 'async'; im.src = art(l); fan.appendChild(im); });
      const tx = el('span', 'tx'); tx.append(el('span', 'hg-over', T.brkOver), el('b', '', c.label), el('span', 'sub', c.sub));
      const go = el('span', 'go'); go.append(icon('back'));
      b.append(fan, tx, go); b.onclick = () => { track('home_collection_tap', { cat: c.cat, pos: i }); setChip(c.cat, 'banner'); };
      R.grid.appendChild(b); V.breakEls.push(b);
    });
  }
  const V = { breaks: [], breakEls: [], items: [], pool: [], bound: new Map(), card: 0, rowH: 0, top: 0, jobs: [], raf: 0, drawRaf: 0, maxRow: 0, viewed: false };
  function makeCard() {
    const b = el('button', 'hg-card'); b.setAttribute('role', 'listitem'); b.hidden = true;
    const cv = el('canvas'), im = el('img'); im.alt = ''; im.decoding = 'async';
    im.onload = () => { if (im.getAttribute('src')) im.classList.add('on'); };
    const tag = el('span', 'hg-tag'), watch = el('span', 'hg-watch'), prog = el('span', 'hg-prog'), done = el('span', 'hg-done');
    watch.append(el('i'), document.createTextNode(T.watch));
    prog.innerHTML = '<svg viewBox="0 0 20 20"><circle class="tr" cx="10" cy="10" r="7"/><circle class="fi" cx="10" cy="10" r="7" stroke-dasharray="44"/></svg><span></span>';
    done.append(icon('check'));
    const cap = el('span', 'hg-cap'), capName = el('b'), capMeta = el('span'); cap.append(capName, capMeta);
    b.append(cv, im, tag, watch, prog, done, cap);
    b._ = { cv, im, tag, watch, prog, done, cap, capName, capMeta, idx: -1, token: 0 };
    b.addEventListener('click', () => { const it = V.items[b._.idx]; if (!it) return; if (it.create) toast('The photo picker opens here'); else openCard(it.l, b._.idx, 'grid'); });
    R.grid.appendChild(b);
    return b;
  }
  function layout() {
    const w = R.grid.clientWidth; if (!w) return;
    V.card = (w - GAP) / 2; V.rowH = V.card + L.cap + GAP; V.top = R.grid.offsetTop;
    const rows = Math.ceil(V.items.length / 2);
    // a banner only shows when at least one row follows it
    while (V.breaks.length && BREAK_FIRST + (V.breaks.length - 1) * BREAK_EVERY >= rows) { V.breaks.pop(); V.breakEls.pop().remove(); }
    R.grid.style.height = Math.max(0, rowY(rows - 1) + V.rowH - GAP) + 'px';
    V.breakEls.forEach((n, i) => { n.style.transform = `translate3d(0,${rowY(BREAK_FIRST + i * BREAK_EVERY) - BREAK_H - GAP}px,0)`; });
    const need = (Math.ceil(R.scroll.clientHeight / V.rowH) + 1 + OVER * 2) * 2;
    while (V.pool.length < need) V.pool.push(makeCard());
    for (const b of V.pool) { b.style.width = V.card + 'px'; b.style.height = (V.card + L.cap) + 'px'; }
    for (const [idx, b] of V.bound) place(b, idx);
  }
  const place = (b, idx) => { b.style.transform = `translate3d(${(idx % 2) * (V.card + GAP)}px,${rowY(Math.floor(idx / 2))}px,0)`; };
  function stateOf(l) { const p = progOf(l); return p.done ? 'done' : p.pct > 0 ? 'progress' : isLocked(l) ? 'locked' : 'open'; }
  function bind(b, idx) {
    const it = V.items[idx], d = b._;
    d.idx = idx; d.token++; V.bound.set(idx, b); place(b, idx); b.hidden = false;
    d.im.classList.remove('on'); d.im.removeAttribute('src');
    d.tag.hidden = d.watch.hidden = d.prog.hidden = d.done.hidden = true;
    if (it.create) {
      b.className = 'hg-card create'; d.cv.style.display = 'none';
      if (!b._.cr) { b._.cr = el('span', '', T.newFromPhoto); b._.ci = icon('camera'); }
      b.append(b._.ci, b._.cr); b.setAttribute('aria-label', T.newFromPhoto); return;
    }
    if (b._.cr) { b._.cr.remove(); b._.ci.remove(); }
    b.className = 'hg-card'; d.cv.style.display = '';
    const l = it.l, p = progOf(l), st = stateOf(l), ev = activeEvent();
    b.dataset.id = l.id; b.dataset.state = st;
    const pctTxt = Math.max(1, Math.round(p.pct * 100)) + '%';
    b.setAttribute('aria-label', l.name + (st === 'done' ? ', finished' : st === 'progress' ? ', ' + pctTxt + ' painted' : st === 'locked' ? ', watch a video to paint' : ''));
    if (st !== 'done') {
      if (l.id === dailyId() && !FORCE.has(l.id)) { d.tag.hidden = false; d.tag.className = 'hg-tag today'; d.tag.textContent = T.tagToday; }
      else if (isNewDrop(l)) { d.tag.hidden = false; d.tag.className = 'hg-tag'; d.tag.textContent = T.tagNew; }
      else if (ev && ev.cat === l.cat && chip === 'all') { d.tag.hidden = false; d.tag.className = 'hg-tag event'; d.tag.textContent = CAT_LABEL[l.cat]; }
    }
    if (st === 'locked') d.watch.hidden = false;
    if (st === 'progress') { d.prog.hidden = false; d.prog.lastChild.textContent = pctTxt; d.prog.querySelector('.fi').setAttribute('stroke-dashoffset', (44 * (1 - p.pct)).toFixed(1)); }
    if (st === 'done') d.done.hidden = false;
    if (L.cap) {
      d.capName.textContent = l.name;
      d.capMeta.textContent = st === 'done' ? T.capDone : st === 'progress' ? tr(T.capProg, { n: Math.max(1, Math.round(p.pct * 100)) }) : st === 'locked' ? T.capLocked : tr(T.capOpen, { cat: CAT_LABEL[l.cat] || '', n: l.palette.length });
    }
    if (THUMB === 'art') {
      // Every state shows the finished painting. The card sits on the painting's dominant colour
      // until the image has decoded, so a fast fling shows colour, never grey boxes.
      d.cv.style.display = 'none';
      b.style.backgroundColor = l._dom || (l._dom = l.palette.reduce((m, c) => (c.count > m.count ? c : m)).hex);
      d.im.src = art(l);
      return;
    }
    b.style.backgroundColor = '';
    V.jobs.push({ b, token: d.token });
    if (!V.drawRaf) V.drawRaf = requestAnimationFrame(drain);
  }
  // Canvas work is queued and capped per frame, so a fast fling never pays for more than a
  // few milliseconds of drawing between two compositor frames.
  function drain() {
    V.drawRaf = 0;
    const t0 = performance.now();
    const st = R.scroll.scrollTop - V.top, mid = st + R.scroll.clientHeight / 2;
    V.jobs.sort((a, b2) => Math.abs(rowY(Math.floor(a.b._.idx / 2)) - mid) - Math.abs(rowY(Math.floor(b2.b._.idx / 2)) - mid));
    while (V.jobs.length && performance.now() - t0 < 5) {
      const j = V.jobs.shift(), d = j.b._;
      if (d.token !== j.token) continue;
      const it = V.items[d.idx]; if (!it || it.create) continue;
      const l = it.l, p = progOf(l);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const s = Math.max(2, Math.min(8, Math.round(V.card * dpr / l.width)));
      drawPage(d.cv, l, s, p.f, p.done);
      if (p.done) d.im.src = art(l);              // the painted art fades in over the flat colours
    }
    if (V.jobs.length) V.drawRaf = requestAnimationFrame(drain);
  }
  function update() {
    if (!V.rowH) return;
    const st = R.scroll.scrollTop, vh = R.scroll.clientHeight, rows = Math.ceil(V.items.length / 2);
    const r0 = Math.max(0, rowAt(st - V.top) - OVER);
    const r1 = Math.min(rows - 1, rowAt(st + vh - V.top) + OVER);
    if (L.compact) R.chips.classList.toggle('stuck', st >= anchorTop() - 1 && st > 0);
    const i0 = r0 * 2, i1 = Math.min(V.items.length - 1, r1 * 2 + 1);
    const free = [];
    for (const [idx, b] of V.bound) if (idx < i0 || idx > i1) { V.bound.delete(idx); b._.idx = -1; b._.token++; free.push(b); }
    for (const b of V.pool) if (b._.idx === -1 && !free.includes(b)) free.push(b);
    for (let i = i0; i <= i1; i++) if (!V.bound.has(i)) { const b = free.pop(); if (!b) break; bind(b, i); }
    for (const b of free) b.hidden = true;
    const seenRow = Math.min(rows - 1, rowAt(st + vh - V.top));
    if (seenRow > V.maxRow) V.maxRow = seenRow;
    if (!V.viewed && st + vh - V.top > V.rowH * 0.5) { V.viewed = true; track('home_grid_view', { chip, items: V.items.length, mode: S.mode }); }
  }
  function onScroll() { if (!V.raf) V.raf = requestAnimationFrame(() => { V.raf = 0; update(); }); }
  function resetGrid() {
    for (const [, b] of V.bound) { b._.idx = -1; b._.token++; b.hidden = true; }
    V.bound.clear(); V.jobs.length = 0; V.maxRow = 0; V.viewed = false;
    V.items = itemsFor(chip);
    buildBreaks();
    layout(); update();
  }
  function refreshCard(id) { for (const [idx, b] of V.bound) if (V.items[idx].l && V.items[idx].l.id === id) bind(b, idx); }

  function setChip(id, source) {
    if (id === chip && source === 'chip') { R.scroll.scrollTop = Math.min(R.scroll.scrollTop, anchorTop()); return; }
    const from = chip; chip = id;
    for (const n of R.chips.children) { const on = n.dataset.cat === id; n.classList.toggle('on', on); n.setAttribute('aria-pressed', on); if (on && n.scrollIntoView) n.scrollIntoView({ inline: 'center', block: 'nearest' }); }
    for (const n of R.circles.children) n.classList.toggle('on', n.dataset.cat === id);
    resetGrid();
    const chipsTop = anchorTop();
    if (source !== 'chip' || R.scroll.scrollTop > chipsTop) R.scroll.scrollTop = chipsTop;   // grid starts right under the chips
    update();
    if (source !== 'boot') track('home_chip', { chip: id, from, source, items: V.items.length });
  }

  // ---------------------------------------------------------------- opening a painting (stub) + scroll restore
  let saved = null;
  function openCard(l, pos, source) {
    const st = stateOf(l);
    track('home_card_open', { id: l.id, cat: l.cat, pos, row: pos < 0 ? -1 : Math.floor(pos / 2), chip, state: st, locked: st === 'locked', source });
    if (st === 'locked') { toast('Watch a short video to paint this one (the unlock sheet opens here)'); return; }
    // The app hides #gallery with display:none, which drops scrollTop. Save and put it back.
    saved = { top: R.scroll.scrollTop, chip };
    R.scroll.style.display = 'none';
    const p = () => progOf(l);
    const bar = el('div', 'bar'), back = el('button', 'hg-ibtn'); back.append(icon('back')); back.setAttribute('aria-label', 'Back');
    bar.append(back, el('b', '', l.name));
    const stage = el('div', 'stage'), cv = el('canvas'); stage.appendChild(cv);
    const acts = el('div', 'acts'), more = el('button', 'hg-btn pri', 'Paint a little'), fin = el('button', 'hg-btn sec', 'Finish it');
    acts.append(more, fin, el('div', 'note', 'Stand-in for the painting screen. Go back to see the card keep its place.'));
    const draw = () => drawPage(cv, l, Math.max(2, Math.round(720 / l.width)), p().f, p().done);
    more.onclick = () => { setProgress(l, Math.min(1, p().pct + 0.18)); draw(); };
    fin.onclick = () => { setProgress(l, 1); draw(); };
    back.onclick = () => {
      R.paint.classList.remove('on');
      R.scroll.style.display = '';
      R.scroll.scrollTop = saved.top;            // same frame, before paint: no jump
      layout(); update(); refreshCard(l.id); renderHero(); renderTop();
      track('home_return', { id: l.id, restored_top: Math.round(saved.top) });
    };
    R.paint.replaceChildren(bar, stage, acts); R.paint.classList.add('on'); draw();
  }

  // ---------------------------------------------------------------- remove-ads sheet
  function openSheet() {
    const trio = el('div', 'hg-trio');
    ['dusk_cottage', 'bridge_lighthouse', 'cat_window'].forEach((id) => { const l = byId.get(id) || LV[0]; const im = el('img'); im.alt = ''; im.src = art(l); trio.appendChild(im); });
    const ben = el('div', 'hg-ben');
    [['noads', T.b1, T.b1s], ['frames', tr(T.b2, { n: LV.length }), T.b2s], ['infin', T.b3, T.b3s]].forEach(([ic, a, b]) => {
      const row = el('div', 'b'), i = el('div', 'ic'), tx = el('div'); i.append(icon(ic)); tx.append(el('b', '', a), el('span', '', b)); row.append(i, tx); ben.appendChild(row);
    });
    const buy = el('button', 'hg-btn pri'); buy.append(document.createTextNode(T.buy), el('span', 'pr', '·'), document.createTextNode(PRICE));
    buy.onclick = () => { closeSheet(); setState('owner'); toast('Thank you. The ads are off and every painting is open.'); };
    const no = el('button', 'hg-btn ter', T.notNow); no.onclick = closeSheet;
    const legal = el('p', 'hg-legal'); legal.append(document.createTextNode(T.legal), el('br')); legal.appendChild(el('a', '', T.restore));
    R.sheet.replaceChildren(el('div', 'hg-grab'), trio, el('h2', '', T.sheetH), el('p', 'sub', T.sheetSub), ben, buy, no, legal);
    R.scrim.classList.add('on'); R.sheet.classList.add('on');
    track('upsell_shown', { trigger: 'chip', auto: false });
  }
  function closeSheet() { R.scrim.classList.remove('on'); R.sheet.classList.remove('on'); }

  let toastT = 0;
  function toast(msg) { R.toast.textContent = msg; R.toast.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => R.toast.classList.remove('on'), 2200); }

  // ---------------------------------------------------------------- demo panel (prototype only)
  function buildDemo() {
    const d = el('div', 'hg-demo'), panel = el('div', 'panel'), tgl = el('button', '', 'Demo');
    const seg = (title, opts, get, set) => {
      panel.appendChild(el('p', '', title)); const s = el('div', 'seg');
      opts.forEach(([v, label]) => { const b = el('button', get() === v ? 'on' : '', label); b.onclick = () => { set(v); [...s.children].forEach((x) => x.classList.toggle('on', x === b)); }; s.appendChild(b); });
      panel.appendChild(s);
    };
    seg('Player', [['new', 'New'], ['returning', 'Returning'], ['owner', 'Paid']], () => S.mode, setState);
    seg('Layout (reloads)', [['a', 'A'], ['b', 'B'], ['c', 'C']], () => LAYOUT, (v) => { const q = new URLSearchParams(location.search); q.set('layout', v); q.set('state', S.mode); location.search = q.toString(); });
    seg('Ads button', [['a', 'Pill'], ['b', 'Round'], ['c', 'Badge']], () => S.adsLook, (v) => { S.adsLook = v; renderTop(); });
    const fps = el('div', 'fps', 'Scroll to measure'); panel.appendChild(fps);
    tgl.onclick = () => d.classList.toggle('open');
    d.append(panel, tgl);
    let last = 0, acc = [], idle = 0;
    R.scroll.addEventListener('scroll', () => { idle = 0; }, { passive: true });
    const loop = (t) => { if (last && idle < 12) { acc.push(t - last); if (acc.length > 90) acc.shift(); } idle++; last = t;
      if (d.classList.contains('open') && acc.length > 20 && idle < 12) { const avg = acc.reduce((a, b) => a + b, 0) / acc.length; fps.textContent = `${(1000 / avg).toFixed(0)} fps while scrolling, worst frame ${Math.max(...acc).toFixed(0)} ms, ${V.pool.length} cards for ${V.items.length} paintings`; }
      requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    return d;
  }

  function setState(mode) {
    const ownerFrom = S.mode;
    if (mode === 'owner') { if (ownerFrom === 'new') seed('returning'); S.mode = 'owner'; } else seed(mode);
    freeSet = null; computeChipCats();
    if (!chipCats.includes(chip) && chip !== 'all' && chip !== 'myphotos') chip = 'all';
    renderTop(); renderHero(); renderGift(); renderCircles(); renderChips(); resetGrid();
  }

  // ---------------------------------------------------------------- boot
  window.__hg = { S, V, events, track, drawPage, cellsOf, setProgress, progOf, setState, setChip, openSheet, byId, levels: LV,
    get scroller() { return R.scroll; }, get chipsTop() { return anchorTop(); }, layout: LAYOUT, thumb: THUMB,
    // what a player sees before scrolling: cards fully and partly inside the scroller
    fold() { const s = R.scroll.getBoundingClientRect(); let full = 0, part = 0; for (const [, b] of V.bound) { const r = b.getBoundingClientRect(); if (r.top >= s.top - 0.5 && r.bottom <= s.bottom + 0.5) full++; else if (r.bottom > s.top + 1 && r.top < s.bottom - 1) part++; } return { full, part, card: Math.round(V.card * 10) / 10, cardH: Math.round((V.card + L.cap) * 10) / 10, gridTop: Math.round(R.grid.getBoundingClientRect().top), scrollerBottom: Math.round(s.bottom) }; }, itemsFor };
  if (!shell) return;                             // helper-only use (mockup close-up pages)
  buildShell();
  S.adsLook = String(opt('ads', 'a'));
  chip = String(opt('chip', 'all'));
  setState(String(opt('state', 'new')));
  const sc = opt('scroll', '');
  const applyScroll = () => { if (sc === 'grid') R.scroll.scrollTop = anchorTop(); else if (sc) R.scroll.scrollTop = Number(sc); update(); };
  applyScroll(); requestAnimationFrame(applyScroll);
  if (opt('sheet', '')) openSheet();
  window.__hg.ready = true;
})();
