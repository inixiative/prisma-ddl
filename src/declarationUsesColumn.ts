import type { MysqlIndexKeyPart } from './mysql/types';
import { quoteBacktick } from './naming';
import { skipDelimited, skipSqlLiteralOrComment } from './sqlLex';

/** The SQL a declaration carries: a check's expression, an index's `expression`, `where` and MySQL `keyParts`, an exclusion's `elements` and `where`. */
const sqlOf = (declaration: unknown): string[] => {
  if (typeof declaration === 'string') return [declaration];
  if (typeof declaration !== 'object' || declaration === null) return [];
  const { expression, where, elements, keyParts } = declaration as Record<string, unknown>;
  return [
    expression,
    where,
    ...(Array.isArray(elements) ? elements : []),
    ...(Array.isArray(keyParts) ? (keyParts as MysqlIndexKeyPart[]) : []).map((part) =>
      'column' in part ? quoteBacktick(part.column) : part.expression,
    ),
  ].filter((text): text is string => typeof text === 'string');
};

const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/;

/**
 * Whether the bare word at `start`..`end` names a function or a type rather than a column: it is
 * called (`year(`), cast to (`::date`, `CAST(x AS date)`), or types a literal (`date '2020-01-01'`).
 */
const isFunctionOrType = (sql: string, start: number, end: number): boolean => {
  const after = sql.slice(end).trimStart();
  if (after.startsWith('(') || after.startsWith("'")) return true;
  const before = sql.slice(0, start).trimEnd();
  return before.endsWith('::') || /(?:^|[^A-Za-z0-9_$])AS$/i.test(before);
};

type ColumnDialect = 'postgresql' | 'mysql' | 'sqlite';

/**
 * Whether `sql` names `column` outside string literals and comments, as the dialect reads it: a
 * PostgreSQL `"quoted"` identifier exactly, a MySQL `` `quoted` `` or SQLite `"quoted"` one in any
 * case, a bare word in any case (erring toward yes).
 */

const sqlNamesColumn = (sql: string, column: string, dialect: ColumnDialect): boolean => {
  // SQLite also takes MySQL's backticks and SQL Server's brackets.
  const identifierQuotes = dialect === 'mysql' ? '`' : dialect === 'sqlite' ? '"`[' : '"';
  const lexOptions =
    dialect === 'mysql'
      ? ({ dialect: 'mysql' } as const)
      : { nestedComments: dialect === 'postgresql' };
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? '';
    if (identifierQuotes.includes(ch)) {
      const bracketEnd = sql.indexOf(']', i);
      const end =
        ch === '['
          ? bracketEnd === -1
            ? sql.length
            : bracketEnd + 1
          : skipDelimited(sql, i, ch, false);
      const quoted = sql.slice(i + 1, end - 1);
      const name = ch === '[' ? quoted : quoted.split(`${ch}${ch}`).join(ch);
      if (dialect === 'postgresql' ? name === column : name.toLowerCase() === column.toLowerCase())
        return true;
      i = end;
      continue;
    }
    const skipped = skipSqlLiteralOrComment(sql, i, lexOptions);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    if (!WORD_START.test(ch) || WORD_PART.test(sql[i - 1] ?? '')) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < sql.length && WORD_PART.test(sql[end] ?? '')) end++;
    if (sql.slice(i, end).toLowerCase() === column.toLowerCase() && !isFunctionOrType(sql, i, end))
      return true;
    i = end;
  }
  return false;
};

/**
 * Whether a declaration's SQL names `column`. PostgreSQL drops every check and index that uses a
 * dropped column, and MySQL every check that uses only it, so this errs toward yes.
 */
export const declarationUsesColumn = (
  declaration: unknown,
  column: string,
  dialect: ColumnDialect,
): boolean => sqlOf(declaration).some((sql) => sqlNamesColumn(sql, column, dialect));
