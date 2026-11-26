import { describe, expect, it } from 'vitest';
import { buildOverview, detectStack, importedPackages } from '../src';

const pj = (o: object) => JSON.stringify(o);

describe('stack detection from every package.json plus imports', () => {
  const manifests = [
    // A workspace root lists only tooling: the real stack lives in the packages.
    { path: 'package.json', content: pj({ devDependencies: { typescript: '^5', vitest: '^1' } }) },
    {
      path: 'apps/web/package.json',
      content: pj({
        dependencies: { react: '^19', 'react-dom': '^19', axios: '^1' },
        devDependencies: { vite: '^5' },
      }),
    },
    {
      path: 'apps/api/package.json',
      content: pj({ dependencies: { express: '^4', mongoose: '^8', zod: '^3' } }),
    },
    { path: 'packages/broken/package.json', content: '{ not json' },
  ];
  const imported = importedPackages([
    { type: 'imports', sourcePath: 'apps/web/src/main.tsx', targetExternal: 'react-dom/client' },
    { type: 'imports', sourcePath: 'apps/web/src/App.tsx', targetExternal: 'react' },
    { type: 'imports', sourcePath: 'apps/web/src/main.tsx', targetExternal: 'react' },
    { type: 'imports', sourcePath: 'apps/api/src/app.js', targetExternal: 'express' },
    { type: 'imports', sourcePath: 'apps/api/src/db.js', targetExternal: 'mongoose' },
    { type: 'imports', sourcePath: 'apps/api/src/jobs.js', targetExternal: 'ioredis' }, // imported, declared nowhere
    { type: 'calls', sourcePath: 'apps/api/src/app.js', targetExternal: 'zod' }, // not an import edge
  ]);
  const stack = detectStack(manifests, imported);
  const by = (n: string) => stack.find((t) => t.name === n)!;

  it('reads packages beyond the root and merges packages naming the same technology', () => {
    expect(by('react')).toMatchObject({
      category: 'ui',
      status: 'used',
      packages: ['react', 'react-dom'],
      declaredIn: ['apps/web/package.json'],
      importedBy: 2,
      devOnly: false,
    });
    expect(by('express')).toMatchObject({
      category: 'framework',
      status: 'used',
      declaredIn: ['apps/api/package.json'],
    });
  });

  it('separates used from declared, and marks dev-only tooling', () => {
    expect(by('axios').status).toBe('declared');
    expect(by('zod').status).toBe('declared'); // only a call edge, no import
    expect(by('typescript')).toMatchObject({ category: 'language', status: 'declared', devOnly: true });
    expect(by('vite')).toMatchObject({ category: 'tooling', devOnly: true });
  });

  it('reports a known package the code imports even when no package.json declares it', () => {
    expect(by('redis')).toMatchObject({ status: 'used', declaredIn: [], importedBy: 1, devOnly: false });
  });

  it('orders frameworks first and tooling last, used before declared', () => {
    const cats = stack.map((t) => t.category);
    expect(cats.indexOf('framework')).toBeLessThan(cats.indexOf('tooling'));
    expect(stack[0]!.name).toBe('express');
  });

  it('feeds the overview: the legacy name list, the stack, the manifests read and sub-package entry points', () => {
    const ov = buildOverview({
      files: [
        { path: 'apps/api/src/server.js', analysable: true, language: 'js' },
        { path: 'apps/web/src/main.tsx', analysable: true, language: 'tsx' },
      ],
      manifests: [
        ...manifests,
        {
          path: 'apps/api/package.json',
          content: pj({ main: 'src/server.js', dependencies: { express: '^4' } }),
        },
      ],
      imported,
      counts: { symbols: 0, edges: 0, unresolved: 0 },
      top: [],
      skipped: [],
    });
    expect(ov.facts.frameworks).toContain('react');
    expect(ov.facts.frameworks).toContain('express');
    expect(ov.facts.frameworks).toEqual([...ov.facts.frameworks].sort());
    expect(ov.facts.manifests![0]).toBe('package.json');
    expect(ov.facts.entryPoints).toContain('apps/api/src/server.js');
  });

  it('keeps working with only a root package.json (older callers)', () => {
    const ov = buildOverview({
      files: [],
      packageJson: pj({ dependencies: { express: '^4', mongoose: '^8' } }),
      counts: { symbols: 0, edges: 0, unresolved: 0 },
      top: [],
      skipped: [],
    });
    expect(ov.facts.frameworks).toEqual(['express', 'mongoose']);
    expect(ov.facts.stack!.every((t) => t.status === 'declared')).toBe(true);
  });
});
