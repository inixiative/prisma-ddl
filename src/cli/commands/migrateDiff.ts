import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { DdlMigrationChange } from '../../migrationChanges';
import { CliError } from '../cliError';
import { withConnection } from '../connect';
import type { DdlHandle } from '../loadDdlHandle';
import { DDL_CHANGE_FILE, migratedDefinition, writeMigrationWithDdl } from '../migrations';
import { type ParsedCommand, prismaFlags } from '../parseCommand';
import type { PrismaProject } from '../project';
import { say } from '../report';
import { runPrismaForOutput } from '../runPrisma';

const DIFF_NOT_EMPTY = 2;

const UNSUPPORTED =
  'prisma-ddl migrate diff adds the managed DDL going from --from-empty, --from-migrations or --from-config-datasource to --to-schema, where it knows both sides. For any other comparison, run `prisma migrate diff`.';

const NO_SCRIPT_FROM_DATABASE =
  'prisma-ddl migrate diff --from-config-datasource compares the managed DDL with the database, and has no SQL to write for it. Leave out --script, or bring the database in line with prisma-ddl db push or a migration.';

const previousDefinition = (
  project: PrismaProject,
  handle: DdlHandle,
  values: ParsedCommand['values'],
  output: string | undefined,
): unknown => {
  if (values['from-empty']) return null;
  const migrationsDir = resolve(project.cwd, values['from-migrations'] as string);
  const folder = output ? dirname(output) : undefined;
  // Prisma reads every folder under --from-migrations, so the one being written must not exist yet.
  if (folder && dirname(folder) === migrationsDir && existsSync(folder))
    throw new CliError(
      `${relative(project.cwd, folder)} already exists, so Prisma would diff from it too. Delete it, then run this again.`,
    );
  return migratedDefinition(handle, migrationsDir);
};

const writeText = (output: string | undefined, text: string): void => {
  if (!output) {
    process.stdout.write(text);
    return;
  }
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, text);
};

/**
 * The database against the schema: Prisma's comparison, then every managed object checked against the
 * config. Its summary lists what does not match, and `--exit-code` exits 2 when either side differs.
 */
const diffDatabase = async (
  project: PrismaProject,
  handle: DdlHandle,
  values: ParsedCommand['values'],
  output: string | undefined,
): Promise<number> => {
  if (values.script) throw new CliError(NO_SCRIPT_FROM_DATABASE);
  const diff = runPrismaForOutput(project, ['migrate', 'diff', ...prismaFlags(values, ['output'])]);
  const exitCodeAsked = values['exit-code'] === true;
  if (diff.code !== 0 && !(exitCodeAsked && diff.code === DIFF_NOT_EMPTY)) {
    process.stdout.write(diff.stdout);
    return diff.code;
  }
  const { ok, diagnostics } = await withConnection(project, handle.dialect, (connection) =>
    handle.verify(connection),
  );
  const summary = diagnostics.length
    ? `\n[*] Managed DDL (prisma-ddl)\n${diagnostics.map((diagnostic) => `  [!] ${diagnostic.code} ${diagnostic.name}: ${diagnostic.message}`).join('\n')}\n`
    : '';
  writeText(output, `${diff.stdout}${summary}`);
  return exitCodeAsked && (diff.code === DIFF_NOT_EMPTY || !ok) ? DIFF_NOT_EMPTY : 0;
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
  const fromKnown = Boolean(
    values['from-empty'] || values['from-migrations'] || values['from-config-datasource'],
  );
  if (!fromKnown || !values['to-schema']) throw new CliError(UNSUPPORTED);

  const output = values.output ? resolve(project.cwd, values.output as string) : undefined;
  if (values['from-config-datasource']) return diffDatabase(project, handle, values, output);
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
  writeText(
    output,
    values.script
      ? handle.composeMigrationSql(previous, diff.stdout)
      : `${diff.stdout}${summaryOf(handle.migrationChangeSince(previous), previous)}`,
  );
  return exitCode;
};
