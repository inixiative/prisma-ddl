import { DdlError } from './errors';
import {
  assertSimpleSqlName,
  assertSqlExpression,
  managedObjectName,
  managedPrefix,
  type ParsedMarker,
  parseMarker,
  specDigest,
} from './naming';
import type { DdlObjectKind, SqlConnection, VerifyResult } from './types';

export const BASE_SYNC_OPTION_KEYS: ReadonlySet<string> = new Set(['replaceChanged', 'prune']);

export const POSTGRES_ONLY_SYNC_OPTION_KEYS: ReadonlySet<string> = new Set([
  'concurrentIndexes',
  'stagedCheckValidation',
]);

/** Nested table -> name lookup map (zero NUL-delimited composite string keys). */
export class TableObjectMap<Value> {
  private readonly byTable = new Map<string, Map<string, Value>>();
  private readonly caseInsensitive: boolean;

  constructor(options?: { readonly caseInsensitive?: boolean }) {
    this.caseInsensitive = options?.caseInsensitive ?? false;
  }

  private folded(identifier: string): string {
    return this.caseInsensitive ? identifier.toLowerCase() : identifier;
  }

  set(table: string, name: string, value: Value): void {
    const key = this.folded(table);
    let inner = this.byTable.get(key);
    if (!inner) {
      inner = new Map();
      this.byTable.set(key, inner);
    }
    inner.set(this.folded(name), value);
  }

  entry(table: string, name: string): Value | undefined {
    return this.byTable.get(this.folded(table))?.get(this.folded(name));
  }

  has(table: string, name: string): boolean {
    return this.byTable.get(this.folded(table))?.has(this.folded(name)) ?? false;
  }
}

export const indexByTableAndName = <Row>(
  rows: readonly Row[],
  tableOf: (row: Row) => string,
  nameOf: (row: Row) => string,
  options?: { readonly caseInsensitive?: boolean },
): TableObjectMap<Row> => {
  const map = new TableObjectMap<Row>(options);
  for (const row of rows) {
    map.set(tableOf(row), nameOf(row), row);
  }
  return map;
};

export const makeVerifyOrThrow =
  (verify: (connection: SqlConnection) => Promise<VerifyResult>) =>
  async (connection: SqlConnection): Promise<void> => {
    const result = await verify(connection);
    if (!result.ok) {
      const summary = result.diagnostics.map((d) => `[${d.code}] ${d.message}`).join('\n');
      throw new DdlError('verificationFailed', `DDL verification failed:\n${summary}`);
    }
  };

/** Normalize the definition the last migration was composed from, which must name the same objects. */
export const previousSpecOf = <
  Definition,
  Spec extends { readonly namespace: string; readonly schema?: string },
>(
  previous: Definition | null,
  current: Spec,
  normalize: (definition: Definition) => Spec,
): Spec | null => {
  if (previous === null) return null;
  const previousSpec = normalize(previous);
  for (const field of ['namespace', 'schema'] as const) {
    if (previousSpec[field] === current[field]) continue;
    throw new DdlError(
      'invalidDefinition',
      `previous definition ${field} '${previousSpec[field] ?? ''}' does not match current ${field} '${current[field] ?? ''}'`,
    );
  }
  return previousSpec;
};

export const parseOwnedMarker = (
  objectName: string,
  comment: string | null | undefined,
  namespace: string,
  kind: DdlObjectKind,
): ParsedMarker | undefined => {
  if (!objectName.startsWith(managedPrefix(namespace))) return undefined;
  const parsed = parseMarker(comment);
  if (!parsed || parsed.namespace !== namespace || parsed.kind !== kind) return undefined;
  return parsed;
};

export type NormalizedCheck = {
  readonly kind: 'check';
  readonly table: string;
  readonly key: string;
  readonly objectName: string;
  readonly expression: string;
  readonly specDigest: string;
};

export const normalizeCheckConstraints = (
  dialect: 'postgresql' | 'mysql',
  namespace: string,
  table: string,
  checks: Readonly<Record<string, string>> | undefined,
  maxBytes: number,
): NormalizedCheck[] => {
  const out: NormalizedCheck[] = [];
  for (const [key, rawExpression] of Object.entries(checks ?? {})) {
    assertSimpleSqlName(`tables.${table}.checkConstraints key`, key);
    const expression = assertSqlExpression(
      `tables.${table}.checkConstraints.${key}`,
      rawExpression,
    );
    out.push({
      kind: 'check',
      table,
      key,
      objectName: managedObjectName(namespace, table, key, maxBytes),
      expression,
      specDigest: specDigest([dialect, 'check', table, key, expression]),
    });
  }
  return out;
};

export type SpecDeltaChunks = {
  /** Statements dropping removed or changed objects (scheduled BEFORE Prisma's migration SQL). */
  readonly drops: readonly string[];
  /** Statements creating added, changed, or rebuilt-table objects (scheduled AFTER Prisma's SQL). */
  readonly creates: readonly string[];
};

export const asciiLower = (value: string): string =>
  value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));

/**
 * Compute separated `drops` (before Prisma DDL) and `creates` (after Prisma DDL) for one object
 * kind between `previous` and `current`. Placing all drops before Prisma SQL guarantees removals
 * succeed even when Prisma drops/renames the table or when one object kind replaces another under
 * the same generated name.
 */
export const renderSpecDelta = <Item extends { readonly table: string }>(params: {
  readonly current: readonly Item[];
  readonly previous: readonly Item[] | null;
  readonly keyOf: (item: Item) => string;
  readonly digestOf: (item: Item) => string;
  readonly renderDrop: (item: Item) => string;
  readonly renderCreate: (item: Item) => readonly string[];
  /** Whether Prisma's SQL removed `item` with its table or column, so it is created again even if unchanged. */
  readonly isRebuilt?: (item: Item) => boolean;
  /**
   * Put `renderDrop` (which must be `IF EXISTS`) in front of every create, so an object that already
   * holds the name is replaced rather than colliding: one a merged branch's replay could not see.
   */
  readonly dropsBeforeEachCreate?: boolean;
}): SpecDeltaChunks => {
  const {
    current,
    previous,
    keyOf,
    digestOf,
    renderDrop,
    renderCreate,
    isRebuilt,
    dropsBeforeEachCreate,
  } = params;
  const drops: string[] = [];
  const creates: string[] = [];

  const prevByKey = new Map<string, Item>((previous ?? []).map((item) => [keyOf(item), item]));
  const currentKeys = new Set(current.map(keyOf));

  if (previous) {
    for (const prevItem of previous) {
      if (!currentKeys.has(keyOf(prevItem))) {
        drops.push(renderDrop(prevItem));
      }
    }
  }

  for (const item of current) {
    const prevItem = prevByKey.get(keyOf(item));
    const tableRebuilt = isRebuilt?.(item) ?? false;
    if (prevItem && digestOf(prevItem) === digestOf(item) && !tableRebuilt) {
      continue;
    }
    if (prevItem) drops.push(renderDrop(prevItem));
    if (dropsBeforeEachCreate) creates.push(renderDrop(item));
    creates.push(...renderCreate(item));
  }

  return { drops, creates };
};
