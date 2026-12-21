import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { engineGlobals } from '@inixiative/globals';
import { Pool } from 'pg';
import { DdlError, defineDdl, type SqlConnection } from '../src/postgresql/index';
import {
  createPrismaProject,
  DIFF_AGAINST_DATABASE,
  DIFF_FROM_EMPTY,
} from './support/prismaProject';

const ADMIN_URL =
  process.env.TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5532/postgres';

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
  let pushProject: ReturnType<typeof createPrismaProject>;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: ADMIN_URL, max: 2 });
    for (const name of [pushDbName, baselineDbName, migDbName, shadowDbName]) {
      await adminPool.query(`CREATE DATABASE "${name}"`);
    }
    pushPool = new Pool({ connectionString: dbUrlFor(ADMIN_URL, pushDbName), max: 4 });
    baselinePool = new Pool({ connectionString: dbUrlFor(ADMIN_URL, baselineDbName), max: 4 });
    migPool = new Pool({ connectionString: dbUrlFor(ADMIN_URL, migDbName), max: 4 });

    pushProject = createPrismaProject(SCHEMA_V1);
  }, 30_000);

  afterAll(async () => {
    engineGlobals.reset();
    await pushPool?.end();
    await baselinePool?.end();
    await migPool?.end();
    if (adminPool) {
      for (const name of [pushDbName, baselineDbName, migDbName, shadowDbName]) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
      await adminPool.end();
    }
    pushProject?.remove();
  });

  test('full db push lifecycle: extensions, staged checks, expressionIndexes, exclusions, search_path immunity, real catalogDrift, NOT VALID recovery, and zero Prisma drift', async () => {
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
      },
    });

    // 1. Pre-step: install extensions so Prisma can create native gin_trgm_ops + Brin indexes
    await v1.ensureExtensions(conn);
    const pushRes = pushProject.prisma(['db', 'push'], pushUrl);
    expect(pushRes.code).toBe(0);

    // 2. Sync managed DDL with concurrentIndexes + stagedCheckValidation
    const sync1 = await v1.sync(conn, { concurrentIndexes: true, stagedCheckValidation: true });
    expect(sync1.created).toHaveLength(5);
    expect(sync1.replaced).toEqual([]);
    await v1.verifyOrThrow(conn);

    // Verify search_path changes do NOT trigger false catalogDrift AND caller search_path is restored inside an explicit transaction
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
    expect(sync2.unchanged).toHaveLength(5);

    // 4. Prisma migrate diff --exit-code reports ZERO drift!
    const diffRes = pushProject.prisma([...DIFF_AGAINST_DATABASE, '--exit-code'], pushUrl);
    expect(diffRes.code).toBe(0);

    // 5. Repeat prisma db push preserves every managed object
    const pushAgain = pushProject.prisma(['db', 'push'], pushUrl);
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
    expect(repaired.repaired).toEqual(['ixddl_staged_Invoice$min_amount']);
    await stagedDdl.verifyOrThrow(conn);
    await stagedDdl.dropManaged(conn);

    // 10. A changed declaration is refused until replaceChanged: true
    const changed = defineDdl({
      namespace: 'tmpl',
      extensions: ['pg_trgm', 'btree_gist'],
      tables: {
        ...v1.definition.tables,
        Invoice: {
          ...v1.definition.tables?.Invoice,
          checkConstraints: {
            nonnegative_amount: '"amount" >= 10',
            valid_period: '"endsAt" > "startsAt"',
          },
        },
      },
    });
    expect((await changed.verify(conn)).diagnostics.map((d) => d.code)).toEqual(['specDrift']);
    try {
      await changed.sync(conn);
      expect.unreachable('expected managedDrift');
    } catch (error) {
      expect(error).toBeInstanceOf(DdlError);
      expect((error as DdlError).code).toBe('managedDrift');
    }
    const replaced = await changed.sync(conn, { replaceChanged: true });
    expect(replaced.replaced).toEqual(['ixddl_tmpl_Invoice$nonnegative_amount']);
    await v1.sync(conn, { replaceChanged: true });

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
      `ALTER TABLE "public"."Invoice" ADD CONSTRAINT "ixddl_conflict_Invoice$pos" CHECK ("amount" >= 0)`,
    );
    const conflictSpec = defineDdl({
      namespace: 'conflict',
      tables: { Invoice: { checkConstraints: { pos: '"amount" >= 0' } } },
    });
    await expect(conflictSpec.sync(conn)).rejects.toThrow(/without prisma-ddl ownership/);

    // verify() and sync() agree on an index that has our name but not our marker, or sits on another table
    const userEmail = defineDdl({
      namespace: 'hand',
      tables: { User: { expressionIndexes: { email: { expression: 'lower("email")' } } } },
    });
    for (const column of ['"User" ("email")', '"Invoice" ("roomId")']) {
      await conn.execute(`CREATE INDEX "ixddl_hand_User$email" ON "public".${column}`);
      expect((await userEmail.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
        'unmanagedConflict',
      ]);
      await expect(userEmail.sync(conn)).rejects.toMatchObject({ code: 'unmanagedConflict' });
      await conn.execute(`DROP INDEX "public"."ixddl_hand_User$email"`);
    }

    // An interrupted concurrent build leaves an invalid index with no marker, which sync() rebuilds
    const interrupted = defineDdl({
      namespace: 'cut',
      tables: { User: { expressionIndexes: { email: { expression: 'lower("email")' } } } },
    });
    await expect(
      conn.execute(
        `CREATE UNIQUE INDEX CONCURRENTLY "ixddl_cut_User$email" ON "public"."User" ((lower("email")))`,
      ),
    ).rejects.toThrow(/could not create unique index/);
    expect((await interrupted.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
      'invalidIndex',
    ]);
    expect((await interrupted.sync(conn)).repaired).toEqual(['ixddl_cut_User$email']);
    await interrupted.verifyOrThrow(conn);
    await interrupted.dropManaged(conn);

    // An index moved to another table: User_x.y becomes User.x_y
    await conn.execute(`CREATE TABLE "public"."User_x" ("id" TEXT, "email" TEXT)`);
    const emailIndex = { expression: 'lower("email")' };
    const beforeMove = defineDdl({
      namespace: 'moved',
      tables: { User_x: { expressionIndexes: { y: emailIndex } } },
    });
    const afterMove = defineDdl({
      namespace: 'moved',
      tables: { User: { expressionIndexes: { x_y: emailIndex } } },
    });
    await beforeMove.sync(conn);
    expect((await afterMove.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
      'missing',
      'orphan',
    ]);
    // `User_x.y` and `User.x_y` have their own names, so the move needs no prune to land.
    expect((await afterMove.sync(conn)).created).toEqual(['ixddl_moved_User$x_y']);
    expect((await afterMove.verify(conn)).diagnostics.map((d) => d.code)).toEqual(['orphan']);
    await afterMove.sync(conn, { prune: true });
    await afterMove.verifyOrThrow(conn);
    await afterMove.dropManaged(conn);

    // An exclusion constraint needs its name free as an index name too
    const exclusion = defineDdl({
      namespace: 'held',
      extensions: ['btree_gist'],
      tables: { Invoice: { exclusionConstraints: { slot: { elements: ['"id" WITH ='] } } } },
    });
    await conn.execute(`CREATE INDEX "ixddl_held_Invoice$slot" ON "public"."Invoice" ("id")`);
    expect((await exclusion.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
      'unmanagedConflict',
    ]);
    await expect(exclusion.sync(conn)).rejects.toMatchObject({ code: 'unmanagedConflict' });
    await conn.execute(`DROP INDEX "public"."ixddl_held_Invoice$slot"`);
    await conn.execute(`DROP TABLE "public"."User_x"`);

    // A key that changes kind keeps its name, so prune has to drop the old object first
    const slot = (table: object) =>
      defineDdl({ namespace: 'kind', extensions: ['btree_gist'], tables: { Invoice: table } });
    const asIndex = slot({ expressionIndexes: { slot: { expression: 'lower("roomId")' } } });
    const asExclusion = slot({ exclusionConstraints: { slot: { elements: ['"id" WITH ='] } } });
    const asCheck = slot({ checkConstraints: { slot: '"amount" >= 0' } });
    for (const ddl of [asIndex, asExclusion, asCheck, asExclusion, asIndex]) {
      await ddl.sync(conn, { prune: true });
      await ddl.verifyOrThrow(conn);
    }
    await asIndex.dropManaged(conn);

    // 13. Real out-of-band catalogDrift test: copy old marker onto tampered check constraint
    const [oldCommentRow] = await conn.query<{ comment: string }>(
      `SELECT obj_description(c.oid, 'pg_constraint') AS comment
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       WHERE r.relname = 'Invoice' AND c.conname = 'ixddl_tmpl_Invoice$nonnegative_amount'`,
    );
    await conn.execute(
      `ALTER TABLE "public"."Invoice" DROP CONSTRAINT "ixddl_tmpl_Invoice$nonnegative_amount"`,
    );
    await conn.execute(
      `ALTER TABLE "public"."Invoice" ADD CONSTRAINT "ixddl_tmpl_Invoice$nonnegative_amount" CHECK ("amount" >= 1)`,
    );
    await conn.execute(
      `COMMENT ON CONSTRAINT "ixddl_tmpl_Invoice$nonnegative_amount" ON "public"."Invoice" IS '${oldCommentRow?.comment ?? ''}'`,
    );
    const verifyCatalogDrift = await v1.verify(conn);
    expect(verifyCatalogDrift.ok).toBe(false);
    expect(verifyCatalogDrift.diagnostics.map((d) => d.code)).toEqual(['catalogDrift']);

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
    expect(pruned.pruned.length).toBe(5);
    await emptySpec.verifyOrThrow(conn);
    const exts = await conn.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'btree_gist')`,
    );
    expect(exts).toHaveLength(2);
  });

  test('composeMigrationSql replays baseline & removals via real prisma migrate deploy with 0 Prisma drift', async () => {
    const project = createPrismaProject(SCHEMA_V1);
    try {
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
        },
      });

      const diffRes = project.prisma(DIFF_FROM_EMPTY, baseUrl);
      expect(diffRes.code).toBe(0);

      const baselineSql = ddlV1.composeMigrationSql(null, diffRes.out);
      project.writeMigration('0_init', baselineSql, 'postgresql');

      const deployRes = project.prisma(['migrate', 'deploy'], baseUrl);
      expect(deployRes.code).toBe(0);

      const conn = createPostgresConnection(baselinePool);
      await ddlV1.verifyOrThrow(conn);

      // Now remove the Invoice check, from the definition saved beside the baseline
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
      const saved = JSON.parse(JSON.stringify(ddlV1.definition));
      project.writeMigration('1_drop_some', ddlV2.composeMigrationSql(saved), 'postgresql');
      const deploy2 = project.prisma(['migrate', 'deploy'], baseUrl);
      expect(deploy2.code).toBe(0);
      await ddlV2.verifyOrThrow(conn);

      // Prisma migrate diff reports 0 drift!
      const verifyDrift = project.prisma([...DIFF_AGAINST_DATABASE, '--exit-code'], baseUrl);
      expect(verifyDrift.code).toBe(0);

      // A column Prisma drops takes its checks with it; the managed ones come back.
      const withAmount = (amount: string) =>
        SCHEMA_V1.replace('amount   Int', `amount   ${amount}`);
      const ddlV3 = defineDdl({
        ...ddlV2.definition,
        tables: {
          ...ddlV2.definition.tables,
          Invoice: {
            ...ddlV2.definition.tables?.Invoice,
            checkConstraints: { nonzero: '"amount"::text <> \'0\'' },
          },
        },
      });
      project.writeSchema(withAmount('String?'));
      const toText = project.prisma([...DIFF_AGAINST_DATABASE, '--script'], baseUrl);
      expect(toText.code).toBe(0);
      project.writeMigration(
        '2_amount_text',
        ddlV3.composeMigrationSql(ddlV2.definition, toText.out),
        'postgresql',
      );
      expect(project.prisma(['migrate', 'deploy'], baseUrl).code).toBe(0);
      await ddlV3.verifyOrThrow(conn);

      project.writeSchema(withAmount('Int?'));
      const toInt = project.prisma([...DIFF_AGAINST_DATABASE, '--script'], baseUrl);
      expect(toInt.out).toContain('DROP COLUMN "amount"');
      expect(ddlV3.migrationChangeSince(ddlV3.definition, toInt.out).droppedColumns).toEqual({
        Invoice: ['amount'],
      });
      project.writeMigration(
        '3_amount_int',
        ddlV3.composeMigrationSql(ddlV3.definition, toInt.out),
        'postgresql',
      );
      expect(project.prisma(['migrate', 'deploy'], baseUrl).code).toBe(0);
      await ddlV3.verifyOrThrow(conn);
      expect(project.prisma([...DIFF_AGAINST_DATABASE, '--exit-code'], baseUrl).code).toBe(0);
    } finally {
      project.remove();
    }
  });

  test('concurrentIndexes mode handles mixed migrations, skips managed & altered-table indexes, rejects incompatible existing index, and replays on shadow DB', async () => {
    const schemaInitial = `
        datasource db {
          provider = "postgresql"
        }
        model Contact {
          id       String @id
          valueKey String
        }
      `;
    const project = createPrismaProject(schemaInitial);
    try {
      const migUrl = dbUrlFor(ADMIN_URL, migDbName);
      const shadowUrl = dbUrlFor(ADMIN_URL, shadowDbName);
      const conn = createPostgresConnection(migPool);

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

      const initRes = project.prisma(['migrate', 'dev', '--name', 'init'], migUrl, shadowUrl);
      expect(initRes.code).toBe(0);

      project.writeSchema(schemaWithTrgm);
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

      const diffV2 = project.prisma([...DIFF_AGAINST_DATABASE, '--script'], migUrl);
      expect(diffV2.code).toBe(0);

      engineGlobals.set('prismaDdl.concurrentIndexes', true);
      const mig2Sql = ddlV2.composeMigrationSql(ddlV1.definition, diffV2.out);
      expect(mig2Sql).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm";');
      expect(mig2Sql).toContain('CREATE INDEX IF NOT EXISTS "Contact_valueKey_trgm_idx"');
      expect(mig2Sql).toContain('CREATE UNIQUE INDEX "ixddl_app_Contact$value_lower"');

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

      // PostgreSQL rewrites what it stores, so it has to be the one to compare
      const onContact = (rest: string) =>
        `CREATE INDEX IF NOT EXISTS "Contact_probe_idx" ON "Contact" ${rest};`;
      for (const rest of [
        `("valueKey") WHERE ("valueKey" = 'active')`,
        `("valueKey") WHERE ("valueKey" IN ('a', 'b'))`,
        `("valueKey") WHERE ("valueKey" BETWEEN 'a' AND 'b' AND "id" <> 'x')`,
        `(lower("valueKey"), "id" DESC NULLS LAST)`,
        `("valueKey" ASC NULLS LAST) INCLUDE ("id") WITH (fillfactor = 70)`,
        `USING gin ("valueKey" gin_trgm_ops)`,
        `USING gist ("valueKey" gist_trgm_ops(siglen = 32))`,
        `(lower("Contact"."valueKey"))`,
      ]) {
        const first = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [onContact(rest)]);
        expect(first.created).toEqual(['Contact_probe_idx']);
        const again = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [onContact(rest)]);
        expect(again.skipped).toEqual(['Contact_probe_idx']);
        await conn.execute(`DROP INDEX "public"."Contact_probe_idx"`);
      }
      const built = `("valueKey", "id") WHERE ("valueKey" = 'active')`;
      await ddlV2.prebuildConcurrentPrismaIndexes(conn, [onContact(built)]);
      for (const different of [
        `("valueKey", "id") WHERE ("valueKey" = 'other')`,
        `("valueKey", "id")`,
        `("id", "valueKey") WHERE ("valueKey" = 'active')`,
        `("valueKey" DESC, "id") WHERE ("valueKey" = 'active')`,
        `("valueKey" text_pattern_ops, "id") WHERE ("valueKey" = 'active')`,
        `("valueKey" COLLATE "C", "id") WHERE ("valueKey" = 'active')`,
        `("valueKey", "missing") WHERE ("valueKey" = 'active')`,
      ])
        await expect(
          ddlV2.prebuildConcurrentPrismaIndexes(conn, [onContact(different)]),
        ).rejects.toMatchObject({ code: 'unmanagedConflict' });
      await conn.execute(`DROP INDEX "public"."Contact_probe_idx"`);

      for (const [existing, pending] of [
        [
          `CREATE INDEX "Contact_probe_idx" ON "Contact" USING gist ("valueKey" gist_trgm_ops(siglen = 32))`,
          `USING gist ("valueKey" gist_trgm_ops(siglen = 256))`,
        ],
        [
          `ALTER TABLE "Contact" ADD CONSTRAINT "Contact_probe_idx" EXCLUDE USING btree ("valueKey" WITH =)`,
          `("valueKey")`,
        ],
      ] as const) {
        await conn.execute(existing);
        await expect(
          ddlV2.prebuildConcurrentPrismaIndexes(conn, [onContact(pending)]),
        ).rejects.toMatchObject({ code: 'unmanagedConflict' });
        await conn.execute(
          existing.startsWith('ALTER')
            ? `ALTER TABLE "Contact" DROP CONSTRAINT "Contact_probe_idx"`
            : `DROP INDEX "Contact_probe_idx"`,
        );
      }

      // Multi-migration cumulative ALTER TABLE in migA skips prebuild for migB index on Contact
      const alterMig = `ALTER TABLE "Contact" ADD COLUMN "extra" TEXT;`;
      const extraIdxMig = `CREATE INDEX IF NOT EXISTS "Contact_extra_idx" ON "Contact"("extra");`;
      const cumRes = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [alterMig, extraIdxMig]);
      expect(cumRes.created).toEqual([]);
      expect(cumRes.skipped).toEqual(['Contact_extra_idx']);

      // Write migration 2 into migrations/ (timestamp guaranteed to sort after init)
      project.writeMigration('99991231235959_add_trgm', mig2Sql, 'postgresql');

      // Pre-build Prisma-native index CONCURRENTLY (managed ixddl_ index is skipped because not IF NOT EXISTS + ixddl_ prefix)
      const prebuilt = await ddlV2.prebuildConcurrentPrismaIndexes(conn, [mig2Sql]);
      expect(prebuilt.created).toEqual(['Contact_valueKey_trgm_idx']);
      expect(prebuilt.skipped).toContain('ixddl_app_Contact$value_lower');

      // prisma migrate deploy succeeds cleanly & passes verify()
      const deployRes = project.prisma(['migrate', 'deploy'], migUrl);
      expect(deployRes.code).toBe(0);
      await ddlV2.verifyOrThrow(conn);

      // Full history replays cleanly on a completely empty shadow DB!
      const shadowDeploy = project.prisma(['migrate', 'deploy'], shadowUrl);
      expect(shadowDeploy.code).toBe(0);
    } finally {
      engineGlobals.reset();
      project.remove();
    }
  });
});
