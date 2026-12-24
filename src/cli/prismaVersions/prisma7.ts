import type { PrismaVersion } from './types';

export const prisma7: PrismaVersion = {
  minimumMinor: 0,
  databaseUrlRoot: ({ root }) => root,
  argsOf: (_project, args) => args,
};
