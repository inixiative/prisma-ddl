import { readFileSync } from 'node:fs';
import type { PostgresDdlHandle } from '../../postgresql/types';
import { isMissingDatabaseError, withConnection } from '../connect';
import { databaseUrlOf } from '../databaseUrlOf';
import { type DdlHandle, isPostgresHandle } from '../loadDdlHandle';
import { migrationNames, migrationSqlPath, recordedMigrationNames } from '../migrations';
import { type ParsedCommand, prismaFlags } from '../parseCommand';
import type { PrismaProject } from '../project';
import { say, verifyManagedDdl } from '../report';
import { runPrisma } from '../runPrisma';

/**
 * Build the pending migrations' new indexes on existing tables `CONCURRENTLY`, outside a transaction,
 * so writes to those tables go on; each migration's `CREATE INDEX IF NOT EXISTS` then does nothing.
 * An empty database is left alone, so the check after deploy proves the migrations carry everything.
 */
const prebuildPendingIndexes = async (project: PrismaProject, handle: DdlHandle) => {
  if (!isPostgresHandle(handle)) return;
  try {
    await prebuildOnExistingDatabase(project, handle);
  } catch (error) {
    // Prisma creates a missing database itself, and a new database has no tables to index yet.
    if (!isMissingDatabaseError(error)) throw error;
  }
};

const prebuildOnExistingDatabase = async (
  project: PrismaProject,
  handle: DdlHandle & PostgresDdlHandle,
) => {
  await withConnection(project, 'postgresql', async (connection) => {
    const recorded = await recordedMigrationNames(connection, 'postgresql', databaseUrlOf(project));
    const pending = migrationNames(project.migrationsDir).filter(
      (name) => !recorded.includes(name),
    );
    if (!recorded.length || !pending.length) return;
    const { created, repaired } = await handle.prebuildConcurrentPrismaIndexes(
      connection,
      pending.map((name) => readFileSync(migrationSqlPath(project.migrationsDir, name), 'utf8')),
    );
    for (const index of [...created, ...repaired]) say(`built ${index} concurrently.`);
  });
};

export const migrateDeploy = async (
  project: PrismaProject,
  handle: DdlHandle,
  { values }: ParsedCommand,
): Promise<number> => {
  await prebuildPendingIndexes(project, handle);
  const code = runPrisma(project, ['migrate', 'deploy', ...prismaFlags(values)]);
  if (code !== 0) return code;
  return withConnection(project, handle.dialect, (connection) =>
    verifyManagedDdl(handle, connection),
  );
};
