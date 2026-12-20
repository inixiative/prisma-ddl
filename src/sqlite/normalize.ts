import { DdlError } from '../errors';
import {
  assertIdentifier,
  assertNamespace,
  assertNoUnknownKeys,
  assertSimpleSqlName,
  assertSqlExpression,
  assertUniqueObjectNames,
  managedObjectName,
  specDigest,
} from '../naming';
import type { SqliteDdlInput } from './types';

export const SQLITE_MAX_IDENTIFIER_BYTES = 128;

export type NormalizedSqliteExpressionIndex = {
  readonly kind: 'expressionIndex';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly unique: boolean;
  readonly expression: string;
  readonly where?: string;
  readonly specDigest: string;
};

export type NormalizedSqliteImmutable = {
  readonly kind: 'immutable';
  readonly table: string;
  readonly key: 'immutable';
  readonly updateTriggerName: string;
  readonly deleteTriggerName: string;
};

export type NormalizedSqliteSpec = {
  readonly namespace: string;
  readonly expressionIndexes: readonly NormalizedSqliteExpressionIndex[];
  readonly immutables: readonly NormalizedSqliteImmutable[];
};

const SQLITE_TOP_KEYS = new Set(['namespace', 'tables']);
const SQLITE_TABLE_KEYS = new Set(['expressionIndexes', 'immutable']);
const SQLITE_INDEX_KEYS = new Set(['expression', 'unique', 'where']);

export const normalizeSqliteInput = (input: SqliteDdlInput): NormalizedSqliteSpec => {
  assertNoUnknownKeys('defineDdl', input as Record<string, unknown>, SQLITE_TOP_KEYS, 'sqlite');
  const namespace = assertNamespace(input.namespace);

  const expressionIndexes: NormalizedSqliteExpressionIndex[] = [];
  const immutables: NormalizedSqliteImmutable[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const table = assertIdentifier('table name', tableName);
    assertNoUnknownKeys(
      `tables.${table}`,
      tableDef as Record<string, unknown>,
      SQLITE_TABLE_KEYS,
      'sqlite',
    );

    for (const [key, idx] of Object.entries(tableDef.expressionIndexes ?? {})) {
      assertSimpleSqlName(`tables.${table}.expressionIndexes key`, key);
      assertNoUnknownKeys(
        `tables.${table}.expressionIndexes.${key}`,
        idx as Record<string, unknown>,
        SQLITE_INDEX_KEYS,
        'sqlite',
      );
      const expression = assertSqlExpression(
        `tables.${table}.expressionIndexes.${key}.expression`,
        idx.expression,
      );
      const unique = idx.unique ?? false;
      const where =
        idx.where !== undefined
          ? assertSqlExpression(`tables.${table}.expressionIndexes.${key}.where`, idx.where)
          : undefined;
      expressionIndexes.push({
        kind: 'expressionIndex',
        table,
        key,
        objectName: managedObjectName(namespace, table, key, SQLITE_MAX_IDENTIFIER_BYTES),
        unique,
        expression,
        where,
        specDigest: specDigest([
          'sqlite',
          'expressionIndex',
          table,
          key,
          unique,
          expression,
          where ?? null,
        ]),
      });
    }

    if (tableDef.immutable !== undefined) {
      if (tableDef.immutable !== true) {
        throw new DdlError(
          'unsupported_dialect_feature',
          `tables.${table}.immutable: SQLite only supports immutable: true (SQLite has no session variables or TRUNCATE statement)`,
        );
      }
      immutables.push({
        kind: 'immutable',
        table,
        key: 'immutable',
        updateTriggerName: managedObjectName(
          namespace,
          table,
          'immutable',
          SQLITE_MAX_IDENTIFIER_BYTES,
          '_u',
        ),
        deleteTriggerName: managedObjectName(
          namespace,
          table,
          'immutable',
          SQLITE_MAX_IDENTIFIER_BYTES,
          '_d',
        ),
      });
    }
  }

  assertUniqueObjectNames([
    ...expressionIndexes.map((idx) => ({
      scope: 'index',
      name: idx.objectName.toLowerCase(),
      label: `expressionIndex '${idx.table}.${idx.key}'`,
    })),
    ...immutables.flatMap((im) => [
      {
        scope: 'trigger',
        name: im.updateTriggerName.toLowerCase(),
        label: `immutable update trigger '${im.table}'`,
      },
      {
        scope: 'trigger',
        name: im.deleteTriggerName.toLowerCase(),
        label: `immutable delete trigger '${im.table}'`,
      },
    ]),
  ]);

  return Object.freeze({ namespace, expressionIndexes, immutables });
};
