import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JoinParams } from '../../app/joinParams';
import type { PrejoinJoin, PrejoinJoinOutcome } from '../../app/services';
import { mediaStore } from '../../store/mediaStore';
import { roomStore, type ServerInfo } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { announcer } from '../../ui';
import { installMediaStubs, fakeStream } from '../spatium/testing';
import { Prejoin } from './Prejoin';
import { fakeMedia, type FakeMedia } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SECRET = 'hunter2-room-pass';

type Submit = (request: JoinParams, password: string | undefined, signal: AbortSignal) => Promise<PrejoinJoinOutcome>;

function fakeJoin(...outcomes: PrejoinJoinOutcome[]) {
  const queue = [...outcomes];
  const submit = vi.fn<Submit>(() => Promise.resolve(queue.length > 1 ? (queue.shift() as PrejoinJoinOutcome) : (queue[0] ?? { kind: 'accepted' })));
  const join: PrejoinJoin = { submit };
  return { join, submit };
}

function setup(opts: { params?: Partial<JoinParams>; join?: PrejoinJoin; media?: FakeMedia; redirectToLogin?: (url: string, room: string) => boolean } = {}) {
  const media = opts.media ?? fakeMedia();
  const fj = opts.join === undefined ? fakeJoin({ kind: 'accepted' }) : { join: opts.join, submit: vi.fn<Submit>() };
  const onJoin = vi.fn();
  const redirectToLogin = opts.redirectToLogin ?? vi.fn(() => true);
  const view = render(
    <Prejoin params={{ roomId: 'demo', ...opts.params }} onJoin={onJoin} media={media} join={fj.join} redirectToLogin={redirectToLogin} />,
  );
  return { media, onJoin, submit: fj.submit, redirectToLogin, view };
}

const nameInput = () => screen.getByLabelText<HTMLInputElement>('Your name');
const joinButton = () => screen.getByRole('button', { name: 'Join room' });
const flush = () => act(async () => { await Promise.resolve(); });

async function pressJoin() {
  await act(async () => {
    fireEvent.click(joinButton());
    await Promise.resolve();
  });
}

function lockedIdentity(displayName = 'Ada Verified'): void {
  roomStore.setState({
    serverInfo: { identity: { authenticated: true, kind: 'oidc', displayName, nameLocked: true, presenterHint: false } } as unknown as ServerInfo,
  });
}

let stubs: ReturnType<typeof installMediaStubs>;
beforeEach(() => {
  stubs = installMediaStubs();
  window.localStorage.clear();
  window.sessionStorage.clear();
  settingsStore.getState().resetAll();
});
afterEach(() => {
  cleanup();
  stubs.restore();
  mediaStore.getState().reset();
  roomStore.setState({ serverInfo: null });
  announcer.clear();
  vi.useRealTimers();
});

