import type { SymbolRow } from '../types';
import { ModuleIndex } from './modules';
import { BUILTINS, type PyBinding, type PyCtx, type PyScope, type PyValue } from './model';
import { field, named, type PyNode } from './syntax';

/**
 * Static evaluation of Python names and expressions to what they stand for (a repository function or class, an
 * instance of a repository class, a module, an installed package, a parameter …). Only what the code shows is used:
 * a call to a repository class yields an instance of it; nothing else about return values is assumed. Values found
 * through such an inference carry `inferred` so the edges built from them are marked as patterns, not parser facts.
 */

const UNKNOWN: PyValue = { k: 'unknown' };
const MAX_DEPTH = 12;

export class Resolver {
  private readonly resolving = new Set<PyBinding>();
  constructor(private readonly ctx: PyCtx) {}

  /** Resolve a binding to a value (lazy imports and deferred expressions are evaluated on demand, once each). */
  binding(b: PyBinding | undefined, depth = 0): PyValue | null {
    if (!b) return null;
    if (depth > MAX_DEPTH) return UNKNOWN;
    if (b.k === 'lazy-import') {
      if (this.ctx.broken.has(b.path)) return { k: 'broken', path: b.path };
      return this.moduleMember(b.path, b.name, depth + 1) ?? UNKNOWN;
    }
    if (b.k === 'expr') {
      if (this.resolving.has(b)) return UNKNOWN;
      this.resolving.add(b);
      try {
        return this.valueOf(b.node, b.scope, depth + 1, true);
      } finally {
        this.resolving.delete(b);
      }
    }
    return b;
  }

  /** Look a name up through enclosing scopes (class bodies are not visible from inside their methods). */
  lookup(name: string, scope: PyScope, depth = 0): PyValue | null {
    let s: PyScope | null = scope;
    let first = true;
    while (s) {
      if (first || s.kind !== 'class') {
        const b = s.names.get(name);
        if (b) return this.binding(b, depth);
        for (const star of s.stars) {
          const v = this.moduleMember(star, name, depth + 1, true);
          if (v) return v;
        }
      }
      first = false;
      s = s.parent;
    }
    if (BUILTINS.has(name)) return { k: 'builtin', name };
    return null;
  }

  /** A top-level name of a module file (or a submodule when the file is a package `__init__.py`). */
  moduleMember(path: string, name: string, depth = 0, publicOnly = false): PyValue | null {
    if (depth > MAX_DEPTH) return null;
    if (this.ctx.broken.has(path)) return { k: 'broken', path };
    const file = this.ctx.files.get(path);
    if (file && (!publicOnly || !name.startsWith('_'))) {
      const b = file.module.names.get(name);
      if (b) return this.binding(b, depth + 1);
      for (const star of file.module.stars) {
        const v = this.moduleMember(star, name, depth + 1, true);
        if (v) return v;
      }
    }
    const pkg = ModuleIndex.packageOf(path);
    if (pkg !== null) {
      const sub = this.ctx.index.submodule(pkg, name);
      if (sub) return { k: 'module', path: sub };
    }
    return null;
  }

  /** Base classes of a repository class that are themselves repository classes, in declaration order. */
  basesOf(cls: SymbolRow, depth = 0): SymbolRow[] {
    const b = this.ctx.bases.get(cls);
    if (!b || depth > MAX_DEPTH) return [];
    const out: SymbolRow[] = [];
    for (const n of b.nodes) {
      const v = this.valueOf(n, b.scope, depth + 1);
      if (v.k === 'symbol' && v.sym.kind === 'class' && v.sym !== cls) out.push(v.sym);
    }
    return out;
  }

  /** External packages a class inherits from (`class User(db.Model)` → flask_sqlalchemy …). */
  externalBases(cls: SymbolRow): string[] {
    const b = this.ctx.bases.get(cls);
    if (!b) return [];
    const out: string[] = [];
    for (const n of b.nodes) {
      const v = this.valueOf(n, b.scope, 1);
      if (v.k === 'external') out.push(v.spec);
    }
    return out;
  }

  /**
   * A member the class does not define but may inherit from an installed package (`Question.objects` from
   * `django.db.models.Model`): attributed to the first such package base, searched through repository bases too.
   */
  private inheritedExternal(
    cls: SymbolRow,
    attr: string,
    depth = 0,
    seen = new Set<SymbolRow>(),
  ): PyValue | null {
    if (seen.has(cls) || depth > MAX_DEPTH) return null;
    seen.add(cls);
    const b = this.ctx.bases.get(cls);
    if (b)
      for (const n of b.nodes) {
        const v = this.valueOf(n, b.scope, depth + 1);
        if (v.k === 'external') return { ...v, spec: `${v.spec}.${attr}` };
      }
    for (const base of this.basesOf(cls, depth + 1)) {
      const v = this.inheritedExternal(base, attr, depth + 1, seen);
      if (v) return v;
    }
    return null;
  }

