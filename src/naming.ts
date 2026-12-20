import { createHash } from 'node:crypto';
import { DdlError } from './errors';
import { DDL_OBJECT_KIND_SET, type DdlObjectKind } from './types';

// Disallow '_' in namespaces so `ixddl_<ns>_` is prefix-free across distinct namespaces.
const SAFE_NAMESPACE = /^[A-Za-z][A-Za-z0-9]*$/;
const SAFE_SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const SAFE_OPERATOR_CLASS = /^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)?$/;
const SAFE_SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export const assertNamespace = (value: string): string => {
  if (typeof value !== 'string' || !SAFE_NAMESPACE.test(value)) {
    throw new DdlError(
      'invalid_definition',
      `Invalid DDL namespace '${String(value)}': must match ${SAFE_NAMESPACE.source} (alphanumeric, no underscores)`,
    );
  }
  return value;
};

export const assertIdentifier = (label: string, value: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new DdlError('invalid_definition', `Invalid ${label}: must be a non-empty identifier`);
  }
  return value;
};

export const assertSimpleSqlName = (label: string, value: string): string => {
  if (typeof value !== 'string' || !SAFE_SQL_IDENTIFIER.test(value)) {
    throw new DdlError(
      'invalid_definition',
      `Invalid ${label} '${String(value)}': must match ${SAFE_SQL_IDENTIFIER.source}`,
    );
  }
  return value;
};

export const assertOperatorClass = (label: string, value: string): string => {
  if (typeof value !== 'string' || !SAFE_OPERATOR_CLASS.test(value)) {
    throw new DdlError(
      'invalid_definition',
      `Invalid ${label} '${String(value)}': must match ${SAFE_OPERATOR_CLASS.source}`,
    );
  }
  return value;
};

export const assertSettingName = (value: string): string => {
  if (typeof value !== 'string' || !SAFE_SETTING_NAME.test(value)) {
    throw new DdlError(
      'invalid_definition',
      `Invalid session setting name '${String(value)}': must match ${SAFE_SETTING_NAME.source}`,
    );
  }
  return value;
};

export const assertSqlExpression = (label: string, value: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DdlError('invalid_definition', `Invalid ${label}: SQL expression must be non-empty`);
  }
  if (value.includes('\0')) {
    throw new DdlError('invalid_definition', `Invalid ${label}: SQL expression contains NUL byte`);
  }
  return value.trim();
};

export const assertNoUnknownKeys = (
  label: string,
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  dialect: string,
): void => {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new DdlError(
        'unsupported_dialect_feature',
        `${label}: option '${key}' is not supported by the '${dialect}' dialect`,
      );
    }
  }
};

const quoteDelimited = (value: string, delimiter: string): string =>
  `${delimiter}${value.split(delimiter).join(`${delimiter}${delimiter}`)}${delimiter}`;

export const quoteDouble = (identifier: string): string => quoteDelimited(identifier, '"');

export const quoteBacktick = (identifier: string): string => quoteDelimited(identifier, '`');

export const quoteSqlLiteral = (value: string): string => quoteDelimited(value, "'");

