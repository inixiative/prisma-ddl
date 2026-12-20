import { DdlError } from '../errors';
import {
  assertIdentifier,
  assertNamespace,
  assertNoUnknownKeys,
  assertOperatorClass,
  assertSettingName,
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
import type {
  PostgresDdlInput,
  PostgresExclusionConstraint,
  PostgresExpressionIndex,
  PostgresImmutableOperation,
  PostgresImmutablePolicy,
  PostgresIndexMethod,
} from './types';

export const POSTGRES_MAX_IDENTIFIER_BYTES = 63;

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

export type NormalizedPostgresImmutable = {
  readonly kind: 'immutable';
  readonly table: string;
  readonly key: 'immutable';
  readonly triggerName: string;
  readonly functionName: string;
  readonly allowTruncate: boolean;
  readonly allowWhenSetting?: {
    readonly setting: string;
    readonly operations: readonly PostgresImmutableOperation[];
  };
  readonly specDigest: string;
};

export type NormalizedPostgresSpec = {
  readonly namespace: string;
  readonly schema: string;
  readonly extensions: readonly string[];
  readonly checks: readonly NormalizedCheck[];
  readonly expressionIndexes: readonly NormalizedPostgresExpressionIndex[];
  readonly exclusions: readonly NormalizedPostgresExclusion[];
  readonly immutables: readonly NormalizedPostgresImmutable[];
};

const POSTGRES_TOP_KEYS = new Set(['namespace', 'schema', 'extensions', 'tables']);
const POSTGRES_TABLE_KEYS = new Set([
  'checkConstraints',
  'expressionIndexes',
  'exclusionConstraints',
  'immutable',
]);
const POSTGRES_INDEX_KEYS = new Set(['expression', 'method', 'unique', 'where', 'operatorClass']);
const POSTGRES_INDEX_METHODS = new Set<PostgresIndexMethod>(['btree', 'gin', 'gist', 'hash']);
const POSTGRES_EXCLUSION_KEYS = new Set(['method', 'elements', 'where']);
const POSTGRES_EXCLUSION_METHODS = new Set<'gist' | 'spgist'>(['gist', 'spgist']);
const POSTGRES_IMMUTABLE_KEYS = new Set(['allowTruncate', 'allowWhenSetting']);
const POSTGRES_IMMUTABLE_EXCEPTION_KEYS = new Set(['setting', 'operations']);
const POSTGRES_IMMUTABLE_OPERATIONS = new Set<PostgresImmutableOperation>([
  'update',
  'delete',
  'truncate',
]);

const normalizePostgresExpressionIndex = (
  namespace: string,
  table: string,
  key: string,
  idx: PostgresExpressionIndex,
): NormalizedPostgresExpressionIndex => {
  assertSimpleSqlName(`tables.${table}.expressionIndexes key`, key);
  assertNoUnknownKeys(
    `tables.${table}.expressionIndexes.${key}`,
    idx as Record<string, unknown>,
    POSTGRES_INDEX_KEYS,
    'postgresql',
  );
  const method = idx.method ?? 'btree';
  if (!POSTGRES_INDEX_METHODS.has(method)) {
    throw new DdlError(
      'invalid_definition',
      `tables.${table}.expressionIndexes.${key}: unsupported method '${String(method)}'`,
    );
  }
  const unique = idx.unique ?? false;
  if (unique && method !== 'btree') {
    throw new DdlError(
      'invalid_definition',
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
    excl as Record<string, unknown>,
    POSTGRES_EXCLUSION_KEYS,
    'postgresql',
  );
  const method = excl.method ?? 'gist';
  if (!POSTGRES_EXCLUSION_METHODS.has(method)) {
    throw new DdlError(
      'invalid_definition',
      `tables.${table}.exclusionConstraints.${key}: unsupported method '${String(method)}'`,
    );
  }
  if (!Array.isArray(excl.elements) || excl.elements.length === 0) {
    throw new DdlError(
      'invalid_definition',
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

const normalizePostgresImmutable = (
  namespace: string,
  table: string,
  policy: PostgresImmutablePolicy,
): NormalizedPostgresImmutable => {
  let allowTruncate = false;
  let allowWhenSetting: NormalizedPostgresImmutable['allowWhenSetting'];

  if (policy !== true) {
    assertNoUnknownKeys(
      `tables.${table}.immutable`,
      policy as Record<string, unknown>,
      POSTGRES_IMMUTABLE_KEYS,
      'postgresql',
    );
    allowTruncate = policy.allowTruncate ?? false;
    if (policy.allowWhenSetting) {
      assertNoUnknownKeys(
        `tables.${table}.immutable.allowWhenSetting`,
        policy.allowWhenSetting as Record<string, unknown>,
        POSTGRES_IMMUTABLE_EXCEPTION_KEYS,
        'postgresql',
      );
      const setting = assertSettingName(policy.allowWhenSetting.setting);
      const operations = normalizeImmutableOperations(
        `tables.${table}.immutable.allowWhenSetting.operations`,
        policy.allowWhenSetting.operations,
        POSTGRES_IMMUTABLE_OPERATIONS,
      );
      if (allowTruncate && operations.includes('truncate')) {
        throw new DdlError(
          'invalid_definition',
          `tables.${table}.immutable: cannot combine allowTruncate: true with allowWhenSetting.operations containing 'truncate'`,
        );
      }
      allowWhenSetting = { setting, operations };
    }
  }

  return {
    kind: 'immutable',
    table,
    key: 'immutable',
    triggerName: managedObjectName(
      namespace,
      table,
      'immutable',
      POSTGRES_MAX_IDENTIFIER_BYTES,
      '_trg',
    ),
    functionName: managedObjectName(
      namespace,
      table,
      'immutable',
      POSTGRES_MAX_IDENTIFIER_BYTES,
      '_fn',
    ),
    allowTruncate,
    allowWhenSetting,
    specDigest: specDigest([
      'postgresql',
      'immutable',
      table,
      allowTruncate,
      allowWhenSetting ?? null,
    ]),
  };
};

export const normalizePostgresInput = (input: PostgresDdlInput): NormalizedPostgresSpec => {
  assertNoUnknownKeys(
    'defineDdl',
    input as Record<string, unknown>,
    POSTGRES_TOP_KEYS,
    'postgresql',
  );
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
  const immutables: NormalizedPostgresImmutable[] = [];

  for (const [tableName, tableDef] of Object.entries(input.tables ?? {})) {
    const table = assertIdentifier('table name', tableName);
    assertNoUnknownKeys(
      `tables.${table}`,
      tableDef as Record<string, unknown>,
      POSTGRES_TABLE_KEYS,
      'postgresql',
    );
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
    if (tableDef.immutable !== undefined) {
      immutables.push(normalizePostgresImmutable(namespace, table, tableDef.immutable));
    }
  }

  assertUniqueObjectNames([
    ...checks.map((c) => ({
      scope: `constraint:${c.table}`,
      name: c.objectName,
      label: `check '${c.table}.${c.key}'`,
    })),
    ...exclusions.map((e) => ({
      scope: `constraint:${e.table}`,
      name: e.objectName,
      label: `exclusion '${e.table}.${e.key}'`,
    })),
    ...exclusions.map((e) => ({
      scope: 'relation',
      name: e.objectName,
      label: `exclusion '${e.table}.${e.key}'`,
    })),
    ...expressionIndexes.map((idx) => ({
      scope: 'relation',
      name: idx.objectName,
      label: `expressionIndex '${idx.table}.${idx.key}'`,
    })),
    ...immutables.map((im) => ({
      scope: `trigger:${im.table}`,
      name: im.triggerName,
      label: `immutable trigger '${im.table}'`,
    })),
    ...immutables.map((im) => ({
      scope: 'function',
      name: im.functionName,
      label: `immutable function '${im.table}'`,
    })),
  ]);

  return Object.freeze({
    namespace,
    schema,
    extensions: Object.freeze(extensions),
    checks,
    expressionIndexes,
    exclusions,
    immutables,
  });
};
