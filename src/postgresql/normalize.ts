import { DdlError } from '../errors';
import type { DdlNameClaim } from '../migrationChanges';
import {
  assertIdentifier,
  assertNamespace,
  assertNoUnknownKeys,
  assertOperatorClass,
  assertOptionalBoolean,
  assertSimpleSqlName,
  assertSqlExpression,
  assertUniqueObjectNames,
  managedObjectName,
  specDigest,
} from '../naming';
import { type NormalizedCheck, normalizeCheckConstraints } from '../reconcile';
import type {
  PostgresDdlDefinition,
  PostgresExclusionConstraint,
  PostgresExpressionIndex,
  PostgresIndexMethod,
} from './types';

export const POSTGRES_MAX_IDENTIFIER_BYTES = 63;

/**
 * The names a PostgreSQL object holds: a check's and an exclusion's constraint name on its table,
 * and an index's or an exclusion's index name across the schema.
 */
export const postgresNameClaimsOf = (
  field: string,
  table: string,
  objectName: string,
): readonly DdlNameClaim[] => {
  const constraint = { scope: `constraint:${table}`, name: objectName };
  const relation = { scope: 'relation', name: objectName };
  if (field === 'checkConstraints') return [constraint];
  if (field === 'exclusionConstraints') return [constraint, relation];
  return [relation];
};

export type NormalizedPostgresExpressionIndex = {
  readonly kind: 'expressionIndex';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly method: PostgresIndexMethod;
  readonly unique: boolean;
  readonly expression: string;
  readonly where?: string;
  readonly operatorClass?: string;
  readonly specDigest: string;
};

export type NormalizedPostgresExclusion = {
  readonly kind: 'exclusion';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly method: 'gist' | 'spgist';
  readonly elements: readonly string[];
  readonly where?: string;
  readonly specDigest: string;
};

export type NormalizedPostgresSpec = {
  readonly namespace: string;
  readonly schema: string;
  readonly extensions: readonly string[];
  readonly checks: readonly NormalizedCheck[];
  readonly expressionIndexes: readonly NormalizedPostgresExpressionIndex[];
  readonly exclusions: readonly NormalizedPostgresExclusion[];
};

const POSTGRES_TOP_KEYS = new Set(['namespace', 'schema', 'extensions', 'tables']);
export const POSTGRES_TABLE_KEYS: ReadonlySet<string> = new Set([
  'checkConstraints',
  'expressionIndexes',
  'exclusionConstraints',
]);
const POSTGRES_INDEX_KEYS = new Set(['expression', 'method', 'unique', 'where', 'operatorClass']);
const OTHER_DIALECT_INDEX_KEYS = new Set(['keyParts']);
const POSTGRES_INDEX_METHODS = new Set<PostgresIndexMethod>(['btree', 'gin', 'gist', 'hash']);
const POSTGRES_EXCLUSION_KEYS = new Set(['method', 'elements', 'where']);
const POSTGRES_EXCLUSION_METHODS = new Set<'gist' | 'spgist'>(['gist', 'spgist']);
const normalizePostgresExpressionIndex = (
  namespace: string,
  table: string,
  key: string,
  idx: PostgresExpressionIndex,
): NormalizedPostgresExpressionIndex => {
  assertSimpleSqlName(`tables.${table}.expressionIndexes key`, key);
  assertNoUnknownKeys(
    `tables.${table}.expressionIndexes.${key}`,
    idx,
    POSTGRES_INDEX_KEYS,
    'postgresql',
    OTHER_DIALECT_INDEX_KEYS,
  );
  const method = idx.method ?? 'btree';
  if (!POSTGRES_INDEX_METHODS.has(method)) {
    throw new DdlError(
      'invalidDefinition',
      `tables.${table}.expressionIndexes.${key}: unsupported method '${String(method)}'`,
    );
  }
  const unique =
    assertOptionalBoolean(`tables.${table}.expressionIndexes.${key}.unique`, idx.unique) ?? false;
  if (unique && method !== 'btree') {
    throw new DdlError(
      'invalidDefinition',
      `tables.${table}.expressionIndexes.${key}: PostgreSQL supports unique indexes only with method 'btree' (got '${method}')`,
    );
  }
  const expression = assertSqlExpression(
    `tables.${table}.expressionIndexes.${key}.expression`,
    idx.expression,
  );
  const where =
    idx.where !== undefined
      ? assertSqlExpression(`tables.${table}.expressionIndexes.${key}.where`, idx.where)
      : undefined;
  const operatorClass =
    idx.operatorClass !== undefined
      ? assertOperatorClass(
          `tables.${table}.expressionIndexes.${key}.operatorClass`,
          idx.operatorClass,
        )
      : undefined;

  return {
    kind: 'expressionIndex',
    table,
    key,
    objectName: managedObjectName(namespace, table, key, POSTGRES_MAX_IDENTIFIER_BYTES),
    method,
    unique,
    expression,
    where,
    operatorClass,
    specDigest: specDigest([
      'postgresql',
      'expressionIndex',
      table,
      key,
      method,
      unique,
      expression,
      where ?? null,
      operatorClass ?? null,
    ]),
  };
};

