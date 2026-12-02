import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadBrand } from '../../app/brand';
import { resetI18n } from '../../i18n';
import { AppSwitcher } from './AppSwitcher';

afterEach(() => {
  cleanup();
  resetI18n();
  vi.restoreAllMocks();
});

async function brandWith(appSwitcher: unknown): Promise<void> {
  await act(async () => {
    await loadBrand({
      fetch: (() => Promise.resolve(new Response(JSON.stringify({ message: { app: { name: 'Acme' }, appSwitcher } })))) as unknown as typeof fetch,
      storage: null,
    });
  });
}

describe('AppSwitcher (brand.app_switcher)', () => {
  it('renders nothing when the operator listed no app', async () => {
    await brandWith({});
    const { container } = render(<AppSwitcher />);
    expect(container.innerHTML).toBe('');
  });

  it('is a menu of the configured apps; choosing one opens it in a new tab without opener or referrer', async () => {
    await brandWith({ enabled: 'true', url: 'https://docs.example.org', label: 'Docs', wiki_url: 'https://wiki.example.org' });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<AppSwitcher />);
    const trigger = screen.getByRole('button', { name: 'Other apps' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    await userEvent.click(trigger);
    expect(screen.getAllByRole('menuitem').map((e) => e.textContent)).toEqual(['Docs', 'wiki.example.org']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Docs' }));
    expect(open).toHaveBeenCalledWith('https://docs.example.org/', '_blank', 'noopener,noreferrer');
  });

  it('a label is text, never markup, and an unsafe URL never gets a menu entry', async () => {
    await brandWith({ enabled: 'true', url: 'https://ok.example.org', label: '<img src=x onerror=alert(1)>', bad_url: 'javascript:alert(1)' });
    render(<AppSwitcher />);
    await userEvent.click(screen.getByRole('button', { name: 'Other apps' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByRole('menuitem').textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('is operable from the keyboard', async () => {
    await brandWith({ enabled: 'true', url: 'https://docs.example.org', label: 'Docs' });
    vi.spyOn(window, 'open').mockReturnValue(null);
    render(<AppSwitcher />);
    const trigger = screen.getByRole('button', { name: 'Other apps' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement?.textContent).toBe('Docs');
    await userEvent.keyboard('{Escape}');
    expect(document.activeElement).toBe(trigger);
  });
});
