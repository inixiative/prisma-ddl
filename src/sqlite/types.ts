import type { DdlMigrationChange } from '../migrationChanges';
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

/**
 * SQLite has no `checkConstraints`: `ALTER TABLE` cannot add a check without rebuilding the table.
 */
export type SqliteTableDdl = {
  readonly expressionIndexes?: Readonly<Record<string, SqliteExpressionIndex>>;
};

export type SqliteDdlDefinition = {
  /** Alphanumeric identifier namespace scoping managed object names. */
  readonly namespace: string;
  /** Table-scoped DDL objects keyed by physical table name. */
  readonly tables?: Readonly<Record<string, SqliteTableDdl>>;
};

export type SqliteDdlHandle = {
  readonly dialect: 'sqlite';
  readonly namespace: string;
  /** The definition as plain JSON, copied when the handle was defined. */
  readonly definition: SqliteDdlDefinition;
  /** Reconcile managed objects against a live SQLite database. */
  sync(connection: SqlConnection, options?: SyncOptions): Promise<SyncResult>;
  /** Read-only `sqlite_master` + `PRAGMA index_xinfo` verification. */
  verify(connection: SqlConnection): Promise<VerifyResult>;
  /** Assert `verify()` succeeds or throw `DdlError('verificationFailed')`. */
  verifyOrThrow(connection: SqlConnection): Promise<void>;
  /** Drop all objects owned by this namespace. */
  dropManaged(connection: SqlConnection): Promise<readonly string[]>;
  /** Render `before` / `after` SQL delta from `previous` (or full baseline when `null`). */
  migrationSqlParts(previous: SqliteDdlDefinition | null): MigrationSqlParts;
  /**
   * Compose a migration or baseline SQL script combining Prisma SQL and managed DDL delta.
   * Automatically re-emits managed expression indexes on tables rebuilt by
   * Prisma's SQLite `RedefineTables` (`DROP TABLE` / `ALTER TABLE ... RENAME TO`) blocks.
   */
  composeMigrationSql(previous: SqliteDdlDefinition | null, prismaMigrationSql?: string): string;
  /**
   * What turns `previous` into this definition, as plain JSON to save in the migration's folder.
   * A declaration that renders the same SQL is no change. Pass the Prisma SQL you gave
   * `composeMigrationSql`: a table it drops takes its managed objects with it, and a table it rebuilds has its indexes created again.
   */
  migrationChangeSince(
    previous: SqliteDdlDefinition | null,
    prismaMigrationSql?: string,
  ): DdlMigrationChange;
  /**
   * The definition the saved `changes` produce together, oldest first (`null` when there are none).
   * Pass it as `previous` to `migrationSqlParts` or `composeMigrationSql`; it stays right when
   * branches merge and when an unapplied migration is deleted.
   */
  replayMigrationChanges(changes: readonly DdlMigrationChange[]): SqliteDdlDefinition | null;
};
