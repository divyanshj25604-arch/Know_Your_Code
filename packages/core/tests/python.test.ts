import { describe, expect, it } from 'vitest';
import { analyse, discoverFlows, moduleNameOf, normaliseRoutePath, regexToPath } from '../src';
import { ModuleIndex } from '../src/analysis/python/modules';
import { analysable, loadFixture } from './fixture-loader';
import { pythonParser } from './python-parser';

async function run(name: string) {
  const files = loadFixture(name);
  const r = await analyse(analysable(files), {
    knownPaths: files.map((f) => f.path),
    parsePython: await pythonParser(),
  });
  return { r, flows: discoverFlows(r.express, r.symbols, r.edges) };
}
const steps = (f: { steps: { kind: string; label: string }[] }) => f.steps.map((s) => `${s.kind}:${s.label}`);
const edge = (r: Awaited<ReturnType<typeof run>>['r'], type: string, from: string, to: string) =>
  r.edges.find(
    (e) =>
      e.type === type &&
      (e.sourceKey ?? e.sourcePath) === from &&
      (e.targetKey ?? e.targetPath ?? e.targetExternal) === to,
  );

describe('Python module resolution', () => {
  it('names modules and packages', () => {
    expect(moduleNameOf('app/models.py')).toBe('app.models');
    expect(moduleNameOf('app/__init__.py')).toBe('app');
    expect(moduleNameOf('my-scripts/x.py')).toBeNull();
  });
  it('resolves relative imports, the repository root and a src/ layout', () => {
    const idx = new ModuleIndex([
      'src/api/__init__.py',
      'src/api/db.py',
      'src/api/routers/__init__.py',
      'src/api/routers/items.py',
      'tools/run.py',
      'tools/util.py',
    ]);
    expect(idx.roots).toEqual(['src', 'tools']);
    expect(idx.resolveRelative('src/api/routers/items.py', 2, 'db')).toBe('src/api/db.py');
    expect(idx.resolveAbsolute('api.db', 'src/api/routers/items.py')).toEqual({
      path: 'src/api/db.py',
      provenance: 'pattern',
    });
    expect(idx.resolveAbsolute('src.api.db', 'tools/run.py')).toEqual({
      path: 'src/api/db.py',
      provenance: 'verified',
    });
    expect(idx.resolveAbsolute('util', 'tools/run.py')).toEqual({
      path: 'tools/util.py',
      provenance: 'pattern',
    });
    expect(idx.resolveAbsolute('requests', 'tools/run.py')).toBeNull();
  });
  it('converts framework route syntax', () => {
    expect(normaliseRoutePath('/<int:user_id>')).toBe('/:user_id');
    expect(normaliseRoutePath('/items/{item_id}')).toBe('/items/:item_id');
    expect(normaliseRoutePath('polls/<int:question_id>/')).toBe('/polls/:question_id/');
    expect(regexToPath('^archive/(?P<year>[0-9]{4})/$')).toBe('/archive/:year/');
    expect(regexToPath('^(?:a|b)/$')).toBeNull();
  });
});

