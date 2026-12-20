import { createHash } from 'node:crypto';
import { dollarQuoteTag, formatMarker, quoteDouble, quoteSqlLiteral } from '../naming';
import { type ParsedPrismaIndex, toProbeIndexSql } from '../prismaMigrations';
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
  const prefix = `${formatMarker(namespace, item.kind, item.key, item.specDigest)}:`;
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
  const prefix = `${formatMarker(namespace, 'expressionIndex', idx.key, idx.specDigest)}:`;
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

const PROBE_INDEX = 'ixddl_probe_index';

/** The message `renderPostgresIndexMatchBlock` raises with when the two indexes differ. */
export const INDEX_DIFFERS = 'prisma-ddl: existing index differs from the pending one';

/**
 * Let PostgreSQL decide whether the existing index is the one `index` would create: build that one
 * on an empty temporary copy of the table, then compare the two catalog entries. Raises
 * `INDEX_DIFFERS` when they are not the same, and leaves nothing behind either way.
 */
export const renderPostgresIndexMatchBlock = (schema: string, index: ParsedPrismaIndex): string => {
  const existing = quoteSqlLiteral(`${quoteDouble(schema)}.${quoteDouble(index.indexName)}`);
  // Named as the real table, because an index expression may qualify a column with it.
  const probeTable = `pg_temp.${quoteDouble(index.table)}`;
  const probe = quoteSqlLiteral(`pg_temp.${quoteDouble(PROBE_INDEX)}`);
  const body = [
    'DECLARE _same pg_catalog.bool := false;',
    'BEGIN',
    `  CREATE TEMPORARY TABLE ${quoteDouble(index.table)} (LIKE ${qualifiedTable(schema, index.table)});`,
    '  BEGIN',
    `    EXECUTE ${quoteSqlLiteral(toProbeIndexSql(index, PROBE_INDEX, probeTable))};`,
    '    SELECT pg_catalog.count(DISTINCT pg_catalog.jsonb_build_array(',
    '      i.relam::pg_catalog.text, i.reloptions, ix.indisunique, ix.indimmediate, ix.indisexclusion, ix.indnkeyatts,',
    '      ix.indclass::pg_catalog.text, ix.indcollation::pg_catalog.text, ix.indoption::pg_catalog.text,',
    "      pg_catalog.to_jsonb(ix) -> 'indnullsnotdistinct',",
    '      (SELECT pg_catalog.array_agg(pg_catalog.pg_get_indexdef(ix.indexrelid, k, false) ORDER BY k)',
    '       FROM pg_catalog.generate_series(1, ix.indnatts::pg_catalog.int4) k),',
    '      (SELECT pg_catalog.jsonb_agg(a.attoptions ORDER BY a.attnum)',
    '       FROM pg_catalog.pg_attribute a WHERE a.attrelid = ix.indexrelid),',
    '      pg_catalog.pg_get_expr(ix.indpred, ix.indrelid)',
    '    )) = 1 INTO _same',
    '    FROM pg_catalog.pg_index ix JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid',
    `    WHERE i.oid IN (${existing}::pg_catalog.regclass, ${probe}::pg_catalog.regclass);`,
    '  EXCEPTION WHEN undefined_column THEN',
    '    _same := false;',
    '  END;',
    `  DROP TABLE ${probeTable};`,
    `  IF NOT _same THEN RAISE EXCEPTION ${quoteSqlLiteral(INDEX_DIFFERS)}; END IF;`,
    'END;',
  ].join('\n');
  return wrapDoBlock(body);
};
