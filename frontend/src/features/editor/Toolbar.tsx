import { useEffect, useRef, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';

import { useI18n } from '../../i18n/react';
import { Menu, MenuRadioItem } from '../../ui/Menu';
import { ALIGN_KEYS, BG_COLOR_KEYS, TEXT_COLOR_KEYS, type AlignKey, type BgColorKey, type TextColorKey } from './palette';

/**
 * Roving tabindex for a `role="toolbar"`: one tab stop, Left/Right (Up/Down are left to menus) move between the
 * `[data-ae-tb]` controls, Home/End jump. Only events that start on one of the toolbar's own controls count (the
 * items of an open menu live in a portal but bubble through React).
 */
export function useRovingToolbar() {
  const ref = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLElement | null>(null);
  const items = (): HTMLElement[] => [...(ref.current?.querySelectorAll<HTMLElement>('[data-ae-tb]') ?? [])].filter((el) => !(el as HTMLButtonElement).disabled);
  const apply = (): void => {
    const list = [...(ref.current?.querySelectorAll<HTMLElement>('[data-ae-tb]') ?? [])];
    const enabled = list.filter((el) => !(el as HTMLButtonElement).disabled);
    const current = activeRef.current !== null && enabled.includes(activeRef.current) ? activeRef.current : (enabled[0] ?? null);
    for (const el of list) el.tabIndex = el === current ? 0 : -1;
  };
  useEffect(apply);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    if (!ref.current?.contains(target) || !target.hasAttribute('data-ae-tb')) return;
    const list = items();
    const i = list.indexOf(target);
    if (i < 0) return;
    const rtl = getComputedStyle(ref.current).direction === 'rtl';
    let next = -1;
    if (e.key === 'ArrowRight') next = rtl ? i - 1 : i + 1;
    else if (e.key === 'ArrowLeft') next = rtl ? i + 1 : i - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    else return;
    e.preventDefault();
    const el = list[(next + list.length) % list.length];
    if (el) {
      activeRef.current = el;
      el.focus();
    }
  };
  const onFocus = (e: React.FocusEvent<HTMLDivElement>): void => {
    const t = e.target as HTMLElement;
    if (t.hasAttribute('data-ae-tb')) {
      activeRef.current = t;
      apply();
    }
  };
  return { ref, onKeyDown, onFocus };
}

interface ToolButtonProps {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  children: ReactNode;
  ref?: Ref<HTMLButtonElement>;
  /** Injected by `Menu` on its trigger. */
  [key: string]: unknown;
}

function ToolButton({ label, pressed, disabled, onPress, children, ref, ...rest }: ToolButtonProps) {
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      data-ae-tb=""
      className="ae-editor__tool"
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={(e) => {
        (rest['onClick'] as ((ev: unknown) => void) | undefined)?.(e);
        onPress?.();
      }}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}

export interface ToolbarProps {
  editor: Editor | null;
  /** The local user may not edit (locked): every control is disabled. */
  readOnly: boolean;
  onLink: () => void;
}

type HeadingChoice = 0 | 1 | 2 | 3;

