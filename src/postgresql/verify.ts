import { parseOwnedMarker } from '../reconcile';
import type { DdlDiagnostic, DdlObjectKind, SqlConnection, VerifyResult } from '../types';
import { declaredPostgresObjects, fetchPostgresCatalog, indexPostgresCatalog } from './inspect';
import type { NormalizedPostgresSpec } from './normalize';
import { postgresCatalogDigest } from './render';

const verifyOwnedPostgresObject = (params: {
  readonly diagnostics: DdlDiagnostic[];
  readonly label: string;
  readonly kind: DdlObjectKind;
  readonly name: string;
  readonly table: string;
  readonly namespace: string;
  readonly expectedSpecDigest: string;
  readonly row: { readonly comment: string | null; readonly definition: string } | undefined;
  readonly extraChecks?: () => void;
}): void => {
  const { diagnostics, label, kind, name, table, namespace, expectedSpecDigest, row } = params;
  if (!row) {
    diagnostics.push({
      code: 'missing',
      kind,
      name,
      table,
      message: `${label} '${name}' is missing on '${table}'`,
    });
    return;
  }
  const marker = parseOwnedMarker(name, row.comment, namespace, kind);
  if (!marker) {
    diagnostics.push({
      code: 'unmanagedConflict',
      kind,
      name,
      table,
      message: `${label} '${name}' exists without matching prisma-ddl marker`,
    });
    return;
  }
  params.extraChecks?.();
  if (marker.specDigest !== expectedSpecDigest) {
    diagnostics.push({
      code: 'specDrift',
      kind,
      name,
      table,
      message: `${label} '${name}' spec digest differs from database`,
    });
  } else if (marker.catalogDigest !== postgresCatalogDigest(row.definition)) {
    diagnostics.push({
      code: 'catalogDrift',
      kind,
      name,
      table,
      message: `${label} '${name}' catalog definition was modified out of band`,
    });
  }
};

export const verifyPostgresDdl = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
): Promise<VerifyResult> => {
  const catalog = await fetchPostgresCatalog(connection, spec.schema);
  const indexed = indexPostgresCatalog(catalog);
  const diagnostics: DdlDiagnostic[] = [];

  for (const ext of spec.extensions) {
    if (!catalog.extensions.has(ext)) {
      diagnostics.push({
        code: 'missing',
        kind: 'extension',
        name: ext,
        message: `Extension '${ext}' is not installed`,
      });
    }
  }

  for (const check of spec.checks) {
    const row = indexed.constraints.entry(check.table, check.objectName);
    verifyOwnedPostgresObject({
      diagnostics,
      label: 'Check constraint',
      kind: 'check',
      name: check.objectName,
      table: check.table,
      namespace: spec.namespace,
      expectedSpecDigest: check.specDigest,
      row,
      extraChecks: () => {
        if (row && !row.validated) {
          diagnostics.push({
            code: 'unvalidated',
            kind: 'check',
            name: check.objectName,
            table: check.table,
            message: `Check constraint '${check.objectName}' is NOT VALID on '${check.table}'`,
          });
        }
      },
    });
  }

  for (const idx of spec.expressionIndexes) {
    const row = indexed.indexes.get(idx.objectName);
    if (row && row.tableName !== idx.table) {
      diagnostics.push({
        code: 'unmanagedConflict',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Index '${idx.objectName}' exists on different table '${row.tableName}'`,
      });
      continue;
    }
    if (row && !row.isValid && row.comment === null) {
      diagnostics.push({
        code: 'invalidIndex',
        kind: 'expressionIndex',
        name: idx.objectName,
        table: idx.table,
        message: `Expression index '${idx.objectName}' is INVALID: its concurrent build was interrupted`,
      });
      continue;
    }
    verifyOwnedPostgresObject({
      diagnostics,
      label: 'Expression index',
      kind: 'expressionIndex',
      name: idx.objectName,
      table: idx.table,
      namespace: spec.namespace,
      expectedSpecDigest: idx.specDigest,
      row,
      extraChecks: () => {
        if (row && !row.isValid) {
          diagnostics.push({
            code: 'invalidIndex',
            kind: 'expressionIndex',
            name: idx.objectName,
            table: idx.table,
            message: `Expression index '${idx.objectName}' is INVALID (indisvalid = false)`,
          });
        }
        if (row && !row.hasExpressions) {
          diagnostics.push({
            code: 'plainColumnIndex',
            kind: 'expressionIndex',
            name: idx.objectName,
            table: idx.table,
            message: `Index '${idx.objectName}' has no expressions (pg_index.indexprs IS NULL)`,
          });
        }
      },
    });
  }

  for (const excl of spec.exclusions) {
    const row = indexed.constraints.entry(excl.table, excl.objectName);
    verifyOwnedPostgresObject({
      diagnostics,
      label: 'Exclusion constraint',
      kind: 'exclusion',
      name: excl.objectName,
      table: excl.table,
      namespace: spec.namespace,
      expectedSpecDigest: excl.specDigest,
      row,
    });
  }

  const declared = declaredPostgresObjects(spec);
  for (const c of catalog.constraints) {
    const kind = c.constraintType === 'exclusion' ? 'exclusion' : 'check';
    if (!parseOwnedMarker(c.name, c.comment, spec.namespace, kind)) continue;
    if (!declared.constraints.has(c.tableName, c.name)) {
      diagnostics.push({
        code: 'orphan',
        kind,
        name: c.name,
        table: c.tableName,
        message: `Owned constraint '${c.name}' on '${c.tableName}' is no longer declared`,
      });
    }
  }
  for (const idx of catalog.indexes) {
    if (!parseOwnedMarker(idx.name, idx.comment, spec.namespace, 'expressionIndex')) continue;
    if (!declared.indexes.has(idx.name)) {
      diagnostics.push({
        code: 'orphan',
        kind: 'expressionIndex',
        name: idx.name,
        table: idx.tableName,
        message: `Owned expression index '${idx.name}' on '${idx.tableName}' is no longer declared`,
      });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
};
