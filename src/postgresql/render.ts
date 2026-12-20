import { createHash } from 'node:crypto';
import { dollarQuoteTag, formatMarkerPrefix, quoteDouble, quoteSqlLiteral } from '../naming';
import type { NormalizedCheck } from '../reconcile';
import type {
  NormalizedPostgresExclusion,
  NormalizedPostgresExpressionIndex,
  NormalizedPostgresImmutable,
} from './normalize';

/**
 * Full canonical PostgreSQL trigger + function definition expression evaluated under
 * `search_path = 'pg_catalog'` (catches `WHEN (...)`, `UPDATE OF col`, `ALTER FUNCTION ... SET`,
 * function swaps, and body changes while avoiding `pg_get_functiondef` crashes on `LANGUAGE internal`).
 */
export const POSTGRES_TRIGGER_DEFINITION_EXPRESSION = `pg_catalog.pg_get_triggerdef(t.oid) || E'\\n--fn:' || p.prolang::pg_catalog.text || ':' || COALESCE(pg_catalog.array_to_string(p.proconfig, ','), '') || ':' || p.prosrc`;

/** 32-hex MD5 matching PostgreSQL's built-in `pg_catalog.md5(...)` function for catalog digests. */
export const postgresCatalogDigest = (catalogDefinition: string): string =>
  createHash('md5').update(catalogDefinition).digest('hex');

const qualifiedTable = (schema: string, table: string): string =>
  `${quoteDouble(schema)}.${quoteDouble(table)}`;

const wrapDoBlock = (body: string): string => {
  const tag = dollarQuoteTag(body);
  return `DO ${tag}\n${body}\n${tag};`;
};

const ownedImmutableMarkerRegex = (namespace: string): string =>
  `^prisma-ddl:v1:${namespace}:immutable:immutable:[0-9a-f]{16}:[0-9a-f]{32}$`;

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
 * Atomic ownership-guarded `DO` block used by BOTH `sync()` and migrations to install (or replace)
 * an immutable trigger function, its trigger, and BOTH ownership comments inside one transaction
 * boundary — preventing interleaving between function creation, trigger creation, `ALTER FUNCTION`,
 * and marker stamping.
 */
