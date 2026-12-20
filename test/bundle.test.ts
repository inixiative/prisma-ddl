import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { engineGlobals } from '@inixiative/globals';

const DIST_DIR = join(import.meta.dir, '../dist');

describe('built bundle ESM/CJS cross-entry interop', () => {
  test('dist root and subpath bundles share engine globals and DdlError instanceof', async () => {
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
      engineGlobals.set('prismaDdl.concurrentIndexes', true);
      const prismaSql = 'CREATE INDEX "User_x_idx" ON "User"("x");';
      for (const defineDdl of [
        rootEsm.definePostgresDdl,
        pgEsm.defineDdl,
        rootCjs.definePostgresDdl,
        pgCjs.defineDdl,
      ])
        expect(defineDdl({ namespace: 'interop' }).composeMigrationSql(null, prismaSql)).toContain(
          'CREATE INDEX IF NOT EXISTS "User_x_idx"',
        );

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
      engineGlobals.reset();
    }
  });
});
