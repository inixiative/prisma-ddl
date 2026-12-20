import { createHash } from 'node:crypto';
import { dollarQuoteTag, formatMarkerPrefix, quoteDouble, quoteSqlLiteral } from '../naming';
import type { NormalizedCheck } from '../reconcile';
import type { NormalizedPostgresExclusion, NormalizedPostgresExpressionIndex } from './normalize';

/** 32-hex MD5 matching PostgreSQL's built-in `pg_catalog.md5(...)` function for catalog digests. */
export const postgresCatalogDigest = (catalogDefinition: string): string =>
  createHash('md5').update(catalogDefinition).digest('hex');

const qualifiedTable = (schema: string, table: string): string =>
  `${quoteDouble(schema)}.${quoteDouble(table)}`;

const wrapDoBlock = (body: string): string => {
  const tag = dollarQuoteTag(body);
  return `DO ${tag}\n${body}\n${tag};`;
};

export const renderPostgresExtensionSql = (extensionName: string): string =>
  `CREATE EXTENSION IF NOT EXISTS ${quoteDouble(extensionName)};`;

export const renderPostgresCheckAddSql = (
  schema: string,
  check: NormalizedCheck,
  notValid: boolean,
): string =>
  `ALTER TABLE ${qualifiedTable(schema, check.table)} ADD CONSTRAINT ${quoteDouble(check.objectName)} CHECK (${check.expression})${notValid ? ' NOT VALID' : ''};`;

export const renderPostgresCheckValidateSql = (schema: string, check: NormalizedCheck): string =>
  `ALTER TABLE ${qualifiedTable(schema, check.table)} VALIDATE CONSTRAINT ${quoteDouble(check.objectName)};`;

export const renderPostgresConstraintDropSql = (
  schema: string,
  table: string,
  objectName: string,
): string =>
  `ALTER TABLE ${qualifiedTable(schema, table)} DROP CONSTRAINT IF EXISTS ${quoteDouble(objectName)};`;

export const renderPostgresExpressionIndexCreateSql = (
  schema: string,
  idx: NormalizedPostgresExpressionIndex,
  concurrent: boolean,
): string => {
  const uniquePart = idx.unique ? 'UNIQUE ' : '';
  const concurrentPart = concurrent ? 'CONCURRENTLY ' : '';
  const opClassPart = idx.operatorClass ? ` ${idx.operatorClass}` : '';
  const wherePart = idx.where ? ` WHERE (${idx.where})` : '';
  return `CREATE ${uniquePart}INDEX ${concurrentPart}${quoteDouble(idx.objectName)} ON ${qualifiedTable(schema, idx.table)} USING ${idx.method} ((${idx.expression})${opClassPart})${wherePart};`;
};

export const renderPostgresIndexDropSql = (
  schema: string,
  indexName: string,
  concurrent: boolean,
): string =>
  `DROP INDEX ${concurrent ? 'CONCURRENTLY ' : ''}IF EXISTS ${quoteDouble(schema)}.${quoteDouble(indexName)};`;

export const renderPostgresExclusionAddSql = (
  schema: string,
  excl: NormalizedPostgresExclusion,
): string => {
  const wherePart = excl.where ? ` WHERE (${excl.where})` : '';
  return `ALTER TABLE ${qualifiedTable(schema, excl.table)} ADD CONSTRAINT ${quoteDouble(excl.objectName)} EXCLUDE USING ${excl.method} (${excl.elements.join(', ')})${wherePart};`;
};

/**
 * Atomic `DO` block used by BOTH `sync()` and migrations to compute `md5(pg_get_constraintdef)`
 * under `search_path = 'pg_catalog'` (restoring caller `search_path`) and stamp `COMMENT ON CONSTRAINT`.
 */
export const renderPostgresConstraintMarkerBlock = (
  namespace: string,
  schema: string,
  item: NormalizedCheck | NormalizedPostgresExclusion,
): string => {
  const prefix = formatMarkerPrefix(namespace, item.kind, item.key, item.specDigest);
  const body = [
    "DECLARE _def pg_catalog.text; _old_sp pg_catalog.text := pg_catalog.current_setting('search_path');",
    'BEGIN',
    "  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);",
    '  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO STRICT _def',
    '  FROM pg_catalog.pg_constraint c',
    '  JOIN pg_catalog.pg_class r ON r.oid = c.conrelid',
    '  JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace',
    `  WHERE n.nspname = ${quoteSqlLiteral(schema)} AND r.relname = ${quoteSqlLiteral(item.table)} AND c.conname = ${quoteSqlLiteral(item.objectName)};`,
    "  PERFORM pg_catalog.set_config('search_path', _old_sp, true);",
    `  EXECUTE pg_catalog.format('COMMENT ON CONSTRAINT %I ON %I.%I IS %L', ${quoteSqlLiteral(item.objectName)}, ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(item.table)}, ${quoteSqlLiteral(prefix)} || pg_catalog.md5(_def));`,
    'END;',
  ].join('\n');
  return wrapDoBlock(body);
};

/**
 * Atomic `DO` block used by BOTH `sync()` and migrations to enforce `ix.indexprs IS NOT NULL`
 * and stamp `COMMENT ON INDEX` under canonical `search_path = 'pg_catalog'`.
 */
export const renderPostgresIndexMarkerBlock = (
  namespace: string,
  schema: string,
  idx: NormalizedPostgresExpressionIndex,
): string => {
  const prefix = formatMarkerPrefix(namespace, 'expressionIndex', idx.key, idx.specDigest);
  const body = [
    "DECLARE _def pg_catalog.text; _has_expr pg_catalog.bool; _old_sp pg_catalog.text := pg_catalog.current_setting('search_path');",
    'BEGIN',
    "  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);",
    '  SELECT pg_catalog.pg_get_indexdef(i.oid), (ix.indexprs IS NOT NULL) INTO STRICT _def, _has_expr',
    '  FROM pg_catalog.pg_index ix',
    '  JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid',
    '  JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace',
    `  WHERE n.nspname = ${quoteSqlLiteral(schema)} AND i.relname = ${quoteSqlLiteral(idx.objectName)};`,
    "  PERFORM pg_catalog.set_config('search_path', _old_sp, true);",
    '  IF NOT _has_expr THEN',
    `    RAISE EXCEPTION 'Expression index %.% folded to a plain-column index (pg_index.indexprs IS NULL)', ${quoteSqlLiteral(idx.table)}, ${quoteSqlLiteral(idx.key)};`,
    '  END IF;',
    `  EXECUTE pg_catalog.format('COMMENT ON INDEX %I.%I IS %L', ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(idx.objectName)}, ${quoteSqlLiteral(prefix)} || pg_catalog.md5(_def));`,
    'END;',
  ].join('\n');
  return wrapDoBlock(body);
};
