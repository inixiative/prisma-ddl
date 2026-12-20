import { managedPrefix } from '../naming';
import { parseOwnedMarker } from '../reconcile';
import type { DdlDiagnostic, SqlConnection, VerifyResult } from '../types';
import { declaredMysqlObjects, fetchMysqlCatalog, indexMysqlCatalog } from './inspect';
import type { NormalizedMysqlSpec } from './normalize';
import { normalizeMysqlClause } from './render';
import { compareMysqlTrigger, isOwnedMysqlTrigger, matchesMysqlIndexKeyParts } from './sync';

export const verifyMysqlDdl = async (
  connection: SqlConnection,
  spec: NormalizedMysqlSpec,
): Promise<VerifyResult> => {
  const prefix = managedPrefix(spec.namespace);
  const catalog = await fetchMysqlCatalog(connection, {
    explicitSchema: spec.schema,
    needsChecks: spec.checks.length > 0,
    needsExpressionIndexes: spec.expressionIndexes.length > 0,
  });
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
        code: 'not_enforced',
        kind: 'check',
        name: check.objectName,
        table: check.table,
        message: `Check constraint '${check.objectName}' is NOT ENFORCED on '${check.table}'`,
      });
    }
    if (normalizeMysqlClause(row.clause) !== normalizeMysqlClause(check.expression)) {
      diagnostics.push({
        code: 'catalog_drift',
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
    if (!row.hasExpressions) {
      diagnostics.push({
        code: 'plain_column_index',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Index '${idx.objectName}' has no functional expression in MySQL`,
      });
    }
    const marker = parseOwnedMarker(row.name, row.comment, spec.namespace, 'expressionIndex');
    if (!marker) {
      diagnostics.push({
        code: 'unmanaged_conflict',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' exists without matching prisma-ddl marker`,
      });
      continue;
    }
    if (marker.specDigest !== idx.specDigest || row.isUnique !== idx.unique) {
      diagnostics.push({
        code: 'spec_drift',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' spec differs from database`,
      });
    } else if (!matchesMysqlIndexKeyParts(row, idx)) {
      diagnostics.push({
        code: 'catalog_drift',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' key parts were modified out of band`,
      });
    }
  }

  for (const imm of spec.immutables) {
    for (const op of ['update', 'delete'] as const) {
      const triggerName = op === 'update' ? imm.updateTriggerName : imm.deleteTriggerName;
      const row = indexed.triggers.get(triggerName);
      if (!row) {
        diagnostics.push({
          code: 'missing',
          kind: 'immutable',
          name: triggerName,
          table: imm.table,
          message: `Immutable trigger '${triggerName}' is missing on '${imm.table}'`,
        });
        continue;
      }
      const triggerMatch = compareMysqlTrigger(row, spec.namespace, imm, op);
      if (!triggerMatch.tableMatches || !triggerMatch.owned) {
        diagnostics.push({
          code: 'unmanaged_conflict',
          kind: 'immutable',
          name: triggerName,
          table: imm.table,
          message: `Trigger '${triggerName}' exists on '${row.tableName}' without matching prisma-ddl ownership`,
        });
      } else if (!triggerMatch.matches) {
        diagnostics.push({
          code: 'catalog_drift',
          kind: 'immutable',
          name: triggerName,
          table: imm.table,
          message: `Immutable trigger '${triggerName}' definition differs from declaration`,
        });
      }
    }
  }

  const declared = declaredMysqlObjects(spec);
  for (const c of catalog.checks) {
    if (c.name.startsWith(prefix) && !declared.checks.has(c.tableName, c.name)) {
      diagnostics.push({
        code: 'orphan',
        kind: 'check',
        name: c.name,
        table: c.tableName,
        message: `Owned check constraint '${c.name}' on '${c.tableName}' is no longer declared`,
      });
    }
  }
  for (const idx of catalog.indexes) {
    if (
      parseOwnedMarker(idx.name, idx.comment, spec.namespace, 'expressionIndex') &&
      !declared.indexes.has(idx.tableName, idx.name)
    ) {
      diagnostics.push({
        code: 'orphan',
        kind: 'expressionIndex',
        name: idx.name,
        table: idx.tableName,
        message: `Owned expression index '${idx.name}' on '${idx.tableName}' is no longer declared`,
      });
    }
  }
  for (const trg of catalog.triggers) {
    if (isOwnedMysqlTrigger(trg, spec.namespace) && !declared.triggers.has(trg.name)) {
      diagnostics.push({
        code: 'orphan',
        kind: 'immutable',
        name: trg.name,
        table: trg.tableName,
        message: `Owned immutable trigger '${trg.name}' on '${trg.tableName}' is no longer declared`,
      });
    }
  }

  return { ok: diagnostics.length === 0, diagnostics };
};
