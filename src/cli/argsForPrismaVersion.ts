import { isAbsolute, resolve } from 'node:path';
import { databaseUrlOf, type PrismaProject } from './project';

const URL_FILE_OPTIONS = ['sslcert', 'sslidentity'];

/**
 * A database url with the relative paths in it made absolute. Prisma 6 reads them from the schema's
 * folder in the config's url, but from the working directory in a url passed as an argument.
 */
const withAbsolutePaths = (project: PrismaProject, databaseUrl: string): string => {
  const absolute = (path: string): string => resolve(project.databaseUrlRoot, path);
  if (databaseUrl.startsWith('file:')) {
    const path = databaseUrl.slice('file:'.length);
    return isAbsolute(path) ? databaseUrl : `file:${absolute(path)}`;
  }
  if (!URL_FILE_OPTIONS.some((option) => databaseUrl.includes(`${option}=`))) return databaseUrl;
  const url = new URL(databaseUrl);
  for (const option of URL_FILE_OPTIONS) {
    const path = url.searchParams.getAll(option).at(-1);
    if (path) url.searchParams.set(option, absolute(path));
  }
  return url.href;
};

const PRISMA_6_DIFF_FLAGS: Readonly<Record<string, (project: PrismaProject) => readonly string[]>> =
  {
    '--to-schema': () => ['--to-schema-datamodel'],
    // why: Prisma 6's --from-schema-datasource reads the schema's own url, which may not be the config's
    '--from-config-datasource': (project) => [
      '--from-url',
      withAbsolutePaths(project, databaseUrlOf(project)),
    ],
  };

/**
 * The arguments as the project's Prisma takes them. Every command here is written in Prisma 7's
 * flags; Prisma 6 spells `migrate diff`'s differently and takes its shadow database as one.
 */
export const argsForPrismaVersion = (
  project: PrismaProject,
  args: readonly string[],
): readonly string[] => {
  if (project.prismaMajorVersion !== 6 || args[0] !== 'migrate' || args[1] !== 'diff') return args;
  const shadowDatabaseUrl = args.includes('--from-migrations')
    ? project.shadowDatabaseUrl
    : undefined;
  return [
    ...args.flatMap((arg) =>
      Object.hasOwn(PRISMA_6_DIFF_FLAGS, arg) ? PRISMA_6_DIFF_FLAGS[arg](project) : [arg],
    ),
    ...(shadowDatabaseUrl
      ? ['--shadow-database-url', withAbsolutePaths(project, shadowDatabaseUrl)]
      : []),
  ];
};
