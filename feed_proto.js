/* Home feed prototype for Cozy Home: Color by Number.
 *
 * Modules (each is self-contained and takes its dependencies as arguments, so
 * they can be lifted into app.js one at a time):
 *
 *   FeedOrder       pure functions: which painting goes where in the feed
 *   RevealPlan      pure functions: in what order a painting's cells bloom
 *   ArtCache        decodes + downsizes the painted art off the main thread
 *   RevealAnimator  one rAF loop that paints cells onto a card's canvas
 *   CardRenderer    builds / rebinds the recycled card DOM
 *   FeedController  scroller, recycling, visibility, hint, telemetry
 *
 * The only thing these modules know about the game is the `host` object
 * (see "PROTOTYPE HOST" at the bottom). In app.js the host is ~12 one-liners
 * over functions that already exist (isLocked, levelProgressSummary, ...).
 * See docs/FEED_DESIGN.md for the integration plan.
 */
(function () {
'use strict';

const CFG = {
  pool: 5,               // recycled card nodes (prev, current, next, +2)
  dprCap: 2,             // canvas backing-store cap; 1.5 on low-memory phones
  artCache: 7,           // decoded bitmaps kept (about 2 MB each at dpr 2)
  teaseAt: 0.30,         // card >= 30% visible: first colour only
  revealAt: 0.60,        // card >= 60% visible: the rest of the reveal
  target: [0.38, 0.52],  // share of cells the reveal stops at
  maxStages: 6,          // colours per reveal
  startDelay: 180,       // ms after a card qualifies before paint starts
  softLag: 16,           // cells that trail the brush front at half strength
  hintIdleMs: 2500,      // idle time on the first card before the nudge
  hintMaxSessions: 2,    // the nudge is shown in at most this many sessions
  hintNudgePx: 56,
  idleAdvanceMs: 0,      // 0 = off (recommended). >0: ambient auto-advance
  cycleEndCard: true,    // "you have seen everything" stopping cue per cycle
};

// ---------------------------------------------------------------- utils
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function hexRGB(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

// ================================================================ FeedOrder
// buildFeed(input) -> [{ id, reason }]
//
// input = {
//   levels:    [{ id, cat }]            catalog order, 'myphotos' already removed
//   progress:  { [id]: { pct, done, ts } }
//   locked:    (id) => boolean
//   dailyId, starterId, eventCat:  string | null
//   newIds:    Set<string>
//   catWeight: { [cat]: number }   optional editorial weight (shelf order), default 1
//   seed:      integer (day number ^ install hash: stable for the day)
//   cycle:     0 for the first pass, 1.. for the repeats
// }
//
// Pure: same input, same output. No Date, no storage, no Math.random.
const FeedOrder = {
  HEAD_CONTINUE: 2,     // in-progress paintings pinned near the top
  HEAD_FRESH: 4,        // new drops + event paintings pinned after them
  FREE_RUNWAY: 3,       // first cards of the mix are always free

  affinity(levels, progress) {
    // Favourite categories, inferred from what the player finished (weight 1)
    // or started (weight 0.5). Returns cat -> multiplier in [1, 3].
    const pts = {}; let sum = 0;
    for (const l of levels) {
      const p = progress[l.id];
      if (!p) continue;
      const w = p.done ? 1 : p.pct > 0 ? 0.5 : 0;
      if (w) { pts[l.cat] = (pts[l.cat] || 0) + w; sum += w; }
    }
    const out = {};
    for (const l of levels) out[l.cat] = 1 + (sum ? 2 * (pts[l.cat] || 0) / sum : 0);
    return out;
  },

  buildFeed(input) {
    const { levels, progress, locked, dailyId, starterId, eventCat, newIds, seed, cycle } = input;
    const catWeight = input.catWeight || {};
    const rnd = mulberry32((seed ^ Math.imul(cycle + 1, 0x9E3779B1)) >>> 0);
    const byId = new Map(levels.map((l) => [l.id, l]));
    const prog = (id) => progress[id] || { pct: 0, done: false, ts: 0 };
    const out = []; const used = new Set();
    const push = (id, reason) => {
      if (!id || used.has(id) || !byId.has(id)) return false;
      used.add(id); out.push({ id, reason }); return true;
    };

    if (cycle === 0) {
      // 1. onboarding quick win, then today's painting
      if (starterId && !prog(starterId).done) push(starterId, 'starter');
      if (dailyId && !prog(dailyId).done) push(dailyId, prog(dailyId).pct > 0 ? 'continue' : 'daily');
      // 2. most recent unfinished work
      levels.filter((l) => prog(l.id).pct > 0 && !prog(l.id).done)
        .sort((a, b) => prog(b.id).ts - prog(a.id).ts)
        .slice(0, this.HEAD_CONTINUE).forEach((l) => push(l.id, 'continue'));
      // 3. new drops, then the live event (untouched only), free ones first.
      //    Never two of one category in a row, so an event shows as single
      //    cards here; the rest of it is boosted inside the mix below.
      const fresh = levels.filter((l) => !used.has(l.id) && prog(l.id).pct === 0 && !prog(l.id).done
        && (newIds.has(l.id) || (eventCat && l.cat === eventCat)))
        .map((l) => ({ l, k: (newIds.has(l.id) ? 0 : 2) + (locked(l.id) ? 1 : 0) + rnd() * 0.9 }))
        .sort((a, b) => a.k - b.k);
      let n = 0;
      for (const f of fresh) {
        if (n >= this.HEAD_FRESH) break;
        const last = out.length ? byId.get(out[out.length - 1].id).cat : null;
        if (f.l.cat === last) continue;
        push(f.l.id, newIds.has(f.l.id) ? 'new' : 'event'); n++;
      }
    }

    // 4. the mix. Finished paintings never come back in cycle 0 and go last after it.
    const aff = this.affinity(levels, progress);
    const pool = new Map();          // cat -> candidates, best first
    const tail = [];
    let remaining = 0, lockedLeft = 0;
    for (const l of levels) {
      if (used.has(l.id)) continue;
      if (prog(l.id).done) { if (cycle > 0) tail.push(l); continue; }
      const isNew = newIds.has(l.id), isEvent = !!eventCat && l.cat === eventCat;
      const score = rnd() + (prog(l.id).pct > 0 ? 0.6 : 0) + (isNew ? 0.3 : 0);
      if (!pool.has(l.cat)) pool.set(l.cat, []);
      const c = { l, score, locked: locked(l.id), reason: isNew ? 'new' : isEvent ? 'event' : 'foryou' };
      pool.get(l.cat).push(c); remaining++; if (c.locked) lockedLeft++;
    }
    for (const arr of pool.values()) arr.sort((a, b) => b.score - a.score);
    let lastCat = out.length ? byId.get(out[out.length - 1].id).cat : null;
    let lastLocked = out.length ? locked(out[out.length - 1].id) : false;
    let mixed = 0, prevCat = null, prevCat2 = null;
    while (remaining > 0) {
      // Free/locked rhythm: a free runway first, then never two locked in a
      // row. In open slots locked cards are taken at the rate that uses free
      // and locked up together, so the paywalled ones do not pool at the end.
      const r = lockedLeft / remaining;
      const want = mixed < this.FREE_RUNWAY || lastLocked ? 'free'
        : rnd() < r / Math.max(0.05, 1 - r) ? 'locked' : 'any';
      const has = (arr) => want === 'any' || arr.some((c) => c.locked === (want === 'locked'));
      // Category: weighted by what is left (so the big shelves do not pile up
      // at the end), the player's affinity, the editorial shelf weight and a
      // recency penalty; never the same category twice running. A category
      // holding more than half of what is left must go now, or adjacency
      // becomes unavoidable later.
      let best = null, bestW = -1, forced = null, fallback = null, fbW = -1;
      for (const [cat, arr] of pool) {
        if (!arr.length) continue;
        if (arr.length * 2 > remaining && cat !== lastCat) forced = cat;
        if (cat === lastCat) continue;
        const recent = cat === prevCat ? 0.3 : cat === prevCat2 ? 0.6 : 1;   // variety over a 4-card window
        const w = (arr.length / remaining) ** 0.35 * aff[cat] * (catWeight[cat] || 1)
          * (cat === eventCat ? 1.6 : 1) * recent * (0.55 + rnd());
        if (w > fbW) { fbW = w; fallback = cat; }
        if (has(arr) && w > bestW) { bestW = w; best = cat; }
      }
      const cat = forced || best || fallback || lastCat;   // lastCat only when nothing else is left
      const arr = pool.get(cat);
      let i = want === 'any' ? 0 : arr.findIndex((c) => c.locked === (want === 'locked'));
      if (i < 0) i = 0;
      const pick = arr.splice(i, 1)[0];
      remaining--; mixed++; if (pick.locked) lockedLeft--;
      push(pick.l.id, pick.reason);
      prevCat2 = prevCat; prevCat = lastCat; lastCat = cat; lastLocked = pick.locked;
    }
    for (const l of tail) push(l.id, 'revisit');
    return out;
  },
};

// ================================================================ RevealPlan
// plan = { order: Uint16Array of cell indexes, stages: [{ n, start, end, t0, t1 }],
//          total, duration }
// Cells are revealed in `order`; a stage is one palette colour sweeping
// through its regions like a brush.
const RevealPlan = {
  appeal(hex) {
    const [r, g, b] = hexRGB(hex).map((v) => v / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    const s = mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1));
    return (0.2 + s) * (1 - Math.abs(l - 0.55) * 0.9);   // vivid mid-tones first
  },

  // Brush sweep through one colour: flood from the cell nearest `origin`,
  // jump to the next nearest untouched region when a region is done.
  sweep(cells, W, H, list, origin, rnd, limit) {
    const ox = origin % W, oy = (origin / W) | 0;
    const byDist = list.slice().sort((a, b) => {
      const ax = a % W - ox, ay = ((a / W) | 0) - oy, bx = b % W - ox, by = ((b / W) | 0) - oy;
      return ax * ax + ay * ay - (bx * bx + by * by);
    });
    const n = cells[list[0]];
    const seen = new Uint8Array(cells.length);
    const seq = [];
    const q = new Int32Array(list.length); let qh = 0, qt = 0, p = 0;
    while (seq.length < list.length) {
      if (qh === qt) {
        while (seen[byDist[p]]) p++;
        seen[byDist[p]] = 1; q[qt++] = byDist[p];
      }
      const c = q[qh++]; seq.push(c);
      const x = c % W, y = (c / W) | 0;
      if (x > 0 && !seen[c - 1] && cells[c - 1] === n) { seen[c - 1] = 1; q[qt++] = c - 1; }
      if (x < W - 1 && !seen[c + 1] && cells[c + 1] === n) { seen[c + 1] = 1; q[qt++] = c + 1; }
      if (y > 0 && !seen[c - W] && cells[c - W] === n) { seen[c - W] = 1; q[qt++] = c - W; }
      if (y < H - 1 && !seen[c + W] && cells[c + W] === n) { seen[c + W] = 1; q[qt++] = c + W; }
    }
    // feather the front so it reads as a wet edge, not a marching square
    const J = Math.max(4, Math.sqrt(seq.length) * 1.4);
    const keyed = seq.map((c, i) => [i + rnd() * J, c]).sort((a, b) => a[0] - b[0]).map((k) => k[1]);
    return limit && limit < keyed.length ? keyed.slice(0, limit) : keyed;
  },

  timeline(stages, base, perStage, cap, gap) {
    const D = Math.min(cap, base + perStage * stages.length);
    const wsum = stages.reduce((s, st) => s + Math.sqrt(st.end - st.start), 0) || 1;
    const paint = D - gap * (stages.length - 1);
    let t = 0;
    for (const st of stages) {
      st.t0 = t; t += paint * Math.sqrt(st.end - st.start) / wsum; st.t1 = t; t += gap;
    }
    return t - gap;
  },

  // A fresh painting: 2 to 6 of its most characterful colours, stopping at
  // 38-52% so the picture is recognisable but clearly unfinished.
  forLevel(level, cells, seed, cfg) {
    const W = level.width, H = level.height, pal = level.palette;
    const rnd = mulberry32(seed);
    const lists = pal.map(() => []);
    let total = 0;
    for (let i = 0; i < cells.length; i++) { const n = cells[i]; if (n && n <= pal.length) { lists[n - 1].push(i); total++; } }
    const target = (cfg.target[0] + rnd() * (cfg.target[1] - cfg.target[0])) * total;
    const cand = pal.map((p, i) => ({ i, count: lists[i].length, a: this.appeal(p.hex) * (0.85 + rnd() * 0.3) }))
      .filter((c) => c.count > 0).sort((a, b) => b.a - a.a);
    const chosen = []; let cum = 0;
    for (const c of cand) {
      if (chosen.length >= cfg.maxStages - 1 || cum >= target * 0.92) break;
      if (c.count > total * 0.30 || cum + c.count > target * 1.08) continue;
      chosen.push({ i: c.i, limit: 0 }); cum += c.count;
    }
    if (cum < target * 0.92) {
      // finish on a half-swept colour: the brush stops mid-stroke
      const rest = cand.filter((c) => !chosen.some((k) => k.i === c.i)).sort((a, b) => b.count - a.count);
      const need = Math.round(target - cum);
      const c = rest.find((r) => r.count >= need) || rest[0];
      if (c) chosen.push({ i: c.i, limit: Math.min(c.count, need) });
    }
    if (!chosen.length) return { order: new Uint16Array(0), stages: [], total, duration: 0 };
    // focal point: the centre of mass of the lead colour
    const lead = lists[chosen[0].i]; let sx = 0, sy = 0;
    for (const c of lead) { sx += c % W; sy += (c / W) | 0; }
    let origin = Math.round(sy / lead.length) * W + Math.round(sx / lead.length);
    const order = []; const stages = [];
    for (const ch of chosen) {
      const seq = this.sweep(cells, W, H, lists[ch.i], origin, rnd, ch.limit);
      stages.push({ n: ch.i + 1, start: order.length, end: order.length + seq.length });
      for (const c of seq) order.push(c);
      origin = seq[seq.length - 1];
    }
    const duration = this.timeline(stages, 1500, 420, 3400, 120);
    return { order: Uint16Array.from(order), stages, total, duration };
  },

  // A painting the player already started: their real filled cells bloom
  // back from the centre of their work in under a second.
  forProgress(level, cells, filled, seed) {
    const W = level.width; const rnd = mulberry32(seed);
    const list = []; let total = 0, sx = 0, sy = 0;
    for (let i = 0; i < cells.length; i++) {
      if (!cells[i]) continue; total++;
      if (filled[i]) { list.push(i); sx += i % W; sy += (i / W) | 0; }
    }
    const cx = list.length ? sx / list.length : 0, cy = list.length ? sy / list.length : 0;
    const keyed = list.map((c) => {
      const dx = c % W - cx, dy = ((c / W) | 0) - cy;
      return [Math.sqrt(dx * dx + dy * dy) + rnd() * 5, c];
    }).sort((a, b) => a[0] - b[0]).map((k) => k[1]);
    const stages = keyed.length ? [{ n: 0, start: 0, end: keyed.length, t0: 0, t1: 900 }] : [];
    return { order: Uint16Array.from(keyed), stages, total, duration: stages.length ? 900 : 0, own: true };
  },

  countAt(plan, t) {
    let k = 0;
    for (const st of plan.stages) {
      if (t >= st.t1) { k = st.end; continue; }
      if (t <= st.t0) break;
      const u = (t - st.t0) / (st.t1 - st.t0);
      k = st.start + Math.round((st.end - st.start) * (0.5 - 0.5 * Math.cos(Math.PI * u)));
      break;
    }
    return k;
  },
};

// ================================================================ ArtCache
// fetch -> Blob -> createImageBitmap(resize). In Chromium the decode and the
// downscale both happen off the main thread when the source is a Blob, and
// the bitmap is already at canvas size so every later drawImage is a 1:1 blit.
function ArtCache(max) {
  const map = new Map();      // key -> { p: Promise<ImageBitmap|null>, bmp }
  function load(url, w, h, cors) {
    if (!('createImageBitmap' in window) || !window.fetch) return viaImg(url, w, h, cors);
    return fetch(url, cors ? { mode: 'cors' } : undefined)
      .then((r) => { if (!r.ok) throw new Error('http ' + r.status); return r.blob(); })
      .then((b) => createImageBitmap(b, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' }))
      .catch(() => viaImg(url, w, h, cors));
  }
  function viaImg(url, w, h, cors) {          // file://, old WebView, opaque responses
    return new Promise((res) => {
      const img = new Image();
      if (cors) img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => (img.decode ? img.decode().catch(() => {}) : Promise.resolve()).then(() => res(img));
      img.onerror = () => res(null);          // offline: caller keeps the flat-colour reveal
      img.src = url;
    });
  }
  return {
    get(level, w, h) {
      if (!level.art) return Promise.resolve(null);
      const key = level.id + '@' + w + 'x' + h;
      let e = map.get(key);
      if (e) { map.delete(key); map.set(key, e); return e.p; }
      e = { bmp: null };
      e.p = load(level.art, w, h, !!level.remote).then((bmp) => {
        e.bmp = bmp;
        if (!bmp) map.delete(key);            // failed: let a later bind retry
        return bmp;
      });
      map.set(key, e);
      while (map.size > max) {
        const [k, old] = map.entries().next().value;
        map.delete(k);
        if (old.bmp && old.bmp.close) old.bmp.close();
      }
      return e.p;
    },
    peek(level, w, h) { const e = map.get(level.id + '@' + w + 'x' + h); return e ? e.bmp : null; },
  };
}

// ================================================================ RevealAnimator
// A "view" is one bound card canvas:
//   { canvas, ctx, S, geo:{ox,oy,cw,ch,W,H}, level, cells, rgb, plan, st, bmp,
//     goal, onStage, onRest }
// `st` is the per-painting state that survives recycling: { t, ks, kf }.
function RevealAnimator(cfg) {
  const active = new Set();
  let raf = 0, last = 0;
  const scratch = document.createElement('canvas');
  const tiny = document.createElement('canvas');
  const stats = { frames: 0, cells: 0, maxMs: 0 };

  function cellRect(g, c) {
    const x = c % g.W, y = (c / g.W) | 0;
    const x0 = Math.round(g.ox + x * g.cw), y0 = Math.round(g.oy + y * g.ch);
    return [x0, y0, Math.round(g.ox + (x + 1) * g.cw) - x0, Math.round(g.oy + (y + 1) * g.ch) - y0];
  }
  function drawCells(v, from, to, alpha) {
    if (to <= from) return;
    const { ctx, geo: g, plan, bmp, cells, rgb } = v;
    ctx.globalAlpha = alpha;
    for (let i = from; i < to; i++) {
      const c = plan.order[i];
      const r = cellRect(g, c);
      if (bmp) ctx.drawImage(bmp, r[0] - g.ox, r[1] - g.oy, r[2], r[3], r[0], r[1], r[2], r[3]);
      else { ctx.fillStyle = rgb[cells[c] - 1]; ctx.fillRect(r[0], r[1], r[2], r[3]); }
    }
    ctx.globalAlpha = 1;
    stats.cells += to - from;
  }

  // The unpainted board: a pale tonal underdrawing with a faint cell grid.
  function paintBase(v) {
    const { ctx, S, geo: g, level, cells } = v;
    tiny.width = g.W; tiny.height = g.H;
    const tc = tiny.getContext('2d');
    const img = tc.createImageData(g.W, g.H); const d = img.data;
    const tone = level.palette.map((p) => {
      const [r, gg, b] = hexRGB(p.hex);
      return 222 + Math.round((0.299 * r + 0.587 * gg + 0.114 * b) / 255 * 30);
    });
    for (let i = 0; i < cells.length; i++) {
      const n = cells[i]; if (!n) continue;
      const o = i * 4, t = tone[n - 1] || 230;
      d[o] = t; d[o + 1] = t; d[o + 2] = t - 2; d[o + 3] = 255;
    }
    tc.putImageData(img, 0, 0);
    ctx.globalCompositeOperation = 'source-over'; ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, S, S);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tiny, g.ox, g.oy, g.cw * g.W, g.ch * g.H);
    ctx.imageSmoothingEnabled = true;
    if (g.cw >= 6) {                               // grid only when a cell is >= 6 device px
      ctx.fillStyle = 'rgba(60,62,56,.055)';
      for (let x = 1; x < g.W; x++) ctx.fillRect(Math.round(g.ox + x * g.cw), g.oy, 1, g.ch * g.H);
      for (let y = 1; y < g.H; y++) ctx.fillRect(g.ox, Math.round(g.oy + y * g.ch), g.cw * g.W, 1);
    }
  }

  // Everything revealed so far in three blits (used on bind, on art arrival,
  // and for the reduced-motion path). Never loops per cell on the big canvas.
  function paintStatic(v) {
    paintBase(v);
    const { ctx, S, geo: g, plan, st, bmp, cells, level } = v;
    const k = st.ks;
    st.kf = k;
    if (!k) return;
    tiny.width = g.W; tiny.height = g.H;
    const tc = tiny.getContext('2d');
    const img = tc.createImageData(g.W, g.H); const d = img.data;
    const rgbv = level.palette.map((p) => hexRGB(p.hex));
    for (let i = 0; i < k; i++) {
      const c = plan.order[i], o = c * 4, p = rgbv[cells[c] - 1];
      d[o] = p[0]; d[o + 1] = p[1]; d[o + 2] = p[2]; d[o + 3] = 255;
    }
    tc.putImageData(img, 0, 0);
    if (scratch.width !== S) { scratch.width = S; scratch.height = S; }
    const sc = scratch.getContext('2d');
    sc.globalCompositeOperation = 'source-over';
    sc.clearRect(0, 0, S, S);
    sc.imageSmoothingEnabled = false;
    sc.drawImage(tiny, g.ox, g.oy, g.cw * g.W, g.ch * g.H);
    if (bmp) { sc.globalCompositeOperation = 'source-in'; sc.drawImage(bmp, g.ox, g.oy); }
    ctx.drawImage(scratch, 0, 0);
  }

  function goalT(v) {
    const s = v.plan.stages;
    if (!s.length) return 0;
    return s[Math.min(v.goal, s.length) - 1].t1;
  }
  function stageAt(v, k) {
    let n = 0;
    for (const st of v.plan.stages) if (k >= st.end) n++;
    return n;
  }

  function tick(now) {
    raf = 0;
    const t0 = performance.now();
    const dt = Math.min(50, now - last); last = now;
    for (const v of active) {
      const st = v.st, gt = goalT(v);
      if (st.wait > 0) { st.wait -= dt; continue; }
      st.t = Math.min(gt, st.t + dt);
      const k = RevealPlan.countAt(v.plan, st.t);
      const atGoal = st.t >= gt;
      const kf = atGoal ? k : Math.max(st.kf, k - cfg.softLag);
      const before = stageAt(v, st.kf);
      drawCells(v, st.ks, k, 0.5);          // the wet edge
      drawCells(v, st.kf, kf, 1);           // settles to full colour a beat later
      st.ks = Math.max(st.ks, k); st.kf = kf;
      const after = stageAt(v, st.kf);
      if (after !== before && v.onStage) v.onStage(after);
      if (atGoal) { active.delete(v); if (v.onRest) v.onRest(v.goal >= v.plan.stages.length); }
    }
    stats.frames++; stats.maxMs = Math.max(stats.maxMs, performance.now() - t0);
    if (active.size) raf = requestAnimationFrame(tick);
  }

  return {
    stats,
    paintStatic,
    // goal = number of stages to reach (1 = tease, Infinity = full reveal)
    play(v, goal, instant) {
      v.goal = Math.max(v.goal || 0, Math.min(goal, v.plan.stages.length));
      const gt = goalT(v);
      if (v.st.t >= gt) { if (v.onRest) v.onRest(v.goal >= v.plan.stages.length); return; }
      if (instant) {                          // reduced motion: no sweep, just the result
        v.st.t = gt; v.st.ks = RevealPlan.countAt(v.plan, gt);
        paintStatic(v);
        if (v.onStage) v.onStage(stageAt(v, v.st.kf));
        if (v.onRest) v.onRest(v.goal >= v.plan.stages.length);
        return;
      }
      if (!active.has(v)) { v.st.wait = cfg.startDelay; active.add(v); }
      if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
    },
    pause(v) { active.delete(v); },
    busy(v) { return active.has(v); },
    stagesDone(v) { return stageAt(v, v.st.kf); },
  };
}

// ================================================================ CardRenderer
function CardRenderer(host) {
  const icon = (id, cls) => `<svg class="fd-ic ${cls || ''}" aria-hidden="true"><use href="#fd-i-${id}"/></svg>`;
  const TAGS = {
    daily:   () => ['sun', host.t('Today’s painting')],
    new:     () => ['spark', host.t('New')],
    event:   () => ['leaf', (host.activeEvent() || {}).label || host.t('Event')],
    starter: () => ['spark', host.t('Quick start')],
  };
  return {
    create() {
      const n = document.createElement('article');
      n.className = 'fd-card'; n.setAttribute('role', 'button'); n.tabIndex = -1;
      n.innerHTML =
        '<div class="fd-art"><canvas></canvas><div class="fd-tags"></div><div class="fd-prog"><i></i></div></div>' +
        '<div class="fd-info"><div class="fd-text"><h3 class="fd-name"></h3><p class="fd-meta"></p></div>' +
        '<button class="fd-cta" tabindex="-1"></button></div>' +
        '<div class="fd-dots"></div>' +
        '<div class="fd-endbox"><h3></h3><p></p><button class="fd-primary" data-act="top"></button><button data-act="library"></button></div>';
      n._q = {
        art: n.querySelector('.fd-art'), canvas: n.querySelector('canvas'), tags: n.querySelector('.fd-tags'),
        prog: n.querySelector('.fd-prog i'), name: n.querySelector('.fd-name'), meta: n.querySelector('.fd-meta'),
        cta: n.querySelector('.fd-cta'), dots: n.querySelector('.fd-dots'), end: n.querySelector('.fd-endbox'),
      };
      return n;
    },
    layout(n, L) {
      n.style.height = L.cardH + 'px';
      n._q.art.style.width = n._q.art.style.height = L.art + 'px';
      if (n._q.canvas.width !== L.S) { n._q.canvas.width = L.S; n._q.canvas.height = L.S; }
    },
    bindEnd(n, seen) {
      n.className = 'fd-card fd-end';
      const e = n._q.end;
      e.children[0].textContent = host.t('You have seen the whole collection');
      e.children[1].textContent = host.t('That is all {n} paintings. They come round again below, in a new order.').replace('{n}', seen);
      e.children[2].textContent = host.t('Back to the top');
      e.children[3].textContent = host.t('Browse the library');
      n.setAttribute('aria-label', e.children[0].textContent);
    },
    bind(n, item, level, info) {
      // info = { pct, done, locked, tier, minutes, colours, catLabel }
      const q = n._q;
      const cont = info.pct > 0 && !info.done;
      n.className = 'fd-card' + (cont ? ' fd-continue' : '') + (info.locked ? ' fd-locked' : '') + (info.done ? ' fd-done' : '');
      q.name.textContent = level.name;
      q.meta.textContent = cont
        ? host.t('{cat} · {m} min left').replace('{cat}', info.catLabel).replace('{m}', info.minutes)
        : info.done ? host.t('{cat} · finished').replace('{cat}', info.catLabel)
        : `${info.catLabel} · ${info.tier} · ${host.t('about {m} min').replace('{m}', info.minutes)}`;
      const tag = TAGS[item.reason] && TAGS[item.reason]();
      q.tags.innerHTML = tag ? `<span class="fd-tag">${icon(tag[0])}<span></span></span>` : '';
      if (tag) q.tags.firstChild.lastChild.textContent = tag[1];
      q.prog.style.transform = `scaleX(${cont ? info.pct : 0})`;
      const pctTxt = Math.round(info.pct * 100) + '%';
      const cta = cont ? ['brush', host.t('Continue') + ' · ' + pctTxt]
        : info.done ? ['check', host.t('View')]
        : info.locked ? ['play', host.t('Watch')]
        : ['brush', host.t('Paint')];
      q.cta.innerHTML = icon(cta[0]) + '<span></span>';
      q.cta.lastChild.textContent = cta[1];
      n.setAttribute('aria-label', `${cta[1]}: ${level.name}. ${q.meta.textContent}` +
        (info.locked ? '. ' + host.t('Watch a short video to open') : ''));
      // palette dots (max 12, then "+N")
      const pal = level.palette, show = Math.min(pal.length, 12);
      let h = '';
      for (let i = 0; i < show; i++) h += `<span class="fd-dot" data-n="${pal[i].n}" style="--c:${pal[i].hex}"></span>`;
      if (pal.length > show) h += `<span class="fd-dots-more">+${pal.length - show}</span>`;
      q.dots.innerHTML = h;
    },
    markDots(n, usedColours) {
      for (const d of n._q.dots.children) {
        if (d.dataset.n && usedColours.has(+d.dataset.n)) d.classList.add('fd-used');
      }
    },
  };
}

// ================================================================ FeedController
// new FeedController({ host, scroller, track, head, hint, cfg }).start()
function FeedController(opts) {
  const host = opts.host, cfg = Object.assign({}, CFG, opts.cfg || {});
  const scroller = opts.scroller, track = opts.track, head = opts.head, hintEl = opts.hint;
  const cards = CardRenderer(host);
  const anim = RevealAnimator(cfg);
  const art = ArtCache(cfg.artCache);
  const reduced = () => host.reducedMotion();
  const levelById = new Map(host.levels().map((l) => [l.id, l]));

  const items = [];              // the feed so far: { id, reason } | { end: true, seen }
  const states = new Map();      // level id -> { t, ks, kf, wait, plan }  (survives recycling)
  const pool = [];               // card nodes; node._i = bound index, node._v = view
  let L = null;                  // layout metrics
  let cycle = 0, current = 0, started = false, visible = true;
  let scrollRaf = 0, userScrolled = false, touched = false;
  let hintTimer = 0, advanceTimer = 0, hintAnim = null;

  // ---- telemetry (session scoped)
  const sess = { t0: 0, maxPos: 0, seen: new Set(), opens: 0, imp: null };
  function impressionEnd() {
    const imp = sess.imp; if (!imp) return;
    sess.imp = null;
    const dwell = Math.round(performance.now() - imp.t0);
    if (dwell < 300) return;                               // a fly-past is not an impression
    const st = states.get(imp.id);
    host.track('feed_card_impression', {
      level: imp.id, pos: imp.pos, reason: imp.reason, cat: imp.cat, locked: imp.locked,
      dwell_ms: dwell, reveal_pct: st && st.plan.total ? Math.round(100 * st.ks / st.plan.total) : 0,
    });
  }
  function impressionStart(i) {
    const it = items[i]; if (!it || it.end) return;
    if (sess.imp && sess.imp.pos === i) return;
    impressionEnd();
    const lv = levelById.get(it.id);
    sess.imp = { id: it.id, pos: i, reason: it.reason, cat: lv.cat, locked: host.isLocked(lv), t0: performance.now() };
    sess.seen.add(it.id); sess.maxPos = Math.max(sess.maxPos, i);
  }
  function sessionEnd(why) {
    if (!sess.t0) return;
    impressionEnd();
    host.track('feed_depth', {
      max_pos: sess.maxPos, cards_seen: sess.seen.size, opens: sess.opens,
      duration_ms: Math.round(performance.now() - sess.t0), exit: why,
    });
    sess.t0 = 0;
  }
  function sessionStart() {
    sess.t0 = performance.now(); sess.maxPos = current; sess.seen = new Set(); sess.opens = 0;
    host.track('feed_view', { pos: current, cards_loaded: items.length });
  }

  // ---- feed list
  function extend() {
    const lv = host.levels();
    const progress = {};
    for (const l of lv) { const p = host.progress(l); if (p.pct > 0 || p.done) progress[l.id] = { pct: p.pct, done: p.done, ts: p.ts }; }
    const ev = host.activeEvent();
    const part = FeedOrder.buildFeed({
      levels: lv.map((l) => ({ id: l.id, cat: l.cat })), progress,
      locked: (id) => host.isLocked(levelById.get(id)),
      dailyId: host.dailyId(), starterId: host.starterId(), eventCat: ev ? ev.cat : null,
      newIds: new Set(lv.filter((l) => host.isNew(l)).map((l) => l.id)),
      catWeight: host.catWeight ? host.catWeight() : {}, seed: host.seed(), cycle,
    });
    // the join between two cycles must not repeat a category either
    const prev = items.length > 1 ? items[items.length - 2] : null;
    if (prev && part.length > 1 && levelById.get(prev.id).cat === levelById.get(part[0].id).cat) {
      const j = part.findIndex((p) => levelById.get(p.id).cat !== levelById.get(prev.id).cat);
      if (j > 0) { const t = part[0]; part[0] = part[j]; part[j] = t; }
    }
    for (const p of part) items.push(p);
    if (cfg.cycleEndCard) items.push({ end: true, seen: lv.length });
    cycle++;
    if (L) track.style.height = trackH() + 'px';
  }

  // ---- layout
  const INFO_H = 104;            // name row + dots + breathing room under the art
  function measure() {
    const vw = scroller.clientWidth, vh = scroller.clientHeight, headH = head.offsetHeight;
    const artSize = Math.round(clamp(Math.min(vw - 24, vh - headH - INFO_H - 96), 200, 520));
    const mem = navigator.deviceMemory || 4;
    const dpr = Math.min(window.devicePixelRatio || 1, mem <= 2 ? 1.5 : cfg.dprCap);
    L = { vw, vh, headH, art: artSize, cardH: artSize + INFO_H, S: Math.round(artSize * dpr) };
    track.style.height = trackH() + 'px';
  }
  function trackH() { return L.headH + items.length * L.cardH + Math.max(0, L.vh - L.headH - L.cardH); }
  function geoFor(level) {
    const m = Math.max(level.width, level.height);
    const cw = L.S / m;
    return { W: level.width, H: level.height, cw, ch: cw,
      ox: Math.round((L.S - level.width * cw) / 2), oy: Math.round((L.S - level.height * cw) / 2) };
  }

  // ---- binding
  function stateFor(level, cells, p) {
    let st = states.get(level.id);
    if (st) return st;
    const seed = hashStr(level.id) ^ host.seed();
    const plan = p.pct > 0 && p.filled && !p.done
      ? RevealPlan.forProgress(level, cells, p.filled, seed)
      : RevealPlan.forLevel(level, cells, seed, cfg);
    st = { t: 0, ks: 0, kf: 0, wait: 0, plan };
    if (p.done) { st.done = true; }
    states.set(level.id, st);
    return st;
  }
  function bind(node, i) {
    if (node._v) anim.pause(node._v);
    node._i = i; node._v = null; node._ratio = 0;
    node.style.top = (L.headH + i * L.cardH) + 'px';
    cards.layout(node, L);
    const it = items[i];
    if (it.end) { cards.bindEnd(node, it.seen); return; }
    const level = levelById.get(it.id);
    const p = host.progress(level);
    const cells = host.cellsOf(level);
    const m = host.meta(level, p);
    cards.bind(node, it, level, { pct: p.pct, done: p.done, locked: host.isLocked(level),
      tier: m.tier, minutes: m.minutes, colours: level.palette.length, catLabel: m.catLabel });
    const st = stateFor(level, cells, p);
    const geo = geoFor(level);
    const v = {
      canvas: node._q.canvas, ctx: node._q.canvas.getContext('2d', { alpha: true }), S: L.S, geo,
      level, cells, rgb: level.palette.map((c) => c.hex), plan: st.plan, st, goal: 0,
      bmp: art.peek(level, Math.round(geo.cw * geo.W), Math.round(geo.ch * geo.H)),
      onStage: (done) => dots(node, v, done),
      onRest: (full) => { if (full && node._i === current) onActiveRest(); },
    };
    node._v = v;
    if (st.done) {                                   // finished painting: the whole picture
      st.plan = { order: Uint16Array.from(allCells(cells)), stages: [], total: st.plan.total, duration: 0 };
      v.plan = st.plan; st.ks = st.kf = st.plan.order.length;
    }
    st.kf = st.ks;                                   // anything half-settled settles now
    anim.paintStatic(v);
    dots(node, v, anim.stagesDone(v));
    if (!v.bmp) {
      art.get(level, Math.round(geo.cw * geo.W), Math.round(geo.ch * geo.H)).then((bmp) => {
        if (node._v !== v || !bmp) return;           // recycled meanwhile, or offline
        v.bmp = bmp;
        st.kf = st.ks; anim.paintStatic(v);          // flat colours -> painted art, same cells
      });
    }
  }
  function allCells(cells) { const a = []; for (let i = 0; i < cells.length; i++) if (cells[i]) a.push(i); return a; }
  function dots(node, v, stagesDone) {
    const used = new Set();
    if (v.plan.own || v.st.done) {
      const p = host.progress(v.level);
      if (p.doneColours) for (const n of p.doneColours) used.add(n);
    } else {
      for (let s = 0; s < stagesDone && s < v.plan.stages.length; s++) {
        const stg = v.plan.stages[s];
        if (stg.end - stg.start >= v.level.palette[stg.n - 1].count) used.add(stg.n);
      }
    }
    cards.markDots(node, used);
  }

  function ensureWindow() {
    if (current + cfg.pool >= items.length) extend();
    const first = clamp(current - 1, 0, Math.max(0, items.length - cfg.pool));
    const want = new Set();
    for (let i = first; i < first + cfg.pool && i < items.length; i++) want.add(i);
    const free = [];
    for (const n of pool) { if (want.has(n._i)) want.delete(n._i); else free.push(n); }
    // bind nearest-to-current first; at most the whole pool on a jump, usually exactly one
    const todo = [...want].sort((a, b) => Math.abs(a - current) - Math.abs(b - current));
    for (const i of todo) bind(free.pop(), i);
    prewarm(first + cfg.pool);
  }
  // The card that will be bound on the NEXT swipe: decode its cells and work
  // out its reveal order while the main thread is idle, so the bind that
  // happens mid-scroll is only DOM text plus three canvas blits.
  let warmId = 0;
  function prewarm(i) {
    const it = items[i]; if (!it || it.end || states.has(it.id)) return;
    const run = () => {
      warmId = 0;
      const level = levelById.get(it.id);
      if (!states.has(it.id)) stateFor(level, host.cellsOf(level), host.progress(level));
      const g = geoFor(level);
      art.get(level, Math.round(g.cw * g.W), Math.round(g.ch * g.H));   // fetch + decode off-thread
    };
    if (warmId && window.cancelIdleCallback) cancelIdleCallback(warmId);
    warmId = window.requestIdleCallback ? requestIdleCallback(run, { timeout: 600 }) : setTimeout(run, 60);
  }

  // ---- visibility -> reveal
  let io = null;
  function observe() {
    if (io) io.disconnect();
    io = new IntersectionObserver((entries) => {
      for (const e of entries) { e.target._ratio = e.isIntersecting ? e.intersectionRatio : 0; applyVisibility(e.target); }
    }, { root: scroller, rootMargin: `-${L.headH}px 0px 0px 0px`, threshold: [0, cfg.teaseAt, cfg.revealAt, 0.95] });
    for (const n of pool) io.observe(n);
  }
  function applyVisibility(node) {
    const v = node._v; if (!v || !visible) return;
    const r = node._ratio;
    if (r >= cfg.revealAt) { anim.play(v, Infinity, reduced()); if (node._i === current) impressionStart(node._i); }
    else if (r >= cfg.teaseAt) anim.play(v, v.plan.own ? Infinity : 1, reduced());
    else anim.pause(v);
  }

  // ---- scroll
  function onScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const top = scroller.scrollTop;
      head.classList.toggle('fd-scrolled', top > 4);
      const i = clamp(Math.round(top / L.cardH), 0, items.length - 1);
      if (i !== current) {
        current = i;
        ensureWindow();
        impressionStart(i);
        if (opts.onIndex) opts.onIndex(i);
      }
      if (top > 8 && !userScrolled && touched) {
        userScrolled = true; host.setFlag('fd_scrolled', '1'); hideHint();
      }
      armIdle();
    });
  }
  function onTouch() {                     // any deliberate input: stop everything automatic, at once
    touched = true;
    cancelHint();
    clearTimeout(advanceTimer); autoOff = true;
  }

  // ---- first-run hint + optional ambient advance
  let autoOff = false;
  function hideHint() { hintEl.classList.remove('fd-show'); }
  function cancelHint() {
    clearTimeout(hintTimer);
    if (hintAnim) { hintAnim.cancel(); hintAnim = null; }
    if (touched) hideHint();
  }
  function onActiveRest() { armIdle(); }
  function armIdle() {
    clearTimeout(hintTimer); clearTimeout(advanceTimer);
    if (!visible) return;
    const node = pool.find((n) => n._i === current);
    if (node && node._v && anim.busy(node._v)) return;       // never during a reveal; onRest re-arms
    const seenSessions = +(host.getFlag('fd_hint_n') || 0);
    if (current === 0 && !userScrolled && !host.getFlag('fd_scrolled') && seenSessions < cfg.hintMaxSessions && !hintShownThisSession) {
      hintTimer = setTimeout(showHint, cfg.hintIdleMs);
    }
    if (cfg.idleAdvanceMs > 0 && !autoOff && !reduced()) {
      advanceTimer = setTimeout(() => {
        if (autoOff || !visible) return;
        scroller.scrollTo({ top: (current + 1) * L.cardH, behavior: 'smooth' });
      }, cfg.idleAdvanceMs);
    }
  }
  let hintShownThisSession = false;
  function showHint() {
    if (touched || userScrolled || !visible) return;
    hintShownThisSession = true;
    host.setFlag('fd_hint_n', String(+(host.getFlag('fd_hint_n') || 0) + 1));
    hintEl.classList.add('fd-show');
    host.track('feed_hint_shown', { nudge: !reduced() });
    if (reduced() || !track.animate) return;                 // static pill only
    // Two soft lifts of the whole track: compositor-only, no scroll position
    // change, so it cannot fight the user's finger or the snap.
    const d = cfg.hintNudgePx;
    hintAnim = track.animate([
      { transform: 'translateY(0)', easing: 'cubic-bezier(.3,0,.2,1)' },
      { transform: `translateY(${-d}px)`, offset: 0.22, easing: 'cubic-bezier(.4,0,.2,1)' },
      { transform: 'translateY(0)', offset: 0.46, easing: 'cubic-bezier(.3,0,.2,1)' },
      { transform: `translateY(${-d * 0.55}px)`, offset: 0.66, easing: 'cubic-bezier(.4,0,.2,1)' },
      { transform: 'translateY(0)', offset: 0.9 },
      { transform: 'translateY(0)' },
    ], { duration: 2200 });
    hintAnim.onfinish = () => { hintAnim = null; };
  }

  // ---- input
  function onClick(e) {
    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      if (actBtn.dataset.act === 'top') api.scrollToIndex(0, true);
      else if (opts.onLibrary) opts.onLibrary();
      return;
    }
    const node = e.target.closest('.fd-card');
    if (!node || node._i == null) return;
    const it = items[node._i]; if (!it || it.end) return;
    const level = levelById.get(it.id);
    const st = states.get(it.id);
    sess.opens++;
    host.track('feed_card_open', {
      level: it.id, pos: node._i, reason: it.reason, cat: level.cat, locked: host.isLocked(level),
      dwell_ms: sess.imp && sess.imp.pos === node._i ? Math.round(performance.now() - sess.imp.t0) : 0,
      reveal_pct: st && st.plan.total ? Math.round(100 * st.ks / st.plan.total) : 0,
      via: e.target.closest('.fd-cta') ? 'button' : 'card',
    });
    host.open(level, { source: 'feed', pos: node._i, reason: it.reason });
  }
  function onKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === ' ') { e.preventDefault(); onTouch(); api.scrollToIndex(current + 1, true); }
    else if (e.key === 'ArrowUp' || e.key === 'PageUp') { e.preventDefault(); onTouch(); api.scrollToIndex(current - 1, true); }
    else if (e.key === 'Enter') { const n = pool.find((x) => x._i === current); if (n) n.querySelector('.fd-cta').click(); }
  }

  const api = {
    cfg, anim, items, states,
    get current() { return current; },
    get layout() { return L; },
    start() {
      if (started) return api;
      started = true;
      extend();
      measure();
      for (let i = 0; i < cfg.pool; i++) { const n = cards.create(); n._i = -1; track.appendChild(n); pool.push(n); }
      ensureWindow();
      observe();
      scroller.addEventListener('scroll', onScroll, { passive: true });
      scroller.addEventListener('touchstart', onTouch, { passive: true });
      scroller.addEventListener('pointerdown', onTouch, { passive: true });
      scroller.addEventListener('wheel', onTouch, { passive: true });
      scroller.addEventListener('keydown', onKey);
      track.addEventListener('click', onClick);
      let rz = 0;
      addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(api.relayout, 120); });
      document.addEventListener('visibilitychange', () => { if (document.hidden) api.hide('background'); else if (opts.isFront && opts.isFront()) api.show(); });
      sessionStart();
      impressionStart(0);
      armIdle();
      return api;
    },
    relayout() {
      const keep = current;
      measure();
      for (const n of pool) if (n._i >= 0) bind(n, n._i);
      scroller.scrollTop = keep * L.cardH;
      observe();
    },
    // Call after the player returns from a painting: rebinds cards whose
    // progress changed without rebuilding the list or moving the scroll.
    refresh(levelId) {
      if (levelId) states.delete(levelId);
      for (const n of pool) { const it = items[n._i]; if (it && !it.end && (!levelId || it.id === levelId)) { bind(n, n._i); applyVisibility(n); } }
    },
    scrollToIndex(i, smooth) {
      i = clamp(i, 0, items.length - 1);
      // Only the pooled cards exist as snap targets, so a jump of more than
      // one card must move the pool first or the snap pulls the scroll back.
      const far = Math.abs(i - current) > 1;
      if (far) { impressionEnd(); current = i; ensureWindow(); if (opts.onIndex) opts.onIndex(i); }
      scroller.scrollTo({ top: i * L.cardH, behavior: smooth && !far && !reduced() ? 'smooth' : 'auto' });
      if (far) { impressionStart(i); armIdle(); }
    },
    show() {
      if (visible && sess.t0) return;
      visible = true; if (!sess.t0) sessionStart();
      for (const n of pool) applyVisibility(n);
      impressionStart(current); armIdle();
    },
    hide(why) {
      visible = false; cancelHint(); clearTimeout(advanceTimer);
      for (const n of pool) if (n._v) anim.pause(n._v);
      sessionEnd(why || 'tab');
    },
    // Android back: true = handled (scrolled to top), false = let the app exit
    handleBack() { if (current > 0) { api.scrollToIndex(0, true); return true; } return false; },
  };
  return api;
}

