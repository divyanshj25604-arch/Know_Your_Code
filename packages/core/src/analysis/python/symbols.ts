import type { SymbolKind, SymbolRow } from '../types';
import { isStdlib, ModuleIndex } from './modules';
import type { PyBinding, PyCtx, PyFile, PyScope } from './model';
import { field, named, type PyNode } from './syntax';

/**
 * Pass 1 of the Python adapter: declarations (functions, methods, classes, module and class variables, imports,
 * parameters) and the name bindings of every scope. Nothing is resolved across files yet; imports become lazy
 * bindings so a name defined later, or in a file read later, still resolves in pass 2.
 */

const MAX_SIGNATURE = 200;
const squish = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > MAX_SIGNATURE ? `${t.slice(0, MAX_SIGNATURE - 1)}…` : t;
};

export function newScope(kind: PyScope['kind'], parent: PyScope | null, path: string): PyScope {
  return { kind, names: new Map(), parent, stars: [], path };
}

function addSymbol(
  ctx: PyCtx,
  file: PyFile,
  node: PyNode,
  name: string,
  kind: SymbolKind,
  parent: SymbolRow | null,
  extra: { tags?: string[]; exported?: boolean; signature?: string | null } = {},
): SymbolRow {
  const row: SymbolRow = {
    key: `${file.path}#${node.startIndex}-${node.endIndex}-${kind}-${name}`,
    path: file.path,
    name,
    qualifiedName: parent && parent.kind !== 'import' ? `${parent.qualifiedName}.${name}` : name,
    kind,
    tags: extra.tags ?? [],
    exported: extra.exported ?? false,
    signature: extra.signature ?? null,
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
    parentKey: parent?.key ?? null,
  };
  ctx.symbols.push(row);
  return row;
}

/** The text of a definition up to its body: `async def load(user_id: int) -> User:`. */
function headOf(def: PyNode): string {
  const body = field(def, 'body');
  const text = def.text;
  const cut = body ? body.startIndex - def.startIndex : text.length;
  return squish(text.slice(0, Math.max(0, cut)));
}

function decoratorsOf(def: PyNode): PyNode[] {
  const p = def.parent;
  return p && p.type === 'decorated_definition' ? named(p).filter((c) => c.type === 'decorator') : [];
}

/** `@app.route('/x')` → `app.route`; `@login_required` → `login_required`. */
export function decoratorName(dec: PyNode): string {
  let e = named(dec)[0] ?? null;
  if (e?.type === 'call') e = field(e, 'function');
  return e ? e.text.replace(/\s+/g, '') : '';
}

/** Names bound by an assignment target (identifiers, tuples, lists); attributes and subscripts are not names. */
function targetNames(t: PyNode | null): PyNode[] {
  if (!t) return [];
  if (t.type === 'identifier') return [t];
  if (
    t.type === 'pattern_list' ||
    t.type === 'tuple_pattern' ||
    t.type === 'list_pattern' ||
    t.type === 'tuple' ||
    t.type === 'list'
  )
    return named(t).flatMap(targetNames);
  if (t.type === 'list_splat_pattern') return targetNames(named(t)[0] ?? null);
  return [];
}

function bindImports(ctx: PyCtx, file: PyFile, node: PyNode, parent: SymbolRow | null, scope: PyScope) {
  const stmt = squish(node.text);
  const importSym = (nameNode: PyNode, name: string) =>
    addSymbol(ctx, file, nameNode, name, 'import', parent, { signature: stmt, tags: ['python-import'] });
  if (node.type === 'import_statement') {
    for (const item of named(node)) {
      const dotted = item.type === 'aliased_import' ? field(item, 'name') : item;
      const alias = item.type === 'aliased_import' ? field(item, 'alias') : null;
      if (!dotted) continue;
      const spec = dotted.text.replace(/\s+/g, '');
      if (alias) {
        importSym(alias, alias.text);
        scope.names.set(alias.text, moduleValue(ctx, spec, file.path));
      } else {
        const top = spec.split('.')[0]!;
        importSym(dotted, top);
        scope.names.set(top, moduleValue(ctx, top, file.path));
      }
    }
    return;
  }
  if (node.type !== 'import_from_statement') return;
  const modNode = field(node, 'module_name');
  if (!modNode) return;
  let level = 0;
  let mod = modNode.text.replace(/\s+/g, '');
  if (modNode.type === 'relative_import') {
    const prefix = named(modNode).find((c) => c.type === 'import_prefix');
    level = prefix ? prefix.text.length : (/^\.+/.exec(mod)?.[0].length ?? 0);
    mod = mod.replace(/^\.+/, '');
  }
  const wildcard = named(node).some((c) => c.type === 'wildcard_import');
  const items = node.childrenForFieldName('name').filter((x): x is PyNode => !!x);
  // The module the names come from.
  let fromPath: string | null = null;
  let external: { pkg: string; stdlib: boolean } | null = null;
  if (level > 0) fromPath = mod ? ctx.index.resolveRelative(file.path, level, mod) : null;
  else {
    const hit = ctx.index.resolveAbsolute(mod, file.path);
    if (hit) fromPath = hit.path;
    else {
      const top = mod.split('.')[0]!;
      external = { pkg: top, stdlib: isStdlib(top) };
    }
  }
  const pkgDir =
    level > 0 && !mod
      ? ctx.index.relativeDir(file.path, level)
      : fromPath
        ? ModuleIndex.packageOf(fromPath)
        : null;
  if (wildcard) {
    if (fromPath) scope.stars.push(fromPath);
    return;
  }
  for (const item of items) {
    const nameNode = item.type === 'aliased_import' ? field(item, 'name') : item;
    const alias = item.type === 'aliased_import' ? field(item, 'alias') : null;
    if (!nameNode) continue;
    const name = nameNode.text.replace(/\s+/g, '');
    const local = alias?.text ?? name.split('.').pop()!;
    importSym(alias ?? nameNode, local);
    let b: PyBinding;
    const sub = pkgDir !== null ? ctx.index.submodule(pkgDir, name) : null;
    if (sub) b = { k: 'module', path: sub };
    else if (fromPath) b = { k: 'lazy-import', path: fromPath, name };
    else if (external)
      b = { k: 'external', pkg: external.pkg, spec: `${mod}.${name}`, stdlib: external.stdlib };
    else b = { k: 'unknown' };
    scope.names.set(local, b);
  }
}

