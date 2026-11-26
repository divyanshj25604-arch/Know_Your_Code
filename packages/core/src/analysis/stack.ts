import type { StackCategory, StackItem } from '@kyc/contracts';
import { packageName } from './analyse';

/**
 * Technology detection from every package.json in the repository plus the imports the analysis resolved (P4 stack).
 *
 * A known package is reported once per technology, with where it is declared (each manifest that lists it) and
 * whether the analysed code imports it. "used" is a parser fact (an import edge to the package); "declared" means it
 * is only listed in a manifest, which is weaker evidence (an unused or tool-only dependency). A package imported by
 * code but declared nowhere (common in a ZIP without its package.json) is still reported as used.
 */

const KNOWN: Record<string, { name: string; category: StackCategory }> = {
  // Servers and full-stack frameworks
  express: { name: 'express', category: 'framework' },
  fastify: { name: 'fastify', category: 'framework' },
  koa: { name: 'koa', category: 'framework' },
  '@nestjs/core': { name: 'nestjs', category: 'framework' },
  '@nestjs/common': { name: 'nestjs', category: 'framework' },
  hapi: { name: 'hapi', category: 'framework' },
  '@hapi/hapi': { name: 'hapi', category: 'framework' },
  hono: { name: 'hono', category: 'framework' },
  next: { name: 'next.js', category: 'framework' },
  nuxt: { name: 'nuxt', category: 'framework' },
  '@remix-run/react': { name: 'remix', category: 'framework' },
  '@remix-run/node': { name: 'remix', category: 'framework' },
  astro: { name: 'astro', category: 'framework' },
  '@sveltejs/kit': { name: 'sveltekit', category: 'framework' },
  electron: { name: 'electron', category: 'framework' },
  'react-native': { name: 'react-native', category: 'framework' },
  expo: { name: 'expo', category: 'framework' },
  '@trpc/server': { name: 'trpc', category: 'framework' },
  graphql: { name: 'graphql', category: 'framework' },
  '@apollo/server': { name: 'apollo server', category: 'framework' },
  'socket.io': { name: 'socket.io', category: 'framework' },
  '@tauri-apps/api': { name: 'tauri', category: 'framework' },
  // UI
  react: { name: 'react', category: 'ui' },
  'react-dom': { name: 'react', category: 'ui' },
  vue: { name: 'vue', category: 'ui' },
  svelte: { name: 'svelte', category: 'ui' },
  '@angular/core': { name: 'angular', category: 'ui' },
  'solid-js': { name: 'solid', category: 'ui' },
  'react-router-dom': { name: 'react-router', category: 'ui' },
  'react-router': { name: 'react-router', category: 'ui' },
  redux: { name: 'redux', category: 'ui' },
  '@reduxjs/toolkit': { name: 'redux toolkit', category: 'ui' },
  zustand: { name: 'zustand', category: 'ui' },
  '@tanstack/react-query': { name: 'tanstack query', category: 'ui' },
  tailwindcss: { name: 'tailwind', category: 'ui' },
  // Data
  mongoose: { name: 'mongoose', category: 'data' },
  mongodb: { name: 'mongodb', category: 'data' },
  prisma: { name: 'prisma', category: 'data' },
  '@prisma/client': { name: 'prisma', category: 'data' },
  sequelize: { name: 'sequelize', category: 'data' },
  typeorm: { name: 'typeorm', category: 'data' },
  'drizzle-orm': { name: 'drizzle', category: 'data' },
  knex: { name: 'knex', category: 'data' },
  pg: { name: 'postgres (pg)', category: 'data' },
  mysql2: { name: 'mysql', category: 'data' },
  mysql: { name: 'mysql', category: 'data' },
  sqlite3: { name: 'sqlite', category: 'data' },
  'better-sqlite3': { name: 'sqlite', category: 'data' },
  redis: { name: 'redis', category: 'data' },
  ioredis: { name: 'redis', category: 'data' },
  '@supabase/supabase-js': { name: 'supabase', category: 'data' },
  firebase: { name: 'firebase', category: 'data' },
  'firebase-admin': { name: 'firebase', category: 'data' },
  // Libraries worth knowing about
  axios: { name: 'axios', category: 'library' },
  zod: { name: 'zod', category: 'library' },
  jsonwebtoken: { name: 'jsonwebtoken', category: 'library' },
  bcrypt: { name: 'bcrypt', category: 'library' },
  bcryptjs: { name: 'bcryptjs', category: 'library' },
  passport: { name: 'passport', category: 'library' },
  // Testing
  jest: { name: 'jest', category: 'testing' },
  vitest: { name: 'vitest', category: 'testing' },
  mocha: { name: 'mocha', category: 'testing' },
  '@playwright/test': { name: 'playwright', category: 'testing' },
  cypress: { name: 'cypress', category: 'testing' },
  '@testing-library/react': { name: 'testing library', category: 'testing' },
  // Build tooling and language
  vite: { name: 'vite', category: 'tooling' },
  webpack: { name: 'webpack', category: 'tooling' },
  esbuild: { name: 'esbuild', category: 'tooling' },
  tsup: { name: 'tsup', category: 'tooling' },
  turbo: { name: 'turborepo', category: 'tooling' },
  typescript: { name: 'typescript', category: 'language' },
};

