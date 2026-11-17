import type { ReactNode } from 'react';

import { Tab, TabList, TabPanel, Tabs } from '../../ui/Tabs';

/** One Tabularium section. Declarative: the drawer renders whatever list it is given (Chat, Files, Participants, AI, ...). */
export interface TabulariumTabDef {
  /** Stable id (`chat`, `files`, `participants`, `ai`, ...). Becomes part of DOM ids. */
  id: string;
  /** Already translated tab label. */
  label: string;
  /** Unread/attention counter shown on the tab while it is not selected (0 or undefined: no badge). */
  badge?: number | undefined;
  /** Content of the panel; rendered only while the tab is selected. */
  panel: ReactNode;
}

export interface TabulariumTabsProps {
  tabs: readonly TabulariumTabDef[];
  /** Selected tab id; an unknown id selects nothing (the first tab stays the Tab-key stop). */
  active: string;
  onSelect: (id: string) => void;
  /** Accessible name of the tab list (already translated). */
  label: string;
  /** Builds the accessible text of a badge ("3 unread"); already translated. */
  badgeLabel: (count: number, tab: TabulariumTabDef) => string;
}

/** ARIA tabs strip + panels of the Tabularium (arrows, Home/End and focus management come from `ui/Tabs`). */
export function TabulariumTabs({ tabs, active, onSelect, label, badgeLabel }: TabulariumTabsProps) {
  return (
    <Tabs value={active} onValueChange={onSelect} className="ae-tabularium__tabs">
      <TabList label={label}>
        {tabs.map((tab) => {
          const count = tab.id === active ? 0 : (tab.badge ?? 0);
          return (
            <Tab key={tab.id} value={tab.id}>
              {tab.label}
              {count > 0 && (
                <span className="ae-tabularium__badge">
                  <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
                  <span className="ae-visually-hidden">{badgeLabel(count, tab)}</span>
                </span>
              )}
            </Tab>
          );
        })}
      </TabList>
      {tabs.map((tab) => (
        <TabPanel key={tab.id} value={tab.id} className="ae-tabularium__panel">
          {tab.panel}
        </TabPanel>
      ))}
    </Tabs>
  );
}