  /** A method (or nested class) of a class, searching its repository base classes too. */
  classMember(cls: SymbolRow, name: string, depth = 0, seen = new Set<SymbolRow>()): SymbolRow | null {
    if (seen.has(cls) || depth > MAX_DEPTH) return null;
    seen.add(cls);
    const own = this.ctx.members.get(cls)?.get(name);
    if (own) return own;
    for (const base of this.basesOf(cls, depth + 1)) {
      const hit = this.classMember(base, name, depth + 1, seen);
      if (hit) return hit;
    }
    return null;
  }

  private instanceAttr(
    cls: SymbolRow,
    name: string,
    depth: number,
    seen = new Set<SymbolRow>(),
  ): PyValue | null {
    if (seen.has(cls) || depth > MAX_DEPTH) return null;
    seen.add(cls);
    const b = this.ctx.attrs.get(cls)?.get(name);
    if (b) return this.binding(b, depth + 1);
    for (const base of this.basesOf(cls, depth + 1)) {
      const v = this.instanceAttr(base, name, depth + 1, seen);
      if (v) return v;
    }
    return null;
  }

  /** `value.attr` */
  member(base: PyValue, attr: string, depth: number): PyValue {
    switch (base.k) {
      case 'module':
        return this.moduleMember(base.path, attr, depth + 1) ?? UNKNOWN;
      case 'symbol': {
        if (base.sym.kind !== 'class') return UNKNOWN;
        const m = this.classMember(base.sym, attr, depth + 1);
        if (m) return { k: 'symbol', sym: m, ...(base.inferred ? { inferred: true } : {}) };
        return this.inheritedExternal(base.sym, attr) ?? UNKNOWN;
      }
      case 'instance': {
        const m = this.classMember(base.cls, attr, depth + 1);
        if (m) return { k: 'symbol', sym: m, ...(base.inferred ? { inferred: true } : {}) };
        const a = this.instanceAttr(base.cls, attr, depth + 1);
        if (a && a.k !== 'unknown') return markInferred(a);
        return this.inheritedExternal(base.cls, attr) ?? UNKNOWN;
      }
      case 'external':
        return { ...base, spec: `${base.spec}.${attr}` };
      case 'broken':
        return base;
      default:
        return UNKNOWN;
    }
  }

  /** Evaluate an expression in a scope. `inferred` marks values that come through an assignment. */
  valueOf(n: PyNode, scope: PyScope, depth = 0, inferred = false): PyValue {
    if (depth > MAX_DEPTH) return UNKNOWN;
    switch (n.type) {
      case 'identifier': {
        const v = this.lookup(n.text, scope, depth + 1) ?? UNKNOWN;
        return inferred ? markInferred(v) : v;
      }
      case 'attribute': {
        const obj = field(n, 'object');
        const attr = field(n, 'attribute');
        if (!obj || !attr) return UNKNOWN;
        return this.member(this.valueOf(obj, scope, depth + 1, inferred), attr.text, depth + 1);
      }
      case 'call': {
        const fn = field(n, 'function');
        if (!fn) return UNKNOWN;
        // super().method: the first repository base class of the enclosing class.
        if (fn.type === 'identifier' && fn.text === 'super') {
          const self = this.lookupSelfClass(scope);
          const base = self ? this.basesOf(self)[0] : undefined;
          return base ? { k: 'instance', cls: base } : UNKNOWN;
        }
        const callee = this.valueOf(fn, scope, depth + 1, inferred);
        if (callee.k === 'symbol' && callee.sym.kind === 'class')
          return { k: 'instance', cls: callee.sym, inferred: true };
        // `SQLAlchemy()`, `Flask(__name__)`: an instance of a package class (named in CapWords by convention).
        // The result of any other package call (`Question.objects.get()`) is of unknown type.
        if (callee.k === 'external' && /^[A-Z]/.test(callee.spec.split('.').pop() ?? '')) return callee;
        return UNKNOWN;
      }
      case 'parenthesized_expression': {
        const inner = named(n)[0];
        return inner ? this.valueOf(inner, scope, depth + 1, inferred) : UNKNOWN;
      }
      case 'await': {
        const inner = named(n)[0];
        return inner ? this.valueOf(inner, scope, depth + 1, inferred) : UNKNOWN;
      }
      default:
        return UNKNOWN;
    }
  }

  /** The class whose method this scope belongs to (via its `self` binding). */
  private lookupSelfClass(scope: PyScope): SymbolRow | null {
    let s: PyScope | null = scope;
    while (s) {
      for (const b of s.names.values()) if (b.k === 'instance' && !b.inferred) return b.cls;
      s = s.parent;
    }
    return null;
  }
}

function markInferred(v: PyValue): PyValue {
  if (v.k === 'symbol' || v.k === 'instance') return v.inferred ? v : { ...v, inferred: true };
  return v;
}
