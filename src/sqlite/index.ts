import { declarationUsesColumn } from '../declarationUsesColumn';
import { copyPlainDefinition } from '../definitionCopy';
import { type MigrationChangeDialect, makeMigrationChangeMethods } from '../migrationChanges';
import { managedObjectName } from '../naming';
import {
  extractRebuiltSqliteTables,
  extractTableChanges,
  spliceDdlIntoSql,
} from '../prismaMigrations';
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
  isRebuilt?: (index: NormalizedSqliteSpec['expressionIndexes'][number]) => boolean,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  return renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => i.objectName,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => renderSqliteIndexDropSql(i.objectName),
    renderCreate: (i) => [renderSqliteExpressionIndexCreateSql(i)],
    isRebuilt: (i) => isRebuilt?.(i) ?? false,
  });
};

/**
 * The tables whose indexes a SQLite migration's SQL removed, ASCII-folded: one Prisma rebuilt, and one
 * dropped after being renamed away (a rebuild written by hand), by the name it had before.
 */
const sqliteClearedTables = (sql: string, dropped: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([...extractRebuiltSqliteTables(sql), ...[...dropped].map(asciiLower)]);

const sqliteMigrationChanges: MigrationChangeDialect<SqliteDdlDefinition> = {
  define: (definition) => defineDdl(definition),
  fields: SQLITE_TABLE_KEYS,
  objectNameOf: (namespace, table, key) =>
    managedObjectName(namespace, table, key, SQLITE_MAX_IDENTIFIER_BYTES),
  claimsOf: sqliteNameClaimsOf,
  tableKeyOf: asciiLower,
  // A renamed SQLite table keeps its indexes, and SQLite drops an index by name alone. A renamed
  // column takes its indexes along: SQLite rewrites their expressions to the new name.
  tableChangesOf: (sql) => {
    const { dropped, droppedColumns } = extractTableChanges(sql, 'sqlite', 'main');
    return { dropped: sqliteClearedTables(sql, dropped), renamed: new Set(), droppedColumns };
  },
  recreatesAfterPrismaDrops: true,
  usesColumn: (_field, declaration, column) => declarationUsesColumn(declaration, column, 'sqlite'),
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
    const { dropped, droppedColumns } = extractTableChanges(prismaMigrationSql, 'sqlite', 'main');
    const rebuiltTables = sqliteClearedTables(prismaMigrationSql, dropped);
    const droppedColumnsOf = (table: string) =>
      [...droppedColumns].flatMap(([name, columns]) =>
        asciiLower(name) === asciiLower(table) ? [...columns] : [],
      );
    const delta = renderSqliteDelta(
      spec,
      prevSpec,
      (index) =>
        rebuiltTables.has(asciiLower(index.table)) ||
        droppedColumnsOf(index.table).some((column) =>
          declarationUsesColumn(
            definition.tables?.[index.table]?.expressionIndexes?.[index.key],
            column,
            'sqlite',
          ),
        ),
    );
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
