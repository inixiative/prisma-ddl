import type {
  MigrationSqlParts,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';

export type SqliteExpressionIndex = {
  /** SQL expression to index (must not fold to a plain column reference). */
  readonly expression: string;
  /** Whether the expression index enforces uniqueness. */
  readonly unique?: boolean;
  /** Optional partial index predicate (`WHERE ...`). */
  readonly where?: string;
};

export type SqliteTableDdl = {
  readonly expressionIndexes?: Readonly<Record<string, SqliteExpressionIndex>>;
  /**
   * Generates `BEFORE UPDATE` and `BEFORE DELETE` triggers calling `RAISE(ABORT, ...)`.
   * Note: SQLite `INSERT OR REPLACE` only fires `DELETE` triggers when `PRAGMA recursive_triggers = ON`.
   * Post-push `CHECK` constraints are intentionally unsupported on SQLite because `ALTER TABLE`
   * cannot add check constraints without rebuilding the table.
   */
  readonly immutable?: true;
};

export type SqliteDdlInput = {
  /** Alphanumeric identifier namespace scoping managed object names. */
  readonly namespace: string;
  /** Table-scoped DDL objects keyed by physical table name. */
  readonly tables?: Readonly<Record<string, SqliteTableDdl>>;
};

export type SqliteDdlHandle = {
  readonly dialect: 'sqlite';
  readonly namespace: string;
  /** Reconcile managed objects against a live SQLite database. */
  sync(connection: SqlConnection, options?: SyncOptions): Promise<SyncResult>;
  /** Read-only `sqlite_master` + `PRAGMA index_xinfo` verification. */
  verify(connection: SqlConnection): Promise<VerifyResult>;
  /** Assert `verify()` succeeds or throw `DdlError('verification_failed')`. */
  verifyOrThrow(connection: SqlConnection): Promise<void>;
  /** Drop all objects owned by this namespace. */
  dropManaged(connection: SqlConnection): Promise<readonly string[]>;
  /** Render `before` / `after` SQL delta from `previous` (or full baseline when `null`). */
  migrationSqlParts(previous: SqliteDdlHandle | null): MigrationSqlParts;
  /**
   * Compose a migration or baseline SQL script combining Prisma SQL and managed DDL delta.
   * Automatically re-emits managed expression indexes and triggers on tables rebuilt by
   * Prisma's SQLite `RedefineTables` (`DROP TABLE` / `ALTER TABLE ... RENAME TO`) blocks.
   */
  composeMigrationSql(previous: SqliteDdlHandle | null, prismaMigrationSql?: string): string;
};
