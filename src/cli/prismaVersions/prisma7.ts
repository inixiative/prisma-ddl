import type { PrismaVersion } from './types';

export const prisma7: PrismaVersion = {
  minimumMinor: 0,
  missingFlags: ['skip-generate'],
  databaseUrlRoot: 'root',
  diffArgsOf: (_project, args) => args,
};
