import type { DdlNameClaim } from '../migrationChanges';
import {
  assertIdentifier,
  assertNamespace,
  assertNoUnknownKeys,
  assertOptionalBoolean,
  assertSimpleSqlName,
  assertSqlExpression,
  assertUniqueObjectNames,
  managedObjectName,
  specDigest,
} from '../naming';
import type { SqliteDdlDefinition } from './types';

export const SQLITE_MAX_IDENTIFIER_BYTES = 128;

/** The name a SQLite index holds, case-insensitively, across the database. */
export const sqliteNameClaimsOf = (
  _field: string,
  _table: string,
  objectName: string,
): readonly DdlNameClaim[] => [{ scope: 'index', name: objectName.toLowerCase() }];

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

export type NormalizedSqliteSpec = {
  readonly namespace: string;
  readonly expressionIndexes: readonly NormalizedSqliteExpressionIndex[];
};

const SQLITE_TOP_KEYS = new Set(['namespace', 'tables']);
export const SQLITE_TABLE_KEYS: ReadonlySet<string> = new Set(['expressionIndexes']);
const SQLITE_INDEX_KEYS = new Set(['expression', 'unique', 'where']);
const OTHER_DIALECT_TOP_KEYS = new Set(['schema', 'extensions']);
const OTHER_DIALECT_TABLE_KEYS = new Set(['checkConstraints', 'exclusionConstraints']);
const OTHER_DIALECT_INDEX_KEYS = new Set(['method', 'operatorClass', 'keyParts']);

export const normalizeSqliteInput = (input: SqliteDdlDefinition): NormalizedSqliteSpec => {
  assertNoUnknownKeys('defineDdl', input, SQLITE_TOP_KEYS, 'sqlite', OTHER_DIALECT_TOP_KEYS);
  const namespace = assertNamespace(input.namespace);

  const expressionIndexes: NormalizedSqliteExpressionIndex[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const table = assertIdentifier('table name', tableName);
    assertNoUnknownKeys(
      `tables.${table}`,
      tableDef,
      SQLITE_TABLE_KEYS,
      'sqlite',
      OTHER_DIALECT_TABLE_KEYS,
    );

    for (const [key, idx] of Object.entries(tableDef.expressionIndexes ?? {})) {
      assertSimpleSqlName(`tables.${table}.expressionIndexes key`, key);
      assertNoUnknownKeys(
        `tables.${table}.expressionIndexes.${key}`,
        idx,
        SQLITE_INDEX_KEYS,
        'sqlite',
        OTHER_DIALECT_INDEX_KEYS,
      );
      const expression = assertSqlExpression(
        `tables.${table}.expressionIndexes.${key}.expression`,
        idx.expression,
      );
      const unique =
        assertOptionalBoolean(`tables.${table}.expressionIndexes.${key}.unique`, idx.unique) ??
        false;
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
  }

  assertUniqueObjectNames(
    expressionIndexes.flatMap((idx) =>
      sqliteNameClaimsOf('expressionIndexes', idx.table, idx.objectName).map((claim) => ({
        ...claim,
        label: `expressionIndex '${idx.table}.${idx.key}'`,
      })),
    ),
  );

  return Object.freeze({ namespace, expressionIndexes });
};
