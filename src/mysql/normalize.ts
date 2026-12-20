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
import {
  type NormalizedCheck,
  normalizeCheckConstraints,
  normalizeImmutableOperations,
} from '../reconcile';
import type { MysqlDdlInput, MysqlImmutableOperation } from './types';

export const MYSQL_MAX_IDENTIFIER_BYTES = 64;

export type NormalizedMysqlExpressionIndex = {
  readonly kind: 'expressionIndex';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly unique: boolean;
  readonly expression: string;
  readonly specDigest: string;
};

export type NormalizedMysqlImmutable = {
  readonly kind: 'immutable';
  readonly table: string;
  readonly key: 'immutable';
  readonly updateTriggerName: string;
  readonly deleteTriggerName: string;
  readonly allowWhenVariable?: {
    readonly variable: string;
    readonly operations: readonly MysqlImmutableOperation[];
  };
  readonly specDigest: string;
};

export type NormalizedMysqlSpec = {
  readonly namespace: string;
  readonly schema?: string;
  readonly checks: readonly NormalizedCheck[];
  readonly expressionIndexes: readonly NormalizedMysqlExpressionIndex[];
  readonly immutables: readonly NormalizedMysqlImmutable[];
};

const MYSQL_TOP_KEYS = new Set(['namespace', 'schema', 'tables']);
const MYSQL_TABLE_KEYS = new Set(['checkConstraints', 'expressionIndexes', 'immutable']);
const MYSQL_INDEX_KEYS = new Set(['expression', 'unique']);
const MYSQL_IMMUTABLE_KEYS = new Set(['allowWhenVariable']);
const MYSQL_IMMUTABLE_EXCEPTION_KEYS = new Set(['variable', 'operations']);
const MYSQL_IMMUTABLE_OPERATIONS = new Set<MysqlImmutableOperation>(['update', 'delete']);

export const normalizeMysqlInput = (input: MysqlDdlInput): NormalizedMysqlSpec => {
  assertNoUnknownKeys('defineDdl', input as Record<string, unknown>, MYSQL_TOP_KEYS, 'mysql');
  const namespace = assertNamespace(input.namespace);
  const schema = input.schema !== undefined ? assertIdentifier('schema', input.schema) : undefined;

  const checks: NormalizedCheck[] = [];
  const expressionIndexes: NormalizedMysqlExpressionIndex[] = [];
  const immutables: NormalizedMysqlImmutable[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const table = assertIdentifier('table name', tableName);
    assertNoUnknownKeys(
      `tables.${table}`,
      tableDef as Record<string, unknown>,
      MYSQL_TABLE_KEYS,
      'mysql',
    );

    checks.push(
      ...normalizeCheckConstraints(
        'mysql',
        namespace,
        table,
        tableDef.checkConstraints,
        MYSQL_MAX_IDENTIFIER_BYTES,
      ),
    );

    for (const [key, idx] of Object.entries(tableDef.expressionIndexes ?? {})) {
      assertSimpleSqlName(`tables.${table}.expressionIndexes key`, key);
      assertNoUnknownKeys(
        `tables.${table}.expressionIndexes.${key}`,
        idx as Record<string, unknown>,
        MYSQL_INDEX_KEYS,
        'mysql',
      );
      const expression = assertSqlExpression(
        `tables.${table}.expressionIndexes.${key}.expression`,
        idx.expression,
      );
      const unique = idx.unique ?? false;
      expressionIndexes.push({
        kind: 'expressionIndex',
        table,
        key,
        objectName: managedObjectName(namespace, table, key, MYSQL_MAX_IDENTIFIER_BYTES),
        unique,
        expression,
        specDigest: specDigest(['mysql', 'expressionIndex', table, key, unique, expression]),
      });
    }

    if (tableDef.immutable !== undefined) {
      let allowWhenVariable: NormalizedMysqlImmutable['allowWhenVariable'];
      if (tableDef.immutable !== true) {
        assertNoUnknownKeys(
          `tables.${table}.immutable`,
          tableDef.immutable as Record<string, unknown>,
          MYSQL_IMMUTABLE_KEYS,
          'mysql',
        );
        if (tableDef.immutable.allowWhenVariable) {
          assertNoUnknownKeys(
            `tables.${table}.immutable.allowWhenVariable`,
            tableDef.immutable.allowWhenVariable as Record<string, unknown>,
            MYSQL_IMMUTABLE_EXCEPTION_KEYS,
            'mysql',
          );
          const variable = assertSimpleSqlName(
            `tables.${table}.immutable.allowWhenVariable.variable`,
            tableDef.immutable.allowWhenVariable.variable,
          );
          const operations = normalizeImmutableOperations(
            `tables.${table}.immutable.allowWhenVariable.operations`,
            tableDef.immutable.allowWhenVariable.operations,
            MYSQL_IMMUTABLE_OPERATIONS,
          );
          allowWhenVariable = { variable, operations };
        }
      }

      immutables.push({
        kind: 'immutable',
        table,
        key: 'immutable',
        updateTriggerName: managedObjectName(
          namespace,
          table,
          'immutable',
          MYSQL_MAX_IDENTIFIER_BYTES,
          '_u',
        ),
        deleteTriggerName: managedObjectName(
          namespace,
          table,
          'immutable',
          MYSQL_MAX_IDENTIFIER_BYTES,
          '_d',
        ),
        allowWhenVariable,
        specDigest: specDigest(['mysql', 'immutable', table, allowWhenVariable ?? null]),
      });
    }
  }

  assertUniqueObjectNames([
    ...checks.map((c) => ({
      scope: 'check',
      name: c.objectName.toLowerCase(),
      label: `check '${c.table}.${c.key}'`,
    })),
    ...expressionIndexes.map((idx) => ({
      scope: `index:${idx.table.toLowerCase()}`,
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

  return Object.freeze({ namespace, schema, checks, expressionIndexes, immutables });
};
