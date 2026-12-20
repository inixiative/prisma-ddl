import { DdlError } from '../errors';
import { assertNoUnknownKeys, managedPrefix } from '../naming';
import { asciiLower, BASE_SYNC_OPTION_KEYS, POSTGRES_ONLY_SYNC_OPTION_KEYS } from '../reconcile';
import { normalizeSqlOutsideQuotes } from '../sqlLex';
import type {
  DdlDiagnostic,
  DdlDiagnosticCode,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';
import { fetchSqliteCatalog, fetchSqliteIndexHasExpressions, type SqliteIndexRow } from './inspect';
import type { NormalizedSqliteExpressionIndex, NormalizedSqliteSpec } from './normalize';
import { renderSqliteExpressionIndexCreateSql, renderSqliteIndexDropSql } from './render';

const installSqliteExpressionIndex = async (
  connection: SqlConnection,
  idx: NormalizedSqliteExpressionIndex,
): Promise<void> => {
  await connection.execute(renderSqliteExpressionIndexCreateSql(idx));
  const hasExpressions = await fetchSqliteIndexHasExpressions(connection, idx.objectName);
  if (!hasExpressions) {
    await connection.execute(renderSqliteIndexDropSql(idx.objectName));
    throw new DdlError(
      'plainColumnIndex',
      `Expression index '${idx.table}.${idx.key}' (${idx.expression}) folded to a plain-column index in SQLite (no cid = -2 key in PRAGMA index_xinfo). Declare plain-column indexes in schema.prisma.`,
    );
  }
};

const matchesSqliteIndexSql = (
  row: SqliteIndexRow,
  idx: NormalizedSqliteExpressionIndex,
): boolean =>
  normalizeSqlOutsideQuotes(row.sql) ===
  normalizeSqlOutsideQuotes(renderSqliteExpressionIndexCreateSql(idx));

/** What this namespace owns and `spec` does not declare. */
const undeclaredSqliteIndexes = (
  indexes: readonly SqliteIndexRow[],
  spec: NormalizedSqliteSpec,
): SqliteIndexRow[] => {
  const prefix = managedPrefix(spec.namespace);
  const declared = new Set(spec.expressionIndexes.map((idx) => asciiLower(idx.objectName)));
  return indexes.filter((i) => i.name.startsWith(prefix) && !declared.has(asciiLower(i.name)));
};

const dropUndeclaredSqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
): Promise<readonly string[]> => {
  const { indexes } = await fetchSqliteCatalog(connection);
  const undeclared = undeclaredSqliteIndexes(indexes, spec);
  for (const { name } of undeclared) await connection.execute(renderSqliteIndexDropSql(name));
  return undeclared.map((idx) => idx.name);
};

export const syncSqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
  options: SyncOptions = {},
): Promise<SyncResult> => {
  assertNoUnknownKeys(
    'sync options',
    options,
    BASE_SYNC_OPTION_KEYS,
    'sqlite',
    POSTGRES_ONLY_SYNC_OPTION_KEYS,
  );
  const replaceChanged = options.replaceChanged ?? false;

  const pruned = options.prune ? await dropUndeclaredSqliteDdl(connection, spec) : [];
  const catalog = await fetchSqliteCatalog(connection);
  const indexesByName = new Map(catalog.indexes.map((i) => [asciiLower(i.name), i]));
  const created: string[] = [];
  const replaced: string[] = [];
  const unchanged: string[] = [];

  for (const idx of spec.expressionIndexes) {
    const name = idx.objectName;
    const existing = indexesByName.get(asciiLower(name));
    if (!existing) {
      await installSqliteExpressionIndex(connection, idx);
      created.push(name);
      continue;
    }
    if (asciiLower(existing.tableName) !== asciiLower(idx.table)) {
      throw new DdlError(
        'unmanagedConflict',
        `SQLite expression index '${name}' already exists on different table '${existing.tableName}'`,
      );
    }
    if (!existing.hasExpressions) {
      throw new DdlError(
        'plainColumnIndex',
        `Existing SQLite index '${name}' has no expression key columns`,
      );
    }
    if (matchesSqliteIndexSql(existing, idx)) {
      unchanged.push(name);
      continue;
    }
    if (!replaceChanged) {
      throw new DdlError(
        'managedDrift',
        `SQLite expression index '${name}' drifted from declaration (pass { replaceChanged: true } to replace)`,
      );
    }
    await connection.execute(renderSqliteIndexDropSql(name));
    await installSqliteExpressionIndex(connection, idx);
    replaced.push(name);
  }

  return { created, replaced, repaired: [], pruned, unchanged };
};

export const verifySqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
): Promise<VerifyResult> => {
  const catalog = await fetchSqliteCatalog(connection);
  const diagnostics: DdlDiagnostic[] = [];
  const indexesByName = new Map(catalog.indexes.map((i) => [asciiLower(i.name), i]));

  for (const idx of spec.expressionIndexes) {
    const name = idx.objectName;
    const report = (code: DdlDiagnosticCode, message: string) =>
      diagnostics.push({ code, kind: 'expressionIndex', name, table: idx.table, message });
    const row = indexesByName.get(asciiLower(name));
    if (!row) {
      report('missing', `SQLite expression index '${name}' is missing on '${idx.table}'`);
      continue;
    }
    if (asciiLower(row.tableName) !== asciiLower(idx.table)) {
      report(
        'unmanagedConflict',
        `SQLite expression index '${name}' exists on different table '${row.tableName}'`,
      );
      continue;
    }
    if (!row.hasExpressions) {
      report('plainColumnIndex', `SQLite index '${name}' has no expression key columns`);
    }
    if (!matchesSqliteIndexSql(row, idx)) {
      report('catalogDrift', `SQLite expression index '${name}' SQL differs from declaration`);
    }
  }

  for (const idx of undeclaredSqliteIndexes(catalog.indexes, spec)) {
    diagnostics.push({
      code: 'orphan',
      kind: 'expressionIndex',
      name: idx.name,
      table: idx.tableName,
      message: `Owned SQLite expression index '${idx.name}' is no longer declared`,
    });
  }
  return { ok: diagnostics.length === 0, diagnostics };
};

export const dropManagedSqliteDdl = (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
): Promise<readonly string[]> =>
  dropUndeclaredSqliteDdl(connection, { ...spec, expressionIndexes: [] });
