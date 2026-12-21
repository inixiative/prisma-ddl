export type SqlStatementSpan = {
  readonly text: string;
  readonly codeStart: number;
  readonly end: number;
};

const skipLineComment = (sql: string, start: number, delimiterLength: number): number => {
  let i = start + delimiterLength;
  while (i < sql.length && sql[i] !== '\n') i++;
  return i;
};

/** PostgreSQL nests block comments; MySQL and SQLite end one at the first close. */
const skipBlockComment = (sql: string, start: number, nested: boolean): number => {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length && depth > 0) {
    if (nested && sql[i] === '/' && sql[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
};

export const skipDelimited = (
  sql: string,
  start: number,
  quote: string,
  allowBackslashEscape: boolean,
): number => {
  let i = start + 1;
  while (i < sql.length) {
    if (allowBackslashEscape && sql[i] === '\\' && i + 1 < sql.length) {
      i += 2;
      continue;
    }
    if (sql[i] === quote && sql[i + 1] === quote) {
      i += 2;
      continue;
    }
    if (sql[i] === quote) {
      return i + 1;
    }
    i++;
  }
  return i;
};

const skipDollarQuoted = (sql: string, start: number): number | null => {
  const tagMatch = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(
    sql.slice(start),
  );
  if (!tagMatch) return null;
  const tag = tagMatch[0];
  const closeIndex = sql.indexOf(tag, start + tag.length);
  return closeIndex === -1 ? sql.length : closeIndex + tag.length;
};

export const unquoteIdentifier = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).replace(/``/g, '`');
  }
  return trimmed;
};

export type SqlLexOptions = { readonly nestedComments?: boolean; readonly dialect?: 'mysql' };

/**
 * When a comment, string or quoted identifier starts at `i`, the index just past it; otherwise
 * `undefined`. PostgreSQL `E'...'` and dollar-quoted strings count; with `dialect: 'mysql'`, strings
 * take backslash escapes, `#` starts a comment, comments never nest, and neither `E'...'` nor dollar
 * quoting exists.
 */
export const skipSqlLiteralOrComment = (
  sql: string,
  i: number,
  { nestedComments = true, dialect }: SqlLexOptions = {},
): number | undefined => {
  const mysql = dialect === 'mysql';
  const ch = sql[i] ?? '';
  const next = sql[i + 1];
  // MySQL starts a `--` comment only before whitespace or the end.
  if (ch === '-' && next === '-' && (!mysql || /^\s?$/.test(sql[i + 2] ?? '')))
    return skipLineComment(sql, i, 2);
  if (mysql && ch === '#') return skipLineComment(sql, i, 1);
  if (ch === '/' && next === '*') return skipBlockComment(sql, i, nestedComments && !mysql);
  const wordBefore = /[A-Za-z0-9_$]/.test(sql[i - 1] ?? '');
  if (!mysql && (ch === 'E' || ch === 'e') && next === "'" && !wordBefore)
    return skipDelimited(sql, i + 1, "'", true);
  if (ch === "'" || ch === '"' || ch === '`') return skipDelimited(sql, i, ch, mysql && ch !== '`');
  if (!mysql && ch === '$' && !wordBefore) return skipDollarQuoted(sql, i) ?? undefined;
  return undefined;
};

const isComment = (sql: string, i: number, mysql: boolean): boolean => {
  const ch = sql[i];
  const next = sql[i + 1];
  if (ch === '/' && next === '*') return true;
  if (mysql && ch === '#') return true;
  return ch === '-' && next === '-' && (!mysql || /^\s?$/.test(sql[i + 2] ?? ''));
};

/**
 * Split a SQL script into top-level statement spans, respecting comments, strings and quoted
 * identifiers as `skipSqlLiteralOrComment` reads them.
 */
export const splitSqlStatements = (
  sql: string,
  options: SqlLexOptions = {},
): SqlStatementSpan[] => {
  const mysql = options.dialect === 'mysql';
  const spans: SqlStatementSpan[] = [];
  let start = 0;
  let i = 0;
  let codeStart: number | null = null;

  const flush = (end: number) => {
    if (codeStart !== null) spans.push({ text: sql.slice(start, end), codeStart, end });
    start = end;
    codeStart = null;
  };

  while (i < sql.length) {
    const ch = sql[i] ?? '';
    if (isComment(sql, i, mysql)) {
      i = skipSqlLiteralOrComment(sql, i, options) ?? i + 1;
      continue;
    }
    if (ch === ';') {
      i++;
      flush(i);
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    codeStart ??= i;
    i = skipSqlLiteralOrComment(sql, i, options) ?? i + 1;
  }

  flush(sql.length);
  return spans;
};

/**
 * Collapse whitespace outside single/double/backtick quotes and strip trailing semicolons,
 * preserving exact interior whitespace inside string literals (e.g. `'a  b'` vs `'a b'`).
 */
export const normalizeSqlOutsideQuotes = (sql: string): string => {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? '';
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipDelimited(sql, i, ch, false);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      if (!out.endsWith(' ')) out += ' ';
      while (i < sql.length && /\s/.test(sql[i] ?? '')) i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim().replace(/;\s*$/, '');
};
