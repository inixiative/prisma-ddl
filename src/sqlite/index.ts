import {
  type DdlMigrationChange,
  type MigrationChangeDialect,
  migrationChangeSince,
  replayMigrationChanges,
} from '../migrationChanges';
import { extractRebuiltSqliteTables, spliceDdlIntoSql } from '../prismaMigrations';
import { makeVerifyOrThrow, previousSpecOf, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import { type NormalizedSqliteSpec, normalizeSqliteInput } from './normalize';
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
    rebuiltTables,
  });
};

// SQLite manages only indexes under separate names, so no name is shared.
const sqliteMigrationChanges: MigrationChangeDialect<SqliteDdlDefinition> = {
  define: (definition) => defineDdl(definition),
  fieldsSharingName: () => [],
};

/** Declare SQLite DDL objects managed alongside Prisma (`expressionIndexes`). */
export const defineDdl = (input: SqliteDdlDefinition): SqliteDdlHandle => {
  const spec = normalizeSqliteInput(input);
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
    definition: structuredClone(input),
    sync: (connection, options) => syncSqliteDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedSqliteDdl(connection, spec),
    migrationSqlParts,
    composeMigrationSql,
    migrationChangeSince: (previous) =>
      migrationChangeSince(previous, input, sqliteMigrationChanges),
    replayMigrationChanges: (changes: readonly DdlMigrationChange[]) =>
      replayMigrationChanges(changes, sqliteMigrationChanges),
  });
};
