/**
 * pdf.js parser worker (built by `build.mjs` as a classic-script iife: `*.worker.ts`). The package's worker module initialises
 * itself from the worker scope on load; this file only pulls it in so that it is served from the bundle, not from a CDN.
 */
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
