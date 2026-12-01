// @ts-check
/**
 * Bundle secret scan (05 P6-T08): fails when a build directory leaks a secret or mishandles the `#clavis` key.
 *
 *   node frontend/scripts/bundle-secret-scan.mjs frontend/dist [options]
 *
 *   --key <value>             a configured test key that must not appear anywhere in the bundle (repeatable, >= 8 chars)
 *   --keys-file <file>        one key per line, `#` comments (repeatable)
 *   --keys-from-config <file> YAML or .env file: the values of the secret-named entries (`secret`, `password`, `token`,
 *                             `*_key`, ...) become test keys (repeatable; placeholders, `${VAR}`, values < 8 chars are ignored)
 *   --allow <file>            reviewed exceptions (default: bundle-secret-scan.allow next to this script, if it exists)
 *   --max-text-mib <n>        text files above this size are a finding (default 16); binary files have no limit
 *   --json                    machine-readable result on stdout
 *   environment: AEDES_SCAN_TEST_KEYS (keys separated by newlines or commas), AEDES_SCAN_TEST_KEYS_FILE (a --keys-file)
 *   exit status: 0 clean, 1 findings, 2 usage or I/O error (a scan that read no file is an error, never a pass)
 *
 * What is reported (rule ids are stable; they are the first field of an allow-list entry):
 *
 *   test-key        a configured test key appears in ANY file (text, binary, precompressed), as written, as hex (either case) or
 *                   as base64/base64url (any of the three byte alignments).
 *   provider-key    API key of a known provider (OpenAI/Anthropic/OpenRouter `sk-`, Google `AIza`, GitHub, AWS, Slack, Groq,
 *                   Hugging Face, Stripe, xAI, Perplexity).
 *   private-key     a PEM private key block WITH a base64 body, plain or encrypted (`ENCRYPTED PRIVATE KEY`, legacy `Proc-Type: 4,ENCRYPTED`
 *                   / `DEK-Info` headers); a bare `-----BEGIN PRIVATE KEY-----` constant of a PEM parser is not reported.
 *   jwt             a signed JWT whose header decodes to JSON with `alg` (`eyJ..` look-alikes that are not JWTs are ignored).
 *   env-secret      `AEDES_*SECRET|KEY|TOKEN|PASSWORD`, `TURN_SECRET` or `*_API_KEY` assigned a literal value (`NAME=value`,
 *                   `NAME: "value"`); `${VAR}`, `<placeholder>`, `$VAR`, `*_FILE` names and obvious placeholders are ignored.
 *   generic-secret  a secret-named field (`apiKey`, `secret`, `password`, `token`, ...) assigned a quoted literal of >= 24
 *                   base64/hex-like characters with Shannon entropy >= 3.6 bits/char containing both a letter and a digit.
 *   clavis-query    a string that places `clavis=` in a URL QUERY (`?...clavis=`): the key lives in the fragment, never the query.
 *   clavis-html     `clavis=` inside an attribute value of the HTML (a hard-coded link carrying the key; `/help/clavis` is fine).
 *   clavis-sink     (JavaScript, AST based) the fragment key reaches a sink that leaves the page. See "clavis heuristics".
 *   sourcemap-outside-src   a source map (`.map` or inline `data:` map) lists a source that is not under `src/`
 *                   (node_modules, config files, absolute local paths, `file://`, `webpack://` internals).
 *   sourcemap-invalid       a `.map` file that is not a source map JSON document.
 *   precompressed-mismatch  a `.br`/`.gz` sibling whose decompressed bytes differ from the plain file it sits next to (the
 *                   server may serve either; the decompressed content is scanned too).
 *   precompressed-unreadable  a `.br`/`.gz` that cannot be decompressed within the limits, or is nested more than four layers deep
 *                   (`x.js.gz.br` is peeled layer by layer; whatever cannot be read fails the scan, never passes it).
 *   oversize-text   a text file above --max-text-mib: it is still scanned in windows for keys and regex rules, but the
 *                   structural (AST, source map) rules are skipped, so it must be reviewed and allow-listed.
 *   analysis-incomplete     the AST analysis of one file failed (parse depth); never silently passed.
 *
 * Files and precompressed siblings: text and binary are told apart by extension, with a NUL-byte sniff for unknown
 * extensions. Binary files (wasm, fonts, audio, images, models) are streamed in 8 MiB windows (64 KiB overlap) and checked
 * for configured test keys and PEM blocks only: the other rules would only produce noise on compressed data. `x.br` / `x.gz`
 * are DECOMPRESSED (limit 128 MiB) and scanned under the name of the file they decompress to; when the plain sibling `x`
 * exists and holds the same bytes the pair is scanned once (listed as "identical to sibling"), when it differs the pair is
 * a `precompressed-mismatch` finding. Other archives (.zip, .zst, .7z) are not opened: they are scanned as binary.
 * Symbolic links are never followed (listed as skipped).
 *
 * Output never contains a secret: matches are shown as the first 4 characters, an ellipsis and the length. Every finding
 * has a 16-hex `fingerprint` (SHA-256 of the rule, the file and the matched text; the esbuild content hash of the file name is
 * dropped, so an exception survives a rebuild): a false positive is recorded in the allow-list as
 * `<rule> <fingerprint>  # reason, owner, date` (the comment is mandatory), never by disabling a rule. An allow-list entry that
 * suppresses nothing in a scan is stale and fails the scan (exit 1), so exceptions do not outlive the finding they excuse.
 *
 * Clavis heuristics (`clavis-sink`). Minified code keeps the names of platform APIs (fetch, WebSocket, location, console, ...)
 * and loses the names of local identifiers, so the analysis follows the VALUE of the fragment from where it is read to where
 * it leaves, inside one file, with these rules:
 *   sources   `location.hash` / `location.href` / `location.toString()` / `document.URL` / `document.documentURI` /
 *             `document.baseURI`, also through an alias of `location` (`window.location`, `document.location`,
 *             `const {location: l} = window`, `const {hash} = location`); the Location object itself counts as its URL when it is
 *             concatenated, interpolated (`${location}`) or passed to a sink. Also string literals `#clavis`, `clavis=` and the
 *             header name `X-Clavis`.
 *   flow      assignment and declaration of an identifier (scoped by function), string concatenation, template literals,
 *             `||`, `??`, `&&`, `?:`, member and index access on a tainted value, method calls on a tainted value or with a tainted
 *             argument for `slice/substring/substr/split/replace/replaceAll/exec/match/matchAll/concat/join/padStart/padEnd`
 *             (so `/clavis=(.+)/.exec(location.hash)[1]` is tainted), the decoders `atob`, `decodeURIComponent`, `String`,
 *             `JSON.parse/stringify`, `TextEncoder.encode`, `new URL(x)`, `new URLSearchParams(x)`, and object/array literals
 *             holding a tainted value. It does NOT flow through other calls: `seal(k, payload)` yields ciphertext, so sending it
 *             is the intended use.
 *   sinks     network, strict: `fetch`, `navigator.sendBeacon`, `new WebSocket/EventSource/Request/Headers`, `.send(...)`,
 *             `.setRequestHeader(...)`, XHR `.open("GET"|"POST"|..., ...)`, assignment to `.srcdoc` / `.data`: ANY use of a source.
 *             URL sinks: `x.src = ...`, `.href = ...`, `.action = ...`, `.formAction`, `.poster`, `setAttribute` of those (so
 *             `new Image().src = ...`), navigation (`location.href = ...`, `location = ...`, `window.location = ...`,
 *             `location.assign/replace(...)`) and `window.open(...)`: the key may appear ONLY inside a fragment: the raw
 *             `location.hash` (it starts with `#`), a literal that contains `#`, or a variable built that way (the property travels
 *             through local variables); never after an absolute URL to a fixed host (the destination script can read a fragment),
 *             except as the encodeURIComponent'd body of a `mailto:` link. `location.href = location.href` (reload) is allowed.
 *             `u.searchParams.set/append(..., key)` and `u.search/pathname = ...key` make the URL object `u` carry the key.
 *             Strict content sinks also include `.innerHTML/.outerHTML`, `insertAdjacentHTML`, `document.write` (value only) and
 *             style assignments / `style.setProperty` whose value builds a CSS `url(...)`.
 *             Value leaks: `console.*`, Sentry-style `captureException/captureMessage/addBreadcrumb`, `.postMessage` whose
 *             receiver ends in `parent|opener|top|source|contentWindow` (embedders), `localStorage.setItem`, assignment to
 *             `localStorage.x` and `document.cookie`.
 *   fragment-free (never tainted) `.searchParams`, `.search`, `.pathname`, `.origin`, `.host*`, `.protocol` of a URL,
 *             `href.split('#')[0]`, `href.replace(/#.*$/, '')`: the query token of `?token=` is not the key.
 *   allowed   (never reported) `sessionStorage`, `history.replaceState`, `navigator.clipboard.writeText`, an invite link built as
 *             `origin + path + "#clavis=" + key` for `window.open`, the text "#clavis" inside a log message or a regular
 *             expression, sealing functions, `worker.postMessage`.
 * Residual limits (what this does NOT see): flow across function boundaries (a tainted value passed as an argument to, or returned
 * from, a local function), through object fields (`o.k = location.hash; fetch(o.k)`), through callbacks and promises
 * (`Promise.resolve(h).then((v) => fetch(v))`, `array.map`), through aliases of sinks or of the embedder window (`const f = fetch`, `const p = window.parent`), `eval`/`new Function`,
 * computed property names, `with`, getters, a form whose `input.value` is set to the key and then submitted, a link shared to a third-party web endpoint
 * (WhatsApp, Telegram: reported on purpose, allow-list it after review), and inline `<script>` blocks of the HTML (the CSP forbids them; the regex rules still
 * read them). The unit tests of the clavis module and the end-to-end test that watches the traffic cover those paths; this scan
 * is the last line of defence on the artefact.
 */
