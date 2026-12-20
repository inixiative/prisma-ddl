import { parseOwnedMarker } from '../reconcile';
import type { DdlDiagnostic, SqlConnection, VerifyResult } from '../types';
import {
  fetchMysqlCatalog,
  makeMysqlLookup,
  matchesMysqlCheck,
  mysqlIndexDrift,
  orphanedMysqlObjects,
} from './inspect';
import type { NormalizedMysqlSpec } from './normalize';

export const verifyMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<VerifyResult> => {
  const catalog = await fetchMysqlCatalog(connection, spec);
  const lookup = makeMysqlLookup(catalog, spec);
  const diagnostics: DdlDiagnostic[] = [];

  for (const check of spec.checks) {
    const { row, heldBy } = lookup.check(check);
    if (heldBy === 'unowned') {
      diagnostics.push({
        code: 'unmanagedConflict',
        kind: 'check',
        name: check.objectName,
        table: check.table,
        message: `Check constraint '${check.objectName}': a check this namespace does not own has that name`,
      });
      continue;
    }
    if (!row) {
      diagnostics.push({
        code: 'missing',
        kind: 'check',
        name: check.objectName,
        table: check.table,
        message: `Check constraint '${check.objectName}' is missing on '${check.table}'`,
      });
      continue;
    }
    if (!row.enforced) {
      diagnostics.push({
        code: 'notEnforced',
        kind: 'check',
        name: check.objectName,
        table: check.table,
        message: `Check constraint '${check.objectName}' is NOT ENFORCED on '${check.table}'`,
      });
    }
    if (!matchesMysqlCheck(row, check)) {
      diagnostics.push({
        code: 'catalogDrift',
        kind: 'check',
        name: check.objectName,
        table: check.table,
        message: `Check constraint '${check.objectName}' differs from declaration`,
      });
    }
  }

  for (const idx of spec.expressionIndexes) {
    const row = lookup.index(idx);
    if (!row) {
      diagnostics.push({
        code: 'missing',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' is missing on '${idx.table}'`,
      });
      continue;
    }
    const marker = parseOwnedMarker(row.name, row.comment, spec.namespace, 'expressionIndex');
    if (!marker) {
      diagnostics.push({
        code: 'unmanagedConflict',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' exists without matching prisma-ddl marker`,
      });
      continue;
    }
    if (!row.hasExpressions) {
      diagnostics.push({
        code: 'plainColumnIndex',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Index '${idx.objectName}' has no functional expression in MySQL`,
      });
      continue;
    }
    const drift = mysqlIndexDrift(marker, row, idx);
    if (drift) {
      diagnostics.push({
        code: drift,
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message:
          drift === 'specDrift'
            ? `Expression index '${idx.objectName}' spec differs from database`
            : `Expression index '${idx.objectName}' was modified out of band`,
      });
    }
  }

  const orphaned = orphanedMysqlObjects(catalog, spec);
  for (const c of orphaned.checks) {
    diagnostics.push({
      code: 'orphan',
      kind: 'check',
      name: c.name,
      table: c.tableName,
      message: `Owned check constraint '${c.name}' on '${c.tableName}' is no longer declared`,
    });
  }
  for (const idx of orphaned.indexes) {
    diagnostics.push({
      code: 'orphan',
      kind: 'expressionIndex',
      name: idx.name,
      table: idx.tableName,
      message: `Owned expression index '${idx.name}' on '${idx.tableName}' is no longer declared`,
    });
  }
  return { ok: diagnostics.length === 0, diagnostics };
};
