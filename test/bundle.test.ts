import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DIST_DIR = join(import.meta.dir, '../dist');

describe('built bundle ESM/CJS cross-entry interop', () => {
  test('dist root and subpath bundles share spec registry, engine globals, and DdlError instanceof', async () => {
    const rootEsmPath = join(DIST_DIR, 'index.js');
    const pgEsmPath = join(DIST_DIR, 'postgresql/index.js');
    const rootCjsPath = join(DIST_DIR, 'index.cjs');
    const pgCjsPath = join(DIST_DIR, 'postgresql/index.cjs');

    // Run after `bun run build`
    if (!existsSync(rootEsmPath)) {
      throw new Error('dist/index.js missing — run `bun run build` before running tests');
    }

    const rootEsm = await import(rootEsmPath);
    const pgEsm = await import(pgEsmPath);
    const rootCjs = require(rootCjsPath);
    const pgCjs = require(pgCjsPath);

    try {
      // Engine globals shared across ESM root, ESM subpath, CJS root, CJS subpath
      rootEsm.configureDdl({ concurrentIndexes: true });
      expect(pgEsm.ddlConfig().concurrentIndexes).toBe(true);
      expect(rootCjs.ddlConfig().concurrentIndexes).toBe(true);
      expect(pgCjs.ddlConfig().concurrentIndexes).toBe(true);

      // Spec registry shared across ESM root & CJS subpath
      const v1 = rootEsm.definePostgresDdl({ namespace: 'interop', extensions: [] });
      const v2 = pgCjs.defineDdl({
        namespace: 'interop',
        extensions: ['pg_trgm'],
        tables: { User: { checkConstraints: { nonneg: '"x" >= 0' } } },
      });
      const parts = v2.migrationSqlParts(v1);
      expect(parts.before).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm";');
      expect(parts.after).toContain('ADD CONSTRAINT "ixddl_interop_User_nonneg"');

      // Cross-bundle `instanceof DdlError` works via Symbol.hasInstance
      let caught: unknown;
      try {
        pgCjs.defineDdl({ namespace: 'bad_ns' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(rootEsm.DdlError);
      expect(caught).toBeInstanceOf(pgEsm.DdlError);
      expect(caught).toBeInstanceOf(rootCjs.DdlError);
      expect(caught).toBeInstanceOf(pgCjs.DdlError);
    } finally {
      rootEsm.resetDdlConfig();
    }
  });
});
