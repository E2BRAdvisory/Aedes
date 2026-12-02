import { statSync } from 'node:fs';

import type { Locator } from '@playwright/test';

import { expect, openTabularium, test } from './fixtures/features';
import { ackTimesOf, blobUseOf, fileStatusesOf, installBlobSpy, makeTestFile, RendererMemory, sha256Of, trackFileStatuses, type TestFile } from './fixtures/files';
import type { Participant } from './fixtures/room';

/**
 * File transfer E2E (P6-T06): a 50 MB file crosses the `file-transfer` DataChannel from Alice to Bob (chunks of 64 KB with
 * backpressure), the sender's row shows "Delivered" only after the receiver's completion ack, and the file Bob saves is
 * byte-identical (SHA-256). Three transfers in parallel obey the memory budget of 02 section 7.4: the sender reads its files a
 * chunk at a time (a spy on the Blob reads of the page records the largest read), and the receiver turns its chunks into
 * Blob parts of at most 16 MiB (a spy on `new Blob` records the largest in-memory batch). The files are written to disk: the
 * page reads them lazily, which is what the test is about.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

const MB = 1024 * 1024;
const FILE_SIZE = 50 * MB;
const TRANSFER_TIMEOUT = 180_000;
/** The largest single read of a file the sender may do: hash pass 256 KiB, chunks 64 KiB with two read ahead; 1 MiB leaves room. */
const MAX_SINGLE_READ = 1 * MB;
/** The receiver compacts its chunks into a Blob every 16 MiB (02 section 7.4.4); one more chunk may be in flight. */
const MAX_MEMORY_BATCH = 16 * MB + MB;

function row(drawer: Locator, name: string): Locator {
  return drawer.getByRole('listitem').filter({ hasText: name });
}

async function sendFiles(sender: Participant, files: readonly TestFile[], to?: string): Promise<Locator> {
  const drawer = await openTabularium(sender, 'Files');
  if (to !== undefined) await drawer.getByRole('combobox', { name: 'Send to' }).selectOption({ label: to });
  await drawer.getByTestId('ae-files-input').setInputFiles(files.map((f) => f.path));
  return drawer;
}