import { createHash } from 'node:crypto';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import ts from 'typescript';

/** Rule ids and their one-line meaning (the keys are what an allow-list entry refers to). */
export const RULES = Object.freeze({
  'test-key': 'a configured test key appears in the bundle',
  'provider-key': 'API key of a known provider',
  'private-key': 'PEM private key block',
  jwt: 'signed JSON Web Token',
  'env-secret': 'secret environment variable assigned a literal value',
  'generic-secret': 'high-entropy literal assigned to a secret-named field',
  'clavis-query': '#clavis key placed in a URL query',
  'clavis-html': '#clavis key inside an HTML attribute',
  'clavis-sink': '#clavis key reaches a network, log, storage or embedder sink',
  'sourcemap-outside-src': 'source map lists a file outside src/',
  'sourcemap-invalid': 'source map is not valid JSON',
  'precompressed-mismatch': 'precompressed sibling differs from the plain file',
  'precompressed-unreadable': 'precompressed file cannot be decompressed',
  'oversize-text': 'text file too large for the structural rules',
  'analysis-incomplete': 'static analysis of a file failed',
});

/** @typedef {keyof typeof RULES} RuleId */

/**
 * @typedef {object} Finding
 * @property {RuleId} rule
 * @property {string} file         path relative to the scanned directory, `/` separated
 * @property {string} message
 * @property {string} fingerprint  16 hex characters, what an allow-list entry refers to
 * @property {number | null} offset  character offset in the file (byte offset in windowed scans), null for file-level findings
 */

/**
 * @typedef {object} ScanOptions
 * @property {readonly string[]} [keys]            configured test keys
 * @property {ReadonlySet<string>} [allow]         allow-list entries as `<rule> <fingerprint>`
 * @property {number} [maxTextBytes]               default 16 MiB
 * @property {number} [windowBytes]                default 8 MiB (windowed scans)
 * @property {number} [overlapBytes]               default 64 KiB
 * @property {number} [maxDecompressedBytes]       default 128 MiB
 */

/**
 * @typedef {object} ScanResult
 * @property {Finding[]} findings   what fails the scan
 * @property {Finding[]} allowed    findings suppressed by the allow-list
 * @property {{ file: string, reason: string }[]} skipped
 * @property {string[]} unusedAllow  allow-list entries that suppressed nothing (stale: the scan fails on them)
 * @property {{ files: number, text: number, binary: number, decompressed: number }} counts
 */

