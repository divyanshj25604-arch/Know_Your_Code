import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AnnotationCreateSchema,
  AnnotationUpdateSchema,
  type AnnotationView,
  type FileGraphView,
  type FileOutlineView,
  type SymbolSearchView,
} from '@kyc/contracts';
import { KycError } from '@kyc/core';
import { getFileGraph, getFileOutline } from '../index/fileGraph';
import { createAnnotation, deleteAnnotation, listAnnotations, updateAnnotation } from '../index/annotations';
import { ownsRepository } from '../index/learning';
import { assertUsable, authorizeSnapshotRead } from './snapshotAccess';
import type { Services } from '../services';
import { parse } from './validate';

const IdParam = z.object({ id: z.string().uuid() });
const PathQuery = z.object({ path: z.string().min(1).max(1024) });
const SearchQuery = z.object({ q: z.string().trim().min(1).max(100) });

/** Explore graphs (snapshot readers, share tokens included) and annotations (owner only; others get 404). */
export function registerGraphRoutes(app: FastifyInstance, svc: Services) {
  const { db, identity, limiter } = svc;

  // ---------------------------------------------------------------- graphs, snapshot readers

  app.get('/api/v1/snapshots/:id/file-graph', async (req, reply): Promise<FileGraphView> => {
    const { id } = parse(IdParam, req.params);
    const snap = assertUsable((await authorizeSnapshotRead(svc, req, reply, id)).snap);
    return getFileGraph(db, snap.id);
  });

  app.get('/api/v1/snapshots/:id/file-outline', async (req, reply): Promise<FileOutlineView> => {
    const { id } = parse(IdParam, req.params);
    const { path } = parse(PathQuery, req.query);
    const snap = assertUsable((await authorizeSnapshotRead(svc, req, reply, id)).snap);
    const outline = await getFileOutline(db, snap.id, path);
    if (!outline) throw new KycError('FILE_NOT_FOUND');
    return outline;
  });

  // Declarations by name, best match first: exact name, then prefix, then substring of the qualified name.
  app.get('/api/v1/snapshots/:id/symbols', async (req, reply): Promise<SymbolSearchView> => {
    const { id } = parse(IdParam, req.params);
    const { q } = parse(SearchQuery, req.query);
    const snap = assertUsable((await authorizeSnapshotRead(svc, req, reply, id)).snap);
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await db.query<{
      id: string;
      symbol_key: string | null;
      name: string;
      qualified_name: string;
      kind: string;
      path: string;
      start_line: number;
      end_line: number;
      tags: string[];
    }>(
      `SELECT s.id, s.symbol_key, s.name, s.qualified_name, s.kind, f.path, s.start_line, s.end_line, s.tags
         FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE s.snapshot_id = $1
          AND (s.kind IN ('function','method','class') OR (s.kind = 'variable' AND s.exported))
          AND s.qualified_name ILIKE $2
        ORDER BY (lower(s.name) = lower($3)) DESC, (lower(s.name) LIKE lower($3) || '%') DESC,
                 length(s.qualified_name), f.path, s.start_line
        LIMIT 20`,
      [snap.id, like, q],
    );
    return {
      results: rows.rows.map((r) => ({
        id: r.id,
        key: r.symbol_key,
        name: r.name,
        qualifiedName: r.qualified_name,
        kind: r.kind,
        path: r.path,
        startLine: r.start_line,
        endLine: r.end_line,
        tags: r.tags,
      })),
    };
  });

  // ---------------------------------------------------------------- annotations, owner only

  app.get('/api/v1/repositories/:id/annotations', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const { userId } = await identity.require(req, reply);
    if (!(await ownsRepository(db, userId, id))) throw new KycError('NOT_FOUND');
    return { annotations: await listAnnotations(db, userId, id) };
  });

  app.post('/api/v1/repositories/:id/annotations', async (req, reply): Promise<AnnotationView> => {
    const { id } = parse(IdParam, req.params);
    const body = parse(AnnotationCreateSchema, req.body);
    const { userId } = await identity.require(req, reply);
    limiter.check('annotation', userId, 300, 3600_000);
    if (!(await ownsRepository(db, userId, id))) throw new KycError('NOT_FOUND');
    reply.status(201);
    return createAnnotation(db, userId, id, body);
  });

  app.patch('/api/v1/annotations/:id', async (req, reply): Promise<AnnotationView> => {
    const { id } = parse(IdParam, req.params);
    const { body } = parse(AnnotationUpdateSchema, req.body);
    const { userId } = await identity.require(req, reply);
    limiter.check('annotation', userId, 300, 3600_000);
    const updated = await updateAnnotation(db, userId, id, body);
    if (!updated) throw new KycError('NOT_FOUND');
    return updated;
  });

  app.delete('/api/v1/annotations/:id', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const { userId } = await identity.require(req, reply);
    if (!(await deleteAnnotation(db, userId, id))) throw new KycError('NOT_FOUND');
    return reply.status(204).send();
  });
}
