import { redact } from '../privacy/redact';
import type { GraphSymbol } from './graph';
import { Pack } from './pack';
import type { ContextPack, EvidenceEdge } from './planner';

/**
 * Context for a question about the whole repository (no code selected). Targeted, never the whole repository:
 * project facts and module map from the stored analysis, the declarations whose names match the question's words
 * (their code and verified callers/callees), and a few lines around textual matches. Everything the model may cite
 * is recorded in `ranges`; a citation outside them is stripped.
 */
export interface RepoQuestionStore {
  /** Declarations (function, method, class) whose name contains the word, best match first. */
  searchSymbols(word: string, limit: number): Promise<GraphSymbol[]>;
  fileText(path: string): Promise<string | null>;
  lexical(word: string, limit: number): Promise<{ path: string; content: string }[]>;
  /** Verified call edges into and out of a symbol (for "who calls this"). */
  neighbours(symbolId: string): Promise<{ edges: EvidenceEdge[]; callers: string[]; callees: string[] }>;
}

export interface RepoQuestionRequest {
  question: string;
  maxTokens: number;
  /** Short project summary lines built from stored facts (stack, languages, entry points, modules, flows). */
  facts: string[];
}

const STOP = new Set(
  'what when where which this that does with from have would could should there their about happens happen function functions code file files why how the and for are not can will its into than then app application project repo repository work works used use uses explain tell show'.split(
    ' ',
  ),
);

/** Everyday words → the names code usually uses for them (searched after the question's own words). */
const EXPANSIONS: Record<string, string[]> = {
  save: ['save', 'create', 'insert', 'add', 'commit', 'persist'],
  saved: ['save', 'create', 'insert', 'add', 'commit'],
  store: ['save', 'store', 'insert'],
  stored: ['save', 'store', 'insert'],
  database: ['db', 'session', 'query', 'model', 'repository'],
  db: ['db', 'session', 'query'],
  login: ['login', 'auth', 'authenticate', 'session'],
  logged: ['login', 'auth'],
  authentication: ['auth', 'login', 'token'],
  auth: ['auth', 'login', 'token'],
  delete: ['delete', 'remove', 'destroy'],
  update: ['update', 'edit', 'patch', 'save'],
  fetch: ['get', 'find', 'fetch', 'load', 'query'],
  load: ['load', 'get', 'find', 'fetch'],
  validate: ['validate', 'schema', 'check'],
  validation: ['validate', 'schema', 'check'],
  config: ['config', 'settings', 'env'],
  configuration: ['config', 'settings', 'env'],
  error: ['error', 'exception', 'handler'],
  errors: ['error', 'exception', 'handler'],
  start: ['main', 'start', 'create_app', 'listen', 'run'],
  starts: ['main', 'start', 'create_app', 'listen', 'run'],
};

export function questionWords(q: string): string[] {
  const own: string[] = [];
  const extra: string[] = [];
  const has = (list: string[], w: string) => list.some((o) => o.toLowerCase() === w.toLowerCase());
  for (const w of q.match(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g) ?? []) {
    const l = w.toLowerCase();
    for (const e of EXPANSIONS[l] ?? []) if (!has(extra, e)) extra.push(e);
    if (!STOP.has(l) && !has(own, w)) own.push(w);
  }
  // The question's own words first (longer, rarer ones first: they find more specific code), then expansions.
  const words = own.sort((a, b) => b.length - a.length);
  for (const e of extra) if (!has(words, e)) words.push(e);
  return words.slice(0, 8);
}

export async function planRepoQuestion(
  store: RepoQuestionStore,
  req: RepoQuestionRequest,
): Promise<ContextPack> {
  const pack = new Pack(req.maxTokens);
  const edges = new Map<string, EvidenceEdge>();
  if (req.facts.length)
    pack.text('PROJECT_FACTS', req.facts.join('\n'), Math.min(700, Math.floor(req.maxTokens / 4)));
  const words = questionWords(req.question);
  const seen = new Set<string>();
  const texts = new Map<string, string[]>();
  const linesOf = async (path: string) => {
    let l = texts.get(path);
    if (!l) {
      l = (await store.fileText(path))?.split('\n') ?? [];
      texts.set(path, l);
    }
    return l;
  };
  // 1. Declarations named like the question's words, with their verified neighbours.
  let shown = 0;
  for (const w of words) {
    if (shown >= 6) break;
    for (const s of await store.searchSymbols(w, 2)) {
      if (shown >= 6 || seen.has(s.id)) continue;
      seen.add(s.id);
      const lines = await linesOf(s.path);
      const end = Math.min(s.endLine, s.startLine + 40);
      const before = pack.used;
      pack.snippet('DECLARATION', s.path, lines, s.startLine, end, 700, `${s.kind} ${s.name}`);
      if (pack.used === before) continue;
      shown++;
      const n = await store.neighbours(s.id);
      for (const e of n.edges) edges.set(e.id, e);
      if (n.callers.length || n.callees.length)
        pack.text(
          'VERIFIED_RELATIONS',
          `${s.name}: called by ${n.callers.slice(0, 6).join(', ') || 'nothing found'}; calls ${n.callees.slice(0, 8).join(', ') || 'nothing in this repository'}`,
          120,
        );
    }
  }
  // 2. Textual matches the declaration search did not cover.
  let hits = 0;
  for (const w of words) {
    if (hits >= 3) break;
    for (const row of await store.lexical(w, 2)) {
      if (hits >= 3) break;
      const fl = row.content.split('\n');
      const idx = fl.findIndex((l) => l.toLowerCase().includes(w.toLowerCase()));
      if (idx < 0) continue;
      const n = idx + 1;
      if (pack.ranges.get(row.path)?.some(([a, b]) => n >= a && n <= b)) continue;
      const before = pack.used;
      pack.snippet('TEXT_MATCH', row.path, fl, n - 4, n + 6, 300, `mentions "${w}"`);
      if (pack.used > before) hits++;
    }
  }
  if (shown === 0 && hits === 0)
    pack.text(
      'NOTE',
      'No code in this repository matched the words of the question; answer only from PROJECT_FACTS and say what is unknown.',
      60,
    );
  return {
    text: redact(pack.parts.join('\n\n')).text,
    ranges: pack.ranges,
    tokens: pack.used,
    relations: null,
    edges,
    flow: [],
    items: pack.items,
    truncated: pack.truncated,
  };
}
