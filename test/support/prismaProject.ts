import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PRISMA_BIN = join(import.meta.dir, '../../node_modules/.bin/prisma');

const PRISMA_CONFIG = `
export default {
  schema: './schema.prisma',
  datasource: {
    url: process.env.TEST_DB_URL,
    ...(process.env.TEST_SHADOW_URL ? { shadowDatabaseUrl: process.env.TEST_SHADOW_URL } : {}),
  },
};
`;

/** A throwaway Prisma project on disk that runs the real Prisma CLI. */
export const createPrismaProject = (schema: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'prisma-ddl-'));
  const writeSchema = (next: string) => writeFileSync(join(directory, 'schema.prisma'), next);
  writeSchema(schema);
  writeFileSync(join(directory, 'prisma.config.ts'), PRISMA_CONFIG);

  return {
    directory,
    writeSchema,
    writeMigration: (name: string, sql: string, provider: string) => {
      const migration = join(directory, 'migrations', name);
      mkdirSync(migration, { recursive: true });
      writeFileSync(join(migration, 'migration.sql'), sql);
      writeFileSync(
        join(directory, 'migrations/migration_lock.toml'),
        `provider = "${provider}"\n`,
      );
    },
    prisma: (args: string[], databaseUrl: string, shadowUrl?: string) => {
      const result = Bun.spawnSync([PRISMA_BIN, ...args], {
        cwd: directory,
        env: {
          ...process.env,
          TEST_DB_URL: databaseUrl,
          ...(shadowUrl ? { TEST_SHADOW_URL: shadowUrl } : {}),
          PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: 'disposable prisma-ddl test database',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return {
        code: result.exitCode,
        out: result.stdout.toString().trim(),
        err: result.stderr.toString().trim(),
      };
    },
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
};

export const DIFF_FROM_EMPTY = [
  'migrate',
  'diff',
  '--from-empty',
  '--to-schema',
  './schema.prisma',
  '--script',
];

export const DIFF_AGAINST_DATABASE = [
  'migrate',
  'diff',
  '--from-config-datasource',
  '--to-schema',
  './schema.prisma',
];