describe('Python analysis: Flask + React fixture', () => {
  it('extracts functions, classes and methods with stable keys and ranges', async () => {
    const { r } = await run('flask-app');
    const keys = r.symbols.map((s) => s.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'app/__init__.py#function:create_app',
        'app/models.py#class:User',
        'app/models.py#class:User/method:to_dict',
        'app/services/user_service.py#class:UserService/method:find',
        'app/routes/users.py#function:get_user',
        'app/auth.py#function:login_required/function:wrapper',
      ]),
    );
    const getUser = r.symbols.find((s) => s.key === 'app/routes/users.py#function:get_user')!;
    // The range covers the decorators, so highlighting shows the route registration too.
    expect([getUser.startLine, getUser.endLine]).toEqual([9, 13]);
    expect(getUser.tags).toEqual(
      expect.arrayContaining(['route-handler', 'concept:decorators', 'concept:authentication']),
    );
    expect(r.symbols.find((s) => s.key === 'app/models.py#class:User')!.tags).toContain(
      'concept:inheritance',
    );
  });

  it('resolves imports, calls through instances and self, and reports what it cannot follow', async () => {
    const { r } = await run('flask-app');
    expect(edge(r, 'imports', 'app/__init__.py', 'app/routes/users.py')?.provenance).toBe('verified');
    expect(edge(r, 'calls', 'run.py', 'app/__init__.py#function:create_app')?.provenance).toBe('verified');
    // service = UserService(); service.find(...): an inferred instance, so a pattern rather than a parser fact.
    expect(
      edge(
        r,
        'calls',
        'app/routes/users.py#function:get_user',
        'app/services/user_service.py#class:UserService/method:find',
      )?.provenance,
    ).toBe('pattern');
    expect(
      edge(
        r,
        'calls',
        'app/services/user_service.py#class:UserService/method:find',
        'app/services/user_service.py#class:UserService/method:_present',
      )?.provenance,
    ).toBe('verified');
    expect(edge(r, 'calls', 'app/routes/users.py#function:get_user', 'flask')).toMatchObject({
      reason: 'external_package',
    });
    const cb = r.edges.find(
      (e) =>
        e.sourceKey === 'app/auth.py#function:login_required/function:wrapper' &&
        e.reason === 'callback_parameter',
    );
    expect(cb?.meta.parameter).toBe('fn');
    // Python 2 / broken file: reported, not guessed.
    expect(r.failedFiles).toEqual([{ path: 'app/legacy.py', reason: 'parse_error' }]);
    expect(r.diagnostics.find((d) => d.path === 'app/legacy.py')?.kind).toBe('syntax_error');
  });

  it('traces the request from the React fetch through the blueprint, middleware and service', async () => {
    const { r, flows } = await run('flask-app');
    expect(r.express.routers.map((x) => [x.name, x.kind, x.framework])).toEqual([
      ['app', 'app', 'flask'],
      ['users_bp', 'router', 'flask'],
    ]);
    const get = flows.find((f) => f.name === 'GET /api/users/:user_id')!;
    expect(steps(get).slice(0, 7)).toEqual([
      'client:fetch GET /api/users/*',
      'route:GET /api/users/:user_id',
      'middleware:load_user',
      'middleware:login_required',
      'handler:get_user',
      'call:UserService.find',
      'unknown:User.query.get',
    ]);
    const call = get.steps.find((s) => s.label === 'UserService.find')!;
    expect(call).toMatchObject({ provenance: 'verified', path: 'app/services/user_service.py' });
    expect(flows.map((f) => f.name)).toContain('POST /api/users');
    // The registration is an edge too, so the handler's "used by" shows its route.
    expect(
      r.edges.find(
        (e) => e.type === 'route_handler' && e.targetKey === 'app/routes/users.py#function:get_user',
      ),
    ).toMatchObject({
      sourcePath: 'app/routes/users.py',
      line: 9,
      provenance: 'pattern',
      meta: { method: 'GET', path: '/<int:user_id>'.replace('<int:user_id>', ':user_id') },
    });
  });
});

describe('Python analysis: FastAPI and Django', () => {
  it('reads FastAPI routers, include prefixes and Depends', async () => {
    const { flows } = await run('fastapi-app');
    expect(flows.map((f) => f.name).sort()).toEqual([
      'GET /health',
      'GET /v1/items/:item_id',
      'POST /v1/items',
    ]);
    expect(steps(flows.find((f) => f.name === 'GET /v1/items/:item_id')!)).toEqual([
      'route:GET /v1/items/:item_id',
      'middleware:CORSMiddleware',
      'middleware:get_db',
      'handler:read_item',
      'call:get_item',
      'unknown:db.query',
    ]);
  });

  it('reads Django urlpatterns with include, class-based views and re_path; skips generated migrations', async () => {
    const { r, flows } = await run('django-app');
    expect(flows.map((f) => f.name).sort()).toEqual([
      'ALL /polls',
      'ALL /polls/archive/:year',
      'GET /polls/:question_id',
    ]);
    expect(steps(flows.find((f) => f.name === 'GET /polls/:question_id')!)[1]).toBe('handler:DetailView.get');
    // Members inherited from django's Model are attributed to the package, not left unknown.
    expect(r.edges.find((e) => e.meta.calleeText === 'Question.objects.order_by')?.targetExternal).toBe(
      'django',
    );
  });

  it('reports Python files as not analysed when no parser is available', async () => {
    const files = loadFixture('fastapi-app');
    const r = await analyse(analysable(files));
    expect(r.symbols).toEqual([]);
    expect(r.failedFiles.length).toBe(files.filter((f) => f.path.endsWith('.py')).length);
    expect(r.diagnostics.some((d) => /Python parser is not available/.test(d.message))).toBe(true);
  });
});

