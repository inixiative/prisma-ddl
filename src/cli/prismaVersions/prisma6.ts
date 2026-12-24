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

const diffArgOf = (project: PrismaProject, arg: string): readonly string[] => {
  if (arg === '--to-schema') return ['--to-schema-datamodel'];
  // why: --from-schema-datasource reads the schema's own url, which may not be the config's
  if (arg === '--from-config-datasource')
    return ['--from-url', withAbsolutePaths(project, databaseUrlOf(project))];
  if (arg === '--from-migrations' && project.shadowDatabaseUrl)
    return ['--shadow-database-url', withAbsolutePaths(project, project.shadowDatabaseUrl), arg];
  return [arg];
};

export const prisma6: PrismaVersion = {
  minimumMinor: 19,
  missingFlags: [],
  databaseUrlRoot: 'schemaDir',
  diffArgsOf: (project, args) => args.flatMap((arg) => diffArgOf(project, arg)),
};
