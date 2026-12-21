import { engineGlobals } from '@inixiative/globals';
import '../engineGlobals';
import { declarationUsesColumn } from '../declarationUsesColumn';
import { copyPlainDefinition } from '../definitionCopy';
import { type MigrationChangeDialect, makeMigrationChangeMethods } from '../migrationChanges';
import { assertNoUnknownKeys, managedObjectName, managedPrefix } from '../naming';
import {
  extractTableChanges,
  prepareConcurrentMigrationSql,
  spliceDdlIntoSql,
} from '../prismaMigrations';
import { makeVerifyOrThrow, previousSpecOf, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import { prebuildPostgresConcurrentPrismaIndexes } from './concurrent';
import {
  type NormalizedPostgresSpec,
  normalizePostgresInput,
  POSTGRES_MAX_IDENTIFIER_BYTES,
  POSTGRES_TABLE_KEYS,
  postgresNameClaimsOf,
} from './normalize';
import {
  renderPostgresCheckAddSql,
  renderPostgresConstraintDropSql,
  renderPostgresConstraintMarkerBlock,
  renderPostgresExclusionAddSql,
  renderPostgresExpressionIndexCreateSql,
  renderPostgresExtensionSql,
  renderPostgresIndexDropSql,
  renderPostgresIndexMarkerBlock,
} from './render';
import { dropManagedPostgresDdl, ensurePostgresExtensions, syncPostgresDdl } from './sync';
import type {
  PostgresComposeMigrationOptions,
  PostgresDdlDefinition,
  PostgresDdlHandle,
} from './types';
import { verifyPostgresDdl } from './verify';

export type { PrismaDdlEngineGlobals } from '../engineGlobals';
export { DdlError, type DdlErrorCode } from '../errors';
export type {
  DdlMigrationChange,
  DdlMigrationChangeObject,
  DdlMigrationChangePath,
} from '../migrationChanges';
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
  PostgresDdlDefinition,
  PostgresDdlHandle,
  PostgresExclusionConstraint,
  PostgresExpressionIndex,
  PostgresIndexMethod,
  PostgresSyncOptions,
  PostgresTableDdl,
  PrebuildConcurrentResult,
} from './types';

const POSTGRES_COMPOSE_OPTION_KEYS = new Set(['concurrentIndexes']);

const postgresMigrationChanges: MigrationChangeDialect<PostgresDdlDefinition> = {
  define: (definition) => defineDdl(definition),
  fields: POSTGRES_TABLE_KEYS,
  objectNameOf: (namespace, table, key) =>
    managedObjectName(namespace, table, key, POSTGRES_MAX_IDENTIFIER_BYTES),
  claimsOf: postgresNameClaimsOf,
  // `DROP CONSTRAINT` takes a check or an exclusion of the name; `DROP INDEX` only an index.
  dropFamilyOf: (field) => (field === 'expressionIndexes' ? 'index' : 'constraint'),
  tableKeyOf: (table) => table,
  tableChangesOf: (sql, schema) => extractTableChanges(sql, 'postgresql', schema),
  recreatesAfterPrismaDrops: true,
  usesColumn: (_field, declaration, column) =>
    declarationUsesColumn(declaration, column, 'postgresql'),
};

/** Whether Prisma's SQL removed the declared object at `table`, `field`, `key`. */
type RemovedByPrisma = (
  object: { readonly table: string; readonly key: string },
  field: string,
) => boolean;

const renderPostgresDelta = (
  spec: NormalizedPostgresSpec,
  previous: NormalizedPostgresSpec | null,
  removedByPrisma?: RemovedByPrisma,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  const checks = renderSpecDelta({
    current: spec.checks,
    previous: previous?.checks ?? null,
    keyOf: (c) => `${c.table}:${c.objectName}`,
    digestOf: (c) => c.specDigest,
    renderDrop: (c) => renderPostgresConstraintDropSql(spec.schema, c.table, c.objectName),
    renderCreate: (c) => [
      renderPostgresCheckAddSql(spec.schema, c, false),
      renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, c),
    ],
    isRebuilt: (c) => removedByPrisma?.(c, 'checkConstraints') ?? false,
    dropsBeforeEachCreate: true,
  });
  const indexes = renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => i.objectName,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => renderPostgresIndexDropSql(spec.schema, i.objectName, false),
    renderCreate: (i) => [
      renderPostgresExpressionIndexCreateSql(spec.schema, i, false),
      renderPostgresIndexMarkerBlock(spec.namespace, spec.schema, i),
    ],
    isRebuilt: (i) => removedByPrisma?.(i, 'expressionIndexes') ?? false,
    dropsBeforeEachCreate: true,
  });
  const exclusions = renderSpecDelta({
    current: spec.exclusions,
    previous: previous?.exclusions ?? null,
    keyOf: (e) => `${e.table}:${e.objectName}`,
    digestOf: (e) => e.specDigest,
    renderDrop: (e) => renderPostgresConstraintDropSql(spec.schema, e.table, e.objectName),
    renderCreate: (e) => [
      renderPostgresExclusionAddSql(spec.schema, e),
      renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, e),
    ],
    isRebuilt: (e) => removedByPrisma?.(e, 'exclusionConstraints') ?? false,
    dropsBeforeEachCreate: true,
  });
  return {
    drops: [...indexes.drops, ...exclusions.drops, ...checks.drops],
    creates: [...checks.creates, ...indexes.creates, ...exclusions.creates],
  };
};

