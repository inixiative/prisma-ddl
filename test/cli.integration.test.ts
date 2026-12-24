import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { createDB } from 'mysql-memory-server';
import mysql from 'mysql2/promise';
import { Pool } from 'pg';

// The built command, run as a project runs it: the project's own Prisma, configs on disk, a real database.
const CLI = join(import.meta.dir, '../dist/cli.js');
const SRC = join(import.meta.dir, '../src');
const PROJECTS = join(import.meta.dir, '.cli-projects', String(process.pid));

const ADMIN_URL =
  process.env.TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5532/postgres';

const dbUrlFor = (name: string): string => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  return url.toString();
};

const PRISMA_CONFIG = `
export default {
  schema: './schema.prisma',
  migrations: { path: './migrations' },
  datasource: {
    url: process.env.TEST_DB_URL,
    ...(process.env.TEST_SHADOW_URL ? { shadowDatabaseUrl: process.env.TEST_SHADOW_URL } : {}),
  },
};
`;

const PRISMA_6 = join(import.meta.dir, '../node_modules/prisma-6');

const PRISMA_6_CONFIG = `
export default {
  schema: './prisma/schema.prisma',
  engine: 'classic',
  datasource: {
    url: process.env.TEST_DB_URL,
    ...(process.env.TEST_SHADOW_URL ? { shadowDatabaseUrl: process.env.TEST_SHADOW_URL } : {}),
  },
};
`;

type Run = { code: number; out: string; err: string };

