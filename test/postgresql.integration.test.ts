import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  configureDdl,
  DdlError,
  defineDdl,
  resetDdlConfig,
  type SqlConnection,
} from '../src/postgresql/index';

const ADMIN_URL =
  process.env.TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5532/postgres';

const PRISMA_BIN = join(import.meta.dir, '../node_modules/.bin/prisma');

const dbUrlFor = (baseUrl: string, dbName: string): string => {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
};

const createPostgresConnection = (pool: Pool): SqlConnection => ({
  query: async <Row extends Record<string, unknown>>(sql: string): Promise<Row[]> => {
    const res = await pool.query(sql);
    return res.rows as Row[];
  },
  execute: async (sql: string): Promise<void> => {
    await pool.query(sql);
  },
});

const runPrisma = (cwd: string, args: string[], dbUrl: string, shadowUrl?: string) => {
  const res = Bun.spawnSync([PRISMA_BIN, ...args], {
    cwd,
    env: {
      ...process.env,
      TEST_DB_URL: dbUrl,
      ...(shadowUrl ? { TEST_SHADOW_URL: shadowUrl } : {}),
      PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: 'disposable prisma-ddl test database',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: res.exitCode,
    out: res.stdout.toString().trim(),
    err: res.stderr.toString().trim(),
  };
};

const SCHEMA_V1 = `
datasource db {
  provider = "postgresql"
}

model User {
  id        String   @id
  email     String
  name      String
  deletedAt DateTime?
  createdAt DateTime @default(now())

  @@index([name(ops: raw("gin_trgm_ops"))], type: Gin, map: "User_name_trgm_idx")
  @@index([createdAt], type: Brin, map: "User_createdAt_brin_idx")
}

model Invoice {
  id       String @id
  amount   Int
  roomId   String
  startsAt DateTime
  endsAt   DateTime
}

model AuditLog {
  id        String   @id
  action    String
  createdAt DateTime @default(now())
}
`;

const PRISMA_CONFIG_TS = `
export default {
  schema: './schema.prisma',
  datasource: {
    url: process.env.TEST_DB_URL,
    ...(process.env.TEST_SHADOW_URL ? { shadowDatabaseUrl: process.env.TEST_SHADOW_URL } : {}),
  },
};
`;

describe('PostgreSQL + Prisma 7.10.1 live integration', () => {
  const suffix = Date.now().toString(36);
  const pushDbName = `prisma_ddl_push_${suffix}`;
  const baselineDbName = `prisma_ddl_base_${suffix}`;
  const migDbName = `prisma_ddl_mig_${suffix}`;
  const shadowDbName = `prisma_ddl_shadow_${suffix}`;

  let adminPool: Pool;
  let pushPool: Pool;
  let baselinePool: Pool;
  let migPool: Pool;
  let workDir: string;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: ADMIN_URL, max: 2 });
    for (const name of [pushDbName, baselineDbName, migDbName, shadowDbName]) {
      await adminPool.query(`CREATE DATABASE "${name}"`);
    }
    pushPool = new Pool({ connectionString: dbUrlFor(ADMIN_URL, pushDbName), max: 4 });
    baselinePool = new Pool({ connectionString: dbUrlFor(ADMIN_URL, baselineDbName), max: 4 });
    migPool = new Pool({ connectionString: dbUrlFor(ADMIN_URL, migDbName), max: 4 });

    workDir = mkdtempSync(join(tmpdir(), 'prisma-ddl-pg-'));
    writeFileSync(join(workDir, 'schema.prisma'), SCHEMA_V1);
    writeFileSync(join(workDir, 'prisma.config.ts'), PRISMA_CONFIG_TS);
  }, 30_000);

  afterAll(async () => {
    resetDdlConfig();
    await pushPool?.end();
    await baselinePool?.end();
    await migPool?.end();
    if (adminPool) {
      for (const name of [pushDbName, baselineDbName, migDbName, shadowDbName]) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
      await adminPool.end();
    }
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  test('full db push lifecycle: extensions, staged checks, expressionIndexes, exclusions, guarded immutable, LANGUAGE internal trigger coexistence, search_path immunity, real catalog_drift, NOT VALID recovery, and zero Prisma drift', async () => {
    const conn = createPostgresConnection(pushPool);
    const pushUrl = dbUrlFor(ADMIN_URL, pushDbName);

    const v1 = defineDdl({
      namespace: 'tmpl',
      extensions: ['pg_trgm', 'btree_gist'],
      tables: {
        User: {
          expressionIndexes: {
            email_lower: {
              expression: 'lower("email")',
              unique: true,
              where: '"deletedAt" IS NULL',
            },
            name_trgm_lower: {
              method: 'gin',
              expression: 'lower("name")',
              operatorClass: 'gin_trgm_ops',
            },
          },
        },
        Invoice: {
          checkConstraints: {
            nonnegative_amount: '"amount" >= 0',
            valid_period: '"endsAt" > "startsAt"',
          },
          exclusionConstraints: {
            no_room_overlap: {
              method: 'gist',
              elements: ['"roomId" WITH =', 'tsrange("startsAt", "endsAt") WITH &&'],
            },
          },
        },
        AuditLog: {
          immutable: {
            allowTruncate: true,
            allowWhenSetting: {
              setting: 'app.allow_audit_purge',
              operations: ['delete'],
            },
          },
        },
      },
    });

    // 1. Pre-step: install extensions so Prisma can create native gin_trgm_ops + Brin indexes
    await v1.ensureExtensions(conn);
    const pushRes = runPrisma(workDir, ['db', 'push'], pushUrl);
    expect(pushRes.code).toBe(0);

    // Install an unrelated LANGUAGE internal trigger in the same schema to prove catalog inspection never crashes on internal triggers
    await conn.execute(
      `CREATE TRIGGER "unrelated_internal_trg" BEFORE UPDATE ON "public"."User" FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
    );

    // 2. Sync managed DDL with concurrentIndexes + stagedCheckValidation
    const sync1 = await v1.sync(conn, { concurrentIndexes: true, stagedCheckValidation: true });
    expect(sync1.created).toHaveLength(6);
    expect(sync1.replaced).toEqual([]);
    await v1.verifyOrThrow(conn);

    // Verify search_path changes do NOT trigger false catalog_drift AND caller search_path is restored inside an explicit transaction
    const spClient = await pushPool.connect();
    try {
      await spClient.query('BEGIN');
      await spClient.query(`SET LOCAL search_path TO pg_catalog`);
      const spConn: SqlConnection = {
        query: async <Row extends Record<string, unknown>>(sql: string) =>
          (await spClient.query(sql)).rows as Row[],
        execute: async (sql: string) => {
          await spClient.query(sql);
        },
      };
      await v1.verifyOrThrow(spConn);
      const afterSp = await spClient.query<{ search_path: string }>(`SHOW search_path`);
      expect(afterSp.rows[0]?.search_path).toBe('pg_catalog');
      await spClient.query(`SET LOCAL search_path TO public`);
      await v1.verifyOrThrow(spConn);
      const restoredSp = await spClient.query<{ search_path: string }>(`SHOW search_path`);
      expect(restoredSp.rows[0]?.search_path).toBe('public');
      await spClient.query('ROLLBACK');
    } finally {
      spClient.release();
    }

    // 3. Repeated sync is a pure no-op
    const sync2 = await v1.sync(conn, { concurrentIndexes: true });
    expect(sync2.created).toEqual([]);
    expect(sync2.unchanged).toHaveLength(6);

    // 4. Prisma migrate diff --exit-code reports ZERO drift!
    const diffRes = runPrisma(
      workDir,
      [
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        './schema.prisma',
        '--exit-code',
      ],
      pushUrl,
    );
    expect(diffRes.code).toBe(0);

    // 5. Repeat prisma db push preserves every managed object
    const pushAgain = runPrisma(workDir, ['db', 'push'], pushUrl);
    expect(pushAgain.code).toBe(0);
    await v1.verifyOrThrow(conn);

    // 6. Runtime enforcement of check constraints, exclusion constraints, unique partial expression index
    await conn.execute(
      `INSERT INTO "User" ("id", "email", "name") VALUES ('u1', 'Alice@Example.com', 'Alice')`,
    );
    await expect(
      conn.execute(
        `INSERT INTO "User" ("id", "email", "name") VALUES ('u2', 'alice@example.com', 'Alice 2')`,
      ),
    ).rejects.toThrow(/duplicate key/);
    await conn.execute(
      `INSERT INTO "User" ("id", "email", "name", "deletedAt") VALUES ('u3', 'alice@example.com', 'Deleted', now())`,
    );

    await conn.execute(
      `INSERT INTO "Invoice" ("id", "amount", "roomId", "startsAt", "endsAt") VALUES ('i1', 100, 'r1', '2026-01-01T10:00:00Z', '2026-01-01T12:00:00Z')`,
    );
    await expect(
      conn.execute(
        `INSERT INTO "Invoice" ("id", "amount", "roomId", "startsAt", "endsAt") VALUES ('i2', -1, 'r2', '2026-01-01T10:00:00Z', '2026-01-01T12:00:00Z')`,
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      conn.execute(
        `INSERT INTO "Invoice" ("id", "amount", "roomId", "startsAt", "endsAt") VALUES ('i3', 50, 'r1', '2026-01-01T11:00:00Z', '2026-01-01T13:00:00Z')`,
      ),
    ).rejects.toThrow(/conflicting key value violates exclusion constraint/);

    // 7. Guarded immutable trigger
    await conn.execute(`INSERT INTO "AuditLog" ("id", "action") VALUES ('a1', 'signup')`);
    await expect(
      conn.execute(`UPDATE "AuditLog" SET "action" = 'tampered' WHERE "id" = 'a1'`),
    ).rejects.toThrow(/immutable/);
    await expect(conn.execute(`DELETE FROM "AuditLog" WHERE "id" = 'a1'`)).rejects.toThrow(
      /immutable/,
    );

    const client = await pushPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL app.allow_audit_purge = 'on'`);
      await expect(
        client.query(`UPDATE "AuditLog" SET "action" = 'tampered' WHERE "id" = 'a1'`),
      ).rejects.toThrow(/immutable/);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await client.query(`SET LOCAL app.allow_audit_purge = 'on'`);
      await client.query(`DELETE FROM "AuditLog" WHERE "id" = 'a1'`);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await conn.execute(`INSERT INTO "AuditLog" ("id", "action") VALUES ('a2', 'login')`);
    await conn.execute(`TRUNCATE TABLE "AuditLog"`);

    // 8. Disabling trigger is caught as disabled_trigger; out-of-band WHEN (false) trigger edit is caught as catalog_drift!
    await conn.execute(
      `ALTER TABLE "public"."AuditLog" DISABLE TRIGGER "ixddl_tmpl_AuditLog_immutable_trg"`,
    );
    const disabledCheck = await v1.verify(conn);
    expect(disabledCheck.ok).toBe(false);
    expect(disabledCheck.diagnostics.map((d) => d.code)).toContain('disabled_trigger');
    await conn.execute(
      `ALTER TABLE "public"."AuditLog" ENABLE TRIGGER "ixddl_tmpl_AuditLog_immutable_trg"`,
    );
    await v1.verifyOrThrow(conn);

    // Out-of-band CREATE OR REPLACE TRIGGER ... WHEN (false) preserves comment in PG — must be caught as catalog_drift!
    await conn.execute(
      `CREATE OR REPLACE TRIGGER "ixddl_tmpl_AuditLog_immutable_trg" BEFORE UPDATE OR DELETE ON "public"."AuditLog" FOR EACH STATEMENT WHEN (false) EXECUTE FUNCTION "public"."ixddl_tmpl_AuditLog_immutable_fn"()`,
    );
    const whenFalseDrift = await v1.verify(conn);
    expect(whenFalseDrift.ok).toBe(false);
    expect(whenFalseDrift.diagnostics.map((d) => d.code)).toEqual(['catalog_drift']);
    await v1.sync(conn, { replaceChanged: true });
    await v1.verifyOrThrow(conn);

    // Out-of-band ALTER FUNCTION ... SET app.allow_audit_purge = 'on' (pg_proc.proconfig bypass) must be caught as catalog_drift!
    await conn.execute(
      `ALTER FUNCTION "public"."ixddl_tmpl_AuditLog_immutable_fn"() SET app.allow_audit_purge = 'on'`,
    );
    const proconfigDrift = await v1.verify(conn);
    expect(proconfigDrift.ok).toBe(false);
    expect(proconfigDrift.diagnostics.map((d) => d.code)).toEqual(['catalog_drift']);
    await v1.sync(conn, { replaceChanged: true });
    await v1.verifyOrThrow(conn);

    // Unmanaged function collision must NEVER be overwritten by sync() OR generated migrations!
    await conn.execute(
      `CREATE FUNCTION "public"."ixddl_fnclash_Invoice_immutable_fn"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`,
    );
    const fnClashDdl = defineDdl({
      namespace: 'fnclash',
      tables: { Invoice: { immutable: true } },
    });
    await expect(fnClashDdl.sync(conn)).rejects.toThrow(/without prisma-ddl ownership/);
    await expect(conn.execute(fnClashDdl.composeMigrationSql(null, ''))).rejects.toThrow(
      /without prisma-ddl ownership/,
    );
    await conn.execute(`DROP FUNCTION "public"."ixddl_fnclash_Invoice_immutable_fn"()`);

    // 9. Staged NOT VALID failure recovery: marker is stamped before VALIDATE so subsequent sync() repairs cleanly
    const stagedDdl = defineDdl({
      namespace: 'staged',
      tables: {
        Invoice: {
          checkConstraints: { min_amount: '"amount" >= 200' },
        },
      },
    });
    // Row i1 has amount = 100, so VALIDATE fails while constraint stays NOT VALID with marker
    await expect(stagedDdl.sync(conn, { stagedCheckValidation: true })).rejects.toThrow();
    const unvalCheck = await stagedDdl.verify(conn);
    expect(unvalCheck.ok).toBe(false);
    expect(unvalCheck.diagnostics.map((d) => d.code)).toEqual(['unvalidated']);
    // Fix violating row and re-run sync(): repairs via VALIDATE and refreshes marker!
    await conn.execute(`UPDATE "Invoice" SET "amount" = 250 WHERE "id" = 'i1'`);
    const repaired = await stagedDdl.sync(conn, { stagedCheckValidation: true });
    expect(repaired.repaired).toEqual(['ixddl_staged_Invoice_min_amount']);
    await stagedDdl.verifyOrThrow(conn);
    await stagedDdl.dropManaged(conn);

    // 10. Strict immutable: true drift throws DdlError('managed_drift') until replaceChanged: true
    const vStrict = defineDdl({
      namespace: 'tmpl',
      extensions: ['pg_trgm', 'btree_gist'],
      tables: {
        User: {
          expressionIndexes: {
            email_lower: {
              expression: 'lower("email")',
              unique: true,
              where: '"deletedAt" IS NULL',
            },
            name_trgm_lower: {
              method: 'gin',
              expression: 'lower("name")',
              operatorClass: 'gin_trgm_ops',
            },
          },
        },
        Invoice: {
          checkConstraints: {
            nonnegative_amount: '"amount" >= 0',
            valid_period: '"endsAt" > "startsAt"',
          },
          exclusionConstraints: {
            no_room_overlap: {
              method: 'gist',
              elements: ['"roomId" WITH =', 'tsrange("startsAt", "endsAt") WITH &&'],
            },
          },
        },
        AuditLog: { immutable: true },
      },
    });
    const strictDrift = await vStrict.verify(conn);
    expect(strictDrift.ok).toBe(false);
    expect(strictDrift.diagnostics.map((d) => d.code)).toEqual(['spec_drift']);
    try {
      await vStrict.sync(conn);
      expect.unreachable('expected managed_drift');
    } catch (error) {
      expect(error).toBeInstanceOf(DdlError);
      expect((error as DdlError).code).toBe('managed_drift');
    }
    const replaced = await vStrict.sync(conn, { replaceChanged: true });
    expect(replaced.replaced).toEqual(['ixddl_tmpl_AuditLog_immutable_trg']);
    await expect(conn.execute(`TRUNCATE TABLE "AuditLog"`)).rejects.toThrow(/immutable/);

    // 11. Disguised plain-column expression index is rejected via pg_index.indexprs IS NULL
    const badPlain = defineDdl({
      namespace: 'plain',
      tables: {
        User: {
          expressionIndexes: {
            plain_name: { expression: '"name"' },
          },
        },
      },
    });
    await expect(badPlain.sync(conn)).rejects.toThrow(/pg_index\.indexprs IS NULL/);

    // 12. Same-name unmanaged conflict is refused
    await conn.execute(
      `ALTER TABLE "public"."Invoice" ADD CONSTRAINT "ixddl_conflict_Invoice_pos" CHECK ("amount" >= 0)`,
    );
    const conflictSpec = defineDdl({
      namespace: 'conflict',
      tables: { Invoice: { checkConstraints: { pos: '"amount" >= 0' } } },
    });
    await expect(conflictSpec.sync(conn)).rejects.toThrow(/without prisma-ddl ownership/);

    // 13. Real out-of-band catalog_drift test: copy old marker onto tampered check constraint
    const [oldCommentRow] = await conn.query<{ comment: string }>(
      `SELECT obj_description(c.oid, 'pg_constraint') AS comment
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       WHERE r.relname = 'Invoice' AND c.conname = 'ixddl_tmpl_Invoice_nonnegative_amount'`,
    );
    await conn.execute(
      `ALTER TABLE "public"."Invoice" DROP CONSTRAINT "ixddl_tmpl_Invoice_nonnegative_amount"`,
    );
    await conn.execute(
      `ALTER TABLE "public"."Invoice" ADD CONSTRAINT "ixddl_tmpl_Invoice_nonnegative_amount" CHECK ("amount" >= 1)`,
    );
    await conn.execute(
      `COMMENT ON CONSTRAINT "ixddl_tmpl_Invoice_nonnegative_amount" ON "public"."Invoice" IS '${oldCommentRow?.comment ?? ''}'`,
    );
    const verifyCatalogDrift = await vStrict.verify(conn);
    expect(verifyCatalogDrift.ok).toBe(false);
    expect(verifyCatalogDrift.diagnostics.map((d) => d.code)).toEqual(['catalog_drift']);

    // 14. Orphan detection + explicit prune (preserves extensions and unmanaged objects!)
    const emptySpec = defineDdl({
      namespace: 'tmpl',
      extensions: ['pg_trgm', 'btree_gist'],
      tables: {},
    });
    const orphanRes = await emptySpec.verify(conn);
    expect(orphanRes.ok).toBe(false);
    expect(orphanRes.diagnostics.every((d) => d.code === 'orphan')).toBe(true);
    const pruned = await emptySpec.sync(conn, { prune: true });
    expect(pruned.pruned.length).toBeGreaterThanOrEqual(6);
    await emptySpec.verifyOrThrow(conn);
    const exts = await conn.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'btree_gist')`,
    );
    expect(exts).toHaveLength(2);
  });

  test('composeMigrationSql replays baseline & removals via real prisma migrate deploy with 0 Prisma drift', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'prisma-ddl-base-'));
    try {
      writeFileSync(join(baseDir, 'schema.prisma'), SCHEMA_V1);
      writeFileSync(join(baseDir, 'prisma.config.ts'), PRISMA_CONFIG_TS);
      const baseUrl = dbUrlFor(ADMIN_URL, baselineDbName);

      const ddlV1 = defineDdl({
        namespace: 'app',
        extensions: ['pg_trgm', 'btree_gist'],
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
          Invoice: {
            checkConstraints: { nonnegative_amount: '"amount" >= 0' },
            exclusionConstraints: {
              no_overlap: {
                elements: ['"roomId" WITH =', 'tsrange("startsAt", "endsAt") WITH &&'],
              },
            },
          },
          AuditLog: { immutable: true },
        },
      });

      const diffRes = runPrisma(
        baseDir,
        ['migrate', 'diff', '--from-empty', '--to-schema', './schema.prisma', '--script'],
        baseUrl,
      );
      expect(diffRes.code).toBe(0);

      const baselineSql = ddlV1.composeMigrationSql(null, diffRes.out);
      const mig0Dir = join(baseDir, 'migrations/0_init');
      mkdirSync(mig0Dir, { recursive: true });
      writeFileSync(join(baseDir, 'migrations/migration_lock.toml'), 'provider = "postgresql"\n');
      writeFileSync(join(mig0Dir, 'migration.sql'), baselineSql);

      const deployRes = runPrisma(baseDir, ['migrate', 'deploy'], baseUrl);
      expect(deployRes.code).toBe(0);

      const conn = createPostgresConnection(baselinePool);
      await ddlV1.verifyOrThrow(conn);

      // Now remove Invoice check + AuditLog immutable via incremental migration delta
      const ddlV2 = defineDdl({
        namespace: 'app',
        extensions: ['pg_trgm', 'btree_gist'],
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
          Invoice: {
            exclusionConstraints: {
              no_overlap: {
                elements: ['"roomId" WITH =', 'tsrange("startsAt", "endsAt") WITH &&'],
              },
            },
          },
        },
      });
      const mig1Dir = join(baseDir, 'migrations/1_drop_some');
      mkdirSync(mig1Dir, { recursive: true });
      writeFileSync(join(mig1Dir, 'migration.sql'), ddlV2.composeMigrationSql(ddlV1, ''));
      const deploy2 = runPrisma(baseDir, ['migrate', 'deploy'], baseUrl);
      expect(deploy2.code).toBe(0);
      await ddlV2.verifyOrThrow(conn);

      // Prisma migrate diff reports 0 drift!
      const verifyDrift = runPrisma(
        baseDir,
        [
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          './schema.prisma',
          '--exit-code',
        ],
        baseUrl,
      );
      expect(verifyDrift.code).toBe(0);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test('concurrentIndexes mode handles mixed migrations, skips managed & altered-table indexes, rejects incompatible existing index, and replays on shadow DB', async () => {
    const migDir = mkdtempSync(join(tmpdir(), 'prisma-ddl-mig-'));
    try {
      const migUrl = dbUrlFor(ADMIN_URL, migDbName);
      const shadowUrl = dbUrlFor(ADMIN_URL, shadowDbName);
      const conn = createPostgresConnection(migPool);

      const schemaInitial = `
        datasource db {
          provider = "postgresql"
        }
        model Contact {
          id       String @id
          valueKey String
        }
      `;
      const schemaWithTrgm = `
        datasource db {
          provider = "postgresql"
        }
        model Contact {
          id       String @id
          valueKey String
          @@index([valueKey(ops: raw("gin_trgm_ops"))], type: Gin, map: "Contact_valueKey_trgm_idx")
        }
      `;

      writeFileSync(join(migDir, 'schema.prisma'), schemaInitial);
      writeFileSync(join(migDir, 'prisma.config.ts'), PRISMA_CONFIG_TS);

      const initRes = runPrisma(migDir, ['migrate', 'dev', '--name', 'init'], migUrl, shadowUrl);
      expect(initRes.code).toBe(0);

      writeFileSync(join(migDir, 'schema.prisma'), schemaWithTrgm);
      const ddlV1 = defineDdl({ namespace: 'app', extensions: [], tables: {} });
      const ddlV2 = defineDdl({
        namespace: 'app',
        extensions: ['pg_trgm'],
        tables: {
          Contact: {
            checkConstraints: { nonempty_key: 'length("valueKey") > 0' },
            expressionIndexes: {
              value_lower: { expression: 'lower("valueKey")', unique: true },
            },
          },
        },
      });

      const diffV2 = runPrisma(
        migDir,
        [
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          './schema.prisma',
          '--script',
        ],
        migUrl,
      );
      expect(diffV2.code).toBe(0);

      configureDdl({ concurrentIndexes: true });
      const mig2Sql = ddlV2.composeMigrationSql(ddlV1, diffV2.out);
      expect(mig2Sql).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm";');
      expect(mig2Sql).toContain('CREATE INDEX IF NOT EXISTS "Contact_valueKey_trgm_idx"');
      expect(mig2Sql).toContain('CREATE UNIQUE INDEX "ixddl_app_Contact_value_lower"');

      // Existing primary key collision (`Contact_pkey`) must fail closed rather than falsely reporting created
      const pkeyClashSql = `CREATE UNIQUE INDEX IF NOT EXISTS "Contact_pkey" ON "Contact"("valueKey");`;
      await expect(ddlV2.prebuildConcurrentPrismaIndexes(conn, [pkeyClashSql])).rejects.toThrow(
        /conflicts with pending migration index/,
      );

      // Existing incompatible index (wrong column OR wrong uniqueness) must fail closed in prebuild
      await conn.execute(`CREATE UNIQUE INDEX "Contact_clash_idx" ON "public"."Contact" ("id")`);
      const clashSql = `CREATE UNIQUE INDEX IF NOT EXISTS "Contact_clash_idx" ON "Contact"("valueKey");`;
      await expect(ddlV2.prebuildConcurrentPrismaIndexes(conn, [clashSql])).rejects.toThrow(
        /conflicts with pending migration index/,
      );
      await conn.execute(`DROP INDEX "public"."Contact_clash_idx"`);

      // Re-running prebuild on an already-built partial index with explicit ASC must be idempotent!
      const partialSql = `CREATE UNIQUE INDEX IF NOT EXISTS "Contact_partial_idx" ON "Contact"("valueKey" ASC) WHERE "valueKey" IS NOT NULL;`;
      const p1 = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [partialSql]);
      expect(p1.created).toEqual(['Contact_partial_idx']);
      const p2 = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [partialSql]);
      expect(p2.skipped).toEqual(['Contact_partial_idx']);
      await conn.execute(`DROP INDEX "public"."Contact_partial_idx"`);

      // Multi-migration cumulative ALTER TABLE in migA skips prebuild for migB index on Contact
      const alterMig = `ALTER TABLE "Contact" ADD COLUMN "extra" TEXT;`;
      const extraIdxMig = `CREATE INDEX IF NOT EXISTS "Contact_extra_idx" ON "Contact"("extra");`;
      const cumRes = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [alterMig, extraIdxMig]);
      expect(cumRes.created).toEqual([]);
      expect(cumRes.skipped).toEqual(['Contact_extra_idx']);

      // Write migration 2 into migrations/ (timestamp guaranteed to sort after init)
      const mig2Dir = join(migDir, 'migrations/99991231235959_add_trgm');
      mkdirSync(mig2Dir, { recursive: true });
      writeFileSync(join(mig2Dir, 'migration.sql'), mig2Sql);

      // Pre-build Prisma-native index CONCURRENTLY (managed ixddl_ index is skipped because not IF NOT EXISTS + ixddl_ prefix)
      const prebuilt = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [mig2Sql]);
      expect(prebuilt.created).toEqual(['Contact_valueKey_trgm_idx']);
      expect(prebuilt.skipped).toContain('ixddl_app_Contact_value_lower');

      // prisma migrate deploy succeeds cleanly & passes verify()
      const deployRes = runPrisma(migDir, ['migrate', 'deploy'], migUrl);
      expect(deployRes.code).toBe(0);
      await ddlV2.verifyOrThrow(conn);

      // Full history replays cleanly on a completely empty shadow DB!
      const shadowDeploy = runPrisma(migDir, ['migrate', 'deploy'], shadowUrl);
      expect(shadowDeploy.code).toBe(0);
    } finally {
      resetDdlConfig();
      rmSync(migDir, { recursive: true, force: true });
    }
  });
});
