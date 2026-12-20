import { quoteDouble, quoteSqlLiteral } from '../naming';
import type { NormalizedSqliteExpressionIndex, NormalizedSqliteImmutable } from './normalize';

export const renderSqliteExpressionIndexCreateSql = (
  idx: NormalizedSqliteExpressionIndex,
): string => {
  const uniquePart = idx.unique ? 'UNIQUE ' : '';
  const wherePart = idx.where ? ` WHERE (${idx.where})` : '';
  return `CREATE ${uniquePart}INDEX ${quoteDouble(idx.objectName)} ON ${quoteDouble(idx.table)} ((${idx.expression}))${wherePart};`;
};

export const renderSqliteIndexDropSql = (name: string): string =>
  `DROP INDEX IF EXISTS ${quoteDouble(name)};`;

export const renderSqliteImmutableTriggerSql = (
  imm: NormalizedSqliteImmutable,
  op: 'update' | 'delete',
): string => {
  const name = op === 'update' ? imm.updateTriggerName : imm.deleteTriggerName;
  const event = op.toUpperCase();
  const msg = quoteSqlLiteral(`Table "${imm.table}" is immutable (${event} blocked)`);
  return `CREATE TRIGGER ${quoteDouble(name)} BEFORE ${event} ON ${quoteDouble(imm.table)} BEGIN SELECT RAISE(ABORT, ${msg}); END;`;
};

export const renderSqliteTriggerDropSql = (name: string): string =>
  `DROP TRIGGER IF EXISTS ${quoteDouble(name)};`;
