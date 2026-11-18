import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setFileTransfer, type FileTransferCommands, type TransferInfo } from '../../../app/services';
import { resetI18n } from '../../../i18n';
import { peersStore } from '../../../store/peersStore';
import { transferStore } from '../../../store/transferStore';
import { peerInfo } from '../../../store/testing';
import { Dropzone } from './Dropzone';
import { FilesTab } from './FilesTab';
import { formatBytes, formatSpeed, percentOf } from './format';

function commands(over: Partial<FileTransferCommands> = {}): FileTransferCommands & { calls: Record<string, unknown[][]> } {
  const calls: Record<string, unknown[][]> = {};
  const rec =
    <R,>(name: string, ret: R) =>
    (...args: unknown[]): R => {
      (calls[name] ??= []).push(args);
      return ret;
    };
  return {
    calls,
    send: rec('send', { started: 1, refused: [] }),
    accept: rec('accept', Promise.resolve('accepted' as const)),
    reject: rec('reject', undefined),
    cancel: rec('cancel', undefined),
    save: rec('save', true),
    dismiss: rec('dismiss', undefined),
    supportsDiskSave: () => true,
    ...over,
  };
}

const row = (over: Partial<TransferInfo> = {}): TransferInfo => ({
  id: 'ab'.repeat(16),
  peerId: 'p1',
  direction: 'receive',
  name: 'report.pdf',
  size: 2_500_000,
  bytes: 0,
  speed: 0,
  status: 'offered',
  executable: false,
  private: false,
  via: 'channel',
  saveMode: null,
  canSave: false,
  saved: false,
  verified: null,
  reason: null,
  createdAt: 1,
  ...over,
});
const put = (...rows: TransferInfo[]): void => {
  act(() => {
    for (const r of rows) transferStore.getState().upsert(r);
  });
};

beforeEach(() => {
  transferStore.getState().reset();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('p1', { displayName: 'Ada' }), peerInfo('p2', { displayName: 'Bob' })]);
});
afterEach(() => {
  cleanup();
  setFileTransfer(null);
  resetI18n();
});

