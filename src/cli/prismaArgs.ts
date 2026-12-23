import { CliError } from './cliError';
import { databaseUrlOf, type PrismaProject } from './project';

const PRISMA_6_DIFF_FLAGS: Readonly<Record<string, (project: PrismaProject) => readonly string[]>> =
  {
    '--from-schema': () => ['--from-schema-datamodel'],
    '--to-schema': () => ['--to-schema-datamodel'],
    // why: Prisma 6's --from-schema-datasource reads the schema's own url, which may not be the config's
    '--from-config-datasource': (project) => ['--from-url', databaseUrlOf(project)],
    '--to-config-datasource': (project) => ['--to-url', databaseUrlOf(project)],
  };

/**
 * The arguments as the project's Prisma takes them. Every command here is written in Prisma 7's
 * flags; Prisma 6 spells `migrate diff`'s differently and takes its shadow database as one.
 */
export const prismaArgs = (project: PrismaProject, args: readonly string[]): readonly string[] => {
  if (project.prismaMajor !== 6) {
    if (args.includes('--skip-generate'))
      throw new CliError(
        `--skip-generate is Prisma 6's: from Prisma 7, db push generates nothing. Leave it out.`,
      );
    return args;
  }
  if (args[0] !== 'migrate' || args[1] !== 'diff') return args;
  const shadow = args.includes('--from-migrations') ? project.shadowDatabaseUrl : undefined;
  return [
    ...args.flatMap((arg) => PRISMA_6_DIFF_FLAGS[arg]?.(project) ?? [arg]),
    ...(shadow ? ['--shadow-database-url', shadow] : []),
  ];
};
