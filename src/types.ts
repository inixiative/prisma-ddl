export type DdlDialect = 'postgresql' | 'mysql' | 'sqlite';

export const DDL_OBJECT_KINDS = ['extension', 'check', 'expressionIndex', 'exclusion'] as const;

export type DdlObjectKind = (typeof DDL_OBJECT_KINDS)[number];

export const DDL_OBJECT_KIND_SET: ReadonlySet<string> = new Set(DDL_OBJECT_KINDS);

export type DdlDiagnosticCode =
  | 'missing'
  | 'specDrift'
  | 'catalogDrift'
  | 'unvalidated'
  | 'notEnforced'
  | 'invalidIndex'
  | 'plainColumnIndex'
  | 'unmanagedConflict'
  | 'orphan';

/** What has a declared object's name instead: an orphan that prune would drop, or something we do not own. */
export type NameHolder = 'orphan' | 'unowned';

export type NameLookup<Row> = { readonly row?: Row; readonly heldBy?: NameHolder };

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
   * Drop and recreate managed objects whose declaration changed.
   * Defaults to `false` (fails closed with `DdlError('managedDrift')`).
   */
  readonly replaceChanged?: boolean;
  /**
   * Drop owned objects in this namespace that are no longer declared in the definition.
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
  /** SQL that must execute before Prisma's migration SQL (PostgreSQL extensions, and drops of removed or changed objects). */
  readonly before: string;
  /** SQL that executes after Prisma's migration SQL (checks, expression indexes, exclusions). */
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
