/* Trail Postcards codec v1
 * Embedded wavelet image codec tuned for tiny byte budgets, split into text messages.
 *  - CDF 9/7 wavelet, YCbCr 4:2:0
 *  - Bitplane coding (significance-propagation / refinement / cleanup passes)
 *  - Adaptive binary range coder, all bitstream decisions use integer-exact maths
 *    so every device decodes identically.
 *  - Stream is split into segments (one per message). Any prefix of messages decodes.
 * Works in browsers (window.TPCodec) and Node (module.exports).
 */
(function (root) {
'use strict';

const VERSION = 1;
const TOP = 16777216;          // 2^24
const TWO32 = 4294967296;      // 2^32
const STOP = { stop: true };

// ---------------------------------------------------------------- adaptive bit model
const TUNE = { limit: 30000, d1: 0.5, d0: 0.5, exhaustive: true, ctx: 2, signctx: 1, rdo: 1.15, rdoPar: 1, up: 'cubic', cwSearch: true };
let LIMIT = 30000;
function Model() { this.n0 = 0; this.n1 = 0; }
function p0of(m) {
  const n = m.n0 + m.n1;
  let p = Math.floor(((2 * m.n0 + 1) * 65536) / (2 * n + 2));
  return p < 1 ? 1 : p > 65535 ? 65535 : p;
}
function upd(m, bit) {
  if (bit) m.n1++; else m.n0++;
  if (m.n0 + m.n1 > LIMIT) { m.n0 = (m.n0 + 1) >> 1; m.n1 = (m.n1 + 1) >> 1; }
}

// ---------------------------------------------------------------- range coder (LZMA style)
function Enc() { this.low = 0; this.range = 0xFFFFFFFF; this.cache = 0; this.csize = 1; this.out = []; }
Enc.prototype.shiftLow = function () {
  if (this.low < 0xFF000000 || this.low >= TWO32) {
    const carry = this.low >= TWO32 ? 1 : 0;
    let t = this.cache;
    do { this.out.push((t + carry) & 255); t = 255; } while (--this.csize !== 0);
    this.cache = Math.floor(this.low / TOP) & 255;
  }
  this.csize++;
  this.low = (this.low % TOP) * 256;
};
Enc.prototype.encode = function (bit, p0) {
  const bound = (this.range >>> 16) * p0;
  if (!bit) this.range = bound; else { this.low += bound; this.range -= bound; }
  while (this.range < TOP) { this.range *= 256; this.shiftLow(); }
};
Enc.prototype.flush = function () {
  const v = Math.ceil(this.low / TOP) * TOP;        // value with trailing zero bytes
  if (v < this.low + this.range) this.low = v;
  for (let i = 0; i < 5; i++) this.shiftLow();
  const o = this.out.slice(1);                      // first byte never needed by decoder
  while (o.length && o[o.length - 1] === 0) o.pop(); // decoder pads with zeros
  return o;
};

function Dec(bytes) {
  this.b = bytes; this.pos = 0; this.range = 0xFFFFFFFF; this.code = 0;
  for (let i = 0; i < 4; i++) this.code = this.code * 256 + this.next();
}
Dec.prototype.next = function () { return this.pos < this.b.length ? this.b[this.pos++] : 0; };
Dec.prototype.decode = function (p0) {
  const bound = (this.range >>> 16) * p0;
  let bit;
  if (this.code < bound) { this.range = bound; bit = 0; }
  else { this.code -= bound; this.range -= bound; bit = 1; }
  while (this.range < TOP) { this.range *= 256; this.code = this.code * 256 + this.next(); }
  return bit;
};

// Segmented encoder: fills budgets[0], then budgets[1], ... then throws STOP.
function SegEnc(budgets) {
  this.budgets = budgets; this.seg = 0; this.enc = new Enc(); this.count = 0; this.segments = [];
}
SegEnc.prototype.code = function (m, bit) {
  const p0 = m ? p0of(m) : 32768;
  const e = this.enc;
  const sl = e.low, sr = e.range, sc = e.cache, ss = e.csize, so = e.out.length;
  e.encode(bit, p0);
  if (e.out.length + e.csize > this.budgets[this.seg]) {
    e.low = sl; e.range = sr; e.cache = sc; e.csize = ss; e.out.length = so;
    this.segments.push({ bytes: e.flush(), count: this.count });
    this.seg++;
    if (this.seg >= this.budgets.length) { this.full = true; throw STOP; }
    this.enc = new Enc(); this.count = 0;
    this.enc.encode(bit, p0);
  }
  this.count++;
  if (m) upd(m, bit);
  return bit;
};
SegEnc.prototype.finish = function () {
  if (!this.full) this.segments.push({ bytes: this.enc.flush(), count: this.count });
  return this.segments;
};
SegEnc.prototype.bits = function (n, v) { for (let i = n - 1; i >= 0; i--) this.code(null, Math.floor(v / Math.pow(2, i)) & 1); return v; };

function SegDec(segments) {
  this.segs = segments; this.i = 0; this.dec = new Dec(segments[0].bytes); this.left = segments[0].count;
}
SegDec.prototype.code = function (m) {
  while (this.left === 0) {
    this.i++;
    if (this.i >= this.segs.length) throw STOP;
    this.dec = new Dec(this.segs[this.i].bytes); this.left = this.segs[this.i].count;
  }
  this.left--;
  const b = this.dec.decode(m ? p0of(m) : 32768);
  if (m) upd(m, b);
  return b;
};
SegDec.prototype.bits = function (n) { let v = 0; for (let i = 0; i < n; i++) v = v * 2 + this.code(null); return v; };

// ---------------------------------------------------------------- caption text model
const CORPUS = "hi love! made it to camp safe and sound. the view from the top was amazing, " +
  "wish you were here. it is so cold tonight but the sky is full of stars. walked about twenty " +
  "kilometres today, my legs are tired. found a lovely spot by the river for lunch. " +
  "miss you heaps, can't wait to see you. how was your day? the weather is perfect, " +
  "clear skies and sunny. a bit of rain this morning. saw a wallaby and a lyrebird! " +
  "summit, lake, ridge, waterfall, track, trail, tent, sunrise, sunset, campfire, mountain. " +
  "love you so much xx. good morning beautiful. good night, sleep well. all good here, " +
  "feeling great. heading down tomorrow, home on sunday. this is me at the lookout. " +
  "Look at this! Here is the view. I love you. See you soon. Thinking of you. " +
  "The dog says hi. Dinner was pasta. Back in signal in a few days. Take care of yourself. ";
function trainedCaptionModels() {
  const ms = new Array(256 * 256);
  for (let i = 0; i < ms.length; i++) ms[i] = new Model();
  const io = { code: function (m, bit) { upd(m, bit); return bit; } };
  const bytes = utf8(CORPUS);
  let prev = 0;
  for (const c of bytes) { codeByte(io, ms, prev, c); prev = c; }
  return ms;
}
function codeByte(io, ms, prev, c) {
  let node = 1;
  for (let i = 7; i >= 0; i--) {
    const bit = io.code(ms[prev * 256 + node], (c >> i) & 1);
    node = node * 2 + bit;
  }
  return node - 256;
}
function utf8(s) { return Array.from(new TextEncoder().encode(s)); }
function encodeCaption(io, text) {
  const ms = trainedCaptionModels();
  const bytes = utf8(text).filter(b => b !== 0);
  let prev = 0;
  for (const c of bytes.concat([0])) { codeByte(io, ms, prev, c); prev = c; }
}
function decodeCaption(io) {
  const ms = trainedCaptionModels();
  const out = []; let prev = 0;
  for (;;) {
    const c = codeByte(io, ms, prev, 0);
    if (c === 0 || out.length > 1000) break;
    out.push(c); prev = c;
  }
  return new TextDecoder().decode(new Uint8Array(out));
}

// ---------------------------------------------------------------- wavelet (CDF 9/7 lifting)
const LA = -1.586134342059924, LB = -0.052980118572961, LG = 0.882911075530934, LD = 0.443506852043971;
const LK = 1.230174104914001, K0 = 1 / LK, K1 = LK / 2;
function lift(t, n, c, par) {
  for (let i = par; i < n; i += 2) {
    const l = i > 0 ? t[i - 1] : t[i + 1];
    const r = i + 1 < n ? t[i + 1] : t[i - 1];
    t[i] += c * (l + r);
  }
}
function fwd1(a, off, st, n, t) {
  if (n < 2) return;
  for (let i = 0; i < n; i++) t[i] = a[off + i * st];
  lift(t, n, LA, 1); lift(t, n, LB, 0); lift(t, n, LG, 1); lift(t, n, LD, 0);
  const nl = (n + 1) >> 1;
  for (let i = 0; i < n; i++) {
    if (i & 1) a[off + (nl + (i >> 1)) * st] = t[i] * K1;
    else a[off + (i >> 1) * st] = t[i] * K0;
  }
}
function inv1(a, off, st, n, t) {
  if (n < 2) return;
  const nl = (n + 1) >> 1;
  for (let i = 0; i < n; i++) {
    if (i & 1) t[i] = a[off + (nl + (i >> 1)) * st] / K1;
    else t[i] = a[off + (i >> 1) * st] / K0;
  }
  lift(t, n, -LD, 0); lift(t, n, -LG, 1); lift(t, n, -LB, 0); lift(t, n, -LA, 1);
  for (let i = 0; i < n; i++) a[off + i * st] = t[i];
}
function dims(W, H, L) { const d = [[W, H]]; for (let l = 0; l < L; l++) { const [w, h] = d[d.length - 1]; d.push([(w + 1) >> 1, (h + 1) >> 1]); } return d; }
function fwd2(p, W, H, L) {
  const t = new Float64Array(Math.max(W, H)); const d = dims(W, H, L);
  for (let l = 0; l < L; l++) {
    const [w, h] = d[l];
    for (let y = 0; y < h; y++) fwd1(p, y * W, 1, w, t);
    for (let x = 0; x < w; x++) fwd1(p, x, W, h, t);
  }
}
function inv2(p, W, H, L) {
  const t = new Float64Array(Math.max(W, H)); const d = dims(W, H, L);
  for (let l = L - 1; l >= 0; l--) {
    const [w, h] = d[l];
    for (let x = 0; x < w; x++) inv1(p, x, W, h, t);
    for (let y = 0; y < h; y++) inv1(p, y * W, 1, w, t);
  }
}
// 1D synthesis basis norms, for MSE-balanced quantisation across subbands.
const NLOW = [1], NHIGH = [1];
(function () {
  const N = 4096;
  for (let l = 1; l <= 9; l++) {
    for (const hi of [0, 1]) {
      const a = new Float64Array(N); const t = new Float64Array(N);
      const lens = [N]; for (let k = 0; k < l; k++) lens.push((lens[k] + 1) >> 1);
      a[hi ? lens[l] + ((lens[l - 1] - lens[l]) >> 1) : (lens[l] >> 1)] = 1;
      for (let k = l - 1; k >= 0; k--) inv1(a, 0, 1, lens[k], t);
      let s = 0; for (let i = 0; i < N; i++) s += a[i] * a[i];
      (hi ? NHIGH : NLOW)[l] = Math.sqrt(s);
    }
  }
})();

// ---------------------------------------------------------------- image layout
function levelsFor(w, h) { let L = 0; while (L < 6 && Math.min(w, h) >> (L + 1) >= 4) L++; return Math.max(L, Math.min(w, h) >= 2 ? 1 : 0); }
function makeBands(chan, W, H, L) {
  const bands = []; const d = dims(W, H, L);
  for (let l = 1; l <= L; l++) {
    const [w, h] = d[l - 1], [lw, lh] = d[l];
    bands.push({ chan, level: l, orient: 1, x: lw, y: 0, w: w - lw, h: lh, nrm: NHIGH[l] * NLOW[l] });
    bands.push({ chan, level: l, orient: 2, x: 0, y: lh, w: lw, h: h - lh, nrm: NLOW[l] * NHIGH[l] });
    bands.push({ chan, level: l, orient: 3, x: lw, y: lh, w: w - lw, h: h - lh, nrm: NHIGH[l] * NHIGH[l] });
  }
  const [w, h] = d[L];
  bands.push({ chan, level: L, orient: 0, x: 0, y: 0, w, h, nrm: NLOW[L] * NLOW[L] });
  for (const b of bands) {
    b.parent = b.orient === 0 ? null : (bands.find(o => o.orient === b.orient && o.level === b.level + 1) || null);
    b.scale = (chan > 0 ? 2 : 1) << b.level;   // luma pixels per coefficient
  }
  return bands.filter(b => b.w > 0 && b.h > 0);
}
const CHROMA_W = [0.7, 1.0, 1.4, 2.0];
const ROI_GAIN = [2, 3, 4, 6];
const STEP = 0.25;
const NG = 108, NR = 3, NS = 9;

function setup(W, H, gray, cwIdx, roi) {
  const chans = [];
  const L = levelsFor(W, H);
  const cw = (W + 1) >> 1, ch = (H + 1) >> 1;
  const Lc = Math.max(0, Math.min(L - 1, levelsFor(cw, ch)));
  const specs = gray ? [[W, H, L, 1]] : [[W, H, L, 1], [cw, ch, Lc, CHROMA_W[cwIdx]], [cw, ch, Lc, CHROMA_W[cwIdx]]];
  specs.forEach(([w, h, l, wt], c) => {
    const n = w * h;
    chans.push({
      W: w, H: h, L: l, wt, bands: makeBands(c, w, h, l),
      q: new Int32Array(n), sign: new Uint8Array(n), sig: new Uint8Array(n),
      sp: new Int8Array(n).fill(-1), last: new Int8Array(n).fill(-1), coded: new Int8Array(n).fill(-1),
      gain: null,
    });
  });
  for (const c of chans) {
    c.gain = new Float32Array(c.W * c.H).fill(1);
    if (roi) {
      const G = ROI_GAIN[roi.g];
      const cx = roi.cx / 255 * W, cy = roi.cy / 255 * H, r = Math.max(4, roi.r / 127 * Math.max(W, H));
      for (const b of c.bands) {
        for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
          const px = (x + 0.5) * b.scale, py = (y + 0.5) * b.scale;
          const dd = Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy)) / r;
          const f = dd <= 1 ? 1 : dd >= 1.6 ? 0 : (1.6 - dd) / 0.6;
          c.gain[(b.y + y) * c.W + b.x + x] = 1 + (G - 1) * f;
        }
      }
    }
    for (const b of c.bands) {
      b.qs = b.nrm * c.wt / STEP;
      const cls = b.orient === 0 ? 0 : b.level + (b.chan > 0 ? 1 : 0) >= 3 ? 1 : b.level + (b.chan > 0 ? 1 : 0) === 2 ? 2 : 3;
      b.grp = (b.chan > 0 ? 4 : 0) + cls;
    }
  }
  // band order: coarse to fine (by luma pixels per coefficient), LL first, luma before chroma
  const order = [];
  for (const c of chans) for (const b of c.bands) order.push(b);
  order.sort((a, b) => (b.scale - a.scale) || ((a.orient === 0 ? 0 : 1) - (b.orient === 0 ? 0 : 1)) || (a.chan - b.chan) || (a.orient - b.orient));
  const sigM = [], refM = [], sgnM = [];
  for (let i = 0; i < 8 * NG; i++) sigM.push(new Model());
  for (let i = 0; i < 8 * NR; i++) refM.push(new Model());
  for (let i = 0; i < 8 * NS; i++) sgnM.push(new Model());
  return { chans, order, sigM, refM, sgnM, L };
}

