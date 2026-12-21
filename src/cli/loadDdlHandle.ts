import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createJiti } from 'jiti';
import type { DdlMigrationChange } from '../migrationChanges';
import type { PostgresDdlHandle } from '../postgresql/types';
import type {
  DdlDialect,
  MigrationSqlParts,
  SqlConnection,
  SyncOptions,
  SyncResult,
  VerifyResult,
} from '../types';
import { CliError } from './cliError';
import type { PrismaProject } from './project';

const DEFAULT_CONFIG_NAMES = [
  'prisma-ddl.config.ts',
  'prisma-ddl.config.mts',
  'prisma-ddl.config.cts',
  'prisma-ddl.config.js',
  'prisma-ddl.config.mjs',
  'prisma-ddl.config.cjs',
];

const DIALECTS: ReadonlySet<string> = new Set<DdlDialect>(['postgresql', 'mysql', 'sqlite']);

/** What every dialect's handle offers the commands; a definition is whatever its dialect's is. */
export type DdlHandle = {
  readonly dialect: DdlDialect;
  sync(connection: SqlConnection, options?: SyncOptions): Promise<SyncResult>;
  verify(connection: SqlConnection): Promise<VerifyResult>;
  migrationSqlParts(previous: unknown): MigrationSqlParts;
  composeMigrationSql(previous: unknown, prismaMigrationSql?: string): string;
  migrationChangeSince(previous: unknown, prismaMigrationSql?: string): DdlMigrationChange;
  replayMigrationChanges(changes: readonly DdlMigrationChange[]): unknown;
};

const HANDLE_METHODS = [
  'sync',
  'verify',
  'migrationSqlParts',
  'composeMigrationSql',
  'migrationChangeSince',
  'replayMigrationChanges',
] as const;

const isDdlHandle = (value: unknown): value is DdlHandle => {
  if (typeof value !== 'object' || value === null) return false;
  const handle = value as Record<string, unknown>;
  return (
    typeof handle.dialect === 'string' &&
    DIALECTS.has(handle.dialect) &&
    HANDLE_METHODS.every((method) => typeof handle[method] === 'function')
  );
};

export const isPostgresHandle = (handle: DdlHandle): handle is DdlHandle & PostgresDdlHandle =>
  handle.dialect === 'postgresql';

const configPathOf = (project: PrismaProject, ddlPath: string | undefined): string => {
  if (ddlPath) {
    const path = resolve(project.cwd, ddlPath);
    if (!existsSync(path)) throw new CliError(`--ddl ${ddlPath}: no such file.`);
    return path;
  }
  const found = DEFAULT_CONFIG_NAMES.map((name) => join(project.root, name)).find(existsSync);
  if (!found)
    throw new CliError(
      `No prisma-ddl.config.ts in ${relative(project.cwd, project.root) || '.'}, beside prisma.config.ts. Create one that default-exports your defineDdl(...), or pass --ddl <path>.`,
    );
  return found;
};

/** The handle `prisma-ddl.config.ts` (or `--ddl <path>`) default-exports, loaded under Node or Bun. */
export const loadDdlHandle = async (
  project: PrismaProject,
  ddlPath: string | undefined,
): Promise<DdlHandle> => {
  const path = configPathOf(project, ddlPath);
  const jiti = createJiti(path, { interopDefault: true, moduleCache: false });
  const handle = await jiti.import(path, { default: true });
  if (!isDdlHandle(handle))
    throw new CliError(
      `${relative(project.cwd, path)} must default-export the handle defineDdl(...) returns, from @inixiative/prisma-ddl/postgresql, /mysql or /sqlite.`,
    );
  return handle;
};