const makeProject = (
  name: string,
  files: { schema: string; ddl: string },
  migrationsDir = 'migrations',
) => {
  const directory = join(PROJECTS, `${name}_${Date.now().toString(36)}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'prisma.config.ts'), PRISMA_CONFIG);
  writeFileSync(join(directory, 'schema.prisma'), files.schema);
  writeFileSync(join(directory, 'prisma-ddl.config.ts'), files.ddl);
  const env = (databaseUrl: string, shadowUrl?: string) => ({
    ...process.env,
    TEST_DB_URL: databaseUrl,
    TEST_SCHEMA_URL: databaseUrl.startsWith('file:')
      ? 'file:./unused.db'
      : 'mysql://nobody@127.0.0.1:1/none',
    ...(shadowUrl ? { TEST_SHADOW_URL: shadowUrl } : {}),
    PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: 'disposable prisma-ddl test database',
  });
  return {
    directory,
    file: (path: string) => readFileSync(join(directory, path), 'utf8'),
    write: (path: string, content: string) => writeFileSync(join(directory, path), content),
    migrations: () =>
      existsSync(join(directory, migrationsDir))
        ? readdirSync(join(directory, migrationsDir), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort()
        : [],
    /** The command under Node, the stricter runtime for loading TypeScript configs. */
    run: (args: string[], databaseUrl: string, shadowUrl?: string, runtime = 'node'): Run => {
      const result = Bun.spawnSync([runtime, CLI, ...args], {
        cwd: directory,
        env: env(databaseUrl, shadowUrl),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return {
        code: result.exitCode,
        out: result.stdout.toString(),
        err: result.stderr.toString(),
      };
    },
    /** `migrate dev` refuses to run without a terminal, as Prisma's does. */
    runInTerminal: async (args: string[], databaseUrl: string, shadowUrl?: string) => {
      const output: string[] = [];
      const child = Bun.spawn(['node', CLI, ...args], {
        cwd: directory,
        env: env(databaseUrl, shadowUrl),
        terminal: { data: (_terminal, data) => void output.push(Buffer.from(data).toString()) },
      });
      return { code: await child.exited, out: output.join('') };
    },
  };
};

const POSTGRES_SCHEMA = (extra = '') => `
datasource db {
  provider = "postgresql"
}

model User {
  id   Int    @id @default(autoincrement())
  name String
  age  Int
${extra}
}
`;

const POSTGRES_DDL = (checks: string) => `
import { engineGlobals } from '@inixiative/globals';
import { defineDdl } from '${SRC}/postgresql/index';

engineGlobals.set('prismaDdl.concurrentIndexes', true);

export default defineDdl({
  namespace: 'cli',
  extensions: ['pg_trgm'],
  tables: {
    User: {
      checkConstraints: { ${checks} },
      expressionIndexes: {
        nameTrgm: { method: 'gin', expression: 'lower("name")', operatorClass: 'gin_trgm_ops' },
      },
    },
  },
});
`;

const ANSWER_SCHEMA = (fields = '', datasource = '') => `
datasource db {
  provider = "mysql"
  ${datasource}
}

model Answer {
  id      Int     @id @default(autoincrement())
  brandId String  @db.VarChar(36)
  fieldId String? @db.VarChar(36)
  items   Json?
  ${fields}
}
`;

const ANSWER_DDL = `
import { defineDdl } from '${SRC}/mysql/index';

export default defineDdl({
  namespace: 'cli',
  tables: {
    Answer: {
      expressionIndexes: {
        brandLower: { expression: 'LOWER(\`brandId\`)' },
        byItem: {
          keyParts: [
            { column: 'brandId' },
            { column: 'fieldId' },
            { expression: 'CAST(\`items\` AS CHAR(255) ARRAY)' },
          ],
        },
      },
    },
  },
});
`;

const COMPARE_DATABASE = ['migrate', 'diff', '--from-config-datasource'];

afterAll(() => rmSync(PROJECTS, { recursive: true, force: true }));

describe('prisma-ddl command: PostgreSQL', () => {
  const suffix = Date.now().toString(36);
  const names = {
    pushed: `prisma_ddl_cli_push_${suffix}`,
    deployed: `prisma_ddl_cli_deploy_${suffix}`,
    developed: `prisma_ddl_cli_dev_${suffix}`,
    created: `prisma_ddl_cli_created_${suffix}`,
    shadow: `prisma_ddl_cli_shadow_${suffix}`,
  };
  let admin: Pool;
  const constraintsOf = async (database: string) => {
    const pool = new Pool({ connectionString: dbUrlFor(database) });
    try {
      const { rows } = await pool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conrelid = '"User"'::regclass AND contype = 'c' ORDER BY conname`,
      );
      return rows.map((row) => row.conname);
    } finally {
      await pool.end();
    }
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
    for (const name of [names.deployed, names.developed, names.shadow])
      await admin.query(`CREATE DATABASE "${name}"`);
  });

  afterAll(async () => {
    for (const name of Object.values(names))
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  });

  test('db push creates the database, installs the extension, and syncs and verifies', () => {
    const project = makeProject('push', {
      schema: POSTGRES_SCHEMA(),
      ddl: POSTGRES_DDL(`agePositive: '"age" > 0'`),
    });
    const url = dbUrlFor(names.pushed);
    const first = project.run(['db', 'push'], url);
    expect(first.err).toContain('created ixddl_cli_User$agePositive');
    expect(first.err).toContain('managed DDL verified.');
    expect(first.code).toBe(0);

    const again = project.run(['db', 'push'], url);
    expect(again.err).toContain('managed DDL already in sync');
    expect(again.code).toBe(0);
  }, 120_000);

  test('refuses a flag the project’s Prisma does not have, before it touches the database', () => {
    const url = dbUrlFor('ddl_cli_missing_flag');
    const project = makeProject('flag', {
      schema: POSTGRES_SCHEMA(),
      ddl: POSTGRES_DDL(`adult: '"age" >= 18'`),
    });
    const refused = project.run(['db', 'push', '--skip-generate'], url);
    expect(refused.err).toContain('This project’s Prisma has no --skip-generate');
    expect(refused.code).toBe(1);
  });

  test('baseline with migrate diff, deploy, then a new index built concurrently on deploy', async () => {
    const project = makeProject('deploy', {
      schema: POSTGRES_SCHEMA(),
      ddl: POSTGRES_DDL(`agePositive: '"age" > 0'`),
    });
    const url = dbUrlFor(names.deployed);
    const shadow = dbUrlFor(names.shadow);

    const baseline = project.run(
      [
        'migrate',
        'diff',
        '--from-empty',
        '--to-schema',
        'schema.prisma',
        '--script',
        '-o',
        'migrations/0_init/migration.sql',
      ],
      url,
    );
    expect(baseline.code).toBe(0);
    expect(project.file('migrations/0_init/migration.sql')).toContain('CREATE EXTENSION');
    expect(project.file('migrations/0_init/migration.sql')).toContain('ixddl_cli_User$agePositive');
    expect(JSON.parse(project.file('migrations/0_init/ddl.change.json')).extensions).toEqual([
      'pg_trgm',
    ]);
    project.write('migrations/migration_lock.toml', 'provider = "postgresql"\n');

    const deploy = project.run(['migrate', 'deploy'], url);
    expect(deploy.err).toContain('managed DDL verified.');
    expect(deploy.code).toBe(0);
    expect(await constraintsOf(names.deployed)).toEqual(['ixddl_cli_User$agePositive']);

    project.write('schema.prisma', POSTGRES_SCHEMA('  @@index([age])'));
    const nextArgs = [
      'migrate',
      'diff',
      '--from-migrations',
      'migrations',
      '--to-schema',
      'schema.prisma',
      '--script',
      '-o',
      'migrations/1_age_index/migration.sql',
    ];
    const next = { ...project.run(nextArgs, url, shadow), args: nextArgs };
    expect(next.code).toBe(0);
    expect(project.file('migrations/1_age_index/migration.sql')).toContain(
      'CREATE INDEX IF NOT EXISTS "User_age_idx"',
    );
    const again = project.run(next.args, url, shadow);
    expect(again.err).toContain('migrations/1_age_index already exists');
    expect(again.code).toBe(1);

    const second = project.run(['migrate', 'deploy'], url);
    expect(second.err).toContain('built User_age_idx concurrently.');
    expect(second.code).toBe(0);

    const compare = [
      'migrate',
      'diff',
      '--from-config-datasource',
      '--to-schema',
      'schema.prisma',
      '--exit-code',
    ];
    const matching = project.run(compare, url);
    expect(matching.out).not.toContain('Managed DDL');
    expect(matching.code).toBe(0);

    const status = project.run(['migrate', 'status'], url);
    expect(status.err).toContain('managed DDL verified.');
    expect(status.code).toBe(0);

    const pool = new Pool({ connectionString: url });
    await pool.query('ALTER TABLE "User" DROP CONSTRAINT "ixddl_cli_User$agePositive"');
    await pool.end();
    const drifted = project.run(['migrate', 'status'], url);
    expect(drifted.err).toContain('missing ixddl_cli_User$agePositive');
    expect(drifted.code).toBe(1);
    const differing = project.run(compare, url);
    expect(differing.out).toContain('[!] missing ixddl_cli_User$agePositive');
    expect(differing.code).toBe(2);
  }, 180_000);

  test('migrate deploy to a database that does not exist yet lets Prisma create it', () => {
    const project = makeProject('created', {
      schema: POSTGRES_SCHEMA(),
      ddl: POSTGRES_DDL(`agePositive: '"age" > 0'`),
    });
    const url = dbUrlFor(names.created);
    project.run(
      [
        'migrate',
        'diff',
        '--from-empty',
        '--to-schema',
        'schema.prisma',
        '--script',
        '-o',
        'migrations/0_init/migration.sql',
      ],
      url,
    );
    const deploy = project.run(['migrate', 'deploy'], url);
    expect(deploy.err).toContain('managed DDL verified.');
    expect(deploy.code).toBe(0);
  }, 120_000);

  test('migrate dev writes the DDL into the migration and stops; the next run applies it', async () => {
    const project = makeProject('dev', {
      schema: POSTGRES_SCHEMA(),
      ddl: POSTGRES_DDL(`agePositive: '"age" > 0'`),
    });
    const url = dbUrlFor(names.developed);
    const shadow = dbUrlFor(`${names.shadow}`);

    const first = await project.runInTerminal(['migrate', 'dev', '--name', 'init'], url, shadow);
    expect(first.code).toBe(0);
    const [init] = project.migrations();
    expect(init).toEndWith('_init');
    expect(project.file(`migrations/${init}/migration.sql`)).toContain('CREATE EXTENSION');
    expect(existsSync(join(project.directory, `migrations/${init}/ddl.change.json`))).toBe(true);
    expect(first.out).toContain('Read it, then run `prisma-ddl migrate dev` to apply it.');

    const applied = await project.runInTerminal(['migrate', 'dev'], url, shadow);
    expect(applied.out).toContain('already in sync');
    expect(applied.code).toBe(0);
    expect(project.migrations()).toEqual([init as string]);
    expect(await constraintsOf(names.developed)).toEqual(['ixddl_cli_User$agePositive']);

    project.write(
      'prisma-ddl.config.ts',
      POSTGRES_DDL(`agePositive: '"age" > 0', nameNotBlank: 'length("name") > 0'`),
    );
    const ddlOnly = await project.runInTerminal(
      ['migrate', 'dev', '--name', 'name_not_blank'],
      url,
      shadow,
    );
    expect(ddlOnly.code).toBe(0);
    expect(project.migrations()).toHaveLength(2);
    const [, added] = project.migrations();
    expect(project.file(`migrations/${added}/migration.sql`)).toContain(
      'ixddl_cli_User$nameNotBlank',
    );

    const appliedAgain = await project.runInTerminal(['migrate', 'dev'], url, shadow);
    expect(appliedAgain.code).toBe(0);
    expect(await constraintsOf(names.developed)).toEqual([
      'ixddl_cli_User$agePositive',
      'ixddl_cli_User$nameNotBlank',
    ]);
  }, 240_000);

  test('wraps only its own commands, and refuses flags that would split Prisma from the DDL', () => {
    const project = makeProject('refuse', {
      schema: POSTGRES_SCHEMA(),
      ddl: POSTGRES_DDL(''),
    });
    const url = dbUrlFor(names.pushed);
    const cases: Array<[string[], string]> = [
      [['generate'], 'does not wrap `generate`'],
      [['db', 'push', '--url', url], 'reads the database from prisma.config.ts'],
      [['db', 'push', '--force-reset'], '--force-reset drops the schema'],
      [['migrate', 'deploy', '--accept-data-loss'], "Unknown option '--accept-data-loss'"],
      [['migrate', 'diff', '--from-schema', 'a', '--to-schema', 'b'], 'For any other comparison'],
      [
        ['migrate', 'diff', '--from-config-datasource', '--to-schema', 'b', '--script'],
        'has no SQL to write for it',
      ],
      [['db', 'push', '--ddl', 'nowhere.ts'], '--ddl nowhere.ts: no such file.'],
    ];
    for (const [args, message] of cases) {
      const result = project.run(args, url);
      expect(result.err).toContain(message);
      expect(result.code).toBe(1);
    }
    const offline = project.run(
      ['migrate', 'diff', '--from-empty', '--to-schema', 'schema.prisma', '--script'],
      '',
    );
    expect(offline.out).toContain('CREATE EXTENSION');
    expect(offline.code).toBe(0);
    const noDatabase = project.run(['db', 'push'], '');
    expect(noDatabase.err).toContain('sets no `datasource.url`');
    expect(noDatabase.code).toBe(1);

    rmSync(join(project.directory, 'prisma-ddl.config.ts'));
    const missing = project.run(['migrate', 'status'], url);
    expect(missing.err).toContain('No prisma-ddl.config.ts');
    expect(missing.code).toBe(1);
  }, 60_000);
});

