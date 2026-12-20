import { DdlError } from './errors';
import { quoteDouble } from './naming';
import { asciiLower } from './reconcile';
import { skipDelimited, splitSqlStatements, unquoteIdentifier } from './sqlLex';

export type ParsedPrismaIndex = {
  readonly unique: boolean;
  readonly concurrent: boolean;
  readonly ifNotExists: boolean;
  readonly indexName: string;
  readonly schema?: string;
  readonly table: string;
  readonly statement: string;
  readonly codeStart: number;
  readonly end: number;
  readonly tableCreatedInSameSql: boolean;
  readonly tableAlteredInSameSql: boolean;
  readonly droppedInSameSql: boolean;
};

export type AnalyzedPrismaMigration = {
  readonly createdTables: ReadonlySet<string>;
  readonly alteredTables: ReadonlySet<string>;
  readonly indexes: readonly ParsedPrismaIndex[];
};

const IDENTIFIER_PATTERN = '(?:"(?:""|[^"])+"|`(?:``|[^`])+`|[A-Za-z_][A-Za-z0-9_$]*)';
const QUALIFIED_NAME = `(?:(${IDENTIFIER_PATTERN})\\s*\\.\\s*)?(${IDENTIFIER_PATTERN})`;

const CREATE_TABLE_RE = new RegExp(
  `^CREATE\\s+(?:UNLOGGED\\s+|TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${QUALIFIED_NAME}(?=\\s|\\(|$)`,
  'i',
);

const DROP_TABLE_RE = new RegExp(
  `^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${QUALIFIED_NAME}(?=\\s|;|$)`,
  'i',
);

