import { describe, expect, it } from 'vitest';

import { lintText, ruleIds } from './lintText';

const IMPORTS = '@typescript-eslint/no-restricted-imports';
const GLOBALS = 'no-restricted-globals';
const PROPERTIES = 'no-restricted-properties';
const SYNTAX = 'no-restricted-syntax';

const lint = async (code: string, file: string) => ruleIds(await lintText(code, file));

describe('import layers (01 section 2.6)', () => {
  describe('core/*', () => {
    const file = 'src/core/webrtc/PeerManager.ts';

    it.each([
      ['react', `import { useState } from 'react';\nexport const x = useState;`],
      ['react-dom subpath', `import { createRoot } from 'react-dom/client';\nexport const x = createRoot;`],
      ['zustand', `import { create } from 'zustand';\nexport const x = create;`],
      ['store', `import { useRoomStore } from '../../store/roomStore';\nexport const x = useRoomStore;`],
      ['features', `import { Limen } from '../../features/limen/Limen';\nexport const x = Limen;`],
      ['ui', `import { Button } from '../../ui/Button';\nexport const x = Button;`],
      ['i18n', `import { t } from '../../i18n/t';\nexport const x = t;`],
      ['app', `import { services } from '../../app/services';\nexport const x = services;`],
    ])('fails the lint when core imports %s', async (_label, code) => {
      expect(await lint(code, file)).toContain(IMPORTS);
    });

    it.each([
      ['store', `export const load = () => import('../../store/roomStore');`],
      ['react', `export const load = () => import('react');`],
    ])('fails the lint when core dynamically imports %s', async (_label, code) => {
      expect(await lint(code, file)).toContain('no-restricted-syntax');
    });

    it('allows dynamic imports of core modules and of packages that merely contain a layer name', async () => {
      const code = `export const a = () => import('./Other');\nexport const b = () => import('restore-point');\nexport const c = () => import('./app-config');\nexport const d = () => import('./ui');`;
      expect(await lint(code, file)).not.toContain('no-restricted-syntax');
    });

    it('does not mistake core-owned modules named like a layer for the layer', async () => {
      const code = `import { x } from './ui';\nimport { y } from './app-config';\nexport const z = [x, y];`;
      expect(await lint(code, file)).not.toContain(IMPORTS);
    });

    it('allows core/*, protocol.gen.ts and non-UI libraries', async () => {
      const code = [
        `import { EventBus } from '../events/EventBus';`,
        `import type { Envelope } from '../signaling/protocol.gen';`,
        `import { createHash } from 'node:crypto';`,
        `export const x = [EventBus, createHash];`,
        `export type E = Envelope;`,
      ].join('\n');
      expect(await lint(code, file)).not.toContain(IMPORTS);
    });
  });

  describe('store/*', () => {
    const file = 'src/store/roomStore.ts';

    it('forbids features and ui', async () => {
      expect(await lint(`import { Limen } from '../features/limen/Limen';\nexport const x = Limen;`, file)).toContain(IMPORTS);
      expect(await lint(`import { Button } from '../ui/Button';\nexport const x = Button;`, file)).toContain(IMPORTS);
    });

    it('allows core/events and type-only core imports, forbids core values', async () => {
      const ok = `import { EventBus } from '../core/events/EventBus';\nimport type { PeerManager } from '../core/webrtc/PeerManager';\nexport const x = [EventBus, null as PeerManager | null];`;
      expect(await lint(ok, file)).not.toContain(IMPORTS);
      expect(await lint(`import { PeerManager } from '../core/webrtc/PeerManager';\nexport const x = PeerManager;`, file)).toContain(IMPORTS);
    });

    it('forbids core barrels and core top-level modules, but allows the events and protocol.gen carve-outs', async () => {
      expect(await lint(`import { PeerManager } from '../core/webrtc';\nexport const x = PeerManager;`, file)).toContain(IMPORTS);
      expect(await lint(`import { thing } from '../core/index';\nexport const x = thing;`, file)).toContain(IMPORTS);
      expect(await lint(`import { EventBus } from '../core/events';\nexport const x = EventBus;`, file)).not.toContain(IMPORTS);
      expect(await lint(`import type { Envelope } from '../core/signaling/protocol.gen';\nexport type X = Envelope;`, file)).not.toContain(IMPORTS);
      expect(await lint(`import { SignalingClient } from '../core/signaling/SignalingClient';\nexport const x = SignalingClient;`, file)).toContain(IMPORTS);
    });

    it('allows the generated contract by value but not the signaling barrel', async () => {
      expect(await lint(`import { x } from '../core/signaling/protocol.gen';\nexport const y = x;`, file)).not.toContain(IMPORTS);
      expect(await lint(`import { SignalingClient } from '../core/signaling';\nexport const x = SignalingClient;`, file)).toContain(IMPORTS);
      expect(await lint(`import type { SignalingClient } from '../core/signaling';\nexport type X = SignalingClient;`, file)).not.toContain(IMPORTS);
    });

    it('forbids RTCPeerConnection instances and window/globalThis access to it', async () => {
      expect(await lint(`export const pc = new RTCPeerConnection();`, file)).toContain(GLOBALS);
      expect(await lint(`export const pc = new window.RTCPeerConnection();`, file)).toContain(PROPERTIES);
    });

    it('forbids building MediaStream objects but allows holding references', async () => {
      expect(await lint(`export const s = new MediaStream();`, file)).toContain(SYNTAX);
      expect(await lint(`export let current: MediaStream | null = null;`, file)).not.toContain(SYNTAX);
    });
  });

  describe('features/*', () => {
    const file = 'src/features/spatium/Spatium.tsx';

    it.each([
      ['PeerSession', `import { PeerSession } from '../../core/webrtc/PeerSession';\nexport const x = PeerSession;`],
      ['PeerSession type', `import type { PeerSession } from '../../core/webrtc/PeerSession';\nexport type X = PeerSession;`],
    ])('forbids %s', async (_label, code) => {
      expect(await lint(code, file)).toContain(IMPORTS);
    });

    it('forbids RTCPeerConnection and WebSocket, also through window/globalThis', async () => {
      expect(await lint(`export const pc = new RTCPeerConnection();`, file)).toContain(GLOBALS);
      expect(await lint(`export const ws = new WebSocket('wss://x');`, file)).toContain(GLOBALS);
      expect(await lint(`export const ws = new window.WebSocket('wss://x');`, file)).toContain(PROPERTIES);
      expect(await lint(`export const pc = new globalThis.RTCPeerConnection();`, file)).toContain(PROPERTIES);
    });

    it('forbids media capture and MediaStream construction, but allows MediaStream as a type', async () => {
      expect(await lint(`export const s = () => navigator.mediaDevices.getUserMedia({ audio: true });`, file)).toContain(SYNTAX);
      expect(await lint(`export const s = new MediaStream();`, file)).toContain(SYNTAX);
      expect(await lint(`export const s = (m: MediaStream) => m.getTracks().length;`, file)).not.toContain(SYNTAX);
    });

    it('forbids value imports from core (use app/services), allows type-only imports', async () => {
      expect(await lint(`import { PeerManager } from '../../core/webrtc/PeerManager';\nexport const x = PeerManager;`, file)).toContain(IMPORTS);
      expect(await lint(`import { PeerManager } from '../../core/webrtc';\nexport const x = PeerManager;`, file)).toContain(IMPORTS);
      expect(await lint(`import type { PeerManager } from '../../core/webrtc/PeerManager';\nexport type X = PeerManager;`, file)).not.toContain(IMPORTS);
      expect(await lint(`export const load = () => import('../../core/webrtc/PeerSession');`, file)).toContain(SYNTAX);
    });

    it('allows value imports of the generated contract (shared room-id regex) but no other core module or barrel', async () => {
      const route = 'src/app/routes/Join.tsx';
      expect(await lint(`import { ROOM_ID_PATTERN } from '../../core/signaling/protocol.gen';\nexport const x = ROOM_ID_PATTERN;`, route)).not.toContain(IMPORTS);
      expect(await lint(`import { ROOM_ID_PATTERN } from '../../core/signaling/protocol.gen';\nexport const x = ROOM_ID_PATTERN;`, file)).not.toContain(IMPORTS);
      expect(await lint(`import { SignalingClient } from '../../core/signaling/SignalingClient';\nexport const x = SignalingClient;`, route)).toContain(IMPORTS);
      expect(await lint(`import { SignalingClient } from '../../core/signaling';\nexport const x = SignalingClient;`, route)).toContain(IMPORTS);
    });

    it('does not mistake npm packages ending in /core for a core barrel', async () => {
      expect(await lint(`import { Extension } from '@tiptap/core';\nexport const x = Extension;`, file)).not.toContain(IMPORTS);
      expect(await lint(`import { DndContext } from '@dnd-kit/core';\nexport const x = DndContext;`, 'src/app/routes/Room.tsx')).not.toContain(IMPORTS);
      expect(await lint(`import { x } from '../../core';\nexport const y = x;`, file)).toContain(IMPORTS);
      expect(await lint(`import { x } from '../../core/webrtc';\nexport const y = x;`, file)).toContain(IMPORTS);
    });

    it('applies the same restrictions to the rest of src/app (App, router), but not to services.ts or app tests', async () => {
      expect(await lint(`export const ws = new WebSocket('wss://x');`, 'src/app/App.tsx')).toContain(GLOBALS);
      expect(await lint(`export const pc = new window.RTCPeerConnection();`, 'src/app/router.tsx')).toContain(PROPERTIES);
      expect(await lint(`import { PeerManager } from '../core/webrtc/PeerManager';\nexport const x = PeerManager;`, 'src/app/router.tsx')).toContain(IMPORTS);

      const wiring = `import { PeerManager } from '../core/webrtc/PeerManager';\nexport const x = [PeerManager, new WebSocket('wss://x')];`;
      expect(await lint(wiring, 'src/app/services.ts')).not.toContain(IMPORTS);
      expect(await lint(wiring, 'src/app/services.ts')).not.toContain(GLOBALS);
      expect(await lint(wiring, 'src/app/roomFlow.test.ts')).not.toContain(IMPORTS);
    });

    it('applies the same restrictions to app/routes', async () => {
      const route = 'src/app/routes/Room.tsx';
      expect(await lint(`export const pc = new RTCPeerConnection();`, route)).toContain(GLOBALS);
      expect(await lint(`import { PeerSession } from '../../core/webrtc/PeerSession';\nexport const x = PeerSession;`, route)).toContain(IMPORTS);
      expect(await lint(`export const s = new MediaStream();`, route)).toContain(SYNTAX);
    });

    it('allows store, ui and services', async () => {
      const code = `import { useRoomStore } from '../../store/roomStore';\nimport { Button } from '../../ui/Button';\nimport { services } from '../../app/services';\nexport const x = [useRoomStore, Button, services];`;
      expect(await lint(code, file)).not.toContain(IMPORTS);
    });
  });

  describe('ui/* and embed/*', () => {
    it('keeps ui primitives free of RTCPeerConnection and media capture', async () => {
      expect(await lint(`export const pc = new RTCPeerConnection();`, 'src/ui/Button.tsx')).toContain(GLOBALS);
      expect(await lint(`export const s = () => navigator.mediaDevices.getUserMedia({});`, 'src/ui/Button.tsx')).toContain(SYNTAX);
    });

    it('keeps ui primitives free of store and core', async () => {
      expect(await lint(`import { useRoomStore } from '../store/roomStore';\nexport const x = useRoomStore;`, 'src/ui/Button.tsx')).toContain(IMPORTS);
      expect(await lint(`import { EventBus } from '../core/events/EventBus';\nexport const x = EventBus;`, 'src/ui/Button.tsx')).toContain(IMPORTS);
    });

    it('keeps embed entries free of app code and React', async () => {
      expect(await lint(`import { App } from '../app/App';\nexport const x = App;`, 'src/embed/widget.ts')).toContain(IMPORTS);
      expect(await lint(`import { useState } from 'react';\nexport const x = useState;`, 'src/embed/widget.ts')).toContain(IMPORTS);
      expect(await lint(`import type { Envelope } from '../core/signaling/protocol.gen';\nexport type X = Envelope;`, 'src/embed/bridge.ts')).not.toContain(IMPORTS);
      expect(await lint(`import { SignalingClient } from '../core/signaling';\nexport const x = SignalingClient;`, 'src/embed/bridge.ts')).toContain(IMPORTS);
    });
  });
});

describe('react/no-danger', () => {
  it('rejects dangerouslySetInnerHTML', async () => {
    const code = `export const A = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;`;
    expect(await lint(code, 'src/features/tabularium/Message.tsx')).toContain('react/no-danger');
  });

  it('accepts plain rendering', async () => {
    const code = `export const A = ({ text }: { text: string }) => <p>{text}</p>;`;
    expect(await lint(code, 'src/features/tabularium/Message.tsx')).not.toContain('react/no-danger');
  });
});
