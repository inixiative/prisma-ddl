import { DdlError } from '../errors';
import { assertNoUnknownKeys, managedPrefix } from '../naming';
import { BASE_SYNC_OPTION_KEYS, parseOwnedMarker } from '../reconcile';
import { normalizeSqlOutsideQuotes } from '../sqlLex';
import type { SqlConnection, SyncOptions, SyncResult } from '../types';
import {
  declaredMysqlObjects,
  fetchMysqlCatalog,
  fetchMysqlIndexHasExpressions,
  indexMysqlCatalog,
  type MysqlIndexRow,
  type MysqlTriggerRow,
} from './inspect';
import type {
  NormalizedMysqlExpressionIndex,
  NormalizedMysqlImmutable,
  NormalizedMysqlSpec,
} from './normalize';
import {
  extractMysqlTriggerMarker,
  normalizeMysqlClause,
  renderMysqlCheckAddSql,
  renderMysqlCheckDropSql,
  renderMysqlExpressionIndexCreateSql,
  renderMysqlImmutableTriggerBody,
  renderMysqlImmutableTriggerSql,
  renderMysqlIndexDropSql,
  renderMysqlTriggerDropSql,
} from './render';

const MYSQL_ER_FUNCTIONAL_INDEX_ON_FIELD = 3762;

export const isOwnedMysqlTrigger = (row: MysqlTriggerRow, namespace: string): boolean => {
  const embedded = extractMysqlTriggerMarker(row.statement);
  return parseOwnedMarker(row.name, embedded, namespace, 'immutable') !== undefined;
};

export const compareMysqlTrigger = (
  row: MysqlTriggerRow,
  namespace: string,
  imm: NormalizedMysqlImmutable,
  op: 'update' | 'delete',
): { readonly tableMatches: boolean; readonly owned: boolean; readonly matches: boolean } => {
  const tableMatches = row.tableName.toLowerCase() === imm.table.toLowerCase();
  const owned = isOwnedMysqlTrigger(row, namespace);
  const expectedBody = renderMysqlImmutableTriggerBody(namespace, imm, op);
  const matches =
    tableMatches &&
    owned &&
    row.timing.toUpperCase() === 'BEFORE' &&
    row.event.toUpperCase() === op.toUpperCase() &&
    normalizeSqlOutsideQuotes(row.statement, { backslashEscapes: true }) ===
      normalizeSqlOutsideQuotes(expectedBody, { backslashEscapes: true });
  return { tableMatches, owned, matches };
};

export const matchesMysqlIndexKeyParts = (
  row: MysqlIndexRow,
  idx: NormalizedMysqlExpressionIndex,
): boolean => {
  if (row.keyParts.length !== 1) return false;
  const part = row.keyParts[0];
  if (part?.kind !== 'expression') return false;
  return normalizeMysqlClause(part.value) === normalizeMysqlClause(idx.expression);
};

const installMysqlExpressionIndex = async (
  connection: SqlConnection,
  namespace: string,
  schema: string,
  idx: NormalizedMysqlExpressionIndex,
): Promise<void> => {
  try {
    await connection.execute(renderMysqlExpressionIndexCreateSql(namespace, idx, schema));
  } catch (error) {
    const errObj = error as { errno?: number; code?: string } | null;
    const msg = error instanceof Error ? error.message : String(error);
    if (
      errObj?.errno === MYSQL_ER_FUNCTIONAL_INDEX_ON_FIELD ||
      errObj?.code === 'ER_FUNCTIONAL_INDEX_ON_FIELD' ||
      msg.includes('Functional index on a column is not supported')
    ) {
      throw new DdlError(
        'plain_column_index',
        `Expression index '${idx.table}.${idx.key}' (${idx.expression}) targets a plain column in MySQL. Declare plain-column indexes in schema.prisma.`,
      );
    }
    throw error;
  }

  const hasExpressions = await fetchMysqlIndexHasExpressions(
    connection,
    schema,
    idx.table,
    idx.objectName,
  );
  if (!hasExpressions) {
    await connection.execute(renderMysqlIndexDropSql(idx.table, idx.objectName, schema));
    throw new DdlError(
      'plain_column_index',
      `Expression index '${idx.table}.${idx.key}' (${idx.expression}) folded to a plain-column index in MySQL (STATISTICS.EXPRESSION IS NULL). Declare plain-column indexes in schema.prisma.`,
    );
  }
};