export function moduleValue(ctx: PyCtx, spec: string, fromPath: string): PyBinding {
  const hit = ctx.index.resolveAbsolute(spec, fromPath);
  if (hit) return { k: 'module', path: hit.path };
  const top = spec.split('.')[0]!;
  return { k: 'external', pkg: top, spec, stdlib: isStdlib(top) };
}

function bindParams(
  ctx: PyCtx,
  file: PyFile,
  fn: PyNode,
  owner: SymbolRow,
  scope: PyScope,
  cls: SymbolRow | null,
  decorators: string[],
) {
  const params = named(field(fn, 'parameters'));
  const isStatic = decorators.includes('staticmethod');
  const isClassMethod = decorators.includes('classmethod');
  params.forEach((p, i) => {
    let nameNode: PyNode | null = null;
    if (p.type === 'identifier') nameNode = p;
    else if (p.type === 'typed_parameter') nameNode = named(p).find((c) => c.type === 'identifier') ?? null;
    else if (p.type === 'default_parameter' || p.type === 'typed_default_parameter')
      nameNode = field(p, 'name');
    else if (p.type === 'list_splat_pattern' || p.type === 'dictionary_splat_pattern')
      nameNode = named(p).find((c) => c.type === 'identifier') ?? null;
    if (!nameNode || nameNode.type !== 'identifier') return;
    const name = nameNode.text;
    if (cls && i === 0 && !isStatic) {
      // `self` / `cls`: the instance or the class itself.
      scope.names.set(name, isClassMethod ? { k: 'symbol', sym: cls } : { k: 'instance', cls });
      return;
    }
    addSymbol(ctx, file, p, name, 'parameter', owner, { signature: squish(p.text) });
    scope.names.set(name, { k: 'param', name });
  });
}

function visitBlock(
  ctx: PyCtx,
  file: PyFile,
  node: PyNode,
  parent: SymbolRow | null,
  scope: PyScope,
  cls: SymbolRow | null,
) {
  for (const c of named(node)) visit(ctx, file, c, parent, scope, cls);
}

