export type DdlDialect = 'postgresql' | 'mysql' | 'sqlite';

export const DDL_OBJECT_KINDS = [
  'extension',
  'check',
  'expressionIndex',
  'exclusion',
  'immutable',
] as const;

export type DdlObjectKind = (typeof DDL_OBJECT_KINDS)[number];

export const DDL_OBJECT_KIND_SET: ReadonlySet<string> = new Set(DDL_OBJECT_KINDS);

export type DdlDiagnosticCode =
  | 'missing'
  | 'spec_drift'
  | 'catalog_drift'
  | 'unvalidated'
  | 'not_enforced'
  | 'invalid_index'
  | 'plain_column_index'
  | 'disabled_trigger'
  | 'unmanaged_conflict'
  | 'orphan';

export type DdlDiagnostic = {
  readonly code: DdlDiagnosticCode;
  readonly kind: DdlObjectKind;
  readonly name: string;
  readonly table?: string;
  readonly message: string;
};

export type VerifyResult = {
  readonly ok: boolean;
  readonly diagnostics: readonly DdlDiagnostic[];
};

export type SyncOptions = {
  /**
   * Drop and recreate managed objects whose declared specification changed.
   * Defaults to `false` (fails closed with `DdlError('managed_drift')`).
   */
  readonly replaceChanged?: boolean;
  /**
   * Drop owned objects in this namespace that are no longer declared in the specification.
   * Defaults to `false` so switching branches against a shared database never silently drops invariants.
   */
  readonly prune?: boolean;
};

export type SyncResult = {
  readonly created: readonly string[];
  readonly replaced: readonly string[];
  readonly repaired: readonly string[];
  readonly pruned: readonly string[];
  readonly unchanged: readonly string[];
};

export type MigrationSqlParts = {
  /** SQL that must execute before Prisma's migration SQL (e.g., PostgreSQL extensions). */
  readonly before: string;
  /** SQL that executes after Prisma's migration SQL (checks, expression indexes, triggers, drops). */
  readonly after: string;
};

/**
 * Minimal driver-agnostic SQL connection accepted by all `@inixiative/prisma-ddl` operations.
 * Wraps `pg.Pool`, `Bun.SQL`, `mysql2`, `bun:sqlite`, `@libsql/client`, or Prisma raw methods.
 */
export type SqlConnection = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<Row[]>;
  execute(sql: string): Promise<void>;
};
