import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeLlm } from '../src/ai/fake';
import { Device } from './device';
import { Harness } from './harness';

/** Questions about the whole repository (ask_repo): targeted retrieval, verified citations, owner only. */
const h = new Harness();
const app = () => h.app;
beforeAll(() => h.start());
afterAll(() => h.stop());
beforeEach(() => h.reset({ llm: new FakeLlm(), repos: { 'acme/notes-api': { fixture: 'express-cjs' } } }));
afterEach(() => h.close());

const events = (body: string) =>
  body
    .split('\n\n')
    .filter(Boolean)
    .map((b) => ({
      ev: /event: (\w+)/.exec(b)?.[1],
      data: JSON.parse(/data: (.*)/s.exec(b)?.[1] ?? 'null'),
    }));

describe('POST /api/v1/snapshots/:id/ask', () => {
  it('answers from matching declarations, with citations inside what the model was shown', async () => {
    const d = new Device(app);
    const { snapshotId } = await d.importRepo('acme/notes-api');
    const res = await d.post(`/api/v1/snapshots/${snapshotId}/ask`, { question: 'How does login work?' });
    expect(res.statusCode).toBe(200);
    const ev = events(res.body);
    const answer = ev.find((e) => e.ev === 'answer')!.data as {
      text: string;
      refs: { path: string; line: number }[];
    };
    expect(answer.refs[0]!.path).toBe('src/controllers/authController.js');
    const done = ev.find((e) => e.ev === 'done')!.data as {
      refsStripped: number;
      evidence: { capability: string };
    };
    expect(done).toMatchObject({ refsStripped: 0, evidence: { capability: 'ask_repo' } });
    // The usage ledger records the call under its capability.
    const calls = await h.db.query<{ capability: string }>(
      `SELECT capability FROM llm_calls WHERE capability='ask_repo'`,
    );
    expect(calls.rows.length).toBe(1);
  });

  it('says what it cannot answer, validates input, and is for the owner only', async () => {
    const d = new Device(app);
    const { snapshotId } = await d.importRepo('acme/notes-api');
    const ev = events((await d.post(`/api/v1/snapshots/${snapshotId}/ask`, { question: 'zzqx qqzz?' })).body);
    expect((ev.find((e) => e.ev === 'answer')!.data as { refs: unknown[] }).refs).toEqual([]);
    expect((await d.post(`/api/v1/snapshots/${snapshotId}/ask`, { question: '' })).statusCode).toBe(400);
    const stranger = new Device(app);
    expect(
      (await stranger.post(`/api/v1/snapshots/${snapshotId}/ask`, { question: 'How does login work?' }))
        .statusCode,
    ).toBe(403);
  });
});
