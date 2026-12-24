import { isAbsolute, resolve } from 'node:path';
import { databaseUrlOf } from '../databaseUrlOf';
import type { PrismaProject } from '../project';
import type { PrismaVersion } from './types';

const URL_FILE_OPTIONS = ['sslcert', 'sslidentity'];

// why: Prisma 6 reads a url passed as an argument from the working directory, not the schema's folder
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

const DIFF_FLAGS: Readonly<Record<string, (project: PrismaProject) => readonly string[]>> = {
  '--to-schema': () => ['--to-schema-datamodel'],
  // why: --from-schema-datasource reads the schema's own url, which may not be the config's
  '--from-config-datasource': (project) => [
    '--from-url',
    withAbsolutePaths(project, databaseUrlOf(project)),
  ],
};

const shadowDatabaseArgs = (project: PrismaProject, args: readonly string[]): readonly string[] =>
  args.includes('--from-migrations') && project.shadowDatabaseUrl
    ? ['--shadow-database-url', withAbsolutePaths(project, project.shadowDatabaseUrl)]
    : [];

export const prisma6: PrismaVersion = {
  minimumMinor: 19,
  databaseUrlRoot: ({ schemaDir }) => schemaDir,
  argsOf: (project, args) => {
    if (args[0] !== 'migrate' || args[1] !== 'diff') return args;
    return [
      ...args.flatMap((arg) => (Object.hasOwn(DIFF_FLAGS, arg) ? DIFF_FLAGS[arg](project) : [arg])),
      ...shadowDatabaseArgs(project, args),
    ];
  },
};
