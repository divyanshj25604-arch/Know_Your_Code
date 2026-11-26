import { Node, SyntaxKind, ts, type SourceFile } from 'ts-morph';
import {
  emptyExpressModel,
  type ExpressHandlerRef,
  type ExpressHelpers,
  type ExpressModel,
  type ExpressRouter,
} from './express';
import { toRelPath } from './project';

/**
 * Fastify adapter. Statically reads how a Fastify application is wired into the same route model as Express, so
 * request-flow discovery works unchanged:
 *  - instances: `const app = Fastify()` / `fastify()` (imported from the `fastify` package);
 *  - plugins: functions passed to `x.register(plugin, { prefix })`, whose first parameter is the plugin's instance,
 *    and exported functions whose first parameter is typed `FastifyInstance` (an unmounted plugin when no register
 *    call is found, reported as such);
 *  - routes: `x.get|post|…(path, [options], handler)` and `x.route({ method, url, handler, preHandler })`, with
 *    `preHandler`/`onRequest`/`preValidation` options as route-level middleware;
 *  - hooks: `x.addHook('onRequest' | 'preHandler' | 'preValidation' | 'preParsing', fn)`, which apply to every route
 *    in that plugin context (Fastify encapsulation), whatever their order.
 * Everything is a recognised pattern (provenance "pattern"); nothing is executed.
 */

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)\/|[._-](test|spec)\.[a-z]+$/;
const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);
const HOOKS = new Set(['onRequest', 'preParsing', 'preValidation', 'preHandler']);
const LABEL_MAX = 60;
const label = (n: Node) => {
  const t = n.getText().replace(/\s+/g, ' ');
  return t.length > LABEL_MAX ? `${t.slice(0, LABEL_MAX - 1)}…` : t;
};
const literal = (n: Node | undefined): string | null =>
  n && (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) ? n.getLiteralText() : null;
const prop = (obj: Node | undefined, name: string): Node | undefined => {
  if (!obj || !Node.isObjectLiteralExpression(obj)) return undefined;
  const p = obj.getProperty(name);
  if (p && Node.isPropertyAssignment(p)) return p.getInitializer();
  if (p && Node.isShorthandPropertyAssignment(p)) return p.getNameNode();
  if (p && Node.isMethodDeclaration(p)) return p;
  return undefined;
};

type FnNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
const isFn = (n: ts.Node): n is FnNode =>
  ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);

