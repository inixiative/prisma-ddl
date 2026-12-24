import { DdlError } from './errors';
import { quoteDouble } from './naming';
import { asciiLower } from './reconcile';
import {
  type SqlLexOptions,
  skipSqlLiteralOrComment,
  splitSqlStatements,
  unquoteIdentifier,
} from './sqlLex';

export type ParsedPrismaIndex = {
  readonly unique: boolean;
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
    const ifNotExists = Boolean(match[3]);
    const indexName = unquotePostgresIdentifier(match[4]);
    const schema = match[5] ? unquotePostgresIdentifier(match[5]) : undefined;
    const table = unquotePostgresIdentifier(match[6]);
    const normalizedKey = tableKey(schema ?? defaultSchema, table);
    const indexKey = tableKey(schema ?? defaultSchema, indexName);
    indexes.push({
      unique,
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

const DROP_TABLE_HEAD_RE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?/i;
const ALTER_TABLE_NAME_HEAD_RE = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?/i;
const RENAME_TABLE_HEAD_RE = /^RENAME\s+TABLE\s+/i;
const RENAME_RE = /RENAME\b/iy;
const TO_OR_AS_RE = /(?:TO|AS)\b/iy;
const NOT_A_TABLE_RENAME_RE = /(?:COLUMN|INDEX|KEY|CONSTRAINT)\b/iy;
const TO_RE = /TO\b/iy;
const POSTGRES_TRIVIA_RE = /(?:\s+|--[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const MYSQL_TRIVIA_RE = /(?:\s+|--(?=\s|$)[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const QUOTED_NAME_RE = /"(?:""|[^"])*"|`(?:``|[^`])*`/y;
const UNQUOTED_NAME_RE = /(?:(?!\/\*|--|#)[^\s,;.()"`])+/y;

type StatementTableName = { readonly qualifier?: string; readonly table: string };

/** Reads table names from one statement token by token, so comments and any identifier fit. */
const makeTableNameReader = (
  statement: string,
  start: number,
  trivia: RegExp,
  lexOptions: SqlLexOptions = {},
) => {
  let at = start;
  const consume = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const match = pattern.exec(statement);
    if (!match) return undefined;
    at = pattern.lastIndex;
    return match[0];
  };
  const skipTrivia = () => consume(trivia);
  const readName = () => consume(QUOTED_NAME_RE) ?? consume(UNQUOTED_NAME_RE);
  const readTableName = (): StatementTableName | undefined => {
    skipTrivia();
    const first = readName();
    if (first === undefined) return undefined;
    skipTrivia();
    if (statement[at] !== '.') return { table: first };
    at++;
    skipTrivia();
    const table = readName();
    skipTrivia();
    return table === undefined ? undefined : { qualifier: first, table };
  };
  /** Whether `pattern` comes next, consuming it. */
  const reads = (pattern: RegExp): boolean => {
    skipTrivia();
    return consume(pattern) !== undefined;
  };
  /** Skips to just past the next top-level comma, over parentheses and quotes; false at the end. */
  const skipClause = (): boolean => {
    let depth = 0;
    while (at < statement.length) {
      const skipped = skipSqlLiteralOrComment(statement, at, lexOptions);
      if (skipped !== undefined) {
        at = skipped;
        continue;
      }
      const ch = statement[at] ?? '';
      at++;
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) return true;
    }
    return false;
  };
  const readColumnName = (): string | undefined => {
    skipTrivia();
    return readName();
  };
  return { readTableName, readColumnName, reads, skipClause };
};

type TableEvent =
  | { readonly kind: 'dropped'; readonly table: StatementTableName }
  | { readonly kind: 'columnDropped'; readonly table: StatementTableName; readonly column: string }
  | {
      readonly kind: 'columnRenamed';
      readonly table: StatementTableName;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly kind: 'renamed';
      readonly from: StatementTableName;
      readonly to: StatementTableName;
    };

const DROP_RE = /DROP\b/iy;
const NOT_A_COLUMN_DROP_RE = /(?:CONSTRAINT|INDEX|KEY|CHECK|PRIMARY|FOREIGN)\b/iy;
const COLUMN_RE = /COLUMN\b/iy;
const IF_EXISTS_RE = /IF\s+EXISTS\b/iy;

/**
 * What one statement does to tables, in order: `DROP TABLE a, b` drops tables; an `ALTER TABLE ...
 * DROP [COLUMN] [IF EXISTS] c` clause drops a column and `RENAME [COLUMN] c TO d` renames one;
 * `ALTER TABLE a RENAME TO b` (on MySQL in any
 * clause, also `RENAME AS b` or `RENAME b`) and MySQL's `RENAME TABLE a TO b, c TO d` rename one.
 */
const tableEventsOf = (
  statement: string,
  mysql: boolean,
  trivia: RegExp,
  lexOptions: SqlLexOptions,
): TableEvent[] => {
  const drop = DROP_TABLE_HEAD_RE.exec(statement);
  if (drop) {
    const reader = makeTableNameReader(statement, drop[0].length, trivia, lexOptions);
    const events: TableEvent[] = [];
    for (let table = reader.readTableName(); table; table = reader.readTableName()) {
      events.push({ kind: 'dropped', table });
      if (!reader.reads(/,/y)) break;
    }
    return events;
  }
  const alter = ALTER_TABLE_NAME_HEAD_RE.exec(statement);
  if (alter) {
    const reader = makeTableNameReader(statement, alter[0].length, trivia, lexOptions);
    const table = reader.readTableName();
    if (!table) return [];
    const events: TableEvent[] = [];
    do {
      if (reader.reads(DROP_RE)) {
        if (reader.reads(NOT_A_COLUMN_DROP_RE)) continue;
        reader.reads(COLUMN_RE);
        reader.reads(IF_EXISTS_RE);
        const column = reader.readColumnName();
        if (column !== undefined) events.push({ kind: 'columnDropped', table, column });
        continue;
      }
      if (!reader.reads(RENAME_RE)) continue;
      const renamesColumn = reader.reads(COLUMN_RE);
      if (!renamesColumn) {
        if (reader.reads(NOT_A_TABLE_RENAME_RE)) continue;
        // MySQL: `RENAME [TO | AS] b`. PostgreSQL: `RENAME TO b`; its `RENAME a TO b` renames a column.
        if (mysql) reader.reads(TO_OR_AS_RE);
        if (mysql || reader.reads(TO_RE)) {
          const to = reader.readTableName();
          if (to) events.push({ kind: 'renamed', from: table, to });
          continue;
        }
      }
      const from = reader.readColumnName();
      const to = reader.reads(TO_RE) ? reader.readColumnName() : undefined;
      if (from !== undefined && to !== undefined)
        events.push({ kind: 'columnRenamed', table, from, to });
    } while (reader.skipClause());
    return events;
  }
  const rename = mysql ? RENAME_TABLE_HEAD_RE.exec(statement) : null;
  if (!rename) return [];
  const reader = makeTableNameReader(statement, rename[0].length, trivia, lexOptions);
  const events: TableEvent[] = [];
  for (let from = reader.readTableName(); from; from = reader.readTableName()) {
    const to = reader.reads(TO_RE) ? reader.readTableName() : undefined;
    if (!to) break;
    events.push({ kind: 'renamed', from, to });
    if (!reader.reads(/,/y)) break;
  }
  return events;
};

/**
 * What a Prisma migration does to tables in one schema, by the name each table had before the
 * migration. `dropped` also holds the name a table had when dropped, so a table created and dropped
 * in one migration counts. `renamed` holds tables renamed away and not then dropped.
 * `droppedColumns` holds, per table, the columns dropped or renamed away, by the name each had
 * before the migration, following column renames in order: either way, objects naming it no longer
 * hold the column now under that name.
 */
export type PrismaTableChanges = {
  readonly dropped: ReadonlySet<string>;
  readonly renamed: ReadonlySet<string>;
  readonly droppedColumns: ReadonlyMap<string, ReadonlySet<string>>;
};

/**
 * The tables in `schema` a PostgreSQL or MySQL Prisma migration drops, renames away or drops
 * columns from, as the database names them, following renames in order (a table renamed away and
 * then dropped is dropped). An unqualified name is in `schema`; one in another schema is not
 * counted. A MySQL definition with no `schema` cannot tell which database a qualified name is in,
 * so one throws.
 */
export const extractTableChanges = (
  sql: string,
  dialect: 'postgresql' | 'mysql' | 'sqlite',
  schema: string | undefined,
): PrismaTableChanges => {
  const mysql = dialect === 'mysql';
  const unquote = dialect === 'postgresql' ? unquotePostgresIdentifier : unquoteIdentifier;
  const lexOptions: SqlLexOptions = mysql
    ? { dialect: 'mysql' }
    : { nestedComments: dialect === 'postgresql' };
  const trivia = mysql ? MYSQL_TRIVIA_RE : POSTGRES_TRIVIA_RE;
  const inSchema = ({ qualifier, table }: StatementTableName): string | undefined => {
    if (qualifier !== undefined && schema === undefined)
      throw new DdlError(
        'invalidDefinition',
        `${qualifier}.${table} names a database; give the definition its schema to read it`,
      );
    return qualifier === undefined || unquote(qualifier) === schema ? unquote(table) : undefined;
  };
  const originalNameOf = new Map<string, string>();
  const originalName = (table: string) => originalNameOf.get(table) ?? table;
  const dropped = new Set<string>();
  const renamed = new Set<string>();
  const droppedColumns = new Map<string, Set<string>>();
  // Per table, each renamed column's name before the migration, so a swapped column is dropped by
  // the name declarations use.
  const originalColumnsOf = new Map<string, Map<string, string>>();
  for (const span of splitSqlStatements(sql, lexOptions)) {
    const statement = sql.slice(span.codeStart, span.end).trim();
    for (const event of tableEventsOf(statement, mysql, trivia, lexOptions)) {
      if (event.kind === 'renamed') {
        const from = inSchema(event.from);
        const to = inSchema(event.to);
        if (from === undefined) continue;
        renamed.add(originalName(from));
        if (to !== undefined) originalNameOf.set(to, originalName(from));
        originalNameOf.delete(from);
        continue;
      }
      const table = inSchema(event.table);
      if (table === undefined) continue;
      const columnsBefore = originalColumnsOf.get(originalName(table)) ?? new Map<string, string>();
      originalColumnsOf.set(originalName(table), columnsBefore);
      const originalColumn = (column: string) => columnsBefore.get(column) ?? column;
      if (event.kind === 'columnRenamed') {
        const from = originalColumn(unquote(event.from));
        columnsBefore.delete(unquote(event.from));
        columnsBefore.set(unquote(event.to), from);
        continue;
      }
      if (event.kind === 'columnDropped') {
        const columns = droppedColumns.get(originalName(table)) ?? new Set<string>();
        droppedColumns.set(originalName(table), columns.add(originalColumn(unquote(event.column))));
        continue;
      }
      dropped.add(table).add(originalName(table));
      renamed.delete(originalName(table));
    }
  }
  // A column renamed away and kept takes its checks and indexes with it, as a dropped one does.
  for (const [table, columnsBefore] of originalColumnsOf)
    for (const [column, original] of columnsBefore) {
      if (column === original) continue;
      droppedColumns.set(table, (droppedColumns.get(table) ?? new Set<string>()).add(original));
    }
  return { dropped, renamed, droppedColumns };
};

/** The names of the indexes a MySQL Prisma migration drops with `DROP INDEX`. */
export const extractDroppedMysqlIndexes = (sql: string): readonly string[] =>
  splitSqlStatements(sql, { dialect: 'mysql' }).flatMap((span) => {
    const name = DROP_INDEX_RE.exec(sql.slice(span.codeStart, span.end).trim())?.[2];
    return name === undefined ? [] : [unquoteIdentifier(name)];
  });

/** Detect tables rebuilt via SQLite `RedefineTables` (`DROP TABLE` or `ALTER TABLE ... RENAME TO`, SQLite ASCII case-insensitive). */
export const extractRebuiltSqliteTables = (sql: string): ReadonlySet<string> => {
  const rebuilt = new Set<string>();
  for (const span of splitSqlStatements(sql, { nestedComments: false })) {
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

const CREATE_INDEX_HEAD_RE = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENTIFIER_PATTERN}\\s+ON\\s+(?:ONLY\\s+)?${QUALIFIED_NAME}`,
  'i',
);

const withIndexHead = (index: ParsedPrismaIndex, words: string, target: string): string =>
  index.statement.replace(
    CREATE_INDEX_HEAD_RE,
    () => `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${words} ON ${target}`,
  );

export const toConcurrentIndexSql = (index: ParsedPrismaIndex, targetSchema: string): string =>
  withIndexHead(
    index,
    `CONCURRENTLY IF NOT EXISTS ${quoteDouble(index.indexName)}`,
    `${quoteDouble(targetSchema)}.${quoteDouble(index.table)}`,
  );

/** The same index under another name, on a stand-in for its table. */
export const toProbeIndexSql = (
  index: ParsedPrismaIndex,
  probeIndex: string,
  probeTable: string,
): string => withIndexHead(index, quoteDouble(probeIndex), probeTable);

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
    throw new DdlError('invalidDefinition', 'Prisma migration SQL must be a string');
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
