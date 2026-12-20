import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as rootApi from '../src/index';
import * as mysqlApi from '../src/mysql/index';
import * as postgresApi from '../src/postgresql/index';
import * as sqliteApi from '../src/sqlite/index';

const ROOT = join(import.meta.dir, '..');

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith('.ts') ? [relative(ROOT, path)] : [];
  });

const exportedFunctionNames = (mod: Record<string, unknown>): string[] =>
  Object.keys(mod).filter((name) => typeof mod[name] === 'function' && name !== 'DdlError');

describe('verbs', () => {
  const doc = readFileSync(join(ROOT, 'docs/VERBS.md'), 'utf8');

  test('every exported function across root and dialect subpaths is documented in docs/VERBS.md', () => {
    const allNames = new Set([
      ...exportedFunctionNames(rootApi),
      ...exportedFunctionNames(postgresApi),
      ...exportedFunctionNames(mysqlApi),
      ...exportedFunctionNames(sqliteApi),
    ]);
    const missing = [...allNames].filter((name) => !doc.includes(`\`${name}\``));
    expect(missing).toEqual([]);
  });

  test('every handle method across all three dialects is documented in docs/VERBS.md', () => {
    const handles = [
      postgresApi.defineDdl({ namespace: 'app' }),
      mysqlApi.defineDdl({ namespace: 'app' }),
      sqliteApi.defineDdl({ namespace: 'app' }),
    ];
    const methods = new Set<string>();
    for (const handle of handles) {
      for (const [key, value] of Object.entries(handle)) {
        if (typeof value === 'function') methods.add(key);
      }
    }
    const missing = [...methods].filter((name) => !doc.includes(`\`${name}\``));
    expect(missing).toEqual([]);
  });

  test('non-PostgreSQL subpaths do not export PostgreSQL-only execution config helpers', () => {
    expect('configureDdl' in mysqlApi).toBe(false);
    expect('ddlConfig' in mysqlApi).toBe(false);
    expect('configureDdl' in sqliteApi).toBe(false);
    expect('ddlConfig' in sqliteApi).toBe(false);
  });

  test('no public or internal function name starts with get', () => {
    for (const mod of [rootApi, postgresApi, mysqlApi, sqliteApi]) {
      expect(Object.keys(mod).filter((name) => /^get[A-Z]/.test(name))).toEqual([]);
    }
    const internalGet = /\b(?:const|function)\s+(get[A-Z]\w*)\b/g;
    const offenders: string[] = [];
    for (const file of walk(join(ROOT, 'src'))) {
      const content = readFileSync(join(ROOT, file), 'utf8');
      for (const match of content.matchAll(internalGet)) {
        offenders.push(`${file}:${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('every internal verb module in docs/VERBS.md exists', () => {
    for (const modulePath of [
      'src/naming.ts',
      'src/sqlLex.ts',
      'src/prismaMigrations.ts',
      'src/reconcile.ts',
      'src/postgresql/normalize.ts',
      'src/postgresql/render.ts',
      'src/postgresql/inspect.ts',
      'src/postgresql/sync.ts',
      'src/postgresql/verify.ts',
      'src/postgresql/concurrent.ts',
      'src/postgresql/index.ts',
      'src/mysql/normalize.ts',
      'src/mysql/render.ts',
      'src/mysql/inspect.ts',
      'src/mysql/sync.ts',
      'src/mysql/verify.ts',
      'src/mysql/index.ts',
      'src/sqlite/normalize.ts',
      'src/sqlite/render.ts',
      'src/sqlite/inspect.ts',
      'src/sqlite/reconcile.ts',
      'src/sqlite/index.ts',
    ]) {
      expect(existsSync(join(ROOT, modulePath))).toBe(true);
    }
  });
});
