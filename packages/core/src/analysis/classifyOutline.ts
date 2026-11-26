import type { Selection } from '@kyc/contracts';
import { KycError } from '../errors';
import type { Classified } from './classify';

/**
 * Selection classification for languages without an in-core parser (Python): it works from the declarations the
 * analysis stored (functions, methods and classes with their line ranges, imports by line) plus the text, never
 * guesses structure from another language's grammar.
 */
export interface OutlineSymbol {
  kind: string;
  name: string;
  startLine: number;
  endLine: number;
  /** True for declarations at the top of the file (no enclosing declaration). */
  topLevel: boolean;
}

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;

export function classifyByOutline(
  content: string,
  sel: Selection,
  outline: OutlineSymbol[],
  importedNames: Set<string>,
): Classified {
  const lines = content.split('\n');
  if (sel.startLine < 1 || sel.endLine > lines.length || sel.endLine < sel.startLine)
    throw new KycError('INVALID_SELECTION');
  const first = lines[sel.startLine - 1] ?? '';
  const collapsed = sel.startLine === sel.endLine && sel.startCol === sel.endCol;
  const identifierAt = (line: string, col: number): string | null => {
    for (const m of line.matchAll(IDENT)) if (col >= m.index && col <= m.index + m[0].length) return m[0];
    return null;
  };
  const asIdentifier = (name: string, text: string): Classified =>
    importedNames.has(name)
      ? { kind: 'reference', spansMultiple: false, identifier: name, text }
      : { kind: 'identifier', spansMultiple: false, identifier: name, text };

  if (collapsed) {
    const id = identifierAt(first, sel.startCol);
    if (!id) throw new KycError('INVALID_SELECTION');
    return asIdentifier(id, id);
  }
  const selected =
    sel.startLine === sel.endLine
      ? first.slice(sel.startCol, sel.endCol)
      : [
          first.slice(sel.startCol),
          ...lines.slice(sel.startLine, sel.endLine - 1),
          (lines[sel.endLine - 1] ?? '').slice(0, sel.endCol),
        ].join('\n');
  const text = selected.trim();
  if (!text || (/^#/.test(text) && text.split('\n').every((l) => /^\s*(#|$)/.test(l))))
    throw new KycError('INVALID_SELECTION');
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return asIdentifier(text, text);

  // Line span actually covered by code (ignoring blank lines at either end).
  let s = sel.startLine;
  let e = sel.endLine;
  while (s < e && !(lines[s - 1] ?? '').trim()) s++;
  while (e > s && !(lines[e - 1] ?? '').trim()) e--;

  const decls = outline.filter((o) => o.kind === 'function' || o.kind === 'method' || o.kind === 'class');
  // A whole declaration: from its first line (decorators included) or its `def`/`class` line, through its end.
  const header = /^\s*(async\s+def|def|class)\s/.test(lines[s - 1] ?? '');
  const whole = decls
    .filter((d) => d.endLine <= e && (d.startLine === s || (header && d.startLine <= s && d.endLine >= s)))
    .sort((a, b) => b.endLine - b.startLine - (a.endLine - a.startLine))[0];
  const topCovered = decls.filter((d) => d.topLevel && d.startLine <= e && d.endLine >= s).length;
  if (whole && whole.endLine >= e && topCovered <= 1) return { kind: 'function', spansMultiple: false, text };
  const codeLines = lines.slice(s - 1, e).filter((l) => l.trim() && !/^\s*#/.test(l));
  if (codeLines.length > 0 && codeLines.every((l) => /^\s*(import |from \S+ import )/.test(l)))
    return { kind: 'import', spansMultiple: false, text };
  if (
    codeLines.length === 1 &&
    /^\s*(await\s+)?(return\s+)?([\w.]+\s*=\s*)?(await\s+)?[\w.]+\(.*\)\s*$/.test(codeLines[0]!)
  )
    return { kind: 'call', spansMultiple: false, text };
  const spansMultiple = decls.filter((d) => d.topLevel && d.startLine >= s && d.endLine <= e).length > 1;
  return {
    kind: 'block',
    spansMultiple,
    text,
    ...(spansMultiple
      ? { note: 'This selection covers more than one top-level declaration, so it is explained as a block.' }
      : {}),
  };
}
