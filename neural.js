/* Trail Postcards neural codec (format version 2): Minnen 2018 mean-scale hyperprior.
 *
 *  sender:   photo -> g_a,h_a (ONNX Runtime) -> z, y  -> range coder -> bytes -> messages
 *  receiver: messages -> bytes -> z_hat -> h_s (this file, plain JS) -> scales/means -> y_hat -> g_s (ONNX) -> photo
 *
 * Bit-exactness: only z_hat -> h_s -> (scale index, mean) decides how the bits are read, and that runs here in plain
 * JavaScript (IEEE double maths, same order everywhere), so every device reads a postcard identically. g_a / g_s may
 * differ in the last decimal place between devices; that only moves pixel values by a hair.
 *
 * Not progressive: all messages of a neural postcard are needed.
 *
 * Usage: const N = TPNeural.create({ ort, load: async (name) => ArrayBuffer, codec: TPCodec });
 *        const r = await N.encode(src, opt);         // like TPCodec.encode, returns {parts, w, h, q, psnr, decoded}
 *        const d = await N.decodeParts(parts);       // parts from TPCodec.parseParts (ver 2), returns {w,h,rgba,header}
 */
(function (root) {
'use strict';

function create(env) {
  const { ort, load, codec } = env;
  const I = codec._internal;
  const TOP = I.TOP;
  const models = {};
  const QUALITIES = env.qualities || [1, 2];

  // ------------------------------------------------------------ model assets
  function view(buf, t) {
    const C = { float32: Float32Array, uint32: Uint32Array, int32: Int32Array }[t.dtype];
    return new C(buf, t.off, t.n);
  }
  async function model(q, needEnc) {
    const m = models[q] || (models[q] = {});
    if (!m.meta) {
      m.meta = JSON.parse(new TextDecoder().decode(await load(`ms${q}_meta.json`)));
      const hs = await load(`ms${q}_hs.bin`), tb = await load(`ms${q}_tables.bin`);
      const f16 = m.meta.hs_dtype === 'float16';
      const arr = (off, n) => f16 ? halfToFloat(new Uint16Array(hs, off * 2, n)) : new Float32Array(hs, off * 4, n);
      m.hs = m.meta.hs.map((L) => {
        const nW = L.shape.reduce((a, b) => a * b, 1);
        return { kind: L.kind, shape: L.shape, w: arr(L.w, nW), b: arr(L.b, L.kind === 'deconv' ? L.shape[1] : L.shape[0]) };
      });
      const T = {}; for (const k in m.meta.tables) T[k] = view(tb, m.meta.tables[k]);
      T.zStride = m.meta.tables.z_cdf.shape[1]; T.yStride = m.meta.tables.y_cdf.shape[1];
      m.tab = T;
    }
    const opts = env.sessionOptions || {};
    if (!m.dec) m.dec = await ort.InferenceSession.create(new Uint8Array(await load(`ms${q}_dec.onnx`)), opts);
    if (needEnc && !m.enc) m.enc = await ort.InferenceSession.create(new Uint8Array(await load(`ms${q}_enc.onnx`)), opts);
    return m;
  }

  // exact float16 -> float32 (no rounding involved, so identical on every device)
  function halfToFloat(h) {
    const out = new Float32Array(h.length);
    for (let i = 0; i < h.length; i++) {
      const v = h[i], s = v & 0x8000 ? -1 : 1, e = (v >> 10) & 31, f = v & 1023;
      out[i] = e === 0 ? s * f * Math.pow(2, -24) : e === 31 ? (f ? NaN : s * Infinity) : s * (1024 + f) * Math.pow(2, e - 25);
    }
    return out;
  }

  // ------------------------------------------------------------ h_s in plain JS (deterministic)
  // deconv: 5x5, stride 2, pad 2, output_padding 1 -> exactly 2x. weight (Ci, Co, 5, 5)
  function deconv(x, Ci, H, W, L) {
    const Co = L.shape[1], OH = 2 * H, OW = 2 * W, out = new Float64Array(Co * OH * OW), w = L.w;
    for (let co = 0; co < Co; co++) { const b = L.b[co]; for (let i = co * OH * OW, e = i + OH * OW; i < e; i++) out[i] = b; }
    for (let ci = 0; ci < Ci; ci++) {
      for (let iy = 0; iy < H; iy++) for (let ix = 0; ix < W; ix++) {
        const v = x[(ci * H + iy) * W + ix];
        if (v === 0) continue;
        for (let ky = 0; ky < 5; ky++) {
          const oy = iy * 2 - 2 + ky; if (oy < 0 || oy >= OH) continue;
          for (let kx = 0; kx < 5; kx++) {
            const ox = ix * 2 - 2 + kx; if (ox < 0 || ox >= OW) continue;
            let wi = ((ci * Co) * 5 + ky) * 5 + kx, oi = oy * OW + ox;
            for (let co = 0; co < Co; co++, wi += 25, oi += OH * OW) out[oi] += v * w[wi];
          }
        }
      }
    }
    return out;
  }
  // conv: 3x3, stride 1, pad 1. weight (Co, Ci, 3, 3)
  function conv3(x, Ci, H, W, L) {
    const Co = L.shape[0], out = new Float64Array(Co * H * W), w = L.w;
    for (let co = 0; co < Co; co++) {
      const o = out.subarray(co * H * W, (co + 1) * H * W); o.fill(L.b[co]);
      for (let ci = 0; ci < Ci; ci++) {
        const xi = x.subarray(ci * H * W, (ci + 1) * H * W), wb = (co * Ci + ci) * 9;
        for (let ky = 0; ky < 3; ky++) for (let kx = 0; kx < 3; kx++) {
          const wk = w[wb + ky * 3 + kx]; if (wk === 0) continue;
          const dy = ky - 1, dx = kx - 1;
          const y0 = Math.max(0, -dy), y1 = Math.min(H, H - dy), x0 = Math.max(0, -dx), x1 = Math.min(W, W - dx);
          for (let y = y0; y < y1; y++) {
            let oi = y * W + x0, ii = (y + dy) * W + x0 + dx;
            for (let xx = x0; xx < x1; xx++, oi++, ii++) o[oi] += xi[ii] * wk;
          }
        }
      }
    }
    return out;
  }
  function lrelu(a) { for (let i = 0; i < a.length; i++) if (a[i] < 0) a[i] *= 0.01; return a; }
  function hs(m, zhat, hz, wz) {
    const [L0, L1, L2] = m.hs;
    let a = lrelu(deconv(zhat, L0.shape[0], hz, wz, L0));
    a = lrelu(deconv(a, L1.shape[0], hz * 2, wz * 2, L1));
    return conv3(a, L2.shape[1], hz * 4, wz * 4, L2);   // [192 scales, 192 means]
  }
  // scale -> index into the scale table (CompressAI build_indexes)
  function scaleIndex(m, s) {
    const t = m.tab.scale_table, n = t.length;
    if (s < m.meta.scale_bound) s = m.meta.scale_bound;
    let idx = n - 1;
    for (let i = 0; i < n - 1; i++) if (s <= t[i]) idx--;
    return idx;
  }

  // ------------------------------------------------------------ symbol coding with integer CDFs (16-bit)
  function putFreq(e, cum, f) {
    const r = e.range >>> 16;
    e.low += r * cum; e.range = r * f;
    while (e.range < TOP) { e.range *= 256; e.shiftLow(); }
  }
  function getSym(d, cdf, base, len) {
    const r = d.range >>> 16;
    let v = Math.floor(d.code / r); if (v > 65535) v = 65535;
    let lo = 0, hi = len - 2;                       // symbols 0..len-2
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cdf[base + mid] <= v) lo = mid; else hi = mid - 1; }
    const c0 = cdf[base + lo], c1 = cdf[base + lo + 1];
    d.code -= r * c0; d.range = r * (c1 - c0);
    while (d.range < TOP) { d.range *= 256; d.code = d.code * 256 + d.next(); }
    return lo;
  }
  const bitE = (e, b) => e.encode(b, 32768);
  function putEG(e, s) {                         // signed Exp-Golomb, bypass bits
    let u = s >= 0 ? 2 * s : -2 * s - 1, n = 0; u += 1;
    while ((u >> (n + 1)) > 0) n++;
    for (let i = 0; i < n; i++) bitE(e, 1); bitE(e, 0);
    for (let i = n - 1; i >= 0; i--) bitE(e, (u >> i) & 1);
  }
  function getEG(d) {
    let n = 0; while (d.decode(32768) === 1) n++;
    let u = 1; for (let i = 0; i < n; i++) u = u * 2 + d.decode(32768);
    u -= 1;
    return (u & 1) ? -(u + 1) / 2 : u / 2;
  }
  // a quantised value with a CDF row; out-of-range values use the escape symbol + Exp-Golomb
  function putVal(e, cdf, base, len, offset, sym) {
    const maxv = len - 2; let v = sym - offset;
    if (v < 0 || v >= maxv) { putFreq(e, cdf[base + maxv], cdf[base + maxv + 1] - cdf[base + maxv]); putEG(e, sym); return; }
    putFreq(e, cdf[base + v], cdf[base + v + 1] - cdf[base + v]);
  }
  function getVal(d, cdf, base, len, offset) {
    const v = getSym(d, cdf, base, len);
    return v === len - 2 ? getEG(d) : v + offset;
  }
  // adapters so codec's header/meta writers (bits, binary models) work on the same coder
  function encIO(e) {
    return { e, bits(n, v) { for (let i = n - 1; i >= 0; i--) e.encode(Math.floor(v / Math.pow(2, i)) & 1, 32768); return v; },
             code(m, bit) { e.encode(bit, m ? I.p0of(m) : 32768); if (m) I.upd(m, bit); return bit; } };
  }
  function decIO(d) {
    return { d, bits(n) { let v = 0; for (let i = 0; i < n; i++) v = v * 2 + d.decode(32768); return v; },
             code(m) { const b = d.decode(m ? I.p0of(m) : 32768); if (m) I.upd(m, b); return b; } };
  }

  // ------------------------------------------------------------ image <-> tensor
  function toTensor(rgba, w, h) {           // pad (replicate) to multiples of 64, CHW float 0..1
    const W = Math.ceil(w / 64) * 64, H = Math.ceil(h / 64) * 64, x = new Float32Array(3 * H * W);
    for (let y = 0; y < H; y++) { const sy = Math.min(y, h - 1);
      for (let xx = 0; xx < W; xx++) { const sx = Math.min(xx, w - 1), si = (sy * w + sx) * 4, o = y * W + xx;
        x[o] = rgba[si] / 255; x[H * W + o] = rgba[si + 1] / 255; x[2 * H * W + o] = rgba[si + 2] / 255; } }
    return { x, W, H };
  }
  function fromTensor(t, W, H, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) {
      const o = y * W + xx, di = (y * w + xx) * 4;
      out[di] = t[o] * 255 + 0.5; out[di + 1] = t[H * W + o] * 255 + 0.5; out[di + 2] = t[2 * H * W + o] * 255 + 0.5; out[di + 3] = 255;
    }
    return out;
  }

  // ------------------------------------------------------------ encode / decode one image at a fixed size
  async function encodeAt(img, w, h, q, meta) {
    const m = await model(q, true), T = m.tab;
    const { x, W, H } = toTensor(img, w, h);
    const r = await m.enc.run({ x: new ort.Tensor('float32', x, [1, 3, H, W]) });
    const y = r.y.data, z = r.z.data, [, M, hy, wy] = r.y.dims, [, Nz, hz, wz] = r.z.dims;
    const e = new I.Enc(), io = encIO(e);
    io.bits(10, w - 1); io.bits(10, h - 1); io.bits(2, q - 1);
    I.writeMeta(io, meta || {});
    const zhat = new Float64Array(Nz * hz * wz), zs = hz * wz;
    for (let c = 0; c < Nz; c++) {
      const med = T.z_medians[c], len = T.z_cdf_len[c], off = T.z_offset[c], base = c * T.zStride;
      for (let i = 0; i < zs; i++) {
        const s = Math.round(z[c * zs + i] - med);
        putVal(e, T.z_cdf, base, len, off, s);
        zhat[c * zs + i] = s + med;
      }
    }
    const p = hs(m, zhat, hz, wz), ys = hy * wy, yhat = new Float32Array(M * ys);
    for (let c = 0; c < M; c++) for (let i = 0; i < ys; i++) {
      const k = c * ys + i, mean = p[M * ys + k], idx = scaleIndex(m, p[k]);
      const s = Math.round(y[k] - mean);
      putVal(e, T.y_cdf, idx * T.yStride, T.y_cdf_len[idx], T.y_offset[idx], s);
      yhat[k] = s + mean;
    }
    return { bytes: e.flush(), yhat, dims: [M, hy, wy], W, H };
  }
  async function synth(m, yhat, dims, W, H, w, h) {
    const r = await m.dec.run({ y_hat: new ort.Tensor('float32', yhat, [1, ...dims]) });
    return fromTensor(r.x_hat.data, W, H, w, h);
  }
  async function decodeBytes(bytes) {
    const d = new I.Dec(bytes), io = decIO(d);
    const w = io.bits(10) + 1, h = io.bits(10) + 1, q = io.bits(2) + 1;
    const header = I.readMeta(io, { W: w, H: h, q });
    const m = await model(q, false), T = m.tab;
    const W = Math.ceil(w / 64) * 64, H = Math.ceil(h / 64) * 64, hz = H / 64, wz = W / 64, hy = H / 16, wy = W / 16;
    const Nz = T.z_medians.length, M = m.meta.M, zs = hz * wz, ys = hy * wy;
    const zhat = new Float64Array(Nz * zs);
    for (let c = 0; c < Nz; c++) {
      const med = T.z_medians[c], len = T.z_cdf_len[c], off = T.z_offset[c], base = c * T.zStride;
      for (let i = 0; i < zs; i++) zhat[c * zs + i] = getVal(d, T.z_cdf, base, len, off) + med;
    }
    const p = hs(m, zhat, hz, wz), yhat = new Float32Array(M * ys);
    for (let c = 0; c < M; c++) for (let i = 0; i < ys; i++) {
      const k = c * ys + i, mean = p[M * ys + k], idx = scaleIndex(m, p[k]);
      yhat[k] = getVal(d, T.y_cdf, idx * T.yStride, T.y_cdf_len[idx], T.y_offset[idx]) + mean;
    }
    const rgba = await synth(m, yhat, [M, hy, wy], W, H, w, h);
    return { w, h, rgba, header, yhat };
  }

  // ------------------------------------------------------------ rate control + packing into messages
  const BPP0 = { 1: 0.09, 2: 0.14 };
  async function fit(src, q, budget, meta, onProgress) {
    const long = Math.max(src.w, src.h), ar = src.w * src.h / (long * long);
    let s = Math.min(long, Math.round(Math.sqrt(budget * 8 / BPP0[q] / ar) / 16) * 16);
    let best = null; const tried = new Set();
    for (let it = 0; it < 7; it++) {
      s = Math.max(32, Math.min(long, Math.min(1008, s)));
      if (tried.has(s)) break; tried.add(s);
      const w = Math.max(1, Math.round(src.w * s / long)), h = Math.max(1, Math.round(src.h * s / long));
      const img = codec.resize(src.data, src.w, src.h, w, h);
      const r = await encodeAt(img, w, h, q, meta);
      if (onProgress) onProgress({ q, s, bytes: r.bytes.length, budget });
      if (r.bytes.length <= budget) {
        if (!best || s > best.s) best = Object.assign(r, { s, w, h, q });
        if (r.bytes.length > budget * 0.96 || s >= long) break;
      }
      const f = Math.sqrt(budget / r.bytes.length);
      let ns = Math.round(s * (r.bytes.length > budget ? Math.min(f, 0.985) : Math.max(f * 0.995, 1.02)) / 16) * 16;
      if (ns === s) ns = s + (r.bytes.length > budget ? -16 : 16);
      if (best && ns <= best.s) break;
      s = ns;
    }
    return best;
  }

  /* encode(src {w,h,data}, opt {parts, chars, alpha, caption, time, loc, qualities, onProgress}) */
  async function encode(src, opt) {
    opt = Object.assign({ parts: 4, chars: 900, alpha: 'TP2' }, opt);
    const per = codec.maxBytesForChars(opt.chars, opt.alpha) - I.PART_HDR, budget = per * opt.parts;
    const meta = { time: opt.time, loc: opt.loc, caption: opt.caption };
    const long = Math.max(src.w, src.h), rl = Math.min(long, 640);
    const rw = Math.max(1, Math.round(src.w * rl / long)), rh = Math.max(1, Math.round(src.h * rl / long));
    const ref = codec.resize(src.data, src.w, src.h, rw, rh);
    let best = null;
    for (const q of opt.qualities || QUALITIES) {
      const f = await fit(src, q, budget, meta, opt.onProgress);
      if (!f) continue;
      const m = await model(q, false);
      const rgba = await synth(m, f.yhat, f.dims, f.W, f.H, f.w, f.h);
      const e = I.mse(codec.upscale(rgba, f.w, f.h, rw, rh), ref);
      if (!best || e < best.e) best = Object.assign(f, { e, rgba });
    }
    if (!best) throw new Error('photo does not fit in ' + opt.parts + ' messages');
    const id = Math.floor(Math.random() * 4096), total = Math.ceil(best.bytes.length / per) || 1;
    const parts = [];
    for (let i = 0; i < total; i++)
      parts.push(codec.packPart({ bytes: best.bytes.slice(i * per, (i + 1) * per), count: best.bytes.length }, id, i, total, opt.alpha, 2));
    return { parts, id, w: best.w, h: best.h, q: best.q, bytes: best.bytes.length, psnr: 10 * Math.log10(255 * 255 / best.e),
             decoded: { w: best.w, h: best.h, rgba: best.rgba, header: Object.assign({ W: best.w, H: best.h, q: best.q }, meta) } };
  }

  /* decodeParts(parts of one postcard, ver 2) -> {w,h,rgba,header,used,total} or {missing:[...]} */
  async function decodeParts(parts) {
    const byIdx = {}; for (const p of parts) byIdx[p.idx] = p;
    const total = parts[0].total, missing = [];
    for (let i = 0; i < total; i++) if (!byIdx[i]) missing.push(i);
    if (missing.length) return { missing, total };
    const bytes = [];
    for (let i = 0; i < total; i++) for (const b of byIdx[i].seg.bytes) bytes.push(b);
    const r = await decodeBytes(bytes);
    r.used = total; r.total = total;
    return r;
  }

  return { encode, decodeParts, decodeBytes, encodeAt, hs, model, _test: { putVal, getVal } };
}

const api = { create };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TPNeural = api;
})(typeof self !== 'undefined' ? self : this);
