import { DdlError } from '../errors';
import { assertNoUnknownKeys } from '../naming';
import {
  BASE_SYNC_OPTION_KEYS,
  POSTGRES_ONLY_SYNC_OPTION_KEYS,
  parseOwnedMarker,
} from '../reconcile';
import type { SqlConnection, SyncOptions, SyncResult } from '../types';
import {
  fetchMysqlCatalog,
  fetchMysqlIndexHasExpressions,
  makeMysqlLookup,
  matchesMysqlCheck,
  mysqlIndexDrift,
  orphanedMysqlObjects,
} from './inspect';
import type { NormalizedMysqlExpressionIndex, NormalizedMysqlSpec } from './normalize';
import {
  renderMysqlCheckAddSql,
  renderMysqlCheckDropSql,
  renderMysqlExpressionIndexCreateSql,
  renderMysqlIndexDropSql,
  renderMysqlKeyParts,
} from './render';

const MYSQL_ER_FUNCTIONAL_INDEX_ON_FIELD = 3762;

const installMysqlExpressionIndex = async (
  connection: SqlConnection,
  schema: string,
  idx: NormalizedMysqlExpressionIndex,
): Promise<void> => {
  try {
    await connection.execute(renderMysqlExpressionIndexCreateSql(idx, schema));
  } catch (error) {
    const errObj = error as { errno?: number; code?: string } | null;
    const msg = error instanceof Error ? error.message : String(error);
    if (
      errObj?.errno === MYSQL_ER_FUNCTIONAL_INDEX_ON_FIELD ||
      errObj?.code === 'ER_FUNCTIONAL_INDEX_ON_FIELD' ||
      msg.includes('Functional index on a column is not supported')
    ) {
      throw new DdlError(
        'plainColumnIndex',
        `Expression index '${idx.table}.${idx.key}' (${renderMysqlKeyParts(idx.keyParts)}) targets a plain column in MySQL. Declare plain-column indexes in schema.prisma.`,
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
      'plainColumnIndex',
      `Expression index '${idx.table}.${idx.key}' (${renderMysqlKeyParts(idx.keyParts)}) folded to a plain-column index in MySQL (STATISTICS.EXPRESSION IS NULL). Declare plain-column indexes in schema.prisma.`,
    );
  }
};

const dropOrphanedMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<readonly string[]> => {
  const catalog = await fetchMysqlCatalog(connection, spec);
  const { checks, indexes } = orphanedMysqlObjects(catalog, spec);
  for (const i of indexes)
    await connection.execute(renderMysqlIndexDropSql(i.tableName, i.name, catalog.schema));
  for (const c of checks)
    await connection.execute(renderMysqlCheckDropSql(c.tableName, c.name, catalog.schema));
  return [...indexes, ...checks].map((row) => row.name);
};

export const syncMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
  options: SyncOptions = {},
): Promise<SyncResult> => {
  assertNoUnknownKeys(
    'sync options',
    options,
    BASE_SYNC_OPTION_KEYS,
    'mysql',
    POSTGRES_ONLY_SYNC_OPTION_KEYS,
  );
  const replaceChanged = options.replaceChanged ?? false;

  // why: check names are unique per database, so a check that moved table needs the old one gone.
  const pruned = options.prune ? await dropOrphanedMysqlDdl(connection, spec) : [];
  const catalog = await fetchMysqlCatalog(connection, spec);
  const lookup = makeMysqlLookup(catalog, spec);
  const schema = catalog.schema;

  const created: string[] = [];
  const replaced: string[] = [];
  const repaired: string[] = [];
  const unchanged: string[] = [];

  for (const check of spec.checks) {
    const { row: existing, heldBy } = lookup.check(check);
    if (heldBy === 'orphan') {
      throw new DdlError(
        'managedDrift',
        `Check constraint '${check.objectName}' on '${check.table}': a check that is no longer declared still has that name (pass { prune: true } to drop it)`,
      );
    }
    if (heldBy === 'unowned') {
      throw new DdlError(
        'unmanagedConflict',
        `Check constraint '${check.objectName}' on '${check.table}': a check this namespace does not own has that name`,
      );
    }
    if (!existing) {
      await connection.execute(renderMysqlCheckAddSql(check, schema));
      created.push(check.objectName);
      continue;
    }
    const matches = matchesMysqlCheck(existing, check);
    if (matches && existing.enforced) {
      unchanged.push(check.objectName);
      continue;
    }
    if (matches) {
      await connection.execute(renderMysqlCheckDropSql(check.table, check.objectName, schema));
      await connection.execute(renderMysqlCheckAddSql(check, schema));
      repaired.push(check.objectName);
      continue;
    }
    if (!replaceChanged) {
      throw new DdlError(
        'managedDrift',
        `Check constraint '${check.objectName}' on '${check.table}' drifted from declaration (pass { replaceChanged: true } to replace)`,
      );
    }
    await connection.execute(renderMysqlCheckDropSql(check.table, check.objectName, schema));
    await connection.execute(renderMysqlCheckAddSql(check, schema));
    replaced.push(check.objectName);
  }

  for (const idx of spec.expressionIndexes) {
    const existing = lookup.index(idx);
    if (!existing) {
      await installMysqlExpressionIndex(connection, schema, idx);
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
        'unmanagedConflict',
        `Index '${idx.objectName}' on '${idx.table}' already exists without prisma-ddl ownership`,
      );
    }
    if (!mysqlIndexDrift(marker, existing, idx)) {
      unchanged.push(idx.objectName);
      continue;
    }
    if (!replaceChanged) {
      throw new DdlError(
        'managedDrift',
        `Expression index '${idx.objectName}' on '${idx.table}' drifted from declaration (pass { replaceChanged: true } to replace)`,
      );
    }
    await connection.execute(renderMysqlIndexDropSql(idx.table, idx.objectName, schema));
    await installMysqlExpressionIndex(connection, schema, idx);
    replaced.push(idx.objectName);
  }

  return { created, replaced, repaired, pruned, unchanged };
};

export const dropManagedMysqlDdl = (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<readonly string[]> =>
  dropOrphanedMysqlDdl(connection, { ...spec, checks: [], expressionIndexes: [] });
