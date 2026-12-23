import { type ParseArgsConfig, parseArgs } from 'node:util';
import { CliError } from './cliError';

type Options = NonNullable<ParseArgsConfig['options']>;

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const PROJECT: Options = { config: string, schema: string, ddl: string };

/** Each command and the Prisma flags it takes, spelled as Prisma spells them; `--ddl` is ours. */
const COMMANDS = {
  'db push': { ...PROJECT, 'accept-data-loss': flag, 'skip-generate': flag },
  'migrate dev': { ...PROJECT, name: { ...string, short: 'n' }, 'create-only': flag },
  'migrate deploy': PROJECT,
  'migrate status': PROJECT,
  'migrate diff': {
    config: string,
    ddl: string,
    output: { ...string, short: 'o' },
    'from-empty': flag,
    'from-schema': string,
    'from-migrations': string,
    'from-config-datasource': flag,
    'to-empty': flag,
    'to-schema': string,
    'to-migrations': string,
    'to-config-datasource': flag,
    script: flag,
    'exit-code': flag,
  },
} satisfies Record<string, Options>;

export type CommandName = keyof typeof COMMANDS;

export type ParsedCommand = {
  readonly command: CommandName;
  readonly values: Readonly<Record<string, string | boolean | undefined>>;
};

export const USAGE = `prisma-ddl runs Prisma's own commands with the managed DDL in prisma-ddl.config.ts:

  prisma-ddl db push          prisma db push, then the managed DDL synced and verified
  prisma-ddl migrate dev      prisma migrate dev, with the managed DDL added to each migration
  prisma-ddl migrate deploy   prisma migrate deploy, then the managed DDL verified
  prisma-ddl migrate status   prisma migrate status, and the managed DDL checked
  prisma-ddl migrate diff     prisma migrate diff, with the managed DDL in the diff

Each takes Prisma's flags for that command, plus --ddl <path> for a config other than
prisma-ddl.config.ts beside prisma.config.ts. Every other command is Prisma's: run \`prisma\`.`;

const REFUSED: Record<string, string> = {
  '--url':
    'prisma-ddl reads the database from prisma.config.ts, so Prisma and the managed DDL use the same one. Set `datasource.url` there instead of passing --url.',
  '--force-reset':
    '--force-reset drops the schema with the extensions prisma-ddl installs before Prisma runs. Drop and recreate the database instead, then run prisma-ddl db push.',
};

const refusal = (args: readonly string[]): string | undefined => {
  for (const arg of args) {
    const name = arg.split('=')[0] ?? arg;
    if (REFUSED[name]) return REFUSED[name];
  }
  return undefined;
};

/** `null` asks for help. Anything not listed for the command throws, so nothing reaches Prisma unread. */
export const parseCommand = (args: readonly string[]): ParsedCommand | null => {
  if (!args.length || args.some((arg) => arg === '-h' || arg === '--help')) return null;
  const command = args.slice(0, 2).join(' ');
  if (!(command in COMMANDS))
    throw new CliError(
      `prisma-ddl does not wrap \`${command}\`. Run it with \`prisma\`; it does not touch the managed DDL.\n\n${USAGE}`,
    );
  const rest = args.slice(2);
  const refused = refusal(rest);
  if (refused) throw new CliError(refused);
  try {
    const options: Options = COMMANDS[command as CommandName];
    const { values } = parseArgs({
      args: [...rest],
      options,
      strict: true,
      allowPositionals: false,
    });
    return { command: command as CommandName, values: values as ParsedCommand['values'] };
  } catch (error) {
    throw new CliError(`prisma-ddl ${command}: ${(error as Error).message}`);
  }
};

/** The parsed flags as Prisma takes them, `--ddl` and any in `except` left out. */
export const prismaFlags = (
  values: ParsedCommand['values'],
  except: readonly string[] = [],
): string[] =>
  Object.entries(values).flatMap(([name, value]) => {
    if (name === 'ddl' || except.includes(name) || value === undefined || value === false)
      return [];
    return value === true ? [`--${name}`] : [`--${name}`, value];
  });
