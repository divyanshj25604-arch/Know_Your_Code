import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FlowDetail, FlowsView } from '@kyc/contracts';
import { loadFixture } from './fixture-loader';
import { Harness } from './harness';
import { zipFiles } from './zip-helper';

/** A Python + React repository imported end to end: ZIP upload → worker analysis → stored graph, flows and stack. */
const h = new Harness();

async function importFixture(name: string) {
  const zip = zipFiles(Object.fromEntries(loadFixture(name).map((f) => [f.path, f.content])), `${name}-main`);
  const res = await h.app.inject({
    method: 'POST',
    url: `/api/v1/uploads?name=${name}.zip`,
    payload: zip,
    headers: h.headers({ 'content-type': 'application/zip' }),
  });
  const sc = res.headers['set-cookie'];
  if (sc && !h.cookie) h.cookie = String(Array.isArray(sc) ? sc[0] : sc).split(';')[0]!;
  expect(res.statusCode, res.body).toBe(202);
  await h.app.services.runner.idle();
  const { snapshotId } = res.json() as { snapshotId: string };
  const got = await h.get(`/api/v1/snapshots/${snapshotId}`);
  expect(got.statusCode, got.body).toBe(200);
  return { snapshotId, snap: got.json() };
}

beforeAll(() => h.start());
afterAll(() => h.stop());
beforeEach(() => h.reset({}));
afterEach(() => h.close());

describe('Python repositories (core-4)', () => {
  it('imports a Flask + React ZIP: Python is analysed, the broken Python 2 file is reported, flows are stored', async () => {
    const { snapshotId, snap } = await importFixture('flask-app');
    expect(snap.status, JSON.stringify(snap).slice(0, 600)).toBe('ready_partial');
    const overview = (await h.get(`/api/v1/snapshots/${snapshotId}/overview`)).json();
    expect(overview.facts.languages.py).toBeGreaterThanOrEqual(8);
    expect(overview.facts.entryPoints).toContain('run.py');
    const stack = overview.facts.stack as { name: string; status: string }[];
    expect(stack.find((s) => s.name === 'flask')?.status).toBe('used');
    expect(overview.skipped).toContainEqual({ path: 'app/legacy.py', reason: 'parse_error' });

    const list = (await h.get(`/api/v1/snapshots/${snapshotId}/flows`)).json() as FlowsView;
    expect(list.available).toBe(true);
    const summary = list.flows.find((f) => f.name === 'GET /api/users/:user_id')!;
    expect(summary).toBeDefined();
    const flow = (await h.get(`/api/v1/flows/${summary.id}`)).json() as FlowDetail;
    const kinds = flow.steps.map((s) => `${s.kind}:${s.label}`);
    expect(kinds.slice(0, 6)).toEqual([
      'client:fetch GET /api/users/*',
      'route:GET /api/users/:user_id',
      'middleware:load_user',
      'middleware:login_required',
      'handler:get_user',
      'call:UserService.find',
    ]);

    // The file graph and the outline come from the same stored rows.
    const outline = (
      await h.get(`/api/v1/snapshots/${snapshotId}/file-outline?path=app/services/user_service.py`)
    ).json();
    expect(JSON.stringify(outline)).toContain('UserService');
    const graph = await h.get(`/api/v1/snapshots/${snapshotId}/file-graph`);
    expect(graph.statusCode).toBe(200);
    expect(JSON.stringify(graph.json())).toContain('app/routes/users.py');
  });

  it('imports a Django project with included URL configurations', async () => {
    const { snapshotId, snap } = await importFixture('django-app');
    expect(snap.status).toBe('ready');
    const list = (await h.get(`/api/v1/snapshots/${snapshotId}/flows`)).json() as FlowsView;
    expect(list.flows.map((f) => f.name).sort()).toEqual([
      'ALL /polls',
      'ALL /polls/archive/:year',
      'GET /polls/:question_id',
    ]);
  });
});
