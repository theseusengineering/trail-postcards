// Background worker: all encoding, and neural decoding, so the page never freezes.
// Requests: {rid, cmd, args}. Replies: {rid, type: 'progress'|'done'|'error', ...}.
//   encode   classic codec (TPCodec), args {src, opt}
//   nencode  neural codec, args {src, opt}
//   ndecode  neural postcard, args {texts}  -> {w,h,rgba,header} or {missing,total}
//   nwarm    load the neural models now, args {enc: bool}
importScripts('codec.js', 'neural.js');

let N = null;
function neural() {
  if (N) return N;
  try { importScripts('vendor/ort.wasm.min.js'); }
  catch (e) { const err = new Error('The photo engine is not downloaded yet. Open the app once with internet.'); err.code = 'ENGINE'; throw err; }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = new URL('vendor/', self.location.href).href;
  N = TPNeural.create({
    ort, codec: TPCodec,
    load: async (name) => {
      let r;
      try { r = await fetch('models/' + name); } catch (e) { r = null; }
      if (!r || !r.ok) { const err = new Error('The photo engine is not downloaded yet (' + name + '). Open the app once with internet.'); err.code = 'ENGINE'; throw err; }
      return r.arrayBuffer();
    },
  });
  return N;
}

// one job at a time: ONNX sessions must not run concurrently
let chain = Promise.resolve();
onmessage = (e) => {
  const { rid, cmd, args } = e.data;
  chain = chain.then(() => run(rid, cmd, args));
};

async function run(rid, cmd, args) {
  const post = (m, transfer) => postMessage(Object.assign({}, m, { rid }), transfer || []);
  try {
    if (cmd === 'encode') {
      const opt = Object.assign({}, args.opt, { onProgress: (s) => post({ type: 'progress', s }) });
      const r = TPCodec.encode(args.src, opt);
      post({ type: 'done', parts: r.parts, id: r.id, w: r.w, h: r.h, psnr: r.psnr, codec: 'classic' });
    } else if (cmd === 'nencode') {
      const opt = Object.assign({}, args.opt, { onProgress: (p) => post({ type: 'progress', s: p.s, q: p.q }) });
      const r = await neural().encode(args.src, opt);
      const d = r.decoded;
      post({ type: 'done', parts: r.parts, id: r.id, w: r.w, h: r.h, psnr: r.psnr, q: r.q, codec: 'neural',
             decoded: { w: d.w, h: d.h, rgba: d.rgba, header: d.header } }, [d.rgba.buffer]);
    } else if (cmd === 'ndecode') {
      const ps = TPCodec.parseParts(args.texts.join('\n')).filter((p) => !p.error && p.ver === 2);
      if (!ps.length) throw new Error('no neural postcard in those messages');
      const one = ps.filter((p) => p.id === ps[0].id);
      const r = await neural().decodeParts(one);
      if (r.missing) post({ type: 'done', missing: r.missing, total: r.total });
      else post({ type: 'done', w: r.w, h: r.h, rgba: r.rgba, header: r.header, used: r.used, total: r.total }, [r.rgba.buffer]);
    } else if (cmd === 'nwarm') {
      const n = neural();
      for (const q of [1, 2]) await n.model(q, !!args.enc);
      post({ type: 'done' });
    } else throw new Error('unknown command ' + cmd);
  } catch (err) {
    post({ type: 'error', msg: String((err && err.message) || err), code: err && err.code });
  }
}
