importScripts('codec.js');
onmessage = (e) => {
  const { src, opt } = e.data;
  try {
    opt.onProgress = (s) => postMessage({ type: 'progress', s });
    const r = TPCodec.encode(src, opt);
    postMessage({ type: 'done', parts: r.parts, id: r.id, w: r.w, h: r.h, psnr: r.psnr });
  } catch (err) {
    postMessage({ type: 'error', msg: String((err && err.message) || err) });
  }
};
