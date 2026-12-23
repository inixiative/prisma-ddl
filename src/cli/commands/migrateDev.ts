import { readFileSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isMissingDatabaseError, withConnection } from '../connect';
import type { DdlHandle } from '../loadDdlHandle';
import {
  DDL_CHANGE_FILE,
  migratedDefinition,
  migrationNames,
  migrationSqlPath,
  recordedMigrationNames,
  writeMigrationWithDdl,
} from '../migrations';
import { type ParsedCommand, prismaFlags } from '../parseCommand';
import { databaseUrlOf, type PrismaProject } from '../project';
import { say, verifyManagedDdl } from '../report';
import { runPrisma, runPrismaForOutput } from '../runPrisma';

const DIFF_EMPTY = 0;
const DIFF_NOT_EMPTY = 2;

const hasNoStatements = (sql: string): boolean => !sql.replace(/--.*$/gm, '').trim();

const hasDdlToWrite = (handle: DdlHandle, project: PrismaProject): boolean => {
  const { before, after } = handle.migrationSqlParts(
    migratedDefinition(handle, project.migrationsDir),
  );
  return Boolean(before || after);
};

/** Migrations on disk the database has not recorded; `null` when the database does not exist yet. */
const pendingMigrations = async (project: PrismaProject, handle: DdlHandle) => {
  try {
    const recorded = await withConnection(project, handle.dialect, (connection) =>
      recordedMigrationNames(connection, handle.dialect, databaseUrlOf(project)),
    );
    return migrationNames(project.migrationsDir).filter((name) => !recorded.includes(name));
  } catch (error) {
    if (isMissingDatabaseError(error)) return null;
    throw error;
  }
};

const verify = (project: PrismaProject, handle: DdlHandle) =>
  withConnection(project, handle.dialect, (connection) => verifyManagedDdl(handle, connection));

/**
 * `prisma migrate dev`, with every new migration written through prisma-ddl. Prisma creates it with
 * `--create-only`; the managed DDL that changed is added and the change saved beside it, then it
 * stops so a person can read the SQL. The next run applies it.
 */
export const migrateDev = async (
  project: PrismaProject,
  handle: DdlHandle,
  { values }: ParsedCommand,
): Promise<number> => {
  const createOnly = values['create-only'] === true;
  const projectFlags = prismaFlags(values, ['name', 'create-only']);

  if (!createOnly) {
    const pending = await pendingMigrations(project, handle);
    // A database that drifted from the migrations fails this; Prisma's own migrate dev below then
    // shows the drift and offers its reset, as it would without prisma-ddl.
    const applied =
      !pending?.length || runPrisma(project, ['migrate', 'deploy', ...projectFlags]) === 0;
    if (pending !== null && applied) {
      const diff = runPrismaForOutput(project, [
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        project.schemaPath,
        '--exit-code',
        ...prismaFlags(values, ['name', 'create-only', 'schema']),
      ]);
      if (diff.code !== DIFF_EMPTY && diff.code !== DIFF_NOT_EMPTY) return diff.code;
      if (diff.code === DIFF_EMPTY && !hasDdlToWrite(handle, project)) {
        say('already in sync: no schema or managed DDL change to migrate.');
        return verify(project, handle);
      }
    }
  }

  // why: read before Prisma creates the folder, so a refusal leaves no migration behind
  const previous = migratedDefinition(handle, project.migrationsDir);
  const { before, after } = handle.migrationSqlParts(previous);
  const existing = migrationNames(project.migrationsDir);
  const code = runPrisma(project, [
    'migrate',
    'dev',
    '--create-only',
    ...prismaFlags(values, ['create-only']),
  ]);
  if (code !== 0) return code;
  const created = migrationNames(project.migrationsDir).find((name) => !existing.includes(name));
  if (!created) return createOnly ? 0 : verify(project, handle);

  const sqlPath = migrationSqlPath(project.migrationsDir, created);
  const prismaSql = readFileSync(sqlPath, 'utf8');
  if (!createOnly && hasNoStatements(prismaSql) && !before && !after) {
    rmSync(join(project.migrationsDir, created), { recursive: true });
    say(`nothing to migrate; removed the empty ${created}.`);
    return verify(project, handle);
  }

  try {
    writeMigrationWithDdl(
      handle,
      sqlPath,
      previous,
      prismaSql,
      join(project.migrationsDir, created, DDL_CHANGE_FILE),
    );
  } catch (error) {
    // why: left behind, Prisma's SQL without the managed DDL would be applied by the next run
    rmSync(join(project.migrationsDir, created), { recursive: true });
    throw error;
  }
  say(
    `wrote ${relative(project.cwd, sqlPath)} with the managed DDL. Read it, then run \`prisma-ddl migrate dev\` to apply it.`,
  );
  return 0;
};