/**
 * Python distributions (normalised: lower case, `_`/`.` → `-`) and the module name code imports them by, which can
 * differ (djangorestframework → rest_framework, Pillow → PIL).
 */
const PY_KNOWN: Record<string, { name: string; category: StackCategory; imports: string[] }> = {
  django: { name: 'django', category: 'framework', imports: ['django'] },
  flask: { name: 'flask', category: 'framework', imports: ['flask'] },
  fastapi: { name: 'fastapi', category: 'framework', imports: ['fastapi'] },
  starlette: { name: 'starlette', category: 'framework', imports: ['starlette'] },
  tornado: { name: 'tornado', category: 'framework', imports: ['tornado'] },
  aiohttp: { name: 'aiohttp', category: 'framework', imports: ['aiohttp'] },
  sanic: { name: 'sanic', category: 'framework', imports: ['sanic'] },
  djangorestframework: { name: 'django rest framework', category: 'framework', imports: ['rest_framework'] },
  streamlit: { name: 'streamlit', category: 'framework', imports: ['streamlit'] },
  celery: { name: 'celery', category: 'library', imports: ['celery'] },
  sqlalchemy: { name: 'sqlalchemy', category: 'data', imports: ['sqlalchemy'] },
  'flask-sqlalchemy': { name: 'flask-sqlalchemy', category: 'data', imports: ['flask_sqlalchemy'] },
  sqlmodel: { name: 'sqlmodel', category: 'data', imports: ['sqlmodel'] },
  alembic: { name: 'alembic', category: 'data', imports: ['alembic'] },
  'psycopg2-binary': { name: 'postgres (psycopg)', category: 'data', imports: ['psycopg2'] },
  psycopg2: { name: 'postgres (psycopg)', category: 'data', imports: ['psycopg2'] },
  psycopg: { name: 'postgres (psycopg)', category: 'data', imports: ['psycopg'] },
  asyncpg: { name: 'postgres (asyncpg)', category: 'data', imports: ['asyncpg'] },
  pymongo: { name: 'mongodb', category: 'data', imports: ['pymongo'] },
  motor: { name: 'mongodb', category: 'data', imports: ['motor'] },
  'redis-py': { name: 'redis', category: 'data', imports: ['redis'] },
  peewee: { name: 'peewee', category: 'data', imports: ['peewee'] },
  pandas: { name: 'pandas', category: 'library', imports: ['pandas'] },
  numpy: { name: 'numpy', category: 'library', imports: ['numpy'] },
  'scikit-learn': { name: 'scikit-learn', category: 'library', imports: ['sklearn'] },
  torch: { name: 'pytorch', category: 'library', imports: ['torch'] },
  tensorflow: { name: 'tensorflow', category: 'library', imports: ['tensorflow'] },
  pydantic: { name: 'pydantic', category: 'library', imports: ['pydantic'] },
  marshmallow: { name: 'marshmallow', category: 'library', imports: ['marshmallow'] },
  requests: { name: 'requests', category: 'library', imports: ['requests'] },
  httpx: { name: 'httpx', category: 'library', imports: ['httpx'] },
  pyjwt: { name: 'pyjwt', category: 'library', imports: ['jwt'] },
  'flask-login': { name: 'flask-login', category: 'library', imports: ['flask_login'] },
  'flask-jwt-extended': { name: 'flask-jwt-extended', category: 'library', imports: ['flask_jwt_extended'] },
  bcrypt: { name: 'bcrypt', category: 'library', imports: ['bcrypt'] },
  jinja2: { name: 'jinja2', category: 'ui', imports: ['jinja2'] },
  beautifulsoup4: { name: 'beautifulsoup', category: 'library', imports: ['bs4'] },
  pillow: { name: 'pillow', category: 'library', imports: ['PIL'] },
  pyyaml: { name: 'pyyaml', category: 'library', imports: ['yaml'] },
  'python-dotenv': { name: 'python-dotenv', category: 'library', imports: ['dotenv'] },
  pytest: { name: 'pytest', category: 'testing', imports: ['pytest'] },
  uvicorn: { name: 'uvicorn', category: 'tooling', imports: ['uvicorn'] },
  gunicorn: { name: 'gunicorn', category: 'tooling', imports: ['gunicorn'] },
};
/** Python import name → distribution key, for imports seen in code. */
const PY_IMPORT = new Map<string, string>(
  Object.entries(PY_KNOWN).flatMap(([dist, v]) => v.imports.map((i) => [i, dist] as [string, string])),
);
PY_IMPORT.set('redis', 'redis-py');

