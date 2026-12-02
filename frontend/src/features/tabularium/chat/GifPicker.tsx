import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { getChat, getChatExtras, type GifItem } from '../../../app/services';
import { useI18n } from '../../../i18n/react';
import { Button } from '../../../ui/Button';
import { Spinner } from '../../../ui/Spinner';
import { SearchIcon } from '../../../ui/icons';
import { reportExtra, useGifAvailable } from './extrasState';

/** Wait after the last key before the search goes out. */
export const GIF_DEBOUNCE_MS = 300;
const QUERY_MAX = 100;

export interface GifPickerProps {
  /** `all`, or the peer id of a private conversation. */
  conversation: string;
  /** The picker closes (a GIF was sent, or Escape). */
  onClose: () => void;
  /** The send was refused (text already localised by the caller's `failureText`). */
  onFailed?: (code: string) => void;
}

/**
 * The GIF panel of the message box (P5-T03). With an empty search it shows the trending GIFs; typing searches (debounced, the request
 * in flight is cancelled by the next). The grid scrolls and "Load more" asks for the next page. Pictures come from the CDN of the
 * allow-list only (the client drops anything else) and the attribution the server sends is always shown. A GIF is sent as a chat
 * message of kind `gif`; Escape closes the panel.
 */
export function GifPicker({ conversation, onClose, onFailed }: GifPickerProps) {
  const { t } = useI18n();
  const available = useGifAvailable();
  const searchId = useId();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<GifItem[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [attribution, setAttribution] = useState('');
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const controller = useRef<AbortController | null>(null);
  // a change of language must not re-run a search outside the debounce: `load` reads the current `t` through a ref
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  });
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(
    async (q: string, page: number): Promise<void> => {
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      setLoading(true);
      const outcome = await getChatExtras().gifs(q, page, abort.signal);
      if (abort.signal.aborted) return;
      setLoading(false);
      if (!reportExtra(outcome, 'gif', tRef.current)) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setItems((current) => (page === 1 ? outcome.value.items : [...current, ...outcome.value.items]));
      setNext(outcome.value.nextPage);
      setAttribution(outcome.value.attribution);
    },
    [],
  );

  // the first page and every new search (debounced); the timer and the request go with the component
  const first = useRef(true);
  useEffect(() => {
    const wait = first.current ? 0 : GIF_DEBOUNCE_MS;
    first.current = false;
    const timer = setTimeout(() => {
      void load(query.trim(), 1);
    }, wait);
    return () => {
      clearTimeout(timer);
    };
  }, [query, load]);
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  useEffect(() => {
    input.current?.focus();
  }, []);

  if (!available) return null;

  const pick = (item: GifItem): void => {
    const text = item.title !== '' ? item.title : t('GIF', { ns: 'labels' });
    void getChat()
      .send(conversation === 'all' ? { text, gifUrl: item.url } : { text, gifUrl: item.url, to: conversation })
      .then((result) => {
        if (!result.ok && result.code !== 'undelivered') onFailed?.(result.code);
      });
    onClose();
  };

  return (
    <section
      className="ae-chat__gif"
      aria-label={t('GIF search', { ns: 'labels' })}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <label htmlFor={searchId} className="ae-visually-hidden">
        {t('Search GIFs', { ns: 'labels' })}
      </label>
      <div className="ae-chat__gif-search">
        <SearchIcon size={14} aria-hidden="true" />
        <input
          ref={input}
          id={searchId}
          type="search"
          className="ae-chat__gif-input"
          value={query}
          maxLength={QUERY_MAX}
          placeholder={t('Search GIFs', { ns: 'labels' })}
          autoComplete="off"
          onChange={(e) => {
            setQuery(e.currentTarget.value);
          }}
        />
      </div>
      <ul className="ae-chat__gif-grid" aria-label={query.trim() === '' ? t('Trending GIFs', { ns: 'labels' }) : t('GIF results', { ns: 'labels' })} aria-busy={loading}>
        {items.map((item) => (
          <li key={item.id} className="ae-chat__gif-cell">
            <button
              type="button"
              className="ae-chat__gif-pick"
              aria-label={item.title !== '' ? item.title : t('GIF', { ns: 'labels' })}
              onClick={() => {
                pick(item);
              }}
            >
              <img src={item.previewUrl} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} />
            </button>
          </li>
        ))}
      </ul>
      {loading && <Spinner label={t('Loading', { ns: 'labels' })} />}
      {!loading && !failed && items.length === 0 && <p className="ae-chat__gif-empty">{t('No GIFs found', { ns: 'labels' })}</p>}
      {failed && !loading && <p className="ae-chat__gif-empty" role="status">{t('GIFs could not be loaded. Try again.', { ns: 'toasts' })}</p>}
      <div className="ae-chat__gif-foot">
        {next !== null && (
          <Button
            variant="ghost"
            size="sm"
            disabled={loading}
            onClick={() => {
              void load(query.trim(), next);
            }}
          >
            {t('Load more', { ns: 'buttons' })}
          </Button>
        )}
        <span className="ae-chat__gif-attribution">{attribution}</span>
      </div>
    </section>
  );
}
