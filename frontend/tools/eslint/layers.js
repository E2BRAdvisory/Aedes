// @ts-check
/**
 * Import-layer rules of docs/architecture/01-SYSTEM-ARCHITECTURE.md section 2.6, expressed as ESLint config objects
 * (`@typescript-eslint/no-restricted-imports` is the type-aware flavour of core `no-restricted-imports`).
 *
 *   core/*      may import core/*, protocol.gen.ts, non-UI libraries; never react, zustand, store, features, ui, i18n
 *   store/*     may import core/events, core TYPES, protocol.gen.ts; never features, ui; no RTCPeerConnection instances
 *   features/*  may import store, ui, i18n, app/services, protocol.gen.ts; never core/webrtc/PeerSession, RTCPeerConnection
 *   ui/*        primitives: never store, core
 *   embed/*     separate entry points: never app code (protocol.gen.ts types are allowed)
 *
 * HOW COMPONENTS REACH core (read this before writing a feature or a route): features/*, app/routes/* and every
 * other component file under src/app/ (App.tsx, router, ...) do NOT import values from `core/**`. They read the
 * Zustand stores and call the command facades exported by `src/app/services.ts`, the only file of src/app/ that may
 * import and instantiate core (it is exempt from these rules). Two exceptions, both allowed by 01 section 2.6:
 *   - `core/signaling/protocol.gen.ts` (generated contract: types AND values such as the shared room-id regex used by
 *     app/routes/Join) is importable from every layer;
 *   - `import type` from core stays allowed (no runtime coupling), except PeerSession and core barrels.
 * The table is ambiguous about core helpers that are not PeerSession; the closed "may import" list wins, so they are
 * rejected too. Test files under src/app/ are exempt (they wire services against core on purpose).
 *
 * Browser primitives (RTCPeerConnection, WebSocket, new MediaStream, getUserMedia, ...) are banned everywhere outside
 * core and src/app/services.ts.
 *
 * Limits of glob-based import rules: a specifier is matched as written, so `./ui` (a module of core itself) is not a
 * layer import (`!./**` exempts same-directory specifiers) and a barrel such as `../core/webrtc` is covered by naming
 * the directory. `core/*` directories added later are covered by `**\/core/*\/**`; only `core/events` (store) and
 * `core/signaling/protocol.gen` are carved out. A bare `../core/signaling` barrel stays forbidden (own pattern).
 */

const RULE = '@typescript-eslint/no-restricted-imports';

const LIBS_MESSAGE = 'core/* is plain TypeScript: no React, Zustand or i18n libraries (01 section 2.6).';
const UI_LIBRARY_PATHS = ['react', 'react-dom', 'zustand', 'react-markdown', 'i18next', 'react-i18next'].map((name) => ({ name, message: LIBS_MESSAGE }));
const UI_LIBRARY_PATTERNS = ['react/*', 'react-dom/*', 'zustand/*', 'rehype-*', 'remark-*'];

/**
 * Selector regexes cannot contain "/" (esquery), hence the boundary classes. A layer name counts only as a whole path
 * segment of an escaping (`../`) specifier: `./app-config` and `./ui` stay legal inside core.
 */
const ESCAPING = '^[.][.].*(^|[^a-z0-9-])';
const AFTER = '($|[^a-z0-9-])';
const CORE_DYNAMIC_IMPORT = {
  selector: `ImportExpression[source.value=/${ESCAPING}(store|features|ui|i18n|app|embed)${AFTER}|^(react|react-dom|zustand|i18next|react-i18next)($|[^a-z0-9-])/]`,
  message: 'core/* must not dynamically import React, Zustand, i18n or application layers (01 section 2.6).',
};
const COMPONENT_DYNAMIC_IMPORT = {
  selector: `ImportExpression[source.value=/PeerSession|${ESCAPING}core${AFTER}/]`,
  message: 'features/* and routes go through app/services.ts: no dynamic import of core/* or PeerSession (01 section 2.6).',
};

/** Browser primitives that only src/core may touch (CLAUDE.md: components never touch RTCPeerConnection, MediaStream, WebSocket). */
const FORBIDDEN_GLOBALS = [
  { name: 'RTCPeerConnection', message: 'Only src/core/webrtc owns RTCPeerConnection; call a service facade instead.' },
  { name: 'WebSocket', message: 'Only src/core/signaling owns the WebSocket; call a service facade instead.' },
];
const FORBIDDEN_PROPERTIES = ['window', 'globalThis', 'self'].flatMap((object) =>
  ['RTCPeerConnection', 'WebSocket'].map((property) => ({ object, property, message: `Only src/core owns ${property}; call a service facade instead.` })),
);
const MEDIA_SYNTAX = [
  { selector: "NewExpression[callee.name='MediaStream']", message: 'Only src/core/media builds MediaStream objects; store and components hold references.' },
  { selector: 'MemberExpression[property.name="mediaDevices"]', message: 'navigator.mediaDevices belongs to src/core/media; call a service facade instead.' },
  { selector: 'CallExpression[callee.property.name=/^(getUserMedia|getDisplayMedia|enumerateDevices)$/]', message: 'Media capture belongs to src/core/media; call a service facade instead.' },
];

/** @param {string[]} names @param {string} message */
const segments = (names, message) => ({ group: [...names.flatMap((n) => [`**/${n}`, `**/${n}/**`]), '!./**'], message });

/** The signaling barrel itself (`../core/signaling`, `../core/signaling/index`), not protocol.gen. */
const BARREL_SIGNALING = '(^|/)core/signaling(/index)?$';