export const normaliseDist = (n: string) => n.toLowerCase().replace(/[_.]+/g, '-');

const PY_MANIFEST = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|Pipfile|setup\.py|setup\.cfg)$/;
export const isPythonManifest = (path: string) => PY_MANIFEST.test(path);
export const isManifest = (path: string) =>
  path === 'package.json' || path.endsWith('/package.json') || isPythonManifest(path);

/**
 * Dependencies a Python manifest declares, by distribution name (normalised). Text formats are read line by line;
 * nothing is installed or executed (setup.py is read as text, never run).
 */
export function pythonDependencies(m: Manifest): { name: string; dev: boolean }[] {
  const out: { name: string; dev: boolean }[] = [];
  const add = (spec: string, dev: boolean) => {
    const n = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)?.[1];
    if (n && n.toLowerCase() !== 'python') out.push({ name: normaliseDist(n), dev });
  };
  const base = m.path.slice(m.path.lastIndexOf('/') + 1);
  if (base.endsWith('.txt')) {
    const dev = /dev|test/i.test(base);
    for (const line of m.content.split('\n')) {
      const l = line.replace(/#.*/, '').trim();
      if (!l || l.startsWith('-')) continue;
      add(l, dev);
    }
    return out;
  }
  if (base === 'setup.py' || base === 'setup.cfg') {
    const block = /install_requires\s*=\s*\[([\s\S]*?)\]/.exec(m.content)?.[1];
    if (block) for (const q of block.matchAll(/["']([^"']+)["']/g)) add(q[1]!, false);
    const cfg = /install_requires\s*=\s*\n((?:[ \t]+\S.*\n?)+)/.exec(m.content)?.[1];
    if (cfg) for (const line of cfg.split('\n')) if (line.trim()) add(line.trim(), false);
    return out;
  }
  // TOML (pyproject.toml, Pipfile): section-aware line reading, enough for dependency lists.
  let section = '';
  let inArray: 'deps' | 'dev' | null = null;
  for (const raw of m.content.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const sec = /^\[+([^\]]+)\]+$/.exec(line);
    if (sec) {
      section = sec[1]!.trim();
      inArray = null;
      continue;
    }
    if (inArray) {
      for (const q of line.matchAll(/["']([^"']+)["']/g)) add(q[1]!, inArray === 'dev');
      if (line.includes(']')) inArray = null;
      continue;
    }
    const dev = /dev|test|optional/i.test(section);
    if (section === 'project' && /^dependencies\s*=/.test(line)) {
      for (const q of line.matchAll(/["']([^"']+)["']/g)) add(q[1]!, false);
      if (!line.includes(']')) inArray = 'deps';
      continue;
    }
    if (section === 'project.optional-dependencies' || /^dependency-groups/.test(section)) {
      const eq = line.indexOf('=');
      if (eq > 0) {
        for (const q of line.slice(eq).matchAll(/["']([^"']+)["']/g)) add(q[1]!, true);
        if (line.includes('[') && !line.includes(']')) inArray = 'dev';
      }
      continue;
    }
    if (
      /^tool\.poetry\.(dev-)?dependencies$|^tool\.poetry\.group\.[^.]+\.dependencies$|^(packages|dev-packages)$/.test(
        section,
      )
    ) {
      const key = /^["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*=/.exec(line)?.[1];
      if (key) add(key, dev || section === 'dev-packages');
    }
  }
  return out;
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
const ORDER: StackCategory[] = ['framework', 'ui', 'data', 'library', 'testing', 'tooling', 'language'];

export interface Manifest {
  path: string;
  content: string;
}

/** Imports of external packages per package name: how many analysed files import it. */
export function importedPackages(
  edges: { type: string; sourcePath: string; targetExternal: string | null }[],
): Map<string, number> {
  const files = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.type !== 'imports' || !e.targetExternal) continue;
    // Python imports are keyed apart (`py:dotenv` is python-dotenv; `dotenv` is the npm package).
    const pkg = e.sourcePath.endsWith('.py') ? `py:${e.targetExternal}` : packageName(e.targetExternal);
    if (!files.has(pkg)) files.set(pkg, new Set());
    files.get(pkg)!.add(e.sourcePath);
  }
  return new Map([...files].map(([k, v]) => [k, v.size]));
}