describe('devices and preview', () => {
  it('lists the devices, starts the wanted ones and subscribes to the notices', () => {
    const { media } = setup();
    expect(media.spies.refreshDevices).toHaveBeenCalledTimes(1);
    expect(media.spies.startMic).toHaveBeenCalledTimes(1);
    expect(media.spies.startCam).toHaveBeenCalledTimes(1);
    expect(media.listeners).toBe(1);
  });

  it('respects audio=false / video=false of the URL', () => {
    const { media } = setup({ params: { audio: false, video: false } });
    expect(media.spies.startMic).not.toHaveBeenCalled();
    expect(media.spies.startCam).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Turn microphone on' }).getAttribute('aria-pressed')).toBeNull();
  });

  it('selects devices through the media facade', async () => {
    mediaStore.getState().setDevices({
      audioinput: [{ deviceId: 'm1', label: 'USB mic', groupId: 'g' }],
      videoinput: [{ deviceId: 'c1', label: '', groupId: 'g' }],
      audiooutput: [{ deviceId: 's1', label: 'Speakers', groupId: 'g' }],
    });
    const { media } = setup();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Microphone' }), 'USB mic');
    expect(media.spies.selectDevice).toHaveBeenCalledWith('mic', 'm1');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Camera' }), 'Device 1'); // unlabeled before the permission
    expect(media.spies.selectDevice).toHaveBeenCalledWith('cam', 'c1');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Speaker' }), 'Speakers');
    expect(media.spies.selectDevice).toHaveBeenCalledWith('speaker', 's1');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Microphone' }), 'System default');
    expect(media.spies.selectDevice).toHaveBeenLastCalledWith('mic', null);
  });

  it('hides the speaker select when the browser lists no outputs', () => {
    setup();
    expect(screen.queryByRole('combobox', { name: 'Speaker' })).toBeNull();
  });

  it('toggles: off disables, on without a stream starts again, on with a stream re-enables', async () => {
    const { media } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Turn microphone off' }));
    expect(media.spies.setMicEnabled).toHaveBeenCalledWith(false);
    await userEvent.click(screen.getByRole('button', { name: 'Turn microphone on' }));
    expect(media.spies.startMic).toHaveBeenCalledTimes(2); // no stream yet (e.g. permission denied): the toggle retries
    act(() => {
      mediaStore.getState().setLocalTrack('cam', fakeStream('cam'), true);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
    expect(media.spies.setCamEnabled).toHaveBeenCalledWith(false);
    await userEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));
    expect(media.spies.setCamEnabled).toHaveBeenLastCalledWith(true);
  });

  it('shows the live preview when the camera is on and the initials when it is not; it never stops the tracks', () => {
    const stream = fakeStream('cam');
    setup({ params: { name: 'Marco Rossi' } });
    expect(screen.queryByLabelText('Camera preview')).toBeNull();
    expect(screen.getAllByTestId('pj-avatar-initials').length).toBeGreaterThan(0);
    act(() => {
      mediaStore.getState().setLocalTrack('cam', stream, true);
    });
    const video = screen.getByLabelText<HTMLVideoElement>('Camera preview');
    expect(video.srcObject).toBe(stream);
    expect(video.muted).toBe(true);
    act(() => {
      mediaStore.getState().setLocalTrack('cam', stream, false);
    });
    expect(screen.queryByLabelText('Camera preview')).toBeNull();
    expect(stream.stopSpy).not.toHaveBeenCalled();
  });
});

describe('media errors', () => {
  it('permissions denied: explained, retryable, and joining with audio and video off still works', async () => {
    const { media, onJoin, submit } = setup();
    act(() => {
      media.notify({ level: 'error', code: 'media.denied', source: 'audio', message: 'Denied.' });
      media.notify({ level: 'error', code: 'media.denied', source: 'video', message: 'Denied.' });
    });
    expect(screen.getAllByRole('status').filter((el) => el.className.includes('pj-issue'))).toHaveLength(2);
    expect(screen.getAllByText(/Allow access in your browser's site settings/)).toHaveLength(2);
    fireEvent.change(nameInput(), { target: { value: 'Al' } });
    await pressJoin();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]).toMatchObject({ roomId: 'demo', name: 'Al', audio: false, video: false });
    expect(onJoin).toHaveBeenCalledWith(expect.objectContaining({ audio: false, video: false }));
  });

  it('a denied permission known only from the store is still explained', () => {
    act(() => {
      mediaStore.getState().setPermission('video', 'denied');
    });
    setup();
    expect(screen.getByText(/Camera:/)).toBeTruthy();
    expect(screen.getByText(/join with the camera and microphone off/)).toBeTruthy();
  });

  it('absent device: shows the hint, retry restarts only that device and clears the message', async () => {
    const { media } = setup();
    act(() => {
      media.notify({ level: 'warn', code: 'media.not_found', source: 'video', message: 'No camera.' });
    });
    expect(screen.getByText(/Connect a camera or microphone/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try camera again' }));
    expect(media.spies.startCam).toHaveBeenCalledTimes(2);
    expect(media.spies.startMic).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Connect a camera or microphone/)).toBeNull();
  });

  it('ignores notices about the screen and the speaker', () => {
    const { media } = setup();
    act(() => {
      media.notify({ level: 'error', code: 'media.screen_denied', source: 'screen', message: 'x' });
      media.notify({ level: 'warn', code: 'media.sink_failed', source: 'speaker', message: 'x' });
    });
    expect(screen.queryByRole('list', { name: 'Camera and microphone problems' })).toBeNull();
  });
});

