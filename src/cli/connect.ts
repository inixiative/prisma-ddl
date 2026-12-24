import { isAbsolute, resolve } from 'node:path';
import type { DdlDialect, SqlConnection } from '../types';
import { CliError } from './cliError';
import { databaseUrlOf } from './databaseUrlOf';
import { type MysqlConnectionOptions, mysqlConnectionOptions } from './mysqlConnectionOptions';
import type { PrismaProject } from './project';

type OpenConnection = { readonly connection: SqlConnection; close(): Promise<void> };

const driverOf = <Driver>(
  project: PrismaProject,
  name: string,
  dialect: DdlDialect,
  missing = `prisma-ddl connects to ${dialect} with \`${name.split('/')[0]}\`, which your project does not have. Add it to your dependencies.`,
): Driver => {
  try {
    return project.requireFromProject(name) as Driver;
  } catch {
    throw new CliError(missing);
  }
};

const NO_SQLITE_DRIVER =
  'prisma-ddl reads SQLite with bun:sqlite under Bun, node:sqlite on Node 22.13 or later, or `better-sqlite3`, and found none here. Run it under Bun, upgrade Node, or add better-sqlite3 to your dependencies.';

type PgClient = {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
  on(event: 'error', listener: () => void): void;
};

const openPostgres = async (project: PrismaProject, url: string): Promise<OpenConnection> => {
  const { Client } = driverOf<{ Client: new (config: { connectionString: string }) => PgClient }>(
    project,
    'pg',
    'postgresql',
  );
  const client = new Client({ connectionString: url });
  // why: pg emits 'error' on a dropped socket besides rejecting the query; unheard, it crashes the process
  client.on('error', () => {});
  await client.connect();
  return {
    connection: {
      query: async <Row extends Record<string, unknown>>(sql: string) =>
        (await client.query(sql)).rows as Row[],
      execute: async (sql: string) => {
        await client.query(sql);
      },
    },
    close: () => client.end(),
  };
};

type MysqlConnection = {
  query(sql: string): Promise<[unknown, unknown]>;
  end(): Promise<void>;
};

const openMysql = async (project: PrismaProject, url: string): Promise<OpenConnection> => {
  const { createConnection } = driverOf<{
    createConnection(config: MysqlConnectionOptions): Promise<MysqlConnection>;
  }>(project, 'mysql2/promise', 'mysql');
  const client = await createConnection(mysqlConnectionOptions(url, project.databaseUrlRoot));
  return {
    connection: {
      query: async <Row extends Record<string, unknown>>(sql: string) =>
        (await client.query(sql))[0] as Row[],
      execute: async (sql: string) => {
        await client.query(sql);
      },
    },
    close: () => client.end(),
  };
};

/** Prisma's `file:` URL, a relative path read from where Prisma reads it. */
export const sqliteFilePath = (project: PrismaProject, url: string): string => {
  const path = decodeURIComponent(url.replace(/^file:/, '').replace(/\?.*$/, ''));
  return isAbsolute(path) ? path : resolve(project.databaseUrlRoot, path);
};

type SqliteDatabase = {
  prepare(sql: string): { all(): unknown[] };
  exec(sql: string): void;
  close(): void;
};

const importRuntimeModule = (name: string): Promise<Record<string, unknown>> => import(name);

const openSqliteDatabase = async (
  project: PrismaProject,
  path: string,
): Promise<SqliteDatabase> => {
  if (process.versions.bun) {
    const { Database } = (await importRuntimeModule('bun:sqlite')) as {
      Database: new (path: string) => SqliteDatabase;
    };
    return new Database(path);
  }
  const nodeSqlite = await importRuntimeModule('node:sqlite').catch(() => undefined);
  if (nodeSqlite) {
    const { DatabaseSync } = nodeSqlite as { DatabaseSync: new (path: string) => SqliteDatabase };
    return new DatabaseSync(path);
  }
  const BetterSqlite = driverOf<new (path: string) => SqliteDatabase>(
    project,
    'better-sqlite3',
    'sqlite',
    NO_SQLITE_DRIVER,
  );
  return new BetterSqlite(path);
};

const openSqlite = async (project: PrismaProject, url: string): Promise<OpenConnection> => {
  const database = await openSqliteDatabase(project, sqliteFilePath(project, url));
  return {
    connection: {
      query: async <Row extends Record<string, unknown>>(sql: string) =>
        database.prepare(sql).all() as Row[],
      execute: async (sql: string) => {
        database.exec(sql);
      },
    },
    close: async () => database.close(),
  };
};

const OPENERS: Record<
  DdlDialect,
  (project: PrismaProject, url: string) => Promise<OpenConnection>
> = { postgresql: openPostgres, mysql: openMysql, sqlite: openSqlite };

/** Open the project's database with its own driver, run `work`, and close it. */
export const withConnection = async <T>(
  project: PrismaProject,
  dialect: DdlDialect,
  work: (connection: SqlConnection) => Promise<T>,
  url: string = databaseUrlOf(project),
): Promise<T> => {
  const open = await OPENERS[dialect](project, url);
  try {
    return await work(open.connection);
  } finally {
    await open.close();
  }
};

/** The driver's error for a database that does not exist yet (PostgreSQL 3D000, MySQL 1049). */
export const isMissingDatabaseError = (error: unknown): boolean => {
  const { code, errno } = (error ?? {}) as { code?: unknown; errno?: unknown };
  return code === '3D000' || code === 'ER_BAD_DB_ERROR' || errno === 1049;
};
