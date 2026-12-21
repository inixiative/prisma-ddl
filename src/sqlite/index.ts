import { copyPlainDefinition } from '../definitionCopy';
import { type MigrationChangeDialect, makeMigrationChangeMethods } from '../migrationChanges';
import { managedObjectName } from '../naming';
import { extractRebuiltSqliteTables, spliceDdlIntoSql } from '../prismaMigrations';
import { asciiLower, makeVerifyOrThrow, previousSpecOf, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import {
  type NormalizedSqliteSpec,
  normalizeSqliteInput,
  SQLITE_MAX_IDENTIFIER_BYTES,
  SQLITE_TABLE_KEYS,
  sqliteNameClaimsOf,
} from './normalize';
import { dropManagedSqliteDdl, syncSqliteDdl, verifySqliteDdl } from './reconcile';
import { renderSqliteExpressionIndexCreateSql, renderSqliteIndexDropSql } from './render';
import type { SqliteDdlDefinition, SqliteDdlHandle } from './types';

export { DdlError, type DdlErrorCode } from '../errors';
export type {
  DdlMigrationChange,
  DdlMigrationChangeObject,
  DdlMigrationChangePath,
} from '../migrationChanges';
export type {
  DdlDiagnostic,
  DdlDiagnosticCode,
  DdlObjectKind,
  MigrationSqlParts,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';
export type {
  SqliteDdlDefinition,
  SqliteDdlHandle,
  SqliteExpressionIndex,
  SqliteTableDdl,
} from './types';

const renderSqliteDelta = (
  spec: NormalizedSqliteSpec,
  previous: NormalizedSqliteSpec | null,
  rebuiltTables?: ReadonlySet<string>,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  return renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => i.objectName,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => renderSqliteIndexDropSql(i.objectName),
    renderCreate: (i) => [renderSqliteExpressionIndexCreateSql(i)],
    isRebuilt: (i) => rebuiltTables?.has(asciiLower(i.table)) ?? false,
  });
};

const sqliteMigrationChanges: MigrationChangeDialect<SqliteDdlDefinition> = {
  define: (definition) => defineDdl(definition),
  fields: SQLITE_TABLE_KEYS,
  objectNameOf: (namespace, table, key) =>
    managedObjectName(namespace, table, key, SQLITE_MAX_IDENTIFIER_BYTES),
  claimsOf: sqliteNameClaimsOf,
  tableKeyOf: asciiLower,
  // A renamed SQLite table keeps its indexes, and SQLite drops an index by name alone.
  tableChangesOf: (sql) => ({
    dropped: extractRebuiltSqliteTables(sql),
    renamed: new Set(),
    droppedColumns: new Map(),
  }),
  recreatesAfterPrismaDrops: true,
  // SQLite rebuilds a table instead of dropping a column, so no change records a dropped column.
  usesColumn: () => false,
};

/** Declare SQLite DDL objects managed alongside Prisma (`expressionIndexes`). */
export const defineDdl = (input: SqliteDdlDefinition): SqliteDdlHandle => {
  const definition = copyPlainDefinition(input, normalizeSqliteInput);
  const spec = normalizeSqliteInput(definition);
  const migrationChanges = makeMigrationChangeMethods(
    definition,
    spec,
    normalizeSqliteInput,
    sqliteMigrationChanges,
  );
  const verify = (connection: Parameters<SqliteDdlHandle['verify']>[0]) =>
    verifySqliteDdl(connection, spec);

  const migrationSqlParts = (previous: SqliteDdlDefinition | null): MigrationSqlParts => {
    const prevSpec = previousSpecOf(previous, spec, normalizeSqliteInput);
    const delta = renderSqliteDelta(spec, prevSpec);
    return {
      before: delta.drops.join('\n\n'),
      after: delta.creates.join('\n\n'),
    };
  };

  const composeMigrationSql = (
    previous: SqliteDdlDefinition | null,
    prismaMigrationSql = '',
  ): string => {
    const prevSpec = previousSpecOf(previous, spec, normalizeSqliteInput);
    const rebuiltTables = extractRebuiltSqliteTables(prismaMigrationSql);
    const delta = renderSqliteDelta(spec, prevSpec, rebuiltTables);
    return spliceDdlIntoSql(
      prismaMigrationSql,
      delta.drops.join('\n\n'),
      delta.creates.join('\n\n'),
    );
  };

  return Object.freeze({
    dialect: 'sqlite',
    namespace: spec.namespace,
    definition: structuredClone(definition),
    sync: (connection, options) => syncSqliteDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedSqliteDdl(connection, spec),
    migrationSqlParts,
    composeMigrationSql,
    migrationChangeSince: migrationChanges.migrationChangeSince,
    replayMigrationChanges: migrationChanges.replayMigrationChanges,
  });
};
