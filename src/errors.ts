export type DdlErrorCode =
  | 'invalidDefinition'
  | 'unsupportedDialectFeature'
  | 'plainColumnIndex'
  | 'unmanagedConflict'
  | 'managedDrift'
  | 'verificationFailed';

const DDL_ERROR_BRAND = Symbol.for('@inixiative/prisma-ddl/DdlError@1');

export class DdlError extends Error {
  readonly code: DdlErrorCode;
  readonly [DDL_ERROR_BRAND] = true;

  constructor(code: DdlErrorCode, message: string) {
    super(message);
    this.name = 'DdlError';
    this.code = code;
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<symbol, unknown>)[DDL_ERROR_BRAND] === true
    );
  }
}
