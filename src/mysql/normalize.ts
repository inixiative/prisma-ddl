import { DdlError } from '../errors';
import type { DdlNameClaim } from '../migrationChanges';
import {
  assertIdentifier,
  assertNamespace,
  assertNoUnknownKeys,
  assertOptionalBoolean,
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

/**
 * The names a MySQL object holds, without case: a check's across the database, an index's on its
 * table. A definition folds the table too, as this library's catalog reads group MySQL indexes by
 * table; replay keeps the table's case (`exactTable`), as MySQL on Unix does, so a dropped
 * `invoice` leaves `Invoice`'s index.
 */
export const mysqlNameClaimsOf = (
  field: string,
  table: string,
  objectName: string,
  { exactTable = false }: { readonly exactTable?: boolean } = {},
): readonly DdlNameClaim[] => {
  const name = objectName.toLowerCase();
  if (field === 'checkConstraints') return [{ scope: 'check', name }];
  return [{ scope: `index:${exactTable ? table : table.toLowerCase()}`, name }];
};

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
export const MYSQL_TABLE_KEYS: ReadonlySet<string> = new Set([
  'checkConstraints',
  'expressionIndexes',
]);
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
      const unique =
        assertOptionalBoolean(`tables.${table}.expressionIndexes.${key}.unique`, idx.unique) ??
        false;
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

  assertUniqueObjectNames(
    [
      ...checks.map((c) => ['checkConstraints', 'check', c] as const),
      ...expressionIndexes.map((idx) => ['expressionIndexes', 'expressionIndex', idx] as const),
    ].flatMap(([field, kind, object]) =>
      mysqlNameClaimsOf(field, object.table, object.objectName).map((claim) => ({
        ...claim,
        label: `${kind} '${object.table}.${object.key}'`,
      })),
    ),
  );

  return Object.freeze({ namespace, schema, checks, expressionIndexes });
};
