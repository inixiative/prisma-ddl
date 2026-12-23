import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mysqlConnectionOptions } from '../src/cli/mysqlConnectionOptions';

const URL_BASE = 'mysql://user:p%40ss@db.example.com:3306/app';
const SERVER = {
  host: 'db.example.com',
  port: 3306,
  user: 'user',
  password: 'p@ss',
  database: 'app',
};

describe('mysqlConnectionOptions', () => {
  let root: string;
  const optionsOf = (query: string) => mysqlConnectionOptions(`${URL_BASE}${query}`, root);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'prisma-ddl-mysql-options-'));
    writeFileSync(join(root, 'ca.pem'), 'the certificate');
    writeFileSync(join(root, 'client.p12'), 'the identity');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test('a URL without options connects without TLS', () => {
    expect(optionsOf('')).toEqual(SERVER);
    expect(mysqlConnectionOptions('mysql://root@localhost/app', root)).toEqual({
      host: 'localhost',
      port: 3306,
      user: 'root',
      password: '',
      database: 'app',
    });
    expect(mysqlConnectionOptions('mysql://root@[::1]:3307/app', root)).toMatchObject({
      host: '::1',
      port: 3307,
    });
  });

  test('ignores the options Prisma ignores, some of which mysql2 throws on', () => {
    for (const query of ['?ssl=true', '?ssl=require', '?charset=UTF-8', '?sslmode=require'])
      expect(optionsOf(query)).toEqual(SERVER);
  });

  test('decodes the user and password as Prisma does, a stray % included, and not the database', () => {
    const { user, password, database } = mysqlConnectionOptions(
      'mysql://a%3Ab:x%zz%40%@localhost/my%2Ddb',
      root,
    );
    expect({ user, password, database }).toEqual({
      user: 'a:b',
      password: 'x%zz@%',
      database: 'my%2Ddb',
    });
    expect(mysqlConnectionOptions('mysql://u:%ff@localhost/app', root).password).toBe('%ff');
  });

  test('sslaccept turns TLS on, and only strict checks the certificate and host name', () => {
    expect(optionsOf('?sslaccept=accept_invalid_certs')).toEqual({
      ...SERVER,
      ssl: { rejectUnauthorized: false, verifyIdentity: false },
    });
    expect(optionsOf('?sslaccept=strict')).toEqual({
      ...SERVER,
      ssl: { rejectUnauthorized: true, verifyIdentity: true },
    });
  });

  test('reads certificate files from where Prisma does, and trusts a CA beside the public ones', () => {
    const { ssl } = optionsOf(
      '?sslaccept=strict&sslcert=ca.pem&sslidentity=./client.p12&sslpassword=secret',
    );
    expect(ssl?.ca?.at(-1)?.toString()).toBe('the certificate');
    expect(ssl?.ca?.length).toBeGreaterThan(1);
    expect(ssl?.pfx?.toString()).toBe('the identity');
    expect(ssl?.passphrase).toBe('secret');
    expect(() => optionsOf('?sslcert=missing.pem')).toThrow('ENOENT');
  });

  test('maps the socket and connect timeout, and drops the options of Prisma’s own pool', () => {
    expect(
      optionsOf('?socket=(/tmp/mysql.sock)&connect_timeout=30&connection_limit=5&pool_timeout=0'),
    ).toEqual({ ...SERVER, socketPath: '/tmp/mysql.sock', connectTimeout: 30_000 });
    expect(optionsOf('?connect_timeout=0').connectTimeout).toBe(0);
  });
});
