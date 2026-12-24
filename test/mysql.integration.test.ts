import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDB } from 'mysql-memory-server';
import mysql from 'mysql2/promise';
import { DdlError, defineDdl, type SqlConnection } from '../src/mysql/index';
import { createPrismaProject, DIFF_FROM_EMPTY } from './support/prismaProject';

const MYSQL_VERSION = '8.4.11';

const createMysqlConnection = (pool: mysql.Pool): SqlConnection => ({
  query: async <Row extends Record<string, unknown>>(sql: string): Promise<Row[]> => {
    const [rows] = await pool.query(sql);
    return rows as Row[];
  },
  execute: async (sql: string): Promise<void> => {
    await pool.query(sql);
  },
});

describe('MySQL 8.4 live integration (real mysqld)', () => {
  let db: Awaited<ReturnType<typeof createDB>>;
  let pool: mysql.Pool;
  let conn: SqlConnection;

  beforeAll(async () => {
    db = await createDB({ version: MYSQL_VERSION, downloadBinaryOnce: true, logLevel: 'ERROR' });
    pool = mysql.createPool({
      host: '127.0.0.1',
      port: db.port,
      user: db.username,
      database: db.dbName,
      connectionLimit: 5,
    });
    conn = createMysqlConnection(pool);

    await conn.execute(`
      CREATE TABLE \`Invoice\` (
        \`id\` VARCHAR(36) PRIMARY KEY,
        \`email\` VARCHAR(255) NOT NULL,
        \`amount\` INT NOT NULL,
        \`tax\` INT NOT NULL DEFAULT 0,
        \`note\` VARCHAR(100) NOT NULL DEFAULT ''
      )
    `);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await db?.stop();
  });

  test('checkConstraints, functional expressionIndexes, drift, NOT ENFORCED repair, no-churn replaceChanged, prune, and plain-column guard', async () => {
    const v1 = defineDdl({
      namespace: 'app',
      tables: {
        Invoice: {
          checkConstraints: {
            nonnegative_amount: '`amount` >= 0 AND `tax` >= 0',
            non_forbidden_note: "`note` != 'O''Reilly'",
          },
          expressionIndexes: {
            email_lower: { expression: 'LOWER(`email`)', unique: true },
          },
        },
      },
    });

    // Reject unknown sync options
    await expect(
      // @ts-expect-error PostgreSQL-only sync option rejected on MySQL
      v1.sync(conn, { concurrentIndexes: true }),
    ).rejects.toThrow(/not supported by the 'mysql' dialect/);

    const first = await v1.sync(conn);
    expect(first.created).toEqual([
      'ixddl_app_Invoice$nonnegative_amount',
      'ixddl_app_Invoice$non_forbidden_note',
      'ixddl_app_Invoice$email_lower',
    ]);
    await v1.verifyOrThrow(conn);

    // Repeat sync with replaceChanged: true must NOT churn unchanged compound AND / != / escaped-quote checks or indexes!
    const second = await v1.sync(conn, { replaceChanged: true });
    expect(second.created).toEqual([]);
    expect(second.replaced).toEqual([]);
    expect(second.repaired).toEqual([]);
    expect(second.unchanged).toHaveLength(3);

    // Check constraint enforces amount >= 0
    await conn.execute(
      `INSERT INTO \`Invoice\` (\`id\`, \`email\`, \`amount\`) VALUES ('inv1', 'Alice@Example.com', 100)`,
    );
    await expect(
      conn.execute(
        `INSERT INTO \`Invoice\` (\`id\`, \`email\`, \`amount\`) VALUES ('inv2', 'bob@example.com', -5)`,
      ),
    ).rejects.toThrow();

    // Unique functional index enforces case-insensitive uniqueness
    await expect(
      conn.execute(
        `INSERT INTO \`Invoice\` (\`id\`, \`email\`, \`amount\`) VALUES ('inv3', 'alice@example.com', 50)`,
      ),
    ).rejects.toThrow(/Duplicate entry/);

    // Disguised plain-column expression index fails closed
    const badPlain = defineDdl({
      namespace: 'plaincheck',
      tables: {
        Invoice: {
          expressionIndexes: {
            plain_email: { expression: '`email`' },
          },
        },
      },
    });
    await expect(badPlain.sync(conn)).rejects.toThrow(/plain-column index/);

    // NOT ENFORCED check constraint produces `notEnforced` diagnostic and is repaired by sync()
    await conn.execute(
      `ALTER TABLE \`Invoice\` ALTER CHECK \`ixddl_app_Invoice$nonnegative_amount\` NOT ENFORCED`,
    );
    const notEnforcedRes = await v1.verify(conn);
    expect(notEnforcedRes.ok).toBe(false);
    expect(notEnforcedRes.diagnostics.map((d) => d.code)).toEqual(['notEnforced']);
    const repaired = await v1.sync(conn);
    expect(repaired.repaired).toEqual(['ixddl_app_Invoice$nonnegative_amount']);
    await v1.verifyOrThrow(conn);

    // Real drift detection across check, and expressionIndex
    const v2 = defineDdl({
      namespace: 'app',
      tables: {
        Invoice: {
          checkConstraints: {
            nonnegative_amount: '`amount` >= 10 AND `tax` >= 0',
            non_forbidden_note: "`note` != 'O''Reilly'",
          },
          expressionIndexes: {
            email_lower: { expression: 'LOWER(TRIM(`email`))', unique: true },
          },
        },
      },
    });
    const drift = await v2.verify(conn);
    expect(drift.ok).toBe(false);
    expect(drift.diagnostics.map((d) => d.code).sort()).toEqual(['catalogDrift', 'specDrift']);
    try {
      await v2.sync(conn);
      expect.unreachable('expected managedDrift');
    } catch (error) {
      expect(error).toBeInstanceOf(DdlError);
      expect((error as DdlError).code).toBe('managedDrift');
    }
    const replaced = await v2.sync(conn, { replaceChanged: true });
    expect(replaced.replaced).toEqual([
      'ixddl_app_Invoice$nonnegative_amount',
      'ixddl_app_Invoice$email_lower',
    ]);
    await v2.verifyOrThrow(conn);

    // Composite key-part weakening (appending plain column to unique expression index while keeping marker) must fail verify()
    const [existingIdxRow] = await conn.query<{ comment: string }>(
      `SELECT INDEX_COMMENT AS comment FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'invoice' AND INDEX_NAME = 'ixddl_app_Invoice$email_lower' LIMIT 1`,
    );
    await conn.execute(`DROP INDEX \`ixddl_app_Invoice$email_lower\` ON \`Invoice\``);
    await conn.execute(
      `CREATE UNIQUE INDEX \`ixddl_app_Invoice$email_lower\` ON \`Invoice\` ((LOWER(TRIM(\`email\`))), \`id\`) COMMENT '${existingIdxRow?.comment ?? ''}'`,
    );
    const weakened = await v2.verify(conn);
    expect(weakened.ok).toBe(false);
    expect(weakened.diagnostics.map((d) => d.code)).toEqual(['catalogDrift']);
    await v2.sync(conn, { replaceChanged: true });
    await v2.verifyOrThrow(conn);

    // Orphan detection + explicit prune
    const empty = defineDdl({ namespace: 'app', tables: {} });
    const orphanRes = await empty.verify(conn);
    expect(orphanRes.ok).toBe(false);
    expect(orphanRes.diagnostics.every((d) => d.code === 'orphan')).toBe(true);
    const pruned = await empty.sync(conn, { prune: true });
    expect(pruned.pruned).toHaveLength(3);
    await empty.verifyOrThrow(conn);
  });

  test('a multi-part key: syncs, verifies, is used by a query, and reports out-of-band edits', async () => {
    await conn.execute(
      'CREATE TABLE `Answer` (`id` INT PRIMARY KEY AUTO_INCREMENT, `brandId` VARCHAR(36) NOT NULL, `fieldId` VARCHAR(36), `items` JSON, `note` INT)',
    );
    const ddl = defineDdl({
      namespace: 'parts',
      tables: {
        Answer: {
          expressionIndexes: {
            byItem: {
              keyParts: [
                { column: 'brandId' },
                { column: 'fieldId' },
                { expression: 'CAST(`items` AS CHAR(255) ARRAY)' },
              ],
            },
          },
        },
      },
    });
    const name = 'ixddl_parts_Answer$byItem';
    expect((await ddl.sync(conn)).created).toEqual([name]);
    await ddl.verifyOrThrow(conn);
    expect((await ddl.sync(conn, { replaceChanged: true })).unchanged).toEqual([name]);

    await conn.execute(
      `INSERT INTO \`Answer\` (\`brandId\`, \`fieldId\`, \`items\`) VALUES ('b1', 'f1', '["A", "B"]'), ('b1', 'f2', '["A"]'), ('b2', 'f1', '["A"]'), ('b1', 'f1', NULL), ('b1', 'f1', '[]')`,
    );
    const where = "`brandId` = 'b1' AND `fieldId` = 'f1' AND JSON_CONTAINS(`items`, '[\"A\"]')";
    expect(
      await conn.query(`SELECT \`id\` FROM \`Answer\` FORCE INDEX (\`${name}\`) WHERE ${where}`),
    ).toEqual([{ id: 1 }]);
    const [plan] = await conn.query<{ key: string; key_len: string }>(
      `EXPLAIN SELECT \`id\` FROM \`Answer\` FORCE INDEX (\`${name}\`) WHERE ${where}`,
    );
    expect(plan?.key).toBe(name);

    const [marker] = await conn.query<{ comment: string }>(
      `SELECT INDEX_COMMENT AS comment FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = '${name}' LIMIT 1`,
    );
    const items = '(CAST(`items` AS CHAR(255) ARRAY))';
    for (const keyParts of [
      `\`fieldId\`, \`brandId\`, ${items}`,
      `\`brandId\`, ${items}`,
      `\`brandId\`(10), \`fieldId\`, ${items}`,
      `\`brandId\` DESC, \`fieldId\`, ${items}`,
    ]) {
      await conn.execute(`DROP INDEX \`${name}\` ON \`Answer\``);
      await conn.execute(
        `CREATE INDEX \`${name}\` ON \`Answer\` (${keyParts}) COMMENT '${marker?.comment}'`,
      );
      const { diagnostics } = await ddl.verify(conn);
      expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['catalogDrift']);
    }
    expect((await ddl.sync(conn, { replaceChanged: true })).replaced).toEqual([name]);
    await ddl.verifyOrThrow(conn);

    await conn.execute('ALTER TABLE `Answer` DROP COLUMN `fieldId`');
    const { diagnostics } = await ddl.verify(conn);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['catalogDrift']);
    expect(await ddl.dropManaged(conn)).toEqual([name]);
  });

  test('a key part made descending by hand is drift, an expression as much as a column', async () => {
    const ddl = defineDdl({
      namespace: 'direction',
      tables: { Invoice: { expressionIndexes: { byEmail: { expression: 'LOWER(`email`)' } } } },
    });
    const name = 'ixddl_direction_Invoice$byEmail';
    await ddl.sync(conn);
    await ddl.verifyOrThrow(conn);
    const [marker] = await conn.query<{ comment: string }>(
      `SELECT INDEX_COMMENT AS comment FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = '${name}'`,
    );
    await conn.execute(`DROP INDEX \`${name}\` ON \`Invoice\``);
    await conn.execute(
      `CREATE INDEX \`${name}\` ON \`Invoice\` ((LOWER(\`email\`)) DESC) COMMENT '${marker?.comment}'`,
    );
    const { diagnostics } = await ddl.verify(conn);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['catalogDrift']);
    await ddl.dropManaged(conn);
  });

  test('explicit schema qualification works against a secondary MySQL database without USE', async () => {
    const otherSchema = 'prisma_ddl_other';
    await conn.execute(`CREATE DATABASE \`${otherSchema}\``);
    await conn.execute(`
      CREATE TABLE \`${otherSchema}\`.\`Ledger\` (
        \`id\` VARCHAR(36) PRIMARY KEY,
        \`code\` VARCHAR(64) NOT NULL,
        \`amount\` INT NOT NULL
      )
    `);

    const ddl = defineDdl({
      namespace: 'sec',
      schema: otherSchema,
      tables: {
        Ledger: {
          checkConstraints: { positive: '`amount` >= 0' },
          expressionIndexes: { code_lower: { expression: 'LOWER(`code`)', unique: true } },
        },
      },
    });

    const synced = await ddl.sync(conn);
    expect(synced.created).toHaveLength(2);
    await ddl.verifyOrThrow(conn);
    const dropped = await ddl.dropManaged(conn);
    expect(dropped).toHaveLength(2);
    await conn.execute(`DROP DATABASE \`${otherSchema}\``);
  });

  test('a hand-made index with a managed name is an unmanaged conflict to verify and sync', async () => {
    await conn.execute(
      `CREATE INDEX \`ixddl_hand_Invoice$email_lower\` ON \`Invoice\` (\`email\`)`,
    );
    const ddl = defineDdl({
      namespace: 'hand',
      tables: { Invoice: { expressionIndexes: { email_lower: { expression: 'LOWER(`email`)' } } } },
    });
    expect((await ddl.verify(conn)).diagnostics.map((d) => d.code)).toEqual(['unmanagedConflict']);
    await expect(ddl.sync(conn)).rejects.toThrow(/without prisma-ddl ownership/);
    await conn.execute(`DROP INDEX \`ixddl_hand_Invoice$email_lower\` ON \`Invoice\``);
  });

  test('settles after a key changes case or a check moves to another table', async () => {
    await conn.execute('CREATE TABLE `A` (`id` INT PRIMARY KEY, `code` VARCHAR(64) NOT NULL)');
    await conn.execute('CREATE TABLE `A_b` (`id` INT PRIMARY KEY)');
    const before = defineDdl({
      namespace: 'moved',
      tables: {
        A: {
          checkConstraints: { b_c: '`id` > 0', positiveId: '`id` > 0' },
          expressionIndexes: { codeLower: { expression: 'LOWER(`code`)' } },
        },
      },
    });
    const after = defineDdl({
      namespace: 'moved',
      tables: {
        A: {
          checkConstraints: { positiveid: '`id` > 0' },
          expressionIndexes: { codelower: { expression: 'LOWER(`code`)' } },
        },
        A_b: { checkConstraints: { c: '`id` > 0' } },
      },
    });
    await before.sync(conn);
    expect((await after.verify(conn)).diagnostics.map((d) => d.code).sort()).toEqual([
      'catalogDrift',
      'missing',
      'orphan',
      'specDrift',
    ]);
    const synced = await after.sync(conn, { replaceChanged: true, prune: true });
    expect(synced.pruned).toEqual(['ixddl_moved_A$b_c']);
    expect(synced.created).toEqual(['ixddl_moved_A_b$c']);
    expect(synced.replaced).toEqual(['ixddl_moved_A$positiveid', 'ixddl_moved_A$codelower']);
    await after.verifyOrThrow(conn);

    const otherCase = defineDdl({
      namespace: 'Moved',
      tables: { A: { checkConstraints: { positiveid: '`id` > 5' } } },
    });
    expect((await otherCase.verify(conn)).diagnostics.map((d) => d.code)).toEqual([
      'unmanagedConflict',
    ]);
    await expect(otherCase.sync(conn, { replaceChanged: true, prune: true })).rejects.toMatchObject(
      { code: 'unmanagedConflict' },
    );
    expect(await otherCase.dropManaged(conn)).toEqual([]);
    await after.verifyOrThrow(conn);
    await after.dropManaged(conn);
  });

  test('prisma migrate deploy applies the baseline and a later change from the saved definition', async () => {
    const schema = 'prisma_ddl_migrate';
    await conn.execute(`CREATE DATABASE \`${schema}\``);
    const migrated = mysql.createPool({
      host: '127.0.0.1',
      port: db.port,
      user: db.username,
      database: schema,
    });
    const project = createPrismaProject(`
      datasource db {
        provider = "mysql"
      }
      model Order {
        id    String @id @db.VarChar(36)
        code  String @db.VarChar(64)
        total Int
      }
    `);
    try {
      const url = `mysql://${db.username}@127.0.0.1:${db.port}/${schema}`;
      const migratedConnection = createMysqlConnection(migrated);
      const first = defineDdl({
        namespace: 'base',
        tables: {
          Order: {
            checkConstraints: { positive_total: '`total` >= 0' },
            expressionIndexes: { code_lower: { expression: 'LOWER(`code`)', unique: true } },
          },
        },
      });
      const diff = project.prisma(DIFF_FROM_EMPTY, url);
      expect(diff).toMatchObject({ code: 0 });
      project.writeMigration('0_init', first.composeMigrationSql(null, diff.out), 'mysql');
      expect(project.prisma(['migrate', 'deploy'], url)).toMatchObject({ code: 0 });
      await first.verifyOrThrow(migratedConnection);

      const saved = JSON.parse(JSON.stringify(first.definition));
      const second = defineDdl({
        namespace: 'base',
        tables: { Order: { checkConstraints: { positive_total: '`total` > 0' } } },
      });
      project.writeMigration('1_change', second.composeMigrationSql(saved), 'mysql');
      expect(project.prisma(['migrate', 'deploy'], url)).toMatchObject({ code: 0 });
      await second.verifyOrThrow(migratedConnection);
    } finally {
      project.remove();
      await migrated.end();
      await conn.execute(`DROP DATABASE \`${schema}\``);
    }
  }, 60_000);
});