/** Parse one manifest; null when it is not valid JSON (a broken package.json never fails an import). */
export function parseManifest(content: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(content) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function detectStack(manifests: Manifest[], imported: Map<string, number>): StackItem[] {
  const items = new Map<
    string,
    {
      category: StackCategory;
      packages: Set<string>;
      declaredIn: Set<string>;
      devOnly: boolean;
      files: number;
    }
  >();
  const touch = (pkg: string) => {
    const k = KNOWN[pkg];
    if (!k) return null;
    let it = items.get(k.name);
    if (!it) {
      it = { category: k.category, packages: new Set(), declaredIn: new Set(), devOnly: true, files: 0 };
      items.set(k.name, it);
    }
    it.packages.add(pkg);
    return it;
  };

  const touchPy = (dist: string) => {
    const k = PY_KNOWN[dist];
    if (!k) return null;
    let it = items.get(k.name);
    if (!it) {
      it = { category: k.category, packages: new Set(), declaredIn: new Set(), devOnly: true, files: 0 };
      items.set(k.name, it);
    }
    it.packages.add(dist);
    return it;
  };

  for (const m of [...manifests].sort(
    (a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path),
  )) {
    if (isPythonManifest(m.path)) {
      for (const d of pythonDependencies(m)) {
        const it = touchPy(d.name);
        if (!it) continue;
        it.declaredIn.add(m.path);
        if (!d.dev) it.devOnly = false;
      }
      continue;
    }
    const pkg = parseManifest(m.content);
    if (!pkg) continue;
    for (const field of DEP_FIELDS) {
      const deps = pkg[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const name of Object.keys(deps as Record<string, unknown>)) {
        const it = touch(name);
        if (!it) continue;
        it.declaredIn.add(m.path);
        if (field !== 'devDependencies') it.devOnly = false;
      }
    }
  }
  for (const [pkg, count] of imported) {
    const py = pkg.startsWith('py:') ? PY_IMPORT.get(pkg.slice(3)) : undefined;
    const it = pkg.startsWith('py:') ? (py ? touchPy(py) : null) : touch(pkg);
    if (it) {
      it.files = Math.max(it.files, count);
      // A package the code imports is a runtime dependency even if a manifest only lists it for development.
      if (it.declaredIn.size === 0) it.devOnly = false;
    }
  }

  return [...items]
    .map(([name, it]): StackItem => ({
      name,
      category: it.category,
      status: it.files > 0 ? 'used' : 'declared',
      packages: [...it.packages].sort(),
      declaredIn: [...it.declaredIn].slice(0, 6),
      importedBy: it.files,
      devOnly: it.devOnly,
    }))
    .sort(
      (a, b) =>
        ORDER.indexOf(a.category) - ORDER.indexOf(b.category) ||
        Number(b.status === 'used') - Number(a.status === 'used') ||
        b.importedBy - a.importedBy ||
        a.name.localeCompare(b.name),
    );
}
