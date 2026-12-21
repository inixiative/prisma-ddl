import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDB } from 'mysql-memory-server';
import mysql from 'mysql2/promise';
import { Pool } from 'pg';
import type { DdlMigrationChange, SqlConnection } from '../src/index';
import {
  defineDdl as defineMysqlDdl,
  type MysqlDdlDefinition,
  type MysqlExpressionIndex,
} from '../src/mysql/index';
import {
  defineDdl as definePostgresDdl,
  type PostgresDdlDefinition,
} from '../src/postgresql/index';
import {
  defineDdl as defineSqliteDdl,
  type SqliteDdlDefinition,
  type SqliteExpressionIndex,
} from '../src/sqlite/index';

// Every scenario runs real migrations: each one is written against the replay of the history its
// branch saw, migrations are applied to a live database in deploy order, and a last migration is
// written from the merged history. The database must then verify, and replay must agree that
// nothing is left to write.

type Handle<Definition> = {
  composeMigrationSql(previous: Definition | null, prismaMigrationSql?: string): string;
  migrationChangeSince(
    previous: Definition | null,
    prismaMigrationSql?: string,
  ): DdlMigrationChange;
  replayMigrationChanges(changes: readonly DdlMigrationChange[]): Definition | null;
  migrationSqlParts(previous: Definition | null): { before: string; after: string };
  verifyOrThrow(connection: SqlConnection): Promise<void>;
};

type Migration<Definition> = { readonly definition: Definition; readonly prismaSql?: string };
type Authored = { readonly sql: string; readonly change: DdlMigrationChange };

const makeHarness = <Definition>(define: (definition: Definition) => Handle<Definition>) => {
  const author = (
    history: readonly DdlMigrationChange[],
    { definition, prismaSql = '' }: Migration<Definition>,
  ): Authored => {
    const handle = define(definition);
    const previous = handle.replayMigrationChanges(history);
    return {
      sql: handle.composeMigrationSql(previous, prismaSql),
      change: handle.migrationChangeSince(previous, prismaSql),
    };
  };
  /** A branch's migrations, each written against the history before it on that branch. */
  const branch = (
    history: readonly DdlMigrationChange[],
    migrations: readonly Migration<Definition>[],
  ) =>
    migrations.reduce<Authored[]>(
      (authored, migration) => [
        ...authored,
        author([...history, ...authored.map(({ change }) => change)], migration),
      ],
      [],
    );
  const deploy = async (connection: SqlConnection, migrations: readonly Authored[]) => {
    for (const { sql } of migrations) if (sql.trim()) await connection.execute(sql);
  };
  /** Writes and applies the merged migration, then checks the database and replay agree. */
  const settle = async (
    connection: SqlConnection,
    deployed: readonly Authored[],
    definition: Definition,
  ) => {
    const history = deployed.map(({ change }) => change);
    const last = author(history, { definition });
    await deploy(connection, [last]);
    const handle = define(definition);
    await handle.verifyOrThrow(connection);
    expect(
      handle.migrationSqlParts(handle.replayMigrationChanges([...history, last.change])),
    ).toEqual({
      before: '',
      after: '',
    });
  };
  return { author, branch, deploy, settle };
};

// ---------------------------------------------------------------------------------------------- //

const ADMIN_URL =
  process.env.TEST_POSTGRES_URL ??
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5532/postgres';

const PG_TABLES = `
CREATE TABLE "Invoice" ("id" TEXT PRIMARY KEY, "amount" INTEGER, "memo" TEXT, "roomId" TEXT, "startsAt" TIMESTAMP(3), "endsAt" TIMESTAMP(3));
CREATE TABLE "User" ("id" TEXT PRIMARY KEY, "email" TEXT, "name" TEXT);
`;

const pgObjects = {
  positive: ['Invoice', 'checkConstraints', '"amount" > 0'],
  nonNegative: ['Invoice', 'checkConstraints', '"amount" >= 0'],
  memoPresent: ['Invoice', 'checkConstraints', `"memo" <> ''`],
  emailLower: ['User', 'expressionIndexes', { expression: 'lower("email")', unique: true }],
  emailLowerPlain: ['User', 'expressionIndexes', { expression: 'lower("email")' }],
  nameTrgm: [
    'User',
    'expressionIndexes',
    { expression: 'lower("name")', method: 'gin', operatorClass: 'gin_trgm_ops' },
  ],
  noOverlap: [
    'Invoice',
    'exclusionConstraints',
    { elements: ['"roomId" WITH =', 'tsrange("startsAt", "endsAt") WITH &&'] },
  ],
  slotCheck: ['Invoice', 'checkConstraints', `"roomId" <> ''`],
  slotExclusion: ['Invoice', 'exclusionConstraints', { elements: ['"roomId" WITH ='] }],
} as const;

