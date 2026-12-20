import { parseOwnedMarker } from '../reconcile';
import type { DdlDiagnostic, SqlConnection, VerifyResult } from '../types';
import {
  fetchMysqlCatalog,
  indexMysqlCatalog,
  matchesMysqlIndexKeyParts,
  undeclaredMysqlObjects,
} from './inspect';
import type { NormalizedMysqlSpec } from './normalize';
import { normalizeMysqlClause } from './render';

export const verifyMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<VerifyResult> => {
  const catalog = await fetchMysqlCatalog(connection, spec);
  const indexed = indexMysqlCatalog(catalog);
  const diagnostics: DdlDiagnostic[] = [];

  for (const check of spec.checks) {
    const row = indexed.checks.entry(check.table, check.objectName);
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
    if (normalizeMysqlClause(row.clause) !== normalizeMysqlClause(check.expression)) {
      diagnostics.push({
        code: 'catalogDrift',
        kind: 'check',
        name: check.objectName,
        table: check.table,
        message: `Check constraint '${check.objectName}' clause differs from declaration`,
      });
    }
  }

  for (const idx of spec.expressionIndexes) {
    const row = indexed.indexes.entry(idx.table, idx.objectName);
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
    if (marker.specDigest !== idx.specDigest || row.isUnique !== idx.unique) {
      diagnostics.push({
        code: 'specDrift',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' spec differs from database`,
      });
    } else if (!matchesMysqlIndexKeyParts(row, idx)) {
      diagnostics.push({
        code: 'catalogDrift',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' key parts were modified out of band`,
      });
    }
  }

  const undeclared = undeclaredMysqlObjects(catalog, spec);
  for (const c of undeclared.checks) {
    diagnostics.push({
      code: 'orphan',
      kind: 'check',
      name: c.name,
      table: c.tableName,
      message: `Owned check constraint '${c.name}' on '${c.tableName}' is no longer declared`,
    });
  }
  for (const idx of undeclared.indexes) {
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
