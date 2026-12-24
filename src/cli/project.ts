import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CliError } from './cliError';
import { prismaVersionOf } from './prismaVersions/prismaVersionOf';
import type { PrismaVersion } from './prismaVersions/types';

/** The Prisma project a command runs in, read the way Prisma reads it. */
export type PrismaProject = {
  /** Where the command was run; relative flags resolve from here, as Prisma's do. */
  readonly cwd: string;
  /** The directory of `prisma.config.ts`, else `cwd`. */
  readonly root: string;
  /** The project's own Prisma CLI entry. */
  readonly prismaEntry: string;
  readonly prismaVersion: PrismaVersion;
  /** `datasource.url` from prisma.config.ts; only a command that connects needs it. */
  readonly databaseUrl: string | undefined;
  readonly shadowDatabaseUrl: string | undefined;
  /** Where Prisma reads a relative path in the database URL from (a certificate, a SQLite file). */
  readonly databaseUrlRoot: string;
  readonly schemaPath: string;
  readonly migrationsDir: string;
  /** Resolves packages (`pg`, `mysql2`) from the project, not from prisma-ddl. */
  readonly requireFromProject: NodeJS.Require;
};

type PrismaConfigLoader = {
  loadConfigFromFile(input: { configFile?: string; configRoot?: string }): Promise<
    | {
        resolvedPath: string | null;
        config: {
          schema?: string;
          datasource?: { url?: string; shadowDatabaseUrl?: string };
          migrations?: { path?: string };
        };
        error?: never;
      }
    | { resolvedPath: string; config?: never; error: { _tag: string; error?: Error } }
  >;
};

const resolvePrisma = (requireFromProject: NodeJS.Require): string => {
  try {
    return requireFromProject.resolve('prisma/package.json');
  } catch {
    throw new CliError(
      'prisma-ddl runs your project’s own Prisma CLI, and none was found. Add `prisma` to your dependencies.',
    );
  }
};

const loadPrismaPackage = (prismaPackageJson: string) => {
  const { bin, version } = JSON.parse(readFileSync(prismaPackageJson, 'utf8')) as {
    bin?: string | Record<string, string>;
    version: string;
  };
  const entry = typeof bin === 'string' ? bin : bin?.prisma;
  if (!entry) throw new CliError(`${prismaPackageJson} names no prisma binary.`);
  return {
    prismaEntry: join(dirname(prismaPackageJson), entry),
    prismaVersion: prismaVersionOf(version),
  };
};

const loadPrismaConfig = async (
  prismaPackageJson: string,
  cwd: string,
  configFile: string | undefined,
) => {
  const loaderPath = createRequire(prismaPackageJson).resolve('@prisma/config');
  const { loadConfigFromFile } = (await import(
    pathToFileURL(loaderPath).href
  )) as PrismaConfigLoader;
  const loaded = await loadConfigFromFile({
    ...(configFile ? { configFile: resolve(cwd, configFile) } : {}),
    configRoot: cwd,
  });
  if (loaded.error) {
    const cause = loaded.error.error?.message;
    throw new CliError(
      `Could not load ${loaded.resolvedPath} (${loaded.error._tag})${cause ? `: ${cause}` : ''}`,
    );
  }
  return loaded;
};

const isDirectory = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();

const defaultSchemaPath = (root: string): string => {
  const found = [join(root, 'prisma', 'schema.prisma'), join(root, 'schema.prisma')].find(
    existsSync,
  );
  if (!found)
    throw new CliError(
      'No Prisma schema found. Set `schema` in prisma.config.ts, or pass --schema.',
    );
  return found;
};

export const loadPrismaProject = async (options: {
  readonly cwd: string;
  readonly config?: string;
  readonly schema?: string;
}): Promise<PrismaProject> => {
  const { cwd } = options;
  const requireFromProject = createRequire(join(cwd, 'package.json'));
  const prismaPackageJson = resolvePrisma(requireFromProject);
  const { prismaEntry, prismaVersion } = loadPrismaPackage(prismaPackageJson);
  const { resolvedPath, config } = await loadPrismaConfig(prismaPackageJson, cwd, options.config);
  const root = resolvedPath ? dirname(resolvedPath) : cwd;

  const schemaPath = options.schema
    ? resolve(cwd, options.schema)
    : config.schema
      ? resolve(root, config.schema)
      : defaultSchemaPath(root);
  const schemaDir = isDirectory(schemaPath) ? schemaPath : dirname(schemaPath);
  const migrationsDir = config.migrations?.path
    ? resolve(root, config.migrations.path)
    : join(schemaDir, 'migrations');

  return {
    cwd,
    root,
    prismaEntry,
    prismaVersion,
    databaseUrl: config.datasource?.url,
    shadowDatabaseUrl: config.datasource?.shadowDatabaseUrl,
    databaseUrlRoot: { root, schemaDir }[prismaVersion.databaseUrlRelativeTo],
    schemaPath,
    migrationsDir,
    requireFromProject: createRequire(join(root, 'package.json')),
  };
};
