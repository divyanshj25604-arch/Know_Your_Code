import { describe, expect, it } from 'vitest';
import { analyse, discoverFlows } from '../src';
import { analysable, loadFixture } from './fixture-loader';

const steps = (f: { steps: { kind: string; label: string }[] }) => f.steps.map((s) => `${s.kind}:${s.label}`);

describe('Fastify adapter', () => {
  it('reads instances, plugins with prefixes, hooks, route options and route()', async () => {
    const files = loadFixture('fastify-app');
    const r = await analyse(analysable(files), { knownPaths: files.map((f) => f.path) });
    expect(r.express.routers.map((x) => [x.name, x.kind, x.framework])).toEqual([
      ['app', 'app', 'fastify'],
      ['userRoutes', 'router', 'fastify'],
    ]);
    const flows = discoverFlows(r.express, r.symbols, r.edges);
    expect(flows.map((f) => f.name).sort()).toEqual(['GET /api/users/:id', 'GET /health', 'POST /api/users']);
    expect(steps(flows.find((f) => f.name === 'GET /api/users/:id')!)).toEqual([
      'route:GET /api/users/:id',
      'middleware:logRequest',
      'middleware:requireAuth',
      'handler:getUser',
      'call:findUser',
    ]);
    expect(steps(flows.find((f) => f.name === 'POST /api/users')!)).toEqual([
      'route:POST /api/users',
      'middleware:logRequest',
      'handler:createUser',
      'call:saveUser',
    ]);
  });
});
