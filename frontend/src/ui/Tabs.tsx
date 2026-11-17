import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import './Tabs.css';
import { cx } from './internal/cx';
import { isRtl } from './internal/direction';

interface TabsContextValue {
  baseId: string;
  value: string;
  select: (value: string) => void;
  activation: 'auto' | 'manual';
  /** Tab that takes the Tab-key stop while no enabled tab is selected (so the list is never unreachable). */
  fallbackValue: string | null;
}
const TabsContext = createContext<TabsContextValue | null>(null);

function useTabs(): TabsContextValue {
  const context = useContext(TabsContext);
  if (context === null) throw new Error('Tab, TabList and TabPanel must be rendered inside <Tabs>');
  return context;
}

/** Tab values become part of DOM ids. */
const idPart = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_');

export interface TabsProps {
  /** Selected tab. Controlled; for an uncontrolled use pass `defaultValue` instead. */
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** `auto` (default): arrow keys select as they move focus. `manual`: arrows move focus, Enter/Space select. */
  activation?: 'auto' | 'manual';
  className?: string;
  /** A `TabList` and one `TabPanel` per tab. */
  children: ReactNode;
}

/** Tabs (WAI-ARIA tabs pattern) built as `<Tabs><TabList label="..."><Tab value="a">A</Tab>...</TabList><TabPanel value="a">...</TabPanel></Tabs>`. */
export function Tabs({ value, defaultValue = '', onValueChange, activation = 'auto', className, children }: TabsProps) {
  const baseId = useId();
  const [inner, setInner] = useState(defaultValue);
  const current = value ?? inner;
  const select = (next: string) => {
    if (value === undefined) setInner(next);
    if (next !== current) onValueChange?.(next);
  };
  return (
    <TabsContext.Provider value={{ baseId, value: current, select, activation, fallbackValue: null }}>
      <div className={cx('ae-tabs', className)}>{children}</div>
    </TabsContext.Provider>
  );
}

export interface TabListProps {
  /** Accessible name of the tab list (already translated). */
  label: string;
  children: ReactNode;
  className?: string;
}

export function TabList({ label, children, className }: TabListProps) {
  const parent = useTabs();
  const { select, activation } = parent;
  const ref = useRef<HTMLDivElement>(null);
  const [fallbackValue, setFallbackValue] = useState<string | null>(null);

  // `value` may name no tab (an empty default, a disabled or removed tab): the first enabled tab is then the Tab stop.
  useLayoutEffect(() => {
    const tabs = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const hasSelected = tabs.some((tab) => tab.getAttribute('aria-selected') === 'true' && !tab.disabled);
    setFallbackValue(hasSelected ? null : (tabs.find((tab) => !tab.disabled)?.dataset['value'] ?? null));
    // The tab set (children) and the selection are what the answer depends on; an unchanged answer bails out of the update.
  }, [children, parent.value]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const tabs = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ?? []);
    const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const rtl = isRtl(event.currentTarget);
    const forward = rtl ? 'ArrowLeft' : 'ArrowRight';
    const backward = rtl ? 'ArrowRight' : 'ArrowLeft';
    let next: number;
    if (event.key === forward) next = (index + 1) % tabs.length;
    else if (event.key === backward) next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const target = tabs[next];
    target?.focus();
    // `auto` activation: focus and selection travel together.
    if (activation === 'auto' && target?.dataset['value'] !== undefined) select(target.dataset['value']);
  };

  return (
    <TabsContext.Provider value={{ ...parent, fallbackValue }}>
      <div ref={ref} role="tablist" aria-label={label} aria-orientation="horizontal" className={cx('ae-tabs__list', className)} onKeyDown={onKeyDown}>
        {children}
      </div>
    </TabsContext.Provider>
  );
}

export interface TabProps {
  value: string;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
}

export function Tab({ value, disabled = false, children, className }: TabProps) {
  const { baseId, value: selectedValue, select, fallbackValue } = useTabs();
  const selected = value === selectedValue;
  return (
    <button
      type="button"
      role="tab"
      id={`${baseId}-tab-${idPart(value)}`}
      data-value={value}
      aria-selected={selected}
      aria-controls={`${baseId}-panel-${idPart(value)}`}
      tabIndex={selected || value === fallbackValue ? 0 : -1}
      disabled={disabled}
      className={cx('ae-tabs__tab', className)}
      onClick={() => {
        select(value);
      }}
    >
      {children}
    </button>
  );
}

export interface TabPanelProps {
  value: string;
  /** Keep the panel in the DOM (hidden) while it is not selected. Default false: only the selected panel renders. */
  keepMounted?: boolean;
  children: ReactNode;
  className?: string;
}

export function TabPanel({ value, keepMounted = false, children, className }: TabPanelProps) {
  const { baseId, value: selectedValue } = useTabs();
  const selected = value === selectedValue;
  if (!selected && !keepMounted) return null;
  return (
    <div
      role="tabpanel"
      id={`${baseId}-panel-${idPart(value)}`}
      aria-labelledby={`${baseId}-tab-${idPart(value)}`}
      hidden={!selected}
      tabIndex={0}
      className={cx('ae-tabs__panel', className)}
    >
      {children}
    </div>
  );
}