describe('Python stack and entry points', () => {
  it('reads requirements.txt, pyproject.toml, Pipfile and setup.py and marks imported packages as used', async () => {
    const { pythonDependencies, detectStack, importedPackages, buildOverview } = await import('../src');
    expect(
      pythonDependencies({
        path: 'requirements.txt',
        content: 'Flask==3.0\n# c\n-r base.txt\nflask_sqlalchemy>=3\n',
      }),
    ).toEqual([
      { name: 'flask', dev: false },
      { name: 'flask-sqlalchemy', dev: false },
    ]);
    expect(
      pythonDependencies({
        path: 'pyproject.toml',
        content:
          '[project]\nname="x"\ndependencies = [\n  "fastapi>=0.1",\n  "pydantic",\n]\n[project.optional-dependencies]\ntest = ["pytest"]\n[tool.poetry.dependencies]\npython = "^3.11"\ndjango = "^5"\n',
      }).map((d) => `${d.name}${d.dev ? ' (dev)' : ''}`),
    ).toEqual(['fastapi', 'pydantic', 'pytest (dev)', 'django']);
    expect(
      pythonDependencies({
        path: 'Pipfile',
        content: '[packages]\nrequests = "*"\n[dev-packages]\npytest = "*"\n',
      }),
    ).toEqual([
      { name: 'requests', dev: false },
      { name: 'pytest', dev: true },
    ]);
    expect(
      pythonDependencies({
        path: 'setup.py',
        content: 'setup(install_requires=["click>=8", \'numpy\'])',
      }).map((d) => d.name),
    ).toEqual(['click', 'numpy']);

    const { r } = await run('flask-app');
    const files = loadFixture('flask-app');
    const stack = detectStack(
      files.filter((f) => f.path === 'requirements.txt'),
      importedPackages(r.edges),
    );
    const flask = stack.find((s) => s.name === 'flask')!;
    expect(flask).toMatchObject({ status: 'used', category: 'framework', declaredIn: ['requirements.txt'] });
    expect(flask.importedBy).toBeGreaterThanOrEqual(2);
    expect(stack.find((s) => s.name === 'flask-sqlalchemy')?.status).toBe('used');
    expect(stack.find((s) => s.name === 'pytest')?.status).toBe('declared');

    const ov = buildOverview({
      files: files.map((f) => ({
        path: f.path,
        analysable: true,
        language: f.path.endsWith('.py') ? 'py' : null,
      })),
      manifests: [{ path: 'pyproject.toml', content: '[project.scripts]\nserve = "app:create_app"\n' }],
      counts: { symbols: 1, edges: 1, unresolved: 0 },
      top: [],
      skipped: [],
    });
    expect(ov.facts.entryPoints).toEqual(['app/__init__.py', 'run.py']);
    expect(ov.facts.languages.py).toBeGreaterThan(0);
  });
});

describe('run-time URL prefixes', () => {
  it('keeps a configured prefix visible instead of dropping it', async () => {
    const files = [
      {
        path: 'app/main.py',
        content:
          'from fastapi import FastAPI\nfrom app.core.config import settings\nfrom app.api import api_router\napp = FastAPI()\napp.include_router(api_router, prefix=settings.API_V1_STR)\n',
      },
      { path: 'app/__init__.py', content: '' },
      { path: 'app/core/__init__.py', content: '' },
      {
        path: 'app/core/config.py',
        content: 'class Settings:\n    API_V1_STR = "/api/v1"\nsettings = Settings()\n',
      },
      {
        path: 'app/api.py',
        content:
          'from fastapi import APIRouter\napi_router = APIRouter()\n\n@api_router.get("/items/{item_id}")\ndef read(item_id: int):\n    return item_id\n',
      },
    ];
    const r = await analyse(files, { parsePython: await pythonParser() });
    expect(discoverFlows(r.express, r.symbols, r.edges).map((f) => f.name)).toEqual([
      'GET /{settings.API_V1_STR}/items/:item_id',
    ]);
  });
});