let mysqlServer: Awaited<ReturnType<typeof createDB>>;

beforeAll(async () => {
  mysqlServer = await createDB({
    version: '8.4.11',
    downloadBinaryOnce: true,
    logLevel: 'ERROR',
  });
}, 300_000);

afterAll(async () => {
  await mysqlServer?.stop();
});

/** A new database on the shared MySQL server, as its URL. */
const createDatabase = async (name: string) => {
  const admin = await mysql.createConnection({
    host: '127.0.0.1',
    port: mysqlServer.port,
    user: mysqlServer.username,
  });
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return `mysql://${mysqlServer.username}@127.0.0.1:${mysqlServer.port}/${name}`;
};

describe('prisma-ddl command: SQLite and MySQL', () => {
  test('SQLite: db push syncs and verifies an expression index, under Bun', () => {
    const project = makeProject('sqlite', {
      schema: `datasource db {\n  provider = "sqlite"\n}\n\nmodel User {\n  id    Int    @id @default(autoincrement())\n  email String\n}\n`,
      ddl: `import { defineDdl } from '${SRC}/sqlite/index';\nexport default defineDdl({ namespace: 'cli', tables: { User: { expressionIndexes: { emailLower: { expression: 'lower("email")', unique: true } } } } });\n`,
    });
    const result = project.run(['db', 'push'], 'file:./dev.db', undefined, 'bun');
    expect(result.err).toContain('managed DDL verified.');
    expect(result.code).toBe(0);
    const database = new Database(join(project.directory, 'dev.db'));
    const indexes = database
      .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'ixddl_%'")
      .all();
    database.close();
    expect(indexes).toEqual([{ name: 'ixddl_cli_User$emailLower' }]);
  }, 120_000);

  test('SQLite under Node: node:sqlite when this Node has it, else a clear message', () => {
    const project = makeProject('sqliteNode', {
      schema: `datasource db {\n  provider = "sqlite"\n}\n\nmodel User {\n  id    Int    @id @default(autoincrement())\n  email String\n}\n`,
      ddl: `import { defineDdl } from '${SRC}/sqlite/index';\nexport default defineDdl({ namespace: 'cli', tables: { User: { expressionIndexes: { emailLower: { expression: 'lower("email")' } } } } });\n`,
    });
    const [major = 0, minor = 0] = Bun.spawnSync(['node', '-p', 'process.versions.node'])
      .stdout.toString()
      .split('.')
      .map(Number);
    const hasNodeSqlite = major > 22 || (major === 22 && minor >= 13);
    const result = project.run(['db', 'push'], 'file:./dev.db');
    if (hasNodeSqlite) {
      expect(result.err).toContain('managed DDL verified.');
      expect(result.code).toBe(0);
      return;
    }
    expect(result.err).toContain('found none here');
    expect(result.code).toBe(1);
  }, 120_000);

  test('MySQL: db push syncs and verifies a check constraint', async () => {
    const url = `mysql://${mysqlServer.username}@127.0.0.1:${mysqlServer.port}/${mysqlServer.dbName}`;
    const project = makeProject('mysql', {
      schema: `datasource db {\n  provider = "mysql"\n}\n\nmodel Wallet {\n  id      Int @id @default(autoincrement())\n  balance Int\n}\n`,
      ddl: `import { defineDdl } from '${SRC}/mysql/index';\nexport default defineDdl({ namespace: 'cli', tables: { Wallet: { checkConstraints: { nonnegativeBalance: '\`balance\` >= 0' } } } });\n`,
    });
    const result = project.run(['db', 'push'], url);
    expect(result.err).toContain('managed DDL verified.');
    expect(result.code).toBe(0);
    const connection = await mysql.createConnection({ uri: url });
    const [rows] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT CONSTRAINT_NAME AS name FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_NAME LIKE 'ixddl_%'",
    );
    await connection.end();
    expect(rows.map((row) => row.name)).toEqual(['ixddl_cli_Wallet$nonnegativeBalance']);
  }, 120_000);

  test('MySQL: connects with the TLS options in Prisma’s URL', async () => {
    const admin = await mysql.createConnection({
      host: '127.0.0.1',
      port: mysqlServer.port,
      user: mysqlServer.username,
    });
    await admin.query("CREATE USER 'tls'@'%' IDENTIFIED BY 'secret' REQUIRE SSL");
    await admin.query("GRANT ALL ON *.* TO 'tls'@'%'");
    await admin.query('CREATE DATABASE cli_tls');
    await admin.end();
    const url = `mysql://tls:secret@127.0.0.1:${mysqlServer.port}/cli_tls`;
    const project = makeProject('mysqlTls', { schema: ANSWER_SCHEMA(), ddl: ANSWER_DDL });

    const push = project.run(['db', 'push'], `${url}?sslaccept=accept_invalid_certs`);
    expect(push.err).toContain('managed DDL verified.');
    expect(push.err).not.toContain('invalid configuration option');
    expect(push.code).toBe(0);

    const strict = project.run(['migrate', 'status'], `${url}?sslaccept=strict`);
    expect(strict.err).toContain('self-signed certificate');
    expect(strict.code).toBe(1);
  }, 120_000);

  test('MySQL: a multi-part index goes through db push and the database comparison', async () => {
    const url = await createDatabase('cli_parts');
    const project = makeProject('mysqlParts', { schema: ANSWER_SCHEMA(), ddl: ANSWER_DDL });
    expect(project.run(['db', 'push'], url).err).toContain('created ixddl_cli_Answer$byItem');
    expect(project.run(['db', 'push'], url).err).toContain('managed DDL already in sync');
    const compared = project.run(
      [...COMPARE_DATABASE, '--to-schema', 'schema.prisma', '--exit-code'],
      url,
    );
    expect(compared.out).toContain('No difference detected');
    expect(compared.code).toBe(0);
  }, 120_000);
});

