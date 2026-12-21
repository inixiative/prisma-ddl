import type { SqlConnection, SyncResult } from '../types';
import type { DdlHandle } from './loadDdlHandle';

/** prisma-ddl's own lines go to standard error, so a `--script` on standard output stays pure SQL. */
export const say = (message: string): void => {
  process.stderr.write(`prisma-ddl: ${message}\n`);
};

export const reportSync = (result: SyncResult): void => {
  const changed = [
    ['created', result.created],
    ['replaced', result.replaced],
    ['repaired', result.repaired],
    ['dropped', result.pruned],
  ] as const;
  const lines = changed.flatMap(([verb, names]) => names.map((name) => `  ${verb} ${name}`));
  say(
    lines.length
      ? `managed DDL synced:\n${lines.join('\n')}`
      : `managed DDL already in sync (${result.unchanged.length} objects).`,
  );
};

/** Check every managed object against the definition; 0 when all are as declared, else 1. */
export const verifyManagedDdl = async (
  handle: DdlHandle,
  connection: SqlConnection,
): Promise<number> => {
  const { ok, diagnostics } = await handle.verify(connection);
  if (ok) {
    say('managed DDL verified.');
    return 0;
  }
  say(
    `managed DDL does not match prisma-ddl.config:\n${diagnostics
      .map((diagnostic) => `  ${diagnostic.code} ${diagnostic.name}: ${diagnostic.message}`)
      .join('\n')}`,
  );
  return 1;
};
