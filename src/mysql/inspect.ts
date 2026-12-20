import { DdlError } from '../errors';
import { quoteMysqlLiteral } from '../naming';
import { indexByTableAndName, TableObjectMap } from '../reconcile';
import type { SqlConnection } from '../types';
import type { NormalizedMysqlSpec } from './normalize';

export type MysqlCheckRow = {
  readonly tableName: string;
  readonly name: string;
  readonly enforced: boolean;
  readonly clause: string;
};

export type MysqlIndexKeyPart =
  | { readonly kind: 'expression'; readonly value: string }
  | { readonly kind: 'column'; readonly value: string };

export type MysqlIndexRow = {
  readonly tableName: string;
  readonly name: string;
  readonly isUnique: boolean;
  readonly hasExpressions: boolean;
  readonly keyParts: readonly MysqlIndexKeyPart[];
  readonly comment: string;
};

export type MysqlTriggerRow = {
  readonly tableName: string;
  readonly name: string;
  readonly timing: string;
  readonly event: string;
  readonly statement: string;
};

export type MysqlCatalogSnapshot = {
  readonly schema: string;
  readonly checks: readonly MysqlCheckRow[];
  readonly indexes: readonly MysqlIndexRow[];
  readonly triggers: readonly MysqlTriggerRow[];
};

const parseMysqlVersion = (raw: string): [number, number, number] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const isVersionAtLeast = (
  actual: [number, number, number],
  min: [number, number, number],
): boolean => {
  if (actual[0] !== min[0]) return actual[0] > min[0];
  if (actual[1] !== min[1]) return actual[1] > min[1];
  return actual[2] >= min[2];
};

export const assertMysqlVersionSupports = (
  version: string,
  needsChecks: boolean,
  needsExpressionIndexes: boolean,
): {
  readonly isMariaDb: boolean;
  readonly supportsChecks: boolean;
  readonly supportsExpressionIndexes: boolean;
} => {
  const parsed = parseMysqlVersion(version);
  if (!parsed) {
    throw new DdlError(
      'unsupported_dialect_feature',
      `Unable to parse MySQL server version '${version}'`,
    );
  }
  if (/mariadb/i.test(version)) {
    const supportsChecks = isVersionAtLeast(parsed, [10, 2, 1]);
    if (needsExpressionIndexes) {
      throw new DdlError(
        'unsupported_dialect_feature',
        `MariaDB (${version}) does not support MySQL 8 functional index key parts; use generated columns instead`,
      );
    }
    if (needsChecks && !supportsChecks) {
      throw new DdlError(
        'unsupported_dialect_feature',
        `MariaDB (${version}) does not enforce CHECK constraints (requires MariaDB >= 10.2.1)`,
      );
    }
    return { isMariaDb: true, supportsChecks, supportsExpressionIndexes: false };
  }

  const supportsChecks = isVersionAtLeast(parsed, [8, 0, 16]);
  const supportsExpressionIndexes = isVersionAtLeast(parsed, [8, 0, 13]);
  if (needsChecks && !supportsChecks) {
    throw new DdlError(
      'unsupported_dialect_feature',
      `MySQL ${version} does not enforce CHECK constraints (requires MySQL >= 8.0.16)`,
    );
  }
  if (needsExpressionIndexes && !supportsExpressionIndexes) {
    throw new DdlError(
      'unsupported_dialect_feature',
      `MySQL ${version} does not support functional key part expression indexes (requires MySQL >= 8.0.13)`,
    );
  }
  return { isMariaDb: false, supportsChecks, supportsExpressionIndexes };
};

export const indexMysqlCatalog = (catalog: MysqlCatalogSnapshot) => ({
  checks: indexByTableAndName(
    catalog.checks,
    (c) => c.tableName,
    (c) => c.name,
    { caseInsensitiveTable: true },
  ),
  indexes: indexByTableAndName(
    catalog.indexes,
    (i) => i.tableName,
    (i) => i.name,
    { caseInsensitiveTable: true },
  ),
  triggers: new Map(catalog.triggers.map((t) => [t.name, t])),
});

export const declaredMysqlObjects = (spec: NormalizedMysqlSpec) => {
  const checks = new TableObjectMap<true>({ caseInsensitiveTable: true });
  for (const c of spec.checks) checks.set(c.table, c.objectName, true);
  const indexes = new TableObjectMap<true>({ caseInsensitiveTable: true });
  for (const idx of spec.expressionIndexes) indexes.set(idx.table, idx.objectName, true);
  const triggers = new Set(
    spec.immutables.flatMap((im) => [im.updateTriggerName, im.deleteTriggerName]),
  );
  return { checks, indexes, triggers };
};

