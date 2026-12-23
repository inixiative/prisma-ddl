import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootCertificates } from 'node:tls';

export type MysqlConnectionOptions = {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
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

/** A user, password or host as Prisma decodes it: a `%` with no two hex digits after it stands for itself. Prisma does not decode the database name. */
const decodeUrlPart = (part: string): string => {
  try {
    return decodeURIComponent(part.replace(/%(?![0-9a-f]{2})/gi, '%25'));
  } catch {
    return part;
  }
};

/**
 * The connection Prisma's MySQL URL describes, as `mysql2` takes it. `mysql2` reads a URL its own
 * way: it would connect without TLS for `sslaccept`, and throws on some options Prisma ignores.
 * Any TLS option turns TLS on, and only `sslaccept=strict` checks the server's certificate and host
 * name, as in Prisma.
 */
export const mysqlConnectionOptions = (
  databaseUrl: string,
  databaseUrlRoot: string,
): MysqlConnectionOptions => {
  const url = new URL(databaseUrl);
  const optionOf = (name: string): string | undefined => url.searchParams.getAll(name).at(-1);
  const accept = optionOf('sslaccept');
  const certificate = optionOf('sslcert');
  const identity = optionOf('sslidentity');
  const passphrase = optionOf('sslpassword');
  const socket = optionOf('socket');
  const connectTimeout = optionOf('connect_timeout');

  const usesTls = [accept, certificate, identity, passphrase].some((value) => value !== undefined);
  const strict = accept === 'strict';
  const fileAt = (path: string): Buffer => readFileSync(resolve(databaseUrlRoot, path));

  return {
    host: decodeUrlPart(url.hostname.replace(/^\[|\]$/g, '')),
    port: Number(url.port || 3306),
    user: decodeUrlPart(url.username),
    password: decodeUrlPart(url.password),
    database: url.pathname.slice(1),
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
