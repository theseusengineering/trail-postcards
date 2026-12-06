# Trail Postcards

Send photos over satellite text messaging (ZOLEO app-to-app). Photos are packed by a custom embedded wavelet codec into a few ~900-character text messages; the receiver pastes them back in any order and the image sharpens with each message. Works offline once installed (Add to Home Screen).

Everything runs on the phone. No photos are uploaded anywhere.

## Neural codec (format v2)

Default for new postcards: a Minnen 2018 mean-scale hyperprior (CompressAI `mbt2018-mean`, qualities 1-2), about
+0.5 to +1.0 dB over the classic codec at 1-4 messages. All messages are needed (no partial preview).

- `neural.js`: range coding + the hyper-decoder in plain JS (bit-identical on every browser); `g_a`/`g_s` run in
  ONNX Runtime Web (`vendor/`). Models in `models/`, built by `Trail Postcards Research/neural_browser/export_meanscale.py`.
- `worker.js` runs all encoding and neural decoding. `sw.js` keeps the engine (~30 MB) in its own cache (`tp-models-1`),
  downloaded once in the background; bump that name only when `vendor/` or `models/` change.
- Black & white, Focus spot and the test card use the classic codec. Old TP1/TP2 postcards decode as before.
