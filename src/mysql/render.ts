import { DdlError } from '../errors';
import { formatMarker, quoteBacktick, quoteMysqlLiteral } from '../naming';
import type { NormalizedCheck } from '../reconcile';
import { skipDelimited, unquoteIdentifier } from '../sqlLex';
import type { NormalizedMysqlExpressionIndex, NormalizedMysqlImmutable } from './normalize';
import type { MysqlImmutableOperation } from './types';

const MYSQL_MAX_INDEX_COMMENT_BYTES = 1024;

const qualifyMysql = (schema: string | undefined, name: string): string =>
  schema ? `${quoteBacktick(schema)}.${quoteBacktick(name)}` : quoteBacktick(name);

export const renderMysqlCheckAddSql = (check: NormalizedCheck, schema?: string): string =>
  `ALTER TABLE ${qualifyMysql(schema, check.table)} ADD CONSTRAINT ${quoteBacktick(check.objectName)} CHECK (${check.expression});`;

export const renderMysqlCheckDropSql = (table: string, name: string, schema?: string): string =>
  `ALTER TABLE ${qualifyMysql(schema, table)} DROP CHECK ${quoteBacktick(name)};`;

export const renderMysqlExpressionIndexCreateSql = (
  namespace: string,
  idx: NormalizedMysqlExpressionIndex,
  schema?: string,
): string => {
  const uniquePart = idx.unique ? 'UNIQUE ' : '';
  const marker = formatMarker(namespace, 'expressionIndex', idx.key, idx.specDigest);
  if (Buffer.byteLength(marker, 'utf8') > MYSQL_MAX_INDEX_COMMENT_BYTES) {
    throw new DdlError(
      'invalid_definition',
      `MySQL index comment marker for '${idx.table}.${idx.key}' exceeds ${MYSQL_MAX_INDEX_COMMENT_BYTES} bytes`,
    );
  }
  return `CREATE ${uniquePart}INDEX ${quoteBacktick(idx.objectName)} ON ${qualifyMysql(schema, idx.table)} ((${idx.expression})) COMMENT ${quoteMysqlLiteral(marker)};`;
};

export const renderMysqlIndexDropSql = (table: string, name: string, schema?: string): string =>
  `DROP INDEX ${quoteBacktick(name)} ON ${qualifyMysql(schema, table)};`;

export const renderMysqlImmutableTriggerBody = (
  namespace: string,
  imm: NormalizedMysqlImmutable,
  op: MysqlImmutableOperation,
): string => {
  const event = op.toUpperCase();
  const marker = formatMarker(namespace, 'immutable', `immutable_${op}`, imm.specDigest);
  const msg = quoteMysqlLiteral(`Table "${imm.table}" is immutable (${event} blocked)`);
  const allowVar = imm.allowWhenVariable?.operations.includes(op)
    ? imm.allowWhenVariable.variable
    : undefined;
  return allowVar
    ? `BEGIN /* ${marker} */ IF NOT (@${allowVar} <=> 1) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = ${msg}; END IF; END`
    : `BEGIN /* ${marker} */ SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = ${msg}; END`;
};

export const renderMysqlImmutableTriggerSql = (
  namespace: string,
  imm: NormalizedMysqlImmutable,
  op: MysqlImmutableOperation,
  schema?: string,
): string => {
  const triggerName = op === 'update' ? imm.updateTriggerName : imm.deleteTriggerName;
  const event = op.toUpperCase();
  const body = renderMysqlImmutableTriggerBody(namespace, imm, op);
  return `CREATE TRIGGER ${qualifyMysql(schema, triggerName)} BEFORE ${event} ON ${qualifyMysql(schema, imm.table)} FOR EACH ROW ${body};`;
};

export const renderMysqlTriggerDropSql = (triggerName: string, schema?: string): string =>
  `DROP TRIGGER IF EXISTS ${qualifyMysql(schema, triggerName)};`;

// Strictly anchored to the leading `BEGIN /* prisma-ddl:v1:... */` comment (never matches inside string literals).
const MYSQL_TRIGGER_MARKER_RE = /^\s*BEGIN\s+\/\*\s*(prisma-ddl:v1:[^\s*]+)\s*\*\//i;

/** Extract the leading embedded `prisma-ddl:v1:...` marker comment from a MySQL trigger body, if present. */
export const extractMysqlTriggerMarker = (statement: string): string | undefined =>
  MYSQL_TRIGGER_MARKER_RE.exec(statement)?.[1];

const NON_CALL_KEYWORDS = new Set([
  'and',
  'or',
  'not',
  'xor',
  'when',
  'then',
  'else',
  'case',
  'between',
  'is',
  'as',
  'binary',
  'interval',
  'like',
  'regexp',
  'rlike',
]);

const CHARSET_PRECEDING_TOKENS = new Set([')', 'char', 'varchar', 'nchar', 'text', 'binary']);
const MYSQL_LITERAL_KEYWORDS = new Set(['true', 'false', 'null']);

