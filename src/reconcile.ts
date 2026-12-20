import { DdlError } from './errors';
import {
  assertSimpleSqlName,
  assertSqlExpression,
  globalWeakMap,
  managedObjectName,
  managedPrefix,
  type ParsedMarker,
  parseMarker,
  specDigest,
} from './naming';
import type { DdlDialect, DdlObjectKind, SqlConnection, VerifyResult } from './types';

export const BASE_SYNC_OPTION_KEYS: ReadonlySet<string> = new Set(['replaceChanged', 'prune']);

/** Nested table -> name lookup map (zero NUL-delimited composite string keys). */
export class TableObjectMap<Value> {
  private readonly byTable = new Map<string, Map<string, Value>>();
  private readonly caseInsensitiveTable: boolean;

  constructor(options?: { readonly caseInsensitiveTable?: boolean }) {
    this.caseInsensitiveTable = options?.caseInsensitiveTable ?? false;
  }

  private normalizeTable(table: string): string {
    return this.caseInsensitiveTable ? table.toLowerCase() : table;
  }

  set(table: string, name: string, value: Value): void {
    const key = this.normalizeTable(table);
    let inner = this.byTable.get(key);
    if (!inner) {
      inner = new Map();
      this.byTable.set(key, inner);
    }
    inner.set(name, value);
  }

  entry(table: string, name: string): Value | undefined {
    return this.byTable.get(this.normalizeTable(table))?.get(name);
  }

  has(table: string, name: string): boolean {
    return this.byTable.get(this.normalizeTable(table))?.has(name) ?? false;
  }
}

export const indexByTableAndName = <Row>(
  rows: readonly Row[],
  tableOf: (row: Row) => string,
  nameOf: (row: Row) => string,
  options?: { readonly caseInsensitiveTable?: boolean },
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
      throw new DdlError('verification_failed', `DDL verification failed:\n${summary}`);
    }
  };

export type SpecRegistry<
  Handle extends object,
  Spec extends { namespace: string; schema?: string },
> = {
  register(handle: Handle, spec: Spec): void;
  resolvePrevious(previous: Handle | null, current: Spec): Spec | null;
};

export const makeSpecRegistry = <
  Handle extends object,
  Spec extends { readonly namespace: string; readonly schema?: string },
>(
  dialect: DdlDialect,
): SpecRegistry<Handle, Spec> => {
  const store = globalWeakMap<Handle, Spec>(`@inixiative/prisma-ddl/specs/${dialect}@1`);
  return {
    register(handle, spec) {
      store.set(handle, spec);
    },
    resolvePrevious(previous, current) {
      if (!previous) return null;
      const prevSpec = store.get(previous);
      if (!prevSpec) {
        throw new DdlError(
          'invalid_definition',
          `previous handle was not created by ${dialect} defineDdl()`,
        );
      }
      if (prevSpec.namespace !== current.namespace) {
        throw new DdlError(
          'invalid_definition',
          `previous handle namespace '${prevSpec.namespace}' does not match current namespace '${current.namespace}'`,
        );
      }
      if (prevSpec.schema !== current.schema) {
        throw new DdlError(
          'invalid_definition',
          `previous handle schema '${prevSpec.schema ?? ''}' does not match current schema '${current.schema ?? ''}'`,
        );
      }
      return prevSpec;
    },
  };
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

export const normalizeImmutableOperations = <Operation extends string>(
  label: string,
  operations: readonly Operation[],
  allowed: ReadonlySet<Operation>,
): readonly Operation[] => {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new DdlError('invalid_definition', `${label} must be a non-empty array`);
  }
  for (const op of operations) {
    if (!allowed.has(op)) {
      throw new DdlError('invalid_definition', `${label}: unknown operation '${String(op)}'`);
    }
  }
  return [...new Set(operations)].sort() as Operation[];
};

export type SpecDeltaChunks = {
  /** Statements dropping removed or changed objects (scheduled BEFORE Prisma's migration SQL). */
  readonly drops: readonly string[];
  /** Statements creating added, changed, or rebuilt-table objects (scheduled AFTER Prisma's SQL). */
  readonly creates: readonly string[];
};

/**
 * Compute separated `drops` (before Prisma DDL) and `creates` (after Prisma DDL) for one object
 * kind between `previous` and `current`. Placing all drops before Prisma SQL guarantees removals
 * succeed even when Prisma drops/renames the table or when one object kind replaces another under
 * the same generated name.
 */
export const asciiLower = (value: string): string =>
  value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));

export const renderSpecDelta = <Item extends { readonly table: string }>(params: {
  readonly current: readonly Item[];
  readonly previous: readonly Item[] | null;
  readonly keyOf: (item: Item) => string;
  readonly digestOf: (item: Item) => string;
  readonly renderDrop: (item: Item) => readonly string[];
  readonly renderCreate: (item: Item, isReplacement: boolean) => readonly string[];
  readonly atomicReplace?: boolean;
  readonly rebuiltTables?: ReadonlySet<string>;
  readonly asciiCaseInsensitiveRebuiltTables?: boolean;
}): SpecDeltaChunks => {
  const {
    current,
    previous,
    keyOf,
    digestOf,
    renderDrop,
    renderCreate,
    atomicReplace,
    rebuiltTables,
    asciiCaseInsensitiveRebuiltTables,
  } = params;
  const drops: string[] = [];
  const creates: string[] = [];

  const prevByKey = new Map<string, Item>((previous ?? []).map((item) => [keyOf(item), item]));
  const currentKeys = new Set(current.map(keyOf));

  if (previous) {
    for (const prevItem of previous) {
      if (!currentKeys.has(keyOf(prevItem))) {
        drops.push(...renderDrop(prevItem));
      }
    }
  }

  for (const item of current) {
    const prevItem = prevByKey.get(keyOf(item));
    const tableLookup = asciiCaseInsensitiveRebuiltTables ? asciiLower(item.table) : item.table;
    const tableRebuilt = rebuiltTables?.has(tableLookup) ?? false;
    if (prevItem && digestOf(prevItem) === digestOf(item) && !tableRebuilt) {
      continue;
    }
    const isReplacement = Boolean(prevItem && !tableRebuilt);
    if (isReplacement && !atomicReplace) {
      drops.push(...renderDrop(prevItem as Item));
    }
    creates.push(...renderCreate(item, isReplacement));
  }

  return { drops, creates };
};