test.describe('file transfer', () => {
  test('50 MB with a completion ack: the sender row says "Delivered" and the saved file is byte-identical', async ({ roomSlug, newParticipant, scratchDir }) => {
    test.setTimeout(TRANSFER_TIMEOUT);
    const alice = await newParticipant('Alice');
    const bob = await newParticipant('Bob');
    for (const p of [alice, bob]) await installBlobSpy(p.context);
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const file = makeTestFile(scratchDir, 'fifty.bin', FILE_SIZE);
    const bobDrawer = await openTabularium(bob, 'Files');
    const aliceDrawer = await openTabularium(alice, 'Files');
    await trackFileStatuses(alice.page);
    await trackFileStatuses(bob.page);
    await aliceDrawer.getByTestId('ae-files-input').setInputFiles([file.path]);

    const sent = row(aliceDrawer, file.name);
    await expect(sent.getByText('Waiting for an answer')).toBeVisible();
    const offer = row(bobDrawer, file.name);
    await expect(offer.getByText('Wants to send you this file')).toBeVisible();
    await expect(offer).toContainText('52.4 MB'); // 50 MiB as the row writes it
    await offer.getByRole('button', { name: 'Accept' }).click();

    await expect(sent.getByText('Delivered', { exact: true })).toBeVisible({ timeout: TRANSFER_TIMEOUT });
    await expect(offer.getByText('Received and verified')).toBeVisible();

    // the completion ack: the receiver writes `file.ack` after it has verified the file, and the sender shows "Delivered" only after that
    // frame was written (a sender that completed when `file.done` left would be "Delivered" before the receiver even finished verifying)
    const acks = await ackTimesOf(bob.page);
    expect(acks, 'the receiver sent its completion ack').not.toHaveLength(0);
    const senderSteps = await fileStatusesOf(alice.page, file.name);
    const delivered = senderSteps.find((s) => s.status === 'completed')?.at ?? 0;
    expect(delivered, 'the sender showed "Delivered" only after the receiver\'s ack was written').toBeGreaterThanOrEqual(Math.min(...acks));
    expect(senderSteps.map((s) => s.status)).toContain('finishing');

    const [download] = await Promise.all([bob.page.waitForEvent('download'), offer.getByRole('button', { name: 'Save', exact: true }).click()]);
    expect(download.suggestedFilename()).toBe(file.name);
    const saved = await download.path();
    expect(statSync(saved).size).toBe(file.size);
    expect(await sha256Of(saved)).toBe(file.sha256);

    const read = await blobUseOf(alice.page);
    expect(read.totalRead, 'the sender read the whole file, piece by piece').toBeGreaterThanOrEqual(file.size);
    expect(read.maxRead, 'the sender never read more than a chunk-sized piece in one call').toBeLessThanOrEqual(MAX_SINGLE_READ);
    const received = await blobUseOf(bob.page);
    expect(received.maxBlobFromMemory, 'the receiver compacted its chunks into Blob parts of at most 16 MiB').toBeLessThanOrEqual(MAX_MEMORY_BATCH);
  });

  test('three 50 MB transfers in parallel finish, verify and respect the memory budget', async ({ roomSlug, newParticipant, browser, scratchDir }, testInfo) => {
    test.setTimeout(TRANSFER_TIMEOUT * 2);
    const alice = await newParticipant('Alice');
    const bob = await newParticipant('Bob');
    for (const p of [alice, bob]) await installBlobSpy(p.context);
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const files = [1, 2, 3].map((n) => makeTestFile(scratchDir, `part-${String(n)}.bin`, FILE_SIZE));
    const bobDrawer = await openTabularium(bob, 'Files');
    const memory = await RendererMemory.attach(browser);
    await memory.start();
    const aliceDrawer = await sendFiles(alice, files);

    for (const f of files) await expect(row(bobDrawer, f.name).getByText('Wants to send you this file')).toBeVisible();
    // accept the three offers back to back: they run side by side (the channel limits how many at once; the rest wait for a slot)
    for (const f of files) await row(bobDrawer, f.name).getByRole('button', { name: 'Accept' }).click();
    for (const f of files) await expect(row(aliceDrawer, f.name).getByText('Delivered', { exact: true })).toBeVisible({ timeout: TRANSFER_TIMEOUT });
    for (const f of files) await expect(row(bobDrawer, f.name).getByText('Received and verified')).toBeVisible();
    const { baseline, peak, growth } = await memory.stop();
    // informational: the resident memory of the renderers also holds buffers the garbage collector has not released yet
    testInfo.annotations.push({ type: 'renderer-rss', description: `baseline ${String(Math.round(baseline / MB))} MB, peak ${String(Math.round(peak / MB))} MB, growth ${String(Math.round(growth / MB))} MB` });

    const read = await blobUseOf(alice.page);
    expect(read.totalRead, 'the sender read all three files').toBeGreaterThanOrEqual(3 * FILE_SIZE);
    expect(read.maxRead, 'the sender never read more than a chunk-sized piece in one call').toBeLessThanOrEqual(MAX_SINGLE_READ);

    const last = files[2];
    if (last === undefined) throw new Error('three files expected');
    const [download] = await Promise.all([bob.page.waitForEvent('download'), row(bobDrawer, last.name).getByRole('button', { name: 'Save', exact: true }).click()]);
    expect(await sha256Of(await download.path())).toBe(last.sha256);

    // read AFTER Save: the receiver assembles the file for the download then, and that step is part of the budget too
    const received = await blobUseOf(bob.page);
    expect(received.maxBlobFromMemory, 'no Blob was built from more than 16 MiB of in-memory chunks, the one of Save included').toBeLessThanOrEqual(MAX_MEMORY_BATCH);
  });

  test('a private file reaches only its recipient; a declined offer is reported to the sender', async ({ roomSlug, newParticipant, scratchDir }) => {
    const alice = await newParticipant('Alice');
    const bob = await newParticipant('Bob');
    const carol = await newParticipant('Carol');
    for (const p of [alice, bob, carol]) await p.join(roomSlug);
    const file = makeTestFile(scratchDir, 'private.bin', 2 * MB);
    const bobDrawer = await openTabularium(bob, 'Files');
    const carolDrawer = await openTabularium(carol, 'Files');
    const aliceDrawer = await sendFiles(alice, [file], 'Bob');

    await expect(row(aliceDrawer, file.name).getByText('Private', { exact: true })).toBeVisible();
    await expect(row(bobDrawer, file.name).getByText('Wants to send you this file')).toBeVisible();
    await row(bobDrawer, file.name).getByRole('button', { name: 'Decline', exact: true }).click();
    await expect(row(aliceDrawer, file.name).getByText('Declined')).toBeVisible();
    await expect(row(carolDrawer, file.name)).toHaveCount(0);
  });
});
