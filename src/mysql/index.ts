import { declarationUsesColumn } from '../declarationUsesColumn';
import { copyPlainDefinition } from '../definitionCopy';
import { DdlError } from '../errors';
import { type MigrationChangeDialect, makeMigrationChangeMethods } from '../migrationChanges';
import { managedObjectName, managedPrefix } from '../naming';
import {
  extractDroppedMysqlIndexes,
  extractTableChanges,
  spliceDdlIntoSql,
} from '../prismaMigrations';
import { makeVerifyOrThrow, previousSpecOf, renderSpecDelta } from '../reconcile';
import type { MigrationSqlParts } from '../types';
import {
  MYSQL_MAX_IDENTIFIER_BYTES,
  MYSQL_TABLE_KEYS,
  mysqlNameClaimsOf,
  type NormalizedMysqlSpec,
  normalizeMysqlInput,
} from './normalize';
import {
  renderMysqlCheckAddSql,
  renderMysqlCheckDropSql,
  renderMysqlExpressionIndexCreateSql,
  renderMysqlIndexDropSql,
} from './render';
import { dropManagedMysqlDdl, syncMysqlDdl } from './sync';
import type { MysqlDdlDefinition, MysqlDdlHandle } from './types';
import { verifyMysqlDdl } from './verify';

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
  MysqlDdlDefinition,
  MysqlDdlHandle,
  MysqlExpressionIndex,
  MysqlIndexKeyPart,
  MysqlTableDdl,
} from './types';

const renderMysqlDelta = (
  spec: NormalizedMysqlSpec,
  previous: NormalizedMysqlSpec | null,
): { readonly drops: readonly string[]; readonly creates: readonly string[] } => {
  const checks = renderSpecDelta({
    current: spec.checks,
    previous: previous?.checks ?? null,
    keyOf: (c) => `${c.table.toLowerCase()}:${c.objectName}`,
    digestOf: (c) => c.specDigest,
    renderDrop: (c) => renderMysqlCheckDropSql(c.table, c.objectName, spec.schema),
    renderCreate: (c) => [renderMysqlCheckAddSql(c, spec.schema)],
  });
  const indexes = renderSpecDelta({
    current: spec.expressionIndexes,
    previous: previous?.expressionIndexes ?? null,
    keyOf: (i) => `${i.table.toLowerCase()}:${i.objectName}`,
    digestOf: (i) => i.specDigest,
    renderDrop: (i) => renderMysqlIndexDropSql(i.table, i.objectName, spec.schema),
    renderCreate: (i) => [renderMysqlExpressionIndexCreateSql(i, spec.schema)],
  });
  return {
    drops: [...indexes.drops, ...checks.drops],
    creates: [...checks.creates, ...indexes.creates],
  };
};

const mysqlMigrationChanges: MigrationChangeDialect<MysqlDdlDefinition> = {
  define: (definition) => defineDdl(definition),
  fields: MYSQL_TABLE_KEYS,
  objectNameOf: (namespace, table, key) =>
    managedObjectName(namespace, table, key, MYSQL_MAX_IDENTIFIER_BYTES),
  claimsOf: mysqlNameClaimsOf,
  // A dropped or renamed table is matched as the database names it: MySQL on Unix keeps table
  // names' case, and Prisma writes each table as its schema spells it. Index names in a table
  // still fold, as the definition's uniqueness check folds them.
  tableKeyOf: (table) => table,
  tableChangesOf: (sql, schema) => extractTableChanges(sql, 'mysql', schema),
  // MySQL drops a check that uses only a dropped column and refuses one that uses others, and
  // refuses to drop a column a functional index uses. It has no IF EXISTS to make a rebuild safe
  // after a merge, so composeMigrationSql refuses a migration that would lose a declared check.
  recreatesAfterPrismaDrops: false,
  // MySQL refuses to drop a column an index's expression uses, and keeps the index without a plain
  // key part whose column is dropped, so only a check is ever lost with one.
  usesColumn: (field, declaration, column) =>
    field === 'checkConstraints' && declarationUsesColumn(declaration, column, 'mysql'),
};

/** Declare MySQL 8 DDL objects managed alongside Prisma (`checkConstraints`, `expressionIndexes`). */
export const defineDdl = (input: MysqlDdlDefinition): MysqlDdlHandle => {
  const definition = copyPlainDefinition(input, normalizeMysqlInput);
  const spec = normalizeMysqlInput(definition);
  const migrationChanges = makeMigrationChangeMethods(
    definition,
    spec,
    normalizeMysqlInput,
    mysqlMigrationChanges,
  );
  const verify = (connection: Parameters<MysqlDdlHandle['verify']>[0]) =>
    verifyMysqlDdl(connection, spec);

  const migrationSqlParts = (previous: MysqlDdlDefinition | null): MigrationSqlParts => {
    const prevSpec = previousSpecOf(previous, spec, normalizeMysqlInput);
    const delta = renderMysqlDelta(spec, prevSpec);
    return {
      before: delta.drops.join('\n\n'),
      after: delta.creates.join('\n\n'),
    };
  };

  const composeMigrationSql = (
    previous: MysqlDdlDefinition | null,
    prismaMigrationSql = '',
  ): string => {
    const droppedIndex = extractDroppedMysqlIndexes(prismaMigrationSql).find((name) =>
      name.startsWith(managedPrefix(spec.namespace)),
    );
    if (droppedIndex !== undefined)
      throw new DdlError(
        'invalidDefinition',
        `Prisma drops '${droppedIndex}', an index prisma-ddl manages, because the next index by name starts with an expression. Rename that index to come before '${droppedIndex}'`,
      );
    const { dropped, droppedColumns } = extractTableChanges(
      prismaMigrationSql,
      'mysql',
      spec.schema,
    );
    for (const object of [...spec.checks, ...spec.expressionIndexes]) {
      if (!dropped.has(object.table)) continue;
      throw new DdlError(
        'invalidDefinition',
        `MySQL drops '${object.table}.${object.key}' with its table; remove it in this migration's definition and add it again in the next`,
      );
    }
    // A check that uses only the column goes with it; an index's expression stops the drop, and its
    // plain key part is taken out of the index without a word.
    const declared = [
      ...spec.checks.map((object) => ({ object, field: 'checkConstraints' as const })),
      ...spec.expressionIndexes.map((object) => ({ object, field: 'expressionIndexes' as const })),
    ];
    for (const { object, field } of declared) {
      const column = [...(droppedColumns.get(object.table) ?? [])].find((name) =>
        declarationUsesColumn(
          definition.tables?.[object.table]?.[field]?.[object.key],
          name,
          'mysql',
        ),
      );
      if (column !== undefined)
        throw new DdlError(
          'invalidDefinition',
          `MySQL cannot keep '${object.table}.${object.key}' across dropping column '${column}'; remove it in this migration's definition and add it again in the next`,
        );
    }
    const parts = migrationSqlParts(previous);
    return spliceDdlIntoSql(prismaMigrationSql, parts.before, parts.after);
  };

  return Object.freeze({
    dialect: 'mysql',
    namespace: spec.namespace,
    schema: spec.schema,
    definition: structuredClone(definition),
    sync: (connection, options) => syncMysqlDdl(connection, spec, options),
    verify,
    verifyOrThrow: makeVerifyOrThrow(verify),
    dropManaged: (connection) => dropManagedMysqlDdl(connection, spec),
    migrationSqlParts,
    composeMigrationSql,
    migrationChangeSince: migrationChanges.migrationChangeSince,
    replayMigrationChanges: migrationChanges.replayMigrationChanges,
  });
};
