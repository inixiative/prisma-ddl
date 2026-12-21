import type { DdlMigrationChange } from '../migrationChanges';
import type {
  MigrationSqlParts,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';

export type PostgresIndexMethod = 'btree' | 'gin' | 'gist' | 'hash';

export type PostgresExpressionIndex = {
  /** SQL expression to index (must not fold to a plain column reference). */
  readonly expression: string;
  /** PostgreSQL index access method. Defaults to `'btree'`. */
  readonly method?: PostgresIndexMethod;
  /** Enforce uniqueness (supported only with `method: 'btree'`). */
  readonly unique?: boolean;
  /** Optional partial index predicate (`WHERE ...`). */
  readonly where?: string;
  /** Optional operator class (optionally schema-qualified, e.g. `'gin_trgm_ops'` or `'extensions.gin_trgm_ops'`). */
  readonly operatorClass?: string;
};

export type PostgresExclusionConstraint = {
  /** Index access method for the exclusion constraint. Defaults to `'gist'`. */
  readonly method?: 'gist' | 'spgist';
  /** Exclusion elements, e.g. `['"roomId" WITH =', 'tsrange("startsAt", "endsAt") WITH &&']`. */
  readonly elements: readonly string[];
  /** Optional partial exclusion predicate (`WHERE ...`). */
  readonly where?: string;
};

export type PostgresTableDdl = {
  readonly checkConstraints?: Readonly<Record<string, string>>;
  readonly expressionIndexes?: Readonly<Record<string, PostgresExpressionIndex>>;
  readonly exclusionConstraints?: Readonly<Record<string, PostgresExclusionConstraint>>;
};

export type PostgresDdlDefinition = {
  /** Alphanumeric identifier namespace scoping managed object names & ownership markers (no `_`). */
  readonly namespace: string;
  /** Target PostgreSQL schema. Defaults to `'public'`. */
  readonly schema?: string;
  /** PostgreSQL extensions to ensure before Prisma runs and verify after (never auto-dropped). */
  readonly extensions?: readonly string[];
  /** Table-scoped DDL objects keyed by physical table name. */
  readonly tables?: Readonly<Record<string, PostgresTableDdl>>;
};

export type PostgresSyncOptions = SyncOptions & {
  /** Override the engine setting `prismaDdl.concurrentIndexes` for this `sync()` call. */
  readonly concurrentIndexes?: boolean;
  /** Override the engine setting `prismaDdl.stagedCheckValidation` for this `sync()` call. */
  readonly stagedCheckValidation?: boolean;
};

export type PostgresComposeMigrationOptions = {
  /** Override the engine setting `prismaDdl.concurrentIndexes` when rewriting Prisma-native `CREATE INDEX`. */
  readonly concurrentIndexes?: boolean;
};

export type PrebuildConcurrentResult = {
  readonly created: readonly string[];
  readonly repaired: readonly string[];
  readonly skipped: readonly string[];
};

export type PostgresDdlHandle = {
  readonly dialect: 'postgresql';
  readonly namespace: string;
  readonly schema: string;
  readonly extensions: readonly string[];
  /** The definition as plain JSON, copied when the handle was defined. */
  readonly definition: PostgresDdlDefinition;
  /** Ensure all declared PostgreSQL extensions exist (idempotent pre-step before Prisma). */
  ensureExtensions(connection: SqlConnection): Promise<void>;
  /** Reconcile managed objects against a live PostgreSQL database (for `db push` / dev / tests). */
  sync(connection: SqlConnection, options?: PostgresSyncOptions): Promise<SyncResult>;
  /** Read-only catalog verification (presence, digests, convalidated, indisvalid, orphans). */
  verify(connection: SqlConnection): Promise<VerifyResult>;
  /** Assert `verify()` succeeds or throw `DdlError('verificationFailed')`. */
  verifyOrThrow(connection: SqlConnection): Promise<void>;
  /** Drop all objects owned by this namespace (useful before destructive dev `db push`). */
  dropManaged(connection: SqlConnection): Promise<readonly string[]>;
  /**
   * Out-of-transaction `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` pre-build for
   * Prisma-native `IF NOT EXISTS` indexes in pending migration SQL files targeting existing tables.
   */
  prebuildConcurrentPrismaIndexes(
    connection: SqlConnection,
    pendingMigrationSqls: readonly string[],
  ): Promise<PrebuildConcurrentResult>;
  /** Render `{ before, after }` SQL delta from `previous` (`null` = full definition for baseline). */
  migrationSqlParts(previous: PostgresDdlDefinition | null): MigrationSqlParts;
  /**
   * Compose a self-contained migration or baseline (`previous = null`) SQL script combining
   * extensions, drops of removed/changed objects (`before`), Prisma SQL, and newly declared objects (`after`).
   */
  composeMigrationSql(
    previous: PostgresDdlDefinition | null,
    prismaMigrationSql?: string,
    options?: PostgresComposeMigrationOptions,
  ): string;
  /**
   * What turns `previous` into this definition, as plain JSON to save in the migration's folder.
   * A declaration that renders the same SQL is no change. Pass the Prisma SQL you gave
   * `composeMigrationSql`: a table it drops takes its managed objects with it.
   */
  migrationChangeSince(
    previous: PostgresDdlDefinition | null,
    prismaMigrationSql?: string,
  ): DdlMigrationChange;
  /**
   * The definition the saved `changes` produce together, oldest first (`null` when there are none).
   * Pass it as `previous` to `migrationSqlParts` or `composeMigrationSql`; it stays right when
   * branches merge and when an unapplied migration is deleted.
   */
  replayMigrationChanges(changes: readonly DdlMigrationChange[]): PostgresDdlDefinition | null;
};
