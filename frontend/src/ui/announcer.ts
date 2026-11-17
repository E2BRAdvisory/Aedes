/**
 * Screen-reader announcer: plain TypeScript, no React. Any layer calls `announce("Marco joined")`; `<LiveAnnouncer>`
 * renders the two live regions (polite and assertive) that make assistive technology speak it.
 */
export type Politeness = 'polite' | 'assertive';

export interface Announcement {
  readonly message: string;
  /** Increments on every announcement: repeating the same text still changes the DOM and is spoken again. */
  readonly sequence: number;
}

export interface AnnouncerState {
  readonly polite: Announcement;
  readonly assertive: Announcement;
}

export interface Announcer {
  /** `polite` (default) waits for the reader to finish; `assertive` interrupts (errors, being removed from the room). */
  announce(message: string, politeness?: Politeness): void;
  clear(): void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => AnnouncerState;
}

const EMPTY: Announcement = { message: '', sequence: 0 };

export function createAnnouncer(): Announcer {
  let state: AnnouncerState = { polite: EMPTY, assertive: EMPTY };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    announce(message, politeness = 'polite') {
      const previous = state[politeness];
      state = { ...state, [politeness]: { message, sequence: previous.sequence + 1 } };
      emit();
    },
    clear() {
      state = { polite: { ...EMPTY, sequence: state.polite.sequence + 1 }, assertive: { ...EMPTY, sequence: state.assertive.sequence + 1 } };
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
  };
}

/** Application-wide announcer: the one `<LiveAnnouncer>` renders by default. */
export const announcer: Announcer = createAnnouncer();

/** Shorthand for `announcer.announce`. */
export function announce(message: string, politeness: Politeness = 'polite'): void {
  announcer.announce(message, politeness);
}
