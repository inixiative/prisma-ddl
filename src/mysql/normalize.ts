import { DdlError } from '../errors';
import {
  assertIdentifier,
  assertNamespace,
  assertNoUnknownKeys,
  assertSimpleSqlName,
  assertSqlExpression,
  assertUniqueObjectNames,
  formatMarker,
  managedObjectName,
  specDigest,
} from '../naming';
import { type NormalizedCheck, normalizeCheckConstraints } from '../reconcile';
import type { MysqlDdlDefinition } from './types';

export const MYSQL_MAX_IDENTIFIER_BYTES = 64;

export type NormalizedMysqlExpressionIndex = {
  readonly kind: 'expressionIndex';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly unique: boolean;
  readonly expression: string;
  readonly specDigest: string;
  readonly marker: string;
};

export type NormalizedMysqlSpec = {
  readonly namespace: string;
  readonly schema?: string;
  readonly checks: readonly NormalizedCheck[];
  readonly expressionIndexes: readonly NormalizedMysqlExpressionIndex[];
};

const MYSQL_TOP_KEYS = new Set(['namespace', 'schema', 'tables']);
const MYSQL_TABLE_KEYS = new Set(['checkConstraints', 'expressionIndexes']);
const MYSQL_INDEX_KEYS = new Set(['expression', 'unique']);
const OTHER_DIALECT_TOP_KEYS = new Set(['extensions']);
const OTHER_DIALECT_TABLE_KEYS = new Set(['exclusionConstraints']);
const OTHER_DIALECT_INDEX_KEYS = new Set(['method', 'where', 'operatorClass']);
const MYSQL_MAX_INDEX_COMMENT_BYTES = 1024;
export const normalizeMysqlInput = (input: MysqlDdlDefinition): NormalizedMysqlSpec => {
  assertNoUnknownKeys('defineDdl', input, MYSQL_TOP_KEYS, 'mysql', OTHER_DIALECT_TOP_KEYS);
  const namespace = assertNamespace(input.namespace);
  const schema = input.schema !== undefined ? assertIdentifier('schema', input.schema) : undefined;

  const checks: NormalizedCheck[] = [];
  const expressionIndexes: NormalizedMysqlExpressionIndex[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const table = assertIdentifier('table name', tableName);
    assertNoUnknownKeys(
      `tables.${table}`,
      tableDef,
      MYSQL_TABLE_KEYS,
      'mysql',
      OTHER_DIALECT_TABLE_KEYS,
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
        idx,
        MYSQL_INDEX_KEYS,
        'mysql',
        OTHER_DIALECT_INDEX_KEYS,
      );
      const expression = assertSqlExpression(
        `tables.${table}.expressionIndexes.${key}.expression`,
        idx.expression,
      );
      const unique = idx.unique ?? false;
      const digest = specDigest(['mysql', 'expressionIndex', table, key, unique, expression]);
      const marker = formatMarker(namespace, 'expressionIndex', key, digest);
      if (Buffer.byteLength(marker, 'utf8') > MYSQL_MAX_INDEX_COMMENT_BYTES) {
        throw new DdlError(
          'invalidDefinition',
          `tables.${table}.expressionIndexes.${key}: its MySQL index comment exceeds ${MYSQL_MAX_INDEX_COMMENT_BYTES} bytes; shorten the namespace or the key`,
        );
      }
      expressionIndexes.push({
        kind: 'expressionIndex',
        table,
        key,
        objectName: managedObjectName(namespace, table, key, MYSQL_MAX_IDENTIFIER_BYTES),
        unique,
        expression,
        specDigest: digest,
        marker,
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
  ]);

  return Object.freeze({ namespace, schema, checks, expressionIndexes });
};
