import type { EdgeRow, SymbolRow } from '../types';
import { isStdlib, ModuleIndex } from './modules';
import { COMMON_METHODS, type PyCtx, type PyFile, type PyScope, type PyValue } from './model';
import type { Resolver } from './resolve';
import { field, named, type PyNode } from './syntax';

/**
 * Pass 2 of the Python adapter: import, call and reference edges, each with the line it comes from. A call that
 * cannot be followed is kept as an unresolved edge with the reason (installed package, parameter, unknown value),
 * exactly like the JavaScript analyser, so flows and graphs can show "Not sure" honestly.
 */

const MAX_CALLEE = 80;
const short = (s: string) => {
  const t = s.replace(/\s+/g, ' ');
  return t.length > MAX_CALLEE ? `${t.slice(0, MAX_CALLEE - 1)}…` : t;
};

function pushEdge(ctx: PyCtx, e: EdgeRow) {
  if (e.reason && e.sourceKey) {
    const n = (ctx.unresolvedCount.get(e.sourceKey) ?? 0) + 1;
    ctx.unresolvedCount.set(e.sourceKey, n);
    if (n > ctx.maxUnresolved) return;
  }
  ctx.edges.push(e);
}

const isCallable = (s: SymbolRow) => s.kind === 'function' || s.kind === 'method' || s.kind === 'class';

interface Frame {
  scope: PyScope;
  sym: SymbolRow | null;
}

function importEdges(ctx: PyCtx, file: PyFile, node: PyNode, src: SymbolRow | null) {
  const line = node.startPosition.row + 1;
  const base = { sourceKey: src?.key ?? null, sourcePath: file.path, targetKey: null, line };
  const toFile = (path: string, spec: string, provenance: 'verified' | 'pattern') =>
    pushEdge(ctx, {
      ...base,
      type: 'imports',
      targetPath: path,
      targetExternal: null,
      provenance,
      reason: ctx.broken.has(path) ? 'parse_error' : null,
      meta: { spec },
    });
  const toExternal = (spec: string) => {
    const top = spec.split('.')[0]!;
    pushEdge(ctx, {
      ...base,
      type: 'imports',
      targetPath: null,
      targetExternal: top,
      provenance: 'verified',
      reason: 'external_package',
      meta: { spec, ...(isStdlib(top) ? { stdlib: true } : {}), language: 'python' },
    });
  };
  const unresolved = (spec: string) =>
    pushEdge(ctx, {
      ...base,
      type: 'imports',
      targetPath: null,
      targetExternal: null,
      provenance: 'verified',
      reason: 'no_declaration',
      meta: { spec },
    });

  if (node.type === 'import_statement') {
    for (const item of named(node)) {
      const dotted = item.type === 'aliased_import' ? field(item, 'name') : item;
      if (!dotted) continue;
      const spec = dotted.text.replace(/\s+/g, '');
      const hit = ctx.index.resolveAbsolute(spec, file.path);
      if (hit) toFile(hit.path, spec, hit.provenance);
      else toExternal(spec);
    }
    return;
  }
  const modNode = field(node, 'module_name');
  if (!modNode) return;
  const raw = modNode.text.replace(/\s+/g, '');
  const level = modNode.type === 'relative_import' ? (/^\.+/.exec(raw)?.[0].length ?? 0) : 0;
  const mod = raw.replace(/^\.+/, '');
  if (level === 0) {
    const hit = ctx.index.resolveAbsolute(mod, file.path);
    if (!hit) return toExternal(mod);
    // `from pkg import submodule` imports the submodule file too.
    const pkg = ModuleIndex.packageOf(hit.path);
    const subs =
      pkg === null
        ? []
        : node
            .childrenForFieldName('name')
            .map((n) => (n?.type === 'aliased_import' ? field(n, 'name') : n)?.text ?? '')
            .map((name) => ctx.index.submodule(pkg, name))
            .filter((x): x is string => x !== null);
    if (subs.length) for (const s of subs) toFile(s, raw, hit.provenance);
    else toFile(hit.path, raw, hit.provenance);
    return;
  }
  if (mod) {
    const p = ctx.index.resolveRelative(file.path, level, mod);
    if (p) return toFile(p, raw, 'verified');
    return unresolved(raw);
  }
  // `from . import a, b`: each name is a submodule or a name in the package's __init__.py.
  const dir = ctx.index.relativeDir(file.path, level);
  let any = false;
  for (const n of node.childrenForFieldName('name')) {
    const nameNode = n?.type === 'aliased_import' ? field(n, 'name') : n;
    if (!nameNode || dir === null) continue;
    const sub = ctx.index.submodule(dir, nameNode.text);
    if (sub) {
      toFile(sub, raw, 'verified');
      any = true;
    }
  }
  if (!any) {
    const init = dir === null ? null : dir ? `${dir}/__init__.py` : '__init__.py';
    if (init && ctx.index.has(init)) toFile(init, raw, 'verified');
    else unresolved(raw);
  }
}