export function Toolbar({ editor, readOnly, onLink }: ToolbarProps) {
  const { t } = useI18n();
  const roving = useRovingToolbar();
  const st = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e?.isActive('bold') ?? false,
      italic: e?.isActive('italic') ?? false,
      underline: e?.isActive('underline') ?? false,
      strike: e?.isActive('strike') ?? false,
      code: e?.isActive('code') ?? false,
      bullet: e?.isActive('bulletList') ?? false,
      ordered: e?.isActive('orderedList') ?? false,
      task: e?.isActive('taskList') ?? false,
      quote: e?.isActive('blockquote') ?? false,
      codeBlock: e?.isActive('codeBlock') ?? false,
      link: e?.isActive('link') ?? false,
      heading: (([1, 2, 3] as const).find((l) => e?.isActive('heading', { level: l }) === true) ?? 0),
      textColor: (TEXT_COLOR_KEYS.find((k) => e?.isActive('textColor', { value: k }) === true) ?? null),
      bgColor: (BG_COLOR_KEYS.find((k) => e?.isActive('bgColor', { value: k }) === true) ?? null),
      align: (ALIGN_KEYS.find((k) => e?.isActive({ align: k }) === true) ?? 'left'),
    }),
  });
  const off = editor === null || readOnly;
  const run = (fn: (e: Editor) => boolean): void => {
    if (editor) fn(editor);
  };

  const headingNames: Record<HeadingChoice, string> = {
    0: t('Paragraph', { ns: 'labels' }),
    1: t('Heading 1', { ns: 'labels' }),
    2: t('Heading 2', { ns: 'labels' }),
    3: t('Heading 3', { ns: 'labels' }),
  };
  const textColorNames: Record<TextColorKey, string> = {
    primary: t('Green', { ns: 'labels' }),
    warn: t('Ochre', { ns: 'labels' }),
    danger: t('Terracotta', { ns: 'labels' }),
    muted: t('Grey', { ns: 'labels' }),
  };
  const bgColorNames: Record<BgColorKey, string> = {
    primary: t('Green', { ns: 'labels' }),
    warn: t('Ochre', { ns: 'labels' }),
    danger: t('Terracotta', { ns: 'labels' }),
    surface: t('Stone', { ns: 'labels' }),
  };
  const alignNames: Record<AlignKey, string> = {
    left: t('Align left', { ns: 'labels' }),
    center: t('Align centre', { ns: 'labels' }),
    right: t('Align right', { ns: 'labels' }),
    justify: t('Justify', { ns: 'labels' }),
  };

  return (
    <div role="toolbar" aria-label={t('Text formatting', { ns: 'labels' })} aria-orientation="horizontal" className="ae-editor__toolbar" {...roving}>
      <Menu
        label={t('Heading', { ns: 'labels' })}
        trigger={
          <ToolButton label={t('Heading', { ns: 'labels' })} disabled={off}>
            H
          </ToolButton>
        }
      >
        {([0, 1, 2, 3] as const).map((l) => (
          <MenuRadioItem
            key={l}
            checked={st?.heading === l}
            onSelect={() => {
              run((e) => (l === 0 ? e.chain().focus().setParagraph().run() : e.chain().focus().setHeading({ level: l }).run()));
            }}
          >
            {headingNames[l]}
          </MenuRadioItem>
        ))}
      </Menu>
      <ToolButton label={t('Bold', { ns: 'labels' })} pressed={st?.bold ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleBold().run());
 }}>
        <b>B</b>
      </ToolButton>
      <ToolButton label={t('Italic', { ns: 'labels' })} pressed={st?.italic ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleItalic().run());
 }}>
        <i>I</i>
      </ToolButton>
      <ToolButton label={t('Underline', { ns: 'labels' })} pressed={st?.underline ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleUnderline().run());
 }}>
        <u>U</u>
      </ToolButton>
      <ToolButton label={t('Strikethrough', { ns: 'labels' })} pressed={st?.strike ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleStrike().run());
 }}>
        <s>S</s>
      </ToolButton>
      <Menu
        label={t('Text colour', { ns: 'labels' })}
        trigger={
          <ToolButton label={t('Text colour', { ns: 'labels' })} disabled={off}>
            A
          </ToolButton>
        }
      >
        <MenuRadioItem checked={st?.textColor === null} onSelect={() => {
 run((e) => e.chain().focus().unsetTextColor().run());
 }}>
          {t('Default colour', { ns: 'labels' })}
        </MenuRadioItem>
        {TEXT_COLOR_KEYS.map((k) => (
          <MenuRadioItem key={k} checked={st?.textColor === k} onSelect={() => {
 run((e) => e.chain().focus().setTextColor(k).run());
 }}>
            {textColorNames[k]}
          </MenuRadioItem>
        ))}
      </Menu>
      <Menu
        label={t('Background colour', { ns: 'labels' })}
        trigger={
          <ToolButton label={t('Background colour', { ns: 'labels' })} disabled={off}>
            Bg
          </ToolButton>
        }
      >
        <MenuRadioItem checked={st?.bgColor === null} onSelect={() => {
 run((e) => e.chain().focus().unsetBgColor().run());
 }}>
          {t('No background', { ns: 'labels' })}
        </MenuRadioItem>
        {BG_COLOR_KEYS.map((k) => (
          <MenuRadioItem key={k} checked={st?.bgColor === k} onSelect={() => {
 run((e) => e.chain().focus().setBgColor(k).run());
 }}>
            {bgColorNames[k]}
          </MenuRadioItem>
        ))}
      </Menu>
      <ToolButton label={t('Bulleted list', { ns: 'labels' })} pressed={st?.bullet ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleBulletList().run());
 }}>
        &bull;
      </ToolButton>
      <ToolButton label={t('Numbered list', { ns: 'labels' })} pressed={st?.ordered ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleOrderedList().run());
 }}>
        1.
      </ToolButton>
      <ToolButton label={t('Checklist', { ns: 'labels' })} pressed={st?.task ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleTaskList().run());
 }}>
        [x]
      </ToolButton>
      <Menu
        label={t('Alignment', { ns: 'labels' })}
        trigger={
          <ToolButton label={t('Alignment', { ns: 'labels' })} disabled={off}>
            &equiv;
          </ToolButton>
        }
      >
        {ALIGN_KEYS.map((k) => (
          <MenuRadioItem key={k} checked={st?.align === k} onSelect={() => {
 run((e) => e.chain().focus().setAlign(k).run());
 }}>
            {alignNames[k]}
          </MenuRadioItem>
        ))}
      </Menu>
      <ToolButton label={t('Quote', { ns: 'labels' })} pressed={st?.quote ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleBlockquote().run());
 }}>
        &quot;
      </ToolButton>
      <ToolButton label={t('Code', { ns: 'labels' })} pressed={st?.code ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleCode().run());
 }}>
        {'<>'}
      </ToolButton>
      <ToolButton label={t('Code block', { ns: 'labels' })} pressed={st?.codeBlock ?? false} disabled={off} onPress={() => {
 run((e) => e.chain().focus().toggleCodeBlock().run());
 }}>
        {'{ }'}
      </ToolButton>
      <ToolButton label={t('Link', { ns: 'labels' })} pressed={st?.link ?? false} disabled={off} onPress={onLink}>
        URL
      </ToolButton>
      <ToolButton label={t('Clear formatting', { ns: 'labels' })} disabled={off} onPress={() => {
 run((e) => e.chain().focus().clearNodes().unsetAllMarks().run());
 }}>
        Tx
      </ToolButton>
    </div>
  );
}

