import { CliError } from '../cliError';
import { prisma6 } from './prisma6';
import { prisma7 } from './prisma7';
import type { PrismaVersion } from './types';

/** Each major version of Prisma that prisma-ddl runs. */
const PRISMA_VERSIONS: Readonly<Record<string, PrismaVersion>> = { 6: prisma6, 7: prisma7 };

const SUPPORTED = Object.entries(PRISMA_VERSIONS)
  .map(([major, { minimumMinor }]) => `${major}.${minimumMinor}+`)
  .join(', ');

export const prismaVersionOf = (version: string): PrismaVersion => {
  const [major = '', minor] = version.split('.');
  const prismaVersion = PRISMA_VERSIONS[major];
  if (!prismaVersion || Number(minor) < prismaVersion.minimumMinor)
    throw new CliError(`prisma-ddl runs Prisma ${SUPPORTED}, and found ${version}.`);
  return prismaVersion;
};
