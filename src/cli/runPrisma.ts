import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { delimiter, join } from 'node:path';
import { argsForPrismaVersion } from './argsForPrismaVersion';
import type { PrismaProject } from './project';

/** A signal ends a process with 128 + its number, as a shell reports it. */
export const exitCodeOf = (result: Pick<SpawnSyncReturns<string>, 'status' | 'signal'>): number => {
  if (result.status !== null) return result.status;
  const signal = result.signal
    ? (osConstants.signals as Record<string, number | undefined>)[result.signal]
    : undefined;
  return signal === undefined ? 1 : 128 + signal;
};

const nodeOnPath = (): string | undefined =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .map((directory) => join(directory, process.platform === 'win32' ? 'node.exe' : 'node'))
    .find(existsSync);

// Prisma's CLI is a Node program; under Bun, it still runs on Node when Node is installed.
const runtime = (): string =>
  process.versions.bun ? (nodeOnPath() ?? process.execPath) : process.execPath;

/** Run the project's Prisma CLI with the terminal, as `prisma <args>` would. */
export const runPrisma = (project: PrismaProject, args: readonly string[]): number =>
  exitCodeOf(
    spawnSync(runtime(), [project.prismaEntry, ...argsForPrismaVersion(project, args)], {
      cwd: project.cwd,
      stdio: 'inherit',
      encoding: 'utf8',
    }),
  );

/** Run it with its standard output captured (a `--script`), its prompts and errors still shown. */
export const runPrismaForOutput = (
  project: PrismaProject,
  args: readonly string[],
): { readonly code: number; readonly stdout: string } => {
  const result = spawnSync(
    runtime(),
    [project.prismaEntry, ...argsForPrismaVersion(project, args)],
    {
      cwd: project.cwd,
      stdio: ['inherit', 'pipe', 'inherit'],
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return { code: exitCodeOf(result), stdout: result.stdout ?? '' };
};
