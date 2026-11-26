import { useRef, useState } from 'react';
import type { Depth, ErrorCode } from '@kyc/contracts';
import { api } from '../../api/client';
import { Inline } from '../../lib/inline';
import { ErrorState, Skeleton } from '../ui';

interface Answer {
  text: string;
  refs: { path: string; line: number }[];
  uncertainty: { text: string }[];
}

/**
 * "Ask about this repository": a question with no code selected. The server answers from targeted retrieval
 * (matching declarations, their verified callers and callees, a few text matches and the stored project facts);
 * every reference shown was checked against the code the model was given.
 */
export function RepoQuestion({
  snapshotId,
  depth,
  onOpenRef,
  canAsk,
}: {
  snapshotId: string;
  depth: Depth;
  onOpenRef: (path: string, line: number) => void;
  canAsk: boolean;
}) {
  const [text, setText] = useState('');
  const [asked, setAsked] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<{ code: ErrorCode; message: string; retryable: boolean } | null>(null);
  const ctl = useRef<AbortController | null>(null);

  const ask = async (q: string) => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setAsked(q);
    setState('busy');
    setAnswer(null);
    setError(null);
    let got = false;
    try {
      await api.askRepo(
        snapshotId,
        { question: q, depth },
        (m) => {
          if (m.event === 'answer') {
            got = true;
            setAnswer(m.data as unknown as Answer);
          } else if (m.event === 'error') {
            setError(m.data as unknown as { code: ErrorCode; message: string; retryable: boolean });
          }
        },
        c.signal,
      );
      setState(got ? 'done' : 'error');
    } catch (e) {
      if (c.signal.aborted) return;
      const err = e as { code?: string; message?: string; retryable?: boolean };
      setError({
        code: (err.code as ErrorCode | undefined) ?? 'AI_ERROR',
        message: err.message ?? 'Something went wrong.',
        retryable: err.retryable ?? true,
      });
      setState('error');
    }
  };

  if (!canAsk) return null;
  return (
    <section className="sec repo-question" aria-labelledby="rq-h">
      <h3 id="rq-h" className="panel-h">
        Ask about this repository
      </h3>
      <form
        className="ask"
        onSubmit={(e) => {
          e.preventDefault();
          const q = text.trim();
          if (q.length >= 3) void ask(q);
        }}
      >
        <label className="sr-only" htmlFor="rq-input">
          Your question about the repository
        </label>
        <textarea
          id="rq-input"
          rows={2}
          value={text}
          maxLength={1000}
          placeholder="e.g. Where are users saved?"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              const q = text.trim();
              if (q.length >= 3 && state !== 'busy') void ask(q);
            }
          }}
        />
        <button type="submit" className="btn" disabled={state === 'busy' || text.trim().length < 3}>
          Get answer
        </button>
      </form>
      <p className="small muted">
        Sends your question and the matching code snippets (not the whole repository) to the configured AI
        provider.
      </p>
      <div aria-live="polite">
        {state === 'busy' && (
          <div>
            <p className="muted">Looking through the code for “{asked}”…</p>
            <Skeleton lines={3} />
          </div>
        )}
        {state === 'error' && error && (
          <ErrorState
            code={error.code}
            message={error.message}
            {...(error.retryable ? { onAction: () => void ask(asked), actionLabel: 'Retry' } : {})}
          />
        )}
        {state === 'done' && answer && (
          <div className="answer">
            <p>
              <Inline text={answer.text} />
            </p>
            {answer.refs.length > 0 && (
              <ul className="bare-list">
                {answer.refs.map((r, i) => (
                  <li key={`${r.path}:${r.line}:${i}`}>
                    <button type="button" className="code-cite" onClick={() => onOpenRef(r.path, r.line)}>
                      <span className="path">
                        {r.path}:{r.line}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {answer.uncertainty.length > 0 && (
              <p className="small muted">Not sure: {answer.uncertainty.map((u) => u.text).join(' ')}</p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
