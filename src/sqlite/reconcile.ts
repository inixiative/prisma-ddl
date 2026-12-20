import { DdlError } from '../errors';
import { assertNoUnknownKeys, managedPrefix } from '../naming';
import { asciiLower, BASE_SYNC_OPTION_KEYS } from '../reconcile';
import { normalizeSqlOutsideQuotes } from '../sqlLex';
import type {
  DdlDiagnostic,
  DdlObjectKind,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';
import { fetchSqliteCatalog, fetchSqliteIndexHasExpressions } from './inspect';
import type { NormalizedSqliteExpressionIndex, NormalizedSqliteSpec } from './normalize';
import {
  renderSqliteExpressionIndexCreateSql,
  renderSqliteImmutableTriggerSql,
  renderSqliteIndexDropSql,
  renderSqliteTriggerDropSql,
} from './render';

const installSqliteExpressionIndex = async (
  connection: SqlConnection,
  idx: NormalizedSqliteExpressionIndex,
): Promise<void> => {
  await connection.execute(renderSqliteExpressionIndexCreateSql(idx));
  const hasExpressions = await fetchSqliteIndexHasExpressions(connection, idx.objectName);
  if (!hasExpressions) {
    await connection.execute(renderSqliteIndexDropSql(idx.objectName));
    throw new DdlError(
      'plain_column_index',
      `Expression index '${idx.table}.${idx.key}' (${idx.expression}) folded to a plain-column index in SQLite (no cid = -2 key in PRAGMA index_xinfo). Declare plain-column indexes in schema.prisma.`,
    );
  }
};

const reconcileSqliteObject = async (params: {
  readonly label: string;
  readonly name: string;
  readonly table: string;
  readonly expectedSql: string;
  readonly replaceChanged: boolean;
  readonly existing: { readonly tableName: string; readonly sql: string } | undefined;
  readonly onCreate: () => Promise<void>;
  readonly onDrop: () => Promise<void>;
  readonly buckets: {
    readonly created: string[];
    readonly replaced: string[];
    readonly unchanged: string[];
  };
}): Promise<void> => {
  const { existing, label, name, table, expectedSql, replaceChanged, buckets } = params;
  if (!existing) {
    await params.onCreate();
    buckets.created.push(name);
    return;
  }
  if (asciiLower(existing.tableName) !== asciiLower(table)) {
    throw new DdlError(
      'unmanaged_conflict',
      `${label} '${name}' already exists on different table '${existing.tableName}'`,
    );
  }
  if (normalizeSqlOutsideQuotes(existing.sql) === normalizeSqlOutsideQuotes(expectedSql)) {
    buckets.unchanged.push(name);
    return;
  }
  if (!replaceChanged) {
    throw new DdlError(
      'managed_drift',
      `${label} '${name}' drifted from declaration (pass { replaceChanged: true } to replace)`,
    );
  }
  await params.onDrop();
  await params.onCreate();
  buckets.replaced.push(name);
};

const verifySqliteObject = (params: {
  readonly diagnostics: DdlDiagnostic[];
  readonly label: string;
  readonly kind: DdlObjectKind;
  readonly name: string;
  readonly table: string;
  readonly expectedSql: string;
  readonly row: { readonly tableName: string; readonly sql: string } | undefined;
  readonly extraChecks?: () => void;
}): void => {
  const { diagnostics, label, kind, name, table, expectedSql, row } = params;
  if (!row) {
    diagnostics.push({
      code: 'missing',
      kind,
      name,
      table,
      message: `${label} '${name}' is missing on '${table}'`,
    });
    return;
  }
  if (asciiLower(row.tableName) !== asciiLower(table)) {
    diagnostics.push({
      code: 'unmanaged_conflict',
      kind,
      name,
      table,
      message: `${label} '${name}' exists on different table '${row.tableName}'`,
    });
    return;
  }
  params.extraChecks?.();
  if (normalizeSqlOutsideQuotes(row.sql) !== normalizeSqlOutsideQuotes(expectedSql)) {
    diagnostics.push({
      code: 'catalog_drift',
      kind,
      name,
      table,
      message: `${label} '${name}' SQL differs from declaration`,
    });
  }
};

export const syncSqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
  options: SyncOptions = {},
): Promise<SyncResult> => {
  assertNoUnknownKeys(
    'sync options',
    options as Record<string, unknown>,
    BASE_SYNC_OPTION_KEYS,
    'sqlite',
  );
  const replaceChanged = options.replaceChanged ?? false;
  const prune = options.prune ?? false;
  const prefix = managedPrefix(spec.namespace);

  const catalog = await fetchSqliteCatalog(connection);
  const buckets = {
    created: [] as string[],
    replaced: [] as string[],
    unchanged: [] as string[],
  };
  const pruned: string[] = [];

  const indexesByName = new Map(catalog.indexes.map((i) => [i.name, i]));
  const triggersByName = new Map(catalog.triggers.map((t) => [t.name, t]));

  for (const idx of spec.expressionIndexes) {
    const existing = indexesByName.get(idx.objectName);
    if (
      existing &&
      asciiLower(existing.tableName) === asciiLower(idx.table) &&
      !existing.hasExpressions
    ) {
      throw new DdlError(
        'plain_column_index',
        `Existing SQLite index '${idx.objectName}' has no expression key columns`,
      );
    }
    await reconcileSqliteObject({
      label: 'SQLite expression index',
      name: idx.objectName,
      table: idx.table,
      expectedSql: renderSqliteExpressionIndexCreateSql(idx),
      replaceChanged,
      existing,
      onCreate: () => installSqliteExpressionIndex(connection, idx),
      onDrop: () => connection.execute(renderSqliteIndexDropSql(idx.objectName)),
      buckets,
    });
  }

  for (const imm of spec.immutables) {
    for (const op of ['update', 'delete'] as const) {
      const triggerName = op === 'update' ? imm.updateTriggerName : imm.deleteTriggerName;
      const createSql = renderSqliteImmutableTriggerSql(imm, op);
      await reconcileSqliteObject({
        label: 'SQLite trigger',
        name: triggerName,
        table: imm.table,
        expectedSql: createSql,
        replaceChanged,
        existing: triggersByName.get(triggerName),
        onCreate: () => connection.execute(createSql),
        onDrop: () => connection.execute(renderSqliteTriggerDropSql(triggerName)),
        buckets,
      });
    }
  }

  if (prune) {
    const declaredIndexes = new Set(spec.expressionIndexes.map((i) => i.objectName));
    const declaredTriggers = new Set(
      spec.immutables.flatMap((im) => [im.updateTriggerName, im.deleteTriggerName]),
    );
    for (const idx of catalog.indexes) {
      if (idx.name.startsWith(prefix) && !declaredIndexes.has(idx.name)) {
        await connection.execute(renderSqliteIndexDropSql(idx.name));
        pruned.push(idx.name);
      }
    }
    for (const trg of catalog.triggers) {
      if (trg.name.startsWith(prefix) && !declaredTriggers.has(trg.name)) {
        await connection.execute(renderSqliteTriggerDropSql(trg.name));
        pruned.push(trg.name);
      }
    }
  }

  return {
    created: buckets.created,
    replaced: buckets.replaced,
    repaired: [],
    pruned,
    unchanged: buckets.unchanged,
  };
};

