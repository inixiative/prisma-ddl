import { quoteDouble } from '../../naming';
import { isMissingDatabaseError, withConnection } from '../connect';
import { databaseUrlOf } from '../databaseUrlOf';
import { type DdlHandle, isPostgresHandle } from '../loadDdlHandle';
import { type ParsedCommand, prismaFlags } from '../parseCommand';
import type { PrismaProject } from '../project';
import { reportSync, verifyManagedDdl } from '../report';
import { runPrisma } from '../runPrisma';

const adminUrlOf = (databaseUrl: string): { url: string; database: string } => {
  const url = new URL(databaseUrl);
  const database = decodeURIComponent(url.pathname.slice(1));
  url.pathname = '/postgres';
  return { url: url.toString(), database };
};

// Prisma creates a missing database itself, but the extensions have to be in it before Prisma runs.
const installPostgresExtensions = async (
  project: PrismaProject,
  handle: DdlHandle,
): Promise<void> => {
  if (!isPostgresHandle(handle) || !handle.extensions.length) return;
  try {
    await withConnection(project, 'postgresql', (connection) =>
      handle.ensureExtensions(connection),
    );
  } catch (error) {
    if (!isMissingDatabaseError(error)) throw error;
    const { url, database } = adminUrlOf(databaseUrlOf(project));
    await withConnection(
      project,
      'postgresql',
      (connection) => connection.execute(`CREATE DATABASE ${quoteDouble(database)}`),
      url,
    );
    await withConnection(project, 'postgresql', (connection) =>
      handle.ensureExtensions(connection),
    );
  }
};

export const dbPush = async (
  project: PrismaProject,
  handle: DdlHandle,
  { values }: ParsedCommand,
): Promise<number> => {
  await installPostgresExtensions(project, handle);
  const code = runPrisma(project, ['db', 'push', ...prismaFlags(values)]);
  if (code !== 0) return code;
  return withConnection(project, handle.dialect, async (connection) => {
    reportSync(await handle.sync(connection, { replaceChanged: true, prune: true }));
    return verifyManagedDdl(handle, connection);
  });
};