export interface DocumentActionsProps {
  canEdit: boolean;
  isPresenter: boolean;
  locked: boolean;
  onCopy: () => void;
  onSaveHtml: () => void;
  onSaveMarkdown: () => void;
  onClear: () => void;
  onToggleLock: () => void;
  onOpenForAll: () => void;
}

/** Copy, save, clear and (presenters) lock / open for everyone: a second toolbar with the same keyboard model. */
export function DocumentActions(p: DocumentActionsProps) {
  const { t } = useI18n();
  const roving = useRovingToolbar();
  return (
    <div role="toolbar" aria-label={t('Document actions', { ns: 'labels' })} aria-orientation="horizontal" className="ae-editor__toolbar ae-editor__toolbar--actions" {...roving}>
      <ToolButton label={t('Copy text', { ns: 'buttons' })} onPress={p.onCopy}>
        {t('Copy', { ns: 'buttons' })}
      </ToolButton>
      <ToolButton label={t('Save as HTML', { ns: 'buttons' })} onPress={p.onSaveHtml}>
        HTML
      </ToolButton>
      <ToolButton label={t('Save as Markdown', { ns: 'buttons' })} onPress={p.onSaveMarkdown}>
        MD
      </ToolButton>
      <ToolButton label={t('Clear document', { ns: 'buttons' })} disabled={!p.canEdit} onPress={p.onClear}>
        {t('Clear', { ns: 'buttons' })}
      </ToolButton>
      {p.isPresenter ? (
        <>
          <ToolButton label={t('Lock editing', { ns: 'buttons' })} pressed={p.locked} onPress={p.onToggleLock}>
            {t('Lock', { ns: 'buttons' })}
          </ToolButton>
          <ToolButton label={t('Open for everyone', { ns: 'buttons' })} onPress={p.onOpenForAll}>
            {t('Open for all', { ns: 'buttons' })}
          </ToolButton>
        </>
      ) : null}
    </div>
  );
}
