import { DdlError } from '../errors';
import { managedPrefix, type ParsedMarker, quoteMysqlLiteral } from '../naming';
import {
  indexByTableAndName,
  type NormalizedCheck,
  parseOwnedMarker,
  TableObjectMap,
} from '../reconcile';
import type { NameLookup, SqlConnection } from '../types';
import type { NormalizedMysqlExpressionIndex, NormalizedMysqlSpec } from './normalize';
import { normalizeMysqlClause } from './render';
import type { MysqlIndexKeyPart } from './types';

export type MysqlCheckRow = {
  readonly tableName: string;
  readonly name: string;
  readonly enforced: boolean;
  readonly clause: string;
};

export type MysqlIndexRow = {
  readonly tableName: string;
  readonly name: string;
  readonly isUnique: boolean;
  readonly hasExpressions: boolean;
  readonly keyParts: readonly MysqlIndexKeyPart[];
  readonly comment: string;
};

export type MysqlCatalogSnapshot = {
  readonly schema: string;
  readonly checks: readonly MysqlCheckRow[];
  readonly indexes: readonly MysqlIndexRow[];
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
  readonly supportsChecks: boolean;
  readonly supportsExpressionIndexes: boolean;
} => {
  const parsed = parseMysqlVersion(version);
  if (!parsed) {
    throw new DdlError(
      'unsupportedDialectFeature',
      `Unable to parse MySQL server version '${version}'`,
    );
  }
  if (/mariadb/i.test(version)) {
    throw new DdlError(
      'unsupportedDialectFeature',
      `MariaDB (${version}) is not supported: it has no DROP CHECK and no functional index key parts`,
    );
  }

  const supportsChecks = isVersionAtLeast(parsed, [8, 0, 16]);
  const supportsExpressionIndexes = isVersionAtLeast(parsed, [8, 0, 13]);
  if (needsChecks && !supportsChecks) {
    throw new DdlError(
      'unsupportedDialectFeature',
      `MySQL ${version} does not enforce CHECK constraints (requires MySQL >= 8.0.16)`,
    );
  }
  if (needsExpressionIndexes && !supportsExpressionIndexes) {
    throw new DdlError(
      'unsupportedDialectFeature',
      `MySQL ${version} does not support functional key part expression indexes (requires MySQL >= 8.0.13)`,
    );
  }
  return { supportsChecks, supportsExpressionIndexes };
};

const comparableKeyPart = (part: MysqlIndexKeyPart): string =>
  'column' in part
    ? `column:${part.column.toLowerCase()}`
    : `expression:${normalizeMysqlClause(part.expression)}`;

const matchesMysqlIndexKeyParts = (
  row: MysqlIndexRow,
  idx: NormalizedMysqlExpressionIndex,
): boolean =>
  row.keyParts.length === idx.keyParts.length &&
  row.keyParts.every((part, position) => {
    const declared = idx.keyParts[position];
    return declared !== undefined && comparableKeyPart(part) === comparableKeyPart(declared);
  });

/** A key part; a prefix or descending one, which no declaration makes, keeps its suffix so it matches none. */
const keyPartOf = (row: Record<string, unknown>, expression: string | null): MysqlIndexKeyPart => {
  const direction = row.direction === 'D' ? ' DESC' : '';
  if (expression !== null) return { expression: `${expression}${direction}` };
  const prefix = row.prefixLength === null ? '' : `(${String(row.prefixLength)})`;
  return { column: `${String(row.columnName ?? '')}${prefix}${direction}` };
};

/** What this namespace owns and `spec` does not declare on that table. */
export const orphanedMysqlObjects = (
  catalog: MysqlCatalogSnapshot,
  { namespace, checks, expressionIndexes }: NormalizedMysqlSpec,
) => {
  const declaredChecks = indexByTableAndName(
    checks,
    (c) => c.table,
    (c) => c.objectName,
    { caseInsensitive: true },
  );
  const declaredIndexes = indexByTableAndName(
    expressionIndexes,
    (i) => i.table,
    (i) => i.objectName,
    { caseInsensitive: true },
  );
  return {
    checks: catalog.checks.filter(
      (c) =>
        c.name.startsWith(managedPrefix(namespace)) && !declaredChecks.has(c.tableName, c.name),
    ),
    indexes: catalog.indexes.filter(
      (i) =>
        parseOwnedMarker(i.name, i.comment, namespace, 'expressionIndex') &&
        !declaredIndexes.has(i.tableName, i.name),
    ),
  };
};

/** Finds declared objects by name, or says what has the name instead. */
export const makeMysqlLookup = (catalog: MysqlCatalogSnapshot, spec: NormalizedMysqlSpec) => {
  // Check names are unique per database, index names per table; both ignore case.
  const checks = new Map(catalog.checks.map((c) => [c.name.toLowerCase(), c]));
  const indexes = indexByTableAndName(
    catalog.indexes,
    (i) => i.tableName,
    (i) => i.name,
    { caseInsensitive: true },
  );
  const orphaned = orphanedMysqlObjects(catalog, spec);

  return {
    check: (item: NormalizedCheck): NameLookup<MysqlCheckRow> => {
      const row = checks.get(item.objectName.toLowerCase());
      if (!row) return {};
      if (orphaned.checks.includes(row)) return { heldBy: 'orphan' };
      return row.name.startsWith(managedPrefix(spec.namespace)) ? { row } : { heldBy: 'unowned' };
    },
    index: (item: NormalizedMysqlExpressionIndex): MysqlIndexRow | undefined =>
      indexes.entry(item.table, item.objectName),
  };
};

export const matchesMysqlCheck = (row: MysqlCheckRow, check: NormalizedCheck): boolean =>
  row.name === check.objectName &&
  normalizeMysqlClause(row.clause) === normalizeMysqlClause(check.expression);

export const mysqlIndexDrift = (
  marker: ParsedMarker,
  row: MysqlIndexRow,
  idx: NormalizedMysqlExpressionIndex,
): 'specDrift' | 'catalogDrift' | undefined => {
  if (marker.specDigest !== idx.specDigest) return 'specDrift';
  if (row.isUnique !== idx.unique || !matchesMysqlIndexKeyParts(row, idx)) return 'catalogDrift';
  return undefined;
};

export const fetchMysqlCatalog = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<MysqlCatalogSnapshot> => {
  const metaRows = await connection.query<{ version: string; db: string | null }>(
    'SELECT VERSION() AS version, DATABASE() AS db',
  );
  const version = String(metaRows[0]?.version ?? '');
  const capabilities = assertMysqlVersionSupports(
    version,
    spec.checks.length > 0,
    spec.expressionIndexes.length > 0,
  );
  const schema = spec.schema ?? (metaRows[0]?.db ? String(metaRows[0].db) : '');
  if (!schema) {
    throw new DdlError(
      'invalidDefinition',
      'MySQL connection has no active DATABASE(); pass schema explicitly in defineDdl({ schema })',
    );
  }
  const schemaLiteral = quoteMysqlLiteral(schema);

  let checks: MysqlCheckRow[] = [];
  if (capabilities.supportsChecks) {
    const checkRows = await connection.query<Record<string, unknown>>(`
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
        SUB_PART AS prefixLength,
        COLLATION AS direction,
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
    }>({ caseInsensitive: true });

    for (const row of statRows) {
      const tableName = String(row.tableName);
      const name = String(row.name);
      const expr =
        row.expression !== null && row.expression !== undefined && String(row.expression) !== ''
          ? String(row.expression)
          : null;
      const keyPart = keyPartOf(row, expr);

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

  return {
    schema,
    checks,
    indexes,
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
