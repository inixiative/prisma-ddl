import type { DdlMigrationChange } from '../migrationChanges';
import type {
  MigrationSqlParts,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';

/** One part of an index's key: a whole column, or a SQL expression that is not a plain column. */
export type MysqlIndexKeyPart = { readonly column: string } | { readonly expression: string };

export type MysqlExpressionIndex = {
  /** Whether the functional index enforces uniqueness. */
  readonly unique?: boolean;
} & (
  | {
      /** The one key part, as SQL (must not fold to a plain column reference). */
      readonly expression: string;
      readonly keyParts?: never;
    }
  | {
      /** The key parts in index order, at least one of them an expression. */
      readonly keyParts: readonly MysqlIndexKeyPart[];
      readonly expression?: never;
    }
);

export type MysqlTableDdl = {
  readonly checkConstraints?: Readonly<Record<string, string>>;
  readonly expressionIndexes?: Readonly<Record<string, MysqlExpressionIndex>>;
};

export type MysqlDdlDefinition = {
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
  /** The definition as plain JSON, copied when the handle was defined. */
  readonly definition: MysqlDdlDefinition;
  /** Reconcile managed objects against a live MySQL 8 database. */
  sync(connection: SqlConnection, options?: SyncOptions): Promise<SyncResult>;
  /** Read-only `information_schema` verification (presence, enforcement, drift, expressions, orphans). */
  verify(connection: SqlConnection): Promise<VerifyResult>;
  /** Assert `verify()` succeeds or throw `DdlError('verificationFailed')`. */
  verifyOrThrow(connection: SqlConnection): Promise<void>;
  /** Drop all objects owned by this namespace. */
  dropManaged(connection: SqlConnection): Promise<readonly string[]>;
  /** Render `before` / `after` SQL delta from `previous` (or full baseline when `null`). */
  migrationSqlParts(previous: MysqlDdlDefinition | null): MigrationSqlParts;
  /** Compose a migration or baseline SQL script combining Prisma SQL and managed DDL delta. */
  composeMigrationSql(previous: MysqlDdlDefinition | null, prismaMigrationSql?: string): string;
  /**
   * What turns `previous` into this definition, as plain JSON to save in the migration's folder.
   * A declaration that renders the same SQL is no change. Pass the Prisma SQL you gave
   * `composeMigrationSql`: a table it drops takes its managed objects with it.
   */
  migrationChangeSince(
    previous: MysqlDdlDefinition | null,
    prismaMigrationSql?: string,
  ): DdlMigrationChange;
  /**
   * The definition the saved `changes` produce together, oldest first (`null` when there are none).
   * Pass it as `previous` to `migrationSqlParts` or `composeMigrationSql`; it stays right when
   * branches merge and when an unapplied migration is deleted.
   */
  replayMigrationChanges(changes: readonly DdlMigrationChange[]): MysqlDdlDefinition | null;
};
