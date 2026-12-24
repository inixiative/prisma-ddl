import type { PrismaProject } from '../project';

/** What prisma-ddl has to know about one major version of Prisma. */
export type PrismaVersion = {
  /** The first minor version that works. */
  readonly minimumMinor: number;
  /** Where Prisma reads a relative path in the config's database url from. */
  readonly databaseUrlRoot: (project: {
    readonly root: string;
    readonly schemaDir: string;
  }) => string;
  /** A command written in Prisma 7's flags, as this version takes it. */
  readonly argsOf: (project: PrismaProject, args: readonly string[]) => readonly string[];
};
