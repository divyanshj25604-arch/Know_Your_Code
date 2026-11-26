import { applyStableKeys } from '../symbolKey';
import type { ExpressModel } from '../express';
import type { AnalysisInput, Diagnostic, EdgeRow, SymbolRow } from '../types';
import { detectClassConcepts, detectPythonConcepts } from './concepts';
import { fileEdges } from './edges';
import { extractPythonRoutes } from './frameworks';
import type { PyCtx } from './model';
import { ModuleIndex } from './modules';
import { Resolver } from './resolve';
import { collectFile, newScope } from './symbols';
import { firstError, type PythonParse } from './syntax';

export interface PythonAnalysis {
  symbols: SymbolRow[];
  edges: EdgeRow[];
  diagnostics: Diagnostic[];
  failedFiles: { path: string; reason: string }[];
  routes: ExpressModel;
}

export interface PythonAnalyseOptions {
  maxUnresolvedPerSymbol?: number;
  /** Called once per file per pass (await it to yield to the host event loop). */
  tick?: () => Promise<void> | void;
}

/**
 * The Python adapter: parse each file with Tree-sitter (supplied by the host), collect declarations and scopes,
 * resolve names across files, then build import, call and reference edges and the web-framework route model.
 * Imported code is only read, never executed.
 */
export async function analysePython(
  files: AnalysisInput[],
  parse: PythonParse,
  opts: PythonAnalyseOptions = {},
): Promise<PythonAnalysis> {
  const ctx: PyCtx = {
    index: new ModuleIndex(files.map((f) => f.path)),
    files: new Map(),
    broken: new Set(),
    symbols: [],
    edges: [],
    diagnostics: [],
    members: new Map(),
    bases: new Map(),
    attrs: new Map(),
    ownerClass: new Map(),
    nodeOf: new Map(),
    unresolvedCount: new Map(),
    maxUnresolved: opts.maxUnresolvedPerSymbol ?? 40,
  };
  const failedFiles: PythonAnalysis['failedFiles'] = [];
  const trees: { delete?(): void }[] = [];

  try {
    // Parse; a file with syntax errors is reported and left out, like a JavaScript file that does not parse.
    for (const f of files) {
      await opts.tick?.();
      let tree;
      try {
        tree = parse(f.content);
      } catch (e) {
        ctx.diagnostics.push({
          path: f.path,
          kind: 'analysis_failed',
          message: `python parser: ${(e as Error).message}`,
        });
        failedFiles.push({ path: f.path, reason: 'analysis_failed' });
        ctx.broken.add(f.path);
        continue;
      }
      if (!tree) {
        failedFiles.push({ path: f.path, reason: 'analysis_failed' });
        ctx.broken.add(f.path);
        continue;
      }
      trees.push(tree);
      const err = firstError(tree.rootNode);
      if (err) {
        ctx.broken.add(f.path);
        ctx.diagnostics.push({
          path: f.path,
          kind: 'syntax_error',
          message: err.isMissing
            ? `Missing ${err.type}`
            : 'Invalid Python syntax (Python 2 code is not supported)',
          line: err.startPosition.row + 1,
        });
        failedFiles.push({ path: f.path, reason: 'parse_error' });
        continue;
      }
      const moduleScope = newScope('module', null, f.path);
      ctx.files.set(f.path, {
        path: f.path,
        root: tree.rootNode,
        module: moduleScope,
        scopes: new Map(),
        defs: new Map(),
      });
    }

    // Pass 1: declarations and bindings.
    for (const file of ctx.files.values()) {
      try {
        collectFile(ctx, file);
      } catch (e) {
        ctx.diagnostics.push({ path: file.path, kind: 'analysis_failed', message: (e as Error).message });
        failedFiles.push({ path: file.path, reason: 'analysis_failed' });
      }
    }
    // Stable keys before any edge refers to a symbol (rows are updated in place, so bindings stay valid).
    applyStableKeys(ctx.symbols);

    const resolver = new Resolver(ctx);
    const failed = new Set(failedFiles.map((f) => f.path));
    // Pass 2: edges.
    for (const file of ctx.files.values()) {
      await opts.tick?.();
      if (failed.has(file.path)) continue;
      try {
        fileEdges(ctx, resolver, file);
      } catch (e) {
        ctx.diagnostics.push({ path: file.path, kind: 'analysis_failed', message: (e as Error).message });
      }
    }

    // Web frameworks.
    let routes: ExpressModel = { routers: [], uses: [], routes: [], clientCalls: [] };
    try {
      routes = extractPythonRoutes(ctx, resolver);
    } catch (e) {
      ctx.diagnostics.push({
        path: '(python routes)',
        kind: 'analysis_failed',
        message: (e as Error).message,
      });
    }

    // Concepts, as `concept:<id>` tags (functions by their body, classes by their declaration).
    const selfCalls = new Set(
      ctx.edges
        .filter((e) => e.type === 'calls' && e.sourceKey && e.sourceKey === e.targetKey)
        .map((e) => e.sourceKey!),
    );
    for (const [sym, node] of ctx.nodeOf) {
      try {
        let ids: string[] = [];
        if (sym.kind === 'class')
          ids = detectClassConcepts(resolver.externalBases(sym), resolver.basesOf(sym).length);
        else if ((sym.kind === 'function' || sym.kind === 'method') && node.type === 'function_definition')
          ids = detectPythonConcepts(node, sym);
        if (selfCalls.has(sym.key)) ids.push('recursion');
        for (const id of ids) {
          const tag = `concept:${id}`;
          if (!sym.tags.includes(tag)) sym.tags.push(tag);
        }
      } catch (e) {
        ctx.diagnostics.push({
          path: sym.path,
          kind: 'analysis_failed',
          message: `concepts: ${(e as Error).message}`,
        });
      }
    }

    return { symbols: ctx.symbols, edges: ctx.edges, diagnostics: ctx.diagnostics, failedFiles, routes };
  } finally {
    for (const t of trees) t.delete?.();
  }
}
