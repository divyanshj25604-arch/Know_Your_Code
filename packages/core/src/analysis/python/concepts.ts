import type { SymbolRow } from '../types';
import { field, named, stringValue, type PyNode } from './syntax';

/**
 * Concept detectors for Python functions (P3.3 vocabulary). Each looks at one function's own body (nested
 * functions are examined separately) and reports what the code visibly uses. Syntactic evidence only.
 */

const SQL_RE =
  /^\s*(select\s.+\sfrom\s|insert\s+into\s|update\s+\w+\s+set\s|delete\s+from\s|create\s+table\s)/is;

function ownNodes(fn: PyNode): PyNode[] {
  const out: PyNode[] = [];
  const body = field(fn, 'body') ?? fn;
  const stack = [...named(body)];
  while (stack.length) {
    const n = stack.pop()!;
    out.push(n);
    if (n.type === 'function_definition' || n.type === 'class_definition') continue;
    for (const c of named(n)) stack.push(c);
  }
  return out;
}

export function detectPythonConcepts(fn: PyNode, sym: SymbolRow): string[] {
  const found = new Set<string>();
  const nodes = ownNodes(fn);
  const decorators = sym.tags.filter((t) => t.startsWith('decorator:')).map((t) => t.slice(10));
  if (sym.tags.includes('async')) found.add('async-await');
  if (decorators.length) found.add('decorators');
  if (decorators.some((d) => /(^|\.)(lru_cache|cache|cached|cache_page|memoize)$/.test(d)))
    found.add('caching');
  if (decorators.some((d) => /login_required|jwt_required|permission_required|requires_auth|auth/i.test(d)))
    found.add('authentication');
  if (sym.tags.includes('test')) found.add('testing');
  if (sym.kind === 'method') found.add('classes');
  const calls: string[] = [];
  let returnsInner = false;
  const innerDefs = new Set<string>();
  for (const n of nodes) {
    switch (n.type) {
      case 'await':
        found.add('async-await');
        break;
      case 'try_statement':
        found.add('try-catch');
        found.add('error-handling');
        break;
      case 'raise_statement':
        found.add('error-handling');
        break;
      case 'list_comprehension':
      case 'dictionary_comprehension':
      case 'set_comprehension':
      case 'generator_expression':
        found.add('comprehensions');
        break;
      case 'with_statement':
        found.add('context-managers');
        break;
      case 'yield':
        found.add('generators');
        break;
      case 'function_definition': {
        const name = field(n, 'name')?.text;
        if (name) innerDefs.add(name);
        break;
      }
      case 'return_statement': {
        const v = named(n)[0];
        if (v?.type === 'identifier' && innerDefs.has(v.text)) returnsInner = true;
        break;
      }
      case 'call': {
        const f = field(n, 'function');
        if (f) calls.push(f.text.replace(/\s+/g, ''));
        break;
      }
      case 'string': {
        const s = stringValue(n);
        if (s && SQL_RE.test(s)) found.add('sql');
        break;
      }
      case 'attribute': {
        const t = n.text.replace(/\s+/g, '');
        if (t === 'os.environ' || t.startsWith('os.environ.')) found.add('env-variables');
        if (/\.objects\.(filter|get|all|create|exclude|order_by|annotate|update|delete)$/.test(t))
          found.add('orm-query');
        break;
      }
      default:
        break;
    }
  }
  if (returnsInner) found.add('closures');
  for (const c of calls) {
    const last = c.split('.').pop() ?? c;
    if (/^(os\.getenv|getenv|os\.environ\.get|config)$/.test(c)) found.add('env-variables');
    if (/^json\.(loads|dumps|load|dump)$/.test(c) || last === 'jsonify' || last === 'JSONResponse')
      found.add('json');
    if (/^re\.(match|search|sub|compile|findall|fullmatch|split|finditer)$/.test(c)) found.add('regex');
    if (
      /(^|\.)(query|execute|scalars|add|commit|filter_by|select)$/.test(c) &&
      /session|db|query|select/i.test(c)
    )
      found.add('orm-query');
    if (
      /^(generate_password_hash|check_password_hash|make_password|check_password)$/.test(last) ||
      /^bcrypt\./.test(c)
    )
      found.add('password-hashing');
    if (/^jwt\.(encode|decode)$/.test(c) || /create_access_token|decode_token/.test(last)) {
      found.add('jwt');
      found.add('authentication');
    }
    if (/^(login_user|logout_user|authenticate|login)$/.test(last)) found.add('authentication');
    if (last === 'Depends') found.add('dependency-injection');
    if (/^(map|filter|sorted|reduce|functools\.reduce)$/.test(c)) found.add('higher-order-functions');
    if (c === sym.name || c === `self.${sym.name}` || c === `cls.${sym.name}`) found.add('recursion');
  }
  return [...found];
}

/** Concepts a class shows by its declaration (base classes from known packages). */
export function detectClassConcepts(externalBases: string[], repoBases: number): string[] {
  const out = new Set<string>(['classes']);
  if (repoBases > 0 || externalBases.length > 0) out.add('inheritance');
  for (const b of externalBases) {
    if (/^pydantic\.|BaseModel$|Schema$|marshmallow/.test(b)) out.add('validation');
    if (/models\.Model$|\.Model$|declarative_base|DeclarativeBase|SQLModel/.test(b)) out.add('orm-query');
    if (/unittest\.TestCase|TestCase$/.test(b)) out.add('testing');
  }
  return [...out];
}
