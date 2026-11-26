import { useCallback, useEffect, useState } from 'react';
import type { BookmarkView } from '@kyc/contracts';
import { api, ApiError } from '../../api/client';
import { queries } from '../../state/queryCache';
import { EmptyState, ErrorState, Skeleton } from '../ui';

/*
 * One bookmark list per repository, shared by the list and the Bookmark button (through the query cache), and
 * refreshed everywhere when a bookmark is saved or removed.
 */
const listeners = new Set<() => void>();
const bookmarksKey = (repositoryId: string) => `bookmarks:${repositoryId}`;

/** A bookmark was saved or removed: drop the cached list and let every mounted view fetch it again. */
export function bookmarksChanged(repositoryId: string) {
  queries.invalidate(bookmarksKey(repositoryId));
  for (const l of listeners) l();
}

function useBookmarkList(repositoryId: string) {
  const [items, setItems] = useState<BookmarkView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [n, setN] = useState(0);
  const reload = useCallback(() => setN((x) => x + 1), []);
  useEffect(() => {
    listeners.add(reload);
    return () => {
      listeners.delete(reload);
    };
  }, [reload]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    queries
      .get(bookmarksKey(repositoryId), () =>
        api.bookmarks(repositoryId).catch((e: unknown) => {
          // A shared snapshot (not yours) has no bookmarks to show.
          if (e instanceof ApiError && e.status === 404) return { bookmarks: [] as BookmarkView[] };
          throw e;
        }),
      )
      .then((r) => !cancelled && setItems(r.bookmarks))
      .catch(() => !cancelled && setError(true))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [repositoryId, n]);
  return { items, loading, error, reload };
}

/** The learner's bookmarks in this repository (P3.4). Opening one goes to it in Explore. */
export function Bookmarks({
  repositoryId,
  onOpen,
  compact,
}: {
  repositoryId: string;
  onOpen: (path: string, line: number, label: string) => void;
  /** A short list (Explore's start page) instead of the project section. */
  compact?: boolean;
}) {
  const { items, loading, error: loadError, reload } = useBookmarkList(repositoryId);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // The compact list (Explore's start page) shows only bookmarks that exist, or a failure to load them.
  if (compact && !loadError && (!items || items.length === 0)) return null;
  const H = compact ? 'h3' : 'h2';
  return (
    <section className="section" id="bookmarks" aria-labelledby={compact ? 'bm-c-h' : 'bm-h'}>
      <H id={compact ? 'bm-c-h' : 'bm-h'} className={compact ? undefined : 'section-h'}>
        Your bookmarks
      </H>
      {!compact && <p className="section-lede">Places in the code you saved to come back to.</p>}
      {loadError && <ErrorState message="Could not load your bookmarks." onAction={reload} />}
      {!loadError && !items && loading && <Skeleton lines={3} />}
      {removeError && <p className="muted">{removeError}</p>}
      {!loadError && items && items.length === 0 && (
        <EmptyState title="No bookmarks yet">
          While reading code in Learn or Explore, use Bookmark above the code to save the place.
        </EmptyState>
      )}
      <ul className="start-list">
        {(items ?? []).map((b) => (
          <li key={b.id}>
            <button
              type="button"
              className="link"
              onClick={() => onOpen(b.path, b.startLine ?? 1, b.label ?? b.path.split('/').pop() ?? b.path)}
            >
              {b.label ?? b.path}
            </button>{' '}
            <span className="path">
              {b.path}
              {b.startLine ? `:${b.startLine}` : ''}
            </span>
            <button
              type="button"
              className="btn btn-small btn-quiet"
              aria-label={`Remove bookmark ${b.label ?? b.path}`}
              onClick={() =>
                void api
                  .deleteBookmark(b.id)
                  .then(() => {
                    setRemoveError(null);
                    bookmarksChanged(repositoryId);
                  })
                  .catch(() => setRemoveError('Could not remove that bookmark.'))
              }
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Bookmark the current stop. */
export function BookmarkButton({
  repositoryId,
  commitSha,
  stop,
}: {
  repositoryId: string;
  commitSha: string | null;
  stop: { path: string; startLine: number; endLine: number; symbolKey: string | null; label: string };
}) {
  const [state, setState] = useState<'idle' | 'saved' | 'error'>('idle');
  useEffect(() => setState('idle'), [stop.path, stop.startLine, stop.endLine]);
  const { items } = useBookmarkList(repositoryId);
  // Already saved (here or earlier): show it as bookmarked instead of offering to save it again.
  const exists = (items ?? []).some(
    (b) =>
      b.path === stop.path && b.startLine === stop.startLine && (b.endLine ?? b.startLine) === stop.endLine,
  );
  const saved = state === 'saved' || exists;
  return (
    <button
      type="button"
      className="btn btn-small"
      aria-pressed={saved}
      onClick={() =>
        !saved &&
        void api
          .saveBookmark(repositoryId, {
            path: stop.path,
            symbolKey: stop.symbolKey,
            startLine: stop.startLine,
            endLine: stop.endLine,
            commitSha: commitSha && /^[0-9a-f]{40}$/.test(commitSha) ? commitSha : null,
            label: stop.label,
          })
          .then(() => {
            setState('saved');
            bookmarksChanged(repositoryId);
          })
          .catch(() => setState('error'))
      }
    >
      <span aria-hidden="true">{saved ? '★' : '☆'}</span>
      {saved ? 'Bookmarked' : state === 'error' ? "Couldn't bookmark" : 'Bookmark'}
    </button>
  );
}
