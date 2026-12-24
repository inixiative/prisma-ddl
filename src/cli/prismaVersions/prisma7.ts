import type { PrismaVersion } from './types';

export const prisma7: PrismaVersion = {
  minimumMinor: 0,
  databaseUrlRelativeTo: 'root',
  diffArgsOf: (_project, args) => args,
};