const normalizePostgresExclusion = (
  namespace: string,
  table: string,
  key: string,
  excl: PostgresExclusionConstraint,
): NormalizedPostgresExclusion => {
  assertSimpleSqlName(`tables.${table}.exclusionConstraints key`, key);
  assertNoUnknownKeys(
    `tables.${table}.exclusionConstraints.${key}`,
    excl,
    POSTGRES_EXCLUSION_KEYS,
    'postgresql',
  );
  const method = excl.method ?? 'gist';
  if (!POSTGRES_EXCLUSION_METHODS.has(method)) {
    throw new DdlError(
      'invalidDefinition',
      `tables.${table}.exclusionConstraints.${key}: unsupported method '${String(method)}'`,
    );
  }
  if (!Array.isArray(excl.elements) || excl.elements.length === 0) {
    throw new DdlError(
      'invalidDefinition',
      `tables.${table}.exclusionConstraints.${key}: elements must be a non-empty array`,
    );
  }
  const elements = excl.elements.map((el, idx) =>
    assertSqlExpression(`tables.${table}.exclusionConstraints.${key}.elements[${idx}]`, el),
  );
  const where =
    excl.where !== undefined
      ? assertSqlExpression(`tables.${table}.exclusionConstraints.${key}.where`, excl.where)
      : undefined;

  return {
    kind: 'exclusion',
    table,
    key,
    objectName: managedObjectName(namespace, table, key, POSTGRES_MAX_IDENTIFIER_BYTES),
    method,
    elements,
    where,
    specDigest: specDigest([
      'postgresql',
      'exclusion',
      table,
      key,
      method,
      elements,
      where ?? null,
    ]),
  };
};

export const normalizePostgresInput = (input: PostgresDdlDefinition): NormalizedPostgresSpec => {
  assertNoUnknownKeys('defineDdl', input, POSTGRES_TOP_KEYS, 'postgresql');
  const namespace = assertNamespace(input.namespace);
  const schema = assertIdentifier('schema', input.schema ?? 'public');

  const extensions: string[] = [];
  const seenExtensions = new Set<string>();
  for (const ext of input.extensions ?? []) {
    const clean = assertIdentifier('extension name', ext).trim();
    if (!seenExtensions.has(clean)) {
      seenExtensions.add(clean);
      extensions.push(clean);
    }
  }

  const checks: NormalizedCheck[] = [];
  const expressionIndexes: NormalizedPostgresExpressionIndex[] = [];
  const exclusions: NormalizedPostgresExclusion[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const table = assertIdentifier('table name', tableName);
    assertNoUnknownKeys(`tables.${table}`, tableDef, POSTGRES_TABLE_KEYS, 'postgresql');
    checks.push(
      ...normalizeCheckConstraints(
        'postgresql',
        namespace,
        table,
        tableDef.checkConstraints,
        POSTGRES_MAX_IDENTIFIER_BYTES,
      ),
    );
    for (const [key, idx] of Object.entries(tableDef.expressionIndexes ?? {})) {
      expressionIndexes.push(normalizePostgresExpressionIndex(namespace, table, key, idx));
    }
    for (const [key, excl] of Object.entries(tableDef.exclusionConstraints ?? {})) {
      exclusions.push(normalizePostgresExclusion(namespace, table, key, excl));
    }
  }

  assertUniqueObjectNames(
    [
      ...checks.map((c) => ['checkConstraints', 'check', c] as const),
      ...exclusions.map((e) => ['exclusionConstraints', 'exclusion', e] as const),
      ...expressionIndexes.map((idx) => ['expressionIndexes', 'expressionIndex', idx] as const),
    ]
      .flatMap(([field, kind, object]) =>
        postgresNameClaimsOf(field, object.table, object.objectName).map((claim) => ({
          ...claim,
          label: `${kind} '${object.table}.${object.key}'`,
        })),
      )
      // Constraint names first, as before, so the same definition reports the same collision.
      .sort((a, b) => Number(a.scope === 'relation') - Number(b.scope === 'relation')),
  );

  return Object.freeze({
    namespace,
    schema,
    extensions: Object.freeze(extensions),
    checks,
    expressionIndexes,
    exclusions,
  });
};