const MYSQL_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '0': String.fromCharCode(0),
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\x1a',
  '\\': '\\',
  "'": "'",
  '"': '"',
};

/**
 * Decode a MySQL string literal (`'...'` or `"..."` in default mode) to a canonical JSON-encoded
 * `str:<value>` token so `\'` vs `''` normalize identically while `\n` vs `\\n` and `"Ab  C"` vs
 * `"ab c"` remain strictly distinct.
 */
const canonicalizeMysqlStringLiteral = (rawLiteral: string): string => {
  const quote = rawLiteral[0] ?? "'";
  const inner = rawLiteral.slice(1, -1);
  let decoded = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1] ?? '';
      // Per MySQL string literal semantics, `\%` and `\_` preserve the backslash for LIKE patterns.
      if (next === '%' || next === '_') {
        decoded += `\\${next}`;
      } else {
        decoded += MYSQL_ESCAPE_MAP[next] ?? next;
      }
      i++;
      continue;
    }
    if (ch === quote && inner[i + 1] === quote) {
      decoded += quote;
      i++;
      continue;
    }
    decoded += ch;
  }
  return `str:${JSON.stringify(decoded)}`;
};

/**
 * Decode MySQL 8 `information_schema.CHECK_CONSTRAINTS.CHECK_CLAUSE` escaped string literals
 * (`\'O\\\'Reilly\'`) by removing one escaping layer so `canonicalizeMysqlStringLiteral` matches
 * normal SQL literals (`'O''Reilly'`).
 */
const scanMysqlEscapedLiteral = (
  clause: string,
  start: number,
): { readonly literal: string; readonly end: number } => {
  let i = start + 2; // skip opening `\'`
  let inner = '';
  while (i < clause.length) {
    if (clause.slice(i, i + 4) === "\\\\\\'") {
      inner += "\\'";
      i += 4;
      continue;
    }
    if (clause[i] === '\\' && clause[i + 1] === '\\') {
      inner += '\\';
      i += 2;
      continue;
    }
    if (clause[i] === '\\' && clause[i + 1] === "'") {
      return { literal: canonicalizeMysqlStringLiteral(`'${inner}'`), end: i + 2 };
    }
    inner += clause[i];
    i++;
  }
  return { literal: canonicalizeMysqlStringLiteral(`'${inner}'`), end: i };
};

const isCallOrListOpener = (prevToken: string | undefined): boolean => {
  if (!prevToken) return false;
  if (NON_CALL_KEYWORDS.has(prevToken)) return false;
  return /^[a-z_][a-z0-9_$]*$/.test(prevToken);
};

const OPERATOR_PRECEDENCE: Readonly<Record<string, number>> = {
  or: 1,
  '||': 1,
  xor: 2,
  and: 3,
  '&&': 3,
  not: 4,
  '=': 5,
  '<>': 5,
  '<=>': 5,
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  is: 5,
  in: 5,
  like: 5,
  regexp: 5,
  rlike: 5,
  between: 5,
  '|': 6,
  '&': 7,
  '<<': 8,
  '>>': 8,
  '+': 9,
  '-': 9,
  '*': 10,
  '/': 10,
  '%': 10,
  div: 10,
  mod: 10,
  '^': 11,
  '!': 12,
  '~': 12,
  'u-': 12,
  'u+': 12,
};

const operatorPrecedence = (token: string | undefined): number =>
  token ? (OPERATOR_PRECEDENCE[token] ?? 0) : 0;

/**
 * Strip ONLY redundant non-call parentheses (`minInnerPrecedence > max(leftOp, rightOp)`),
 * collapsing MySQL's `((a >= 0) and (b >= 0))` / `((a + b) >= 0)` while strictly preserving
 * precedence-changing groups like `(a = 1 OR b = 1) AND c = 1` and `(a + b) * c`.
 */
const stripRedundantGroupingParens = (tokens: readonly string[]): string[] => {
  const work = [...tokens];
  // Repeat inner-to-outer until fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    const openStack: number[] = [];
    for (let i = 0; i < work.length; i++) {
      if (work[i] === '(') {
        openStack.push(i);
      } else if (work[i] === ')') {
        const openIdx = openStack.pop();
        if (openIdx === undefined) continue;
        // Never strip call/list parens (`lower(...)`, `in (...)`, `cast(...)`).
        if (isCallOrListOpener(work[openIdx - 1])) continue;

        const leftPrec = operatorPrecedence(work[openIdx - 1]);
        const rightPrec = operatorPrecedence(work[i + 1]);
        const outerPrec = Math.max(leftPrec, rightPrec);

        let minInnerPrec = Number.POSITIVE_INFINITY;
        let depth = 0;
        for (let k = openIdx + 1; k < i; k++) {
          const tok = work[k];
          if (tok === '(') depth++;
          else if (tok === ')') depth--;
          else if (depth === 0) {
            const p = operatorPrecedence(tok);
            if (p > 0 && p < minInnerPrec) minInnerPrec = p;
          }
        }

        if (minInnerPrec > outerPrec) {
          work.splice(i, 1);
          work.splice(openIdx, 1);
          changed = true;
          break;
        }
      }
    }
  }
  return work;
};

