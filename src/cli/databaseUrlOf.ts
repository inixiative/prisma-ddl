import { CliError } from './cliError';
import type { PrismaProject } from './project';

export const databaseUrlOf = (project: PrismaProject): string => {
  if (!project.databaseUrl)
    throw new CliError(
      'prisma.config.ts sets no `datasource.url`. prisma-ddl works on the database Prisma does, so it reads the URL there.',
    );
  return project.databaseUrl;
};
