import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DdlMigrationChange } from '../migrationChanges';
import { quoteBacktick, quoteDouble, quoteSqlLiteral } from '../naming';
import type { DdlDialect, SqlConnection } from '../types';
import type { DdlHandle } from './loadDdlHandle';

export const DDL_CHANGE_FILE = 'ddl.change.json';

/** Migration folders, oldest first: the order Prisma applies them in. */
export const migrationNames = (migrationsDir: string): string[] =>
  existsSync(migrationsDir)
    ? readdirSync(migrationsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

export const migrationSqlPath = (migrationsDir: string, name: string): string =>
  join(migrationsDir, name, 'migration.sql');

/**
 * The managed DDL the migrations produce together, replayed from each folder's `ddl.change.json`.
 * A folder without one (made before prisma-ddl) adds nothing.
 */
export const migratedDefinition = (handle: DdlHandle, migrationsDir: string): unknown =>
  handle.replayMigrationChanges(
    migrationNames(migrationsDir)
      .map((name) => join(migrationsDir, name, DDL_CHANGE_FILE))
      .filter((path) => existsSync(path))
      .map((path) => JSON.parse(readFileSync(path, 'utf8')) as DdlMigrationChange),
  );

/**
 * Write a migration's SQL with the managed DDL spliced in, and save the change beside it. Both are
 * composed first, so a refusal writes nothing.
 */
export const writeMigrationWithDdl = (
  handle: DdlHandle,
  sqlPath: string,
  previous: unknown,
  prismaSql: string,
  changePath: string | null,
): void => {
  const sql = handle.composeMigrationSql(previous, prismaSql);
  const change = changePath && handle.migrationChangeSince(previous, prismaSql);
  mkdirSync(dirname(sqlPath), { recursive: true });
  writeFileSync(sqlPath, sql);
  if (changePath) writeFileSync(changePath, `${JSON.stringify(change, null, 2)}\n`);
};

const prismaMigrationsTable = (dialect: DdlDialect, databaseUrl: string) => {
  if (dialect === 'postgresql') {
    const schema = new URL(databaseUrl).searchParams.get('schema') ?? 'public';
    const table = `${quoteDouble(schema)}.${quoteDouble('_prisma_migrations')}`;
    return { table, exists: `SELECT to_regclass(${quoteSqlLiteral(table)}) IS NOT NULL AS found` };
  }
  if (dialect === 'mysql')
    return {
      table: quoteBacktick('_prisma_migrations'),
      exists:
        "SELECT COUNT(*) > 0 AS found FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '_prisma_migrations'",
    };
  return {
    table: '"_prisma_migrations"',
    exists:
      "SELECT COUNT(*) > 0 AS found FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'",
  };
};

/**
 * The migrations Prisma has recorded and not rolled back, a failed one included: Prisma refuses to
 * deploy past it, so it is not pending.
 */
export const recordedMigrationNames = async (
  connection: SqlConnection,
  dialect: DdlDialect,
  databaseUrl: string,
): Promise<string[]> => {
  const { table, exists } = prismaMigrationsTable(dialect, databaseUrl);
  const [row] = await connection.query<{ found: unknown }>(exists);
  if (!row || !Number(row.found)) return [];
  const rows = await connection.query<{ migration_name: string }>(
    `SELECT migration_name FROM ${table} WHERE rolled_back_at IS NULL`,
  );
  return rows.map((recorded) => recorded.migration_name);
};
