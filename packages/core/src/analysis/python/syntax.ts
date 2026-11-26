/**
 * The slice of a Tree-sitter syntax tree the Python adapter reads. The host (server worker, tests) loads
 * `web-tree-sitter` with the `tree-sitter-python` grammar and passes a `PythonParse` function in, so this package
 * stays runtime-free: no WASM loading, no file system, no `node:*` imports here.
 */
export interface PyPoint {
  row: number;
  column: number;
}

export interface PyNode {
  readonly type: string;
  readonly text: string;
  readonly startPosition: PyPoint;
  readonly endPosition: PyPoint;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly namedChildren: (PyNode | null)[];
  readonly children: (PyNode | null)[];
  readonly parent: PyNode | null;
  readonly hasError: boolean;
  readonly isError?: boolean;
  readonly isMissing: boolean;
  childForFieldName(name: string): PyNode | null;
  childrenForFieldName(name: string): (PyNode | null)[];
}

export interface PyTree {
  readonly rootNode: PyNode;
  delete?(): void;
}

/** Parse one Python source file. Returns null when the parser could not produce a tree at all. */
export type PythonParse = (source: string) => PyTree | null;

export const named = (n: PyNode | null | undefined): PyNode[] =>
  n ? (n.namedChildren.filter(Boolean) as PyNode[]) : [];

export const field = (n: PyNode | null | undefined, name: string): PyNode | null =>
  n ? n.childForFieldName(name) : null;

/** First ERROR or MISSING node, depth-first, for a syntax diagnostic. */
export function firstError(n: PyNode): PyNode | null {
  if (n.type === 'ERROR' || n.isMissing) return n;
  if (!n.hasError) return null;
  for (const c of n.children) {
    if (!c) continue;
    const e = firstError(c);
    if (e) return e;
  }
  return null;
}

/** The literal value of a plain string (no f-string interpolation), or null. */
export function stringValue(n: PyNode | null | undefined): string | null {
  if (!n) return null;
  if (n.type === 'concatenated_string') {
    let out = '';
    for (const c of named(n)) {
      const v = stringValue(c);
      if (v === null) return null;
      out += v;
    }
    return out;
  }
  if (n.type !== 'string') return null;
  let out = '';
  for (const c of named(n)) {
    if (c.type === 'interpolation') return null;
    if (c.type === 'string_content') out += c.text;
    else if (c.type === 'escape_sequence') out += c.text;
  }
  return out;
}

/** Walk every descendant (pre-order). Return false from `visit` to skip a subtree. */
export function walk(n: PyNode, visit: (n: PyNode) => boolean | void): void {
  const stack: PyNode[] = [n];
  while (stack.length) {
    const cur = stack.pop()!;
    if (visit(cur) === false) continue;
    const kids = cur.namedChildren;
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i];
      if (k) stack.push(k);
    }
  }
}

/** Keyword argument value by name in an argument_list. */
export function kwarg(args: PyNode | null, name: string): PyNode | null {
  for (const a of named(args)) {
    if (a.type === 'keyword_argument' && field(a, 'name')?.text === name) return field(a, 'value');
  }
  return null;
}

/** Positional arguments of an argument_list (keyword arguments and splats excluded). */
export function positional(args: PyNode | null): PyNode[] {
  return named(args).filter(
    (a) =>
      a.type !== 'keyword_argument' &&
      a.type !== 'comment' &&
      a.type !== 'list_splat' &&
      a.type !== 'dictionary_splat',
  );
}
