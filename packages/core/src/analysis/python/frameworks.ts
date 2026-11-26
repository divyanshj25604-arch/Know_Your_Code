import type { ExpressHandlerRef, ExpressModel, ExpressRoute, ExpressRouter, ExpressUse } from '../express';
import type { SymbolRow } from '../types';
import type { PyBinding, PyCtx, PyFile, PyScope } from './model';
import type { Resolver } from './resolve';
import { field, kwarg, named, positional, stringValue, type PyNode } from './syntax';

/**
 * Python web framework adapters: Flask, FastAPI and Django URL configuration. They read how requests reach code,
 * statically, into the same route model the Express adapter produces, so request-flow discovery (flows.ts) works
 * unchanged, including matching a React `fetch('/api/…')` to a Python route. Everything here is a recognised
 * pattern (provenance "pattern"); anything that cannot be read statically keeps a reason instead of a guess.
 *
 * Not covered (reported as limitations): Django REST framework routers, Flask MethodView registration through
 * `as_view` on blueprints, routes built in loops, and URL rules computed at run time.
 */

type Framework = 'flask' | 'fastapi' | 'django';

interface RouterInfo {
  router: ExpressRouter;
  framework: Framework;
  /** Prefix declared on the router itself (Blueprint url_prefix, APIRouter prefix). */
  ownPrefix: string | null;
}

const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];
const LABEL_MAX = 60;
const label = (n: PyNode) => {
  const t = n.text.replace(/\s+/g, ' ');
  return t.length > LABEL_MAX ? `${t.slice(0, LABEL_MAX - 1)}…` : t;
};
const lineOf = (n: PyNode) => n.startPosition.row + 1;

/** Flask `<int:id>`, FastAPI `{id}` / `{p:path}`, Django `<int:pk>` → Express-style `:id`. */
export function normaliseRoutePath(p: string): string {
  const s = p
    .replace(/<(?:[A-Za-z_][\w]*:)?([A-Za-z_][\w]*)>/g, ':$1')
    .replace(/\{([A-Za-z_][\w]*)(?::[^}]*)?\}/g, ':$1');
  return s.startsWith('/') ? s : `/${s}`;
}