window.Feed = { CFG, FeedOrder, RevealPlan, ArtCache, RevealAnimator, CardRenderer, FeedController };

// =====================================================================
// PROTOTYPE HOST. Everything below is a stand-in for app.js and is NOT
// meant to be integrated. It never writes the game's own sp_* storage keys.
// URL switches:  ?fresh=1  brand-new player (no progress, first-run hint)
//                ?auto=9000  ambient auto-advance after 9 s idle (off by default)
//                ?rm=1  force the reduced-motion path     ?seed=N  fixed order
//                ?nohint=1  suppress the first-run hint
// =====================================================================
if (!document.getElementById('fdScroller') || typeof LEVELS === 'undefined') return;
const Q = new URLSearchParams(location.search);
const FRESH = Q.has('fresh');
const $ = (id) => document.getElementById(id);
const LV = LEVELS.filter((l) => l.cat !== 'myphotos');
const cellCache = new Map();
function decodeCells(b64) {
  const bin = atob(b64); const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
const CAT_LABEL = { stilllife: 'Still Life', cnyzodiac: 'Lunar Zodiac', mothersday: 'Mother’s Day', kawaii: 'Cute', starter: 'Quick Start' };
const catLabel = (c) => CAT_LABEL[c] || c.charAt(0).toUpperCase() + c.slice(1);
const totalCells = (l) => l.palette.reduce((s, c) => s + c.count, 0);
const day = Math.floor(Date.now() / 86400000);

// mock progress: two paintings under way, a few homes and cats finished
const mock = new Map();
function mockFill(level, pct, ts) {
  const cells = host.cellsOf(level), total = totalCells(level), want = Math.round(total * pct);
  const filled = new Uint8Array(cells.length); const doneColours = []; let fc = 0;
  for (const p of level.palette.slice().sort((a, b) => a.count - b.count)) {
    if (fc >= want) break;
    let took = 0;
    for (let i = 0; i < cells.length && fc < want; i++) if (cells[i] === p.n) { filled[i] = 1; fc++; took++; }
    if (took >= p.count) doneColours.push(p.n);
  }
  mock.set(level.id, { pct: fc / total, done: false, ts, filled, doneColours });
}
const host = {
  levels: () => LV,
  cellsOf(level) {
    let c = cellCache.get(level.id);
    if (!c) { c = decodeCells(level.cells); if (cellCache.size > 40) cellCache.clear(); cellCache.set(level.id, c); }
    return c;
  },
  progress: (level) => mock.get(level.id) || { pct: 0, done: false, ts: 0, filled: null },
  isLocked(level) {
    if (level.cat === 'starter' || level.id === host.dailyId()) return false;
    const p = mock.get(level.id); if (p && (p.pct > 0 || p.done)) return false;
    return hashStr(level.id + 'lock') % 100 < 45;
  },
  dailyId() {
    const pool = LV.filter((l) => l.cat !== 'starter' && !/^bridge_/.test(l.id));
    return pool[day % pool.length].id;
  },
  starterId: () => (FRESH ? (LV.find((l) => l.cat === 'starter') || {}).id || null : null),
  isNew: (level) => !FRESH && (level.id === NEW_IDS[0] || level.id === NEW_IDS[1]),
  activeEvent: () => (LV.some((l) => l.cat === 'autumn') ? { label: 'Autumn Colors', cat: 'autumn', daysLeft: 9 } : null),
  meta(level, p) {
    const cells = totalCells(level), score = cells * level.palette.length;
    const left = Math.max(5, Math.round(cells * (1 - (p.pct || 0)) / 150 / 5) * 5);
    return { tier: score < 35000 ? 'Easy' : score < 80000 ? 'Medium' : 'Hard', minutes: left, catLabel: catLabel(level.cat) };
  },
  catWeight: () => ({ homes: 1.6, interiors: 1.4, farmhouse: 1.3, cats: 1.2, coastal: 1.2, landscapes: 1.2, flowers: 1.1, kawaii: 0.7 }),
  seed: () => (Q.has('seed') ? +Q.get('seed') : day),
  reducedMotion: () => Q.has('rm') || matchMedia('(prefers-reduced-motion: reduce)').matches,
  t: (s) => s,
  getFlag: (k) => { if (Q.has('nohint')) return k === 'fd_scrolled' ? '1' : null; try { return sessionStorage.getItem('proto_' + k); } catch { return null; } },
  setFlag: (k, v) => { try { sessionStorage.setItem('proto_' + k, v); } catch { /* private mode */ } },
  track(event, props) { (window.__feedEvents = window.__feedEvents || []).push({ event, props, t: Date.now() }); console.log('[track]', event, JSON.stringify(props)); },
  open(level, ctx) { toast(`openLevel("${level.id}")` + (host.isLocked(level) ? ' → unlock sheet' : '')); console.log('[open]', level.id, ctx); },
};
const NEW_IDS = LV.filter((l) => l.cat === 'homes' && !/^bridge_/.test(l.id)).slice(-2).map((l) => l.id);
if (!FRESH) {
  const pick = (id, i) => LV.find((l) => l.id === id) || LV[i];
  mockFill(pick('mountain_cottage', 2), 0.62, Date.now() - 3600e3);
  mockFill(pick('tuscany', 1), 0.18, Date.now() - 86400e3 * 2);
  LV.filter((l) => l.cat === 'homes').slice(3, 7).forEach((l) => mock.set(l.id, { pct: 1, done: true, ts: 1, filled: null }));
  LV.filter((l) => l.cat === 'cats').slice(0, 2).forEach((l) => mock.set(l.id, { pct: 1, done: true, ts: 1, filled: null }));
}
if (Q.has('rm')) document.documentElement.classList.add('fd-rm');

let toastT = 0;
function toast(msg) { const t = $('fdToast'); t.textContent = msg; t.classList.add('fd-show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('fd-show'), 1400); }

// ---- tabs: Feed (default) and Library (the existing home, placeholder here)
let tab = 'feed';
function setTab(next, fromPop) {
  if (next === tab) { if (next === 'feed') feed.scrollToIndex(0, true); return; }   // re-tap = back to top
  tab = next;
  $('fdPaneFeed').classList.toggle('fd-on', tab === 'feed');
  $('fdPaneLib').classList.toggle('fd-on', tab === 'library');
  $('fdTabFeed').setAttribute('aria-selected', String(tab === 'feed'));
  $('fdTabLib').setAttribute('aria-selected', String(tab === 'library'));
  $('fdTitle').textContent = tab === 'feed' ? 'For you' : 'Library';
  host.track('home_tab', { tab, via: fromPop ? 'back' : 'tap' });
  if (tab === 'feed') feed.show(); else { feed.hide('tab'); buildLibrary(); }
  // Android back from Library returns to the feed: one history entry, popped on return
  if (!fromPop) { if (tab === 'library') history.pushState({ fdTab: 'library' }, ''); else if (history.state && history.state.fdTab) history.back(); }
}
addEventListener('popstate', () => { if (tab === 'library') setTab('feed', true); });
document.querySelector('.fd-tabs').addEventListener('click', (e) => { const b = e.target.closest('.fd-tab'); if (b) setTab(b.dataset.tab); });
['fdSearch', 'fdWall', 'fdCoins'].forEach((id) => $(id).addEventListener('click', () => toast({ fdSearch: 'showScreen("search")', fdWall: 'showScreen("wall")', fdCoins: 'openShop()' }[id])));
let libBuilt = false;
function buildLibrary() {
  if (libBuilt) return; libBuilt = true;
  const el = $('fdLib');
  el.innerHTML = '<p>Placeholder. In the app this tab is the existing home screen, unchanged: hero carousel, daily gift, category circles and shelves.</p><h2>Homes</h2><div class="fd-grid"></div>';
  const g = el.querySelector('.fd-grid');
  LV.filter((l) => l.cat === 'homes' || l.cat === 'interiors').slice(0, 18).forEach((l) => {
    const im = new Image(); im.loading = 'lazy'; im.decoding = 'async'; im.alt = l.name; im.src = l.art; g.appendChild(im);
  });
}

const feed = FeedController({
  host, scroller: $('fdScroller'), track: $('fdTrack'), head: $('fdHead'), hint: $('fdHint'),
  cfg: { idleAdvanceMs: Q.has('auto') ? (+Q.get('auto') || 9000) : 0 },
  isFront: () => tab === 'feed',
  onLibrary: () => setTab('library'),
}).start();
window.__feed = feed;
})();
