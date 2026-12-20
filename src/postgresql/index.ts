import { ddlConfig } from '../config';
import { assertNoUnknownKeys, managedPrefix } from '../naming';
import { prepareConcurrentMigrationSql, spliceDdlIntoSql } from '../prismaMigrations';
import { makeSpecRegistry, makeVerifyOrThrow, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import { prebuildPostgresConcurrentPrismaIndexes } from './concurrent';
import { type NormalizedPostgresSpec, normalizePostgresInput } from './normalize';
import {
  renderPostgresCheckAddSql,
  renderPostgresConstraintDropSql,
  renderPostgresConstraintMarkerBlock,
  renderPostgresExclusionAddSql,
  renderPostgresExpressionIndexCreateSql,
  renderPostgresExtensionSql,
  renderPostgresFunctionDropSql,
  renderPostgresImmutableInstallBlock,
  renderPostgresIndexDropSql,
  renderPostgresIndexMarkerBlock,
  renderPostgresTriggerDropSql,
} from './render';
import { dropManagedPostgresDdl, ensurePostgresExtensions, syncPostgresDdl } from './sync';
import type { PostgresComposeMigrationOptions, PostgresDdlHandle, PostgresDdlInput } from './types';
import { verifyPostgresDdl } from './verify';

export {
  configureDdl,
  ddlConfig,
  type PostgresExecutionConfig,
  resetDdlConfig,
  withDdlConfig,
} from '../config';
export { DdlError, type DdlErrorCode } from '../errors';
export { prepareConcurrentMigrationSql } from '../prismaMigrations';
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
  PostgresComposeMigrationOptions,
  PostgresDdlHandle,
  PostgresDdlInput,
  PostgresExclusionConstraint,
  PostgresExpressionIndex,
  PostgresImmutableException,
  PostgresImmutableOperation,
  PostgresImmutablePolicy,
  PostgresIndexMethod,
  PostgresSyncOptions,
  PostgresTableDdl,
  PrebuildConcurrentResult,
} from './types';

const POSTGRES_SPECS = makeSpecRegistry<PostgresDdlHandle, NormalizedPostgresSpec>('postgresql');
const POSTGRES_COMPOSE_OPTION_KEYS = new Set(['concurrentIndexes']);

const renderPostgresDelta = (
  spec: NormalizedPostgresSpec,
  previous: NormalizedPostgresSpec | null,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  const checks = renderSpecDelta({
    current: spec.checks,
    previous: previous?.checks ?? null,
    keyOf: (c) => `${c.table}:${c.objectName}`,
    digestOf: (c) => c.specDigest,
    renderDrop: (c) => [renderPostgresConstraintDropSql(spec.schema, c.table, c.objectName)],
    renderCreate: (c) => [
      renderPostgresCheckAddSql(spec.schema, c, false),
      renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, c),
    ],
  });
  const indexes = renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => i.objectName,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => [renderPostgresIndexDropSql(spec.schema, i.objectName, false)],
    renderCreate: (i) => [
      renderPostgresExpressionIndexCreateSql(spec.schema, i, false),
      renderPostgresIndexMarkerBlock(spec.namespace, spec.schema, i),
    ],
  });
  const exclusions = renderSpecDelta({
    current: spec.exclusions,
    previous: previous?.exclusions ?? null,
    keyOf: (e) => `${e.table}:${e.objectName}`,
    digestOf: (e) => e.specDigest,
    renderDrop: (e) => [renderPostgresConstraintDropSql(spec.schema, e.table, e.objectName)],
    renderCreate: (e) => [
      renderPostgresExclusionAddSql(spec.schema, e),
      renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, e),
    ],
  });
  const immutables = renderSpecDelta({
    current: spec.immutables,
    previous: previous?.immutables ?? null,
    keyOf: (im) => `${im.table}:${im.triggerName}`,
    digestOf: (im) => im.specDigest,
    renderDrop: (im) => [
      renderPostgresTriggerDropSql(spec.schema, im.table, im.triggerName),
      renderPostgresFunctionDropSql(spec.namespace, spec.schema, im.functionName),
    ],
    // Replace changed immutable policies atomically inside one DO block (no unprotected window between before/after).
    atomicReplace: true,
    renderCreate: (im, isReplacement) => [
      renderPostgresImmutableInstallBlock(spec.namespace, spec.schema, im, {
        dropExistingTrigger: isReplacement,
      }),
    ],
  });

  return {
    drops: [...immutables.drops, ...indexes.drops, ...exclusions.drops, ...checks.drops],
    creates: [...checks.creates, ...indexes.creates, ...exclusions.creates, ...immutables.creates],
  };
};

/** Declare PostgreSQL DDL objects managed alongside Prisma (`extensions`, `checkConstraints`, `expressionIndexes`, `exclusionConstraints`, `immutable`). */
export const defineDdl = (input: PostgresDdlInput): PostgresDdlHandle => {
  const spec = normalizePostgresInput(input);
  const verify = (connection: Parameters<PostgresDdlHandle['verify']>[0]) =>
    verifyPostgresDdl(connection, spec);

  const migrationSqlParts = (previous: PostgresDdlHandle | null): MigrationSqlParts => {
    const prevSpec = POSTGRES_SPECS.resolvePrevious(previous, spec);
    const prevExtensions = new Set(prevSpec?.extensions ?? []);
    const newExtensions = spec.extensions
      .filter((ext) => !prevExtensions.has(ext))
      .map(renderPostgresExtensionSql);
    const delta = renderPostgresDelta(spec, prevSpec);
    return {
      before: [...newExtensions, ...delta.drops].join('\n\n'),
      after: delta.creates.join('\n\n'),
    };
  };

  const composeMigrationSql = (
    previous: PostgresDdlHandle | null,
    prismaMigrationSql = '',
    options: PostgresComposeMigrationOptions = {},
  ): string => {
    assertNoUnknownKeys(
      'composeMigrationSql options',
      options as Record<string, unknown>,
      POSTGRES_COMPOSE_OPTION_KEYS,
      'postgresql',
    );
    const useConcurrent = options.concurrentIndexes ?? ddlConfig().concurrentIndexes;
    const basePrismaSql = useConcurrent
      ? prepareConcurrentMigrationSql(
          prismaMigrationSql,
          spec.schema,
          managedPrefix(spec.namespace),
        )
      : prismaMigrationSql;
    const parts = migrationSqlParts(previous);
    return spliceDdlIntoSql(basePrismaSql, parts.before, parts.after);
  };

  const handle: PostgresDdlHandle = Object.freeze({
    dialect: 'postgresql',
    namespace: spec.namespace,
    schema: spec.schema,
    extensions: spec.extensions,
    ensureExtensions: (connection) => ensurePostgresExtensions(connection, spec),
    sync: (connection, options) => syncPostgresDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedPostgresDdl(connection, spec),
    prebuildConcurrentPrismaIndexes: (connection, pendingMigrationSqls) =>
      prebuildPostgresConcurrentPrismaIndexes(connection, spec, pendingMigrationSqls),
    migrationSqlParts,
    composeMigrationSql,
  });

  POSTGRES_SPECS.register(handle, spec);
  return handle;
};