/** Declare PostgreSQL DDL objects managed alongside Prisma (`extensions`, `checkConstraints`, `expressionIndexes`, `exclusionConstraints`). */
export const defineDdl = (input: PostgresDdlDefinition): PostgresDdlHandle => {
  const definition = copyPlainDefinition(input, normalizePostgresInput);
  const spec = normalizePostgresInput(definition);
  const migrationChanges = makeMigrationChangeMethods(
    definition,
    spec,
    normalizePostgresInput,
    postgresMigrationChanges,
  );
  const verify = (connection: Parameters<PostgresDdlHandle['verify']>[0]) =>
    verifyPostgresDdl(connection, spec);

  const renderMigrationSqlParts = (
    previous: PostgresDdlDefinition | null,
    removedByPrisma?: RemovedByPrisma,
  ): MigrationSqlParts => {
    const prevSpec = previousSpecOf(previous, spec, normalizePostgresInput);
    const prevExtensions = new Set(prevSpec?.extensions ?? []);
    const newExtensions = spec.extensions
      .filter((ext) => !prevExtensions.has(ext))
      .map(renderPostgresExtensionSql);
    const delta = renderPostgresDelta(spec, prevSpec, removedByPrisma);
    return {
      before: [...newExtensions, ...delta.drops].join('\n\n'),
      after: delta.creates.join('\n\n'),
    };
  };
  const migrationSqlParts = (previous: PostgresDdlDefinition | null): MigrationSqlParts =>
    renderMigrationSqlParts(previous);

  /**
   * PostgreSQL drops a table's managed objects with the table, and the ones that use a column with
   * the column, so `composeMigrationSql` drops them first and creates them again after Prisma's SQL.
   */
  const removedByPrismaOf = (prismaMigrationSql: string): RemovedByPrisma => {
    const { dropped, droppedColumns } = extractTableChanges(
      prismaMigrationSql,
      'postgresql',
      spec.schema,
    );
    const tables = definition.tables as
      | Record<string, Record<string, Record<string, unknown> | undefined> | undefined>
      | undefined;
    return ({ table, key }, field) => {
      if (dropped.has(table)) return true;
      const declaration = tables?.[table]?.[field]?.[key];
      return [...(droppedColumns.get(table) ?? [])].some((column) =>
        declarationUsesColumn(declaration, column, 'postgresql'),
      );
    };
  };

  const composeMigrationSql = (
    previous: PostgresDdlDefinition | null,
    prismaMigrationSql = '',
    options: PostgresComposeMigrationOptions = {},
  ): string => {
    assertNoUnknownKeys(
      'composeMigrationSql options',
      options,
      POSTGRES_COMPOSE_OPTION_KEYS,
      'postgresql',
    );
    const useConcurrent =
      options.concurrentIndexes ?? engineGlobals.get('prismaDdl.concurrentIndexes');
    const basePrismaSql = useConcurrent
      ? prepareConcurrentMigrationSql(
          prismaMigrationSql,
          spec.schema,
          managedPrefix(spec.namespace),
        )
      : prismaMigrationSql;
    const parts = renderMigrationSqlParts(previous, removedByPrismaOf(prismaMigrationSql));
    return spliceDdlIntoSql(basePrismaSql, parts.before, parts.after);
  };

  return Object.freeze({
    dialect: 'postgresql',
    namespace: spec.namespace,
    schema: spec.schema,
    extensions: spec.extensions,
    definition: structuredClone(definition),
    ensureExtensions: (connection) => ensurePostgresExtensions(connection, spec),
    sync: (connection, options) => syncPostgresDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedPostgresDdl(connection, spec),
    prebuildConcurrentPrismaIndexes: (connection, pendingMigrationSqls) =>
      prebuildPostgresConcurrentPrismaIndexes(connection, spec, pendingMigrationSqls),
    migrationSqlParts,
    composeMigrationSql,
    migrationChangeSince: migrationChanges.migrationChangeSince,
    replayMigrationChanges: migrationChanges.replayMigrationChanges,
  });
};
