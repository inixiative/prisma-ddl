import { quoteDouble } from '../naming';
import type { SqlConnection } from '../types';

export type SqliteIndexRow = {
  readonly tableName: string;
  readonly name: string;
  readonly sql: string;
  readonly hasExpressions: boolean;
};

export type SqliteTriggerRow = {
  readonly tableName: string;
  readonly name: string;
  readonly sql: string;
};

export type SqliteCatalogSnapshot = {
  readonly indexes: readonly SqliteIndexRow[];
  readonly triggers: readonly SqliteTriggerRow[];
};

export const fetchSqliteIndexHasExpressions = async (
  connection: SqlConnection,
  indexName: string,
): Promise<boolean> => {
  const rows = await connection.query<{ cid: number; key: number }>(
    `PRAGMA index_xinfo(${quoteDouble(indexName)})`,
  );
  // In SQLite PRAGMA index_xinfo, cid === -2 identifies an expression key column.
  return rows.some((row) => Number(row.cid) === -2 && Number(row.key) === 1);
};

export const fetchSqliteCatalog = async (
  connection: SqlConnection,
): Promise<SqliteCatalogSnapshot> => {
  const indexMasterRows = await connection.query<{
    tbl_name: string;
    name: string;
    sql: string | null;
  }>(
    `SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY tbl_name, name`,
  );

  const indexes: SqliteIndexRow[] = [];
  for (const row of indexMasterRows) {
    const name = String(row.name);
    const hasExpressions = await fetchSqliteIndexHasExpressions(connection, name);
    indexes.push({
      tableName: String(row.tbl_name),
      name,
      sql: String(row.sql ?? ''),
      hasExpressions,
    });
  }

  const triggerRows = await connection.query<{
    tbl_name: string;
    name: string;
    sql: string | null;
  }>(
    `SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY tbl_name, name`,
  );

  return {
    indexes,
    triggers: triggerRows.map((row) => ({
      tableName: String(row.tbl_name),
      name: String(row.name),
      sql: String(row.sql ?? ''),
    })),
  };
};