function callEdge(ctx: PyCtx, r: Resolver, file: PyFile, call: PyNode, frame: Frame) {
  const fn = field(call, 'function');
  if (!fn) return;
  const line = call.startPosition.row + 1;
  const calleeText = short(fn.text);
  const base = {
    type: 'calls' as const,
    sourceKey: frame.sym?.key ?? null,
    sourcePath: file.path,
    line,
  };
  const meta = { calleeText, end: call.endIndex };
  if (fn.type === 'subscript') {
    pushEdge(ctx, {
      ...base,
      targetKey: null,
      targetPath: null,
      targetExternal: null,
      provenance: 'verified',
      reason: 'computed_member',
      meta,
    });
    return;
  }
  if (fn.type !== 'identifier' && fn.type !== 'attribute') return; // call of a call, lambda …: nothing to follow
  if (fn.type === 'identifier' && fn.text === 'super') return;
  const v: PyValue = r.valueOf(fn, frame.scope);
  switch (v.k) {
    case 'symbol':
      if (!isCallable(v.sym)) break;
      pushEdge(ctx, {
        ...base,
        targetKey: v.sym.key,
        targetPath: v.sym.path,
        targetExternal: null,
        provenance: v.inferred ? 'pattern' : 'verified',
        reason: null,
        meta: v.inferred ? { ...meta, inferred: true } : meta,
      });
      return;
    case 'param':
      pushEdge(ctx, {
        ...base,
        targetKey: null,
        targetPath: null,
        targetExternal: null,
        provenance: 'verified',
        reason: 'callback_parameter',
        meta: { ...meta, parameter: v.name },
      });
      return;
    case 'external':
      pushEdge(ctx, {
        ...base,
        targetKey: null,
        targetPath: null,
        targetExternal: v.pkg,
        provenance: 'verified',
        reason: 'external_package',
        meta: { ...meta, package: v.pkg, ...(v.stdlib ? { stdlib: true } : {}) },
      });
      return;
    case 'builtin':
      return;
    case 'broken':
      pushEdge(ctx, {
        ...base,
        targetKey: null,
        targetPath: v.path,
        targetExternal: null,
        provenance: 'verified',
        reason: 'parse_error',
        meta,
      });
      return;
    default:
      break;
  }
  // Unknown: a method on a value whose type is not known. Built-in container/string methods are not reported.
  if (fn.type === 'attribute') {
    const attr = field(fn, 'attribute')?.text ?? '';
    if (COMMON_METHODS.has(attr)) return;
  }
  pushEdge(ctx, {
    ...base,
    targetKey: null,
    targetPath: null,
    targetExternal: null,
    provenance: 'verified',
    reason: 'no_declaration',
    meta,
  });
}