export const fetchMysqlCatalog = async (
  connection: SqlConnection,
  options: {
    readonly explicitSchema?: string;
    readonly needsChecks: boolean;
    readonly needsExpressionIndexes: boolean;
  },
): Promise<MysqlCatalogSnapshot> => {
  const metaRows = await connection.query<{ version: string; db: string | null }>(
    'SELECT VERSION() AS version, DATABASE() AS db',
  );
  const version = String(metaRows[0]?.version ?? '');
  const capabilities = assertMysqlVersionSupports(
    version,
    options.needsChecks,
    options.needsExpressionIndexes,
  );
  const schema = options.explicitSchema ?? (metaRows[0]?.db ? String(metaRows[0].db) : '');
  if (!schema) {
    throw new DdlError(
      'invalid_definition',
      'MySQL connection has no active DATABASE(); pass schema explicitly in defineDdl({ schema })',
    );
  }
  const schemaLiteral = quoteMysqlLiteral(schema);

  let checks: MysqlCheckRow[] = [];
  if (capabilities.supportsChecks) {
    const checkRows = capabilities.isMariaDb
      ? await connection.query<Record<string, unknown>>(`
          SELECT
            TABLE_NAME AS tableName,
            CONSTRAINT_NAME AS name,
            'YES' AS enforced,
            CHECK_CLAUSE AS clause
          FROM information_schema.CHECK_CONSTRAINTS
          WHERE CONSTRAINT_SCHEMA = ${schemaLiteral}
          ORDER BY TABLE_NAME, CONSTRAINT_NAME
        `)
      : await connection.query<Record<string, unknown>>(`
          SELECT
            tc.TABLE_NAME AS tableName,
            tc.CONSTRAINT_NAME AS name,
            tc.ENFORCED AS enforced,
            cc.CHECK_CLAUSE AS clause
          FROM information_schema.TABLE_CONSTRAINTS tc
          JOIN information_schema.CHECK_CONSTRAINTS cc
            ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
           AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
          WHERE tc.CONSTRAINT_SCHEMA = ${schemaLiteral}
            AND tc.CONSTRAINT_TYPE = 'CHECK'
          ORDER BY tc.TABLE_NAME, tc.CONSTRAINT_NAME
        `);
    checks = checkRows.map((row) => ({
      tableName: String(row.tableName),
      name: String(row.name),
      enforced: String(row.enforced).toUpperCase() === 'YES',
      clause: String(row.clause ?? ''),
    }));
  }

  const indexes: MysqlIndexRow[] = [];
  if (capabilities.supportsExpressionIndexes) {
    const statRows = await connection.query<Record<string, unknown>>(`
      SELECT
        TABLE_NAME AS tableName,
        INDEX_NAME AS name,
        NON_UNIQUE AS nonUnique,
        COLUMN_NAME AS columnName,
        EXPRESSION AS expression,
        INDEX_COMMENT AS comment
      FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ${schemaLiteral}
        AND INDEX_NAME <> 'PRIMARY'
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
    `);

    const indexMap = new TableObjectMap<{
      tableName: string;
      name: string;
      isUnique: boolean;
      hasExpressions: boolean;
      keyParts: MysqlIndexKeyPart[];
      comment: string;
    }>({ caseInsensitiveTable: true });

    for (const row of statRows) {
      const tableName = String(row.tableName);
      const name = String(row.name);
      const expr =
        row.expression !== null && row.expression !== undefined && String(row.expression) !== ''
          ? String(row.expression)
          : null;
      const keyPart: MysqlIndexKeyPart =
        expr !== null
          ? { kind: 'expression', value: expr }
          : { kind: 'column', value: String(row.columnName ?? '') };

      const existing = indexMap.entry(tableName, name);
      if (existing) {
        if (expr !== null) existing.hasExpressions = true;
        existing.keyParts.push(keyPart);
      } else {
        const entry = {
          tableName,
          name,
          isUnique: Number(row.nonUnique) === 0,
          hasExpressions: expr !== null,
          keyParts: [keyPart],
          comment: String(row.comment ?? ''),
        };
        indexMap.set(tableName, name, entry);
        indexes.push(entry);
      }
    }
  }

  const triggerRows = await connection.query<Record<string, unknown>>(`
    SELECT
      EVENT_OBJECT_TABLE AS tableName,
      TRIGGER_NAME AS name,
      ACTION_TIMING AS timing,
      EVENT_MANIPULATION AS event,
      ACTION_STATEMENT AS statement
    FROM information_schema.TRIGGERS
    WHERE TRIGGER_SCHEMA = ${schemaLiteral}
    ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME
  `);

  return {
    schema,
    checks,
    indexes,
    triggers: triggerRows.map((row) => ({
      tableName: String(row.tableName),
      name: String(row.name),
      timing: String(row.timing ?? ''),
      event: String(row.event ?? ''),
      statement: String(row.statement ?? ''),
    })),
  };
};

export const fetchMysqlIndexHasExpressions = async (
  connection: SqlConnection,
  schema: string,
  table: string,
  indexName: string,
): Promise<boolean> => {
  const rows = await connection.query<{ expression: string | null }>(`
    SELECT EXPRESSION AS expression
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = ${quoteMysqlLiteral(schema)}
      AND LOWER(TABLE_NAME) = ${quoteMysqlLiteral(table.toLowerCase())}
      AND INDEX_NAME = ${quoteMysqlLiteral(indexName)}
  `);
  return rows.some(
    (row) =>
      row.expression !== null && row.expression !== undefined && String(row.expression) !== '',
  );
};