export const MIN_KEY_LENGTH = 8;
const MIB = 1024 * 1024;
const DEFAULTS = Object.freeze({ maxTextBytes: 16 * MIB, windowBytes: 8 * MIB, overlapBytes: 64 * 1024, maxDecompressedBytes: 128 * MIB });

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.htm', '.json', '.map', '.svg', '.txt', '.xml', '.webmanifest', '.md', '.yaml', '.yml', '.env', '.csv', '.ts', '.tsx', '.jsx', '.vtt', '.srt']);
const BINARY_EXTENSIONS = new Set(['.wasm', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp', '.wav', '.mp3', '.ogg', '.opus', '.mp4', '.webm', '.onnx', '.tflite', '.bin', '.data', '.pb', '.zip', '.zst', '.7z', '.tar', '.pdf']);
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

/**
 * The path as an allow-list fingerprint sees it: the content hash that esbuild puts in `[name]-[hash]` file names is dropped, so an
 * exception survives a rebuild of the same code under a new hash.
 * @param {string} file
 */
export function normalizeAssetName(file) {
  return file.replace(/-[A-Z0-9]{8}(?=\.[A-Za-z0-9.]+$)/, '-[hash]');
}

/** @param {string} text @returns {string} 16 hex characters */
const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** `abcd…[52 chars]`: enough to recognise a match, never enough to reuse it. @param {string} match */
export function redactMatch(match) {
  return `${match.slice(0, 4)}…[${String(match.length)} chars]`;
}

/** Shannon entropy in bits per character. @param {string} text */
export function entropy(text) {
  if (text.length === 0) return 0;
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

const PLACEHOLDER = /^(?:x{4,}|\*{4,}|\.{3,}|change[-_ ]?me|your[-_a-z0-9 ]*|example|placeholder|redacted|\[redacted\]|todo|none|null|undefined)/i;

/**
 * @typedef {object} Pattern
 * @property {RuleId} rule
 * @property {string} label
 * @property {RegExp} re        must carry the `g` flag
 * @property {(match: RegExpExecArray) => boolean} [accept]
 * @property {(match: RegExpExecArray) => string} [shown]   the part of the match to report (default: whole match)
 */

/** @type {readonly Pattern[]} */
const PATTERNS = [
  { rule: 'provider-key', label: 'OpenAI/Anthropic/OpenRouter-style `sk-` key', re: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|or-v1-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, accept: (m) => /[0-9]/.test(m[0]) && /[A-Za-z]/.test(m[0].slice(3)) },
  { rule: 'provider-key', label: 'Google API key', re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g },
  { rule: 'provider-key', label: 'GitHub token', re: /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g },
  { rule: 'provider-key', label: 'AWS access key id', re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g },
  { rule: 'provider-key', label: 'Slack token', re: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g },
  { rule: 'provider-key', label: 'Slack webhook URL', re: /hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/g },
  { rule: 'provider-key', label: 'Groq key', re: /(?<![A-Za-z0-9_])gsk_[A-Za-z0-9]{40,}/g },
  { rule: 'provider-key', label: 'Hugging Face token', re: /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{34,}/g },
  { rule: 'provider-key', label: 'Stripe live key', re: /(?<![A-Za-z0-9_])[sr]k_live_[0-9A-Za-z]{20,}/g },
  { rule: 'provider-key', label: 'xAI key', re: /(?<![A-Za-z0-9_-])xai-[A-Za-z0-9]{40,}/g },
  { rule: 'provider-key', label: 'Perplexity key', re: /(?<![A-Za-z0-9_-])pplx-[a-f0-9]{40,}/g },
  {
    rule: 'jwt',
    label: 'JSON Web Token',
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g,
    accept: (m) => {
      if (m[0].length < 60) return false;
      try {
        const header = JSON.parse(Buffer.from(m[0].split('.')[0] ?? '', 'base64url').toString('utf8'));
        return typeof header === 'object' && header !== null && typeof header.alg === 'string';
      } catch {
        return false;
      }
    },
  },
  {
    rule: 'env-secret',
    label: 'secret environment variable with a literal value',
    re: /(?<![A-Za-z0-9_])(?:AEDES_[A-Z0-9_]*?(?:SECRET|KEY|TOKEN|PASSWORD)|TURN_SECRET|[A-Z0-9]+_API_KEY)(?![A-Za-z0-9_])["']?\s*[:=]\s*["']?([^\s"'`<>$,;}{)\]\\]{8,})/g,
    accept: (m) => !PLACEHOLDER.test(m[1] ?? ''),
    shown: (m) => m[1] ?? m[0],
  },
  {
    rule: 'generic-secret',
    label: 'high-entropy literal in a secret-named field',
    re: /(?:api[_-]?key|apikey|secret|passwd|password|token|private[_-]?key|auth[_-]?key)["']?\s*[:=]\s*["']([A-Za-z0-9+/_=~-]{24,})["']/gi,
    accept: (m) => {
      const value = m[1] ?? '';
      return /[0-9]/.test(value) && /[A-Za-z]/.test(value) && entropy(value) >= 3.6 && !PLACEHOLDER.test(value);
    },
    shown: (m) => m[1] ?? m[0],
  },
  {
    rule: 'private-key',
    label: 'PEM private key block',
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n|\s)*(?:(?:Proc-Type|DEK-Info):[^\n\\]*(?:\\r|\\n|\s)*)*[A-Za-z0-9+/]{40,}/g,
    shown: (m) => m[0].slice(0, m[0].indexOf('-----', 10) + 5),
  },
];

/** `?...clavis=` where the path/query characters between `?` and `clavis=` contain no `#`, space, quote or bracket. */
const CLAVIS_QUERY = /\?[A-Za-z0-9_.~%=&/:+-]*\bclavis=/gi;
/** What counts as a literal mention of the key syntax (never the bare word: log messages may say "clavis"). */
const CLAVIS_LITERAL = /#clavis|clavis=|^x-clavis$/i;
const HTML_ATTRIBUTE = /\b(?:href|src|action|formaction|content|poster|srcset|data-[\w-]+)\s*=\s*(?:"([^"]*clavis=[^"]*)"|'([^']*clavis=[^']*)')/gi;

/**
 * @typedef {object} KeyForm
 * @property {number} index   position of the key in the configured list
 * @property {string} label   `plain`, `hex` or `base64`
 * @property {string} text    the bytes to look for, as ASCII/UTF-8 text
 */

/**
 * The forms in which a configured test key may sit in a bundle: as written, as hex (lower and upper case) and as base64 / base64url
 * at each of the three byte alignments (a key embedded in a longer base64 string starts at any of them; only the characters that
 * do not depend on the neighbouring bytes are kept).
 * @param {string} key @param {number} index
 * @returns {KeyForm[]}
 */
export function keyForms(key, index) {
  const bytes = Buffer.from(key, 'utf8');
  /** @type {KeyForm[]} */
  const forms = [{ index, label: 'plain', text: key }];
  forms.push({ index, label: 'hex', text: bytes.toString('hex') }, { index, label: 'hex', text: bytes.toString('hex').toUpperCase() });
  for (let shift = 0; shift < 3; shift += 1) {
    const encoded = Buffer.concat([Buffer.alloc(shift), bytes]).toString('base64').replace(/=+$/, '');
    const lead = [0, 2, 3][shift] ?? 0;
    const trailing = (shift + bytes.length) % 3 === 0 ? 0 : 1;
    const stable = encoded.slice(lead, encoded.length - trailing);
    if (stable.length < MIN_KEY_LENGTH) continue;
    forms.push({ index, label: 'base64', text: stable }, { index, label: 'base64', text: stable.replaceAll('+', '-').replaceAll('/', '_') });
  }
  const seen = new Set();
  return forms.filter((form) => !seen.has(form.text) && seen.add(form.text));
}

/**
 * Regex rules over decoded text. Offsets are character offsets.
 * @param {string} text
 * @param {readonly KeyForm[]} forms
 * @returns {{ rule: RuleId, message: string, key: string, offset: number }[]}
 */
function regexFindings(text, forms) {
  /** @type {{ rule: RuleId, message: string, key: string, offset: number }[]} */
  const out = [];
  for (const form of forms) {
    let from = 0;
    for (let hits = 0; hits < 3; hits += 1) {
      const at = text.indexOf(form.text, from);
      if (at === -1) break;
      out.push({ rule: 'test-key', message: keyMessage(form), key: form.text, offset: at });
      from = at + form.text.length;
    }
  }
  for (const pattern of PATTERNS) {
    for (const m of text.matchAll(pattern.re)) {
      if (pattern.accept !== undefined && !pattern.accept(m)) continue;
      const shown = pattern.shown === undefined ? m[0] : pattern.shown(m);
      out.push({ rule: pattern.rule, message: `${pattern.label}: ${redactMatch(shown)}`, key: shown, offset: m.index });
    }
  }
  for (const m of text.matchAll(CLAVIS_QUERY)) {
    out.push({ rule: 'clavis-query', message: '`clavis=` placed in a URL query: the key belongs in the fragment (#clavis=...) and must never be sent', key: m[0], offset: m.index });
  }
  return out;
}

/** @param {KeyForm} form */
const keyMessage = (form) => `configured test key #${String(form.index + 1)}${form.label === 'plain' ? '' : ` (${form.label} form)`}`;

/** @param {string} text @returns {{ rule: RuleId, message: string, key: string, offset: number }[]} */
function htmlFindings(text) {
  /** @type {{ rule: RuleId, message: string, key: string, offset: number }[]} */
  const out = [];
  for (const m of text.matchAll(HTML_ATTRIBUTE)) {
    out.push({ rule: 'clavis-html', message: 'attribute value contains `clavis=`: a hard-coded link must not carry the key', key: m[0], offset: m.index });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// #clavis flow analysis (JavaScript)
// ---------------------------------------------------------------------------------------------------------------------

const VALUE = 1; // derived from the fragment (location.hash / href / a tainted identifier)
const LITERAL = 2; // a literal that spells the key syntax (#clavis, clavis=, X-Clavis)
const LOC = 4; // an alias of `location`
const RAWHASH = 8; // the untouched `location.hash`: it starts with `#`, so whatever follows sits in a fragment
const FRAG = 16; // a value that holds the key only AFTER a `#`: in a URL it is a fragment, which a browser never sends
const ENCFRAG = 32; // such a link passed through encodeURIComponent: safe only as the body of a mailto: link

/**
 * Combine the masks of alternatives (`a || b`, `c ? a : b`, a re-assignment). RAWHASH and FRAG survive only when every tainted
 * alternative has them: one unsafe branch makes the result unsafe.
 * @param {number[]} masks
 */
const mergeMasks = (masks) => {
  const tainted = masks.filter((m) => (m & (VALUE | LITERAL)) !== 0);
  let out = masks.reduce((acc, m) => acc | m, 0) & ~(RAWHASH | FRAG);
  if (tainted.length > 0 && tainted.every((m) => (m & RAWHASH) !== 0)) out |= RAWHASH;
  if (tainted.length > 0 && tainted.every((m) => (m & (RAWHASH | FRAG)) !== 0)) out |= FRAG;
  return out;
};

/** `||`, `??`, `&&`: the operators whose result is one of the operands. @param {ts.SyntaxKind} kind */
const isAlternativeOperator = (kind) => kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken || kind === ts.SyntaxKind.AmpersandAmpersandToken;

const NON_PROPAGATING_METHODS = new Set(['startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf', 'search', 'has', 'test']);
const PROPAGATING_FUNCTIONS = new Set(['atob', 'btoa', 'decodeURIComponent', 'decodeURI', 'encodeURIComponent', 'encodeURI', 'String', 'escape', 'unescape']);
const PROPAGATING_METHODS_WITH_ARGUMENT = new Set(['encode', 'decode', 'from', 'of', 'parse', 'stringify', 'concat', 'join', 'exec', 'match', 'matchAll', 'replace', 'replaceAll', 'split', 'slice', 'substring', 'substr', 'padStart', 'padEnd']);
const PROPAGATING_CONSTRUCTORS = new Set(['URL', 'URLSearchParams', 'String']);
const HTTP_METHODS = /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/i;
const EMBEDDER_RECEIVER = /(?:^|\.)(?:parent|opener|top|source|contentWindow)$/;
const NETWORK_CONSTRUCTORS = new Set(['WebSocket', 'EventSource', 'Request', 'Headers']);
/** Assignments to these properties load a URL: the key may only follow a `#` there. */
const URL_PROPERTIES = new Set(['src', 'href', 'action', 'formAction', 'poster']);
/** Assignments to these properties load content that is not a URL: any use of the key is a leak. */
const CONTENT_PROPERTIES = new Set(['srcdoc', 'data']);
const WINDOW_RECEIVER = /(?:^|\.)(?:window|self|top|parent|globalThis)$/;
const GLOBAL_NAMES = new Set(['window', 'globalThis', 'self', 'top', 'parent', 'document']);
const ENCODERS = new Set(['encodeURIComponent', 'encodeURI', 'escape']);
const LOG_METHODS = new Set(['captureException', 'captureMessage', 'addBreadcrumb']);
/** URL components that never contain the fragment: `new URL(location.href).searchParams.get('token')` is not the key. */
const FRAGMENT_FREE_PROPERTIES = new Set(['searchParams', 'search', 'pathname', 'origin', 'host', 'hostname', 'port', 'protocol', 'username', 'password']);

/**
 * @typedef {object} Scope
 * @property {Map<string, number>} taint
 * @property {Set<string>} shadow   names declared here that carry no taint
 */

/**
 * Analyse one JavaScript file for fragment-key leaks (see "Clavis heuristics" above).
 * @param {string} text
 * @param {string} fileName
 * @returns {{ message: string, offset: number }[]}
 */
export function analyzeClavisFlow(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  /** @type {{ message: string, offset: number }[]} */
  const out = [];
  /** @type {Scope[]} */
  const scopes = [{ taint: new Map(), shadow: new Set() }];

  /** @param {string} name */
  const lookup = (name) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const scope = scopes[i];
      if (scope === undefined) continue;
      const mask = scope.taint.get(name);
      if (mask !== undefined) return mask;
      if (scope.shadow.has(name)) return 0;
    }
    return 0;
  };

  /** Declaration: binds in the current function scope. @param {string} name @param {number} mask */
  const declare = (name, mask) => {
    const scope = scopes[scopes.length - 1];
    if (scope === undefined) return;
    if (mask === 0) {
      scope.taint.delete(name);
      scope.shadow.add(name);
    } else {
      scope.taint.set(name, mask);
      scope.shadow.delete(name);
    }
  };

  /** Assignment: updates the scope that declared the name (module scope when undeclared); only ever adds taint. @param {string} name @param {number} mask */
  const assign = (name, mask) => {
    if (mask === 0) return;
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const scope = scopes[i];
      if (scope !== undefined && (scope.taint.has(name) || scope.shadow.has(name))) {
        scope.taint.set(name, mergeMasks([scope.taint.get(name) ?? 0, mask]));
        scope.shadow.delete(name);
        return;
      }
    }
    const root = scopes[0];
    if (root !== undefined) root.taint.set(name, mergeMasks([root.taint.get(name) ?? 0, mask]));
  };

  /** @param {ts.Node} node */
  const textOf = (node) => node.getText(sf).slice(0, 200);

  /** @param {ts.Node} node */
  const isLocationLike = (node) => {
    if (ts.isParenthesizedExpression(node)) return isLocationLike(node.expression);
    if (ts.isIdentifier(node)) return node.text === 'location' || (lookup(node.text) & LOC) !== 0;
    return ts.isPropertyAccessExpression(node) && node.name.text === 'location';
  };

  /** @param {ts.Node} node */
  const isDocumentLike = (node) => (ts.isIdentifier(node) && node.text === 'document') || (ts.isPropertyAccessExpression(node) && node.name.text === 'document');

  /** `(0, fetch)(...)` calls fetch: look through parentheses and a comma expression. @param {ts.Expression} node @returns {ts.Expression} */
  const unwrapCallee = (node) => {
    if (ts.isParenthesizedExpression(node)) return unwrapCallee(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) return unwrapCallee(node.right);
    return node;
  };

  /** Name of the function a call goes to: `f`, `o.f`, `o["f"]`. @param {ts.Node} node */
  const hasName = (node) => {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return node.argumentExpression.text;
    return '';
  };

  /**
   * Mask of a concatenation. The result is FRAG when the key-bearing parts all come after a `#` (a literal that holds one, the raw
   * `location.hash`, or another FRAG value): the whole is then a URL whose key sits in the fragment.
   * @param {readonly (string | ts.Node)[]} parts
   */
  const concatMask = (parts) => {
    let afterHash = false;
    let unsafe = false;
    let any = 0;
    for (const part of parts) {
      if (typeof part === 'string') {
        const keyAt = part.search(/clavis=/i);
        const hashAt = part.indexOf('#');
        if (CLAVIS_LITERAL.test(part)) any |= LITERAL;
        if (keyAt !== -1 && !afterHash && (hashAt === -1 || hashAt > keyAt)) unsafe = true;
        if (hashAt !== -1) afterHash = true;
        continue;
      }
      const m = taintOf(part);
      const bits = valueMask(m) | (m & LITERAL) | (m & ENCFRAG);
      if ((bits & (VALUE | LITERAL)) === 0) continue;
      any |= bits;
      if ((m & (RAWHASH | FRAG)) !== 0) afterHash = true;
      else if (!afterHash) unsafe = true;
    }
    any &= ~(RAWHASH | FRAG | LOC);
    return (any & (VALUE | LITERAL)) !== 0 && !unsafe ? any | FRAG : any;
  };

  /** The Location object stringifies to the whole URL: as an operand it counts as the value. @param {number} mask */
  const valueMask = (mask) => (mask & VALUE) | ((mask & LOC) !== 0 ? VALUE : 0);

  /**
   * Taint mask of the value of an expression.
   * @param {ts.Node} node
   * @returns {number}
   */
  const taintOf = (node) => {
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isSpreadElement(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) {
      return taintOf(node.expression);
    }
    if (ts.isIdentifier(node)) return node.text === 'location' ? LOC : lookup(node.text);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return CLAVIS_LITERAL.test(node.text) ? concatMask([node.text]) : 0;
    if (ts.isTemplateExpression(node)) {
      /** @type {(string | ts.Node)[]} */
      const parts = [];
      flatten(node, parts);
      return concatMask(parts);
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) {
        /** @type {(string | ts.Node)[]} */
        const parts = [];
        flatten(node, parts);
        return concatMask(parts);
      }
      if (isAlternativeOperator(op)) {
        // `a || b || c ...` is a left-nested chain: collect its operands with an explicit stack (the merge of all of them equals the nested merges)
        /** @type {number[]} */
        const masks = [];
        /** @type {ts.Node[]} */
        const pending = [node];
        while (pending.length > 0) {
          const current = pending.pop();
          if (current === undefined) break;
          if (ts.isBinaryExpression(current) && isAlternativeOperator(current.operatorToken.kind)) pending.push(current.right, current.left);
          else masks.push(taintOf(current) & ~LOC);
        }
        return mergeMasks(masks);
      }
      if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) return taintOf(node.right);
      return 0;
    }
    if (ts.isConditionalExpression(node)) return mergeMasks([taintOf(node.whenTrue), taintOf(node.whenFalse)]);
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      if (name === 'location') return LOC;
      if (FRAGMENT_FREE_PROPERTIES.has(name)) return 0;
      if (isLocationLike(node.expression) && name === 'hash') return VALUE | RAWHASH;
      if (isLocationLike(node.expression) && name === 'href') return VALUE;
      if ((name === 'URL' || name === 'documentURI' || name === 'baseURI') && isDocumentLike(node.expression)) return VALUE;
      if (name === 'length') return 0;
      return taintOf(node.expression) & VALUE;
    }
    if (ts.isElementAccessExpression(node)) {
      // `location.href.split('#')[0]`: the part before the fragment
      const object = node.expression;
      const index = node.argumentExpression;
      if (ts.isCallExpression(object) && ts.isPropertyAccessExpression(object.expression) && object.expression.name.text === 'split') {
        const [separator] = object.arguments;
        if (separator !== undefined && ts.isStringLiteral(separator) && separator.text === '#' && ts.isNumericLiteral(index) && index.text === '0') return 0;
      }
      return taintOf(object) & VALUE;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const argMask = valueMask(node.arguments.reduce((acc, arg) => acc | taintOf(arg), 0));
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (method === 'toString' && isLocationLike(callee.expression)) return VALUE;
        if (NON_PROPAGATING_METHODS.has(method)) return 0;
        // `href.replace(/#.*$/, '')` removes the fragment
        const [pattern] = node.arguments;
        if (method === 'replace' && pattern !== undefined && ts.isRegularExpressionLiteral(pattern) && /#\.[*+]/.test(pattern.text)) return 0;
        if ((taintOf(callee.expression) & VALUE) !== 0) return VALUE;
        if (PROPAGATING_METHODS_WITH_ARGUMENT.has(method)) return argMask;
        return 0;
      }
      if (ts.isIdentifier(callee) && PROPAGATING_FUNCTIONS.has(callee.text)) {
        const loc = node.arguments.some((arg) => isLocationLike(arg)) ? VALUE : 0;
        // an encoded invite link (`#` becomes %23) is only harmless inside a mailto: body
        const encoded = ENCODERS.has(callee.text) && node.arguments.some((arg) => (taintOf(arg) & FRAG) !== 0) ? ENCFRAG : 0;
        return argMask | loc | encoded;
      }
      return 0;
    }
    if (ts.isNewExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && PROPAGATING_CONSTRUCTORS.has(callee.text)) return valueMask((node.arguments ?? []).reduce((acc, arg) => acc | taintOf(arg), 0));
      return 0;
    }
    if (ts.isObjectLiteralExpression(node)) {
      let mask = 0;
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) {
          const key = property.name;
          if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && /^(?:x-)?clavis$/i.test(key.text)) mask |= LITERAL;
          mask |= taintOf(property.initializer);
        } else if (ts.isShorthandPropertyAssignment(property)) {
          mask |= taintOf(property.name) | (/^(?:x-)?clavis$/i.test(property.name.text) ? LITERAL : 0);
        } else if (ts.isSpreadAssignment(property)) {
          mask |= taintOf(property.expression);
        }
      }
      return mask & ~LOC;
    }
    if (ts.isArrayLiteralExpression(node)) return node.elements.reduce((acc, element) => acc | taintOf(element), 0) & ~LOC;
    return 0;
  };

  /** @param {ts.BindingName} name @param {ts.Expression | undefined} init */
  const bind = (name, init) => {
    const mask = init === undefined ? 0 : taintOf(init);
    if (ts.isIdentifier(name)) {
      declare(name.text, mask);
      return;
    }
    const fromLocation = init !== undefined && isLocationLike(init);
    const fromGlobal = init !== undefined && ts.isIdentifier(init) && GLOBAL_NAMES.has(init.text);
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const key = ts.isObjectBindingPattern(name) ? (element.propertyName ?? element.name) : undefined;
      const keyName = key !== undefined && (ts.isIdentifier(key) || ts.isStringLiteral(key)) ? key.text : '';
      const tainted = (fromLocation && (keyName === 'hash' || keyName === 'href')) || (mask & VALUE) !== 0;
      if (ts.isIdentifier(element.name)) declare(element.name.text, fromGlobal && keyName === 'location' ? LOC : tainted ? VALUE : 0);
      else bind(element.name, undefined);
    }
  };

  /** @param {string} message @param {ts.Node} node */
  const report = (message, node) => {
    out.push({ message, offset: node.getStart(sf) });
  };

  /**
   * @param {string} sink
   * @param {readonly ts.Node[]} args
   * @param {number} accept which taint bits make this sink a finding
   * @param {ts.Node} at
   */
  const check = (sink, args, accept, at) => {
    const raw = args.reduce((acc, arg) => acc | taintOf(arg), 0);
    const mask = raw | valueMask(raw);
    if ((mask & accept) === 0) return;
    const why = (mask & VALUE) !== 0 ? 'a value read from location.hash/href reaches' : 'a literal #clavis URL or X-Clavis header reaches';
    report(`${why} ${sink}`, at);
  };

  /**
   * Parts of a concatenation or template literal, in order: literal text as strings, everything else as nodes.
   * @param {ts.Node} node @param {(string | ts.Node)[]} parts
   */
  const flatten = (node, parts) => {
    // explicit stack, not recursion: a concatenation of thousands of operands is a left-nested chain of that depth
    /** @type {ts.Node[]} */
    const pending = [node];
    while (pending.length > 0) {
      const current = pending.pop();
      if (current === undefined) break;
      if (ts.isParenthesizedExpression(current)) pending.push(current.expression);
      else if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.PlusToken) pending.push(current.right, current.left);
      else if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) parts.push(current.text);
      else if (ts.isTemplateExpression(current)) {
        parts.push(current.head.text);
        for (const span of current.templateSpans) {
          flatten(span.expression, parts);
          parts.push(span.literal.text);
        }
      } else parts.push(current);
    }
  };

  /** The identifier at the root of a URL object expression receives the taint (`u.searchParams.set(...)` makes `u` carry the key). @param {ts.Expression} base */
  const taintBase = (base) => {
    if (ts.isIdentifier(base)) assign(base.text, VALUE);
  };

  /** Does the expression build a CSS `url(...)` / `image-set(...)`? @param {ts.Node} node */
  const hasUrlFunction = (node) => {
    /** @type {(string | ts.Node)[]} */
    const parts = [];
    flatten(node, parts);
    return parts.some((part) => typeof part === 'string' && /(?:url|image-set)\(/i.test(part));
  };

  /**
   * A URL sink (navigation, window.open, `.src =`, `.href =`, `.action =`, setAttribute of those): the key may appear only inside a
   * fragment, i.e. after a `#`, which a browser never sends: the raw `location.hash`, a literal that holds `#`, or a variable that
   * was built that way (FRAG). An encoded invite link is also accepted as the body of a `mailto:` URL (an e-mail invitation is an
   * intended, user-initiated feature). Anything else that carries the key is a leak.
   * @param {string} sink @param {ts.Node | undefined} target @param {ts.Node} at @param {boolean} selfNavigation allow `location.href = location.href`
   */
  const checkUrl = (sink, target, at, selfNavigation) => {
    if (target === undefined) return;
    if (selfNavigation && (isLocationLike(target) || (ts.isPropertyAccessExpression(target) && target.name.text === 'href' && isLocationLike(target.expression)))) return;
    const mask = taintOf(target);
    if ((valueMask(mask) & (VALUE | LITERAL)) === 0) return;
    /** @type {(string | ts.Node)[]} */
    const parts = [];
    flatten(target, parts);
    const first = parts[0];
    // a fragment is not sent, but the destination page's script can read it: an absolute URL to a fixed host is never fine
    const crossOrigin = typeof first === 'string' && /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(first) && !/^mailto:/i.test(first);
    if (!crossOrigin) {
      if ((mask & (FRAG | RAWHASH)) !== 0) return;
      if ((mask & ENCFRAG) !== 0 && typeof first === 'string' && /^mailto:/i.test(first)) return;
    }
    report(`the #clavis key outside a URL fragment reaches ${sink}`, at);
  };

  /** @param {ts.CallExpression} node */
  const checkCall = (node) => {
    const callee = unwrapCallee(node.expression);
    const name = hasName(callee);
    const receiver = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? textOf(callee.expression) : '';
    const args = node.arguments;
    const both = VALUE | LITERAL;
    if ((name === 'set' || name === 'append') && ts.isPropertyAccessExpression(callee) && ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === 'searchParams') {
      // `u.searchParams.set('k', key)`: the URL object now carries the key in its query
      if (args.some((arg) => (valueMask(taintOf(arg)) & VALUE) !== 0)) taintBase(callee.expression.expression);
    } else if ((name === 'assign' || name === 'replace') && ts.isPropertyAccessExpression(callee) && isLocationLike(callee.expression)) checkUrl(`location.${name}()`, args[0], node, true);
    else if (name === 'setAttribute' && args.length >= 2 && args[0] !== undefined && ts.isStringLiteral(args[0]) && args[1] !== undefined) {
      const attribute = args[0].text.toLowerCase();
      if (['src', 'href', 'action', 'formaction', 'poster', 'xlink:href'].includes(attribute)) checkUrl(`setAttribute("${attribute}")`, args[1], node, false);
      else if (attribute === 'srcdoc' || attribute === 'data') check(`setAttribute("${attribute}")`, [args[1]], VALUE | LITERAL, node);
    } else if (name === 'setProperty' && /(?:^|\.)style$/.test(receiver) && args[1] !== undefined && hasUrlFunction(args[1])) check('style.setProperty() with url(...)', [args[1]], VALUE | LITERAL, node);
    else if (name === 'insertAdjacentHTML' && args[1] !== undefined) check('insertAdjacentHTML()', [args[1]], VALUE, node);
    else if ((name === 'write' || name === 'writeln') && /(?:^|\.)document$/.test(receiver)) check(`document.${name}()`, args, VALUE, node);
    else if (name === 'open' && (receiver === '' || WINDOW_RECEIVER.test(receiver))) checkUrl('window.open()', args[0], node, false);
    else if (name === 'fetch') check('fetch()', args, both, node);
    else if (name === 'sendBeacon') check('navigator.sendBeacon()', args, both, node);
    else if (name === 'setRequestHeader' && receiver !== '') check('XMLHttpRequest.setRequestHeader()', args, both, node);
    else if (name === 'send' && receiver !== '') check(`${receiver}.send()`, args, both, node);
    else if (name === 'open' && receiver !== '') {
      const [first, ...rest] = args;
      if (first !== undefined && ts.isStringLiteral(first) && HTTP_METHODS.test(first.text)) check('XMLHttpRequest.open()', rest, both, node);
    } else if (receiver === 'console' || /(?:^|\.)console$/.test(receiver)) check('a console call (log)', args, VALUE, node);
    else if (LOG_METHODS.has(name)) check(`${name}() (error reporting)`, args, VALUE, node);
    else if (name === 'postMessage' && receiver !== '' && EMBEDDER_RECEIVER.test(receiver)) check('postMessage() to another window', args, VALUE, node);
    else if (name === 'setItem' && /(?:^|\.)localStorage$/.test(receiver)) check('localStorage.setItem()', args, VALUE, node);
  };

  /** @param {ts.NewExpression} node */
  const checkNew = (node) => {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && NETWORK_CONSTRUCTORS.has(callee.text)) check(`new ${callee.text}()`, node.arguments ?? [], VALUE | LITERAL, node);
  };

  /** Assignments whose target is a storage, cookie, navigation or URL-loading sink. @param {ts.BinaryExpression} node */
  const checkAssignment = (node) => {
    const left = node.left;
    if (ts.isIdentifier(left)) {
      if (left.text === 'location') checkUrl('a navigation (location = ...)', node.right, node, true);
      return;
    }
    if (!ts.isPropertyAccessExpression(left) && !ts.isElementAccessExpression(left)) return;
    const target = textOf(left.expression);
    if (/(?:^|\.)localStorage$/.test(target)) {
      check('a localStorage assignment', [node.right], VALUE, node);
      return;
    }
    if (!ts.isPropertyAccessExpression(left)) return;
    const property = left.name.text;
    if (property === 'cookie' && /(?:^|\.)document$/.test(target)) check('document.cookie', [node.right], VALUE, node);
    else if (property === 'location') checkUrl(`a navigation (${target}.location = ...)`, node.right, node, true);
    else if (property === 'href' && isLocationLike(left.expression)) checkUrl('a navigation (location.href = ...)', node.right, node, true);
    else if (URL_PROPERTIES.has(property)) checkUrl(`a URL assignment (.${property} = ...)`, node.right, node, false);
    else if (CONTENT_PROPERTIES.has(property)) check(`an assignment to .${property}`, [node.right], VALUE | LITERAL, node);
    else if (property === 'innerHTML' || property === 'outerHTML') check(`an assignment to .${property}`, [node.right], VALUE, node);
    else if ((/(?:^|\.)style$/.test(target) || property === 'cssText') && hasUrlFunction(node.right)) check(`a style assignment with url(...) (.${property})`, [node.right], VALUE | LITERAL, node);
    else if ((property === 'search' || property === 'pathname') && ts.isIdentifier(left.expression) && (valueMask(taintOf(node.right)) & VALUE) !== 0) taintBase(left.expression);
  };

  /**
   * Walk of the tree with an explicit stack (an entry is a node to enter or an action to run), in the same order as the recursive
   * walk it replaces: a function opens a scope around its children, a declaration visits its initialiser and then binds, an
   * assignment visits the right side, checks the sink, then updates the taint or visits the left side. Recursion would make the
   * depth of the file a limit of the analysis: minified code folds thousands of statements into one comma expression (the glyph
   * tables of pdf.js are 4 300 levels deep), and an analysis that gives up on a file is a blind spot.
   * @param {ts.Node} root
   */
  const walk = (root) => {
    /** @type {(ts.Node | (() => void))[]} */
    const stack = [root];
    /** @param {ts.Node} node */
    const pushChildren = (node) => {
      /** @type {ts.Node[]} */
      const children = [];
      ts.forEachChild(node, (child) => {
        children.push(child);
      });
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i];
        if (child !== undefined) stack.push(child);
      }
    };
    while (stack.length > 0) {
      const item = stack.pop();
      if (item === undefined) break;
      if (typeof item === 'function') {
        item();
        continue;
      }
      const node = item;
      if (ts.isFunctionLike(node)) {
        /** @type {Scope} */
        const scope = { taint: new Map(), shadow: new Set() };
        for (const parameter of node.parameters) {
          /** @param {ts.BindingName} name */
          const names = (name) => {
            if (ts.isIdentifier(name)) scope.shadow.add(name.text);
            else for (const element of name.elements) if (!ts.isOmittedExpression(element)) names(element.name);
          };
          names(parameter.name);
        }
        scopes.push(scope);
        stack.push(() => {
          scopes.pop();
        });
        pushChildren(node);
        continue;
      }
      if (ts.isVariableDeclaration(node)) {
        const { initializer } = node;
        stack.push(() => {
          bind(node.name, initializer);
        });
        if (initializer !== undefined) stack.push(initializer);
        continue;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const { left } = node;
        if (ts.isIdentifier(left)) {
          stack.push(() => {
            checkAssignment(node);
            assign(left.text, taintOf(node.right));
          });
        } else {
          stack.push(left, () => {
            checkAssignment(node);
          });
        }
        stack.push(node.right);
        continue;
      }
      if (ts.isCallExpression(node)) checkCall(node);
      else if (ts.isNewExpression(node)) checkNew(node);
      pushChildren(node);
    }
  };

  walk(sf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Source maps
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Sources of a source map that are not under `src/`. A source is under `src/` when, after resolving it against
 * `sourceRoot` and dropping the leading `../` that climb out of dist/, its path starts with `src/`.
 * @param {unknown} map parsed source map
 * @returns {string[]} offending sources as written in the map
 */
export function sourcesOutsideSrc(map) {
  if (typeof map !== 'object' || map === null) return [];
  const { sources, sourceRoot } = /** @type {{ sources?: unknown, sourceRoot?: unknown }} */ (map);
  if (!Array.isArray(sources)) return [];
  const root = typeof sourceRoot === 'string' ? sourceRoot : '';
  /** @type {string[]} */
  const bad = [];
  for (const source of sources) {
    if (typeof source !== 'string') {
      bad.push(String(source));
      continue;
    }
    let value = `${root === '' || root.endsWith('/') ? root : `${root}/`}${source}`;
    value = value.replace(/^webpack:\/\/[^/]*\//, '').replace(/[?#].*$/, '');
    const absolute = /^(?:[a-z][a-z0-9+.-]*:|\/|\\|[A-Za-z]:)/i.test(value);
    const normal = path.posix.normalize(value.replaceAll('\\', '/')).replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '');
    if (absolute || !normal.startsWith('src/')) bad.push(source);
  }
  return bad;
}

const INLINE_MAP = /sourceMappingURL=data:application\/json(?:;charset=[\w-]+)?;base64,([A-Za-z0-9+/=]+)/g;

// ---------------------------------------------------------------------------------------------------------------------
// Configured keys and allow-list
// ---------------------------------------------------------------------------------------------------------------------

/** Names whose values count as secrets in a config file. */
const SECRET_NAME = /(?:secret|password|passwd|token|key)$/i;

/**
 * Values of the secret-named entries of a YAML or `.env` text (the fixtures that hold the test keys). A line scanner, not
 * a YAML parser: `name: value`, `name=value`, `- name: value` and inline maps `{a: b, c: d}`. Placeholders, `${VAR}`
 * interpolations, `$VAR`, flow/anchor syntax and values shorter than MIN_KEY_LENGTH are dropped (counted in `ignored`).
 * @param {string} text
 * @returns {{ keys: string[], ignored: number }}
 */
export function extractConfigSecrets(text) {
  /** @type {Set<string>} */
  const keys = new Set();
  let ignored = 0;
  /** @param {string} name @param {string} raw */
  const consider = (name, raw) => {
    if (!SECRET_NAME.test(name) || /(?:_file|_url|_path)$/i.test(name)) return;
    let value = raw.replace(/\s+#.*$/, '').trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted !== null) value = quoted[2] ?? '';
    if (value === '' || /^[$<[{|>&*!]/.test(value) || value.includes('${') || /^(?:true|false|null|~)$/i.test(value) || PLACEHOLDER.test(value)) return;
    if (value.length < MIN_KEY_LENGTH) {
      ignored += 1;
      return;
    }
    keys.add(value);
  };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const entry = /^(?:export\s+)?(?:-\s+)?([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/.exec(trimmed);
    if (entry !== null) consider(entry[1] ?? '', entry[2] ?? '');
    const flow = /\{([^{}]*)\}/.exec(trimmed);
    if (flow !== null) {
      for (const pair of (flow[1] ?? '').split(',')) {
        const m = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.+?)\s*$/.exec(pair);
        if (m !== null) consider(m[1] ?? '', m[2] ?? '');
      }
    }
  }
  return { keys: [...keys], ignored };
}

/**
 * Parse an allow-list: `<rule> <fingerprint>  # reason, owner, date` per line. The reason is mandatory.
 * @param {string} text
 * @returns {Set<string>} entries as `<rule> <fingerprint>`
 */
export function parseAllowlist(text) {
  /** @type {Set<string>} */
  const entries = new Set();
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(?:#|$)/.test(line)) return;
    const hash = line.indexOf('#');
    const head = (hash === -1 ? line : line.slice(0, hash)).trim().split(/\s+/);
    const reason = hash === -1 ? '' : line.slice(hash + 1).trim();
    const [rule, fingerprint, ...extra] = head;
    const where = `allow-list line ${String(index + 1)}`;
    if (rule === undefined || !(rule in RULES)) throw new Error(`${where}: unknown rule "${rule ?? ''}"`);
    if (fingerprint === undefined || !/^[0-9a-f]{16}$/.test(fingerprint) || extra.length > 0) throw new Error(`${where}: expected "<rule> <16-hex fingerprint>  # reason"`);
    if (reason === '') throw new Error(`${where}: the trailing "# reason, owner, date" comment is mandatory`);
    entries.add(`${rule} ${fingerprint}`);
  });
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @typedef {object} Source
 * @property {number} size
 * @property {(start: number, length: number) => Promise<Buffer>} read
 */

/** @param {Buffer} buffer @returns {Source} */
const memorySource = (buffer) => ({ size: buffer.length, read: (start, length) => Promise.resolve(buffer.subarray(start, start + length)) });

/** @param {string} file @param {number} size @returns {Source} */
const fileSource = (file, size) => ({
  size,
  read: async (start, length) => {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(length, Math.max(0, size - start)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
});

/** @param {string} logical @param {Buffer} head @returns {'text' | 'binary'} */
function classify(logical, head) {
  const ext = path.posix.extname(logical).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (BINARY_EXTENSIONS.has(ext)) return 'binary';
  return head.includes(0) ? 'binary' : 'text';
}

/** @param {string} root @returns {Promise<{ files: Map<string, string>, links: string[] }>} posix relative path -> absolute path */
async function walk(root) {
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {string[]} */
  const links = [];
  /** @param {string} dir */
  const visit = async (dir) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (entry.isSymbolicLink()) links.push(rel);
      else if (entry.isDirectory()) await visit(abs);
      else if (entry.isFile()) files.set(rel, abs);
    }
  };
  await visit(root);
  return { files, links };
}

/**
 * Scan a directory (the build output).
 * @param {string} root
 * @param {ScanOptions} [options]
 * @returns {Promise<ScanResult>}
 */
export async function scanDirectory(root, options = {}) {
  const keys = (options.keys ?? []).filter((key) => key.length >= MIN_KEY_LENGTH);
  const allow = options.allow ?? new Set();
  const maxTextBytes = options.maxTextBytes ?? DEFAULTS.maxTextBytes;
  const windowBytes = options.windowBytes ?? DEFAULTS.windowBytes;
  const overlapBytes = options.overlapBytes ?? DEFAULTS.overlapBytes;
  const maxDecompressedBytes = options.maxDecompressedBytes ?? DEFAULTS.maxDecompressedBytes;
  const forms = keys.flatMap((key, index) => keyForms(key, index));
  const formBuffers = forms.map((form) => Buffer.from(form.text, 'utf8'));
  /** @type {Set<string>} allow-list entries that matched a finding */
  const usedAllow = new Set();

  /** @type {Finding[]} */
  const findings = [];
  /** @type {Finding[]} */
  const allowed = [];
  /** @type {{ file: string, reason: string }[]} */
  const skipped = [];
  const counts = { files: 0, text: 0, binary: 0, decompressed: 0 };

  /**
   * @param {RuleId} rule @param {string} file @param {string} message
   * @param {string | null} subject text the fingerprint is computed from (null: the path)
   * @param {number | null} offset
   */
  const add = (rule, file, message, subject, offset) => {
    const fingerprint = digest(`${rule}\0${normalizeAssetName(file)}\0${subject ?? ''}`);
    /** @type {Finding} */
    const finding = { rule, file, message, fingerprint, offset };
    const entry = `${rule} ${fingerprint}`;
    if (allow.has(entry)) usedAllow.add(entry);
    (allow.has(entry) ? allowed : findings).push(finding);
  };

  /**
   * Windowed scan: keys and PEM blocks in binary files, every regex rule in oversize text. Windows overlap so that a
   * match straddling a boundary is seen whole; a match inside the overlap is reported once (deduplicated by offset).
   * @param {Source} source @param {string} file @param {boolean} allRules
   */
  const scanWindows = async (source, file, allRules) => {
    /** @type {Set<string>} */
    const seen = new Set();
    const step = Math.max(1, windowBytes - overlapBytes);
    for (let start = 0; ; start += step) {
      const buffer = await source.read(start, windowBytes);
      /** @type {{ rule: RuleId, message: string, key: string, offset: number }[]} */
      const hits = regexFindings(buffer.toString('latin1'), []).filter((hit) => allRules || hit.rule === 'private-key');
      formBuffers.forEach((formBuffer, i) => {
        const form = forms[i];
        if (form === undefined) return;
        for (let at = buffer.indexOf(formBuffer); at !== -1; at = buffer.indexOf(formBuffer, at + formBuffer.length)) {
          hits.push({ rule: 'test-key', message: keyMessage(form), key: form.text, offset: at });
        }
      });
      for (const hit of hits) {
        const absolute = start + hit.offset;
        const id = `${hit.rule}:${hit.key}:${String(absolute)}`;
        if (seen.has(id)) continue;
        seen.add(id);
        add(hit.rule, file, hit.message, hit.key, absolute);
      }
      if (start + windowBytes >= source.size) break;
    }
  };

  /**
   * Structural and regex rules on a text file held in memory.
   * @param {string} text @param {string} file path shown in findings @param {string} logical path the content stands for (`x.js` for `x.js.br`)
   */
  const scanText = (text, file, logical) => {
    for (const hit of regexFindings(text, forms)) add(hit.rule, file, hit.message, hit.key, hit.offset);
    const ext = path.posix.extname(logical).toLowerCase();
    if (ext === '.html' || ext === '.htm') for (const hit of htmlFindings(text)) add(hit.rule, file, hit.message, hit.key, hit.offset);
    if (ext === '.map') {
      /** @type {unknown} */
      let map;
      try {
        map = JSON.parse(text);
      } catch {
        add('sourcemap-invalid', file, 'not a JSON document', null, null);
        return;
      }
      for (const source of sourcesOutsideSrc(map)) add('sourcemap-outside-src', file, `source map lists "${source}", which is not under src/`, source, null);
    }
    if (SCRIPT_EXTENSIONS.has(ext)) {
      for (const m of text.matchAll(INLINE_MAP)) {
        try {
          const map = JSON.parse(Buffer.from(m[1] ?? '', 'base64').toString('utf8'));
          for (const source of sourcesOutsideSrc(map)) add('sourcemap-outside-src', file, `inline source map lists "${source}", which is not under src/`, source, m.index);
        } catch {
          add('sourcemap-invalid', file, 'inline source map is not valid base64 JSON', null, m.index);
        }
      }
      try {
        for (const hit of analyzeClavisFlow(text, file)) add('clavis-sink', file, hit.message, `${hit.message}@${String(hit.offset)}`, hit.offset);
      } catch (error) {
        add('analysis-incomplete', file, `clavis analysis failed: ${error instanceof Error ? error.message : 'unknown error'}`, null, null);
      }
    }
  };

  /** @param {Source} source @param {string} logical @param {string} displayed @param {Buffer | undefined} whole */
  const scanOne = async (source, logical, displayed, whole) => {
    const head = whole === undefined ? await source.read(0, 8192) : whole.subarray(0, 8192);
    const kind = classify(logical, head);
    counts[kind] += 1;
    if (kind === 'binary') {
      await scanWindows(source, displayed, false);
    } else if (source.size > maxTextBytes) {
      add('oversize-text', displayed, `text file of ${String(Math.round(source.size / MIB))} MiB exceeds ${String(Math.round(maxTextBytes / MIB))} MiB: scanned in windows without the structural rules`, null, null);
      await scanWindows(source, displayed, true);
    } else {
      const buffer = whole ?? (await source.read(0, source.size));
      scanText(buffer.toString('utf8'), displayed, logical);
    }
  };

  const { files, links } = await walk(root);
  for (const link of links) skipped.push({ file: link, reason: 'symbolic link (never followed)' });

  for (const [rel, abs] of files) {
    counts.files += 1;
    const info = await lstat(abs);
    const compressed = rel.endsWith('.br') ? 'br' : rel.endsWith('.gz') ? 'gz' : null;
    if (compressed === null) {
      await scanOne(fileSource(abs, info.size), rel, rel, undefined);
      continue;
    }
    let logical = rel.slice(0, -3);
    /** @type {Buffer} */
    let plain;
    try {
      if (info.size > maxDecompressedBytes) throw new Error('compressed file exceeds the limit');
      plain = await readFile(abs);
      let layer = compressed;
      // `x.js.gz.br` and friends: peel every layer, up to a fixed depth, and refuse what is still compressed after that
      for (let depth = 0; ; depth += 1) {
        plain = layer === 'br' ? brotliDecompressSync(plain, { maxOutputLength: maxDecompressedBytes }) : gunzipSync(plain, { maxOutputLength: maxDecompressedBytes });
        const next = logical.endsWith('.br') ? 'br' : logical.endsWith('.gz') ? 'gz' : null;
        if (next === null) break;
        if (depth >= 3) throw new Error('more than four nested compression layers');
        layer = next;
        logical = logical.slice(0, -3);
      }
    } catch (error) {
      add('precompressed-unreadable', rel, `cannot decompress (${error instanceof Error ? error.message : 'error'}): not scanned, so not accepted`, null, null);
      continue;
    }
    counts.decompressed += 1;
    const sibling = files.get(logical);
    if (sibling !== undefined) {
      const siblingInfo = await lstat(sibling);
      const same = siblingInfo.size === plain.length && plain.equals(await readFile(sibling));
      if (same) {
        skipped.push({ file: rel, reason: `identical to ${logical} (scanned once)` });
        continue;
      }
      add('precompressed-mismatch', rel, `decompresses to different bytes than ${logical}; both are scanned`, null, null);
    }
    await scanOne(memorySource(plain), logical, rel, plain);
  }

  const unusedAllow = [...allow].filter((entry) => !usedAllow.has(entry)).sort();
  return { findings, allowed, skipped, unusedAllow, counts };
}

// ---------------------------------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------------------------------

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Run the command line. Returns the exit status; never calls process.exit.
 * @param {readonly string[]} argv
 * @param {Record<string, string | undefined>} env
 * @param {{ out: (line: string) => void, err: (line: string) => void }} io
 * @returns {Promise<number>}
 */
export async function run(argv, env, io) {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        key: { type: 'string', multiple: true },
        'keys-file': { type: 'string', multiple: true },
        'keys-from-config': { type: 'string', multiple: true },
        allow: { type: 'string' },
        'max-text-mib': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
    if (positionals.length !== 1 || positionals[0] === undefined) {
      io.err('usage: bundle-secret-scan.mjs <directory> [--key V] [--keys-file F] [--keys-from-config F] [--allow F] [--max-text-mib N] [--json]');
      return 2;
    }
    const root = path.resolve(positionals[0]);
    const rootInfo = await lstat(root).catch(() => null);
    if (rootInfo === null || !rootInfo.isDirectory()) {
      io.err(`${root}: not a directory (build first)`);
      return 2;
    }

    /** @type {string[]} */
    const keys = [];
    /** @param {string} value @param {string} origin */
    const addKey = (value, origin) => {
      if (value.length < MIN_KEY_LENGTH) throw new Error(`${origin}: a test key shorter than ${String(MIN_KEY_LENGTH)} characters would match unrelated text`);
      keys.push(value);
    };
    for (const key of values.key ?? []) addKey(key, '--key');
    for (const key of (env['AEDES_SCAN_TEST_KEYS'] ?? '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean)) addKey(key, 'AEDES_SCAN_TEST_KEYS');
    const keyFiles = [...(values['keys-file'] ?? []), ...(env['AEDES_SCAN_TEST_KEYS_FILE'] ? [env['AEDES_SCAN_TEST_KEYS_FILE']] : [])];
    for (const file of keyFiles) {
      for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
        const value = line.trim();
        if (value !== '' && !value.startsWith('#')) addKey(value, file);
      }
    }
    let ignored = 0;
    for (const file of values['keys-from-config'] ?? []) {
      const extracted = extractConfigSecrets(await readFile(file, 'utf8'));
      keys.push(...extracted.keys);
      ignored += extracted.ignored;
    }

    const allowFile = values.allow ?? path.join(SCRIPT_DIR, 'bundle-secret-scan.allow');
    const allowText = await readFile(allowFile, 'utf8').catch((error) => {
      if (values.allow === undefined && error?.code === 'ENOENT') return '';
      throw error;
    });
    const allow = parseAllowlist(allowText);

    const maxTextMib = values['max-text-mib'] === undefined ? DEFAULTS.maxTextBytes / MIB : Number(values['max-text-mib']);
    if (!Number.isFinite(maxTextMib) || maxTextMib <= 0) throw new Error('--max-text-mib must be a positive number');

    const result = await scanDirectory(root, { keys: [...new Set(keys)], allow, maxTextBytes: maxTextMib * MIB });
    if (result.counts.files === 0) {
      io.err(`${root}: no file to scan (an empty build is an error, not a pass)`);
      return 2;
    }

    if (values.json) {
      io.out(JSON.stringify({ ...result, keys: new Set(keys).size }, null, 2));
    } else {
      for (const f of result.findings) io.err(`${f.file}${f.offset === null ? '' : `:${String(f.offset)}`}  [${f.rule}] ${f.message}  (fingerprint ${f.fingerprint})`);
      const identical = result.skipped.filter((s) => s.reason.startsWith('identical to '));
      for (const s of result.skipped) if (!identical.includes(s)) io.out(`skipped ${s.file}: ${s.reason}`);
      if (identical.length > 0) io.out(`${String(identical.length)} precompressed file(s) identical to their plain sibling: scanned once, as the plain file`);
      io.out(
        `bundle-secret-scan: ${String(result.counts.files)} files (${String(result.counts.text)} text, ${String(result.counts.binary)} binary, ` +
          `${String(result.counts.decompressed)} precompressed decompressed), ${String(new Set(keys).size)} configured test keys` +
          `${ignored > 0 ? ` (${String(ignored)} config values ignored: placeholder or shorter than ${String(MIN_KEY_LENGTH)} chars)` : ''}, ` +
          `${String(result.allowed.length)} allow-listed, ${String(result.unusedAllow.length)} stale allow-list entr${result.unusedAllow.length === 1 ? 'y' : 'ies'}, ${String(result.findings.length)} finding(s)`,
      );
    }
    for (const entry of result.unusedAllow) io.err(`allow-list entry "${entry}" suppresses nothing: remove it (an exception must not outlive the finding it excuses)`);
    return result.findings.length === 0 && result.unusedAllow.length === 0 ? 0 : 1;
  } catch (error) {
    io.err(`bundle-secret-scan: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  run(process.argv.slice(2), process.env, {
    out: (line) => {
      console.log(line);
    },
    err: (line) => {
      console.error(line);
    },
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 2;
    },
  );
}