describe('FilesTab', () => {
  it('shows an empty state, then one row per transfer (newest first)', () => {
    render(<FilesTab />);
    expect(screen.getByText(/No files yet/)).toBeTruthy();
    put(row({ id: '01'.repeat(16), name: 'old.txt', createdAt: 1 }), row({ id: '02'.repeat(16), name: 'new.txt', createdAt: 2 }));
    const items = within(screen.getByRole('list', { name: 'Transfers' })).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.ae-file__name')?.textContent)).toEqual(['new.txt', 'old.txt']);
  });

  it('renders a hostile name and peer name as text and flags executable types', () => {
    const evil = '<img src=x onerror="alert(1)">.exe';
    peersStore.getState().upsertPeer(peerInfo('p3', { displayName: '<b>x</b>' }));
    const { container } = render(<FilesTab />);
    put(row({ name: evil, executable: true, peerId: 'p3' }));
    expect(screen.getByText(evil)).toBeTruthy();
    expect(screen.getByText(/From <b>x<\/b>/)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByText(/Program or script file type/)).toBeTruthy();
  });

  it('accept, save to disk and decline of an incoming offer call the commands from the click', async () => {
    const c = commands();
    setFileTransfer(c);
    render(<FilesTab />);
    put(row());
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Save to disk…' }));
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    expect(c.calls['accept']).toEqual([['ab'.repeat(16), {}], ['ab'.repeat(16), { toDisk: true }]]);
    expect(c.calls['reject']).toEqual([['ab'.repeat(16)]]);
  });

  it('hides "Save to disk" when the browser has no File System Access', () => {
    setFileTransfer(commands({ supportsDiskSave: () => false }));
    render(<FilesTab />);
    put(row());
    expect(screen.queryByRole('button', { name: 'Save to disk…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
  });

  it('shows progress, percentage and speed in the mono font, with Cancel while transferring', async () => {
    const c = commands();
    setFileTransfer(c);
    render(<FilesTab />);
    put(row({ status: 'transferring', bytes: 1_250_000, speed: 1_500_000 }));
    const bar = screen.getByRole('progressbar', { name: 'Progress of report.pdf' });
    expect(bar.getAttribute('value')).toBe('50');
    expect(screen.getByText('50%').className).toContain('ae-file__num');
    const speed = screen.getByText(formatSpeed(1_500_000));
    expect(speed.className).toContain('ae-file__num');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(c.calls['cancel']).toEqual([['ab'.repeat(16)]]);
  });

  it('offers Save only for a verified memory-mode file and Dismiss for finished rows', async () => {
    const c = commands();
    setFileTransfer(c);
    render(<FilesTab />);
    put(row({ status: 'completed', canSave: true, verified: true }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(c.calls['save']).toEqual([['ab'.repeat(16)]]);
    expect(c.calls['dismiss']).toEqual([['ab'.repeat(16)]]);
    put(row({ status: 'failed', reason: 'hash_mismatch', canSave: false }));
    expect(screen.getByText(/checksum does not match/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('sends the chosen files to everyone, or only to the selected participant', async () => {
    const c = commands();
    setFileTransfer(c);
    render(<FilesTab />);
    const user = userEvent.setup();
    const file = new File(['hello'], 'hello.txt');
    await user.upload(screen.getByTestId('ae-files-input'), file);
    expect(c.calls['send']?.[0]).toEqual([[file], undefined]);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Send to' }), 'p2');
    await user.upload(screen.getByTestId('ae-files-input'), file);
    expect(c.calls['send']?.[1]).toEqual([[file], 'p2']);
  });

  it('falls back to everyone when the selected participant leaves', async () => {
    const c = commands();
    setFileTransfer(c);
    render(<FilesTab />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Send to' }), 'p2');
    act(() => {
      peersStore.getState().removePeer('p2');
    });
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Send to' }).value).toBe('');
    const file = new File(['x'], 'x.txt');
    await user.upload(screen.getByTestId('ae-files-input'), file);
    expect(c.calls['send']?.[0]).toEqual([[file], undefined]);
  });

  it('reports a refusal in the polite live region', async () => {
    setFileTransfer(commands({ send: () => ({ started: 0, refused: ['too_large'] }) }));
    render(<FilesTab />);
    await userEvent.setup().upload(screen.getByTestId('ae-files-input'), new File(['x'], 'x.txt'));
    expect(screen.getByRole('status').textContent).toBe('The file is larger than the limit of this server');
    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite');
  });

  it('announces new offers and outcomes politely, once per status change', () => {
    render(<FilesTab />);
    const live = (): string => screen.getByRole('status').textContent;
    put(row({ status: 'offered' }));
    expect(live()).toBe('Ada wants to send you report.pdf');
    put(row({ status: 'transferring', bytes: 10 }));
    expect(live()).toBe('Ada wants to send you report.pdf'); // progress is not announced
    put(row({ status: 'completed' }));
    expect(live()).toBe('report.pdf received and verified');
    put(row({ id: '07'.repeat(16), direction: 'send', status: 'rejected' }));
    expect(live()).toBe('Ada declined report.pdf');
    put(row({ id: '08'.repeat(16), status: 'failed' }));
    expect(live()).toBe('report.pdf failed');
  });

  it('drops files on the tab to the selected recipient and ignores drags that carry no files', () => {
    const c = commands();
    setFileTransfer(c);
    const { container } = render(<FilesTab />);
    const zone = container.querySelector<HTMLElement>('.ae-dropzone') as HTMLElement;
    const file = new File(['x'], 'dropped.txt');
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(zone.getAttribute('data-dragging')).toBeNull();
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(zone.getAttribute('data-dragging')).toBe('true');
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(zone.getAttribute('data-dragging')).toBeNull();
    expect(c.calls['send']).toEqual([[[file], undefined]]);
  });

  it('has no files to send when the dropped item is a folder', () => {
    const onFiles = vi.fn();
    const { container } = render(
      <Dropzone onFiles={onFiles}>
        <p>x</p>
      </Dropzone>,
    );
    const zone = container.querySelector('.ae-dropzone') as HTMLElement;
    const dir = { kind: 'file', getAsFile: () => new File([''], 'folder'), webkitGetAsEntry: () => ({ isDirectory: true }) };
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [], items: [dir] } });
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('does not accept drops when disabled', () => {
    const onFiles = vi.fn();
    const { container } = render(
      <Dropzone onFiles={onFiles} disabled>
        <p>x</p>
      </Dropzone>,
    );
    fireEvent.drop(container.querySelector('.ae-dropzone') as HTMLElement, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'x')] } });
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('survives a stale row: a transfer removed from the store disappears', () => {
    render(<FilesTab />);
    put(row());
    expect(screen.getByText('report.pdf')).toBeTruthy();
    act(() => {
      transferStore.getState().remove('ab'.repeat(16));
    });
    expect(screen.queryByText('report.pdf')).toBeNull();
  });
});

describe('format helpers', () => {
  it('formats sizes, speeds and percentages', () => {
    expect(formatBytes(0)).toMatch(/0/);
    expect(formatBytes(999)).toMatch(/999/);
    expect(formatBytes(2_500_000)).toMatch(/2[.,]5/);
    expect(formatSpeed(1_500_000)).toMatch(/1[.,]5/);
    expect(percentOf(50, 200)).toBe(25);
    expect(percentOf(500, 200)).toBe(100);
    expect(percentOf(5, 0)).toBe(0);
    expect(formatBytes(Number.NaN)).toMatch(/0/);
  });
});