export const verifySqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
): Promise<VerifyResult> => {
  const prefix = managedPrefix(spec.namespace);
  const catalog = await fetchSqliteCatalog(connection);
  const diagnostics: DdlDiagnostic[] = [];

  const indexesByName = new Map(catalog.indexes.map((i) => [i.name, i]));
  const triggersByName = new Map(catalog.triggers.map((t) => [t.name, t]));

  for (const idx of spec.expressionIndexes) {
    const row = indexesByName.get(idx.objectName);
    verifySqliteObject({
      diagnostics,
      label: 'SQLite expression index',
      kind: 'expressionIndex',
      name: idx.objectName,
      table: idx.table,
      expectedSql: renderSqliteExpressionIndexCreateSql(idx),
      row,
      extraChecks: () => {
        if (row && !row.hasExpressions) {
          diagnostics.push({
            code: 'plain_column_index',
            kind: 'expressionIndex',
            name: idx.objectName,
            table: idx.table,
            message: `SQLite index '${idx.objectName}' has no expression key columns`,
          });
        }
      },
    });
  }

  for (const imm of spec.immutables) {
    for (const op of ['update', 'delete'] as const) {
      const triggerName = op === 'update' ? imm.updateTriggerName : imm.deleteTriggerName;
      verifySqliteObject({
        diagnostics,
        label: 'SQLite immutable trigger',
        kind: 'immutable',
        name: triggerName,
        table: imm.table,
        expectedSql: renderSqliteImmutableTriggerSql(imm, op),
        row: triggersByName.get(triggerName),
      });
    }
  }

  const declaredIndexes = new Set(spec.expressionIndexes.map((i) => i.objectName));
  const declaredTriggers = new Set(
    spec.immutables.flatMap((im) => [im.updateTriggerName, im.deleteTriggerName]),
  );

  for (const idx of catalog.indexes) {
    if (idx.name.startsWith(prefix) && !declaredIndexes.has(idx.name)) {
      diagnostics.push({
        code: 'orphan',
        kind: 'expressionIndex',
        name: idx.name,
        table: idx.tableName,
        message: `Owned SQLite expression index '${idx.name}' is no longer declared`,
      });
    }
  }
  for (const trg of catalog.triggers) {
    if (trg.name.startsWith(prefix) && !declaredTriggers.has(trg.name)) {
      diagnostics.push({
        code: 'orphan',
        kind: 'immutable',
        name: trg.name,
        table: trg.tableName,
        message: `Owned SQLite immutable trigger '${trg.name}' is no longer declared`,
      });
    }
  }

  return { ok: diagnostics.length === 0, diagnostics };
};

export const dropManagedSqliteDdl = async (
  connection: SqlConnection,
  spec: NormalizedSqliteSpec,
): Promise<readonly string[]> => {
  const prefix = managedPrefix(spec.namespace);
  const catalog = await fetchSqliteCatalog(connection);
  const dropped: string[] = [];

  for (const trg of catalog.triggers) {
    if (!trg.name.startsWith(prefix)) continue;
    await connection.execute(renderSqliteTriggerDropSql(trg.name));
    dropped.push(trg.name);
  }
  for (const idx of catalog.indexes) {
    if (!idx.name.startsWith(prefix)) continue;
    await connection.execute(renderSqliteIndexDropSql(idx.name));
    dropped.push(idx.name);
  }
  return dropped;
};
