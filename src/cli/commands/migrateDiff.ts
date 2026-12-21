import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { DdlMigrationChange } from '../../migrationChanges';
import { CliError } from '../cliError';
import type { DdlHandle } from '../loadDdlHandle';
import { DDL_CHANGE_FILE, migratedDefinition, writeMigrationWithDdl } from '../migrations';
import { type ParsedCommand, prismaFlags } from '../parseCommand';
import type { PrismaProject } from '../project';
import { say } from '../report';
import { runPrismaForOutput } from '../runPrisma';

const DIFF_NOT_EMPTY = 2;

const UNSUPPORTED =
  'prisma-ddl migrate diff adds the managed DDL going from --from-empty or --from-migrations to --to-schema, where it knows both sides. For any other comparison, run `prisma migrate diff`.';

/** The migration folder `output` writes into, when it is one under `migrationsDir`. */
const outputMigration = (migrationsDir: string, output: string): string | undefined => {
  const folder = dirname(output);
  return dirname(folder) === migrationsDir ? basename(folder) : undefined;
};

const previousDefinition = (
  project: PrismaProject,
  handle: DdlHandle,
  values: ParsedCommand['values'],
  output: string | undefined,
): unknown => {
  if (values['from-empty']) return null;
  const migrationsDir = resolve(project.cwd, values['from-migrations'] as string);
  const except = output ? outputMigration(migrationsDir, output) : undefined;
  return migratedDefinition(handle, migrationsDir, except);
};

const declarationOf = (definition: unknown, [table, field, name]: readonly string[]): unknown =>
  (definition as { tables?: Record<string, Record<string, Record<string, unknown>>> } | null)
    ?.tables?.[table as string]?.[field as string]?.[name as string];

/** The managed DDL lines of the human-readable summary, as Prisma marks its own. */
const summaryOf = (change: DdlMigrationChange, previous: unknown): string => {
  const lines = [
    ...(change.extensions ?? []).map((extension) => `  [+] extension ${extension}`),
    ...change.objects.map(({ path, declaration }) => {
      const mark =
        declaration === null ? '-' : declarationOf(previous, path) === undefined ? '+' : '*';
      return `  [${mark}] ${path.join('.')}`;
    }),
  ];
  return lines.length ? `\n[*] Managed DDL (prisma-ddl)\n${lines.join('\n')}\n` : '';
};

/**
 * `prisma migrate diff`, with the managed DDL added. With `--script` it is spliced into the SQL; with
 * `-o <folder>/migration.sql`, that folder's `ddl.change.json` is saved too, so
 * `prisma-ddl migrate diff --from-empty --to-schema <schema> --script -o <migrations>/0_init/migration.sql`
 * writes a baseline.
 */
export const migrateDiff = async (
  project: PrismaProject,
  handle: DdlHandle,
  { values }: ParsedCommand,
): Promise<number> => {
  const fromKnown = Boolean(values['from-empty'] || values['from-migrations']);
  if (!fromKnown || !values['to-schema']) throw new CliError(UNSUPPORTED);

  const output = values.output ? resolve(project.cwd, values.output as string) : undefined;
  const previous = previousDefinition(project, handle, values, output);
  const diff = runPrismaForOutput(project, ['migrate', 'diff', ...prismaFlags(values, ['output'])]);
  const exitCodeAsked = values['exit-code'] === true;
  if (diff.code !== 0 && !(exitCodeAsked && diff.code === DIFF_NOT_EMPTY)) {
    process.stdout.write(diff.stdout);
    return diff.code;
  }

  const { before, after } = handle.migrationSqlParts(previous);
  const ddlChanged = Boolean(before || after);
  const exitCode =
    exitCodeAsked && (diff.code === DIFF_NOT_EMPTY || ddlChanged) ? DIFF_NOT_EMPTY : 0;

  if (values.script && output) {
    mkdirSync(dirname(output), { recursive: true });
    const inMigrationFolder = basename(output) === 'migration.sql';
    writeMigrationWithDdl(
      handle,
      output,
      previous,
      diff.stdout,
      inMigrationFolder ? join(dirname(output), DDL_CHANGE_FILE) : null,
    );
    say(
      `wrote ${relative(project.cwd, output)}${inMigrationFolder ? ` and ${DDL_CHANGE_FILE} beside it` : ''}.`,
    );
    return exitCode;
  }
  const text = values.script
    ? handle.composeMigrationSql(previous, diff.stdout)
    : `${diff.stdout}${summaryOf(handle.migrationChangeSince(previous), previous)}`;
  if (output) {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, text);
  } else process.stdout.write(text);
  return exitCode;
};
