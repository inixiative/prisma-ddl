import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { DdlError, defineDdl, type SqlConnection } from '../src/sqlite/index';
import { splitSqlStatements } from '../src/sqlLex';
import {
  createPrismaProject,
  DIFF_AGAINST_DATABASE,
  DIFF_FROM_EMPTY,
} from './support/prismaProject';

const createSqliteConnection = (sqlite: Database): SqlConnection => ({
  query: async <Row extends Record<string, unknown>>(sql: string): Promise<Row[]> =>
    sqlite.query(sql).all() as Row[],
  execute: async (sql: string): Promise<void> => {
    sqlite.exec(sql);
  },
});

const createBaseSchema = (sqlite: Database) => {
  sqlite.exec(`
    CREATE TABLE "User" (
      "id" TEXT PRIMARY KEY,
      "email" TEXT NOT NULL,
      "tag" TEXT,
      "deletedAt" TEXT
    );
  `);
};

describe('SQLite live integration (bun:sqlite)', () => {
  test('sync, verify, unique partial expression index, drift, replace, prune, and dropManaged', async () => {
    const sqlite = new Database(':memory:');
    createBaseSchema(sqlite);
    const conn = createSqliteConnection(sqlite);

    const v1 = defineDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: {
            email_lower: {
              expression: 'lower("email")',
              unique: true,
              where: '"deletedAt" IS NULL',
            },
          },
        },
      },
    });

    // Reject unknown sync options
    await expect(
      // @ts-expect-error PostgreSQL-only sync option rejected on SQLite
      v1.sync(conn, { concurrentIndexes: true }),
    ).rejects.toThrow(/not supported by the 'sqlite' dialect/);

    const first = await v1.sync(conn);
    expect(first.created).toEqual(['ixddl_app_User$email_lower']);
    await v1.verifyOrThrow(conn);

    // Second sync is a complete no-op (even with replaceChanged: true)
    const second = await v1.sync(conn, { replaceChanged: true });
    expect(second.created).toEqual([]);
    expect(second.replaced).toEqual([]);
    expect(second.unchanged).toHaveLength(1);

    // Unique partial expression index enforces case-insensitive uniqueness on active rows only
    sqlite.exec(
      `INSERT INTO "User" ("id", "email", "deletedAt") VALUES ('u1', 'Alice@Example.com', NULL)`,
    );
    expect(() =>
      sqlite.exec(
        `INSERT INTO "User" ("id", "email", "deletedAt") VALUES ('u2', 'alice@example.com', NULL)`,
      ),
    ).toThrow(/UNIQUE/);
    // Soft-deleted row is allowed by partial WHERE
    sqlite.exec(
      `INSERT INTO "User" ("id", "email", "deletedAt") VALUES ('u3', 'alice@example.com', '2026-01-01')`,
    );

    // Drift detection returns DdlError('managedDrift') when !replaceChanged
    const v2 = defineDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: {
            email_lower: {
              expression: 'lower(trim("email"))',
              unique: true,
              where: '"deletedAt" IS NULL',
            },
          },
        },
      },
    });
    const drift = await v2.verify(conn);
    expect(drift.ok).toBe(false);
    expect(drift.diagnostics.map((d) => d.code)).toEqual(['catalogDrift']);
    try {
      await v2.sync(conn);
      expect.unreachable('expected managedDrift error');
    } catch (error) {
      expect(error).toBeInstanceOf(DdlError);
      expect((error as DdlError).code).toBe('managedDrift');
    }
    const replaced = await v2.sync(conn, { replaceChanged: true });
    expect(replaced.replaced).toEqual(['ixddl_app_User$email_lower']);
    await v2.verifyOrThrow(conn);

    // Interior whitespace inside string literals is preserved even after a trailing backslash literal
    const literalA = defineDdl({
      namespace: 'lit',
      tables: {
        User: {
          expressionIndexes: {
            tagged: { expression: 'lower("email")', where: `"email" <> '\\' AND "tag" = 'a  b'` },
          },
        },
      },
    });
    const literalB = defineDdl({
      namespace: 'lit',
      tables: {
        User: {
          expressionIndexes: {
            tagged: { expression: 'lower("email")', where: `"email" <> '\\' AND "tag" = 'a b'` },
          },
        },
      },
    });
    await literalA.sync(conn);
    const litVerify = await literalB.verify(conn);
    expect(litVerify.ok).toBe(false);
    expect(litVerify.diagnostics.map((d) => d.code)).toEqual(['catalogDrift']);
    await literalA.dropManaged(conn);

    // Orphan detection + explicit prune
    const v3 = defineDdl({ namespace: 'app', tables: {} });
    const orphanCheck = await v3.verify(conn);
    expect(orphanCheck.ok).toBe(false);
    expect(orphanCheck.diagnostics.map((d) => d.code)).toEqual(['orphan']);
    const pruned = await v3.sync(conn, { prune: true });
    expect(pruned.pruned).toHaveLength(1);
    await v3.verifyOrThrow(conn);

    sqlite.close();
  });

  test('index names match whatever their case, as SQLite matches them', async () => {
    const sqlite = new Database(':memory:');
    createBaseSchema(sqlite);
    sqlite.exec(`CREATE TABLE "Other" ("id" TEXT PRIMARY KEY)`);
    const conn = createSqliteConnection(sqlite);
    const withKey = (key: string) =>
      defineDdl({
        namespace: 'app',
        tables: { User: { expressionIndexes: { [key]: { expression: 'lower("email")' } } } },
      });
    const codes = async (ddl: ReturnType<typeof withKey>) =>
      (await ddl.verify(conn)).diagnostics.map((d) => d.code);

    await withKey('emailLower').sync(conn);
    const renamed = withKey('emaillower');
    expect(await codes(renamed)).toEqual(['catalogDrift']);
    expect((await renamed.sync(conn, { replaceChanged: true, prune: true })).replaced).toEqual([
      'ixddl_app_User$emaillower',
    ]);
    await renamed.verifyOrThrow(conn);

    sqlite.exec(`CREATE INDEX "IXDDL_app_User$TAKEN" ON "Other" ("id")`);
    const taken = withKey('taken');
    expect(await codes(taken)).toEqual(['unmanagedConflict', 'orphan']);
    await expect(taken.sync(conn)).rejects.toMatchObject({ code: 'unmanagedConflict' });
    sqlite.close();
  });

  test('an index moved to another table gets its own name, and the old one waits for prune', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE "A" ("id" TEXT, "c" TEXT); CREATE TABLE "A_b" ("id" TEXT, "c" TEXT)`);
    const conn = createSqliteConnection(sqlite);
    const expressionIndexes = (key: string) => ({
      expressionIndexes: { [key]: { expression: 'lower("c")' } },
    });
    const before = defineDdl({ namespace: 'app', tables: { A_b: expressionIndexes('c') } });
    const after = defineDdl({ namespace: 'app', tables: { A: expressionIndexes('b_c') } });
    await before.sync(conn);
    expect((await after.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
      'missing',
      'orphan',
    ]);
    expect((await after.sync(conn)).created).toEqual(['ixddl_app_A$b_c']);
    expect((await after.verify(conn)).diagnostics.map((d) => d.code)).toEqual(['orphan']);
    expect((await after.sync(conn, { prune: true })).pruned).toEqual(['ixddl_app_A_b$c']);
    await after.verifyOrThrow(conn);
    sqlite.close();
  });

  test('a namespace never takes over an index from one that differs only in case', async () => {
    const sqlite = new Database(':memory:');
    createBaseSchema(sqlite);
    const conn = createSqliteConnection(sqlite);
    const inNamespace = (namespace: string, expression: string) =>
      defineDdl({ namespace, tables: { User: { expressionIndexes: { k: { expression } } } } });
    const owner = inNamespace('app', 'lower("email")');
    const other = inNamespace('App', 'upper("email")');
    await owner.sync(conn);
    expect((await other.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
      'unmanagedConflict',
    ]);
    await expect(other.sync(conn, { replaceChanged: true, prune: true })).rejects.toMatchObject({
      code: 'unmanagedConflict',
    });
    expect(await other.dropManaged(conn)).toEqual([]);
    await owner.verifyOrThrow(conn);
    sqlite.close();
  });

  test('an owned index edited down to a plain column is replaced with replaceChanged', async () => {
    const sqlite = new Database(':memory:');
    createBaseSchema(sqlite);
    const conn = createSqliteConnection(sqlite);
    const ddl = defineDdl({
      namespace: 'app',
      tables: { User: { expressionIndexes: { k: { expression: 'lower("email")' } } } },
    });
    sqlite.exec(`CREATE INDEX "ixddl_app_User$k" ON "User" ("email")`);
    expect((await ddl.verify(conn)).diagnostics.map((d) => d.code)).toEqual(['plainColumnIndex']);
    await expect(ddl.sync(conn)).rejects.toMatchObject({ code: 'managedDrift' });
    expect((await ddl.sync(conn, { replaceChanged: true })).replaced).toEqual(['ixddl_app_User$k']);
    await ddl.verifyOrThrow(conn);
    sqlite.close();
  });

  test('rejects disguised plain-column expression index via PRAGMA index_xinfo', async () => {
    const sqlite = new Database(':memory:');
    createBaseSchema(sqlite);
    const conn = createSqliteConnection(sqlite);

    const bad = defineDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: {
            plain_col: { expression: '"email"' },
          },
        },
      },
    });

    await expect(bad.sync(conn)).rejects.toThrow(/plain-column index/);
    const remaining = await conn.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ixddl_app_User$plain_col'`,
    );
    expect(remaining).toEqual([]);
    sqlite.close();
  });

  test('composeMigrationSql replays baseline and re-emits unchanged objects after Prisma RedefineTables', async () => {
    const sqlite = new Database(':memory:');
    const conn = createSqliteConnection(sqlite);

    const ddl = defineDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: {
            email_lower: { expression: 'lower("email")', unique: true },
          },
        },
      },
    });

    const prismaDiff = `
      CREATE TABLE "User" ("id" TEXT PRIMARY KEY, "email" TEXT NOT NULL);
    `;
    const baseline = ddl.composeMigrationSql(null, prismaDiff);
    for (const stmt of splitSqlStatements(baseline)) {
      await conn.execute(stmt.text);
    }
    await ddl.verifyOrThrow(conn);

    // Prisma SQLite RedefineTables migration with DEFAULT '\' and lowercase target `"user"` — managed DDL must survive and verify cleanly!
    const redefineSql = `
      PRAGMA defer_foreign_keys=ON;
      CREATE TABLE "new_User" ("id" TEXT PRIMARY KEY, "email" TEXT NOT NULL, "path" TEXT NOT NULL DEFAULT '\\');
      INSERT INTO "new_User" ("id", "email") SELECT "id", "email" FROM "User";
      DROP TABLE "uSER";
      ALTER TABLE "new_User" RENAME TO "user";
      PRAGMA defer_foreign_keys=OFF;
    `;
    const mig2 = ddl.composeMigrationSql(ddl.definition, redefineSql);
    for (const stmt of splitSqlStatements(mig2)) {
      await conn.execute(stmt.text);
    }
    await ddl.verifyOrThrow(conn);
    const afterRedefineSync = await ddl.sync(conn);
    expect(afterRedefineSync.unchanged).toHaveLength(1);

    const dropped = await ddl.dropManaged(conn);
    expect(dropped).toHaveLength(1);
    sqlite.close();
  });

  test('prisma migrate deploy keeps managed indexes when Prisma rebuilds their table', async () => {
    const schema = (email: string) => `
      datasource db {
        provider = "sqlite"
      }
      model User {
        id    String @id
        email ${email}
      }
    `;
    const project = createPrismaProject(schema('String'));
    const file = join(project.directory, 'test.db');
    const url = `file:${file}`;
    const ddl = defineDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: { email_lower: { expression: 'lower("email")', unique: true } },
        },
      },
    });
    const verifyFile = async () => {
      const sqlite = new Database(file);
      try {
        await ddl.verifyOrThrow(createSqliteConnection(sqlite));
      } finally {
        sqlite.close();
      }
    };
    try {
      const baseline = project.prisma(DIFF_FROM_EMPTY, url);
      expect(baseline).toMatchObject({ code: 0 });
      project.writeMigration('0_init', ddl.composeMigrationSql(null, baseline.out), 'sqlite');
      expect(project.prisma(['migrate', 'deploy'], url)).toMatchObject({ code: 0 });
      await verifyFile();

      project.writeSchema(schema('String @default("none")'));
      const rebuild = project.prisma([...DIFF_AGAINST_DATABASE, '--script'], url);
      expect(rebuild.out).toContain('RedefineTables');
      const saved = JSON.parse(JSON.stringify(ddl.definition));
      project.writeMigration('1_rebuild', ddl.composeMigrationSql(saved, rebuild.out), 'sqlite');
      expect(project.prisma(['migrate', 'deploy'], url)).toMatchObject({ code: 0 });
      await verifyFile();
    } finally {
      project.remove();
    }
  }, 60_000);
});