function visit(
  ctx: PyCtx,
  file: PyFile,
  node: PyNode,
  parent: SymbolRow | null,
  scope: PyScope,
  cls: SymbolRow | null,
): void {
  switch (node.type) {
    case 'decorated_definition': {
      const def = field(node, 'definition');
      if (def) visit(ctx, file, def, parent, scope, cls);
      return;
    }
    case 'function_definition': {
      const nameNode = field(node, 'name');
      if (!nameNode) break;
      const name = nameNode.text;
      const decs = decoratorsOf(node).map(decoratorName);
      const tags: string[] = [];
      if (/^async\b/.test(node.text)) tags.push('async');
      for (const d of decs) tags.push(`decorator:${d}`);
      if (/^test_/.test(name) || /(^|\/)(tests?|test_[^/]*|[^/]*_test)\.py$|(^|\/)tests?\//.test(file.path)) {
        if (/^test_/.test(name)) tags.push('test');
      }
      const range = node.parent?.type === 'decorated_definition' ? node.parent : node;
      const sym = addSymbol(ctx, file, range, name, cls ? 'method' : 'function', parent, {
        tags,
        exported: parent === null && !name.startsWith('_'),
        signature: headOf(node),
      });
      ctx.nodeOf.set(sym, node);
      file.defs.set(node.startIndex, sym);
      if (cls) {
        ctx.ownerClass.set(sym, cls);
        ctx.members.get(cls)?.set(name, sym);
      }
      scope.names.set(name, { k: 'symbol', sym });
      const fnScope = newScope('function', scope, file.path);
      file.scopes.set(node.startIndex, fnScope);
      bindParams(ctx, file, node, sym, fnScope, cls, decs);
      const body = field(node, 'body');
      if (body) visitBlock(ctx, file, body, sym, fnScope, null);
      // `self.x = …` inside methods: instance attributes of the class.
      if (cls && body) collectSelfAttrs(ctx, body, fnScope, cls);
      return;
    }
    case 'class_definition': {
      const nameNode = field(node, 'name');
      if (!nameNode) break;
      const name = nameNode.text;
      const range = node.parent?.type === 'decorated_definition' ? node.parent : node;
      const decs = decoratorsOf(node).map(decoratorName);
      const sym = addSymbol(ctx, file, range, name, 'class', parent, {
        exported: parent === null && !name.startsWith('_'),
        signature: headOf(node),
        tags: decs.map((d) => `decorator:${d}`),
      });
      ctx.nodeOf.set(sym, node);
      file.defs.set(node.startIndex, sym);
      ctx.members.set(sym, new Map());
      ctx.attrs.set(sym, new Map());
      if (cls) ctx.members.get(cls)?.set(name, sym);
      scope.names.set(name, { k: 'symbol', sym });
      const supers = named(field(node, 'superclasses')).filter((c) => c.type !== 'keyword_argument');
      ctx.bases.set(sym, { nodes: supers, scope });
      const classScope = newScope('class', scope, file.path);
      file.scopes.set(node.startIndex, classScope);
      const body = field(node, 'body');
      if (body) visitBlock(ctx, file, body, sym, classScope, sym);
      return;
    }
    case 'import_statement':
    case 'import_from_statement':
      bindImports(ctx, file, node, parent, scope);
      return;
    case 'expression_statement': {
      const a = named(node)[0];
      if (a && a.type === 'assignment') {
        bindAssignment(ctx, file, a, parent, scope, cls);
        return;
      }
      break;
    }
    case 'for_statement': {
      for (const t of targetNames(field(node, 'left'))) scope.names.set(t.text, { k: 'unknown' });
      break;
    }
    case 'as_pattern': {
      const alias = field(node, 'alias');
      for (const t of targetNames(alias ? (named(alias)[0] ?? alias) : null))
        scope.names.set(t.text, { k: 'unknown' });
      break;
    }
    case 'lambda':
      return; // its parameters are local to the lambda
    default:
      break;
  }
  visitBlock(ctx, file, node, parent, scope, cls);
}

function bindAssignment(
  ctx: PyCtx,
  file: PyFile,
  a: PyNode,
  parent: SymbolRow | null,
  scope: PyScope,
  cls: SymbolRow | null,
) {
  const left = field(a, 'left');
  const right = field(a, 'right');
  // Chained assignment `a = b = value`: the right side is itself an assignment.
  if (right?.type === 'assignment') bindAssignment(ctx, file, right, parent, scope, cls);
  const value = right?.type === 'assignment' ? field(right, 'right') : right;
  const names = targetNames(left);
  const atTop = scope.kind === 'module' || scope.kind === 'class';
  for (const n of names) {
    const name = n.text;
    if (atTop && value && value.type === 'lambda' && names.length === 1) {
      const sym = addSymbol(ctx, file, a, name, cls ? 'method' : 'function', parent, {
        exported: parent === null && !name.startsWith('_'),
        signature: squish(a.text.split('\n')[0] ?? name),
        tags: ['lambda'],
      });
      ctx.nodeOf.set(sym, value);
      file.defs.set(value.startIndex, sym);
      if (cls) {
        ctx.ownerClass.set(sym, cls);
        ctx.members.get(cls)?.set(name, sym);
      }
      scope.names.set(name, { k: 'symbol', sym });
      continue;
    }
    if (atTop) {
      const sym = addSymbol(ctx, file, a, name, 'variable', parent, {
        exported: parent === null && !name.startsWith('_'),
        signature: squish(a.text.split('\n')[0] ?? name),
      });
      ctx.nodeOf.set(sym, a);
    }
    scope.names.set(name, value && names.length === 1 ? { k: 'expr', node: value, scope } : { k: 'unknown' });
  }
  if (value) visitBlock(ctx, file, value, parent, scope, cls);
}

function collectSelfAttrs(ctx: PyCtx, body: PyNode, scope: PyScope, cls: SymbolRow) {
  const attrs = ctx.attrs.get(cls);
  if (!attrs) return;
  const stack = [body];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.type === 'function_definition' || n.type === 'class_definition' || n.type === 'lambda') continue;
    if (n.type === 'assignment') {
      const left = field(n, 'left');
      const right = field(n, 'right');
      if (left?.type === 'attribute' && right) {
        const obj = field(left, 'object');
        const attr = field(left, 'attribute');
        if (
          obj?.type === 'identifier' &&
          attr &&
          scope.names.get(obj.text)?.k === 'instance' &&
          !attrs.has(attr.text)
        )
          attrs.set(attr.text, { k: 'expr', node: right, scope });
      }
    }
    for (const c of named(n)) stack.push(c);
  }
}

/** Run pass 1 over one parsed file. */
export function collectFile(ctx: PyCtx, file: PyFile): void {
  visitBlock(ctx, file, file.root, null, file.module, null);
}
