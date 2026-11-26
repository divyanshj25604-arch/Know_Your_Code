import type { RepositorySource, StageInfo } from '@kyc/contracts';

const LABEL: Record<StageInfo['name'], string> = {
  fetching: 'Fetching the repository',
  filtering: 'Filtering files',
  analysing: 'Analysing code',
  summarising: 'Writing a summary',
};

/**
 * What each stage does, in the order it happens. This describes the work, not its outcome: the server reports stages,
 * not tasks, so no line is ever ticked (a finished stage may have found no routes, for example). Only the stage's own
 * state, from the server, is shown as done.
 */
const DOES: Record<StageInfo['name'], string[]> = {
  fetching: ['Identifies the repository', 'Retrieves the files'],
  filtering: [
    'Extracts the project structure',
    'Detects the programming languages',
    'Sets aside unsupported and secret files',
  ],
  analysing: [
    'Extracts functions and classes',
    'Resolves imports and dependencies',
    'Looks for API routes',
    'Looks for modules and application flows',
  ],
  summarising: ['Prepares the project overview'],
};

const DESC: Record<StageInfo['name'], string> = {
  fetching: 'Downloading the public repository from GitHub.',
  filtering: 'Setting aside binaries, dependencies, generated code and files that may hold secrets.',
  analysing: 'Reading the code statically to find functions, calls, imports, routes and concepts.',
  summarising: 'Writing a short summary of the project. The facts above it never depend on this.',
};

const ICON: Record<StageInfo['state'], string> = {
  pending: '○',
  running: '◐',
  done: '✓',
  failed: '✕',
  skipped: '–',
};
const WORD: Record<StageInfo['state'], string> = {
  pending: 'waiting',
  running: 'in progress',
  done: 'done',
  failed: 'failed',
  skipped: 'skipped',
};

export function StageProgress({ stages, source }: { stages: StageInfo[]; source?: RepositorySource }) {
  return (
    <ol className="stages" aria-label="Import progress">
      {stages.map((s) => (
        <li key={s.name} className={`stage stage-${s.state}`}>
          <span className="stage-icon" aria-hidden="true">
            {ICON[s.state]}
          </span>
          <span className="stage-name">{LABEL[s.name]}</span>
          <span className="stage-state">
            {WORD[s.state]}
            {s.state === 'running' && s.progress
              ? ` · ${Math.min(s.progress.done, s.progress.total)}/${s.progress.total}`
              : ''}
            {s.state === 'done' && s.ms !== undefined ? ` · ${(s.ms / 1000).toFixed(1)}s` : ''}
          </span>
          <span className="stage-desc">
            {s.name === 'fetching' && source === 'upload' ? 'Unpacking the ZIP you uploaded.' : DESC[s.name]}
          </span>
          {s.state !== 'skipped' && (
            <ul className="stage-tasks" aria-label={`${LABEL[s.name]}: what this stage does`}>
              {DOES[s.name].map((t) => (
                <li key={t} className="stage-task">
                  {t}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}