/**
 * Value imports of anything under core are forbidden for components; type-only imports stay allowed, except for
 * PeerSession and for core barrels (a barrel could re-export it). typescript-eslint skips a type import when ANY matching
 * pattern allows type imports, hence PeerSession is carved out of the allowing group with explicit negations (the parent
 * directory is re-included first: gitignore semantics cannot re-include a file under an excluded directory).
 */
const CORE_VALUE_IMPORTS = {
  group: ['**/core/*/**', '!**/core/webrtc', '!**/core/webrtc/PeerSession', '!**/core/webrtc/PeerSession.*', '!**/core/signaling', '!**/core/signaling/protocol.gen'],
  allowTypeImports: true,
  message: 'features/* and routes go through app/services.ts: no value imports from core/* (01 section 2.6).',
};
const PEER_SESSION = {
  group: ['**/core/webrtc/PeerSession', '**/core/webrtc/PeerSession.*'],
  message: 'features/* must go through app/services.ts command facades: never PeerSession (01 section 2.6).',
};
const CORE_BARRELS = {
  // regex, not globs: `**/core/*` would also swallow everything below a matched directory, protocol.gen included.
  // Anchored to relative specifiers so that npm packages ending in /core (@tiptap/core, @dnd-kit/core) stay importable.
  regex: '^\\.{1,2}/(?:.*/)?core(?:/[^/]+)?$',
  message: 'features/* must go through app/services.ts command facades: never a core barrel (01 section 2.6).',
};

/**
 * Restrictions shared by every layer that is not core: no browser media/transport primitives.
 * @type {import('eslint').Linter.RulesRecord}
 */
const noPrimitives = {
  'no-restricted-globals': ['error', ...FORBIDDEN_GLOBALS],
  'no-restricted-properties': ['error', ...FORBIDDEN_PROPERTIES],
  'no-restricted-syntax': ['error', ...MEDIA_SYNTAX],
};

/** @type {import('eslint').Linter.Config[]} */
export const layerConfigs = [
  {
    name: 'aedes/layers/core',
    files: ['src/core/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', CORE_DYNAMIC_IMPORT],
      [RULE]: [
        'error',
        {
          paths: UI_LIBRARY_PATHS,
          patterns: [
            { group: UI_LIBRARY_PATTERNS, message: LIBS_MESSAGE },
            segments(['store', 'features', 'ui', 'i18n', 'app', 'embed'], 'core/* must not import application layers (01 section 2.6).'),
          ],
        },
      ],
    },
  },
  {
    name: 'aedes/layers/store',
    files: ['src/store/**/*.{ts,tsx}'],
    rules: {
      ...noPrimitives,
      [RULE]: [
        'error',
        {
          patterns: [
            segments(['features', 'ui', 'app', 'embed'], 'store/* must not import features, ui or app code (01 section 2.6).'),
            {
              // `core/*` + `core/*/**` (not `core/**`): gitignore semantics cannot re-include a file under an excluded
              // directory, so the directories are carved out explicitly after excluding them.
              group: ['**/core/*', '**/core/*/**', '!**/core/events', '!**/core/events/**', '!**/core/signaling', '!**/core/signaling/protocol.gen'],
              allowTypeImports: true,
              message: 'store/* may only import core/events and core types (use `import type`).',
            },
            // `!**/core/signaling` above only exists so that protocol.gen can be re-included; the barrel itself is not allowed
            { regex: BARREL_SIGNALING, allowTypeImports: true, message: 'store/* may import core/signaling/protocol.gen only, not the signaling barrel.' },
          ],
        },
      ],
    },
  },
  {
    name: 'aedes/layers/features-and-app',
    files: ['src/features/**/*.{ts,tsx}', 'src/app/**/*.{ts,tsx}'],
    ignores: ['src/app/services.ts', 'src/app/**/*.test.{ts,tsx}'],
    rules: {
      ...noPrimitives,
      'no-restricted-syntax': ['error', ...MEDIA_SYNTAX, COMPONENT_DYNAMIC_IMPORT],
      [RULE]: ['error', { patterns: [PEER_SESSION, CORE_BARRELS, CORE_VALUE_IMPORTS, segments(['embed'], 'features/* must not import the embed entry points.')] }],
    },
  },
  {
    name: 'aedes/layers/ui',
    files: ['src/ui/**/*.{ts,tsx}'],
    rules: {
      ...noPrimitives,
      [RULE]: [
        'error',
        { patterns: [segments(['store', 'core', 'features', 'app', 'embed'], 'ui/* primitives are dumb: no store, core, features or app imports (01 section 2.6).')] },
      ],
    },
  },
  {
    name: 'aedes/layers/embed',
    files: ['src/embed/**/*.{ts,tsx}'],
    rules: {
      [RULE]: [
        'error',
        {
          paths: [{ name: 'react', message: 'embed/* is bundled as a separate entry point without React.' }],
          patterns: [
            { group: ['react/*', 'react-dom', 'react-dom/*', 'zustand', 'zustand/*'], message: 'embed/* is bundled as a separate entry point without React or Zustand.' },
            segments(['store', 'features', 'ui', 'app', 'i18n'], 'embed/* must not import app code.'),
            {
              group: ['**/core/*', '**/core/*/**', '!**/core/signaling', '!**/core/signaling/protocol.gen'],
              allowTypeImports: true,
              message: 'embed/* may only import protocol.gen.ts types.',
            },
            { regex: BARREL_SIGNALING, allowTypeImports: true, message: 'embed/* may import core/signaling/protocol.gen only, not the signaling barrel.' },
          ],
        },
      ],
    },
  },
];