// ---------------------------------------------------------------- bitplane coding (shared by enc/dec)
function traverse(S, io, maxPlane) {
  const { chans, order, sigM, refM, sgnM } = S;
  const CX = TUNE.ctx, SX = TUNE.signctx;
  for (let b = maxPlane; b >= 0; b--) {
    const bit1 = 1 << b;
    for (let pass = 0; pass < 3; pass++) {
      for (const band of order) {
        const C = chans[band.chan];
        const { sig, sp, q, sign, last, coded } = C;
        const PW = C.W, bw = band.w, bh = band.h, par = band.parent;
        const g = band.grp;
        for (let y = 0; y < bh; y++) {
          let i = (band.y + y) * PW + band.x;
          for (let x = 0; x < bw; x++, i++) {
            if (pass === 1) {
              if (sig[i] && sp[i] > b) {
                let ctx;
                if (sp[i] === b + 1) {
                  const n = (x > 0 && sig[i - 1]) || (x < bw - 1 && sig[i + 1]) || (y > 0 && sig[i - PW]) || (y < bh - 1 && sig[i + PW]);
                  ctx = n ? 1 : 0;
                } else ctx = 2;
                const v = io.code(refM[g * NR + ctx], (q[i] >> b) & 1);
                if (v) q[i] |= bit1;
                last[i] = b;
              }
              continue;
            }
            if (sig[i]) continue;
            if (pass === 2 && coded[i] === b) continue;
            const l = x > 0, r = x < bw - 1, u = y > 0, dn = y < bh - 1;
            let hh = 0, vv = 0, d = 0;
            if (l) hh += sig[i - 1]; if (r) hh += sig[i + 1]; if (u) vv += sig[i - PW]; if (dn) vv += sig[i + PW];
            if (u && l) d += sig[i - PW - 1]; if (u && r) d += sig[i - PW + 1]; if (dn && l) d += sig[i + PW - 1]; if (dn && r) d += sig[i + PW + 1];
            if (pass === 0 && hh + vv + d === 0) continue;
            let p = 0;
            if (par) {
              const px = Math.min(x >> 1, par.w - 1), py = Math.min(y >> 1, par.h - 1);
              const pi = (par.y + py) * PW + par.x + px;
              p = sig[pi];
              if (CX >= 2 && !p) {
                const pl = px > 0, pr = px < par.w - 1, pu = py > 0, pd = py < par.h - 1;
                if ((pl && sig[pi - 1]) || (pr && sig[pi + 1]) || (pu && sig[pi - PW]) || (pd && sig[pi + PW])) p = 2;
              } else if (CX >= 2 && p && sp[pi] > b + 1) p = 1; else if (CX >= 2 && p) p = 1;
            }
            let ctx;
            if (CX === 0) { const hv = hh + vv; ctx = g * NG + (hv > 2 ? 2 : hv) * 6 + (d > 2 ? 2 : d) * 2 + (p ? 1 : 0); }
            else {
              if (band.orient === 1) { const t = hh; hh = vv; vv = t; }
              if (band.orient === 3) { const t = hh + vv; hh = t > 2 ? 2 : t; vv = 0; }
              ctx = g * NG + hh * 36 + vv * 12 + (d > 2 ? 2 : d) * 4 + p;
            }
            coded[i] = b; last[i] = b;
            const v = io.code(sigM[ctx], (q[i] >> b) & 1);
            if (v) {
              q[i] |= bit1; sig[i] = 1; sp[i] = b;
              if (SX) {
                let hc = 0, vc = 0;
                if (l && sig[i - 1]) hc += sign[i - 1] ? -1 : 1; if (r && sig[i + 1]) hc += sign[i + 1] ? -1 : 1;
                if (u && sig[i - PW]) vc += sign[i - PW] ? -1 : 1; if (dn && sig[i + PW]) vc += sign[i + PW] ? -1 : 1;
                hc = hc > 0 ? 1 : hc < 0 ? -1 : 0; vc = vc > 0 ? 1 : vc < 0 ? -1 : 0;
                sign[i] = io.code(sgnM[g * NS + (hc + 1) * 3 + vc + 1], sign[i]);
              } else sign[i] = io.code(null, sign[i]);
            }
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------- colour + resampling helpers
function toPlanes(rgb, W, H, gray) {
  const n = W * H, Y = new Float64Array(n), Cb = new Float64Array(n), Cr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 4], g = rgb[i * 4 + 1], b = rgb[i * 4 + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
    Cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
    Cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
  }
  if (gray) return [Y];
  const cw = (W + 1) >> 1, ch = (H + 1) >> 1;
  const down = (P) => {
    const o = new Float64Array(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      let s = 0, k = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const xx = 2 * x + dx, yy = 2 * y + dy;
        if (xx < W && yy < H) { s += P[yy * W + xx]; k++; }
      }
      o[y * cw + x] = s / k;
    }
    return o;
  };
  return [Y, down(Cb), down(Cr)];
}
function sampleBilinear(P, w, h, fx, fy) {
  fx = Math.max(0, Math.min(w - 1, fx)); fy = Math.max(0, Math.min(h - 1, fy));
  const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const ax = fx - x0, ay = fy - y0;
  return (P[y0 * w + x0] * (1 - ax) + P[y0 * w + x1] * ax) * (1 - ay) + (P[y1 * w + x0] * (1 - ax) + P[y1 * w + x1] * ax) * ay;
}
function fromPlanes(planes, W, H) {
  const out = new Uint8ClampedArray(W * H * 4);
  const [Y, Cb, Cr] = planes; const cw = (W + 1) >> 1, ch = (H + 1) >> 1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, yy = Y[i] + 128;
    let cb = 0, cr = 0;
    if (Cb) { const fx = (x - 0.5) / 2, fy = (y - 0.5) / 2; cb = sampleBilinear(Cb, cw, ch, fx, fy); cr = sampleBilinear(Cr, cw, ch, fx, fy); }
    out[i * 4] = yy + 1.402 * cr;
    out[i * 4 + 1] = yy - 0.344136 * cb - 0.714136 * cr;
    out[i * 4 + 2] = yy + 1.772 * cb;
    out[i * 4 + 3] = 255;
  }
  return out;
}
// Area-average resize of RGBA
function resize(src, sw, sh, tw, th) {
  const tmp = new Float64Array(tw * sh * 4), out = new Uint8ClampedArray(tw * th * 4);
  const pass = (getter, n, m, sn, set) => { // resample length sn -> n, for m lines
    const sc = sn / n;
    for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) {
      const a = i * sc, b = a + sc; let s0 = 0, s1 = 0, s2 = 0, s3 = 0, wsum = 0;
      for (let k = Math.floor(a); k < Math.ceil(b); k++) {
        const w = Math.min(b, k + 1) - Math.max(a, k); if (w <= 0) continue;
        const kk = Math.min(sn - 1, k);
        s0 += getter(j, kk, 0) * w; s1 += getter(j, kk, 1) * w; s2 += getter(j, kk, 2) * w; s3 += getter(j, kk, 3) * w; wsum += w;
      }
      set(j, i, s0 / wsum, s1 / wsum, s2 / wsum, s3 / wsum);
    }
  };
  pass((y, x, c) => src[(y * sw + x) * 4 + c], tw, sh, sw, (y, x, a, b, c, d) => { const o = (y * tw + x) * 4; tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c; tmp[o + 3] = d; });
  pass((x, y, c) => tmp[(y * tw + x) * 4 + c], th, tw, sh, (x, y, a, b, c, d) => { const o = (y * tw + x) * 4; out[o] = a; out[o + 1] = b; out[o + 2] = c; out[o + 3] = d; });
  return out;
}
// Separable kernel upscaler (display + size selection). kind: 'bilinear' | 'cubic' | 'lanczos'
function kern(kind, x) {
  x = Math.abs(x);
  if (kind === 'cubic') { const a = -0.5; return x < 1 ? (a + 2) * x * x * x - (a + 3) * x * x + 1 : x < 2 ? a * x * x * x - 5 * a * x * x + 8 * a * x - 4 * a : 0; }
  if (kind === 'lanczos') { if (x < 1e-9) return 1; if (x >= 3) return 0; const px = Math.PI * x; return 3 * Math.sin(px) * Math.sin(px / 3) / (px * px); }
  return x < 1 ? 1 - x : 0;
}
function upscale(src, sw, sh, tw, th, kind) {
  kind = kind || TUNE.up;
  if (kind === 'bilinear') return upscaleBilinear(src, sw, sh, tw, th);
  const R = kind === 'lanczos' ? 3 : 2;
  const taps = (n, sn) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const c = (i + 0.5) * sn / n - 0.5, f = Math.floor(c), idx = [], w = []; let sum = 0;
      for (let k = f - R + 1; k <= f + R; k++) { const v = kern(kind, c - k); idx.push(Math.max(0, Math.min(sn - 1, k))); w.push(v); sum += v; }
      out.push({ idx, w: w.map((v) => v / sum) });
    }
    return out;
  };
  const tx = taps(tw, sw), ty = taps(th, sh);
  const tmp = new Float32Array(tw * sh * 4), out = new Uint8ClampedArray(tw * th * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < tw; x++) {
    const t = tx[x]; let a = 0, b = 0, c = 0;
    for (let k = 0; k < t.idx.length; k++) { const o = (y * sw + t.idx[k]) * 4, wk = t.w[k]; a += src[o] * wk; b += src[o + 1] * wk; c += src[o + 2] * wk; }
    const o = (y * tw + x) * 4; tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c;
  }
  for (let y = 0; y < th; y++) { const t = ty[y]; for (let x = 0; x < tw; x++) {
    let a = 0, b = 0, c = 0;
    for (let k = 0; k < t.idx.length; k++) { const o = (t.idx[k] * tw + x) * 4, wk = t.w[k]; a += tmp[o] * wk; b += tmp[o + 1] * wk; c += tmp[o + 2] * wk; }
    const o = (y * tw + x) * 4; out[o] = a; out[o + 1] = b; out[o + 2] = c; out[o + 3] = 255;
  } }
  return out;
}
function upscaleBilinear(src, sw, sh, tw, th) {
  const out = new Uint8ClampedArray(tw * th * 4);
  const sx = sw / tw, sy = sh / th;
  for (let y = 0; y < th; y++) {
    const fy = Math.max(0, Math.min(sh - 1, (y + 0.5) * sy - 0.5)); const y0 = Math.floor(fy), y1 = Math.min(sh - 1, y0 + 1), ay = fy - y0;
    for (let x = 0; x < tw; x++) {
      const fx = Math.max(0, Math.min(sw - 1, (x + 0.5) * sx - 0.5)); const x0 = Math.floor(fx), x1 = Math.min(sw - 1, x0 + 1), ax = fx - x0;
      for (let c = 0; c < 4; c++) {
        const v = (src[(y0 * sw + x0) * 4 + c] * (1 - ax) + src[(y0 * sw + x1) * 4 + c] * ax) * (1 - ay) +
                  (src[(y1 * sw + x0) * 4 + c] * (1 - ax) + src[(y1 * sw + x1) * 4 + c] * ax) * ay;
        out[(y * tw + x) * 4 + c] = v;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- encode / decode at a fixed size
const EPOCH = Date.UTC(2026, 0, 1);
function writeHeader(io, h) {
  io.bits(10, h.W - 1); io.bits(10, h.H - 1); io.bits(1, h.gray ? 1 : 0); io.bits(2, h.cw); io.bits(5, h.maxPlane);
  io.bits(1, h.roi ? 1 : 0);
  if (h.roi) { io.bits(8, h.roi.cx); io.bits(8, h.roi.cy); io.bits(7, h.roi.r); io.bits(2, h.roi.g); }
  writeMeta(io, h);
}
// time / location / caption: shared by every codec version
function writeMeta(io, h) {
  io.bits(1, h.time != null ? 1 : 0); if (h.time != null) io.bits(24, h.time);
  io.bits(1, h.loc ? 1 : 0);
  if (h.loc) {
    io.bits(23, Math.round((h.loc.lat + 90) / 180 * 8388607));
    io.bits(24, Math.round((h.loc.lon + 180) / 360 * 16777215));
  }
  io.bits(1, h.caption ? 1 : 0); if (h.caption) encodeCaption(io, h.caption);
}
function readHeader(io) {
  const h = {};
  h.W = io.bits(10) + 1; h.H = io.bits(10) + 1; h.gray = !!io.bits(1); h.cw = io.bits(2); h.maxPlane = io.bits(5);
  if (io.bits(1)) h.roi = { cx: io.bits(8), cy: io.bits(8), r: io.bits(7), g: io.bits(2) };
  return readMeta(io, h);
}
function readMeta(io, h) {
  if (io.bits(1)) h.time = io.bits(24);
  if (io.bits(1)) h.loc = { lat: io.bits(23) / 8388607 * 180 - 90, lon: io.bits(24) / 16777215 * 360 - 180 };
  if (io.bits(1)) h.caption = decodeCaption(io);
  return h;
}

/* Encoder-only rate-distortion tweak: a coefficient that would become significant with no
 * significant neighbour or parent is coded in the most expensive context. If it is only just
 * over its bitplane threshold it buys little quality for many bits, so defer it one plane. */
function demoteIsolated(C, t) {
  const q0 = Int32Array.from(C.q), PW = C.W;
  for (const b of C.bands) {
    if (b.orient === 0) continue;
    const par = b.parent;
    for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
      const i = (b.y + y) * PW + b.x + x, m = q0[i];
      if (m < 2) continue;
      let k = 1; while (k * 2 <= m) k *= 2;            // m in [k, 2k)
      if (m >= t * k) continue;
      let iso = true;
      for (let dy = -1; dy <= 1 && iso; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= b.w || yy >= b.h) continue;
        if (q0[(b.y + yy) * PW + b.x + xx] >= k) { iso = false; break; }
      }
      if (iso && par && TUNE.rdoPar) {
        const px = Math.min(x >> 1, par.w - 1), py = Math.min(y >> 1, par.h - 1);
        if (q0[(par.y + py) * PW + par.x + px] >= k) iso = false;
      }
      if (iso) C.q[i] = k - 1;
    }
  }
}

function encodeAt(rgba, W, H, opt, budgets) {
  const S = setup(W, H, opt.gray, opt.cw, opt.roi);
  const planes = toPlanes(rgba, W, H, opt.gray);
  let maxq = 1;
  S.chans.forEach((C, ci) => {
    const P = planes[ci];
    fwd2(P, C.W, C.H, C.L);
    for (const b of C.bands) for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
      const i = (b.y + y) * C.W + b.x + x;
      const v = P[i] * b.qs * C.gain[i];
      const m = Math.floor(Math.abs(v));
      C.q[i] = m; C.sign[i] = v < 0 ? 1 : 0;
      if (m > maxq) maxq = m;
    }
  });
  if (TUNE.rdo) for (const C of S.chans) demoteIsolated(C, TUNE.rdo);
  let maxPlane = 0; while ((2 << maxPlane) <= maxq) maxPlane++;
  maxPlane = Math.min(maxPlane, 31);
  const io = new SegEnc(budgets);
  try {
    writeHeader(io, { W, H, gray: opt.gray, cw: opt.cw, maxPlane, roi: opt.roi, time: opt.time, loc: opt.loc, caption: opt.caption });
    traverse(S, io, maxPlane);
  } catch (e) { if (e !== STOP) throw e; }
  return io.finish();
}

function decodeSegments(segments) {
  const io = new SegDec(segments);
  const h = readHeader(io);   // header always fits in segment 1
  const S = setup(h.W, h.H, h.gray, h.cw, h.roi);
  try { traverse(S, io, h.maxPlane); } catch (e) { if (e !== STOP) throw e; }
  const planes = S.chans.map((C) => {
    const P = new Float64Array(C.W * C.H);
    for (const b of C.bands) for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
      const i = (b.y + y) * C.W + b.x + x;
      if (!C.sig[i]) continue;
      const lp = C.last[i];
      const mag = C.q[i] + (lp > 0 ? TUNE.d1 : TUNE.d0) * (1 << lp);
      P[i] = (C.sign[i] ? -mag : mag) / (b.qs * C.gain[i]);
    }
    inv2(P, C.W, C.H, C.L);
    return P;
  });
  const rgba = fromPlanes(planes, h.W, h.H);
  return { w: h.W, h: h.H, rgba, header: h };
}