export const renderPostgresImmutableInstallBlock = (
  namespace: string,
  schema: string,
  imm: NormalizedPostgresImmutable,
  options: { readonly dropExistingTrigger?: boolean } = {},
): string => {
  const fnQualified = `${quoteDouble(schema)}.${quoteDouble(imm.functionName)}`;
  const bypassBlock = imm.allowWhenSetting
    ? `  IF TG_OP IN (${imm.allowWhenSetting.operations.map((op) => quoteSqlLiteral(op.toUpperCase())).join(', ')}) AND pg_catalog.current_setting(${quoteSqlLiteral(imm.allowWhenSetting.setting)}, true) = 'on' THEN\n    RETURN NULL;\n  END IF;\n`
    : '';
  const plpgsqlBody = [
    'BEGIN',
    `${bypassBlock}  RAISE EXCEPTION 'Table "%" is immutable (% blocked)', TG_TABLE_NAME, TG_OP;`,
    'END;',
  ].join('\n');
  const fnBodyTag = dollarQuoteTag(plpgsqlBody);
  const createFnSql = `CREATE OR REPLACE FUNCTION ${fnQualified}() RETURNS trigger LANGUAGE plpgsql AS ${fnBodyTag}\n${plpgsqlBody}\n${fnBodyTag}`;
  const execFnTag = dollarQuoteTag(createFnSql);
  const events = imm.allowTruncate ? 'UPDATE OR DELETE' : 'UPDATE OR DELETE OR TRUNCATE';
  const createTrgSql = `CREATE TRIGGER ${quoteDouble(imm.triggerName)} BEFORE ${events} ON ${qualifiedTable(schema, imm.table)} FOR EACH STATEMENT EXECUTE FUNCTION ${fnQualified}()`;
  const execTrgTag = dollarQuoteTag(createTrgSql);
  const markerRe = quoteSqlLiteral(ownedImmutableMarkerRegex(namespace));
  const prefix = formatMarkerPrefix(namespace, 'immutable', imm.key, imm.specDigest);

  const lines = [
    "DECLARE _comment pg_catalog.text; _trg_comment pg_catalog.text; _def pg_catalog.text; _old_sp pg_catalog.text := pg_catalog.current_setting('search_path');",
    'BEGIN',
    `  EXECUTE pg_catalog.format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE', ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(imm.table)});`,
    "  SELECT pg_catalog.obj_description(p.oid, 'pg_proc') INTO _comment",
    '  FROM pg_catalog.pg_proc p',
    '  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace',
    `  WHERE n.nspname = ${quoteSqlLiteral(schema)} AND p.proname = ${quoteSqlLiteral(imm.functionName)} AND p.pronargs = 0;`,
    `  IF FOUND AND (_comment IS NULL OR _comment !~ ${markerRe}) THEN`,
    `    RAISE EXCEPTION 'Function %.%() already exists without prisma-ddl ownership', ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(imm.functionName)};`,
    '  END IF;',
    ...(options.dropExistingTrigger
      ? [
          "  SELECT pg_catalog.obj_description(t.oid, 'pg_trigger') INTO _trg_comment",
          '  FROM pg_catalog.pg_trigger t',
          '  JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid',
          '  JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace',
          `  WHERE n.nspname = ${quoteSqlLiteral(schema)} AND r.relname = ${quoteSqlLiteral(imm.table)} AND t.tgname = ${quoteSqlLiteral(imm.triggerName)} AND NOT t.tgisinternal;`,
          `  IF FOUND AND (_trg_comment IS NULL OR _trg_comment !~ ${markerRe}) THEN`,
          `    RAISE EXCEPTION 'Trigger % on %.% already exists without prisma-ddl ownership', ${quoteSqlLiteral(imm.triggerName)}, ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(imm.table)};`,
          '  END IF;',
          `  EXECUTE pg_catalog.format('DROP TRIGGER IF EXISTS %I ON %I.%I', ${quoteSqlLiteral(imm.triggerName)}, ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(imm.table)});`,
        ]
      : []),
    `  EXECUTE ${execFnTag}${createFnSql}${execFnTag};`,
    `  EXECUTE ${execTrgTag}${createTrgSql}${execTrgTag};`,
    "  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);",
    `  SELECT ${POSTGRES_TRIGGER_DEFINITION_EXPRESSION} INTO STRICT _def`,
    '  FROM pg_catalog.pg_trigger t',
    '  JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid',
    '  JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace',
    '  JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid',
    `  WHERE n.nspname = ${quoteSqlLiteral(schema)} AND r.relname = ${quoteSqlLiteral(imm.table)} AND t.tgname = ${quoteSqlLiteral(imm.triggerName)} AND NOT t.tgisinternal;`,
    "  PERFORM pg_catalog.set_config('search_path', _old_sp, true);",
    `  EXECUTE pg_catalog.format('COMMENT ON TRIGGER %I ON %I.%I IS %L', ${quoteSqlLiteral(imm.triggerName)}, ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(imm.table)}, ${quoteSqlLiteral(prefix)} || pg_catalog.md5(_def));`,
    `  EXECUTE pg_catalog.format('COMMENT ON FUNCTION %I.%I() IS %L', ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(imm.functionName)}, ${quoteSqlLiteral(prefix)} || pg_catalog.md5(_def));`,
    'END;',
  ];
  return wrapDoBlock(lines.join('\n'));
};

export const renderPostgresTriggerDropSql = (
  schema: string,
  table: string,
  triggerName: string,
): string =>
  `DROP TRIGGER IF EXISTS ${quoteDouble(triggerName)} ON ${qualifiedTable(schema, table)};`;

/** Ownership-guarded `DO` block that only drops a 0-arg function carrying this namespace's marker. */
export const renderPostgresFunctionDropSql = (
  namespace: string,
  schema: string,
  functionName: string,
): string => {
  const markerRe = quoteSqlLiteral(ownedImmutableMarkerRegex(namespace));
  const body = [
    'DECLARE _comment pg_catalog.text;',
    'BEGIN',
    "  SELECT pg_catalog.obj_description(p.oid, 'pg_proc') INTO _comment",
    '  FROM pg_catalog.pg_proc p',
    '  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace',
    `  WHERE n.nspname = ${quoteSqlLiteral(schema)} AND p.proname = ${quoteSqlLiteral(functionName)} AND p.pronargs = 0;`,
    `  IF FOUND AND _comment ~ ${markerRe} THEN`,
    `    EXECUTE pg_catalog.format('DROP FUNCTION %I.%I()', ${quoteSqlLiteral(schema)}, ${quoteSqlLiteral(functionName)});`,
    '  END IF;',
    'END;',
  ].join('\n');
  return wrapDoBlock(body);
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