const ALTER_TABLE_HEAD_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${QUALIFIED_NAME}\\s+([\\s\\S]+)$`,
  'i',
);

const ALTER_TABLE_RENAME_TO_RE = new RegExp(`^RENAME\\s+TO\\s+(${IDENTIFIER_PATTERN})`, 'i');

const ALTER_TABLE_STRUCTURAL_RE =
  /\b(?:ADD\s+(?:COLUMN\b|(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|FOREIGN\b|CHECK\b|EXCLUDE\b))|DROP\s+COLUMN\b|ALTER\s+COLUMN\b|RENAME\b)/i;

const DROP_INDEX_RE = new RegExp(
  `^DROP\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+EXISTS\\s+)?${QUALIFIED_NAME}(?=\\s|;|$)`,
  'i',
);

const CREATE_INDEX_RE = new RegExp(
  `^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(IF\\s+NOT\\s+EXISTS\\s+)?(${IDENTIFIER_PATTERN})\\s+ON\\s+(?:ONLY\\s+)?${QUALIFIED_NAME}(?=\\s|\\(|$)`,
  'i',
);

/** Unquote a PostgreSQL identifier, folding unquoted identifiers to lowercase per PostgreSQL rules. */
const unquotePostgresIdentifier = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed.toLowerCase();
};

const tableKey = (schema: string | undefined, table: string): string =>
  JSON.stringify([schema ?? null, table]);

/**
 * Analyze a PostgreSQL Prisma migration SQL script, accumulating created/altered tables across
 * sequential pending migrations and normalizing unquoted/unqualified names per PostgreSQL rules.
 */
export const analyzePrismaMigrationSql = (
  sql: string,
  options: {
    readonly defaultSchema?: string;
    readonly priorCreatedTables?: ReadonlySet<string>;
    readonly priorAlteredTables?: ReadonlySet<string>;
  } = {},
): AnalyzedPrismaMigration => {
  const defaultSchema = options.defaultSchema;
  const createdTables = new Set<string>(options.priorCreatedTables ?? []);
  const alteredTables = new Set<string>(options.priorAlteredTables ?? []);
  const droppedIndexes = new Set<string>();
  const spans = splitSqlStatements(sql);

  const registerTable = (target: Set<string>, schema: string | undefined, table: string) => {
    target.add(tableKey(schema ?? defaultSchema, table));
  };

  for (const span of spans) {
    const clean = sql.slice(span.codeStart, span.end).trim();
    const dropIdx = DROP_INDEX_RE.exec(clean);
    if (dropIdx?.[2]) {
      const dropSchema = dropIdx[1] ? unquotePostgresIdentifier(dropIdx[1]) : undefined;
      droppedIndexes.add(
        tableKey(dropSchema ?? defaultSchema, unquotePostgresIdentifier(dropIdx[2])),
      );
    }
  }

  const indexes: ParsedPrismaIndex[] = [];
  for (const span of spans) {
    const clean = sql.slice(span.codeStart, span.end).trim();

    const createTable = CREATE_TABLE_RE.exec(clean);
    if (createTable?.[2]) {
      const schema = createTable[1] ? unquotePostgresIdentifier(createTable[1]) : undefined;
      registerTable(createdTables, schema, unquotePostgresIdentifier(createTable[2]));
      continue;
    }

    const alterHead = ALTER_TABLE_HEAD_RE.exec(clean);
    if (alterHead?.[2] && alterHead[3] && ALTER_TABLE_STRUCTURAL_RE.test(alterHead[3])) {
      const schema = alterHead[1] ? unquotePostgresIdentifier(alterHead[1]) : undefined;
      const sourceTable = unquotePostgresIdentifier(alterHead[2]);
      registerTable(alteredTables, schema, sourceTable);
      const renameMatch = ALTER_TABLE_RENAME_TO_RE.exec(alterHead[3]);
      if (renameMatch?.[1]) {
        registerTable(alteredTables, schema, unquotePostgresIdentifier(renameMatch[1]));
      }
      continue;
    }

    const match = CREATE_INDEX_RE.exec(clean);
    if (!match?.[4] || !match[6]) continue;

    const unique = Boolean(match[1]);
    const concurrent = Boolean(match[2]);
    const ifNotExists = Boolean(match[3]);
    const indexName = unquotePostgresIdentifier(match[4]);
    const schema = match[5] ? unquotePostgresIdentifier(match[5]) : undefined;
    const table = unquotePostgresIdentifier(match[6]);
    const normalizedKey = tableKey(schema ?? defaultSchema, table);
    const indexKey = tableKey(schema ?? defaultSchema, indexName);
    indexes.push({
      unique,
      concurrent,
      ifNotExists,
      indexName,
      schema,
      table,
      statement: clean.replace(/;\s*$/, ''),
      codeStart: span.codeStart,
      end: span.end,
      tableCreatedInSameSql: createdTables.has(normalizedKey),
      tableAlteredInSameSql: alteredTables.has(normalizedKey),
      droppedInSameSql: droppedIndexes.has(indexKey),
    });
  }

  return { createdTables, alteredTables, indexes };
};

/** Detect tables rebuilt via SQLite `RedefineTables` (`DROP TABLE` or `ALTER TABLE ... RENAME TO`, SQLite ASCII case-insensitive). */
export const extractRebuiltSqliteTables = (sql: string): ReadonlySet<string> => {
  const rebuilt = new Set<string>();
  for (const span of splitSqlStatements(sql)) {
    const clean = sql.slice(span.codeStart, span.end).trim();
    const dropMatch = DROP_TABLE_RE.exec(clean);
    if (dropMatch?.[2]) {
      rebuilt.add(asciiLower(unquoteIdentifier(dropMatch[2])));
      continue;
    }
    const alterHead = ALTER_TABLE_HEAD_RE.exec(clean);
    if (alterHead?.[3]) {
      const targetMatch = ALTER_TABLE_RENAME_TO_RE.exec(alterHead[3]);
      if (targetMatch?.[1]) {
        rebuilt.add(asciiLower(unquoteIdentifier(targetMatch[1])));
      }
    }
  }
  return rebuilt;
};

/**
 * Rewrite `CREATE [UNIQUE] INDEX` statements targeting unmodified pre-existing tables to use
 * `IF NOT EXISTS` (anchored at each statement's code start, never inside leading comments) so
 * `prebuildConcurrentPrismaIndexes()` can safely build them `CONCURRENTLY` outside a transaction.
 */
export const prepareConcurrentMigrationSql = (
  sql: string,
  defaultSchema = 'public',
  skipPrefix?: string,
): string => {
  const { indexes } = analyzePrismaMigrationSql(sql, { defaultSchema });
  if (indexes.length === 0) return sql;

  let result = '';
  let cursor = 0;

  for (const idx of indexes) {
    if (
      idx.tableCreatedInSameSql ||
      idx.tableAlteredInSameSql ||
      idx.droppedInSameSql ||
      idx.ifNotExists ||
      (skipPrefix !== undefined && idx.indexName.startsWith(skipPrefix))
    ) {
      continue;
    }
    const codeSpan = sql.slice(idx.codeStart, idx.end);
    const rewritten = codeSpan.replace(
      /^(CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?)/i,
      '$1IF NOT EXISTS ',
    );
    result += sql.slice(cursor, idx.codeStart) + rewritten;
    cursor = idx.end;
  }

  return result + sql.slice(cursor);
};

export const toConcurrentIndexSql = (index: ParsedPrismaIndex, targetSchema: string): string => {
  let statement = index.statement.replace(
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i,
    (_, uniquePart?: string) => `CREATE ${uniquePart ?? ''}INDEX CONCURRENTLY IF NOT EXISTS `,
  );
  // Qualify unqualified target table using a callback (never interpreting `$` in schema names).
  if (!index.schema) {
    const quotedSchema = quoteDouble(targetSchema);
    const onRe = new RegExp(
      `^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+CONCURRENTLY\\s+IF\\s+NOT\\s+EXISTS\\s+${IDENTIFIER_PATTERN}\\s+ON\\s+(?:ONLY\\s+)?)(${IDENTIFIER_PATTERN})`,
      'i',
    );
    statement = statement.replace(
      onRe,
      (_match, prefixPart: string, tablePart: string) =>
        `${prefixPart}${quotedSchema}.${tablePart}`,
    );
  }
  return statement;
};

export type NormalizedIndexSignature = {
  readonly unique: boolean;
  readonly table: string;
  readonly method: string;
  readonly keyTokens: readonly string[];
  readonly whereTokens: readonly string[];
};

const stripBalancedOuterParens = (sql: string): string => {
  let s = sql.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let i = 0;
    let wrapsWhole = true;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "'" || ch === '"') {
        i = skipDelimited(s, i, ch, false);
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
      i++;
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }
  return s;
};

// Strictly PostgreSQL-reserved keywords (Table C.1) that `pg_get_indexdef` always double-quotes
// when used as column names; non-reserved words like `first`, `last`, `nulls` are intentionally excluded.
const POSTGRES_RESERVED_KEYWORDS = new Set([
  'all',
  'and',
  'any',
  'as',
  'asc',
  'both',
  'case',
  'cast',
  'check',
  'collate',
  'constraint',
  'current_date',
  'current_role',
  'current_time',
  'current_timestamp',
  'current_user',
  'default',
  'desc',
  'distinct',
  'else',
  'end',
  'false',
  'foreign',
  'from',
  'in',
  'is',
  'isnull',
  'like',
  'not',
  'notnull',
  'null',
  'on',
  'or',
  'order',
  'primary',
  'references',
  'select',
  'similar',
  'some',
  'table',
  'then',
  'true',
  'unique',
  'user',
  'using',
  'when',
  'where',
]);

const tokenizePostgresIndexFragment = (
  fragment: string,
  options: { readonly stripDefaultOrder?: boolean } = {},
): string[] => {
  const tokens: string[] = [];
  let i = 0;
  while (i < fragment.length) {
    const ch = fragment[i];
    if (!ch || /\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch === 'E' || ch === 'e') && fragment[i + 1] === "'") {
      const end = skipDelimited(fragment, i + 1, "'", true);
      tokens.push(`str:${fragment.slice(i, end)}`);
      i = end;
      continue;
    }
    if (ch === "'") {
      const end = skipDelimited(fragment, i, "'", false);
      tokens.push(`str:${fragment.slice(i, end)}`);
      i = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDelimited(fragment, i, '"', false);
      const ident = unquotePostgresIdentifier(fragment.slice(i, end));
      // Preserve quoted reserved keywords (`"true"`, `"null"`) distinctly from unquoted SQL keywords.
      tokens.push(
        POSTGRES_RESERVED_KEYWORDS.has(ident.toLowerCase()) ? `qid:${ident}` : `id:${ident}`,
      );
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < fragment.length && /[A-Za-z0-9_$]/.test(fragment[j] ?? '')) j++;
      const word = fragment.slice(i, j).toLowerCase();
      // Drop explicit `pg_catalog.` prefix (built-in catalog is always equivalent).
      if (word === 'pg_catalog' && fragment[j] === '.') {
        i = j + 1;
        continue;
      }
      tokens.push(`id:${word}`);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < fragment.length && /[0-9.]/.test(fragment[j] ?? '')) j++;
      tokens.push(`num:${fragment.slice(i, j)}`);
      i = j;
      continue;
    }
    const two = fragment.slice(i, i + 2);
    if (two === '::' || two === '<=' || two === '>=' || two === '<>' || two === '!=') {
      tokens.push(`op:${two === '!=' ? '<>' : two}`);
      i += 2;
      continue;
    }
    tokens.push(`op:${ch}`);
    i++;
  }

  if (!options.stripDefaultOrder) return tokens;

  // Match PostgreSQL `pg_get_indexdef` defaults: `ASC` is always omitted (even before `NULLS FIRST`),
  // `NULLS LAST` is default for ascending, and `NULLS FIRST` is default for `DESC`.
  const normalized: string[] = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok === 'id:asc') {
      if (tokens[idx + 1] === 'id:nulls' && tokens[idx + 2] === 'id:last') {
        idx += 2;
      }
      continue;
    }
    if (
      tok === 'id:nulls' &&
      tokens[idx + 1] === 'id:last' &&
      normalized[normalized.length - 1] !== 'id:desc'
    ) {
      idx += 1;
      continue;
    }
    if (
      tok === 'id:nulls' &&
      tokens[idx + 1] === 'id:first' &&
      normalized[normalized.length - 1] === 'id:desc'
    ) {
      idx += 1;
      continue;
    }
    normalized.push(tok ?? '');
  }
  return normalized;
};

/**
 * Parse a PostgreSQL `CREATE [UNIQUE] INDEX` statement (from either Prisma migration SQL or
 * `pg_get_indexdef`) into a structured token signature preserving token boundaries and identifier
 * identity (preventing `"a , b"` vs `a, b` collisions).
 */
export const parsePostgresIndexSignature = (statement: string): NormalizedIndexSignature | null => {
  const clean = statement.trim().replace(/;\s*$/, '');
  const headMatch = new RegExp(
    `^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENTIFIER_PATTERN}\\s+ON\\s+(?:ONLY\\s+)?${QUALIFIED_NAME}\\s*(?:USING\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*)?\\(`,
    'i',
  ).exec(clean);
  if (!headMatch?.[3]) return null;

  const unique = Boolean(headMatch[1]);
  const table = unquotePostgresIdentifier(headMatch[3]);
  const method = (headMatch[4] ?? 'btree').toLowerCase();

  const openIdx = headMatch[0].length - 1;
  let depth = 0;
  let i = openIdx;
  let closeIdx = -1;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "'" || ch === '"') {
      i = skipDelimited(clean, i, ch, false);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
    i++;
  }
  if (closeIdx === -1) return null;

  const keyRaw = clean.slice(openIdx + 1, closeIdx);
  const rest = clean.slice(closeIdx + 1).trim();
  const whereMatch = /\bWHERE\s+([\s\S]+)$/i.exec(rest);
  const whereRaw = whereMatch?.[1] ? stripBalancedOuterParens(whereMatch[1]) : '';
  const beforeWhere = whereMatch ? rest.slice(0, whereMatch.index).trim() : rest;
  const fullKeyPart = beforeWhere ? `${keyRaw} ${beforeWhere}` : keyRaw;

  return {
    unique,
    table,
    method,
    keyTokens: tokenizePostgresIndexFragment(fullKeyPart, {
      stripDefaultOrder: method === 'btree',
    }),
    whereTokens: tokenizePostgresIndexFragment(whereRaw),
  };
};

/**
 * Compare an existing `pg_get_indexdef` token stream (where `search_path = 'pg_catalog'` qualifies
 * non-catalog symbols with `<schema>.`) against a pending Prisma migration token stream:
 * - If the pending statement specifies an explicit schema qualifier (`tenant.f`), it MUST match
 *   the existing index's schema qualifier (`public.f` != `tenant.f`).
 * - If the pending statement uses an unqualified symbol (e.g. `gin_trgm_ops`), allow `pg_get_indexdef`'s
 *   `<targetSchema>.` or `public.` qualifier on that exact symbol.
 */
const tokenStreamsCompatible = (
  existing: readonly string[],
  pending: readonly string[],
  targetSchema: string,
): boolean => {
  const allowedImplicitSchemas = new Set([`id:${targetSchema}`, 'id:public']);
  let e = 0;
  let p = 0;
  while (e < existing.length && p < pending.length) {
    if (existing[e] === pending[p]) {
      e++;
      p++;
      continue;
    }
    // Allow pg_get_indexdef's implicit `<targetSchema>.` or `public.` qualification when pending is bare.
    const nextPendingIsQualified = pending[p + 1] === 'op:.';
    if (
      !nextPendingIsQualified &&
      allowedImplicitSchemas.has(existing[e] ?? '') &&
      existing[e + 1] === 'op:.' &&
      existing[e + 2] === pending[p]
    ) {
      e += 3;
      p += 1;
      continue;
    }
    return false;
  }
  return e === existing.length && p === pending.length;
};

export const arePostgresIndexSignaturesCompatible = (
  existing: NormalizedIndexSignature,
  pending: NormalizedIndexSignature,
  targetSchema: string,
): boolean =>
  existing.table === pending.table &&
  existing.unique === pending.unique &&
  existing.method === pending.method &&
  tokenStreamsCompatible(existing.keyTokens, pending.keyTokens, targetSchema) &&
  tokenStreamsCompatible(existing.whereTokens, pending.whereTokens, targetSchema);

const LEADING_CREATE_SCHEMA_RE = new RegExp(
  `^(?:--[^\\n]*\\n|\\s)*CREATE\\s+SCHEMA\\s+IF\\s+NOT\\s+EXISTS\\s+${IDENTIFIER_PATTERN};\\n?`,
  'i',
);

/**
 * Splice prerequisite SQL (`before`: extensions + drops of removed/changed managed objects) and
 * post-table SQL (`after`: newly created/recreated managed objects) into a Prisma migration script,
 * keeping any leading `CREATE SCHEMA IF NOT EXISTS ...;` ahead of `before`.
 */
export const spliceDdlIntoSql = (
  prismaSql: string,
  beforeSql: string,
  afterSql: string,
): string => {
  if (typeof prismaSql !== 'string') {
    throw new DdlError('invalid_definition', 'Prisma migration SQL must be a string');
  }
  const trimmedBefore = beforeSql.trim();
  const trimmedAfter = afterSql.trim();
  let output = prismaSql;

  if (trimmedBefore) {
    const schemaMatch = LEADING_CREATE_SCHEMA_RE.exec(output);
    if (schemaMatch && schemaMatch.index === 0) {
      const prefix = schemaMatch[0].endsWith('\n') ? schemaMatch[0] : `${schemaMatch[0]}\n`;
      output = `${prefix}\n${trimmedBefore}\n\n${output.slice(schemaMatch[0].length).replace(/^\n+/, '')}`;
    } else if (output.trim()) {
      output = `${trimmedBefore}\n\n${output.replace(/^\n+/, '')}`;
    } else {
      output = `${trimmedBefore}\n`;
    }
  }

  if (trimmedAfter) {
    output = output.trim()
      ? `${output.replace(/\n+$/, '')}\n\n${trimmedAfter}\n`
      : `${trimmedAfter}\n`;
  }

  return output;
};