/** A definition from named objects: `{ key: object }`, each object `[table, field, declaration]`. */
const pg = (objects: Record<string, readonly [string, string, unknown]>): PostgresDdlDefinition => {
  const tables: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const [key, [table, field, declaration]] of Object.entries(objects)) {
    tables[table] ??= {};
    tables[table][field] ??= {};
    tables[table][field][key] = declaration;
  }
  return {
    namespace: 'app',
    extensions: ['pg_trgm', 'btree_gist'],
    tables,
  } as PostgresDdlDefinition;
};

describe('migration scenarios on PostgreSQL', () => {
  const { branch, deploy, settle } = makeHarness(
    definePostgresDdl as (d: PostgresDdlDefinition) => Handle<PostgresDdlDefinition>,
  );
  const suffix = Date.now().toString(36);
  let adminPool: Pool;
  const pools: Pool[] = [];
  let databases = 0;

  const freshDatabase = async (): Promise<{ connection: SqlConnection; pool: Pool }> => {
    const name = `prisma_ddl_scenario_${suffix}_${databases++}`;
    await adminPool.query(`CREATE DATABASE "${name}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: url.toString(), max: 2 });
    // Dropping the scenario databases at the end ends their idle connections.
    pool.on('error', () => {});
    pools.push(pool);
    return {
      pool,
      connection: {
        query: async <Row extends Record<string, unknown>>(sql: string) =>
          (await pool.query(sql)).rows as Row[],
        execute: async (sql: string) => {
          await pool.query(sql);
        },
      },
    };
  };

  beforeAll(() => {
    adminPool = new Pool({ connectionString: ADMIN_URL, max: 2 });
  });

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    for (let n = 0; n < databases; n++)
      await adminPool.query(
        `DROP DATABASE IF EXISTS "prisma_ddl_scenario_${suffix}_${n}" WITH (FORCE)`,
      );
    await adminPool.end();
  });

  test('adds, changes and removes a check, an index and an exclusion in a line', async () => {
    const { connection } = await freshDatabase();
    const migrations = branch(
      [],
      [
        { definition: pg({ positive: pgObjects.positive }), prismaSql: PG_TABLES },
        {
          definition: pg({
            positive: pgObjects.positive,
            emailLower: pgObjects.emailLower,
            noOverlap: pgObjects.noOverlap,
            nameTrgm: pgObjects.nameTrgm,
          }),
        },
        {
          definition: pg({
            positive: pgObjects.nonNegative,
            emailLower: pgObjects.emailLowerPlain,
            noOverlap: pgObjects.noOverlap,
            nameTrgm: pgObjects.nameTrgm,
          }),
        },
        { definition: pg({ positive: pgObjects.nonNegative, nameTrgm: pgObjects.nameTrgm }) },
      ],
    );
    await deploy(connection, migrations);
    await settle(
      connection,
      migrations,
      pg({ positive: pgObjects.nonNegative, nameTrgm: pgObjects.nameTrgm }),
    );
  }, 60_000);

  for (const order of ['A then B', 'B then A'] as const)
    test(`merges two branches that each added an object, ${order}`, async () => {
      const { connection } = await freshDatabase();
      const [base] = branch(
        [],
        [{ definition: pg({ positive: pgObjects.positive }), prismaSql: PG_TABLES }],
      );
      const a = branch(
        [base.change],
        [{ definition: pg({ positive: pgObjects.positive, emailLower: pgObjects.emailLower }) }],
      );
      const b = branch(
        [base.change],
        [{ definition: pg({ positive: pgObjects.positive, memoPresent: pgObjects.memoPresent }) }],
      );
      const deployed = order === 'A then B' ? [base, ...a, ...b] : [base, ...b, ...a];
      await deploy(connection, deployed);
      await settle(
        connection,
        deployed,
        pg({
          positive: pgObjects.positive,
          emailLower: pgObjects.emailLower,
          memoPresent: pgObjects.memoPresent,
        }),
      );
    }, 60_000);

  test('merges a branch that changed a check with one that removed it', async () => {
    const { connection } = await freshDatabase();
    const [base] = branch(
      [],
      [{ definition: pg({ positive: pgObjects.positive }), prismaSql: PG_TABLES }],
    );
    const changed = branch(
      [base.change],
      [{ definition: pg({ positive: pgObjects.nonNegative }) }],
    );
    const removed = branch([base.change], [{ definition: pg({}) }]);
    const deployed = [base, ...changed, ...removed];
    await deploy(connection, deployed);
    await settle(connection, deployed, pg({ positive: pgObjects.nonNegative }));
  }, 60_000);

  test('writes an object again when the migration that added it was deleted before deploy', async () => {
    const { connection } = await freshDatabase();
    const [base, addEmail, addMemo] = branch(
      [],
      [
        { definition: pg({ positive: pgObjects.positive }), prismaSql: PG_TABLES },
        { definition: pg({ positive: pgObjects.positive, emailLower: pgObjects.emailLower }) },
        {
          definition: pg({
            positive: pgObjects.positive,
            emailLower: pgObjects.emailLower,
            memoPresent: pgObjects.memoPresent,
          }),
        },
      ],
    );
    expect(addMemo.sql).toContain('ixddl_app_Invoice$memoPresent');
    // The third migration's folder is deleted before it is deployed; the definition keeps memoPresent.
    const deployed = [base, addEmail];
    await deploy(connection, deployed);
    await settle(
      connection,
      deployed,
      pg({
        positive: pgObjects.positive,
        emailLower: pgObjects.emailLower,
        memoPresent: pgObjects.memoPresent,
      }),
    );
  }, 60_000);

  test('keeps checks and indexes across a column Prisma retypes, merged with another branch', async () => {
    const { connection, pool } = await freshDatabase();
    const objects = {
      positive: pgObjects.positive,
      memoPresent: pgObjects.memoPresent,
      emailLower: pgObjects.emailLower,
    };
    const [base] = branch([], [{ definition: pg(objects), prismaSql: PG_TABLES }]);
    const retype = branch(
      [base.change],
      [
        {
          definition: pg(objects),
          prismaSql: 'ALTER TABLE "Invoice" DROP COLUMN "amount",\nADD COLUMN "amount" BIGINT;',
        },
      ],
    );
    const addTrgm = branch(
      [base.change],
      [{ definition: pg({ ...objects, nameTrgm: pgObjects.nameTrgm }) }],
    );
    const deployed = [base, ...addTrgm, ...retype];
    await deploy(connection, deployed);
    await settle(connection, deployed, pg({ ...objects, nameTrgm: pgObjects.nameTrgm }));
    await expect(
      pool.query(`INSERT INTO "Invoice" ("id", "amount", "memo") VALUES ('1', -1, 'x')`),
    ).rejects.toThrow(/ixddl_app_Invoice\$positive/);
  }, 60_000);

  test('drops a table Prisma drops, with its objects removed from the definition', async () => {
    const { connection } = await freshDatabase();
    const deployed = branch(
      [],
      [
        {
          definition: pg({ positive: pgObjects.positive, emailLower: pgObjects.emailLower }),
          prismaSql: PG_TABLES,
        },
        { definition: pg({ positive: pgObjects.positive }), prismaSql: 'DROP TABLE "User";' },
      ],
    );
    await deploy(connection, deployed);
    await settle(connection, deployed, pg({ positive: pgObjects.positive }));
  }, 60_000);

  test('turns a check into an exclusion under the same key', async () => {
    const { connection } = await freshDatabase();
    const deployed = branch(
      [],
      [
        { definition: pg({ slot: pgObjects.slotCheck }), prismaSql: PG_TABLES },
        { definition: pg({ slot: pgObjects.slotExclusion }) },
      ],
    );
    await deploy(connection, deployed);
    await settle(connection, deployed, pg({ slot: pgObjects.slotExclusion }));
  }, 60_000);

  test('writes nothing for a default spelled out', async () => {
    const { connection } = await freshDatabase();
    const [base, spelledOut] = branch(
      [],
      [
        { definition: pg({ emailLower: pgObjects.emailLowerPlain }), prismaSql: PG_TABLES },
        {
          definition: pg({
            emailLower: [
              'User',
              'expressionIndexes',
              { expression: 'lower("email")', unique: false, method: 'btree' },
            ],
          }),
        },
      ],
    );
    expect(spelledOut.sql).toBe('');
    await deploy(connection, [base, spelledOut]);
    await settle(connection, [base, spelledOut], pg({ emailLower: pgObjects.emailLowerPlain }));
  }, 60_000);
  test('rewrites the later of two branches that added one key, after merging, as Prisma needs too', async () => {
    const { connection } = await freshDatabase();
    const [base] = branch([], [{ definition: pg({}), prismaSql: PG_TABLES }]);
    const first = branch([base.change], [{ definition: pg({ positive: pgObjects.positive }) }]);
    const second = branch([base.change], [{ definition: pg({ positive: pgObjects.nonNegative }) }]);
    // Both create the same constraint, so deploying both collides, as two branches adding one Prisma
    // index would. The definition conflicts in Git; the later migration is written again after merge.
    expect(first[0]?.sql).toContain('ADD CONSTRAINT "ixddl_app_Invoice$positive"');
    expect(second[0]?.sql).toContain('ADD CONSTRAINT "ixddl_app_Invoice$positive"');
    const rewritten = branch(
      [base.change, ...first.map(({ change }) => change)],
      [{ definition: pg({ positive: pgObjects.nonNegative }) }],
    );
    const deployed = [base, ...first, ...rewritten];
    await deploy(connection, deployed);
    await settle(connection, deployed, pg({ positive: pgObjects.nonNegative }));
  }, 60_000);

  test('drops an object again when the migration that removed it was deleted before deploy', async () => {
    const { connection } = await freshDatabase();
    const [base, remove] = branch(
      [],
      [
        {
          definition: pg({ positive: pgObjects.positive, memoPresent: pgObjects.memoPresent }),
          prismaSql: PG_TABLES,
        },
        { definition: pg({ positive: pgObjects.positive }) },
      ],
    );
    expect(remove.sql).toContain('DROP CONSTRAINT');
    await deploy(connection, [base]);
    await settle(connection, [base], pg({ positive: pgObjects.positive }));
  }, 60_000);

  test('keeps an exclusion across a column it uses that Prisma retypes', async () => {
    const { connection } = await freshDatabase();
    const objects = { noOverlap: pgObjects.noOverlap, positive: pgObjects.positive };
    const deployed = branch(
      [],
      [
        { definition: pg(objects), prismaSql: PG_TABLES },
        {
          definition: pg(objects),
          prismaSql:
            'ALTER TABLE "Invoice" DROP COLUMN "startsAt",\nADD COLUMN "startsAt" TIMESTAMP(6);',
        },
      ],
    );
    expect(deployed[1]?.change.objects.map(({ path }) => path.join('.'))).toEqual([
      'Invoice.exclusionConstraints.noOverlap',
    ]);
    await deploy(connection, deployed);
    await settle(connection, deployed, pg(objects));
  }, 60_000);

  test('merges a branch that retyped a column with one that changed the check on it', async () => {
    const { connection } = await freshDatabase();
    const [base] = branch(
      [],
      [{ definition: pg({ positive: pgObjects.positive }), prismaSql: PG_TABLES }],
    );
    const retype = branch(
      [base.change],
      [
        {
          definition: pg({ positive: pgObjects.positive }),
          prismaSql: 'ALTER TABLE "Invoice" DROP COLUMN "amount",\nADD COLUMN "amount" BIGINT;',
        },
      ],
    );
    const change = branch([base.change], [{ definition: pg({ positive: pgObjects.nonNegative }) }]);
    for (const deployed of [[base, ...change, ...retype]]) {
      await deploy(connection, deployed);
      await settle(connection, deployed, pg({ positive: pgObjects.nonNegative }));
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------- //

const SQLITE_TABLES = 'CREATE TABLE "User" ("id" TEXT PRIMARY KEY, "email" TEXT, "name" TEXT);';
const SQLITE_REBUILD = `PRAGMA defer_foreign_keys=ON;
CREATE TABLE "new_User" ("id" TEXT PRIMARY KEY, "email" TEXT, "name" TEXT, "age" INTEGER);
INSERT INTO "new_User" ("id", "email", "name") SELECT "id", "email", "name" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
PRAGMA defer_foreign_keys=OFF;`;

const sqlite = (indexes: Record<string, SqliteExpressionIndex>): SqliteDdlDefinition => ({
  namespace: 'app',
  tables: { User: { expressionIndexes: indexes } },
});
const emailUnique = { expression: 'lower("email")', unique: true };
const nameLower = { expression: 'lower("name")' };

describe('migration scenarios on SQLite', () => {
  const { branch, deploy, settle } = makeHarness(
    defineSqliteDdl as (d: SqliteDdlDefinition) => Handle<SqliteDdlDefinition>,
  );
  const open = () => {
    const database = new Database(':memory:');
    const connection: SqlConnection = {
      query: async <Row extends Record<string, unknown>>(sql: string) =>
        database.query(sql).all() as Row[],
      execute: async (sql: string) => {
        database.exec(sql);
      },
    };
    return { database, connection };
  };

  test('adds, changes and removes indexes in a line', async () => {
    const { connection } = open();
    const deployed = branch(
      [],
      [
        { definition: sqlite({ emailUnique }), prismaSql: SQLITE_TABLES },
        { definition: sqlite({ emailUnique, nameLower }) },
        { definition: sqlite({ emailUnique: { expression: 'lower("email")' }, nameLower }) },
        { definition: sqlite({ nameLower }) },
      ],
    );
    await deploy(connection, deployed);
    await settle(connection, deployed, sqlite({ nameLower }));
  });

  for (const order of ['A then B', 'B then A'] as const)
    test(`merges a branch that added an index with one Prisma rebuilt the table on, ${order}`, async () => {
      const { database, connection } = open();
      const [base] = branch(
        [],
        [{ definition: sqlite({ emailUnique }), prismaSql: SQLITE_TABLES }],
      );
      const addName = branch([base.change], [{ definition: sqlite({ emailUnique, nameLower }) }]);
      const rebuild = branch(
        [base.change],
        [{ definition: sqlite({ emailUnique }), prismaSql: SQLITE_REBUILD }],
      );
      const deployed =
        order === 'A then B' ? [base, ...addName, ...rebuild] : [base, ...rebuild, ...addName];
      await deploy(connection, deployed);
      await settle(connection, deployed, sqlite({ emailUnique, nameLower }));
      database.exec(`INSERT INTO "User" ("id", "email") VALUES ('1', 'a@b.c')`);
      expect(() =>
        database.exec(`INSERT INTO "User" ("id", "email") VALUES ('2', 'A@b.c')`),
      ).toThrow(/UNIQUE/);
    });

  test('writes an index again when the migration that added it was deleted before deploy', async () => {
    const { connection } = open();
    const [base, addName] = branch(
      [],
      [
        { definition: sqlite({ emailUnique }), prismaSql: SQLITE_TABLES },
        { definition: sqlite({ emailUnique, nameLower }) },
      ],
    );
    expect(addName.sql).toContain('ixddl_app_User$nameLower');
    await deploy(connection, [base]);
    await settle(connection, [base], sqlite({ emailUnique, nameLower }));
  });
});

// ---------------------------------------------------------------------------------------------- //

const MYSQL_TABLES =
  'CREATE TABLE `Invoice` (`id` VARCHAR(36) PRIMARY KEY, `amount` INT, `memo` VARCHAR(50), `email` VARCHAR(100));\n' +
  'CREATE TABLE `Audit` (`id` VARCHAR(36) PRIMARY KEY, `action` VARCHAR(20));';

const mysqlDef = (
  checks: Record<string, string>,
  indexes: Record<string, MysqlExpressionIndex> = {},
  audit?: Record<string, string>,
): MysqlDdlDefinition => ({
  namespace: 'app',
  tables: {
    Invoice: { checkConstraints: checks, expressionIndexes: indexes },
    ...(audit ? { Audit: { checkConstraints: audit } } : {}),
  },
});
const positive = '`amount` > 0';
const emailLowerMysql = { expression: '(lower(`email`))', unique: true };

describe('migration scenarios on MySQL', () => {
  const { branch, deploy, settle } = makeHarness(
    defineMysqlDdl as (d: MysqlDdlDefinition) => Handle<MysqlDdlDefinition>,
  );
  let server: Awaited<ReturnType<typeof createDB>>;
  let admin: mysql.Pool;
  const pools: mysql.Pool[] = [];
  let databases = 0;

  const freshDatabase = async (): Promise<SqlConnection> => {
    const name = `scenario_${databases++}`;
    await admin.query(`CREATE DATABASE \`${name}\``);
    const pool = mysql.createPool({
      host: '127.0.0.1',
      port: server.port,
      user: server.username,
      database: name,
      multipleStatements: true,
      connectionLimit: 2,
    });
    pools.push(pool);
    return {
      query: async <Row extends Record<string, unknown>>(sql: string) =>
        (await pool.query(sql))[0] as Row[],
      execute: async (sql: string) => {
        await pool.query(sql);
      },
    };
  };

  beforeAll(async () => {
    server = await createDB({ version: '8.4.11', downloadBinaryOnce: true, logLevel: 'ERROR' });
    admin = mysql.createPool({
      host: '127.0.0.1',
      port: server.port,
      user: server.username,
      connectionLimit: 1,
    });
  }, 120_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    await admin?.end();
    await server?.stop();
  });

  test('adds, changes and removes a check and a functional index in a line', async () => {
    const connection = await freshDatabase();
    const deployed = branch(
      [],
      [
        { definition: mysqlDef({ positive }), prismaSql: MYSQL_TABLES },
        { definition: mysqlDef({ positive }, { emailLower: emailLowerMysql }) },
        {
          definition: mysqlDef(
            { positive: '`amount` >= 0' },
            { emailLower: { expression: '(lower(`email`))' } },
          ),
        },
        { definition: mysqlDef({ positive: '`amount` >= 0' }) },
      ],
    );
    await deploy(connection, deployed);
    await settle(connection, deployed, mysqlDef({ positive: '`amount` >= 0' }));
  }, 60_000);

  for (const order of ['A then B', 'B then A'] as const)
    test(`merges two branches that each added an object, ${order}`, async () => {
      const connection = await freshDatabase();
      const [base] = branch([], [{ definition: mysqlDef({ positive }), prismaSql: MYSQL_TABLES }]);
      const a = branch(
        [base.change],
        [{ definition: mysqlDef({ positive }, { emailLower: emailLowerMysql }) }],
      );
      const b = branch(
        [base.change],
        [{ definition: mysqlDef({ positive, memo: "`memo` <> ''" }) }],
      );
      const deployed = order === 'A then B' ? [base, ...a, ...b] : [base, ...b, ...a];
      await deploy(connection, deployed);
      await settle(
        connection,
        deployed,
        mysqlDef({ positive, memo: "`memo` <> ''" }, { emailLower: emailLowerMysql }),
      );
    }, 60_000);

  test('drops a table Prisma drops, with its objects removed from the definition', async () => {
    const connection = await freshDatabase();
    const deployed = branch(
      [],
      [
        {
          definition: mysqlDef({ positive }, {}, { known: "`action` <> ''" }),
          prismaSql: MYSQL_TABLES,
        },
        { definition: mysqlDef({ positive }), prismaSql: 'DROP TABLE `Audit`;' },
      ],
    );
    await deploy(connection, deployed);
    await settle(connection, deployed, mysqlDef({ positive }));
  }, 60_000);
  test('keeps its objects across a column Prisma retypes with MODIFY', async () => {
    const connection = await freshDatabase();
    const deployed = branch(
      [],
      [
        {
          definition: mysqlDef({ positive }, { emailLower: emailLowerMysql }),
          prismaSql: MYSQL_TABLES,
        },
        {
          definition: mysqlDef({ positive }, { emailLower: emailLowerMysql }),
          prismaSql:
            'ALTER TABLE `Invoice` MODIFY `amount` BIGINT NULL, MODIFY `email` VARCHAR(191) NULL;',
        },
      ],
    );
    await deploy(connection, deployed);
    await settle(connection, deployed, mysqlDef({ positive }, { emailLower: emailLowerMysql }));
  }, 60_000);

  test('writes an object again when the migration that added it was deleted before deploy', async () => {
    const connection = await freshDatabase();
    const [base] = branch(
      [],
      [
        { definition: mysqlDef({ positive }), prismaSql: MYSQL_TABLES },
        { definition: mysqlDef({ positive }, { emailLower: emailLowerMysql }) },
      ],
    );
    await deploy(connection, [base]);
    await settle(connection, [base], mysqlDef({ positive }, { emailLower: emailLowerMysql }));
  }, 60_000);
});
