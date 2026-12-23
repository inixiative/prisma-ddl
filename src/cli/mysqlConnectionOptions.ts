import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootCertificates } from 'node:tls';

export type MysqlConnectionOptions = {
  readonly uri: string;
  readonly socketPath?: string;
  readonly connectTimeout?: number;
  readonly ssl?: {
    readonly rejectUnauthorized: boolean;
    readonly verifyIdentity: boolean;
    readonly ca?: readonly (string | Buffer)[];
    readonly pfx?: Buffer;
    readonly passphrase?: string;
  };
};

/** Prisma's options for the engine's own pool and statements, which one short connection has no use for. */
const ENGINE_ONLY_OPTIONS = [
  'connection_limit',
  'pool_timeout',
  'socket_timeout',
  'prefer_socket',
  'statement_cache_size',
  'max_connection_lifetime',
  'max_idle_connection_lifetime',
];

/**
 * The options in Prisma's MySQL URL, as `mysql2` takes them. `mysql2` ignores the names it does not
 * know, so `sslaccept` left in the URL would connect without TLS. Any TLS option turns TLS on, and
 * only `sslaccept=strict` checks the server's certificate and host name, as in Prisma.
 */
export const mysqlConnectionOptions = (
  databaseUrl: string,
  databaseUrlRoot: string,
): MysqlConnectionOptions => {
  const url = new URL(databaseUrl);
  const take = (name: string): string | undefined => {
    const value = url.searchParams.getAll(name).at(-1);
    url.searchParams.delete(name);
    return value;
  };
  for (const name of ENGINE_ONLY_OPTIONS) take(name);
  const accept = take('sslaccept');
  const certificate = take('sslcert');
  const identity = take('sslidentity');
  const passphrase = take('sslpassword');
  const socket = take('socket');
  const connectTimeout = take('connect_timeout');

  const usesTls = [accept, certificate, identity, passphrase].some((value) => value !== undefined);
  const strict = accept === 'strict';
  const fileAt = (path: string): Buffer => readFileSync(resolve(databaseUrlRoot, path));

  return {
    uri: url.toString(),
    ...(socket ? { socketPath: socket.replace(/[()]/g, '') } : {}),
    ...(connectTimeout ? { connectTimeout: Number(connectTimeout) * 1000 } : {}),
    ...(usesTls
      ? {
          ssl: {
            rejectUnauthorized: strict,
            verifyIdentity: strict,
            ...(certificate ? { ca: [...rootCertificates, fileAt(certificate)] } : {}),
            ...(identity ? { pfx: fileAt(identity) } : {}),
            ...(passphrase !== undefined ? { passphrase } : {}),
          },
        }
      : {}),
  };
};
