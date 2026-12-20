import { DdlError } from '../errors';
import { assertNoUnknownKeys, managedPrefix } from '../naming';
import {
  asciiLower,
  BASE_SYNC_OPTION_KEYS,
  indexByTableAndName,
  POSTGRES_ONLY_SYNC_OPTION_KEYS,
} from '../reconcile';
import { normalizeSqlOutsideQuotes } from '../sqlLex';
import type {
  DdlDiagnostic,
  DdlDiagnosticCode,
  NameHolder,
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

const matchesSqliteIndex = (row: SqliteIndexRow, idx: NormalizedSqliteExpressionIndex): boolean =>
  row.hasExpressions &&
  normalizeSqlOutsideQuotes(row.sql) ===
    normalizeSqlOutsideQuotes(renderSqliteExpressionIndexCreateSql(idx));

/** What this namespace owns and `spec` does not declare on that table. */
const orphanedSqliteIndexes = (
  indexes: readonly SqliteIndexRow[],
  spec: NormalizedSqliteSpec,
): SqliteIndexRow[] => {
  const prefix = managedPrefix(spec.namespace);
  const declared = indexByTableAndName(
    spec.expressionIndexes,
    (idx) => idx.table,
    (idx) => idx.objectName,
    { caseInsensitive: true },
  );
  return indexes.filter((i) => i.name.startsWith(prefix) && !declared.has(i.tableName, i.name));
};

/** Finds a declared index by name, or says what has the name instead. */
const makeSqliteLookup = (indexes: readonly SqliteIndexRow[], spec: NormalizedSqliteSpec) => {
  const byName = new Map(indexes.map((i) => [asciiLower(i.name), i]));
  const orphaned = orphanedSqliteIndexes(indexes, spec);
  return (
    idx: NormalizedSqliteExpressionIndex,
  ): { readonly row?: SqliteIndexRow; readonly heldBy?: NameHolder } => {
    const row = byName.get(asciiLower(idx.objectName));
    if (!row) return {};
    if (orphaned.includes(row)) return { heldBy: 'orphan' };
    return row.name.startsWith(managedPrefix(spec.namespace)) ? { row } : { heldBy: 'unowned' };
  };
};

const dropOrphanedSqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
): Promise<readonly string[]> => {
  const { indexes } = await fetchSqliteCatalog(connection);
  const orphaned = orphanedSqliteIndexes(indexes, spec);
  for (const { name } of orphaned) await connection.execute(renderSqliteIndexDropSql(name));
  return orphaned.map((idx) => idx.name);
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

  const pruned = options.prune ? await dropOrphanedSqliteDdl(connection, spec) : [];
  const catalog = await fetchSqliteCatalog(connection);
  const lookup = makeSqliteLookup(catalog.indexes, spec);
  const created: string[] = [];
  const replaced: string[] = [];
  const unchanged: string[] = [];

  for (const idx of spec.expressionIndexes) {
    const name = idx.objectName;
    const { row: existing, heldBy } = lookup(idx);
    if (heldBy === 'orphan') {
      throw new DdlError(
        'managedDrift',
        `SQLite expression index '${name}': an index that is no longer declared still has that name (pass { prune: true } to drop it)`,
      );
    }
    if (heldBy === 'unowned') {
      throw new DdlError(
        'unmanagedConflict',
        `SQLite expression index '${name}': an index this namespace does not own has that name`,
      );
    }
    if (!existing) {
      await installSqliteExpressionIndex(connection, idx);
      created.push(name);
      continue;
    }
    if (matchesSqliteIndex(existing, idx)) {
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
  const lookup = makeSqliteLookup(catalog.indexes, spec);

  for (const idx of spec.expressionIndexes) {
    const name = idx.objectName;
    const report = (code: DdlDiagnosticCode, message: string) =>
      diagnostics.push({ code, kind: 'expressionIndex', name, table: idx.table, message });
    const { row, heldBy } = lookup(idx);
    if (heldBy === 'unowned') {
      report(
        'unmanagedConflict',
        `SQLite expression index '${name}': an index this namespace does not own has that name`,
      );
      continue;
    }
    if (!row) {
      report('missing', `SQLite expression index '${name}' is missing on '${idx.table}'`);
      continue;
    }
    if (!row.hasExpressions) {
      report('plainColumnIndex', `SQLite index '${name}' has no expression key columns`);
      continue;
    }
    if (!matchesSqliteIndex(row, idx)) {
      report('catalogDrift', `SQLite expression index '${name}' SQL differs from declaration`);
    }
  }

  for (const idx of orphanedSqliteIndexes(catalog.indexes, spec)) {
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
  dropOrphanedSqliteDdl(connection, { ...spec, expressionIndexes: [] });
