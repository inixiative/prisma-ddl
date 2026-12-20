import { quoteSqlLiteral } from '../naming';
import { indexByTableAndName, TableObjectMap } from '../reconcile';
import type { SqlConnection } from '../types';
import type { NormalizedPostgresSpec } from './normalize';
import { POSTGRES_TRIGGER_DEFINITION_EXPRESSION } from './render';

export type PostgresConstraintRow = {
  readonly tableName: string;
  readonly name: string;
  readonly constraintType: 'check' | 'exclusion';
  readonly validated: boolean;
  readonly definition: string;
  readonly comment: string | null;
};

export type PostgresIndexRow = {
  readonly tableName: string;
  readonly name: string;
  readonly isValid: boolean;
  readonly hasExpressions: boolean;
  readonly definition: string;
  readonly comment: string | null;
};

export type PostgresTriggerRow = {
  readonly tableName: string;
  readonly name: string;
  readonly functionName: string;
  readonly enabled: string;
  readonly definition: string;
  readonly comment: string | null;
};

export type PostgresFunctionRow = {
  readonly name: string;
  readonly comment: string | null;
};

export type PostgresCatalogSnapshot = {
  readonly extensions: ReadonlySet<string>;
  readonly constraints: readonly PostgresConstraintRow[];
  readonly indexes: readonly PostgresIndexRow[];
  readonly triggers: readonly PostgresTriggerRow[];
  readonly functions: readonly PostgresFunctionRow[];
};

const toBoolean = (value: unknown): boolean => value === true || value === 't' || value === 1;

export const isEnabledTriggerMode = (mode: string): boolean => mode === 'O' || mode === 'A';

export const indexPostgresCatalog = (catalog: PostgresCatalogSnapshot) => ({
  constraints: indexByTableAndName(
    catalog.constraints,
    (c) => c.tableName,
    (c) => c.name,
  ),
  indexes: new Map(catalog.indexes.map((i) => [i.name, i])),
  triggers: indexByTableAndName(
    catalog.triggers,
    (t) => t.tableName,
    (t) => t.name,
  ),
  functions: new Map(catalog.functions.map((f) => [f.name, f])),
});

export const declaredPostgresObjects = (spec: NormalizedPostgresSpec) => {
  const constraints = new TableObjectMap<true>();
  for (const c of spec.checks) constraints.set(c.table, c.objectName, true);
  for (const e of spec.exclusions) constraints.set(e.table, e.objectName, true);
  const indexes = new Set(spec.expressionIndexes.map((i) => i.objectName));
  const triggers = new TableObjectMap<true>();
  const functions = new Set<string>();
  for (const im of spec.immutables) {
    triggers.set(im.table, im.triggerName, true);
    functions.add(im.functionName);
  }
  return { constraints, indexes, triggers, functions };
};

/**
 * Evaluate a `pg_catalog` query with `search_path = 'pg_catalog'` so `pg_get_*def` emits
 * canonical schema-qualified definitions independent of the caller's `search_path`, and atomically
 * restores the caller's `search_path` in the same query.
 */
const queryWithCanonicalSearchPath = async (
  connection: SqlConnection,
  innerSql: string,
): Promise<Record<string, unknown>[]> => {
  const rows = await connection.query<{ items: unknown }>(`
    WITH _sp AS MATERIALIZED (
      SELECT
        pg_catalog.current_setting('search_path') AS prev,
        pg_catalog.set_config('search_path', 'pg_catalog', true) AS applied
    ),
    _rows AS MATERIALIZED (
      ${innerSql}
    ),
    _agg AS MATERIALIZED (
      SELECT COALESCE(pg_catalog.json_agg(_rows), '[]'::pg_catalog.json) AS items FROM _rows
    )
    SELECT _agg.items, pg_catalog.set_config('search_path', _sp.prev, true) AS _restored
    FROM _sp, _agg
  `);
  const raw = rows[0]?.items;
  if (Array.isArray(raw)) return raw as Record<string, unknown>[];
  if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>[];
  return [];
};

