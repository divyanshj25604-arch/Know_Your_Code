import { createRequire } from 'node:module';
import type { PythonParse, PyTree } from '../src';

/** Test helper: the same Tree-sitter Python grammar the server worker loads (server/src/analysis/python.ts). */
let parser: Promise<PythonParse> | null = null;
export function pythonParser(): Promise<PythonParse> {
  parser ??= (async () => {
    const require = createRequire(import.meta.url);
    const { Parser, Language } = await import('web-tree-sitter');
    await Parser.init();
    const lang = await Language.load(require.resolve('tree-sitter-python/tree-sitter-python.wasm'));
    const p = new Parser();
    p.setLanguage(lang);
    return (src: string) => p.parse(src) as unknown as PyTree | null;
  })();
  return parser;
}
