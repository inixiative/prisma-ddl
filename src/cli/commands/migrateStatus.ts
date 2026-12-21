import { withConnection } from '../connect';
import type { DdlHandle } from '../loadDdlHandle';
import { type ParsedCommand, prismaFlags } from '../parseCommand';
import type { PrismaProject } from '../project';
import { verifyManagedDdl } from '../report';
import { runPrisma } from '../runPrisma';

/** Prisma's status, then whether every managed object is as declared; either failing fails it. */
export const migrateStatus = async (
  project: PrismaProject,
  handle: DdlHandle,
  { values }: ParsedCommand,
): Promise<number> => {
  const code = runPrisma(project, ['migrate', 'status', ...prismaFlags(values)]);
  const verified = await withConnection(project, handle.dialect, (connection) =>
    verifyManagedDdl(handle, connection),
  );
  return code || verified;
};
