import { readFileSync } from 'node:fs';

import AxeBuilder from '@axe-core/playwright';
import type { Locator } from '@playwright/test';

import { aiYaml, expect, openTabularium, tapWire, test } from './fixtures/features';
import type { Participant } from './fixtures/room';

/**
 * AI E2E (P6-T06, 03 section 7.3): a fake OpenAI-compatible provider on a random port (`fixtures/fakeOpenAI.ts`) is configured as the
 * server provider of an Aedes server of the test's own, and the real gateway streams its answers to real browsers.
 */

// a loaded CI host (several Chromium instances and Go servers at once) needs more than the 60 s default for a three-browser scenario
test.describe.configure({ timeout: 120_000 });

async function assistant(p: Participant): Promise<Locator> {
  return await openTabularium(p, 'Assistant');
}

async function ask(drawer: Locator, question: string): Promise<void> {
  const box = drawer.getByRole('textbox', { name: 'Question for the assistant' });
  await box.fill(question);
  await drawer.getByRole('button', { name: 'Send', exact: true }).click();
}

test.describe('AI assistant', () => {
  test('a private question streams into the assistant tab and Stop closes the upstream stream', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const bob = await participantAt(server, 'Bob');
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const drawer = await assistant(alice);
    await expect(drawer.getByText('Fake LLM').first()).toBeVisible();

    // a normal answer, streamed: the bubble carries the provider and the model, and the question went upstream as the user's
    await ask(drawer, 'What is two plus two?');
    const log = drawer.getByRole('log', { name: 'Assistant conversation' });
    await expect(log.getByText('Fake answer to: What is two plus two?')).toBeVisible();
    await expect(log.getByText('Fake LLM · fake-1')).toBeVisible();
    const [first] = fakeAI.completions('chat');
    const messages = (first?.body as { messages: { role: string; content: string }[]; stream: boolean }).messages;
    expect((first?.body as { stream: boolean }).stream).toBe(true);
    expect(messages.filter((m) => m.role === 'system'), 'the system prompt is the server\'s, one message').toHaveLength(1);
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'What is two plus two?' });
    // nobody else sees a private question
    const bobDrawer = await assistant(bob);
    await expect(bobDrawer.getByText('What is two plus two?')).toHaveCount(0);

    // a long answer: Stop ends it, and the provider sees the connection close
    await ask(drawer, 'SLOW please');
    await expect(drawer.getByRole('button', { name: 'Stop', exact: true }).first()).toBeVisible();
    await expect.poll(() => fakeAI.streaming(), { message: 'the provider is streaming' }).toBe(1);
    await drawer.getByRole('button', { name: 'Stop', exact: true }).first().click();
    await expect.poll(() => fakeAI.aborted(), { message: 'the provider saw the client go away' }).toBe(1);
    await expect(drawer.getByText('Stopped').first()).toBeVisible();
    await expect(drawer.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    expect(fakeAI.streaming()).toBe(0);
  });

  test('a broadcast question reaches two browsers with its author, the Limen chip shows the provider while it runs', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const bob = await participantAt(server, 'Bob');
    const aliceWire = tapWire(alice.page);
    const bobWire = tapWire(bob.page);
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const drawer = await assistant(alice);
    const bobDrawer = await assistant(bob);
    const chip = (p: Participant): Locator => p.page.getByRole('banner').getByRole('status').filter({ hasText: 'AI · Fake LLM' });
    await expect(chip(bob)).toHaveCount(0);

    // sharing with the room asks for a confirmation first; the question then goes over the signaling connection (`ai.request`)
    await drawer.getByRole('switch', { name: 'Share the answer with the room' }).click();
    await expect(drawer.getByText('Everyone in the room will see your question and the answer.')).toBeVisible();
    await drawer.getByRole('button', { name: 'Confirm', exact: true }).click();
    await ask(drawer, 'SLOW broadcast question');
    await expect.poll(() => aliceWire.of('sent', 'ai.request').length).toBe(1);

    const aliceLog = drawer.getByRole('log', { name: 'Assistant conversation' });
    const bobLog = bobDrawer.getByRole('log', { name: 'Assistant conversation' });
    for (const log of [aliceLog, bobLog]) {
      await expect(log.getByText('Fake answer to: Question from Alice: SLOW broadcast question')).toBeVisible();
      await expect(log.getByText('Shared with the room')).toBeVisible();
    }
    await expect(bobLog.getByText('Alice', { exact: true })).toBeVisible(); // the author of the question
    await expect(chip(alice)).toBeVisible();
    await expect(chip(bob)).toBeVisible();
    expect(bobWire.of('received', 'ai.chunk').length, 'Bob received the stream').toBeGreaterThan(1);

    // the requester stops it: the provider sees the connection close and the chip goes away for both
    await drawer.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect.poll(() => fakeAI.aborted()).toBe(1);
    await expect(chip(alice)).toHaveCount(0);
    await expect(chip(bob)).toHaveCount(0);

    // a question that ends by itself: the full answer is on both pages, and the room thread keeps its attribution
    await ask(drawer, 'Second question');
    for (const log of [aliceLog, bobLog]) await expect(log.getByText('Fake answer to: Question from Alice: Second question')).toBeVisible();
    await expect.poll(() => bobWire.of('received', 'ai.done').length, { message: 'Bob received the end of the answer' }).toBeGreaterThan(0);
    await expect(chip(bob)).toHaveCount(0);
    // the broadcast used the server provider and a server-side prompt: the upstream never saw a key or a client-written system message
    for (const r of fakeAI.completions('chat')) {
      const body = r.body as { messages: { role: string }[] };
      expect(body.messages.filter((m) => m.role === 'system')).toHaveLength(1);
      expect(r.authorization).toBe('');
    }
  });

  test('chat translation: an outgoing message is translated by the provider before it is sent, an incoming one on request', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const bob = await participantAt(server, 'Bob');
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const aliceChat = await openTabularium(alice, 'Chat');
    const bobChat = await openTabularium(bob, 'Chat');
    const aliceLog = aliceChat.getByRole('log', { name: 'Chat messages' });
    const bobLog = bobChat.getByRole('log', { name: 'Chat messages' });

    // outgoing: the text that leaves the browser is already the translation (the fake prefixes the target language)
    await aliceChat.getByRole('textbox', { name: 'Message' }).fill('Good morning everyone');
    await aliceChat.getByRole('button', { name: 'Translate your message' }).click();
    await aliceChat.getByRole('combobox', { name: 'Translate your message to' }).selectOption({ label: 'Français' });
    await aliceChat.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(aliceLog.getByText('[French] Good morning everyone')).toBeVisible();
    await expect(bobLog.getByText('[French] Good morning everyone')).toBeVisible();
    const [outgoing] = fakeAI.completions('translate');
    const upstream = outgoing?.body as { stream: boolean; messages: { role: string; content: string }[] };
    expect(upstream.stream, 'translation is not streamed').toBe(false);
    expect(upstream.messages.find((m) => m.role === 'system')?.content).toContain('Translate into French.');
    expect(upstream.messages.find((m) => m.role === 'user')?.content).toContain('Good morning everyone');

    // incoming: Bob translates a message he received, for himself only
    await aliceChat.getByRole('textbox', { name: 'Message' }).fill('Bonjour tout le monde');
    await aliceChat.getByRole('button', { name: 'Send', exact: true }).click();
    const received = bobLog.getByRole('listitem').filter({ hasText: 'Bonjour tout le monde' });
    await expect(received).toBeVisible();
    await received.getByRole('button', { name: 'Message actions' }).click();
    await bob.page.getByRole('menuitem', { name: 'Translate', exact: true }).click();
    await received.getByRole('combobox', { name: 'Translate this message to' }).selectOption({ label: 'English' });
    await expect(received.getByText('[English] Bonjour tout le monde')).toBeVisible();
    await expect(received.getByText('Translated to English')).toBeVisible();
    await received.getByRole('button', { name: 'Show original' }).click();
    await expect(received.getByText('Bonjour tout le monde', { exact: true })).toBeVisible();
    await expect(aliceLog.getByText('[English] Bonjour tout le monde')).toHaveCount(0); // local to Bob
    expect(fakeAI.completions('translate')).toHaveLength(2);
  });

  test('the meeting summary streams, shows the four sections and downloads as a Markdown file', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const bob = await participantAt(server, 'Bob');
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    // there is no speech recognition in headless Chromium: the material of the summary is the chat
    const chat = await openTabularium(alice, 'Chat');
    await chat.getByRole('textbox', { name: 'Message' }).fill('We decided to ship the release on Friday');
    await chat.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(chat.getByRole('log', { name: 'Chat messages' }).getByText('We decided to ship the release on Friday')).toBeVisible();

    const drawer = await assistant(alice);
    await drawer.getByRole('button', { name: 'Summary', exact: true }).click();
    const panel = drawer.getByRole('region', { name: 'Meeting summary' });
    await expect(panel.getByRole('switch', { name: 'Include the chat messages' })).toBeChecked();
    await panel.getByRole('button', { name: 'Confirm and summarize' }).click();

    for (const heading of ['Executive summary', 'Decisions', 'Action items', 'Open questions']) {
      await expect(panel.getByRole('heading', { name: heading })).toBeVisible({ timeout: 30_000 });
    }
    const [summaryRequest] = fakeAI.completions('summary');
    const messages = (summaryRequest?.body as { messages: { role: string; content: string }[] }).messages;
    expect(messages.some((m) => m.role === 'user' && m.content.includes('We decided to ship the release on Friday')), 'the chat went upstream as data').toBe(true);

    const [download] = await Promise.all([alice.page.waitForEvent('download'), panel.getByRole('button', { name: 'Download .md' }).click()]);
    expect(download.suggestedFilename()).toMatch(/\.md$/);
    const markdown = readFileSync(await download.path(), 'utf8');
    const order = ['## Executive summary', '## Decisions', '## Action items', '## Open questions'].map((h) => markdown.indexOf(h));
    expect(order.every((i) => i >= 0), 'all four headings are in the file').toBe(true);
    expect([...order].sort((a, b) => a - b), 'in this order').toEqual(order);
    expect(markdown).toContain('Ship on Friday.');
  });

  test('assistant settings: keyboard navigation of the tabs, the server provider and its models, and no serious accessibility violation', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    await alice.join(roomSlug);
    const drawer = await assistant(alice);
    await drawer.getByRole('button', { name: 'Assistant settings' }).click();
    const modal = alice.page.getByRole('dialog', { name: 'Assistant settings' });
    await expect(modal).toBeVisible();

    // tabs: arrows move between the two sources, Home and End jump
    const serverTab = modal.getByRole('tab', { name: 'Server providers' });
    const customTab = modal.getByRole('tab', { name: 'Custom endpoint' });
    await expect(serverTab).toHaveAttribute('aria-selected', 'true');
    await serverTab.focus();
    await alice.page.keyboard.press('ArrowRight');
    await expect(customTab).toBeFocused();
    await expect(customTab).toHaveAttribute('aria-selected', 'true');
    await alice.page.keyboard.press('Home');
    await expect(serverTab).toBeFocused();
    await expect(serverTab).toHaveAttribute('aria-selected', 'true');

    // the server provider is the configured one, with its models from the static list
    await expect(modal.getByRole('radio', { name: /^Fake LLM/ })).toBeChecked();
    const model = modal.getByRole('combobox', { name: 'Model' }); // a text input with a datalist of the provider's models
    await expect(model).toHaveValue('fake-1');
    await expect.poll(() => modal.locator('datalist option').evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value)), { message: 'the models of the provider' }).toEqual(['fake-1', 'fake-2']);
    await model.fill('gpt-unknown');
    await expect(modal.getByText('This model is not in the list of the provider')).toBeVisible();
    await model.fill('fake-2');
    await expect(modal.getByText('This model is not in the list of the provider')).toHaveCount(0);
    await expect(modal.getByText('No key needed')).toBeVisible();
    await modal.getByRole('button', { name: 'Test connection & fetch models' }).click();
    await expect(modal.getByText('Connected')).toBeVisible();

    // accessibility: axe on the open modal, in the dark theme (default) and in the light one
    for (const theme of ['dark', 'light'] as const) {
      await alice.page.evaluate((t) => {
        document.documentElement.dataset['theme'] = t;
      }, theme);
      // the theme switch animates colours: scan once every animation and transition of the page has finished
      await alice.page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
      const result = await new AxeBuilder({ page: alice.page }).include('[role="dialog"]').analyze();
      const serious = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serious.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(' | ')})`), `axe, ${theme} theme`).toEqual([]);
    }
  });

  test('a custom endpoint on a private network or a metadata address is refused by the SSRF guard', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    await alice.join(roomSlug);
    const drawer = await assistant(alice);
    await drawer.getByRole('button', { name: 'Assistant settings' }).click();
    const modal = alice.page.getByRole('dialog', { name: 'Assistant settings' });
    await modal.getByRole('tab', { name: 'Custom endpoint' }).click();
    const test_ = modal.getByRole('button', { name: 'Test connection & fetch models' });

    // the cloud metadata address, loopback by name and by literal, a private range, IPv6 loopback and unique-local: all refused by the
    // server (`ai.byok_url_rejected`, HTTP 400) before any connection is made, and the dialog says the address is on a private network
    for (const url of ['https://169.254.169.254/v1', 'https://localhost/v1', 'https://127.0.0.1/v1', 'https://10.0.0.5/v1', 'https://[::1]/v1', 'https://[fd00::1]/v1']) {
      await modal.getByRole('textbox', { name: 'Base URL' }).fill(url);
      const [answer] = await Promise.all([alice.page.waitForResponse((r) => r.url().endsWith('/api/v1/ai/test')), test_.click()]);
      expect(answer.status(), url).toBe(400);
      expect(((await answer.json()) as { code: string }).code, url).toBe('ai.byok_url_rejected');
      await expect(modal.getByText('This address is on a private network and is blocked by the server'), url).toBeVisible();
    }
    // plain http is refused before anything is sent (the key would travel in clear)
    await modal.getByRole('textbox', { name: 'Base URL' }).fill(`http://127.0.0.1:${String(fakeAI.port)}/v1`);
    await expect(modal.getByText('The address must start with https://')).toBeVisible();
    // and nothing of all this reached the fake provider
    expect(fakeAI.requests().filter((r) => r.path.startsWith('/v1/chat'))).toEqual([]);
  });

  test('a custom endpoint key stays out of storage unless "Remember" is on, and never reaches the signaling connection', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const KEY = 'sk-test-9f2c1d7a5b3e';
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const wire = tapWire(alice.page);
    await alice.join(roomSlug);
    const stored = (): Promise<string> =>
      alice.page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));

    const openCustom = async (): Promise<Locator> => {
      const drawer = await assistant(alice);
      await drawer.getByRole('button', { name: 'Assistant settings' }).click();
      const modal = alice.page.getByRole('dialog', { name: 'Assistant settings' });
      await modal.getByRole('tab', { name: 'Custom endpoint' }).click();
      return modal;
    };

    // without "Remember": saved for this visit, not written anywhere
    let modal = await openCustom();
    await modal.getByRole('textbox', { name: 'Base URL' }).fill('https://llm.example.com/v1');
    await modal.getByRole('textbox', { name: 'API key' }).fill(KEY);
    await modal.getByRole('combobox', { name: 'Model' }).fill('my-model');
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(modal).toHaveCount(0);
    expect(await stored(), 'the key is not in localStorage or sessionStorage').not.toContain(KEY);

    // with "Remember": it is kept in localStorage (the notice in the dialog says it is stored unencrypted), and "Forget" removes it
    modal = await openCustom();
    await modal.getByRole('textbox', { name: 'API key' }).fill(KEY);
    await modal.getByRole('switch', { name: 'Remember on this device' }).click();
    await expect(modal.getByText(/Stored unencrypted in this browser/)).toBeVisible();
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(modal).toHaveCount(0);
    expect(await stored(), 'with Remember the key is kept on this device').toContain(KEY);
    modal = await openCustom();
    await modal.getByRole('button', { name: 'Forget key and endpoint' }).click();
    expect(await stored(), 'Forget removes it').not.toContain(KEY);

    // wherever it was, it never went over the signaling connection, and never to the fake provider
    expect(wire.all()).not.toContain(KEY);
    expect(JSON.stringify(fakeAI.requests())).not.toContain(KEY);
  });

  // 03 section 5.2 and 7.3: the recipient of an outgoing translation sees "Translated from <language> · show original". The app sends only the
  // translated text (no field for the source language in `chat.msg` / `chat.relay`): a contract change in `protocol`, tracked as debt.
  test.fixme('chat translation: the recipient of an outgoing translation sees "Translated from French" and can show the original (03 §5.2, §7.3)', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const bob = await participantAt(server, 'Bob');
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const aliceChat = await openTabularium(alice, 'Chat');
    const bobChat = await openTabularium(bob, 'Chat');
    await aliceChat.getByRole('textbox', { name: 'Message' }).fill('Good morning everyone');
    await aliceChat.getByRole('button', { name: 'Translate your message' }).click();
    await aliceChat.getByRole('combobox', { name: 'Translate your message to' }).selectOption({ label: 'Français' });
    await aliceChat.getByRole('button', { name: 'Send', exact: true }).click();
    const received = bobChat.getByRole('log', { name: 'Chat messages' }).getByRole('listitem').filter({ hasText: '[French] Good morning everyone' });
    await expect(received.getByText(/Translated from/)).toBeVisible();
    await received.getByRole('button', { name: 'Show original' }).click();
    await expect(received.getByText('Good morning everyone', { exact: true })).toBeVisible();
  });

  test('BYOK positive: a custom endpoint allowed by the operator is tested (latency, models), saved and used with the user\'s key', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const KEY = 'sk-byok-7d41a9c05e22';
    const server = await aedes(aiYaml(fakeAI, { byokToFake: true }));
    const alice = await participantAt(server, 'Alice');
    const wire = tapWire(alice.page);
    await alice.join(roomSlug);
    const drawer = await assistant(alice);
    await drawer.getByRole('button', { name: 'Assistant settings' }).click();
    const modal = alice.page.getByRole('dialog', { name: 'Assistant settings' });
    await modal.getByRole('tab', { name: 'Custom endpoint' }).click();
    await modal.getByRole('textbox', { name: 'Base URL' }).fill(fakeAI.baseURL);
    await modal.getByRole('textbox', { name: 'API key' }).fill(KEY);
    await modal.getByRole('button', { name: 'Test connection & fetch models' }).click();
    await expect(modal.getByText('Connected')).toBeVisible();
    await expect(modal.getByText('2 models')).toBeVisible();
    await expect(modal.getByText(/^\d+ ms$/)).toBeVisible();
    const probe = fakeAI.requests().find((r) => r.path === '/v1/models' && r.authorization === `Bearer ${KEY}`);
    expect(probe, 'the probe reached the fake with the user key').toBeDefined();

    await modal.getByRole('combobox', { name: 'Model' }).fill('fake-2');
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(modal).toHaveCount(0);

    await ask(drawer, 'Through my own endpoint');
    await expect(drawer.getByRole('log', { name: 'Assistant conversation' }).getByText('Fake answer to: Through my own endpoint')).toBeVisible();
    await expect(drawer.getByText('Custom endpoint').first()).toBeVisible();
    const [chat] = fakeAI.completions('chat');
    expect(chat?.authorization, 'the upstream got the user key').toBe(`Bearer ${KEY}`);
    expect((chat?.body as { model: string }).model).toBe('fake-2');
    expect(wire.all(), 'the key never travelled on the signaling connection').not.toContain(KEY);
    expect(await alice.page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]))).not.toContain(KEY);
  });

  test('"@ai" in the chat composer asks the assistant privately and the answer lands in the assistant tab', async ({ aedes, fakeAI, participantAt, roomSlug }) => {
    test.setTimeout(90_000);
    const server = await aedes(aiYaml(fakeAI));
    const alice = await participantAt(server, 'Alice');
    const bob = await participantAt(server, 'Bob');
    await alice.join(roomSlug);
    await bob.join(roomSlug);
    const chat = await openTabularium(alice, 'Chat');
    const bobChat = await openTabularium(bob, 'Chat');
    await chat.getByRole('textbox', { name: 'Message' }).fill('@ai what is the capital of France');
    await chat.getByRole('button', { name: 'Send', exact: true }).click();
    const panel = await assistant(alice);
    await expect(panel.getByRole('log', { name: 'Assistant conversation' }).getByText('Fake answer to: what is the capital of France')).toBeVisible();
    const [asked] = fakeAI.completions('chat');
    expect((asked?.body as { messages: { role: string; content: string }[] }).messages.at(-1)?.content, 'the "@ai" prefix is not part of the question').toBe('what is the capital of France');
    // a private question is not a chat message: Bob's chat has nothing
    await expect(bobChat.getByText('capital of France')).toHaveCount(0);
    await openTabularium(bob, 'Chat');
    await expect(bobChat.getByRole('log', { name: 'Chat messages' }).getByText('capital of France')).toHaveCount(0);
  });
});