// ---------------------------------------------------------------- text transport
// Two text alphabets. TP1 = 80 "safe" characters; TP2 = all 94 printable ASCII (more data per message).
// Both are always readable; the sender chooses which one to write.
const SAFE80 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%()*+,-./:;=?@_";
let FULL94 = ""; for (let c = 33; c <= 126; c++) FULL94 += String.fromCharCode(c);
function mkAlpha(mark, chars) {
  const idx = {}; for (let i = 0; i < chars.length; i++) idx[chars[i]] = i;
  return { mark, chars, n: chars.length, base: BigInt(chars.length), idx, cache: {} };
}
const ALPHAS = { TP1: mkAlpha("TP1:", SAFE80), TP2: mkAlpha("TP2:", FULL94) };
const ALPHA = SAFE80, MARK = "TP1:";
function digitsFor(n, A) {
  A = A || ALPHAS.TP1;
  if (A.cache[n] != null) return A.cache[n];
  const lim = 1n << BigInt(8 * n); let d = 0, p = 1n;
  while (p < lim) { p *= A.base; d++; }
  return (A.cache[n] = d);
}
function bytesToDigits(bytes, A) {
  let v = 0n; for (const b of bytes) v = (v << 8n) | BigInt(b);
  const d = digitsFor(bytes.length, A); const out = new Array(d);
  for (let i = d - 1; i >= 0; i--) { out[i] = A.chars[Number(v % A.base)]; v /= A.base; }
  return out.join("");
}
function digitsToBytes(str, n, A) {
  let v = 0n; for (const c of str) v = v * A.base + BigInt(A.idx[c]);
  const out = new Array(n);
  for (let i = n - 1; i >= 0; i--) { out[i] = Number(v & 255n); v >>= 8n; }
  if (v !== 0n) return null;
  return out;
}
function crc16(bytes) {
  let c = 0xFFFF;
  for (const b of bytes) { c ^= b << 8; for (let k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; }
  return c;
}
const PART_HDR = 8; // ver/id/idx/total (3) + crc (2) + symbol count (3)
function maxBytesForChars(chars, alpha) {
  const A = ALPHAS[alpha || 'TP1'];
  const avail = chars - A.mark.length - 2;
  let n = 1; while (digitsFor(n + 1, A) <= avail) n++;
  return n;
}
function packPart(seg, id, idx, total, alpha, ver) {
  const A = ALPHAS[alpha || 'TP1'];
  const h = [ ((ver || VERSION) << 5) | (id >> 7), ((id & 127) << 1) | (idx >> 2), ((idx & 3) << 6) | ((total - 1) << 3), 0, 0,
              (seg.count >> 16) & 255, (seg.count >> 8) & 255, seg.count & 255 ];
  const bytes = h.concat(seg.bytes);
  const c = crc16(bytes.slice(0, 3).concat(bytes.slice(5)));
  bytes[3] = c >> 8; bytes[4] = c & 255;
  const n = bytes.length;
  return A.mark + A.chars[Math.floor(n / A.n)] + A.chars[n % A.n] + bytesToDigits(bytes, A);
}
const MARK_RE = /TP[12]:/g;
function hasPart(text) { MARK_RE.lastIndex = 0; return MARK_RE.test(text); }
// Extract every valid part (either alphabet) from arbitrary pasted text.
function parseParts(text) {
  const parts = []; let pos = 0;
  for (;;) {
    MARK_RE.lastIndex = pos;
    const m = MARK_RE.exec(text); if (!m) break;
    const A = ALPHAS[m[0].slice(0, 3)], k = m.index;
    const chars = []; let j = k + A.mark.length;
    const need = () => (chars.length >= 2 ? digitsFor(A.idx[chars[0]] * A.n + A.idx[chars[1]], A) + 2 : Infinity);
    while (j < text.length && chars.length < need()) {
      const c = text[j];
      if (A.idx[c] != null) chars.push(c);
      else if (!/\s/.test(c)) break;
      j++;
    }
    const fail = (e) => { parts.push(e); pos = k + A.mark.length; };   // rescan right after a bad marker
    if (chars.length < 2 || chars.length !== need()) { fail({ error: "incomplete" }); continue; }
    const n = A.idx[chars[0]] * A.n + A.idx[chars[1]];
    const bytes = digitsToBytes(chars.slice(2).join(""), n, A);
    if (!bytes || bytes.length < PART_HDR) { fail({ error: "corrupt" }); continue; }
    const ver = bytes[0] >> 5;
    const id = ((bytes[0] & 31) << 7) | (bytes[1] >> 1);
    const idx = ((bytes[1] & 1) << 2) | (bytes[2] >> 6);
    const total = ((bytes[2] >> 3) & 7) + 1;
    const crc = (bytes[3] << 8) | bytes[4];
    if (crc16(bytes.slice(0, 3).concat(bytes.slice(5))) !== crc) { fail({ error: "corrupt", id, idx, total }); continue; }
    if (ver !== 1 && ver !== 2) { fail({ error: "version", ver }); continue; }   // 1 = wavelet, 2 = neural
    const count = (bytes[5] << 16) | (bytes[6] << 8) | bytes[7];
    parts.push({ ver, id, idx, total, seg: { bytes: bytes.slice(PART_HDR), count }, text: A.mark + chars.join('') });
    pos = j;                                                            // skip the whole valid part
  }
  return parts;
}

// ---------------------------------------------------------------- top level
const SIZES = [64, 80, 96, 112, 128, 144, 160, 176, 192, 208, 224, 240, 256, 288, 320, 352, 384, 416, 448, 512, 576, 640, 720, 800, 900, 1000];
function mse(a, b) { let s = 0; for (let i = 0; i < a.length; i += 4) { const d0 = a[i] - b[i], d1 = a[i + 1] - b[i + 1], d2 = a[i + 2] - b[i + 2]; s += d0 * d0 + d1 * d1 + d2 * d2; } return s / (a.length / 4 * 3); }

/* encode(src: {w,h,data:RGBA}, opt) -> {parts: [string], best: {w,h}, psnr, decoded}
 * opt: { parts: 1-8, chars: per message, gray, cw (0-3), roi:{cx,cy,r,g} in header units,
 *        caption, time, loc, size (force long side), onProgress } */
function encode(src, opt) {
  opt = Object.assign({ parts: 4, chars: 900, gray: false, cw: 2, alpha: 'TP2' }, opt);
  const nb = maxBytesForChars(opt.chars, opt.alpha) - PART_HDR;
  const budgets = new Array(opt.parts).fill(nb);
  const long = Math.max(src.w, src.h);
  const refLong = Math.min(long, 640);
  const rw = Math.max(1, Math.round(src.w * refLong / long)), rh = Math.max(1, Math.round(src.h * refLong / long));
  const ref = resize(src.data, src.w, src.h, rw, rh);
  const bits = nb * opt.parts * 8, ar = src.w * src.h / (long * long);
  // only try resolutions between ~1.5 and ~0.07 bits per pixel
  let cands = opt.size ? [opt.size] : SIZES.filter(s => s <= long && s * s * ar <= bits / 0.07 && s * s * ar >= bits / 1.5);
  if (!cands.length) cands = [long];
  let best = null, worse = 0;
  for (const s of cands) {
    const w = Math.max(1, Math.round(src.w * s / long)), h = Math.max(1, Math.round(src.h * s / long));
    if (w > 1024 || h > 1024) break;
    const img = resize(src.data, src.w, src.h, w, h);
    const tryIt = (o) => {
      const segs = encodeAt(img, w, h, o, budgets);
      const dec = decodeSegments(segs);
      return { e: mse(upscale(dec.rgba, w, h, rw, rh), ref), w, h, segs, dec, img, cw: o.cw };
    };
    const r = tryIt(opt);
    if (opt.onProgress) opt.onProgress(s, r.e);
    if (!best || r.e < best.e) { best = r; worse = 0; }
    else if (++worse >= 3 && !TUNE.exhaustive) break;
  }
  if (TUNE.cwSearch && !opt.gray) {
    for (const cw of [0, 1, 2, 3]) {
      if (cw === best.cw) continue;
      const o = Object.assign({}, opt, { cw });
      const segs = encodeAt(best.img, best.w, best.h, o, budgets);
      const dec = decodeSegments(segs);
      const e = mse(upscale(dec.rgba, best.w, best.h, rw, rh), ref);
      if (e < best.e) best = Object.assign({}, best, { e, segs, dec, cw });
    }
  }
  const id = Math.floor(Math.random() * 4096);
  const parts = best.segs.map((s, i) => packPart(s, id, i, best.segs.length, opt.alpha));
  return { parts, id, w: best.w, h: best.h, psnr: 10 * Math.log10(255 * 255 / best.e), decoded: best.dec };
}

/* decode(parts: [{idx, seg}] from parseParts, same id) -> {w,h,rgba,header,used,total} using longest prefix */
function decode(parts) {
  if (parts.length && parts[0].ver === 2) throw new Error('neural postcard: use TPNeural.decodeParts');
  const byIdx = {}; for (const p of parts) byIdx[p.idx] = p;
  const segs = []; let i = 0;
  while (byIdx[i]) { segs.push(byIdx[i].seg); i++; }
  if (!segs.length) return null;
  const r = decodeSegments(segs);
  r.used = segs.length; r.total = parts[0].total;
  return r;
}
function timeToDate(t) { return new Date(EPOCH + t * 60000); }
function dateToTime(d) { return Math.max(0, Math.min(16777215, Math.floor((d.getTime() - EPOCH) / 60000))); }

const api = { encode, decode, parseParts, encodeAt, decodeSegments, packPart, maxBytesForChars, resize, upscaleBilinear, upscale,
  timeToDate, dateToTime, ALPHA, MARK, ALPHAS, FULL94, hasPart, VERSION, TUNE, setLimit: (v) => { LIMIT = v; },
  _internal: { Enc, Dec, Model, p0of, upd, writeMeta, readMeta, mse, PART_HDR, TOP, STOP } };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TPCodec = api;
})(typeof self !== 'undefined' ? self : this);
