import * as posix from '../../util/posixPath';

/**
 * Python module resolution over the repository's own files (no sys.path, no installed packages, nothing executed).
 *
 *  - Relative imports (`from .models import User`) are resolved exactly from the importing file's package.
 *  - Absolute imports are resolved against the repository root first (verified), then against a single detected
 *    source root such as `src/` or `backend/` (a directory that holds top-level packages but is not a package
 *    itself); a match found that way is a pattern, because it depends on how the program is started.
 *  - Anything else is an installed package or the standard library (reported by its top-level name).
 */

export interface ModuleHit {
  path: string;
  provenance: 'verified' | 'pattern';
}

/** `a/b/c.py` → `a.b.c`, `a/b/__init__.py` → `a.b`; null for a path that is not a Python module name. */
export function moduleNameOf(path: string): string | null {
  if (!path.endsWith('.py')) return null;
  const noExt = path.slice(0, -3);
  const parts = noExt.split('/');
  if (parts.at(-1) === '__init__') parts.pop();
  if (parts.length === 0) return null;
  if (!parts.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p))) return null;
  return parts.join('.');
}

const STDLIB = new Set(
  (
    'abc argparse array ast asyncio base64 binascii bisect builtins calendar collections concurrent contextlib ' +
    'contextvars copy csv ctypes dataclasses datetime decimal difflib dis email enum errno fnmatch fractions ' +
    'functools gc getpass gettext glob gzip hashlib heapq hmac html http importlib inspect io ipaddress itertools ' +
    'json keyword locale logging lzma math mimetypes multiprocessing numbers operator os pathlib pickle pkgutil ' +
    'platform pprint queue random re sched secrets select shelve shlex shutil signal smtplib socket socketserver ' +
    'sqlite3 ssl stat statistics string struct subprocess sys sysconfig tarfile tempfile textwrap threading time ' +
    'timeit tkinter token tokenize traceback types typing unicodedata unittest urllib uuid venv warnings weakref ' +
    'webbrowser wsgiref xml xmlrpc zipfile zlib zoneinfo __future__ typing_extensions'
  ).split(' '),
);

export const isStdlib = (top: string) => STDLIB.has(top);

export class ModuleIndex {
  /** Full module name from the repository root → file. */
  private readonly byName = new Map<string, string>();
  private readonly paths: Set<string>;
  /** Directories that act as source roots (hold packages, are not packages themselves), shortest first. */
  readonly roots: string[];

  constructor(pyPaths: string[]) {
    this.paths = new Set(pyPaths);
    for (const p of pyPaths) {
      const m = moduleNameOf(p);
      if (m) this.byName.set(m, p);
    }
    const isPkg = (dir: string) => this.paths.has(dir === '' ? '__init__.py' : `${dir}/__init__.py`);
    const roots = new Set<string>();
    const parent = (d: string) => {
      const up = posix.dirname(d);
      return up === '.' ? '' : up;
    };
    for (const p of pyPaths) {
      // The first ancestor directory that is not a package is where this file's top-level package lives.
      let dir = parent(p);
      while (dir !== '' && isPkg(dir)) dir = parent(dir);
      if (dir !== '') roots.add(dir);
    }
    this.roots = [...roots].sort((a, b) => a.length - b.length || a.localeCompare(b));
  }

  has(path: string): boolean {
    return this.paths.has(path);
  }

  private fileFor(dir: string, dotted: string): string | null {
    const base = [dir, ...dotted.split('.')].filter(Boolean).join('/');
    for (const cand of [`${base}.py`, `${base}/__init__.py`]) if (this.paths.has(cand)) return cand;
    return null;
  }

  /** The package directory of a file (its own directory). */
  static packageDir(fromPath: string): string {
    const d = posix.dirname(fromPath);
    return d === '.' ? '' : d;
  }

  /** Resolve `from <dots><module>` relative to `fromPath`. `dotted` may be empty (`from . import x`). */
  resolveRelative(fromPath: string, level: number, dotted: string): string | null {
    let dir = ModuleIndex.packageDir(fromPath);
    for (let i = 1; i < level; i++) {
      if (dir === '') return null;
      const up = posix.dirname(dir);
      dir = up === '.' ? '' : up;
    }
    if (!dotted)
      return this.paths.has(dir ? `${dir}/__init__.py` : '__init__.py')
        ? `${dir ? `${dir}/` : ''}__init__.py`
        : null;
    return this.fileFor(dir, dotted);
  }

  /** Directory of a relative package (for `from . import submodule`). */
  relativeDir(fromPath: string, level: number): string | null {
    let dir = ModuleIndex.packageDir(fromPath);
    for (let i = 1; i < level; i++) {
      if (dir === '') return null;
      const up = posix.dirname(dir);
      dir = up === '.' ? '' : up;
    }
    return dir;
  }

  /** A submodule file directly inside a package directory. */
  submodule(dir: string, name: string): string | null {
    return this.fileFor(dir, name);
  }

  /** Resolve an absolute dotted module name, or null when it is not in this repository. */
  resolveAbsolute(dotted: string, fromPath: string): ModuleHit | null {
    const exact = this.byName.get(dotted);
    if (exact) return { path: exact, provenance: 'verified' };
    // Scripts run from their own folder can import siblings (`import utils` next to `main.py`).
    const own = ModuleIndex.packageDir(fromPath);
    const sibling = this.fileFor(own, dotted);
    if (sibling && !this.paths.has(own ? `${own}/__init__.py` : '__init__.py'))
      return { path: sibling, provenance: 'pattern' };
    // The source root that contains the importing file, then any single source root.
    const containing = this.roots.filter((r) => fromPath.startsWith(`${r}/`));
    for (const r of containing.reverse()) {
      const hit = this.fileFor(r, dotted);
      if (hit) return { path: hit, provenance: 'pattern' };
    }
    const hits = this.roots.map((r) => this.fileFor(r, dotted)).filter((x): x is string => x !== null);
    if (hits.length === 1) return { path: hits[0]!, provenance: 'pattern' };
    return null;
  }

  /** Directory a module file stands for when it is a package (`a/__init__.py` → `a`), else null. */
  static packageOf(path: string): string | null {
    return path.endsWith('/__init__.py')
      ? path.slice(0, -'/__init__.py'.length)
      : path === '__init__.py'
        ? ''
        : null;
  }
}