export const fetchPostgresCatalog = async (
  connection: SqlConnection,
  schema: string,
): Promise<PostgresCatalogSnapshot> => {
  const schemaLiteral = quoteSqlLiteral(schema);

  const extensionRows = await connection.query<{ extname: string }>(
    'SELECT extname FROM pg_catalog.pg_extension',
  );
  const extensions = new Set(extensionRows.map((row) => String(row.extname)));

  const constraintRows = await queryWithCanonicalSearchPath(
    connection,
    `
      SELECT
        r.relname AS "tableName",
        c.conname AS "name",
        c.contype::pg_catalog.text AS "contype",
        c.convalidated AS "validated",
        pg_catalog.pg_get_constraintdef(c.oid) AS "definition",
        pg_catalog.obj_description(c.oid, 'pg_constraint') AS "comment"
      FROM _sp, pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
      WHERE _sp.applied IS NOT NULL
        AND n.nspname = ${schemaLiteral}
        AND c.contype IN ('c', 'x')
      ORDER BY r.relname, c.conname
    `,
  );

  const indexRows = await queryWithCanonicalSearchPath(
    connection,
    `
      SELECT
        t.relname AS "tableName",
        i.relname AS "name",
        ix.indisvalid AS "isValid",
        (ix.indexprs IS NOT NULL) AS "hasExpressions",
        pg_catalog.pg_get_indexdef(i.oid) AS "definition",
        pg_catalog.obj_description(i.oid, 'pg_class') AS "comment"
      FROM _sp, pg_catalog.pg_index ix
      JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
      JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace
      WHERE _sp.applied IS NOT NULL
        AND n.nspname = ${schemaLiteral}
        AND NOT ix.indisprimary
      ORDER BY t.relname, i.relname
    `,
  );

  const triggerRows = await queryWithCanonicalSearchPath(
    connection,
    `
      SELECT
        r.relname AS "tableName",
        t.tgname AS "name",
        p.proname AS "functionName",
        t.tgenabled::pg_catalog.text AS "enabled",
        ${POSTGRES_TRIGGER_DEFINITION_EXPRESSION} AS "definition",
        pg_catalog.obj_description(t.oid, 'pg_trigger') AS "comment"
      FROM _sp, pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
      JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
      WHERE _sp.applied IS NOT NULL
        AND n.nspname = ${schemaLiteral}
        AND NOT t.tgisinternal
      ORDER BY r.relname, t.tgname
    `,
  );

  const functionRows = await connection.query<Record<string, unknown>>(`
    SELECT
      p.proname AS "name",
      pg_catalog.obj_description(p.oid, 'pg_proc') AS "comment"
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ${schemaLiteral}
      AND p.pronargs = 0
    ORDER BY p.proname
  `);

  return {
    extensions,
    constraints: constraintRows.map((row) => ({
      tableName: String(row.tableName),
      name: String(row.name),
      constraintType: String(row.contype) === 'x' ? 'exclusion' : 'check',
      validated: toBoolean(row.validated),
      definition: String(row.definition),
      comment: row.comment === null || row.comment === undefined ? null : String(row.comment),
    })),
    indexes: indexRows.map((row) => ({
      tableName: String(row.tableName),
      name: String(row.name),
      isValid: toBoolean(row.isValid),
      hasExpressions: toBoolean(row.hasExpressions),
      definition: String(row.definition),
      comment: row.comment === null || row.comment === undefined ? null : String(row.comment),
    })),
    triggers: triggerRows.map((row) => ({
      tableName: String(row.tableName),
      name: String(row.name),
      functionName: String(row.functionName),
      enabled: String(row.enabled),
      definition: String(row.definition),
      comment: row.comment === null || row.comment === undefined ? null : String(row.comment),
    })),
    functions: functionRows.map((row) => ({
      name: String(row.name),
      comment: row.comment === null || row.comment === undefined ? null : String(row.comment),
    })),
  };
};

export type PostgresSchemaIndexEntry = {
  readonly tableName: string;
  readonly isValid: boolean;
  readonly isPrimary: boolean;
  readonly definition: string;
};

/**
 * Fetch tables, all schema relation names, and ALL indexes (including primary-key indexes)
 * under canonical `search_path = 'pg_catalog'` for `prebuildPostgresConcurrentPrismaIndexes()`.
 */
export const fetchPostgresSchemaPrebuildState = async (
  connection: SqlConnection,
  schema: string,
): Promise<{
  readonly tables: ReadonlySet<string>;
  readonly relationNames: ReadonlySet<string>;
  readonly indexes: Map<string, PostgresSchemaIndexEntry>;
}> => {
  const schemaLiteral = quoteSqlLiteral(schema);
  const classRows = await connection.query<{ relname: string; relkind: string }>(`
    SELECT c.relname, c.relkind::pg_catalog.text AS relkind
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schemaLiteral}
  `);
  const tables = new Set<string>();
  const relationNames = new Set<string>();
  for (const row of classRows) {
    const name = String(row.relname);
    relationNames.add(name);
    if (row.relkind === 'r' || row.relkind === 'p') tables.add(name);
  }

  const indexRows = await queryWithCanonicalSearchPath(
    connection,
    `
      SELECT
        t.relname AS "tableName",
        i.relname AS "name",
        ix.indisvalid AS "isValid",
        ix.indisprimary AS "isPrimary",
        pg_catalog.pg_get_indexdef(i.oid) AS "definition"
      FROM _sp, pg_catalog.pg_index ix
      JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
      JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace
      WHERE _sp.applied IS NOT NULL
        AND n.nspname = ${schemaLiteral}
    `,
  );

  const indexes = new Map<string, PostgresSchemaIndexEntry>();
  for (const row of indexRows) {
    indexes.set(String(row.name), {
      tableName: String(row.tableName),
      isValid: toBoolean(row.isValid),
      isPrimary: toBoolean(row.isPrimary),
      definition: String(row.definition),
    });
  }

  return { tables, relationNames, indexes };
};

export const fetchPostgresSingleIndex = async (
  connection: SqlConnection,
  schema: string,
  indexName: string,
): Promise<PostgresSchemaIndexEntry | undefined> => {
  const rows = await queryWithCanonicalSearchPath(
    connection,
    `
      SELECT
        t.relname AS "tableName",
        ix.indisvalid AS "isValid",
        ix.indisprimary AS "isPrimary",
        pg_catalog.pg_get_indexdef(i.oid) AS "definition"
      FROM _sp, pg_catalog.pg_index ix
      JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
      JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace
      WHERE _sp.applied IS NOT NULL
        AND n.nspname = ${quoteSqlLiteral(schema)}
        AND i.relname = ${quoteSqlLiteral(indexName)}
    `,
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    tableName: String(row.tableName),
    isValid: toBoolean(row.isValid),
    isPrimary: toBoolean(row.isPrimary),
    definition: String(row.definition),
  };
};

export const fetchPostgresIndexHasExpressions = async (
  connection: SqlConnection,
  schema: string,
  indexName: string,
): Promise<boolean> => {
  const rows = await connection.query<{ hasExpressions: unknown }>(`
    SELECT (ix.indexprs IS NOT NULL) AS "hasExpressions"
    FROM pg_catalog.pg_index ix
    JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace
    WHERE n.nspname = ${quoteSqlLiteral(schema)} AND i.relname = ${quoteSqlLiteral(indexName)}
  `);
  return rows[0] ? toBoolean(rows[0].hasExpressions) : false;
};
