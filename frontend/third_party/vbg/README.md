# Virtual background assets (self-hosted): provenance

Everything the virtual background needs is served from this origin under `/vbg/` (the CSP has no other origin). This file
lives outside `public/` on purpose, so it is not copied into `dist` or the Go embed.

## `public/vbg/selfie_segmenter.tflite`

| | |
|---|---|
| What | MediaPipe Selfie Segmenter (float16), person segmentation model used by `@mediapipe/tasks-vision` `ImageSegmenter` |
| Source URL | https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite |
| Version | `float16/1` (the pinned path; not `latest`) |
| License | As declared in the MediaPipe documentation (Apache-2.0 there). This is NOT verifiable from the file: a TFLite flatbuffer carries no license field. |
| Size | 249537 bytes |
| SHA-256 | `191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b` |

`frontend/src/core/media/vbg/modelAsset.test.ts` fails when the file and this SHA-256 differ. To update the model: download the new
file from the official location above, replace it, put the new URL/version/size/SHA-256 here, and run the test.

## `wasm/` (not committed)

`wasm/vision_wasm_internal.{js,wasm}` is copied from the installed npm package `@mediapipe/tasks-vision` (exact version in
`frontend/package.json`, Apache-2.0) by `copyVbgRuntime()` in `frontend/build.mjs`, at every build (`yarn build` and `yarn dev`).
Only the non-module variant is copied: the worker is a classic script.
