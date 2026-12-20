import { DdlError } from './errors';

export type PostgresExecutionConfig = {
  /**
   * Build PostgreSQL indexes concurrently outside transactions:
   * - `false` (default): standard index creation in `sync()` and generated migrations.
   * - `true`: `CREATE INDEX CONCURRENTLY` for managed expression indexes in `sync()`,
   *   `IF NOT EXISTS` rewriting for pre-existing-table indexes in `composeMigrationSql()`, and
   *   out-of-transaction pre-builds in `prebuildConcurrentPrismaIndexes()`.
   */
  readonly concurrentIndexes: boolean;
  /**
   * In PostgreSQL `sync()`, add new `CHECK` constraints with `NOT VALID` followed by
   * `VALIDATE CONSTRAINT` so existing rows validate under `SHARE UPDATE EXCLUSIVE` instead of
   * holding `ACCESS EXCLUSIVE`. Defaults to `true`.
   */
  readonly stagedCheckValidation: boolean;
};

const DEFAULT_CONFIG: PostgresExecutionConfig = Object.freeze({
  concurrentIndexes: false,
  stagedCheckValidation: true,
});

const ENGINE_GLOBALS_KEY = Symbol.for('@inixiative/prisma-ddl/engineGlobals@1');
const CONFIG_KEYS = new Set(['concurrentIndexes', 'stagedCheckValidation']);

type ConfigHolder = {
  current: PostgresExecutionConfig;
};

const configHolder = (): ConfigHolder => {
  const g = globalThis as Record<symbol, ConfigHolder | undefined>;
  let holder = g[ENGINE_GLOBALS_KEY];
  if (!holder) {
    holder = { current: DEFAULT_CONFIG };
    g[ENGINE_GLOBALS_KEY] = holder;
  }
  return holder;
};

const validatePatch = (patch: Partial<PostgresExecutionConfig>): void => {
  for (const key of Object.keys(patch)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new DdlError('invalid_definition', `configureDdl: unknown option '${key}'`);
    }
  }
  if (patch.concurrentIndexes !== undefined && typeof patch.concurrentIndexes !== 'boolean') {
    throw new DdlError('invalid_definition', 'configureDdl: concurrentIndexes must be a boolean');
  }
  if (
    patch.stagedCheckValidation !== undefined &&
    typeof patch.stagedCheckValidation !== 'boolean'
  ) {
    throw new DdlError(
      'invalid_definition',
      'configureDdl: stagedCheckValidation must be a boolean',
    );
  }
};

/** Read the current global PostgreSQL execution policy. */
export const ddlConfig = (): Readonly<PostgresExecutionConfig> => configHolder().current;

/** Update the global PostgreSQL execution policy and return the frozen snapshot. */
export const configureDdl = (
  patch: Partial<PostgresExecutionConfig>,
): Readonly<PostgresExecutionConfig> => {
  validatePatch(patch);
  const holder = configHolder();
  const next: PostgresExecutionConfig = Object.freeze({
    concurrentIndexes: patch.concurrentIndexes ?? holder.current.concurrentIndexes,
    stagedCheckValidation: patch.stagedCheckValidation ?? holder.current.stagedCheckValidation,
  });
  holder.current = next;
  return next;
};

/**
 * Run synchronous callback `fn` with a scoped override of the global PostgreSQL execution policy,
 * restoring the previous policy on return or throw. Rejects thenables (pass per-call options to
 * async methods such as `sync()` instead of mutating process globals across awaits).
 */
export const withDdlConfig = <Result>(
  patch: Partial<PostgresExecutionConfig>,
  fn: () => Result,
): Result => {
  const previous = ddlConfig();
  configureDdl(patch);
  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof (result as { then?: unknown }).then === 'function'
    ) {
      throw new DdlError(
        'invalid_definition',
        'withDdlConfig() only supports synchronous callbacks; pass per-call options to async methods instead',
      );
    }
    return result;
  } finally {
    configHolder().current = previous;
  }
};

/** Restore the global PostgreSQL execution policy to defaults. */
export const resetDdlConfig = (): void => {
  configHolder().current = DEFAULT_CONFIG;
};