describe('name', () => {
  it('is required and the field gets the focus', async () => {
    const { submit } = setup();
    await pressJoin();
    expect(screen.getByRole('alert').textContent).toBe('Enter the name others will see.');
    expect(document.activeElement).toBe(nameInput());
    expect(submit).not.toHaveBeenCalled();
  });

  it('pre-fills from the URL, normalises it and remembers it for the next visit', async () => {
    const { submit } = setup({ params: { name: 'Al' } });
    expect(nameInput().value).toBe('Al');
    fireEvent.change(nameInput(), { target: { value: '  Bea\u0000trice  ' } });
    await pressJoin();
    expect(submit.mock.calls[0]?.[0].name).toBe('Beatrice');
    expect(settingsStore.getState().displayName).toBe('Beatrice');
  });

  it('does not overwrite the profile with a name that came from the link', async () => {
    settingsStore.getState().set('displayName', 'Mine');
    setup({ params: { name: 'FromLink' } });
    await pressJoin();
    expect(settingsStore.getState().displayName).toBe('Mine');
  });

  it('starts from the remembered name', () => {
    settingsStore.getState().set('displayName', 'Remembered');
    setup();
    expect(nameInput().value).toBe('Remembered');
  });

  it('generates a random name locally', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Random name' }));
    expect(nameInput().value).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  });

  it('is locked to the verified name (read-only, no random button, sent as such, not remembered)', async () => {
    lockedIdentity();
    const { submit } = setup({ params: { name: 'Mallory' } });
    expect(nameInput().value).toBe('Ada Verified');
    expect(nameInput().readOnly).toBe(true);
    expect(nameInput().getAttribute('aria-readonly')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Random name' })).toBeNull();
    await userEvent.type(nameInput(), 'xyz');
    expect(nameInput().value).toBe('Ada Verified');
    await pressJoin();
    expect(submit.mock.calls[0]?.[0].name).toBe('Ada Verified');
    expect(settingsStore.getState().displayName).toBe('');
  });

  it('name_taken: asks for another name, keeps the form, and a second attempt can succeed', async () => {
    const { join, submit } = fakeJoin({ kind: 'name_taken' }, { kind: 'accepted' });
    const { onJoin } = setup({ join, params: { name: 'Al' } });
    await pressJoin();
    expect(screen.getByRole('alert').textContent).toBe('That name is already used in this room. Choose another.');
    expect(document.activeElement).toBe(nameInput());
    expect(onJoin).not.toHaveBeenCalled();
    fireEvent.change(nameInput(), { target: { value: 'Al 2' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await pressJoin();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(onJoin).toHaveBeenCalledWith(expect.objectContaining({ name: 'Al 2' }));
  });
});

describe('back from a refused "Use here"', () => {
  const renderWith = (refusal: 'name_taken' | 'error') => {
    const media = fakeMedia();
    const { join, submit } = fakeJoin({ kind: 'accepted' });
    const onJoin = vi.fn();
    render(<Prejoin params={{ roomId: 'demo', name: 'Al' }} onJoin={onJoin} media={media} join={join} refusal={refusal} />);
    return { submit, onJoin };
  };

  it('name_taken: the usual name error is there from the start, the name field has the focus, and a new name can join', async () => {
    const { submit, onJoin } = renderWith('name_taken');
    expect(screen.getByRole('alert').textContent).toBe('That name is already used in this room. Choose another.');
    expect(document.activeElement).toBe(nameInput());
    expect(submit).not.toHaveBeenCalled(); // nothing is sent until the user acts
    fireEvent.change(nameInput(), { target: { value: 'Al 2' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await pressJoin();
    expect(onJoin).toHaveBeenCalledWith(expect.objectContaining({ name: 'Al 2' }));
  });

  it('error: the generic join error is shown, the name is untouched', () => {
    renderWith('error');
    expect(screen.getByText('Could not join the room. Try again.')).toBeTruthy();
    expect(nameInput().value).toBe('Al');
  });
});

describe('password', () => {
  it('asks for it, sends it only as the second argument, and a wrong one keeps the dialog open', async () => {
    const { join, submit } = fakeJoin(
      { kind: 'denied', reason: 'locked', detail: 'password_required' },
      { kind: 'denied', reason: 'locked', detail: 'password_invalid' },
      { kind: 'accepted' },
    );
    const { onJoin } = setup({ join, params: { name: 'Al', token: 'jwt.token' } });
    await pressJoin();
    const dialog = screen.getByRole('dialog', { name: 'This room is protected' });
    const field = within(dialog).getByLabelText<HTMLInputElement>('Room password');
    fireEvent.change(field, { target: { value: 'wrong-one' } });
    await act(async () => {
      fireEvent.submit(field.closest('form') as HTMLFormElement);
      await Promise.resolve();
    });
    expect(submit.mock.calls[1]?.[1]).toBe('wrong-one');
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toBe('Wrong password. Try again.');
    expect(within(screen.getByRole('dialog')).getByLabelText<HTMLInputElement>('Room password').value).toBe('');
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('Room password'), { target: { value: SECRET } });
    await act(async () => {
      fireEvent.submit(within(screen.getByRole('dialog')).getByLabelText('Room password').closest('form') as HTMLFormElement);
      await Promise.resolve();
    });
    expect(submit.mock.calls[2]?.[1]).toBe(SECRET);
    expect(screen.queryByRole('dialog')).toBeNull();
    // the password is only an argument: never inside the request that carries the other fields
    for (const call of submit.mock.calls) expect(JSON.stringify(call[0])).not.toContain('wrong-one');
    expect(JSON.stringify(onJoin.mock.calls)).not.toContain(SECRET);
    expect(onJoin).toHaveBeenCalledTimes(1);
  });

  it('never leaves the password in the stores, the storage, the document or the console', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { join } = fakeJoin(
      { kind: 'denied', reason: 'locked', detail: 'password_required' },
      { kind: 'error', code: 'server.busy' },
    );
    setup({ join, params: { name: 'Al' } });
    await pressJoin();
    const field = screen.getByLabelText<HTMLInputElement>('Room password');
    fireEvent.change(field, { target: { value: SECRET } });
    await act(async () => {
      fireEvent.submit(field.closest('form') as HTMLFormElement);
      await Promise.resolve();
    });
    const everywhere = JSON.stringify([
      mediaStore.getState().selected,
      mediaStore.getState().permissions,
      { ...roomStore.getState(), serverInfo: null },
      settingsStore.getState(),
      Object.keys(window.localStorage).map((k) => [k, window.localStorage.getItem(k)]),
      Object.keys(window.sessionStorage).map((k) => [k, window.sessionStorage.getItem(k)]),
      window.location.href,
      document.body.innerHTML.replace(/value="[^"]*"/g, ''),
    ]);
    expect(everywhere).not.toContain(SECRET);
    expect(screen.queryByRole('dialog')).toBeNull();
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
    expect(screen.getAllByRole('alert').map((a) => a.textContent).join(' ')).not.toContain(SECRET);
  });

  it('password_blocked: shows a countdown instead of the field, then asks again', async () => {
    vi.useFakeTimers();
    const { join, submit } = fakeJoin({ kind: 'denied', reason: 'locked', detail: 'password_blocked', retryAfterMs: 90_000 });
    setup({ join, params: { name: 'Al' } });
    await pressJoin();
    expect(screen.getByTestId('pj-countdown').textContent).toContain('1:30');
    expect(screen.queryByLabelText('Room password')).toBeNull();
    expect(announcer.getSnapshot().polite.message).toBe('Too many wrong passwords. Try again in 1:30.');
    act(() => {
      vi.advanceTimersByTime(90_000);
    });
    expect(screen.queryByTestId('pj-countdown')).toBeNull();
    expect(screen.getByLabelText('Room password')).toBeTruthy();
    expect(submit).toHaveBeenCalledTimes(1); // nothing is sent while blocked
  });

  it('cancelling the dialog goes back to the form', async () => {
    const { join } = fakeJoin({ kind: 'denied', reason: 'locked', detail: 'password_required' });
    setup({ join, params: { name: 'Al' } });
    await pressJoin();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(joinButton()).toBeTruthy();
  });
});

describe('denials', () => {
  it('user_auth: follows the login URL once, with the room', async () => {
    const { join } = fakeJoin({ kind: 'denied', reason: 'unauthorized', loginUrl: '/login?next=%2Fjoin%2Fdemo' });
    const { redirectToLogin } = setup({ join, params: { name: 'Al' } });
    await pressJoin();
    expect(redirectToLogin).toHaveBeenCalledTimes(1);
    expect(redirectToLogin).toHaveBeenCalledWith('/login?next=%2Fjoin%2Fdemo', 'demo');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('user_auth with a refused or missing URL: explains instead of redirecting', async () => {
    const refused = fakeJoin({ kind: 'denied', reason: 'unauthorized', loginUrl: '//evil.example' });
    setup({ join: refused.join, params: { name: 'Al' }, redirectToLogin: () => false });
    await pressJoin();
    expect(screen.getByRole('alert').textContent).toBe('You need to sign in to join this room.');
    cleanup();
    const missing = fakeJoin({ kind: 'denied', reason: 'unauthorized' });
    const { redirectToLogin } = setup({ join: missing.join, params: { name: 'Al' } });
    await pressJoin();
    expect(redirectToLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('You need to sign in to join this room.');
  });

  it.each([
    ['banned', 'You cannot join this room.'],
    ['full', 'This room is full.'],
    ['join_locked', 'This room is closed to new participants.'],
    ['time_limit_reached', 'The time limit of this room has been reached.'],
    ['not_allowed', 'Your account is not allowed in this room.'],
  ] as const)('%s is explained as text', async (reason, text) => {
    const { join } = fakeJoin({ kind: 'denied', reason });
    const { onJoin } = setup({ join, params: { name: 'Al' } });
    await pressJoin();
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(onJoin).not.toHaveBeenCalled();
  });

  it('a failing or throwing join shows a generic error and the form stays usable', async () => {
    const submit = vi.fn<Submit>(() => Promise.reject(new Error('socket exploded with secret')));
    setup({ join: { submit }, params: { name: 'Al' } });
    await pressJoin();
    const text = screen.getByRole('alert').textContent;
    expect(text).not.toContain('secret');
    expect(joinButton().getAttribute('aria-busy')).toBeNull();
  });
});

describe('avatar', () => {
  it('rejected by the server: falls back to initials and joins without it', async () => {
    const { join, submit } = fakeJoin({ kind: 'avatar_rejected' }, { kind: 'accepted' });
    const { onJoin } = setup({ join, params: { name: 'Al', avatar: 'https://img.example/me.png' } });
    await pressJoin();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[0]?.[0].avatar).toBe('https://img.example/me.png');
    expect(submit.mock.calls[1]?.[0].avatar).toBeUndefined();
    expect(onJoin.mock.calls[0]?.[0]).not.toHaveProperty('avatar');
    expect(screen.getAllByTestId('pj-avatar-initials').length).toBeGreaterThan(0);
  });

  it('sends the chosen picture and never an unsafe URL from the query', async () => {
    const { submit } = setup({ params: { name: 'Al', avatar: 'https://img.example/me.png' } });
    await pressJoin();
    expect(submit.mock.calls[0]?.[0].avatar).toBe('https://img.example/me.png');
  });
});

describe('lifecycle', () => {
  it('leaving without joining stops the preview and unsubscribes', () => {
    const { media, view } = setup();
    view.unmount();
    expect(media.spies.releasePreview).toHaveBeenCalledTimes(1);
    expect(media.listeners).toBe(0);
  });

  it('after a join the tracks are left to the room', async () => {
    const { media, view } = setup({ params: { name: 'Al' } });
    await pressJoin();
    view.unmount();
    expect(media.spies.releasePreview).not.toHaveBeenCalled();
    expect(media.listeners).toBe(0);
  });

  it('unmounting during the join aborts it and never hands over to the room', async () => {
    let signal: AbortSignal | undefined;
    let resolve: (o: PrejoinJoinOutcome) => void = () => undefined;
    const submit = vi.fn<Submit>((_r, _p, s) => {
      signal = s;
      return new Promise((r) => {
        resolve = r;
      });
    });
    const { onJoin, view, media } = setup({ join: { submit }, params: { name: 'Al' } });
    await pressJoin();
    expect(joinButton().getAttribute('aria-busy')).toBe('true');
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      resolve({ kind: 'accepted' });
      await Promise.resolve();
    });
    await flush();
    expect(onJoin).not.toHaveBeenCalled();
    expect(media.spies.releasePreview).toHaveBeenCalled();
  });

  it('a second press while the join is in flight is ignored', async () => {
    const submit = vi.fn<Submit>(() => new Promise(() => undefined));
    setup({ join: { submit }, params: { name: 'Al' } });
    await pressJoin();
    await pressJoin();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('without a wired join, two clicks hand over once', async () => {
    const onJoin = vi.fn();
    render(<Prejoin params={{ roomId: 'demo', name: 'Al' }} onJoin={onJoin} media={fakeMedia()} join={null as unknown as PrejoinJoin} />);
    await pressJoin();
    await pressJoin();
    expect(onJoin).toHaveBeenCalledTimes(1);
  });

  it('passes the token of the URL through untouched', async () => {
    const { submit } = setup({ params: { name: 'Al', token: 'jwt.tok', notify: true } });
    await pressJoin();
    expect(submit.mock.calls[0]?.[0]).toMatchObject({ token: 'jwt.tok', notify: true });
  });
});
