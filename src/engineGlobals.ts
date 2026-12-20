import { type EngineGlobalValues, registerEngineGlobals } from '@inixiative/globals';
import { DdlError } from './errors';

declare module '@inixiative/globals' {
  interface EngineGlobalValues {
    /**
     * Build PostgreSQL indexes with `CREATE INDEX CONCURRENTLY`, outside transactions: managed ones
     * in `sync()`, and Prisma's own on existing tables through `composeMigrationSql()` and
     * `prebuildConcurrentPrismaIndexes()`. Off by default.
     */
    'prismaDdl.concurrentIndexes': boolean;
    /**
     * In PostgreSQL `sync()`, add a check `NOT VALID` and then validate it, so existing rows are
     * read without an `ACCESS EXCLUSIVE` lock. On by default.
     */
    'prismaDdl.stagedCheckValidation': boolean;
  }
}

/** This library's settings in `engineGlobals`. Exported so the built types keep the declaration above. */
export type PrismaDdlEngineGlobals = Pick<
  EngineGlobalValues,
  'prismaDdl.concurrentIndexes' | 'prismaDdl.stagedCheckValidation'
>;

const assertBoolean = (setting: string) => (value: unknown) => {
  if (typeof value !== 'boolean')
    throw new DdlError('invalidDefinition', `prismaDdl.${setting} must be a boolean`);
};

registerEngineGlobals(
  'prismaDdl',
  { concurrentIndexes: false, stagedCheckValidation: true },
  {
    concurrentIndexes: assertBoolean('concurrentIndexes'),
    stagedCheckValidation: assertBoolean('stagedCheckValidation'),
  },
);
