import type { ReactNode } from 'react';

import './settings.css';

/** A titled block of a settings tab. The heading names the region for assistive technology. */
export function SettingsSection({ id, title, hint, children }: { id: string; title: string; hint?: string; children: ReactNode }) {
  const titleId = `st-${id}-title`;
  return (
    <section className="st-section" aria-labelledby={titleId}>
      <h3 id={titleId} className="st-section__title">
        {title}
      </h3>
      {hint === undefined ? null : <p className="st-hint">{hint}</p>}
      {children}
    </section>
  );
}

/** One line of a tab: a label on one side, its control on the other. */
export function SettingsRow({ label, hint, children, id }: { label: ReactNode; hint?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <div className="st-row">
      <div className="st-row__text">
        <span className="st-row__label" id={id}>
          {label}
        </span>
        {hint === undefined ? null : <span className="st-hint">{hint}</span>}
      </div>
      <div className="st-row__control">{children}</div>
    </div>
  );
}
