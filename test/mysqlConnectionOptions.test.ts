import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mysqlConnectionOptions } from '../src/cli/mysqlConnectionOptions';

const URL_BASE = 'mysql://user:p%40ss@db.example.com:3306/app';

describe('mysqlConnectionOptions', () => {
  let root: string;
  const optionsOf = (query: string) => mysqlConnectionOptions(`${URL_BASE}${query}`, root);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'prisma-ddl-mysql-options-'));
    writeFileSync(join(root, 'ca.pem'), 'the certificate');
    writeFileSync(join(root, 'client.p12'), 'the identity');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test('a URL without Prisma options is passed as it is, without TLS', () => {
    expect(optionsOf('')).toEqual({ uri: URL_BASE });
    expect(optionsOf('?charset=utf8mb4')).toEqual({ uri: `${URL_BASE}?charset=utf8mb4` });
  });

  test('sslaccept turns TLS on, and only strict checks the certificate and host name', () => {
    expect(optionsOf('?sslaccept=accept_invalid_certs')).toEqual({
      uri: URL_BASE,
      ssl: { rejectUnauthorized: false, verifyIdentity: false },
    });
    expect(optionsOf('?sslaccept=strict')).toEqual({
      uri: URL_BASE,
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
    ).toEqual({ uri: URL_BASE, socketPath: '/tmp/mysql.sock', connectTimeout: 30_000 });
    expect(optionsOf('?connect_timeout=0').connectTimeout).toBe(0);
  });
});
