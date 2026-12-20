export type SqlStatementSpan = {
  readonly text: string;
  readonly codeStart: number;
  readonly end: number;
};

export type SqlLexOptions = {
  /**
   * Whether `\` escapes characters inside plain single-quoted `'...'` literals.
   * Defaults to `false` (standard SQL / PostgreSQL `standard_conforming_strings = on` / SQLite).
   * Pass `true` for MySQL default SQL mode. PostgreSQL `E'...'` strings always recognize `\` escapes.
   */
  readonly backslashEscapes?: boolean;
};

export const skipLineComment = (sql: string, start: number): number => {
  let i = start + 2;
  while (i < sql.length && sql[i] !== '\n') i++;
  return i;
};

export const skipBlockComment = (sql: string, start: number): number => {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length && depth > 0) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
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

export const skipDollarQuoted = (sql: string, start: number): number | null => {
  const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(start));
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

const leadingCodeOffset = (sql: string, from: number, to: number): number => {
  let i = from;
  while (i < to) {
    while (i < to && /\s/.test(sql[i] ?? '')) i++;
    if (sql[i] === '-' && sql[i + 1] === '-') {
      i = Math.min(to, skipLineComment(sql, i));
      continue;
    }
    if (sql[i] === '/' && sql[i + 1] === '*') {
      i = Math.min(to, skipBlockComment(sql, i));
      continue;
    }
    break;
  }
  return i;
};

const COMPOUND_END_KEYWORDS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);

const peekNextWord = (sql: string, from: number): string => {
  let k = from;
  while (k < sql.length) {
    while (k < sql.length && /\s/.test(sql[k] ?? '')) k++;
    if (sql[k] === '-' && sql[k + 1] === '-') {
      k = skipLineComment(sql, k);
      continue;
    }
    if (sql[k] === '/' && sql[k + 1] === '*') {
      k = skipBlockComment(sql, k);
      continue;
    }
    break;
  }
  let end = k;
  while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end] ?? '')) end++;
  return sql.slice(k, end).toUpperCase();
};

/**
 * Split a SQL script into top-level statement spans, respecting single/double/backtick quotes,
 * PostgreSQL `E'...'` and dollar-quoted strings, line/nested-block comments, and compound
 * `BEGIN ... END` blocks inside `CREATE TRIGGER/FUNCTION/PROCEDURE` (including `CASE ... END`,
 * `END CASE`, `END IF`, `END LOOP`, `END WHILE`, and `END REPEAT`, even with comments between words).
 */
export const splitSqlStatements = (
  sql: string,
  options: SqlLexOptions = {},
): SqlStatementSpan[] => {
  const backslashEscapes = options.backslashEscapes ?? false;
  const spans: SqlStatementSpan[] = [];
  let start = 0;
  let i = 0;
  let hasCode = false;
  let beginDepth = 0;
  let caseDepth = 0;
  let allowCompoundBegin = false;
  let headerWords: string[] = [];
  let previousWord = '';

  const flush = (end: number) => {
    if (hasCode) {
      const slice = sql.slice(start, end);
      if (slice.trim()) {
        spans.push({
          text: slice,
          codeStart: leadingCodeOffset(sql, start, end),
          end,
        });
      }
    }
    start = end;
    hasCode = false;
    beginDepth = 0;
    caseDepth = 0;
    allowCompoundBegin = false;
    headerWords = [];
    previousWord = '';
  };

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      i = skipLineComment(sql, i);
      continue;
    }
    if (ch === '/' && next === '*') {
      i = skipBlockComment(sql, i);
      continue;
    }
    if ((ch === 'E' || ch === 'e') && next === "'" && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')) {
      hasCode = true;
      previousWord = '';
      i = skipDelimited(sql, i + 1, "'", true);
      continue;
    }
    if (ch === "'") {
      hasCode = true;
      previousWord = '';
      i = skipDelimited(sql, i, "'", backslashEscapes);
      continue;
    }
    if (ch === '"' || ch === '`') {
      hasCode = true;
      previousWord = '';
      i = skipDelimited(sql, i, ch, false);
      continue;
    }
    if (ch === '$') {
      const endDollar = skipDollarQuoted(sql, i);
      if (endDollar !== null) {
        hasCode = true;
        previousWord = '';
        i = endDollar;
        continue;
      }
    }

    if (ch && /[A-Za-z_]/.test(ch)) {
      hasCode = true;
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j] ?? '')) j++;
      const upper = sql.slice(i, j).toUpperCase();

      if (headerWords.length < 6) {
        headerWords.push(upper);
        if (
          headerWords[0] === 'CREATE' &&
          (upper === 'TRIGGER' || upper === 'FUNCTION' || upper === 'PROCEDURE')
        ) {
          allowCompoundBegin = true;
        }
      }

      if (allowCompoundBegin) {
        if (upper === 'BEGIN') {
          beginDepth++;
        } else if (upper === 'CASE' && beginDepth > 0 && previousWord !== 'END') {
          caseDepth++;
        } else if (upper === 'END') {
          const nextWord = peekNextWord(sql, j);
          if (nextWord === 'CASE') {
            if (caseDepth > 0) caseDepth--;
          } else if (COMPOUND_END_KEYWORDS.has(nextWord)) {
            // Compound terminators (`END IF`, `END LOOP`, etc.) never close BEGIN or CASE.
          } else if (caseDepth > 0) {
            caseDepth--;
          } else if (beginDepth > 0) {
            beginDepth--;
          }
        }
      }

      previousWord = upper;
      i = j;
      continue;
    }

    if (ch === ';' && beginDepth === 0) {
      flush(i + 1);
      i++;
      continue;
    }
    if (ch && !/\s/.test(ch)) {
      hasCode = true;
      previousWord = '';
    }
    i++;
  }

  flush(sql.length);
  return spans;
};

/**
 * Collapse whitespace outside single/double/backtick quotes and strip trailing semicolons,
 * preserving exact interior whitespace inside string literals (e.g. `'a  b'` vs `'a b'`).
 */
export const normalizeSqlOutsideQuotes = (sql: string, options: SqlLexOptions = {}): string => {
  const backslashEscapes = options.backslashEscapes ?? false;
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (
      (ch === 'E' || ch === 'e') &&
      sql[i + 1] === "'" &&
      !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')
    ) {
      const end = skipDelimited(sql, i + 1, "'", true);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const end = skipDelimited(sql, i, "'", backslashEscapes);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const end = skipDelimited(sql, i, ch, false);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (/\s/.test(ch ?? '')) {
      if (!out.endsWith(' ')) out += ' ';
      while (i < sql.length && /\s/.test(sql[i] ?? '')) i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim().replace(/;\s*$/, '');
};