/** Contexts where an identifier names something rather than being used as a value. */
function isDeclarationName(n: PyNode): boolean {
  const p = n.parent;
  if (!p) return true;
  if (
    (p.type === 'function_definition' || p.type === 'class_definition') &&
    field(p, 'name')?.startIndex === n.startIndex
  )
    return true;
  if (p.type === 'keyword_argument' && field(p, 'name')?.startIndex === n.startIndex) return true;
  if (p.type === 'attribute' && field(p, 'attribute')?.startIndex === n.startIndex) return true;
  if (p.type === 'parameters' || p.type === 'typed_parameter' || p.type === 'lambda_parameters') return true;
  if (
    (p.type === 'default_parameter' || p.type === 'typed_default_parameter') &&
    field(p, 'name')?.startIndex === n.startIndex
  )
    return true;
  if (p.type === 'assignment' && field(p, 'left')?.startIndex === n.startIndex) return true;
  if (p.type === 'call' && field(p, 'function')?.startIndex === n.startIndex) return true;
  return false;
}

function referenceEdge(ctx: PyCtx, r: Resolver, file: PyFile, n: PyNode, frame: Frame) {
  // Only maximal names: `a.b.c` is evaluated once, at its outermost attribute.
  const p = n.parent;
  if (p?.type === 'attribute' && field(p, 'object')?.startIndex === n.startIndex) return;
  if (p?.type === 'call' && field(p, 'function')?.startIndex === n.startIndex) return;
  if (n.type === 'identifier' && isDeclarationName(n)) return;
  const v = r.valueOf(n, frame.scope);
  if (v.k !== 'symbol' || !isCallable(v.sym)) return;
  if (frame.sym && frame.sym.key === v.sym.key) return;
  const meta: Record<string, unknown> = {};
  let anc: PyNode | null = p;
  while (anc && (anc.type === 'attribute' || anc.type === 'call' || anc.type === 'argument_list'))
    anc = anc.parent;
  if (anc?.type === 'decorator' || p?.type === 'decorator') meta.decorator = true;
  if (p?.type === 'argument_list' && p.parent?.type === 'class_definition') meta.inherits = true;
  if (v.inferred) meta.inferred = true;
  pushEdge(ctx, {
    type: 'references',
    sourceKey: frame.sym?.key ?? null,
    sourcePath: file.path,
    targetKey: v.sym.key,
    targetPath: v.sym.path,
    targetExternal: null,
    line: n.startPosition.row + 1,
    provenance: v.inferred ? 'pattern' : 'verified',
    reason: null,
    meta,
  });
}

/** Run pass 2 over one file. */
export function fileEdges(ctx: PyCtx, r: Resolver, file: PyFile): void {
  const walkNode = (n: PyNode, frame: Frame) => {
    switch (n.type) {
      case 'import_statement':
      case 'import_from_statement':
        importEdges(ctx, file, n, frame.sym);
        return;
      case 'function_definition':
      case 'class_definition': {
        const sym = file.defs.get(n.startIndex) ?? frame.sym;
        const scope = file.scopes.get(n.startIndex) ?? frame.scope;
        // Decorators and base classes are evaluated in the enclosing scope.
        if (n.type === 'class_definition') {
          const supers = field(n, 'superclasses');
          if (supers) walkNode(supers, frame);
        }
        const params = field(n, 'parameters');
        if (params) for (const c of named(params)) walkNode(c, frame);
        const body = field(n, 'body');
        // Class bodies run when the class is created: calls there belong to the enclosing function or module.
        const inner: Frame = { scope, sym: n.type === 'function_definition' ? sym : frame.sym };
        if (body) for (const c of named(body)) walkNode(c, inner);
        return;
      }
      case 'call':
        callEdge(ctx, r, file, n, frame);
        break;
      case 'identifier':
      case 'attribute':
        referenceEdge(ctx, r, file, n, frame);
        break;
      default:
        break;
    }
    for (const c of named(n)) walkNode(c, frame);
  };
  walkNode(file.root, { scope: file.module, sym: null });
}