/** A Django `re_path` regex made only of literal segments and named groups → path; otherwise null (dynamic). */
export function regexToPath(re: string): string | null {
  let s = re.replace(/^\^/, '').replace(/\$$/, '');
  s = s.replace(/\(\?P<([A-Za-z_]\w*)>[^)]*\)/g, ':$1');
  if (/[\\()[\]*+?|{}^$]/.test(s.replace(/\\\//g, '/').replace(/\\\./g, '.'))) return null;
  return normaliseRoutePath(s.replace(/\\\//g, '/').replace(/\\\./g, '.'));
}

/**
 * A URL prefix argument: a literal is normalised; a value known only at run time (`settings.API_V1_STR`) is kept as
 * `/{settings.API_V1_STR}` so the route shows that a configured prefix applies instead of silently dropping it.
 */
function prefixOf(n: PyNode | null): string | null {
  if (!n) return null;
  const lit = stringValue(n);
  if (lit !== null) return lit ? normaliseRoutePath(lit) : null;
  const text = n.text.replace(/\s+/g, '');
  return `/{${text.length > 40 ? `${text.slice(0, 39)}…` : text}}`;
}

const joinPrefix = (a: string | null, b: string | null): string | null => {
  if (!a) return b;
  if (!b) return a;
  return `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
};

export function extractPythonRoutes(ctx: PyCtx, r: Resolver): ExpressModel {
  const model: ExpressModel = { routers: [], uses: [], routes: [], clientCalls: [] };
  const routers = new Map<string, RouterInfo>();
  const routerKey = (path: string, node: PyNode) => `${path}:${node.startIndex}`;

  // ---- raw binding lookup (to find *which* router object a name stands for)
  const rawLookup = (name: string, scope: PyScope, depth = 0): { b: PyBinding; path: string } | null => {
    let s: PyScope | null = scope;
    let first = true;
    while (s) {
      if (first || s.kind !== 'class') {
        const b = s.names.get(name);
        if (b) return follow(b, s.path, depth);
      }
      first = false;
      s = s.parent;
    }
    return null;
  };
  const rawMember = (path: string, name: string, depth: number) => {
    const f = ctx.files.get(path);
    const b = f?.module.names.get(name);
    return b ? follow(b, path, depth + 1) : null;
  };
  const follow = (b: PyBinding, path: string, depth: number): { b: PyBinding; path: string } | null => {
    if (depth > 8) return null;
    if (b.k === 'lazy-import') return rawMember(b.path, b.name, depth + 1);
    if (b.k === 'expr' && (b.node.type === 'identifier' || b.node.type === 'attribute'))
      return rawExpr(b.node, b.scope, depth + 1) ?? { b, path };
    return { b, path };
  };
  const rawExpr = (n: PyNode, scope: PyScope, depth = 0): { b: PyBinding; path: string } | null => {
    if (n.type === 'identifier') return rawLookup(n.text, scope, depth);
    if (n.type === 'attribute') {
      const obj = field(n, 'object');
      const attr = field(n, 'attribute');
      if (!obj || !attr) return null;
      const base = r.valueOf(obj, scope);
      if (base.k === 'module') return rawMember(base.path, attr.text, depth);
    }
    return null;
  };
  const routerOf = (n: PyNode | null, scope: PyScope): RouterInfo | null => {
    if (!n) return null;
    const hit = rawExpr(n, scope);
    if (!hit || hit.b.k !== 'expr') return null;
    return routers.get(routerKey(hit.b.scope.path, hit.b.node)) ?? null;
  };

  // ---- handler references
  const refFor = (n: PyNode, scope: PyScope, path: string): ExpressHandlerRef => {
    const base = { label: label(n), path, line: lineOf(n) };
    let target = n;
    let factory = false;
    if (n.type === 'call') {
      const fn = field(n, 'function');
      if (!fn) return { ...base, symbolKey: null, factory: false, external: null, reason: 'not_a_function' };
      target = fn;
      factory = true;
    }
    const v = r.valueOf(target, scope);
    if (v.k === 'symbol' && v.sym.kind !== 'variable' && v.sym.kind !== 'import')
      return { ...base, symbolKey: v.sym.key, factory, external: null, reason: null };
    if (v.k === 'external') return { ...base, symbolKey: null, factory, external: v.pkg, reason: null };
    return {
      ...base,
      symbolKey: null,
      factory,
      external: null,
      reason: v.k === 'unknown' ? 'no_declaration' : 'not_a_function',
    };
  };
  const fnRef = (sym: SymbolRow, path: string, line: number): ExpressHandlerRef => ({
    label: sym.qualifiedName,
    symbolKey: sym.key,
    factory: false,
    external: null,
    reason: null,
    path,
    line,
  });
  const tagHandler = (sym: SymbolRow | undefined) => {
    if (!sym) return;
    for (const t of ['route-handler', 'concept:http-request-response', 'concept:rest-api'])
      if (!sym.tags.includes(t)) sym.tags.push(t);
  };

  // ---- walk every file with its scopes
  interface Frame {
    scope: PyScope;
  }
  const walkFile = (file: PyFile, visit: (n: PyNode, frame: Frame) => void) => {
    const go = (n: PyNode, frame: Frame) => {
      visit(n, frame);
      let inner = frame;
      if (n.type === 'function_definition' || n.type === 'class_definition') {
        const s = file.scopes.get(n.startIndex);
        if (s) inner = { scope: s };
        for (const c of named(n)) go(c, c.type === 'block' ? inner : frame);
        return;
      }
      for (const c of named(n)) go(c, inner);
    };
    go(file.root, { scope: file.module });
  };

  // 1. Routers: app = Flask(__name__), bp = Blueprint(...), app = FastAPI(), router = APIRouter(prefix=...)
  for (const file of ctx.files.values()) {
    walkFile(file, (n, frame) => {
      if (n.type !== 'assignment') return;
      const left = field(n, 'left');
      const right = field(n, 'right');
      if (left?.type !== 'identifier' || right?.type !== 'call') return;
      const fn = field(right, 'function');
      if (!fn) return;
      const v = r.valueOf(fn, frame.scope);
      if (v.k !== 'external') return;
      const last = v.spec.split('.').pop();
      let framework: Framework | null = null;
      let kind: 'app' | 'router' = 'app';
      if (v.pkg === 'flask' && last === 'Flask') framework = 'flask';
      else if (v.pkg === 'flask' && last === 'Blueprint') [framework, kind] = ['flask', 'router'];
      else if (v.pkg === 'fastapi' && last === 'FastAPI') framework = 'fastapi';
      else if (v.pkg === 'fastapi' && last === 'APIRouter') [framework, kind] = ['fastapi', 'router'];
      if (!framework) return;
      const args = field(right, 'arguments');
      const ownPrefix = prefixOf(kwarg(args, framework === 'flask' ? 'url_prefix' : 'prefix'));
      const id = `${file.path}#${left.text}@${lineOf(n)}`;
      const info: RouterInfo = {
        router: { id, kind, name: left.text, path: file.path, line: lineOf(n), framework },
        framework,
        ownPrefix,
      };
      routers.set(routerKey(file.path, right), info);
      model.routers.push(info.router);
    });
  }

  // 2. Routes, middleware and mounts.
  for (const file of ctx.files.values()) {
    walkFile(file, (n, frame) => {
      if (n.type === 'decorated_definition') decorated(file, n, frame.scope);
      else if (n.type === 'call') registration(file, n, frame.scope);
    });
  }

  function decorated(file: PyFile, n: PyNode, scope: PyScope) {
    const def = field(n, 'definition');
    if (!def || def.type !== 'function_definition') return;
    const sym = file.defs.get(def.startIndex);
    if (!sym) return;
    const decs = named(n).filter((c) => c.type === 'decorator');
    decs.forEach((dec, i) => {
      const e = named(dec)[0];
      if (!e) return;
      // @app.before_request / @app.middleware("http"): application-wide middleware.
      const fnExpr = e.type === 'call' ? field(e, 'function') : e;
      if (fnExpr?.type !== 'attribute') return;
      const method = field(fnExpr, 'attribute')?.text ?? '';
      const info = routerOf(field(fnExpr, 'object'), scope);
      if (!info) return;
      if (method === 'before_request' || method === 'before_app_request' || method === 'middleware') {
        model.uses.push({
          router: info.router.id,
          order: -1,
          prefix: null,
          mount: null,
          handler: fnRef(sym, file.path, lineOf(def)),
          path: file.path,
          line: lineOf(dec),
        });
        return;
      }
      const isRoute = method === 'route' || method === 'api_route' || VERBS.includes(method);
      if (!isRoute || e.type !== 'call') return;
      const args = field(e, 'arguments');
      const rawPath =
        stringValue(positional(args)[0]) ??
        stringValue(kwarg(args, 'rule')) ??
        stringValue(kwarg(args, 'path'));
      let routePath = rawPath === null ? null : normaliseRoutePath(rawPath);
      if (routePath !== null && info.framework === 'fastapi' && info.ownPrefix)
        routePath = joinPrefix(info.ownPrefix, routePath);
      const methodsNode = kwarg(args, 'methods');
      const methods = VERBS.includes(method)
        ? [method.toUpperCase()]
        : methodsNode
          ? named(methodsNode)
              .map((m) => stringValue(m)?.toUpperCase())
              .filter((m): m is string => !!m)
          : ['GET'];
      // Decorators below the route decorator wrap the function: they run first (login_required …).
      const middleware: ExpressHandlerRef[] = [];
      for (const inner of decs.slice(i + 1)) {
        const ie = named(inner)[0];
        if (!ie) continue;
        const ifn = ie.type === 'call' ? field(ie, 'function') : ie;
        const im = ifn?.type === 'attribute' ? field(ifn, 'attribute')?.text : null;
        if (im && (im === 'route' || VERBS.includes(im)) && routerOf(field(ifn!, 'object'), scope)) continue;
        middleware.push(refFor(ie, scope, file.path));
      }
      // FastAPI dependencies: dependencies=[Depends(x)] on the decorator and Depends(x) parameter defaults.
      if (info.framework === 'fastapi') {
        for (const d of named(kwarg(args, 'dependencies')))
          middleware.push(...dependsRefs(d, scope, file.path));
        for (const p of named(field(def, 'parameters'))) {
          const value = field(p, 'value');
          if (value) middleware.push(...dependsRefs(value, scope, file.path));
        }
      }
      tagHandler(sym);
      for (const m of methods.length ? methods : ['GET']) {
        const route: ExpressRoute = {
          router: info.router.id,
          order: dec.startIndex,
          method: m,
          routePath,
          handlers: [...middleware, fnRef(sym, file.path, lineOf(def))],
          path: file.path,
          line: lineOf(dec),
        };
        model.routes.push(route);
      }
    });
  }

  function dependsRefs(n: PyNode, scope: PyScope, path: string): ExpressHandlerRef[] {
    if (n.type !== 'call') return [];
    const fn = field(n, 'function');
    if (!fn || (fn.text.split('.').pop() ?? '') !== 'Depends') return [];
    const target = positional(field(n, 'arguments'))[0];
    if (!target) return [];
    const ref = refFor(target, scope, path);
    return [{ ...ref, label: `Depends(${ref.label})` }];
  }

  function registration(file: PyFile, call: PyNode, scope: PyScope) {
    const fn = field(call, 'function');
    if (fn?.type !== 'attribute') return;
    const method = field(fn, 'attribute')?.text ?? '';
    const info = routerOf(field(fn, 'object'), scope);
    if (!info) return;
    const args = field(call, 'arguments');
    const first = positional(args)[0] ?? null;
    if (method === 'register_blueprint' || method === 'include_router') {
      const child = routerOf(first, scope);
      if (!child) {
        if (first)
          model.uses.push({
            router: info.router.id,
            order: call.startIndex,
            prefix: null,
            mount: null,
            handler: { ...refFor(first, scope, file.path), reason: 'unmounted_router' },
            path: file.path,
            line: lineOf(call),
          });
        return;
      }
      const given = prefixOf(kwarg(args, method === 'register_blueprint' ? 'url_prefix' : 'prefix'));
      const prefix = method === 'register_blueprint' ? (given ?? child.ownPrefix) : given;
      const use: ExpressUse = {
        router: info.router.id,
        order: call.startIndex,
        prefix,
        mount: child.router.id,
        handler: null,
        path: file.path,
        line: lineOf(call),
      };
      model.uses.push(use);
      return;
    }
    if (method === 'before_request' && first) {
      model.uses.push({
        router: info.router.id,
        order: -1,
        prefix: null,
        mount: null,
        handler: refFor(first, scope, file.path),
        path: file.path,
        line: lineOf(call),
      });
      return;
    }
    if (method === 'add_middleware' && first) {
      model.uses.push({
        router: info.router.id,
        order: -1,
        prefix: null,
        mount: null,
        handler: refFor(first, scope, file.path),
        path: file.path,
        line: lineOf(call),
      });
      return;
    }
    if (method === 'add_url_rule') {
      const rule = stringValue(first) ?? stringValue(kwarg(args, 'rule'));
      const view = positional(args)[2] ?? kwarg(args, 'view_func');
      if (!view) return;
      const methodsNode = kwarg(args, 'methods');
      const methods = methodsNode
        ? named(methodsNode)
            .map((m) => stringValue(m)?.toUpperCase())
            .filter((m): m is string => !!m)
        : ['GET'];
      const ref = refFor(view, scope, file.path);
      for (const m of methods)
        model.routes.push({
          router: info.router.id,
          order: call.startIndex,
          method: m,
          routePath: rule === null ? null : normaliseRoutePath(rule),
          handlers: [ref],
          path: file.path,
          line: lineOf(call),
        });
    }
  }

  djangoRoutes(ctx, r, model, refFor, tagHandler);
  // Route registrations as graph edges (like the Express analyser's route_handler edges), so a handler's
  // "called by / used by" shows the route that runs it.
  const seen = new Set<string>();
  for (const route of model.routes) {
    const h = route.handlers.at(-1);
    if (!h?.symbolKey || h.factory) continue;
    const target = ctx.symbols.find((s) => s.key === h.symbolKey);
    if (!target) continue;
    const k = `${route.path}:${route.line}:${route.method}:${h.symbolKey}`;
    if (seen.has(k)) continue;
    seen.add(k);
    ctx.edges.push({
      type: 'route_handler',
      sourceKey: null,
      sourcePath: route.path,
      targetKey: target.key,
      targetPath: target.path,
      targetExternal: null,
      line: route.line,
      provenance: 'pattern',
      reason: null,
      meta: { method: route.method, path: route.routePath ?? '(dynamic)' },
    });
  }
  return model;
}

/** Django: `urlpatterns = [path('items/<int:pk>/', views.detail), path('api/', include('api.urls'))]`. */
function djangoRoutes(
  ctx: PyCtx,
  r: Resolver,
  model: ExpressModel,
  refFor: (n: PyNode, scope: PyScope, path: string) => ExpressHandlerRef,
  tagHandler: (s: SymbolRow | undefined) => void,
) {
  const confs = new Map<string, { file: PyFile; lists: PyNode[] }>();
  for (const file of ctx.files.values()) {
    const lists: PyNode[] = [];
    for (const st of named(file.root)) {
      const a = st.type === 'expression_statement' ? named(st)[0] : null;
      if (!a || (a.type !== 'assignment' && a.type !== 'augmented_assignment')) continue;
      if (field(a, 'left')?.text !== 'urlpatterns') continue;
      const right = field(a, 'right');
      if (right && (right.type === 'list' || right.type === 'tuple')) lists.push(right);
    }
    if (lists.length) confs.set(file.path, { file, lists });
  }
  if (confs.size === 0) return;
  const included = new Set<string>();
  const routerId = (path: string) => `${path}#urlpatterns`;
  const pending: { router: ExpressRouter; path: string }[] = [];
  for (const [path, { file, lists }] of confs) {
    const router: ExpressRouter = {
      id: routerId(path),
      kind: 'router',
      name: 'urlpatterns',
      path,
      line: lineOf(lists[0]!),
      framework: 'django',
    };
    pending.push({ router, path });
    for (const list of lists) {
      for (const el of named(list)) {
        if (el.type !== 'call') continue;
        const fn = field(el, 'function');
        if (!fn) continue;
        const v = r.valueOf(fn, file.module);
        const fname = fn.text.split('.').pop() ?? '';
        if (!(v.k === 'external' && v.pkg === 'django') || !['path', 're_path', 'url'].includes(fname))
          continue;
        const args = field(el, 'arguments');
        const pos = positional(args);
        const raw = stringValue(pos[0]);
        const routePath = raw === null ? null : fname === 'path' ? normaliseRoutePath(raw) : regexToPath(raw);
        const view = pos[1] ?? kwarg(args, 'view');
        if (!view) continue;
        // include('app.urls') or include(module): a mount of another URL configuration.
        if (view.type === 'call' && (field(view, 'function')?.text.split('.').pop() ?? '') === 'include') {
          const target = positional(field(view, 'arguments'))[0];
          let child: string | null = null;
          const spec = stringValue(target ?? null);
          if (spec) child = ctx.index.resolveAbsolute(spec, path)?.path ?? null;
          else if (target) {
            const tv = r.valueOf(target, file.module);
            if (tv.k === 'module') child = tv.path;
          }
          if (child && confs.has(child)) {
            included.add(child);
            model.uses.push({
              router: router.id,
              order: el.startIndex,
              prefix: routePath,
              mount: routerId(child),
              handler: null,
              path,
              line: lineOf(el),
            });
          }
          continue;
        }
        // Class-based view: Cls.as_view() → one route per HTTP method the class defines.
        if (view.type === 'call') {
          const vf = field(view, 'function');
          if (vf?.type === 'attribute' && field(vf, 'attribute')?.text === 'as_view') {
            const cv = r.valueOf(field(vf, 'object')!, file.module);
            if (cv.k === 'symbol' && cv.sym.kind === 'class') {
              const methods = ['get', 'post', 'put', 'patch', 'delete']
                .map((m) => [m, r.classMember(cv.sym, m)] as const)
                .filter((x): x is readonly [string, SymbolRow] => x[1] !== null);
              if (methods.length) {
                for (const [m, sym] of methods) {
                  tagHandler(sym);
                  model.routes.push({
                    router: router.id,
                    order: el.startIndex,
                    method: m.toUpperCase(),
                    routePath,
                    handlers: [
                      {
                        label: `${cv.sym.name}.${m}`,
                        symbolKey: sym.key,
                        factory: false,
                        external: null,
                        reason: null,
                        path,
                        line: lineOf(el),
                      },
                    ],
                    path,
                    line: lineOf(el),
                  });
                }
                continue;
              }
            }
          }
        }
        const ref = refFor(view, file.module, path);
        if (ref.symbolKey) tagHandler(ctx.symbols.find((s) => s.key === ref.symbolKey));
        model.routes.push({
          router: router.id,
          order: el.startIndex,
          method: 'ALL',
          routePath,
          handlers: [ref],
          path,
          line: lineOf(el),
        });
      }
    }
  }
  for (const p of pending) {
    if (!included.has(p.path)) p.router.kind = 'app';
    model.routers.push(p.router);
  }
}
