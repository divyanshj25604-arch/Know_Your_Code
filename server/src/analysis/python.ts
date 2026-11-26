import { createRequire } from 'node:module';
import type { PythonParse, PyTree } from '@kyc/core';

/**
 * Loads the Tree-sitter Python grammar (WebAssembly, MIT licence: web-tree-sitter + tree-sitter-python) once per
 * process or worker thread and hands @kyc/core a plain `parse(source)` function. No native build step, no Python
 * interpreter, and the imported code is only parsed, never run.
 */
let loading: Promise<PythonParse | null> | null = null;

export function loadPythonParser(log?: (msg: string) => void): Promise<PythonParse | null> {
  loading ??= (async () => {
    try {
      const require = createRequire(import.meta.url);
      const { Parser, Language } = await import('web-tree-sitter');
      await Parser.init();
      const language = await Language.load(require.resolve('tree-sitter-python/tree-sitter-python.wasm'));
      const parser = new Parser();
      parser.setLanguage(language);
      return (source: string) => parser.parse(source) as unknown as PyTree | null;
    } catch (e) {
      log?.(`Python parser unavailable: ${(e as Error).message}`);
      return null;
    }
  })();
  return loading;
}