describe('prisma-ddl command: Prisma versions', () => {
  test.each([
    '5.22.0',
    '6.18.0',
    '8.0.1',
  ])('refuses Prisma %s before it reads the config', (version) => {
    const project = makeProject('refused', { schema: '', ddl: '' });
    mkdirSync(join(project.directory, 'node_modules/prisma'), { recursive: true });
    project.write(
      'node_modules/prisma/package.json',
      JSON.stringify({ name: 'prisma', version, bin: 'cli.js' }),
    );
    const refused = project.run(['migrate', 'status'], 'file:./unused.db');
    expect(refused.err).toContain(`prisma-ddl runs Prisma 6.19+, 7.0+, and found ${version}.`);
    expect(refused.code).toBe(1);
  });
});

describe('prisma-ddl command: Prisma 6', () => {
  const makePrisma6Project = (name: string, files: { schema: string; ddl: string }) => {
    const project = makeProject(name, files, 'prisma/migrations');
    rmSync(join(project.directory, 'schema.prisma'));
    mkdirSync(join(project.directory, 'prisma'));
    mkdirSync(join(project.directory, 'node_modules'));
    symlinkSync(PRISMA_6, join(project.directory, 'node_modules/prisma'));
    project.write('prisma/schema.prisma', files.schema);
    project.write('prisma.config.ts', PRISMA_6_CONFIG);
    return project;
  };

  // The schema's own url leads nowhere, so a command that reads it instead of the config's fails.
  const schemaWith = (fields = '') => ANSWER_SCHEMA(fields, 'url = env("TEST_SCHEMA_URL")');

  test('db push --skip-generate, status, and the database comparison in Prisma 7’s flags', async () => {
    const url = await createDatabase('six_push');
    const project = makePrisma6Project('sixPush', { schema: schemaWith(), ddl: ANSWER_DDL });
    const push = project.run(['db', 'push', '--skip-generate'], url);
    expect(push.err).toContain('created ixddl_cli_Answer$byItem');
    expect(push.err).toContain('managed DDL verified.');
    expect(push.code).toBe(0);

    const compare = [...COMPARE_DATABASE, '--to-schema', 'prisma/schema.prisma', '--exit-code'];
    expect(project.run(compare, url).code).toBe(0);
    const connection = await mysql.createConnection({ uri: url });
    await connection.query('DROP INDEX `ixddl_cli_Answer$byItem` ON `Answer`');
    await connection.end();
    const differing = project.run(compare, url);
    expect(differing.out).toContain('[!] missing ixddl_cli_Answer$byItem');
    expect(differing.code).toBe(2);
  }, 120_000);

  test('baselines, diffs from the migrations with the config’s shadow database, and deploys', async () => {
    const url = await createDatabase('six_deploy');
    const shadow = await createDatabase('six_shadow');
    const project = makePrisma6Project('sixDeploy', { schema: schemaWith(), ddl: ANSWER_DDL });
    const diffInto = (from: string[], folder: string) =>
      project.run(
        [
          'migrate',
          'diff',
          ...from,
          '--to-schema',
          'prisma/schema.prisma',
          '--script',
          '-o',
          `prisma/migrations/${folder}/migration.sql`,
        ],
        url,
        shadow,
      );

    expect(diffInto(['--from-empty'], '0_init').code).toBe(0);
    const init = project.file('prisma/migrations/0_init/migration.sql');
    expect(init).toContain('CREATE TABLE `Answer`');
    expect(init).toContain('(`brandId`, `fieldId`, (CAST(`items` AS CHAR(255) ARRAY)))');
    project.write('prisma/migrations/migration_lock.toml', 'provider = "mysql"\n');
    const deploy = project.run(['migrate', 'deploy'], url);
    expect(deploy.err).toContain('managed DDL verified.');
    expect(deploy.code).toBe(0);

    project.write('prisma/schema.prisma', schemaWith('note String?'));
    expect(diffInto(['--from-migrations', 'prisma/migrations'], '1_note').code).toBe(0);
    const note = project.file('prisma/migrations/1_note/migration.sql');
    expect(note).toContain('ADD COLUMN `note`');
    expect(note).not.toContain('CREATE INDEX');
    expect(project.run(['migrate', 'deploy'], url).code).toBe(0);
    expect(project.run(['migrate', 'status'], url).err).toContain('managed DDL verified.');
  }, 180_000);

  test('migrate dev writes the DDL into the migration, and the next run applies it', async () => {
    const url = await createDatabase('six_dev');
    const shadow = await createDatabase('six_dev_shadow');
    const project = makePrisma6Project('sixDev', { schema: schemaWith(), ddl: ANSWER_DDL });
    const first = await project.runInTerminal(['migrate', 'dev', '--name', 'init'], url, shadow);
    expect(first.out).toContain('Read it, then run `prisma-ddl migrate dev` to apply it.');
    expect(first.code).toBe(0);
    const [init] = project.migrations();
    expect(project.file(`prisma/migrations/${init}/migration.sql`)).toContain(
      'ixddl_cli_Answer$byItem',
    );
    const applied = await project.runInTerminal(['migrate', 'dev'], url, shadow);
    expect(applied.out).toContain('already in sync');
    expect(applied.code).toBe(0);
    expect(project.migrations()).toHaveLength(1);

    project.write(
      'prisma-ddl.config.ts',
      ANSWER_DDL.replace("namespace: 'cli'", "namespace: 'renamed'"),
    );
    const renamed = await project.runInTerminal(
      ['migrate', 'dev', '--create-only', '--name', 'renamed'],
      url,
      shadow,
    );
    expect(renamed.out).toContain("does not match current namespace 'renamed'");
    expect(renamed.code).toBe(1);
    expect(project.migrations()).toEqual([init]);
    project.write('prisma-ddl.config.ts', ANSWER_DDL);

    const byHand = '99990101000000_by_hand';
    mkdirSync(join(project.directory, 'prisma/migrations', byHand));
    project.write(
      `prisma/migrations/${byHand}/migration.sql`,
      'CREATE INDEX `lowerField` ON `Answer` ((LOWER(`fieldId`)));',
    );
    const refused = await project.runInTerminal(['migrate', 'dev', '--name', 'next'], url, shadow);
    expect(refused.out).toContain("Prisma drops 'ixddl_cli_Answer$byItem'");
    expect(refused.code).toBe(1);
    expect(project.migrations()).toEqual([init, byHand]);
  }, 180_000);

  test('MySQL: a relative certificate path is read from the schema’s folder, as Prisma 6 reads it', async () => {
    const url = `${await createDatabase('six_certificate')}?sslaccept=accept_invalid_certs&sslcert=./ca.pem`;
    const project = makePrisma6Project('sixCertificate', { schema: schemaWith(), ddl: ANSWER_DDL });
    project.write('prisma/ca.pem', rootCertificates[0] as string);
    expect(project.run(['db', 'push', '--skip-generate'], url).err).toContain(
      'managed DDL verified.',
    );
    const compared = project.run(
      [...COMPARE_DATABASE, '--to-schema', 'prisma/schema.prisma', '--exit-code'],
      url,
    );
    expect(compared.out).toContain('No difference detected');
    expect(compared.code).toBe(0);
  }, 120_000);

  test('SQLite: a relative path is read from the schema’s folder, as Prisma 6 reads it', async () => {
    const project = makePrisma6Project('sixSqlite', {
      schema: `datasource db {\n  provider = "sqlite"\n  url      = env("TEST_SCHEMA_URL")\n}\n\nmodel User {\n  id    Int    @id @default(autoincrement())\n  email String\n}\n`,
      ddl: `import { defineDdl } from '${SRC}/sqlite/index';\nexport default defineDdl({ namespace: 'cli', tables: { User: { expressionIndexes: { emailLower: { expression: 'lower("email")' } } } } });\n`,
    });
    const push = project.run(['db', 'push', '--skip-generate'], 'file:./dev.db', undefined, 'bun');
    expect(push.err).toContain('managed DDL verified.');
    expect(push.code).toBe(0);
    expect(existsSync(join(project.directory, 'prisma/dev.db'))).toBe(true);
    expect(existsSync(join(project.directory, 'dev.db'))).toBe(false);

    const compared = project.run(
      [...COMPARE_DATABASE, '--to-schema', 'prisma/schema.prisma', '--exit-code'],
      'file:./dev.db',
      undefined,
      'bun',
    );
    expect(compared.out).toContain('No difference detected');
    expect(compared.code).toBe(0);

    const created = await project.runInTerminal(
      ['migrate', 'dev', '--create-only', '--name', 'init'],
      'file:./new.db',
    );
    expect(created.out).toContain('with the managed DDL');
    expect(created.code).toBe(0);
  }, 120_000);
});
