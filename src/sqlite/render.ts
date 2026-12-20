import { quoteDouble } from '../naming';
import type { NormalizedSqliteExpressionIndex } from './normalize';

export const renderSqliteExpressionIndexCreateSql = (
  idx: NormalizedSqliteExpressionIndex,
): string => {
  const uniquePart = idx.unique ? 'UNIQUE ' : '';
  const wherePart = idx.where ? ` WHERE (${idx.where})` : '';
  return `CREATE ${uniquePart}INDEX ${quoteDouble(idx.objectName)} ON ${quoteDouble(idx.table)} ((${idx.expression}))${wherePart};`;
};

export const renderSqliteIndexDropSql = (name: string): string =>
  `DROP INDEX IF EXISTS ${quoteDouble(name)};`;
