import { spliceDdlIntoSql } from '../prismaMigrations';
import { makeSpecRegistry, makeVerifyOrThrow, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import { type NormalizedMysqlSpec, normalizeMysqlInput } from './normalize';
import {
  renderMysqlCheckAddSql,
  renderMysqlCheckDropSql,
  renderMysqlExpressionIndexCreateSql,
  renderMysqlImmutableTriggerSql,
  renderMysqlIndexDropSql,
  renderMysqlTriggerDropSql,
} from './render';
import { dropManagedMysqlDdl, syncMysqlDdl } from './sync';
import type { MysqlDdlHandle, MysqlDdlInput } from './types';
import { verifyMysqlDdl } from './verify';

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
  MysqlDdlHandle,
  MysqlDdlInput,
  MysqlExpressionIndex,
  MysqlImmutableException,
  MysqlImmutableOperation,
  MysqlImmutablePolicy,
  MysqlTableDdl,
} from './types';

const MYSQL_SPECS = makeSpecRegistry<MysqlDdlHandle, NormalizedMysqlSpec>('mysql');

const renderMysqlDelta = (
  spec: NormalizedMysqlSpec,
  previous: NormalizedMysqlSpec | null,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  const checks = renderSpecDelta({
    current: spec.checks,
    previous: previous?.checks ?? null,
    keyOf: (c) => `${c.table.toLowerCase()}:${c.objectName}`,
    digestOf: (c) => c.specDigest,
    renderDrop: (c) => [renderMysqlCheckDropSql(c.table, c.objectName, spec.schema)],
    renderCreate: (c) => [renderMysqlCheckAddSql(c, spec.schema)],
  });
  const indexes = renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => `${i.table.toLowerCase()}:${i.objectName}`,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => [renderMysqlIndexDropSql(i.table, i.objectName, spec.schema)],
    renderCreate: (i) => [renderMysqlExpressionIndexCreateSql(spec.namespace, i, spec.schema)],
  });
  const immutables = renderSpecDelta({
    current: spec.immutables,
    previous: previous?.immutables ?? null,
    keyOf: (im) => im.table.toLowerCase(),
    digestOf: (im) => im.specDigest,
    renderDrop: (im) => [
      renderMysqlTriggerDropSql(im.updateTriggerName, spec.schema),
      renderMysqlTriggerDropSql(im.deleteTriggerName, spec.schema),
    ],
    renderCreate: (im) => [
      renderMysqlImmutableTriggerSql(spec.namespace, im, 'update', spec.schema),
      renderMysqlImmutableTriggerSql(spec.namespace, im, 'delete', spec.schema),
    ],
  });

  return {
    drops: [...immutables.drops, ...indexes.drops, ...checks.drops],
    creates: [...checks.creates, ...indexes.creates, ...immutables.creates],
  };
};

/** Declare MySQL 8 DDL objects managed alongside Prisma (`checkConstraints`, `expressionIndexes`, `immutable`). */
export const defineDdl = (input: MysqlDdlInput): MysqlDdlHandle => {
  const spec = normalizeMysqlInput(input);
  const verify = (connection: Parameters<MysqlDdlHandle['verify']>[0]) =>
    verifyMysqlDdl(connection, spec);

  const migrationSqlParts = (previous: MysqlDdlHandle | null): MigrationSqlParts => {
    const prevSpec = MYSQL_SPECS.resolvePrevious(previous, spec);
    const delta = renderMysqlDelta(spec, prevSpec);
    return {
      before: delta.drops.join('\n\n'),
      after: delta.creates.join('\n\n'),
    };
  };

  const composeMigrationSql = (
    previous: MysqlDdlHandle | null,
    prismaMigrationSql = '',
  ): string => {
    const parts = migrationSqlParts(previous);
    return spliceDdlIntoSql(prismaMigrationSql, parts.before, parts.after);
  };

  const handle: MysqlDdlHandle = Object.freeze({
    dialect: 'mysql',
    namespace: spec.namespace,
    schema: spec.schema,
    sync: (connection, options) => syncMysqlDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedMysqlDdl(connection, spec),
    migrationSqlParts,
    composeMigrationSql,
  });

  MYSQL_SPECS.register(handle, spec);
  return handle;
};
