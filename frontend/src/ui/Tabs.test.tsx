import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tab, TabList, TabPanel, Tabs } from './Tabs';

afterEach(cleanup);

function Example({ activation, onValueChange }: { activation?: 'auto' | 'manual'; onValueChange?: (v: string) => void }) {
  return (
    <Tabs defaultValue="chat" {...(activation === undefined ? {} : { activation })} {...(onValueChange === undefined ? {} : { onValueChange })}>
      <TabList label="Tabularium sections">
        <Tab value="chat">Chat</Tab>
        <Tab value="files">Files</Tab>
        <Tab value="people" disabled>
          People
        </Tab>
        <Tab value="notes">Notes</Tab>
      </TabList>
      <TabPanel value="chat">chat panel</TabPanel>
      <TabPanel value="files">files panel</TabPanel>
      <TabPanel value="notes">notes panel</TabPanel>
    </Tabs>
  );
}

describe('Tabs', () => {
  it('has the tabs roles: tablist with a name, tabs with aria-selected/controls, a labelled tabpanel', () => {
    render(<Example />);
    expect(screen.getByRole('tablist', { name: 'Tabularium sections' })).toBeTruthy();
    const chat = screen.getByRole('tab', { name: 'Chat' });
    expect(chat.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('false');
    const panel = screen.getByRole('tabpanel', { name: 'Chat' });
    expect(chat.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(chat.id);
    expect(screen.queryByText('files panel')).toBeNull();
  });

  it('uses a roving tabindex: only the selected tab is in the Tab order', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Example />
        <button>after</button>
      </div>,
    );
    expect(screen.getByRole('tab', { name: 'Chat' }).tabIndex).toBe(0);
    expect(screen.getByRole('tab', { name: 'Files' }).tabIndex).toBe(-1);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Chat' }));
    await user.tab(); // into the panel (focusable) or past the list, never onto another tab
    expect(document.activeElement).not.toBe(screen.getByRole('tab', { name: 'Files' }));
  });

  it('selects on click', async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<Example onValueChange={onValueChange} />);
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    expect(onValueChange).toHaveBeenCalledWith('files');
    expect(screen.getByRole('tabpanel', { name: 'Files' }).textContent).toBe('files panel');
  });

  it('auto activation: arrows move focus and select, wrapping and skipping disabled tabs; Home and End jump', async () => {
    const user = userEvent.setup();
    render(<Example />);
    await user.tab();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Files' }));
    expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowRight}'); // People is disabled
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Notes' }));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Chat' }));
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Notes' }));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Chat' }));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Notes' }));
    expect(screen.getByRole('tabpanel', { name: 'Notes' })).toBeTruthy();
  });

  it('mirrors the arrow keys in a right-to-left document (ArrowLeft goes forward)', async () => {
    const user = userEvent.setup();
    render(
      <div dir="rtl">
        <Example />
      </div>,
    );
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Chat' }));
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Files' }));
    expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Chat' }));
    await user.keyboard('{ArrowRight}'); // backward from the first wraps to the last enabled tab
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Notes' }));
  });

  it('manual activation: arrows only move focus, Enter and Space select', async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<Example activation="manual" onValueChange={onValueChange} />);
    await user.tab();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Files' }));
    expect(onValueChange).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onValueChange).toHaveBeenCalledWith('files');
    expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true');
  });

  it('can be controlled from outside', async () => {
    const user = userEvent.setup();
    function Controlled() {
      const [value, setValue] = useState('files');
      return (
        <Tabs value={value} onValueChange={setValue}>
          <TabList label="t">
            <Tab value="chat">Chat</Tab>
            <Tab value="files">Files</Tab>
          </TabList>
          <TabPanel value="chat">chat panel</TabPanel>
          <TabPanel value="files">files panel</TabPanel>
        </Tabs>
      );
    }
    render(<Controlled />);
    expect(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true');
    await user.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByRole('tabpanel', { name: 'Chat' })).toBeTruthy();
  });

  it('keepMounted keeps the hidden panel in the DOM, hidden from assistive technology', () => {
    render(
      <Tabs defaultValue="a">
        <TabList label="t">
          <Tab value="a">A</Tab>
          <Tab value="b">B</Tab>
        </TabList>
        <TabPanel value="a">first</TabPanel>
        <TabPanel value="b" keepMounted>
          second
        </TabPanel>
      </Tabs>,
    );
    expect(screen.getByText('second').hasAttribute('hidden')).toBe(true);
    expect(screen.queryByRole('tabpanel', { name: 'B' })).toBeNull();
  });

  it('keeps the list reachable by keyboard when no enabled tab is selected (empty value, disabled selection)', async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="">
        <TabList label="t">
          <Tab value="a" disabled>
            A
          </Tab>
          <Tab value="b">B</Tab>
          <Tab value="c">C</Tab>
        </TabList>
      </Tabs>,
    );
    expect(screen.getByRole('tab', { name: 'B' }).tabIndex).toBe(0);
    expect(screen.getByRole('tab', { name: 'C' }).tabIndex).toBe(-1);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'B' }));
  });

  it('builds valid ids from values with spaces and symbols', () => {
    render(
      <Tabs defaultValue="a b/c">
        <TabList label="t">
          <Tab value="a b/c">X</Tab>
        </TabList>
        <TabPanel value="a b/c">p</TabPanel>
      </Tabs>,
    );
    expect(screen.getByRole('tab').id).not.toMatch(/\s|\//);
    expect(screen.getByRole('tabpanel', { name: 'X' })).toBeTruthy();
  });
});