export const syncMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
  options: SyncOptions = {},
): Promise<SyncResult> => {
  assertNoUnknownKeys(
    'sync options',
    options as Record<string, unknown>,
    BASE_SYNC_OPTION_KEYS,
    'mysql',
  );
  const replaceChanged = options.replaceChanged ?? false;
  const prune = options.prune ?? false;
  const prefix = managedPrefix(spec.namespace);

  const catalog = await fetchMysqlCatalog(connection, {
    explicitSchema: spec.schema,
    needsChecks: spec.checks.length > 0,
    needsExpressionIndexes: spec.expressionIndexes.length > 0,
  });
  const indexed = indexMysqlCatalog(catalog);
  const schema = catalog.schema;

  const created: string[] = [];
  const replaced: string[] = [];
  const repaired: string[] = [];
  const pruned: string[] = [];
  const unchanged: string[] = [];

  for (const check of spec.checks) {
    const existing = indexed.checks.entry(check.table, check.objectName);
    if (!existing) {
      await connection.execute(renderMysqlCheckAddSql(check, schema));
      created.push(check.objectName);
      continue;
    }
    const clauseMatches =
      normalizeMysqlClause(existing.clause) === normalizeMysqlClause(check.expression);
    if (!existing.enforced && clauseMatches) {
      await connection.execute(renderMysqlCheckDropSql(check.table, check.objectName, schema));
      await connection.execute(renderMysqlCheckAddSql(check, schema));
      repaired.push(check.objectName);
      continue;
    }
    if (clauseMatches) {
      unchanged.push(check.objectName);
      continue;
    }
    if (!replaceChanged) {
      throw new DdlError(
        'managed_drift',
        `Check constraint '${check.objectName}' on '${check.table}' drifted from declaration (pass { replaceChanged: true } to replace)`,
      );
    }
    await connection.execute(renderMysqlCheckDropSql(check.table, check.objectName, schema));
    await connection.execute(renderMysqlCheckAddSql(check, schema));
    replaced.push(check.objectName);
  }

  for (const idx of spec.expressionIndexes) {
    const existing = indexed.indexes.entry(idx.table, idx.objectName);
    if (!existing) {
      await installMysqlExpressionIndex(connection, spec.namespace, schema, idx);
      created.push(idx.objectName);
      continue;
    }
    const marker = parseOwnedMarker(
      existing.name,
      existing.comment,
      spec.namespace,
      'expressionIndex',
    );
    if (!marker) {
      throw new DdlError(
        'unmanaged_conflict',
        `Index '${idx.objectName}' on '${idx.table}' already exists without prisma-ddl ownership`,
      );
    }
    if (!existing.hasExpressions) {
      throw new DdlError(
        'plain_column_index',
        `Existing index '${idx.objectName}' has no functional expression in MySQL`,
      );
    }
    if (
      marker.specDigest === idx.specDigest &&
      existing.isUnique === idx.unique &&
      matchesMysqlIndexKeyParts(existing, idx)
    ) {
      unchanged.push(idx.objectName);
      continue;
    }
    if (!replaceChanged) {
      throw new DdlError(
        'managed_drift',
        `Expression index '${idx.objectName}' on '${idx.table}' drifted from declaration (pass { replaceChanged: true } to replace)`,
      );
    }
    await connection.execute(renderMysqlIndexDropSql(idx.table, idx.objectName, schema));
    await installMysqlExpressionIndex(connection, spec.namespace, schema, idx);
    replaced.push(idx.objectName);
  }

  for (const imm of spec.immutables) {
    for (const op of ['update', 'delete'] as const) {
      const triggerName = op === 'update' ? imm.updateTriggerName : imm.deleteTriggerName;
      const existing = indexed.triggers.get(triggerName);
      if (!existing) {
        await connection.execute(renderMysqlImmutableTriggerSql(spec.namespace, imm, op, schema));
        created.push(triggerName);
        continue;
      }
      const triggerMatch = compareMysqlTrigger(existing, spec.namespace, imm, op);
      if (!triggerMatch.tableMatches || !triggerMatch.owned) {
        throw new DdlError(
          'unmanaged_conflict',
          `Trigger '${triggerName}' exists on '${existing.tableName}' without matching prisma-ddl ownership`,
        );
      }
      if (triggerMatch.matches) {
        unchanged.push(triggerName);
        continue;
      }
      if (!replaceChanged) {
        throw new DdlError(
          'managed_drift',
          `Immutable trigger '${triggerName}' on '${imm.table}' drifted from declaration (pass { replaceChanged: true } to replace)`,
        );
      }
      await connection.execute(renderMysqlTriggerDropSql(triggerName, schema));
      await connection.execute(renderMysqlImmutableTriggerSql(spec.namespace, imm, op, schema));
      replaced.push(triggerName);
    }
  }

  if (prune) {
    const declared = declaredMysqlObjects(spec);
    for (const c of catalog.checks) {
      if (!c.name.startsWith(prefix)) continue;
      if (!declared.checks.has(c.tableName, c.name)) {
        await connection.execute(renderMysqlCheckDropSql(c.tableName, c.name, schema));
        pruned.push(c.name);
      }
    }
    for (const idx of catalog.indexes) {
      if (!parseOwnedMarker(idx.name, idx.comment, spec.namespace, 'expressionIndex')) continue;
      if (!declared.indexes.has(idx.tableName, idx.name)) {
        await connection.execute(renderMysqlIndexDropSql(idx.tableName, idx.name, schema));
        pruned.push(idx.name);
      }
    }
    for (const trg of catalog.triggers) {
      if (!isOwnedMysqlTrigger(trg, spec.namespace)) continue;
      if (!declared.triggers.has(trg.name)) {
        await connection.execute(renderMysqlTriggerDropSql(trg.name, schema));
        pruned.push(trg.name);
      }
    }
  }

  return { created, replaced, repaired, pruned, unchanged };
};

export const dropManagedMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<readonly string[]> => {
  const prefix = managedPrefix(spec.namespace);
  const catalog = await fetchMysqlCatalog(connection, {
    explicitSchema: spec.schema,
    needsChecks: false,
    needsExpressionIndexes: false,
  });
  const schema = catalog.schema;
  const dropped: string[] = [];

  for (const trg of catalog.triggers) {
    if (!isOwnedMysqlTrigger(trg, spec.namespace)) continue;
    await connection.execute(renderMysqlTriggerDropSql(trg.name, schema));
    dropped.push(trg.name);
  }
  for (const idx of catalog.indexes) {
    if (!parseOwnedMarker(idx.name, idx.comment, spec.namespace, 'expressionIndex')) continue;
    await connection.execute(renderMysqlIndexDropSql(idx.tableName, idx.name, schema));
    dropped.push(idx.name);
  }
  for (const c of catalog.checks) {
    if (!c.name.startsWith(prefix)) continue;
    await connection.execute(renderMysqlCheckDropSql(c.tableName, c.name, schema));
    dropped.push(c.name);
  }
  return dropped;
};
