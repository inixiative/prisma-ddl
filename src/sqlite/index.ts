import { extractRebuiltSqliteTables, spliceDdlIntoSql } from '../prismaMigrations';
import { makeSpecRegistry, makeVerifyOrThrow, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import { type NormalizedSqliteSpec, normalizeSqliteInput } from './normalize';
import { dropManagedSqliteDdl, syncSqliteDdl, verifySqliteDdl } from './reconcile';
import {
  renderSqliteExpressionIndexCreateSql,
  renderSqliteImmutableTriggerSql,
  renderSqliteIndexDropSql,
  renderSqliteTriggerDropSql,
} from './render';
import type { SqliteDdlHandle, SqliteDdlInput } from './types';

export { DdlError, type DdlErrorCode } from '../errors';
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
  SqliteDdlHandle,
  SqliteDdlInput,
  SqliteExpressionIndex,
  SqliteTableDdl,
} from './types';

const SQLITE_SPECS = makeSpecRegistry<SqliteDdlHandle, NormalizedSqliteSpec>('sqlite');

const renderSqliteDelta = (
  spec: NormalizedSqliteSpec,
  previous: NormalizedSqliteSpec | null,
  rebuiltTables?: ReadonlySet<string>,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  const indexes = renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => i.objectName,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => [renderSqliteIndexDropSql(i.objectName)],
    renderCreate: (i) => [renderSqliteExpressionIndexCreateSql(i)],
    rebuiltTables,
    asciiCaseInsensitiveRebuiltTables: true,
  });
  const immutables = renderSpecDelta({
    current: spec.immutables,
    previous: previous?.immutables ?? null,
    keyOf: (im) => im.table,
    digestOf: (im) => im.table,
    renderDrop: (im) => [
      renderSqliteTriggerDropSql(im.updateTriggerName),
      renderSqliteTriggerDropSql(im.deleteTriggerName),
    ],
    renderCreate: (im) => [
      renderSqliteImmutableTriggerSql(im, 'update'),
      renderSqliteImmutableTriggerSql(im, 'delete'),
    ],
    rebuiltTables,
    asciiCaseInsensitiveRebuiltTables: true,
  });
  return {
    drops: [...immutables.drops, ...indexes.drops],
    creates: [...indexes.creates, ...immutables.creates],
  };
};

/** Declare SQLite DDL objects managed alongside Prisma (`expressionIndexes`, `immutable`). */
export const defineDdl = (input: SqliteDdlInput): SqliteDdlHandle => {
  const spec = normalizeSqliteInput(input);
  const verify = (connection: Parameters<SqliteDdlHandle['verify']>[0]) =>
    verifySqliteDdl(connection, spec);

  const migrationSqlParts = (previous: SqliteDdlHandle | null): MigrationSqlParts => {
    const prevSpec = SQLITE_SPECS.resolvePrevious(previous, spec);
    const delta = renderSqliteDelta(spec, prevSpec);
    return {
      before: delta.drops.join('\n\n'),
      after: delta.creates.join('\n\n'),
    };
  };

  const composeMigrationSql = (
    previous: SqliteDdlHandle | null,
    prismaMigrationSql = '',
  ): string => {
    const prevSpec = SQLITE_SPECS.resolvePrevious(previous, spec);
    const rebuiltTables = extractRebuiltSqliteTables(prismaMigrationSql);
    const delta = renderSqliteDelta(spec, prevSpec, rebuiltTables);
    return spliceDdlIntoSql(
      prismaMigrationSql,
      delta.drops.join('\n\n'),
      delta.creates.join('\n\n'),
    );
  };

  const handle: SqliteDdlHandle = Object.freeze({
    dialect: 'sqlite',
    namespace: spec.namespace,
    sync: (connection, options) => syncSqliteDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedSqliteDdl(connection, spec),
    migrationSqlParts,
    composeMigrationSql,
  });

  SQLITE_SPECS.register(handle, spec);
  return handle;
};
