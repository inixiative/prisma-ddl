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
import type { MysqlDdlDefinition, MysqlExpressionIndex, MysqlIndexKeyPart } from './types';

export const MYSQL_MAX_IDENTIFIER_BYTES = 64;

/**
 * The names a MySQL object holds, without case: a check's across the database, an index's on its
 * table. The table is folded too, as this library's catalog reads group MySQL indexes by table.
 */
export const mysqlNameClaimsOf = (
  field: string,
  table: string,
  objectName: string,
): readonly DdlNameClaim[] =>
  field === 'checkConstraints'
    ? [{ scope: 'check', name: objectName.toLowerCase() }]
    : [{ scope: `index:${table.toLowerCase()}`, name: objectName.toLowerCase() }];

export type NormalizedMysqlExpressionIndex = {
  readonly kind: 'expressionIndex';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly unique: boolean;
  readonly keyParts: readonly MysqlIndexKeyPart[];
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
const MYSQL_INDEX_KEYS = new Set(['expression', 'keyParts', 'unique']);
const MYSQL_KEY_PART_KEYS = new Set(['column', 'expression']);
const OTHER_DIALECT_TOP_KEYS = new Set(['extensions']);
const OTHER_DIALECT_TABLE_KEYS = new Set(['exclusionConstraints']);
const OTHER_DIALECT_INDEX_KEYS = new Set(['method', 'where', 'operatorClass']);
const MYSQL_MAX_INDEX_COMMENT_BYTES = 1024;

const normalizeKeyPart = (label: string, part: MysqlIndexKeyPart): MysqlIndexKeyPart => {
  assertNoUnknownKeys(label, part, MYSQL_KEY_PART_KEYS, 'mysql');
  if ('column' in part && 'expression' in part)
    throw new DdlError(
      'invalidDefinition',
      `${label} must be { column } or { expression }, not both`,
    );
  return 'column' in part
    ? { column: assertIdentifier(`${label}.column`, part.column) }
    : { expression: assertSqlExpression(`${label}.expression`, part.expression) };
};

/** `expression` is short for a single expression key part. */
const normalizeKeyParts = (
  label: string,
  index: MysqlExpressionIndex,
): readonly MysqlIndexKeyPart[] => {
  if (index.keyParts === undefined)
    return [{ expression: assertSqlExpression(`${label}.expression`, index.expression) }];
  if (index.expression !== undefined)
    throw new DdlError('invalidDefinition', `${label} takes expression or keyParts, not both`);
  if (!Array.isArray(index.keyParts))
    throw new DdlError('invalidDefinition', `${label}.keyParts must be an array`);
  const keyParts = index.keyParts.map((part, position) =>
    normalizeKeyPart(`${label}.keyParts[${position}]`, part),
  );
  if (!keyParts.some((part) => 'expression' in part))
    throw new DdlError(
      'invalidDefinition',
      `${label}.keyParts needs at least one { expression }; declare an index of plain columns in schema.prisma`,
    );
  if (keyParts.length > 1 && startsWithExpression({ keyParts }))
    throw new DdlError(
      'invalidDefinition',
      `${label}.keyParts must start with a { column }: Prisma takes the parts after a leading expression for parts of another index`,
    );
  return keyParts;
};

const startsWithExpression = ({ keyParts }: Pick<NormalizedMysqlExpressionIndex, 'keyParts'>) =>
  keyParts[0] !== undefined && 'expression' in keyParts[0];

/**
 * Prisma reads a table's indexes in the byte order of their names and sets aside one with an
 * expression after a column when it reaches the next index, unless that one starts with an
 * expression. It then takes the first for a plain index the schema does not have, and drops it.
 */
const assertPrismaSetsAside = (indexes: readonly NormalizedMysqlExpressionIndex[]): void => {
  const byName = [...indexes].sort((a, b) =>
    Buffer.compare(Buffer.from(a.objectName), Buffer.from(b.objectName)),
  );
  for (const [position, index] of byName.entries()) {
    const next = byName[position + 1];
    if (!next || startsWithExpression(index) || !startsWithExpression(next)) continue;
    throw new DdlError(
      'invalidDefinition',
      `tables.${index.table}.expressionIndexes: Prisma would drop '${index.key}': the next index by name, '${next.key}', starts with an expression. Rename one so that every index that starts with an expression comes before those that start with a column (capitals sort first)`,
    );
  }
};

export const normalizeMysqlInput = (input: MysqlDdlDefinition): NormalizedMysqlSpec => {
  assertNoUnknownKeys('defineDdl', input, MYSQL_TOP_KEYS, 'mysql', OTHER_DIALECT_TOP_KEYS);
  const namespace = assertNamespace(input.namespace);
  const schema = input.schema !== undefined ? assertIdentifier('schema', input.schema) : undefined;

  const checks: NormalizedCheck[] = [];
  const expressionIndexes: NormalizedMysqlExpressionIndex[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const tableIndexes: NormalizedMysqlExpressionIndex[] = [];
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
      const keyParts = normalizeKeyParts(`tables.${table}.expressionIndexes.${key}`, idx);
      const unique =
        assertOptionalBoolean(`tables.${table}.expressionIndexes.${key}.unique`, idx.unique) ??
        false;
      const [onlyPart] = keyParts;
      const digest = specDigest([
        'mysql',
        'expressionIndex',
        table,
        key,
        unique,
        // why: indexes created before key parts existed carry a digest of the bare expression
        keyParts.length === 1 && onlyPart && 'expression' in onlyPart
          ? onlyPart.expression
          : keyParts,
      ]);
      const marker = formatMarker(namespace, 'expressionIndex', key, digest);
      if (Buffer.byteLength(marker, 'utf8') > MYSQL_MAX_INDEX_COMMENT_BYTES) {
        throw new DdlError(
          'invalidDefinition',
          `tables.${table}.expressionIndexes.${key}: its MySQL index comment exceeds ${MYSQL_MAX_INDEX_COMMENT_BYTES} bytes; shorten the namespace or the key`,
        );
      }
      tableIndexes.push({
        kind: 'expressionIndex',
        table,
        key,
        objectName: managedObjectName(namespace, table, key, MYSQL_MAX_IDENTIFIER_BYTES),
        unique,
        keyParts,
        specDigest: digest,
        marker,
      });
    }
    assertPrismaSetsAside(tableIndexes);
    expressionIndexes.push(...tableIndexes);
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