/**
 * Token-based, precedence-preserving canonicalizer for MySQL `CHECK_CLAUSE` and
 * `STATISTICS.EXPRESSION` drift checks.
 */
export const normalizeMysqlClause = (clause: string): string => {
  const tokens: string[] = [];
  let prevWasValue = false;
  let i = 0;

  while (i < clause.length) {
    const ch = clause[i];
    if (!ch || /\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '\\' && clause[i + 1] === "'") {
      const scanned = scanMysqlEscapedLiteral(clause, i);
      tokens.push(scanned.literal);
      prevWasValue = true;
      i = scanned.end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipDelimited(clause, i, ch, true);
      tokens.push(canonicalizeMysqlStringLiteral(clause.slice(i, end)));
      prevWasValue = true;
      i = end;
      continue;
    }
    if (ch === '`') {
      const end = skipDelimited(clause, i, '`', false);
      const ident = unquoteIdentifier(clause.slice(i, end));
      if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(ident)) {
        const lower = ident.toLowerCase();
        // Keep backtick-quoted keywords distinct from SQL keywords/operators (`\`interval\`` vs `INTERVAL`).
        tokens.push(
          NON_CALL_KEYWORDS.has(lower) ||
            MYSQL_LITERAL_KEYWORDS.has(lower) ||
            operatorPrecedence(lower) > 0
            ? `col:${lower}`
            : lower,
        );
      } else {
        tokens.push(`\`${ident}\``);
      }
      prevWasValue = true;
      i = end;
      continue;
    }
    // Strip MySQL charset introducers such as `_utf8mb4'foo'` or `_utf8mb4\'foo\'`.
    if (ch === '_') {
      const introMatch = /^_[A-Za-z0-9_]+(?=\\?['"])/.exec(clause.slice(i));
      if (introMatch) {
        i += introMatch[0].length;
        continue;
      }
    }
    // Expand JSON shorthand operators `col->>'$.k'` / `col->'$.k'` to MySQL's canonical form.
    if (clause.slice(i, i + 3) === '->>' || clause.slice(i, i + 2) === '->') {
      const isUnquote = clause.slice(i, i + 3) === '->>';
      i += isUnquote ? 3 : 2;
      while (i < clause.length && /\s/.test(clause[i] ?? '')) i++;
      if (clause[i] === "'" || clause[i] === '"') {
        const end = skipDelimited(clause, i, clause[i] ?? "'", true);
        const pathLit = canonicalizeMysqlStringLiteral(clause.slice(i, end));
        const lhs = tokens.pop() ?? '';
        if (isUnquote) {
          tokens.push('json_unquote', '(', 'json_extract', '(', lhs, ',', pathLit, ')', ')');
        } else {
          tokens.push('json_extract', '(', lhs, ',', pathLit, ')');
        }
        prevWasValue = true;
        i = end;
        continue;
      }
      tokens.push(isUnquote ? '->>' : '->');
      prevWasValue = false;
      continue;
    }
    const three = clause.slice(i, i + 3);
    if (three === '<=>') {
      tokens.push(three);
      prevWasValue = false;
      i += 3;
      continue;
    }
    const two = clause.slice(i, i + 2);
    if (
      two === '<=' ||
      two === '>=' ||
      two === '<>' ||
      two === '!=' ||
      two === '<<' ||
      two === '>>' ||
      two === '||' ||
      two === '&&'
    ) {
      tokens.push(two === '!=' ? '<>' : two);
      prevWasValue = false;
      i += 2;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < clause.length && /[A-Za-z0-9_$]/.test(clause[j] ?? '')) j++;
      const word = clause.slice(i, j).toLowerCase();
      // Strip MySQL's implicit `charset <name>` suffix added inside `CAST(... AS CHAR(n) CHARSET utf8mb4)`.
      if (word === 'charset' && CHARSET_PRECEDING_TOKENS.has(tokens[tokens.length - 1] ?? '')) {
        let k = j;
        while (k < clause.length && /\s/.test(clause[k] ?? '')) k++;
        let kEnd = k;
        while (kEnd < clause.length && /[A-Za-z0-9_]+/.test(clause[kEnd] ?? '')) kEnd++;
        if (kEnd > k) {
          i = kEnd;
          continue;
        }
      }
      tokens.push(word);
      prevWasValue = !NON_CALL_KEYWORDS.has(word) && operatorPrecedence(word) === 0;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < clause.length && /[0-9.]/.test(clause[j] ?? '')) j++;
      tokens.push(clause.slice(i, j));
      prevWasValue = true;
      i = j;
      continue;
    }
    if (ch === '-' || ch === '+') {
      tokens.push(prevWasValue ? ch : `u${ch}`);
      prevWasValue = false;
      i++;
      continue;
    }
    tokens.push(ch);
    prevWasValue = ch === ')';
    i++;
  }

  return stripRedundantGroupingParens(tokens).join(' ');
};
