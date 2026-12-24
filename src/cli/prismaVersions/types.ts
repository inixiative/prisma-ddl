import type { PrismaProject } from '../project';

/** What prisma-ddl has to know about one major version of Prisma. */
export type PrismaVersion = {
  /** The first minor version that works. */
  readonly minimumMinor: number;
  /** Flags prisma-ddl takes that this version does not have. */
  readonly missingFlags: readonly string[];
  /** Where Prisma reads a relative path in the config's database url from. */
  readonly databaseUrlRoot: 'root' | 'schemaDir';
  /** `migrate diff`'s arguments, written in Prisma 7's flags, as this version takes them. */
  readonly diffArgsOf: (project: PrismaProject, args: readonly string[]) => readonly string[];
};
