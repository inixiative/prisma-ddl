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

export type PostgresImmutableOperation = 'update' | 'delete' | 'truncate';

export type PostgresImmutableException = {
  /**
   * PostgreSQL configuration parameter (`current_setting('<setting>', true) = 'on'`).
   * Prefer `SET LOCAL <setting> = 'on'` inside a transaction on pooled connections so the setting
   * cannot leak across requests. Guarded immutability (not a DB privilege boundary).
   */
  readonly setting: string;
  /** Explicit subset of operations permitted when `<setting>` is `'on'`. */
  readonly operations: readonly PostgresImmutableOperation[];
};

export type PostgresImmutablePolicy =
  | true
  | {
      /**
       * Permit `TRUNCATE` (e.g., for test database resets) while still blocking `UPDATE` and `DELETE`.
       * Defaults to `false` (blocks `TRUNCATE` too).
       */
      readonly allowTruncate?: boolean;
      /** Explicit setting-based exception (`current_setting('<setting>', true) = 'on'`) for retention/maintenance. */
      readonly allowWhenSetting?: PostgresImmutableException;
    };

export type PostgresTableDdl = {
  readonly checkConstraints?: Readonly<Record<string, string>>;
  readonly expressionIndexes?: Readonly<Record<string, PostgresExpressionIndex>>;
  readonly exclusionConstraints?: Readonly<Record<string, PostgresExclusionConstraint>>;
  readonly immutable?: PostgresImmutablePolicy;
};

export type PostgresDdlInput = {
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
  /** Override global `ddlConfig().concurrentIndexes` for this `sync()` call. */
  readonly concurrentIndexes?: boolean;
  /** Override global `ddlConfig().stagedCheckValidation` for this `sync()` call. */
  readonly stagedCheckValidation?: boolean;
};

export type PostgresComposeMigrationOptions = {
  /** Override global `ddlConfig().concurrentIndexes` when rewriting Prisma-native `CREATE INDEX`. */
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
  /** Ensure all declared PostgreSQL extensions exist (idempotent pre-step before Prisma). */
  ensureExtensions(connection: SqlConnection): Promise<void>;
  /** Reconcile managed objects against a live PostgreSQL database (for `db push` / dev / tests). */
  sync(connection: SqlConnection, options?: PostgresSyncOptions): Promise<SyncResult>;
  /** Read-only catalog verification (presence, digests, convalidated, indisvalid, tgenabled, orphans). */
  verify(connection: SqlConnection): Promise<VerifyResult>;
  /** Assert `verify()` succeeds or throw `DdlError('verification_failed')`. */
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
  /** Render `{ before, after }` SQL delta from `previous` (`null` = full spec for baseline). */
  migrationSqlParts(previous: PostgresDdlHandle | null): MigrationSqlParts;
  /**
   * Compose a self-contained migration or baseline (`previous = null`) SQL script combining
   * extensions, drops of removed/changed objects (`before`), Prisma SQL, and newly declared objects (`after`).
   */
  composeMigrationSql(
    previous: PostgresDdlHandle | null,
    prismaMigrationSql?: string,
    options?: PostgresComposeMigrationOptions,
  ): string;
};