/** MySQL string literal quoting (escapes backslashes before single quotes for default SQL mode). */
export const quoteMysqlLiteral = (value: string): string =>
  `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

/** Pick a PostgreSQL dollar-quote delimiter guaranteed not to occur anywhere in `body`. */
export const dollarQuoteTag = (body: string): string => {
  let tag = '$ixddl$';
  let counter = 1;
  while (body.includes(tag)) {
    tag = `$ixddl_${counter}$`;
    counter++;
  }
  return tag;
};

export const managedPrefix = (namespace: string): string => `ixddl_${namespace}_`;

/**
 * Deterministic bounded database object name (`ixddl_<namespace>_<Table>_<key>`).
 * Appends an 8-hex SHA-256 suffix whenever byte length exceeds `maxBytes` or sanitization
 * altered characters (preventing `Audit-Log` vs `Audit_Log` collisions).
 */
export const managedObjectName = (
  namespace: string,
  table: string,
  key: string,
  maxBytes: number,
  suffix = '',
): string => {
  const sanitizedTable = table.replace(/[^A-Za-z0-9_]/g, '_');
  const sanitizedKey = key.replace(/[^A-Za-z0-9_]/g, '_');
  const sanitizedChanged = sanitizedTable !== table || sanitizedKey !== key;
  const base = `${managedPrefix(namespace)}${sanitizedTable}_${sanitizedKey}`;
  const raw = `${base}${suffix}`;

  if (!sanitizedChanged && Buffer.byteLength(raw, 'utf8') <= maxBytes) {
    return raw;
  }

  const hash = createHash('sha256')
    .update(JSON.stringify([namespace, table, key, suffix]))
    .digest('hex')
    .slice(0, 8);
  const tail = `_${hash}${suffix}`;
  const budget = maxBytes - Buffer.byteLength(tail, 'utf8');
  if (budget <= managedPrefix(namespace).length) {
    throw new DdlError(
      'invalid_definition',
      `Namespace '${namespace}' is too long for ${maxBytes}-byte identifier limit`,
    );
  }
  let head = base;
  while (Buffer.byteLength(head, 'utf8') > budget) {
    head = head.slice(0, -1);
  }
  return `${head}${tail}`;
};

export const assertUniqueObjectNames = (
  entries: readonly { readonly scope: string; readonly name: string; readonly label: string }[],
): void => {
  const seen = new Map<string, Map<string, string>>();
  for (const entry of entries) {
    let scopeMap = seen.get(entry.scope);
    if (!scopeMap) {
      scopeMap = new Map();
      seen.set(entry.scope, scopeMap);
    }
    const prior = scopeMap.get(entry.name);
    if (prior) {
      throw new DdlError(
        'invalid_definition',
        `Duplicate generated DDL object name '${entry.name}' between ${prior} and ${entry.label}`,
      );
    }
    scopeMap.set(entry.name, entry.label);
  }
};

export const specDigest = (payload: unknown): string =>
  createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);

const MARKER_PREFIX = 'prisma-ddl:v1:';

export type ParsedMarker = {
  readonly namespace: string;
  readonly kind: DdlObjectKind;
  readonly key: string;
  readonly specDigest: string;
  readonly catalogDigest?: string;
};

export const formatMarkerPrefix = (
  namespace: string,
  kind: DdlObjectKind,
  key: string,
  digest: string,
): string => `${MARKER_PREFIX}${namespace}:${kind}:${key}:${digest}:`;

export const formatMarker = (
  namespace: string,
  kind: DdlObjectKind,
  key: string,
  digest: string,
  actualCatalogDigest?: string,
): string =>
  actualCatalogDigest !== undefined
    ? `${formatMarkerPrefix(namespace, kind, key, digest)}${actualCatalogDigest}`
    : `${MARKER_PREFIX}${namespace}:${kind}:${key}:${digest}`;

const HEX_16 = /^[0-9a-f]{16}$/;
const HEX_32 = /^[0-9a-f]{32}$/;

export const parseMarker = (comment: string | null | undefined): ParsedMarker | undefined => {
  if (!comment?.startsWith(MARKER_PREFIX)) return undefined;
  const parts = comment.slice(MARKER_PREFIX.length).split(':');
  if (parts.length !== 4 && parts.length !== 5) return undefined;
  const [namespace, kind, key, parsedSpecDigest, parsedCatalogDigest] = parts;
  if (
    !namespace ||
    !SAFE_NAMESPACE.test(namespace) ||
    !key ||
    !SAFE_SQL_IDENTIFIER.test(key) ||
    !parsedSpecDigest ||
    !HEX_16.test(parsedSpecDigest) ||
    !kind ||
    !DDL_OBJECT_KIND_SET.has(kind) ||
    (parts.length === 5 && (!parsedCatalogDigest || !HEX_32.test(parsedCatalogDigest)))
  ) {
    return undefined;
  }
  return {
    namespace,
    kind: kind as DdlObjectKind,
    key,
    specDigest: parsedSpecDigest,
    ...(parsedCatalogDigest !== undefined ? { catalogDigest: parsedCatalogDigest } : {}),
  };
};

export const globalWeakMap = <Key extends object, Value>(
  symbolKey: string,
): WeakMap<Key, Value> => {
  const sym = Symbol.for(symbolKey);
  const g = globalThis as Record<symbol, WeakMap<Key, Value> | undefined>;
  let map = g[sym];
  if (!map) {
    map = new WeakMap<Key, Value>();
    g[sym] = map;
  }
  return map;
};
