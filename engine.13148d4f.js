/* Serene Canvas board engine (build 19, painting v2 step 1).
   Pure helpers (RLE level data, bit-packed progress, area index, order codec) plus the
   chunked tile renderer and the progress store. No full-size layers: memory is the same for
   any board size (docs/painting_v2/DESIGN.md section 13).
   Loaded before app.js; the pure parts are also loaded by node for unit tests
   (pipeline/test_engine.js). */
'use strict';
(function (root) {
  const Engine = {};

  // ------------------------------------------------------------------ bytes <-> base64
  function b64ToBytes(s) {
    const bin = atob(s);
    const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
  function bytesToB64(u8) {
    let bin = '';
    for (let i = 0; i < u8.length; i += 8192) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
    }
    return btoa(bin);
  }

  // ------------------------------------------------------------------ RLE level data
  // "R1:" + base64 of tokens [value byte][varint run length]. Runs cross row ends.
  // Anything without the prefix is the legacy one-byte-per-cell base64 (still read).
  function rleEncode(u8) {
    const out = [];
    let i = 0;
    while (i < u8.length) {
      const v = u8[i];
      let j = i + 1;
      while (j < u8.length && u8[j] === v) j++;
      let run = j - i;
      out.push(v);
      while (run >= 128) { out.push((run & 127) | 128); run = Math.floor(run / 128); }
      out.push(run);
      i = j;
    }
    return 'R1:' + bytesToB64(Uint8Array.from(out));
  }
  function cellsDecode(str) {
    try {
      if (typeof str === 'string' && str.startsWith('R1:')) {
        const hm = /^R1:(\d+)x(\d+):/.exec(str);
        if (hm) {   // pipeline/repaint format: rows of [colour, run <= 255] pairs, no other field needed
          const W = +hm[1], H = +hm[2];
          if (!(W > 0 && H > 0 && W * H <= 4000000)) return new Uint8Array(0);
          const b = b64ToBytes(str.slice(hm[0].length)), out = new Uint8Array(W * H);
          let p = 0;
          for (let k = 0; k + 1 < b.length; k += 2) { if (p + b[k + 1] > out.length) return new Uint8Array(0); out.fill(b[k], p, p + b[k + 1]); p += b[k + 1]; }
          return p === out.length ? out : new Uint8Array(0);
        }
        const t = b64ToBytes(str.slice(3));
        let total = 0;
        // first pass: length
        for (let p = 0; p < t.length;) {
          p++;
          let run = 0, mul = 1;
          while (p < t.length) { const b = t[p++]; run += (b & 127) * mul; if (!(b & 128)) break; mul *= 128; }
          total += run;
          if (total > 4000000) return new Uint8Array(0);   // untrusted: no absurd sizes
        }
        const a = new Uint8Array(total);
        let o = 0;
        for (let p = 0; p < t.length;) {
          const v = t[p++];
          let run = 0, mul = 1;
          while (p < t.length) { const b = t[p++]; run += (b & 127) * mul; if (!(b & 128)) break; mul *= 128; }
          if (v) a.fill(v, o, o + run);
          o += run;
        }
        return a;
      }
      return b64ToBytes(str);
    } catch { return new Uint8Array(0); }
  }

  // ------------------------------------------------------------------ bit-packed progress
  function packBits(u8) {
    const out = new Uint8Array((u8.length + 7) >> 3);
    for (let i = 0; i < u8.length; i++) if (u8[i]) out[i >> 3] |= 1 << (i & 7);
    return out;
  }
  function unpackBits(bits, n) {
    const a = new Uint8Array(n);
    if (!bits) return a;
    for (let i = 0; i < n; i++) if ((bits[i >> 3] >> (i & 7)) & 1) a[i] = 1;
    return a;
  }

  // ------------------------------------------------------------------ fill-order codec (delta varint)
  function orderToBytes(list) {
    const out = [];
    let prev = 0;
    for (let k = 0; k < list.length; k++) {
      const d = list[k] - prev; prev = list[k];
      let z = d < 0 ? (-d * 2 - 1) : d * 2;
      while (z >= 128) { out.push((z & 127) | 128); z = Math.floor(z / 128); }
      out.push(z);
    }
    return Uint8Array.from(out);
  }
  function orderFromBytes(bin, maxLen) {
    const res = [];
    let prev = 0, z = 0, mul = 1;
    for (let i = 0; i < bin.length && res.length < maxLen; i++) {
      const b = bin[i];
      z += (b & 127) * mul;
      if (b & 128) { mul *= 128; if (mul > 1e9) break; continue; }
      const d = (z % 2) ? -((z + 1) / 2) : z / 2;
      prev += d; z = 0; mul = 1;
      res.push(prev);
    }
    return res;
  }

  // ------------------------------------------------------------------ area index
  // One flood fill over the cells. Per area: colour, size, bounding box, label point (the cell
  // deepest inside) and its depth; per colour: its areas. Serves area numbers at Map zoom,
  // Find, the edge arrow, area sweeps and "9 areas".
  function buildAreaIndex(cells, W, H) {
    const N = W * H;
    const areaOf = new Int32Array(N).fill(-1);
    const stack = new Int32Array(N);
    const color = [], size = [], bbox = [];
    let nA = 0;
    for (let s = 0; s < N; s++) {
      const v = cells[s];
      if (!v || areaOf[s] >= 0) continue;
      let sp = 0, cnt = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
      stack[sp++] = s; areaOf[s] = nA;
      while (sp) {
        const i = stack[--sp];
        cnt++;
        const x = i % W, y = (i / W) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && cells[i - 1] === v && areaOf[i - 1] < 0) { areaOf[i - 1] = nA; stack[sp++] = i - 1; }
        if (x < W - 1 && cells[i + 1] === v && areaOf[i + 1] < 0) { areaOf[i + 1] = nA; stack[sp++] = i + 1; }
        if (y > 0 && cells[i - W] === v && areaOf[i - W] < 0) { areaOf[i - W] = nA; stack[sp++] = i - W; }
        if (y < H - 1 && cells[i + W] === v && areaOf[i + W] < 0) { areaOf[i + W] = nA; stack[sp++] = i + W; }
      }
      color.push(v); size.push(cnt); bbox.push(x0, y0, x1, y1);
      nA++;
    }
    // depth (chamfer, 4-neighbour, inside the same area only)
    const INF = 65535, d = new Uint16Array(N).fill(INF);
    for (let i = 0; i < N; i++) {
      const a = areaOf[i]; if (a < 0) continue;
      const x = i % W, y = (i / W) | 0;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1 ||
          areaOf[i - 1] !== a || areaOf[i + 1] !== a || areaOf[i - W] !== a || areaOf[i + W] !== a) d[i] = 1;
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, a = areaOf[i]; if (a < 0 || d[i] === 1) continue;
      let m = d[i];
      if (x > 0 && areaOf[i - 1] === a && d[i - 1] + 1 < m) m = d[i - 1] + 1;
      if (y > 0 && areaOf[i - W] === a && d[i - W] + 1 < m) m = d[i - W] + 1;
      d[i] = m;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x, a = areaOf[i]; if (a < 0 || d[i] === 1) continue;
      let m = d[i];
      if (x < W - 1 && areaOf[i + 1] === a && d[i + 1] + 1 < m) m = d[i + 1] + 1;
      if (y < H - 1 && areaOf[i + W] === a && d[i + W] + 1 < m) m = d[i + W] + 1;
      d[i] = m;
    }
    const lab = new Int32Array(nA).fill(-1), labR = new Uint16Array(nA);
    for (let i = 0; i < N; i++) {
      const a = areaOf[i]; if (a < 0) continue;
      if (d[i] > labR[a]) { labR[a] = d[i]; lab[a] = i; }
    }
    const maxColor = color.reduce((m, c) => Math.max(m, c), 0);
    const byColor = Array.from({ length: maxColor + 1 }, () => []);
    for (let a = 0; a < nA; a++) byColor[color[a]].push(a);
    return { areaOf, n: nA, color: Uint8Array.from(color), size: Int32Array.from(size),
      bbox: Int32Array.from(bbox), lab, labR, byColor };
  }

  // ------------------------------------------------------------------ progress record codec
  // In memory / IndexedDB: { id, v, fb (bits | null when done), fc, done, o (order bytes), sy, ts,
  //   sel, cam {z,x,y}, st (zoom stop), pg (palette page) }.
  // JSON (localStorage fallback, emergency copy, backups): fb and o as base64.
  // Legacy build 1-18 JSON: f = base64 of one byte per cell, o = base64 order.
  function recFromJSON(j) {
    if (!j || typeof j !== 'object') return null;
    const r = { v: j.v | 0, fc: j.fc | 0, done: !!j.done, sy: j.sy | 0, ts: +j.ts || 0,
      sel: j.sel | 0, cam: j.cam && isFinite(j.cam.z) ? { z: +j.cam.z, x: +j.cam.x, y: +j.cam.y } : null,
      st: j.st == null ? -1 : j.st | 0, pg: j.pg | 0, fb: null, o: null };
    try {
      if (typeof j.fb === 'string' && j.fb) r.fb = b64ToBytes(j.fb);
      else if (typeof j.f === 'string' && j.f) r.fb = packBits(b64ToBytes(j.f));   // legacy
      if (typeof j.o === 'string' && j.o) r.o = b64ToBytes(j.o);
    } catch { return null; }
    if (r.done) r.fb = null;
    return r;
  }
  function recToJSON(r) {
    return {
      v: r.v | 0, fc: r.fc, done: !!r.done, sy: r.sy | 0, ts: r.ts, sel: r.sel, cam: r.cam,
      st: r.st, pg: r.pg | 0,
      fb: r.fb ? bytesToB64(r.fb) : '', o: r.o ? bytesToB64(r.o) : '', n: 2,
    };
  }

  // ------------------------------------------------------------------ colour helpers
  function hexRGB(hex) {
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  }
  const rgbCss = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
  const mixWhite = (c, k) => c.map((v) => Math.round(v + (255 - v) * k));
  const darken = (c, f) => c.map((v) => Math.round(v * (1 - f)));
  function relLum(c) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  }
  const contrast = (a, b) => { const la = relLum(a), lb = relLum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
  const lumaOf = (c) => (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
  const PAPER_TINT = 0.07;
  const paperOf = (c) => c.map((v) => Math.round(255 * (1 - PAPER_TINT) + v * PAPER_TINT));
  const INK = '#4b4753', INK_DARK = '#3a3a3f', LINE = '#d4d0ca';

  // ------------------------------------------------------------------ digit atlas
  // Numbers are blitted from a tiny pre-rendered atlas (no fillText per cell). Three inks:
  // 0 paper ink, 1 white, 2 near-black (text on a lit cell picks 1 or 2).
  // Two-digit numbers are drawn digit by digit on a fixed pitch, so a fallback font (Japanese phones) can never squeeze
  // the pair together: the pitch is the widest digit plus 7% of the font size.
  function fillNumber(c, str, cx, cy, f) {
    if (str.length < 2) { c.fillText(str, cx, cy); return; }
    let adv = 0; for (let d = 0; d <= 9; d++) adv = Math.max(adv, c.measureText(String(d)).width);
    const pitch = adv + f * 0.07, x0 = cx - pitch * (str.length - 1) / 2;
    for (let k = 0; k < str.length; k++) c.fillText(str[k], x0 + k * pitch, cy);
  }
  function makeAtlas(mk, fontDev, K) {
    const cw = Math.ceil(fontDev * 1.5) + 2, ch = Math.ceil(fontDev * 1.3) + 2;
    const cv = mk(cw * (K + 1), ch * 3);
    const c = cv.getContext('2d');
    c.textAlign = 'center'; c.textBaseline = 'middle';
    const inks = [INK, '#ffffff', INK_DARK];
    for (let r = 0; r < 3; r++) {
      c.fillStyle = inks[r];
      for (let n = 1; n <= K; n++) {
        const f = n >= 10 ? fontDev * 0.86 : fontDev;
        c.font = `700 ${f}px Figtree, -apple-system, system-ui, sans-serif`;
        fillNumber(c, String(n), n * cw + cw / 2, r * ch + ch / 2 + f * 0.04, f);
      }
    }
    return { cv, cw, ch, fontDev };
  }

  // ------------------------------------------------------------------ the board
  const GHOST = 0.42;
  const TILE = 32;                     // cells per tile side
  const TILE_BYTES_CAP = 40 * 1048576; // tile cache budget (4 tiles at 1,536 px, 16 at 768 px)
  const TS_STEPS = [8, 16, 24, 32, 40, 48];   // tile resolutions: device px a cell, nearest to what the screen needs
  const FAR_PX = 5.5;                  // below this many css px a cell the far canvas draws the board

  class Board {
    /* o: { W, H, cells, mask, palette [{n,hex,count}], art (img|null), makeCanvas(w,h) } */
    constructor(o) {
      this.W = o.W; this.H = o.H; this.cells = o.cells; this.mask = o.mask;
      this.pal = o.palette; this.mk = o.makeCanvas;
      this.art = o.art || null;
      this.sel = 1;
      this.tiles = new Map(); this.tileBytes = 0; this.frame = 0;
      this.atlases = new Map();
      this.dirtyFar = true;
      const K = this.pal.length;
      this.K = K;
      this.rgb = this.pal.map((p) => hexRGB(p.hex));
      this.paper = this.rgb.map((c) => rgbCss(paperOf(c)));
      this.paperRGB = this.rgb.map(paperOf);
      this.litFill = this.rgb.map((c) => rgbCss(mixWhite(c, 0.34)));
      this.litLine = this.rgb.map((c) => rgbCss(darken(c, 0.35)));
      this.litFar = this.rgb.map((c) => rgbCss(darken(c, 0.20)));
      this.litText = this.rgb.map((c) => (lumaOf(mixWhite(c, 0.34)) > 0.62 ? 2 : 1));
      this.litThick = this.rgb.map((c, i) => contrast(mixWhite(c, 0.34), this.paperRGB[i]) < 1.25);
      this.fillCss = this.rgb.map(rgbCss);
      this.areas = buildAreaIndex(this.cells, this.W, this.H);
      this.recount();
      this.fs = Math.max(4, Math.min(12, Math.floor(1024 / Math.max(this.W, this.H))));
      this.far = this.mk(this.W * this.fs, this.H * this.fs);
      this.buildFar();
      this.renderBudgetMs = 7;
      this.stats0 = { tilesRendered: 0 };
    }
    recount() {
      const a = this.areas;
      this.areaLeft = new Int32Array(a.n);
      for (let i = 0; i < this.cells.length; i++) {
        const k = a.areaOf[i];
        if (k >= 0 && !this.mask[i]) this.areaLeft[k]++;
      }
    }
    setArt(img) { this.art = img || null; this.invalidateAll(); }
    setMask(m) { this.mask = m; this.recount(); this.invalidateAll(); }
    invalidateAll() { this.tiles.clear(); this.tileBytes = 0; this.buildFar(); }
    setSelected(n) {
      if (n === this.sel) return;
      const old = this.sel; this.sel = n;
      this.patchFarColour(old); this.patchFarColour(n);
      for (const t of this.tiles.values()) t.stale = true;
    }

    // ---- far canvas: the whole picture, 4 to 12 px a cell, updated cell by cell
    buildFar() {
      const { W, H, cells, mask, fs } = this;
      const small = this.mk(W, H), sc = small.getContext('2d');
      const img = sc.createImageData(W, H), d = img.data;
      for (let i = 0; i < cells.length; i++) {
        const n = cells[i]; if (!n) continue;
        const o = i * 4;
        const c = (n === this.sel && !mask[i]) ? darken(this.rgb[n - 1], 0.2)
          : mask[i] ? this.rgb[n - 1] : this.paperRGB[n - 1];
        d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = 255;
      }
      sc.putImageData(img, 0, 0);
      const f = this.far.getContext('2d');
      f.clearRect(0, 0, this.far.width, this.far.height);
      f.imageSmoothingEnabled = false;
      f.drawImage(small, 0, 0, W * fs, H * fs);
      this.drawGhostRuns(f, 0, 0, W, H, 0, 0, fs);
      this.drawPaintedRuns(f, 0, 0, W, H, 0, 0, fs);
      this.dirtyFar = false;
    }
    patchFarColour(n) {   // selection moved: redraw every cell of that colour in the far canvas
      if (!n) return;
      const f = this.far.getContext('2d'), { W, cells, mask, fs } = this;
      f.imageSmoothingEnabled = false;
      for (let i = 0; i < cells.length; i++) {
        if (cells[i] !== n || mask[i]) continue;
        f.fillStyle = n === this.sel ? this.litFar[n - 1] : this.paper[n - 1];
        f.fillRect((i % W) * fs, ((i / W) | 0) * fs, fs, fs);
        if (n !== this.sel) this.drawGhostRuns(f, i % W, (i / W) | 0, (i % W) + 1, ((i / W) | 0) + 1, (i % W) * fs, ((i / W) | 0) * fs, fs);
      }
    }
    // Picture and Map stops: unpainted cells of the other colours show a soft wash of the real painting (about 40%),
    // so the scene reads as a picture. No extra layer: it draws slices of the source art at low alpha over the paper.
    drawGhostRuns(c, x0, y0, x1, y1, ox, oy, s) {
      const { W, cells, mask, art, sel } = this;
      if (!art) return;
      const ax = art.naturalWidth / W, ay = art.naturalHeight / this.H;
      c.save(); c.globalAlpha = GHOST; c.imageSmoothingEnabled = true;
      for (let y = y0; y < y1; y++) {
        let x = x0;
        while (x < x1) {
          const i = y * W + x;
          if (!(cells[i] && !mask[i] && cells[i] !== sel)) { x++; continue; }
          const a = x;
          while (x < x1 && cells[y * W + x] && !mask[y * W + x] && cells[y * W + x] !== sel) x++;
          c.drawImage(art, a * ax, y * ay, (x - a) * ax, ay, ox + (a - x0) * s, oy + (y - y0) * s, (x - a) * s, s);
        }
      }
      c.restore();
    }
    // draw painted cells of [x0,x1) x [y0,y1) into ctx at scale s, origin (ox,oy): art in horizontal runs
    drawPaintedRuns(c, x0, y0, x1, y1, ox, oy, s) {
      const { W, cells, mask, art } = this;
      const ax = art ? art.naturalWidth / W : 0, ay = art ? art.naturalHeight / this.H : 0;
      for (let y = y0; y < y1; y++) {
        let x = x0;
        while (x < x1) {
          let i = y * W + x;
          if (!(cells[i] && mask[i])) { x++; continue; }
          const a = x;
          while (x < x1 && cells[y * W + x] && mask[y * W + x]) x++;
          if (art) {
            c.drawImage(art, a * ax, y * ay, (x - a) * ax, ay, ox + (a - x0) * s, oy + (y - y0) * s, (x - a) * s, s);
          } else {
            for (let k = a; k < x; k++) {
              c.fillStyle = this.fillCss[cells[y * W + k] - 1];
              c.fillRect(ox + (k - x0) * s, oy + (y - y0) * s, s, s);
            }
          }
        }
      }
    }

    // ---- tiles
    tileKey(tx, ty, ts) { return ts * 10000 + ty * 100 + tx; }
    renderTile(tx, ty, ts, info) {
      const { W, H, cells, mask } = this;
      const x0 = tx * TILE, y0 = ty * TILE, tw = Math.min(TILE, W - x0), th = Math.min(TILE, H - y0);
      const cv = this.mk(tw * ts, th * ts), c = cv.getContext('2d');
      const sel = this.sel;
      let last = null;
      for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
        const i = (y0 + y) * W + x0 + x, n = cells[i];
        if (!n || mask[i]) continue;
        const st = n === sel ? (ts >= 7 ? this.litFill[n - 1] : this.litFar[n - 1]) : this.paper[n - 1];
        if (st !== last) { c.fillStyle = st; last = st; }
        c.fillRect(x * ts, y * ts, ts, ts);
      }
      if (info.mode !== 1 && info.px < 15) this.drawGhostRuns(c, x0, y0, x0 + tw, y0 + th, 0, 0, ts);
      this.drawPaintedRuns(c, x0, y0, x0 + tw, y0 + th, 0, 0, ts);
      if (ts >= 7) {
        // hairlines on unpainted cells; the lit colour gets its own keyline
        c.beginPath();
        for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
          const i = (y0 + y) * W + x0 + x, n = cells[i];
          if (!n || mask[i] || n === sel) continue;
          const px = x * ts, py = y * ts;
          c.moveTo(px + ts - 0.5, py); c.lineTo(px + ts - 0.5, py + ts);
          c.moveTo(px, py + ts - 0.5); c.lineTo(px + ts, py + ts - 0.5);
          const gx = x0 + x, gy = y0 + y;
          if (gx > 0 && (!cells[i - 1] || mask[i - 1])) { c.moveTo(px + 0.5, py); c.lineTo(px + 0.5, py + ts); }
          if (gy > 0 && (!cells[i - W] || mask[i - W])) { c.moveTo(px, py + 0.5); c.lineTo(px + ts, py + 0.5); }
        }
        c.strokeStyle = LINE; c.lineWidth = 1; c.stroke();
        if (sel >= 1 && sel <= this.K) {
          const lw = this.litThick[sel - 1] ? 2 : Math.max(1, Math.min(1.6, ts / 16));
          c.beginPath();
          for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
            const i = (y0 + y) * W + x0 + x;
            if (cells[i] !== sel || mask[i]) continue;
            c.rect(x * ts + lw / 2, y * ts + lw / 2, ts - lw, ts - lw);
          }
          c.strokeStyle = this.litLine[sel - 1]; c.lineWidth = lw; c.stroke();
        }
      }
      // numbers are baked in when the tile is close to 1:1 with the screen (crisp, and free per frame)
      if (info.mode === 1) {
        const at = this.atlasFor(Math.max(6, Math.round(ts * (info.big ? 0.68 : 0.58))));
        c.imageSmoothingEnabled = false;
        for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
          const i = (y0 + y) * W + x0 + x, n = cells[i];
          if (!n || mask[i]) continue;
          c.drawImage(at.cv, n * at.cw, (n === sel ? this.litText[n - 1] : 0) * at.ch, at.cw, at.ch,
            Math.round((x + 0.5) * ts - at.cw / 2), Math.round((y + 0.54) * ts - at.ch / 2), at.cw, at.ch);
        }
      } else if (info.mode === 2) {
        const A = this.areas;
        c.imageSmoothingEnabled = false;
        for (let a = 0; a < A.n; a++) {
          if (A.size[a] < 12 || this.areaLeft[a] <= 0) continue;
          const li = A.lab[a], lx = li % W, ly = (li / W) | 0;
          if (lx < x0 || lx >= x0 + tw || ly < y0 || ly >= y0 + th) continue;
          const fdev = Math.min(22 * info.dpr, A.labR[a] * ts * 1.15);
          if (fdev < 8.5 * info.dpr) continue;
          const n = A.color[a], at = this.atlasFor(Math.round(fdev));
          c.drawImage(at.cv, n * at.cw, (n === sel ? this.litText[n - 1] : 0) * at.ch, at.cw, at.ch,
            Math.round((lx - x0 + 0.5) * ts - at.cw / 2), Math.round((ly - y0 + 0.54) * ts - at.ch / 2), at.cw, at.ch);
        }
      }
      this.stats0.tilesRendered++;
      return { cv, ts, tx, ty, w: tw, h: th, bytes: cv.width * cv.height * 4, stale: false, used: this.frame,
        mode: info.mode, big: info.big, px: info.px };
    }
    tileStale(t, info) {
      return t.stale || t.mode !== info.mode || t.big !== info.big ||
        (info.mode === 2 && Math.abs(Math.log(info.px / t.px)) > 0.25);
    }
    getTile(tx, ty, ts, allowRender, info) {
      const key = this.tileKey(tx, ty, ts);
      let t = this.tiles.get(key);
      if (t && !this.tileStale(t, info)) { t.used = this.frame; return t; }
      if (!allowRender) return t || null;       // stale tile still draws until re-rendered
      if (t) this.tileBytes -= t.bytes;
      t = this.renderTile(tx, ty, ts, info);
      this.tiles.set(key, t); this.tileBytes += t.bytes;
      return t;
    }
    evict() {
      if (this.tileBytes <= TILE_BYTES_CAP) return;
      const arr = [...this.tiles.entries()].filter(([, t]) => t.used < this.frame).sort((a, b) => a[1].used - b[1].used);
      for (const [k, t] of arr) {
        if (this.tileBytes <= TILE_BYTES_CAP) break;
        this.tiles.delete(k); this.tileBytes -= t.bytes;
      }
    }
    // A cell changed state (caller already set mask[i]): patch it in every cached tile and the far canvas.
    patchCell(i) {
      const { W, cells, mask } = this;
      const x = i % W, y = (i / W) | 0, n = cells[i];
      if (!n) return;
      // far canvas
      const f = this.far.getContext('2d'), fs = this.fs;
      f.imageSmoothingEnabled = true;
      f.clearRect(x * fs, y * fs, fs, fs);
      if (mask[i]) this.drawPaintedRuns(f, x, y, x + 1, y + 1, x * fs, y * fs, fs);
      else { f.fillStyle = n === this.sel ? this.litFar[n - 1] : this.paper[n - 1]; f.fillRect(x * fs, y * fs, fs, fs); if (n !== this.sel) this.drawGhostRuns(f, x, y, x + 1, y + 1, x * fs, y * fs, fs); }
      // tiles
      const tx = (x / TILE) | 0, ty = (y / TILE) | 0;
      for (const ts of TS_STEPS) {
        const t = this.tiles.get(this.tileKey(tx, ty, ts));
        if (!t) continue;
        const c = t.cv.getContext('2d'), px = (x - tx * TILE) * ts, py = (y - ty * TILE) * ts;
        c.clearRect(px, py, ts, ts);
        if (mask[i]) this.drawPaintedRuns(c, x, y, x + 1, y + 1, px, py, ts);
        else {
          c.fillStyle = n === this.sel ? (ts >= 7 ? this.litFill[n - 1] : this.litFar[n - 1]) : this.paper[n - 1];
          c.fillRect(px, py, ts, ts);
          if (n !== this.sel && t.mode !== 1 && t.px < 15) this.drawGhostRuns(c, x, y, x + 1, y + 1, px, py, ts);
          if (ts >= 7) { c.strokeStyle = n === this.sel ? this.litLine[n - 1] : LINE; c.lineWidth = 1; c.strokeRect(px + 0.5, py + 0.5, ts - 1, ts - 1); }
        }
      }
    }
    fill(i) {   // mask[i] was just set to 1
      const a = this.areas.areaOf[i];
      if (a >= 0) {
        this.areaLeft[a]--;
        if (this.areaLeft[a] === 0 && this.areas.size[a] >= 12) {   // the area's number must go
          const li = this.areas.lab[a], t = this.tiles;
          const tx = ((li % this.W) / TILE) | 0, ty = (((li / this.W) | 0) / TILE) | 0;
          for (const ts of TS_STEPS) { const k = t.get(this.tileKey(tx, ty, ts)); if (k && k.mode === 2) k.stale = true; }
        }
      }
      this.patchCell(i);
    }
    erase(i) {  // mask[i] was just set to 0
      const a = this.areas.areaOf[i];
      if (a >= 0) this.areaLeft[a]++;
      this.patchCell(i);
      const tx = ((i % this.W) / TILE) | 0, ty = (((i / this.W) | 0) / TILE) | 0;    // its number must come back
      for (const ts of TS_STEPS) { const k = this.tiles.get(this.tileKey(tx, ty, ts)); if (k && k.mode) k.stale = true; }
    }
    markPainted(i) { this.patchCell(i); }   // replay: no area bookkeeping

    // ---- per-frame drawing. cam = { px (css px a cell), ox, oy (screen position of cell 0,0) }, win = {x,y,w,h}
    // Returns { anySelectedVisible, mode, tiles }.
    draw(ctx, cam, dpr, win, opts) {
      this.frame++;
      const { W, H } = this, px = cam.px, ox = cam.ox, oy = cam.oy;
      const cx0 = Math.max(0, Math.floor((win.x - ox) / px)), cy0 = Math.max(0, Math.floor((win.y - oy) / px));
      const cx1 = Math.min(W - 1, Math.floor((win.x + win.w - ox) / px)), cy1 = Math.min(H - 1, Math.floor((win.y + win.h - oy) / px));
      const res = { anySelectedVisible: false, mode: 'far', x0: cx0, y0: cy0, x1: cx1, y1: cy1 };
      if (cx1 < cx0 || cy1 < cy0) return res;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'low';
      if (px < FAR_PX) {
        ctx.drawImage(this.far, ox, oy, W * px, H * px);
      } else {
        res.mode = 'tiles';
        const dd = px * dpr;
        let ts = TS_STEPS[0];
        for (const t of TS_STEPS) if (Math.abs(Math.log(t / dd)) < Math.abs(Math.log(ts / dd))) ts = t;
        const wantNum = px >= 15;
        const live = wantNum && dd > ts * 1.2;            // Close: the tile is too coarse for crisp digits, blit them live
        const info = { mode: (wantNum && !live) ? 1 : (!wantNum && px >= 6) ? 2 : 0, big: !!(opts && opts.bigNumbers), px, dpr };
        res.live = live;
        const tx0 = (cx0 / TILE) | 0, tx1 = (cx1 / TILE) | 0, ty0 = (cy0 / TILE) | 0, ty1 = (cy1 / TILE) | 0;
        const mid = { x: (win.x + win.w / 2 - ox) / px / TILE, y: (win.y + win.h / 2 - oy) / px / TILE };
        const list = [];
        for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
          list.push({ tx, ty, d: Math.hypot(tx + 0.5 - mid.x, ty + 0.5 - mid.y) });
        }
        list.sort((a, b) => a.d - b.d);
        const t0 = performance.now();
        let rendered = 0;
        res.tiles = list.length;
        for (const e of list) {
          const have = this.tiles.get(this.tileKey(e.tx, e.ty, ts));
          const need = !have || this.tileStale(have, info);
          const allow = need && !(opts && opts.freeze) && (rendered === 0 || performance.now() - t0 < this.renderBudgetMs);   // freeze: two fingers moving the zoom, draw from what is held
          let t = this.getTile(e.tx, e.ty, ts, allow, info);
          if (!t && opts && opts.freeze) for (const o of TS_STEPS) { const h = this.tiles.get(this.tileKey(e.tx, e.ty, o)); if (h) { t = h; break; } }   // a tile held at another scale, drawn scaled
          if (allow && need) rendered++;
          if (need && !allow) res.pending = (res.pending || 0) + 1;
          const x0 = ox + e.tx * TILE * px, y0 = oy + e.ty * TILE * px;
          const w = (t ? t.w : Math.min(TILE, W - e.tx * TILE)) * px, h = (t ? t.h : Math.min(TILE, H - e.ty * TILE)) * px;
          const ra = Math.round(x0 * dpr) / dpr, rb = Math.round(y0 * dpr) / dpr;
          const rw = Math.round((x0 + w) * dpr) / dpr - ra, rh = Math.round((y0 + h) * dpr) / dpr - rb;
          if (t) { ctx.imageSmoothingEnabled = Math.abs(rw * dpr / (t.w * (t.ts || ts)) - 1) > 0.02; ctx.drawImage(t.cv, ra, rb, rw, rh); ctx.imageSmoothingEnabled = true; }
          else {
            const cw = t ? t.w : Math.min(TILE, W - e.tx * TILE), chh = Math.min(TILE, H - e.ty * TILE);
            ctx.drawImage(this.far, e.tx * TILE * this.fs, e.ty * TILE * this.fs, cw * this.fs, chh * this.fs, ra, rb, rw, rh);
          }
        }
        if (res.pending) res.needMore = true;
        this.evict();
        if (live) this.drawNumbers(ctx, cam, dpr, res, opts);
      }
      // is any cell of the selected colour (unpainted) inside the window?
      const { cells, mask, sel } = this;
      outer: for (let y = cy0; y <= cy1; y++) for (let x = cx0; x <= cx1; x++) {
        const i = y * W + x;
        if (cells[i] === sel && !mask[i]) { res.anySelectedVisible = true; break outer; }
      }
      return res;
    }

    atlasFor(fontDev) {
      let a = this.atlases.get(fontDev);
      if (!a) {
        if (this.atlases.size > 10) this.atlases.delete(this.atlases.keys().next().value);
        a = makeAtlas(this.mk, fontDev, this.K);
        this.atlases.set(fontDev, a);
      }
      return a;
    }
    dropAtlases() { this.atlases.clear(); }
    blitNumber(ctx, at, n, ink, cx, cy, dpr, alpha) {
      const sw = at.cw, sh = at.ch;
      ctx.drawImage(at.cv, n * sw, ink * sh, sw, sh, cx - sw / dpr / 2, cy - sh / dpr / 2, sw / dpr, sh / dpr);
    }
    // Live digits for the Close stop only (a few hundred cells); everywhere else numbers are baked into the tiles.
    drawNumbers(ctx, cam, dpr, vis, opts) {
      const { W, cells, mask, sel } = this, px = cam.px, ox = cam.ox, oy = cam.oy;
      const big = !!(opts && opts.bigNumbers);
      const fontDev = Math.max(6, Math.round(px * (big ? 0.68 : 0.58) * dpr));
      const at = this.atlasFor(fontDev);
      for (let y = vis.y0; y <= vis.y1; y++) for (let x = vis.x0; x <= vis.x1; x++) {
        const i = y * W + x, n = cells[i];
        if (!n || mask[i]) continue;
        this.blitNumber(ctx, at, n, n === sel ? this.litText[n - 1] : 0, ox + (x + 0.5) * px, oy + (y + 0.54) * px, dpr);
      }
    }

    // One cell in its current state at any size (loupe / glass / pop effect). Numbers via fillText:
    // only ever a few dozen of these per frame.
    drawCell(c, i, dx, dy, s, withNumber, big) {
      const n = this.cells[i]; if (!n) return;
      const { W } = this;
      if (this.mask[i]) {
        if (this.art) {
          const ax = this.art.naturalWidth / W, ay = this.art.naturalHeight / this.H;
          c.drawImage(this.art, (i % W) * ax, ((i / W) | 0) * ay, ax, ay, dx, dy, s, s);
        } else { c.fillStyle = this.fillCss[n - 1]; c.fillRect(dx, dy, s, s); }
        return;
      }
      const lit = n === this.sel;
      c.fillStyle = lit ? this.litFill[n - 1] : this.paper[n - 1];
      c.fillRect(dx, dy, s, s);
      c.strokeStyle = lit ? this.litLine[n - 1] : LINE; c.lineWidth = 1;
      c.strokeRect(dx + 0.5, dy + 0.5, s - 1, s - 1);
      if (withNumber) {
        c.fillStyle = lit ? (this.litText[n - 1] === 1 ? '#fff' : INK_DARK) : INK;
        const f = s * (big ? 0.68 : 0.58) * (n >= 10 ? 0.86 : 1);
        c.font = `700 ${f}px Figtree, -apple-system, system-ui, sans-serif`;
        c.textAlign = 'center'; c.textBaseline = 'middle';
        fillNumber(c, String(n), dx + s / 2, dy + s * 0.54, f);
      }
    }
    // the finished art at most maxPx wide (share image); null when the art is not loaded
    makeArtCanvas(maxPx) {
      const { W, H } = this;
      const k = Math.min(1, maxPx / Math.max(W, H) / 24);
      const w = Math.max(W, Math.round(W * 24 * k)), h = Math.max(H, Math.round(H * 24 * k));
      const cv = this.mk(w, h), c = cv.getContext('2d');
      c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high';
      if (this.art) c.drawImage(this.art, 0, 0, w, h);
      else { c.imageSmoothingEnabled = false; c.drawImage(this.far, 0, 0, w, h); }
      return cv;
    }
    // the whole painting in full colour at the far canvas resolution (the opening beat); rebuilt if the art arrives later
    finishedCanvas() {
      if (this._fin && this._finArt === this.art) return this._fin;
      const cv = this.mk(this.far.width, this.far.height), c = cv.getContext('2d');
      if (this.art) { c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high'; c.drawImage(this.art, 0, 0, cv.width, cv.height); }
      else { const fs = this.fs; for (let i = 0; i < this.cells.length; i++) { const n = this.cells[i]; if (!n) continue; c.fillStyle = this.fillCss[n - 1]; c.fillRect((i % this.W) * fs, ((i / this.W) | 0) * fs, fs, fs); } }
      this._fin = cv; this._finArt = this.art;
      return cv;
    }
    stats() {
      const farB = this.far.width * this.far.height * 4;
      const artB = this.art ? this.art.naturalWidth * this.art.naturalHeight * 4 : 0;
      let atl = 0; for (const a of this.atlases.values()) atl += a.cv.width * a.cv.height * 4;
      let maxCanvas = Math.max(this.far.width, this.far.height);
      for (const t of this.tiles.values()) maxCanvas = Math.max(maxCanvas, t.cv.width, t.cv.height);
      return { tiles: this.tiles.size, tileMB: this.tileBytes / 1048576, farMB: farB / 1048576,
        artMB: artB / 1048576, atlasMB: atl / 1048576, canvasMB: (this.tileBytes + farB + atl) / 1048576,
        totalMB: (this.tileBytes + farB + atl + artB) / 1048576, maxCanvas, areas: this.areas.n,
        rendered: this.stats0.tilesRendered };
    }
  }

  // ------------------------------------------------------------------ progress store
  // Memory map in front of IndexedDB ("sp_store" / "prog", one binary record per painting) with a
  // localStorage fallback. At boot every legacy sp_prog_<id> JSON record is converted and, once the
  // IndexedDB write is confirmed, removed. get() is synchronous after init(); a localStorage key
  // that appears later (backup restore, QA seeding) is ingested on the fly.
  const LS = () => { try { return root.localStorage; } catch { return null; } };
  const Prog = {
    mem: new Map(), pendingLs: new Set(), db: null, mode: 'pending', lastWrite: 0, migrated: 0, idbError: '',
    init(timeoutMs) {
      return new Promise((resolve) => {
        let done = false;
        const finish = (mode) => {
          if (done) return; done = true;
          this.mode = mode;
          try { this.ingestLegacy(); } catch (e) { this.idbError += ' ingest:' + e.message; }
          resolve(mode);
        };
        const timer = setTimeout(() => finish('ls'), timeoutMs || 1500);
        try {
          const req = root.indexedDB.open('sp_store', 1);
          req.onupgradeneeded = () => { req.result.createObjectStore('prog', { keyPath: 'id' }); };
          req.onerror = () => { this.idbError = 'open'; clearTimeout(timer); finish('ls'); };
          req.onblocked = () => { this.idbError = 'blocked'; };
          req.onsuccess = () => {
            this.db = req.result;
            const tx = this.db.transaction('prog', 'readonly');
            const all = tx.objectStore('prog').getAll();
            all.onsuccess = () => {
              for (const r of all.result || []) this.mem.set(r.id, r);
              clearTimeout(timer); finish('idb');
            };
            all.onerror = () => { clearTimeout(timer); this.db = null; finish('ls'); };
          };
        } catch (e) { this.idbError = 'throw:' + e.message; clearTimeout(timer); finish('ls'); }
      });
    },
    ingestLegacy() {
      const ls = LS(); if (!ls) return;
      const keys = [];
      for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k && (k.startsWith('sp_prog_') || k.startsWith('sp_progq_'))) keys.push(k); }
      for (const k of keys) {
        const q = k.startsWith('sp_progq_');
        const id = k.slice(q ? 9 : 8);
        const rec = this.parseKey(k, id);
        if (!rec) { if (this.mode === 'idb') ls.removeItem(k); continue; }
        const cur = this.mem.get(id);
        if (q && cur && cur.ts >= rec.ts) { if (this.mode === 'idb') ls.removeItem(k); continue; }
        this.mem.set(id, rec);
        this.migrated++;
        if (this.mode === 'idb') { this.pendingLs.add(k); this.put(rec, () => { try { ls.removeItem(k); } catch { /* */ } this.pendingLs.delete(k); }); }
      }
    },
    parseKey(k, id) {
      const ls = LS(); if (!ls) return null;
      let j = null;
      try { j = JSON.parse(ls.getItem(k)); } catch { return null; }
      const r = recFromJSON(j);
      if (!r) return null;
      r.id = id;
      return r;
    },
    put(rec, ok) {
      if (!this.db) return;
      try {
        const tx = this.db.transaction('prog', 'readwrite');
        tx.objectStore('prog').put(rec);
        tx.oncomplete = () => { if (ok) ok(); };
        tx.onerror = () => { this.idbError = 'put'; };
      } catch (e) { this.idbError = 'put:' + e.message; }
    },
    get(id) {
      const ls = LS();
      if (ls) {
        // a legacy-format key present now was written from outside (restore, tests): it wins
        let raw = null;
        try { raw = ls.getItem('sp_prog_' + id); } catch { /* */ }
        if (raw && !this.pendingLs.has('sp_prog_' + id) && (this.mode !== 'ls' || !this.mem.has(id))) {
          const rec = this.parseKey('sp_prog_' + id, id);
          if (rec) {
            this.mem.set(id, rec);
            if (this.mode === 'idb') this.put(rec, () => { try { ls.removeItem('sp_prog_' + id); } catch { /* */ } });
          } else if (this.mode === 'idb') { try { ls.removeItem('sp_prog_' + id); } catch { /* */ } }
        }
      }
      return this.mem.get(id) || null;
    },
    // rec: the full record (no id needed); final = we may be killed right now
    save(id, rec, final) {
      rec.id = id;
      this.mem.set(id, rec);
      this.lastWrite = Date.now();
      const ls = LS();
      if (this.mode === 'idb') {
        this.put(rec, () => { try { ls && ls.removeItem('sp_progq_' + id); } catch { /* */ } });
        if (final && ls) { try { ls.setItem('sp_progq_' + id, JSON.stringify(recToJSON(rec))); } catch { /* quota */ } }
      } else if (ls) {
        try { ls.setItem('sp_prog_' + id, JSON.stringify(recToJSON(rec))); } catch { /* quota */ }
      }
    },
    remove(id) {
      this.mem.delete(id);
      const ls = LS();
      try { ls && ls.removeItem('sp_prog_' + id); ls && ls.removeItem('sp_progq_' + id); } catch { /* */ }
      if (this.db) { try { this.db.transaction('prog', 'readwrite').objectStore('prog').delete(id); } catch { /* */ } }
    },
    ids() { return [...this.mem.keys()]; },
    // backup export: id -> JSON string (new compact format; the importer reads either)
    exportAll() {
      const out = {};
      for (const [id, r] of this.mem) out['sp_prog_' + id] = JSON.stringify(recToJSON(r));
      return out;
    },
    // 0/1 per cell for a thumbnail or a replay; null when there is no record
    filledArray(rec, cells) {
      if (!rec) return null;
      if (rec.done) { const a = new Uint8Array(cells.length); for (let i = 0; i < a.length; i++) a[i] = cells[i] ? 1 : 0; return a; }
      if (!rec.fb) return null;
      return unpackBits(rec.fb, cells.length);
    },
  };

  // A re-cut painting carries a higher artV. A saved record made on another art version never loads: a FINISHED one is
  // rewritten as finished on the new grid, one in progress restarts, a corrupt one is dropped. Idempotent, never throws.
  function migrateArt(levels, prog) {
    const st = { finished: 0, reset: 0, same: 0 };
    for (const lv of levels) {
      try {
        const rec = prog.mem.get(lv.id); if (!rec) continue;
        const av = (lv.artV | 0) || 1;
        if (((rec.v | 0) || 1) === av) { st.same++; continue; }
        if (rec.done) {
          const total = lv.palette.reduce((s, c) => s + c.count, 0);
          prog.save(lv.id, { v: av, fb: null, fc: total, done: true, o: null, sy: 0, ts: rec.ts || Date.now(), sel: 0, cam: null, st: -1, pg: 0 }, false);
          st.finished++;
        } else { prog.remove(lv.id); st.reset++; }
      } catch { try { prog.remove(lv.id); } catch { /* */ } st.reset++; }
    }
    return st;
  }
  Object.assign(Engine, { migrateArt, b64ToBytes, bytesToB64, rleEncode, cellsDecode, packBits, unpackBits,
    orderToBytes, orderFromBytes, buildAreaIndex, recFromJSON, recToJSON, Board, Prog, TILE, FAR_PX, TILE_BYTES_CAP });
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
  else root.Engine = Engine;
})(typeof window !== 'undefined' ? window : globalThis);
