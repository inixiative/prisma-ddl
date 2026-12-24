#!/usr/bin/env node
import { CliError } from './cli/cliError';
import { dbPush } from './cli/commands/dbPush';
import { migrateDeploy } from './cli/commands/migrateDeploy';
import { migrateDev } from './cli/commands/migrateDev';
import { migrateDiff } from './cli/commands/migrateDiff';
import { migrateStatus } from './cli/commands/migrateStatus';
import { type DdlHandle, loadDdlHandle } from './cli/loadDdlHandle';
import { type CommandName, type ParsedCommand, parseCommand, USAGE } from './cli/parseCommand';
import { loadPrismaProject, type PrismaProject } from './cli/project';
import { DdlError } from './errors';

const RUNS: Record<
  CommandName,
  (project: PrismaProject, handle: DdlHandle, parsed: ParsedCommand) => Promise<number>
> = {
  'db push': dbPush,
  'migrate dev': migrateDev,
  'migrate deploy': migrateDeploy,
  'migrate status': migrateStatus,
  'migrate diff': migrateDiff,
};

const run = async (args: readonly string[]): Promise<number> => {
  const parsed = parseCommand(args);
  if (!parsed) {
    console.log(USAGE);
    return 0;
  }
  const { values } = parsed;
  const project = await loadPrismaProject({
    cwd: process.cwd(),
    ...(typeof values.config === 'string' ? { config: values.config } : {}),
    ...(typeof values.schema === 'string' ? { schema: values.schema } : {}),
  });
  const missing = project.prismaVersion.missingFlags.find((flag) => values[flag] !== undefined);
  if (missing) throw new CliError(`This project’s Prisma has no --${missing}. Leave it out.`);
  const handle = await loadDdlHandle(
    project,
    typeof values.ddl === 'string' ? values.ddl : undefined,
  );
  return RUNS[parsed.command](project, handle, parsed);
};

run(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const known = error instanceof CliError || error instanceof DdlError;
    process.stderr.write(
      `prisma-ddl: ${known ? (error as Error).message : ((error as Error).stack ?? String(error))}\n`,
    );
    process.exitCode = 1;
  },
);
