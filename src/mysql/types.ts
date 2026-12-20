import type {
  MigrationSqlParts,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';

export type MysqlExpressionIndex = {
  /** SQL functional key part expression (must not fold to a plain column reference). */
  readonly expression: string;
  /** Whether the functional index enforces uniqueness. */
  readonly unique?: boolean;
};

export type MysqlImmutableOperation = 'update' | 'delete';

export type MysqlImmutableException = {
  /**
   * MySQL user session variable name (without leading `@`, e.g. `'app_allow_audit_purge'`).
   * Permits the listed operations when `SET @<variable> = 1` is active on the connection.
   * Guarded immutability (prevents accidental mutations; not a privilege boundary).
   */
  readonly variable: string;
  /** Explicit subset of operations permitted when `@<variable> = 1`. */
  readonly operations: readonly MysqlImmutableOperation[];
};

export type MysqlImmutablePolicy =
  | true
  | {
      /** Explicit connection-variable exception (`SET @<variable> = 1`) for maintenance/retention. */
      readonly allowWhenVariable?: MysqlImmutableException;
    };

export type MysqlTableDdl = {
  readonly checkConstraints?: Readonly<Record<string, string>>;
  readonly expressionIndexes?: Readonly<Record<string, MysqlExpressionIndex>>;
  /**
   * Generates `BEFORE UPDATE` and `BEFORE DELETE` triggers raising `SQLSTATE '45000'`.
   * Note: MySQL `TRUNCATE TABLE` and foreign-key cascades do not fire triggers.
   */
  readonly immutable?: MysqlImmutablePolicy;
};

export type MysqlDdlInput = {
  /** Alphanumeric identifier namespace scoping managed object names & ownership markers. */
  readonly namespace: string;
  /** Optional database/schema name (defaults to the connection's `DATABASE()`). */
  readonly schema?: string;
  /** Table-scoped DDL objects keyed by physical table name. */
  readonly tables?: Readonly<Record<string, MysqlTableDdl>>;
};

export type MysqlDdlHandle = {
  readonly dialect: 'mysql';
  readonly namespace: string;
  readonly schema?: string;
  /** Reconcile managed objects against a live MySQL 8 database. */
  sync(connection: SqlConnection, options?: SyncOptions): Promise<SyncResult>;
  /** Read-only `information_schema` verification (presence, enforcement, drift, expressions, orphans). */
  verify(connection: SqlConnection): Promise<VerifyResult>;
  /** Assert `verify()` succeeds or throw `DdlError('verification_failed')`. */
  verifyOrThrow(connection: SqlConnection): Promise<void>;
  /** Drop all objects owned by this namespace. */
  dropManaged(connection: SqlConnection): Promise<readonly string[]>;
  /** Render `before` / `after` SQL delta from `previous` (or full baseline when `null`). */
  migrationSqlParts(previous: MysqlDdlHandle | null): MigrationSqlParts;
  /** Compose a migration or baseline SQL script combining Prisma SQL and managed DDL delta. */
  composeMigrationSql(previous: MysqlDdlHandle | null, prismaMigrationSql?: string): string;
};