export function extractFastify(h: ExpressHelpers, files: SourceFile[]): ExpressModel {
  const model = emptyExpressModel();
  const relevant = files.filter((sf) => /\bfastify\b/i.test(sf.getFullText()));
  if (relevant.length === 0) return model;

  const byDecl = new Map<ts.Node, string>(); // instance variable declaration → router id
  const byFn = new Map<ts.Node, string>(); // plugin function → router id
  const add = (r: ExpressRouter) => {
    if (!model.routers.some((x) => x.id === r.id)) model.routers.push(r);
  };

  const fileByPath = new Map(files.map((sf) => [h.relPath(sf), sf.compilerNode]));
  /** The function a module exports as a whole: `module.exports = fn`, `export default fn`, `export default function`. */
  const exportedFunction = (sf: ts.SourceFile, depth: number): FnNode | null => {
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))
        return st;
      if (ts.isExportAssignment(st)) return fnOf(st.expression, depth + 1);
      if (
        ts.isExpressionStatement(st) &&
        ts.isBinaryExpression(st.expression) &&
        st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        st.expression.left.getText(sf) === 'module.exports'
      )
        return fnOf(st.expression.right, depth + 1);
    }
    return null;
  };
  /**
   * The function a plugin argument stands for: an inline function, a declaration it names (across files and
   * imports), `require('./x')` / `import('./x')` of a module exporting one, or a wrapper such as fastify-plugin's
   * `fp(fn)` around one.
   */
  const fnOf = (n: ts.Node, depth = 0): FnNode | null => {
    if (depth > 8) return null;
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)) return n;
    if (ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n)) return fnOf(n.expression, depth + 1);
    if (ts.isCallExpression(n)) {
      const spec = n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) ? n.arguments[0].text : null;
      const isLoader =
        (ts.isIdentifier(n.expression) && n.expression.text === 'require') ||
        n.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isLoader) {
        const rel = spec ? h.resolveFile(spec, n.getSourceFile().fileName) : null;
        const sf = rel ? fileByPath.get(rel) : undefined;
        return sf ? exportedFunction(sf, depth + 1) : null;
      }
      const first = n.arguments[0];
      return first ? fnOf(first, depth + 1) : null; // fp(fn), fastifyPlugin(fn, opts)
    }
    if (!ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n)) return null;
    let sym = h.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(n) ? n.name : n);
    for (let i = 0; sym && i < 5; i++) {
      for (const d of sym.declarations ?? []) {
        if (isFn(d)) return d;
        if (ts.isVariableDeclaration(d) && d.initializer) {
          const r = fnOf(d.initializer, depth + 1);
          if (r) return r;
        }
        if (ts.isExportAssignment(d)) {
          const r = fnOf(d.expression, depth + 1);
          if (r) return r;
        }
      }
      if (!(sym.flags & ts.SymbolFlags.Alias)) break;
      try {
        sym = h.checker.getAliasedSymbol(sym);
      } catch {
        break;
      }
    }
    return null;
  };
  const functionOf = (e: Node): FnNode | null => fnOf(e.compilerNode);
  const pluginRouter = (fn: FnNode): string => {
    const known = byFn.get(fn);
    if (known) return known;
    const sf = fn.getSourceFile();
    const p = toRelPath(sf.fileName) ?? sf.fileName;
    const line = sf.getLineAndCharacterOfPosition(fn.getStart()).line + 1;
    let name = 'plugin';
    if (ts.isFunctionDeclaration(fn) && fn.name) name = fn.name.text;
    else if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name))
      name = fn.parent.name.text;
    const id = `${p}#${name}@${line}`;
    byFn.set(fn, id);
    add({ id, kind: 'router', name, path: p, line, framework: 'fastify' });
    return id;
  };

  /** Which Fastify instance an expression is: an app variable, or the first parameter of a plugin function. */
  const routerOf = (e: Node | undefined): string | null => {
    // Fastify methods return the instance: `app.register(a).register(b)` chains on the same instance.
    if (e && Node.isCallExpression(e)) {
      const c = e.getExpression();
      return Node.isPropertyAccessExpression(c) ? routerOf(c.getExpression()) : null;
    }
    if (e && Node.isParenthesizedExpression(e)) return routerOf(e.getExpression());
    if (!e || !Node.isIdentifier(e)) return null;
    const sym = h.checker.getSymbolAtLocation(e.compilerNode);
    for (const d of sym?.declarations ?? []) {
      const r = byDecl.get(d);
      if (r) return r;
      if (ts.isParameter(d) && isFn(d.parent) && d.parent.parameters[0] === d) {
        const r2 = byFn.get(d.parent);
        if (r2) return r2;
      }
    }
    return null;
  };

  // 1. Instances (instances created by test files are test setup, not the application).
  for (const sf of relevant) {
    const p = h.relPath(sf);
    if (TEST_FILE.test(p)) continue;
    for (const vd of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
      const nameNode = vd.getNameNode();
      const init = vd.getInitializer();
      if (!Node.isIdentifier(nameNode) || !init || !Node.isCallExpression(init)) continue;
      if (h.externalOrigin(init.getExpression().compilerNode) !== 'fastify') continue;
      const id = `${p}#${nameNode.getText()}`;
      byDecl.set(vd.compilerNode, id);
      add({
        id,
        kind: 'app',
        name: nameNode.getText(),
        path: p,
        line: vd.getStartLineNumber(),
        framework: 'fastify',
      });
    }
  }
  // fastify-cli apps: the plugin a top-level entry file exports is the application root.
  if (model.routers.length === 0)
    for (const sf of relevant)
      if (/^(src\/)?(index|app|server|main)\.(js|cjs|mjs|ts)$/.test(h.relPath(sf))) {
        const fn = exportedFunction(sf.compilerNode, 0);
        if (fn && fn.parameters.length > 0) pluginRouter(fn);
      }
  // 2. Plugins: functions passed to register(), and functions taking a FastifyInstance first.
  for (const sf of relevant) {
    sf.forEachDescendant((n) => {
      if (Node.isCallExpression(n)) {
        const c = n.getExpression();
        if (Node.isPropertyAccessExpression(c) && c.getName() === 'register') {
          const fn = n.getArguments()[0] && functionOf(n.getArguments()[0]!);
          if (fn) pluginRouter(fn);
        }
      } else if (Node.isFunctionDeclaration(n) || Node.isArrowFunction(n) || Node.isFunctionExpression(n)) {
        const first = n.getParameters()[0];
        if (first && /\bFastifyInstance\b/.test(first.getTypeNode()?.getText() ?? ''))
          pluginRouter(n.compilerNode);
      }
    });
  }
  if (model.routers.length === 0) return model;

  const handlerRef = (arg: Node, p: string): ExpressHandlerRef => {
    const base = { label: label(arg), path: p, line: arg.getStartLineNumber(), factory: false };
    if (
      Node.isArrowFunction(arg) ||
      Node.isFunctionExpression(arg) ||
      Node.isIdentifier(arg) ||
      Node.isPropertyAccessExpression(arg)
    ) {
      const sym = h.functionSymbol(arg);
      if (sym) return { ...base, symbolKey: sym.key, external: null, reason: null };
      const ext = h.externalOrigin(arg.compilerNode);
      if (ext) return { ...base, symbolKey: null, external: ext, reason: 'external_package' };
      return { ...base, symbolKey: null, external: null, reason: 'no_declaration' };
    }
    if (Node.isMethodDeclaration(arg)) {
      const sym = h.functionSymbol(arg);
      return sym
        ? { ...base, symbolKey: sym.key, external: null, reason: null }
        : { ...base, symbolKey: null, external: null, reason: 'no_declaration' };
    }
    if (Node.isCallExpression(arg)) {
      const ext = h.externalOrigin(arg.getExpression().compilerNode);
      if (ext) return { ...base, symbolKey: null, external: ext, reason: 'external_package' };
      const sym = h.functionSymbol(arg.getExpression());
      if (sym) return { ...base, symbolKey: sym.key, factory: true, external: null, reason: null };
    }
    return { ...base, symbolKey: null, external: null, reason: 'not_a_function' };
  };
  const hookRefs = (opts: Node | undefined, p: string): ExpressHandlerRef[] => {
    const out: ExpressHandlerRef[] = [];
    for (const hook of ['onRequest', 'preParsing', 'preValidation', 'preHandler']) {
      const v = prop(opts, hook);
      if (!v) continue;
      const list = Node.isArrayLiteralExpression(v) ? v.getElements() : [v];
      for (const el of list) out.push(handlerRef(el, p));
    }
    return out;
  };

  // 3. register mounts, routes and hooks.
  for (const sf of relevant) {
    const p = h.relPath(sf);
    sf.forEachDescendant((n) => {
      if (!Node.isCallExpression(n)) return;
      const callee = n.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) return;
      const router = routerOf(callee.getExpression());
      if (!router) return;
      const method = callee.getName();
      const args = n.getArguments();
      if (method === 'register') {
        const fn = args[0] && functionOf(args[0]);
        if (!fn) return;
        model.uses.push({
          router,
          order: n.getStart(),
          prefix: literal(prop(args[1], 'prefix')),
          mount: pluginRouter(fn),
          handler: null,
          path: p,
          line: n.getStartLineNumber(),
        });
        return;
      }
      if (method === 'addHook') {
        const name = literal(args[0]);
        if (!name || !HOOKS.has(name) || !args[1]) return;
        model.uses.push({
          router,
          order: -1,
          prefix: null,
          mount: null,
          handler: { ...handlerRef(args[1], p), label: `${name}: ${label(args[1])}` },
          path: p,
          line: n.getStartLineNumber(),
        });
        return;
      }
      if (method === 'route') {
        const cfg = args[0];
        const url = literal(prop(cfg, 'url') ?? prop(cfg, 'path'));
        const m = prop(cfg, 'method');
        const methods = m
          ? Node.isArrayLiteralExpression(m)
            ? m
                .getElements()
                .map((x) => literal(x)?.toUpperCase())
                .filter((x): x is string => !!x)
            : [literal(m)?.toUpperCase() ?? 'ALL']
          : ['ALL'];
        const handler = prop(cfg, 'handler');
        const hs = [...hookRefs(cfg, p), ...(handler ? [handlerRef(handler, p)] : [])];
        for (const verb of methods)
          model.routes.push({
            router,
            order: n.getStart(),
            method: verb,
            routePath: url,
            handlers: hs,
            path: p,
            line: n.getStartLineNumber(),
          });
        return;
      }
      if (!VERBS.has(method) || args.length < 2) return;
      const routePath = literal(args[0]);
      const opts = args.length >= 3 ? args[1] : undefined;
      const last = args[args.length - 1]!;
      // fastify.get('/x', { handler }) form.
      const handler = Node.isObjectLiteralExpression(last) ? prop(last, 'handler') : last;
      const hs = [
        ...hookRefs(opts ?? (Node.isObjectLiteralExpression(last) ? last : undefined), p),
        ...(handler ? [handlerRef(handler, p)] : []),
      ];
      model.routes.push({
        router,
        order: n.getStart(),
        method: method.toUpperCase(),
        routePath,
        handlers: hs,
        path: p,
        line: n.getStartLineNumber(),
      });
    });
  }
  // fastify-cli apps create no instance: the CLI loads the plugin an entry file exports. With no Fastify() call in
  // the repository, an unmounted plugin in a top-level entry file is that application (a recognised pattern).
  if (!model.routers.some((r) => r.kind === 'app')) {
    const mounted = new Set(model.uses.map((u) => u.mount).filter(Boolean));
    for (const r of model.routers)
      if (!mounted.has(r.id) && /^(src\/)?(index|app|server|main)\.(js|cjs|mjs|ts)$/.test(r.path))
        r.kind = 'app';
  }
  // Plugins with no routes, hooks or children are not routers worth showing.
  const used = new Set([
    ...model.routes.map((r) => r.router),
    ...model.uses.flatMap((u) => [u.router, u.mount ?? '']),
  ]);
  model.routers = model.routers.filter((r) => r.kind === 'app' || used.has(r.id));
  return model;
}
