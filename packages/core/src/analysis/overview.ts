import type { Overview } from '@kyc/contracts';
import { detectStack, isPythonManifest, parseManifest, type Manifest } from './stack';

const ENTRY_CANDIDATES = [
  'src/index',
  'src/main',
  'src/app',
  'src/server',
  'index',
  'main',
  'app',
  'server',
  'src/App',
  // Python
  'manage',
  'wsgi',
  'asgi',
  'run',
  '__main__',
  'src/__main__',
];
const EXTS = ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py'];

export interface OverviewInput {
  files: { path: string; analysable: boolean; language: string | null }[];
  /** The root package.json (kept for callers that only have it). */
  packageJson?: string | null;
  /** Every package.json in the repository, by path. Takes precedence over `packageJson`. */
  manifests?: Manifest[];
  /**
   * Files the analysis found to start the application (where a web app object is created, Python files with a
   * `__main__` block), used after the manifests' declared entry points.
   */
  entryHints?: string[];
  /** External packages imported by analysed code: package name → number of importing files. */
  imported?: Map<string, number>;
  counts: { symbols: number; edges: number; unresolved: number };
  top: { name: string; path: string; line: number; uses: number }[];
  skipped: { path: string; reason: string }[];
}

export function buildOverview(i: OverviewInput): Omit<Overview, 'summary'> {
  const languages: Record<string, number> = {};
  for (const f of i.files) if (f.language) languages[f.language] = (languages[f.language] ?? 0) + 1;

  const entryPoints: string[] = [];
  const paths = new Set(i.files.map((f) => f.path));
  const addEntry = (p: string, dir = '') => {
    const n = `${dir}${p.replace(/^\.\//, '')}`;
    const hit = paths.has(n) ? n : EXTS.map((e) => `${n}.${e}`).find((c) => paths.has(c));
    if (hit && !entryPoints.includes(hit)) entryPoints.push(hit);
  };

  const manifests: Manifest[] =
    i.manifests ?? (i.packageJson ? [{ path: 'package.json', content: i.packageJson }] : []);
  // Entry points from every manifest, the root first, resolved relative to the manifest's folder.
  for (const m of [...manifests].sort(
    (a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path),
  )) {
    const dir0 = m.path.includes('/') ? m.path.slice(0, m.path.lastIndexOf('/') + 1) : '';
    if (isPythonManifest(m.path)) {
      // [project.scripts] / [tool.poetry.scripts]: name = "package.module:function"
      for (const q of m.content.matchAll(/^\s*[\w.-]+\s*=\s*["']([\w.]+):[\w.]+["']/gm)) {
        const mod = q[1]!.replace(/\./g, '/');
        for (const cand of [`${mod}.py`, `${mod}/__init__.py`, `src/${mod}.py`, `src/${mod}/__init__.py`])
          if (paths.has(`${dir0}${cand}`)) {
            addEntry(cand, dir0);
            break;
          }
      }
      continue;
    }
    const pkg = parseManifest(m.content);
    if (!pkg) continue; // A malformed package.json is not fatal; facts are simply fewer.
    const dir = m.path.includes('/') ? m.path.slice(0, m.path.lastIndexOf('/') + 1) : '';
    for (const key of ['main', 'module', 'bin'] as const)
      if (typeof pkg[key] === 'string') addEntry(pkg[key], dir);
    const scripts = (pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}) as Record<
      string,
      unknown
    >;
    for (const key of ['start', 'dev', 'serve']) {
      const script = scripts[key];
      if (typeof script === 'string') {
        const m2 = /(?:node|tsx|ts-node|nodemon|bun)\s+(?:--?\S+\s+)*([\w./-]+\.(?:m?js|cjs|tsx?))/.exec(
          script,
        );
        if (m2?.[1]) addEntry(m2[1], dir);
      }
    }
  }
  const stack = detectStack(manifests, i.imported ?? new Map());
  for (const h of i.entryHints ?? []) addEntry(h);
  for (const c of ENTRY_CANDIDATES) addEntry(c);

  const startingPoints: Overview['startingPoints'] = [];
  for (const e of entryPoints.slice(0, 3)) {
    startingPoints.push({ label: `Entry point: ${e}`, path: e, line: 1, provenance: 'verified' });
  }
  for (const t of i.top.slice(0, 5)) {
    startingPoints.push({
      label: `Most-used: ${t.name} (${t.uses} uses)`,
      path: t.path,
      line: t.line,
      provenance: 'verified',
    });
  }

  return {
    facts: {
      languages,
      frameworks: [...new Set(stack.map((t) => t.name))].sort(),
      stack,
      manifests: manifests.map((m) => m.path).sort((a, b) => a.length - b.length || a.localeCompare(b)),
      entryPoints: entryPoints.slice(0, 6),
      fileCount: i.files.length,
      analysedCount: i.files.filter((f) => f.analysable).length,
      symbolCount: i.counts.symbols,
      edgeCount: i.counts.edges,
      unresolvedCount: i.counts.unresolved,
    },
    startingPoints,
    skipped: i.skipped.slice(0, 200),
  };
}
