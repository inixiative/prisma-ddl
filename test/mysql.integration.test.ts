import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDB } from 'mysql-memory-server';
import mysql from 'mysql2/promise';
import { DdlError, defineDdl, type SqlConnection } from '../src/mysql/index';
import { splitSqlStatements } from '../src/sqlLex';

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
    await conn.execute(`
      CREATE TABLE \`AuditLog\` (
        \`id\` VARCHAR(36) PRIMARY KEY,
        \`action\` VARCHAR(100) NOT NULL
      )
    `);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await db?.stop();
  });

  test('checkConstraints, functional expressionIndexes, guarded immutable triggers, drift (checks/indexes/triggers), NOT ENFORCED repair, no-churn replaceChanged, prune, and plain-column guard', async () => {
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
        AuditLog: {
          immutable: {
            allowWhenVariable: {
              variable: 'app_allow_audit_purge',
              operations: ['delete'],
            },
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
      'ixddl_app_Invoice_nonnegative_amount',
      'ixddl_app_Invoice_non_forbidden_note',
      'ixddl_app_Invoice_email_lower',
      'ixddl_app_AuditLog_immutable_u',
      'ixddl_app_AuditLog_immutable_d',
    ]);
    await v1.verifyOrThrow(conn);

    // Repeat sync with replaceChanged: true must NOT churn unchanged compound AND / != / escaped-quote checks or indexes/triggers!
    const second = await v1.sync(conn, { replaceChanged: true });
    expect(second.created).toEqual([]);
    expect(second.replaced).toEqual([]);
    expect(second.repaired).toEqual([]);
    expect(second.unchanged).toHaveLength(5);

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

    // Guarded immutable triggers: block UPDATE and DELETE by default; allow DELETE only when @app_allow_audit_purge = 1
    await conn.execute(`INSERT INTO \`AuditLog\` (\`id\`, \`action\`) VALUES ('a1', 'created')`);
    await expect(
      conn.execute(`UPDATE \`AuditLog\` SET \`action\` = 'tampered' WHERE \`id\` = 'a1'`),
    ).rejects.toThrow(/immutable/);
    await expect(conn.execute(`DELETE FROM \`AuditLog\` WHERE \`id\` = 'a1'`)).rejects.toThrow(
      /immutable/,
    );

    const dedicated = await pool.getConnection();
    try {
      await dedicated.query('SET @app_allow_audit_purge = 1');
      await expect(
        dedicated.query(`UPDATE \`AuditLog\` SET \`action\` = 'tampered' WHERE \`id\` = 'a1'`),
      ).rejects.toThrow(/immutable/);
      await dedicated.query(`DELETE FROM \`AuditLog\` WHERE \`id\` = 'a1'`);
    } finally {
      await dedicated.query('SET @app_allow_audit_purge = NULL');
      dedicated.release();
    }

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

    // NOT ENFORCED check constraint produces `not_enforced` diagnostic and is repaired by sync()
    await conn.execute(
      `ALTER TABLE \`Invoice\` ALTER CHECK \`ixddl_app_Invoice_nonnegative_amount\` NOT ENFORCED`,
    );
    const notEnforcedRes = await v1.verify(conn);
    expect(notEnforcedRes.ok).toBe(false);
    expect(notEnforcedRes.diagnostics.map((d) => d.code)).toEqual(['not_enforced']);
    const repaired = await v1.sync(conn);
    expect(repaired.repaired).toEqual(['ixddl_app_Invoice_nonnegative_amount']);
    await v1.verifyOrThrow(conn);

    // Real drift detection across check, expressionIndex, and immutable trigger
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
        AuditLog: {
          immutable: true,
        },
      },
    });
    const drift = await v2.verify(conn);
    expect(drift.ok).toBe(false);
    expect(drift.diagnostics.map((d) => d.code).sort()).toEqual([
      'catalog_drift',
      'catalog_drift',
      'catalog_drift',
      'spec_drift',
    ]);
    try {
      await v2.sync(conn);
      expect.unreachable('expected managed_drift');
    } catch (error) {
      expect(error).toBeInstanceOf(DdlError);
      expect((error as DdlError).code).toBe('managed_drift');
    }
    const replaced = await v2.sync(conn, { replaceChanged: true });
    expect(replaced.replaced).toEqual([
      'ixddl_app_Invoice_nonnegative_amount',
      'ixddl_app_Invoice_email_lower',
      'ixddl_app_AuditLog_immutable_u',
      'ixddl_app_AuditLog_immutable_d',
    ]);
    await v2.verifyOrThrow(conn);

    // Unmarked trigger with `ixddl_app_` prefix must NEVER be treated as owned, overwritten, or pruned!
    await conn.execute(
      `CREATE TRIGGER \`ixddl_app_AuditLog_unmanaged\` BEFORE INSERT ON \`AuditLog\` FOR EACH ROW BEGIN SET NEW.\`action\` = NEW.\`action\`; END`,
    );

    // Composite key-part weakening (appending plain column to unique expression index while keeping marker) must fail verify()
    const [existingIdxRow] = await conn.query<{ comment: string }>(
      `SELECT INDEX_COMMENT AS comment FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'invoice' AND INDEX_NAME = 'ixddl_app_Invoice_email_lower' LIMIT 1`,
    );
    await conn.execute(`DROP INDEX \`ixddl_app_Invoice_email_lower\` ON \`Invoice\``);
    await conn.execute(
      `CREATE UNIQUE INDEX \`ixddl_app_Invoice_email_lower\` ON \`Invoice\` ((LOWER(TRIM(\`email\`))), \`id\`) COMMENT '${existingIdxRow?.comment ?? ''}'`,
    );
    const weakened = await v2.verify(conn);
    expect(weakened.ok).toBe(false);
    expect(weakened.diagnostics.map((d) => d.code)).toEqual(['catalog_drift']);
    await v2.sync(conn, { replaceChanged: true });
    await v2.verifyOrThrow(conn);

    // Orphan detection + explicit prune (must NOT touch the unmarked trigger!)
    const empty = defineDdl({ namespace: 'app', tables: {} });
    const orphanRes = await empty.verify(conn);
    expect(orphanRes.ok).toBe(false);
    expect(orphanRes.diagnostics.every((d) => d.code === 'orphan')).toBe(true);
    const pruned = await empty.sync(conn, { prune: true });
    expect(pruned.pruned).toHaveLength(5);
    expect(pruned.pruned).not.toContain('ixddl_app_AuditLog_unmanaged');
    await empty.verifyOrThrow(conn);
    await conn.execute(`DROP TRIGGER \`ixddl_app_AuditLog_unmanaged\``);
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
          immutable: true,
        },
      },
    });

    const synced = await ddl.sync(conn);
    expect(synced.created).toHaveLength(4);
    await ddl.verifyOrThrow(conn);
    const dropped = await ddl.dropManaged(conn);
    expect(dropped).toHaveLength(4);
    await conn.execute(`DROP DATABASE \`${otherSchema}\``);
  });

  test('composeMigrationSql replays baseline on a fresh MySQL schema and passes verify()', async () => {
    const ddl = defineDdl({
      namespace: 'base',
      tables: {
        Order: {
          checkConstraints: { positive_total: '`total` >= 0' },
          expressionIndexes: { code_lower: { expression: 'LOWER(`code`)', unique: true } },
          immutable: true,
        },
      },
    });

    const prismaDiff = `
      CREATE TABLE \`Order\` (
        \`id\` VARCHAR(36) PRIMARY KEY,
        \`code\` VARCHAR(64) NOT NULL,
        \`total\` INT NOT NULL
      );
    `;
    const baseline = ddl.composeMigrationSql(null, prismaDiff);
    for (const stmt of splitSqlStatements(baseline, { backslashEscapes: true })) {
      await conn.execute(stmt.text);
    }

    await ddl.verifyOrThrow(conn);
    const dropped = await ddl.dropManaged(conn);
    expect(dropped).toHaveLength(4);
  });
});
