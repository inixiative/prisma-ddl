import { parseOwnedMarker } from '../reconcile';
import type {
  DdlDiagnostic,
  DdlObjectKind,
  NameHolder,
  SqlConnection,
  VerifyResult,
} from '../types';
import {
  fetchPostgresCatalog,
  makePostgresLookup,
  orphanedPostgresObjects,
  postgresDrift,
} from './inspect';
import type { NormalizedPostgresSpec } from './normalize';

const verifyOwnedPostgresObject = (params: {
  readonly diagnostics: DdlDiagnostic[];
  readonly label: string;
  readonly kind: DdlObjectKind;
  readonly name: string;
  readonly table: string;
  readonly namespace: string;
  readonly item: { readonly specDigest: string };
  readonly heldBy: NameHolder | undefined;
  readonly row: { readonly comment: string | null; readonly definition: string } | undefined;
  readonly extraChecks?: () => void;
}): void => {
  const { diagnostics, label, kind, name, table, namespace, row } = params;
  if (params.heldBy === 'unowned') {
    diagnostics.push({
      code: 'unmanagedConflict',
      kind,
      name,
      table,
      message: `${label} '${name}': an index this namespace does not own has that name`,
    });
    return;
  }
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
  const drift = postgresDrift(marker, row, params.item);
  if (drift) {
    diagnostics.push({
      code: drift,
      kind,
      name,
      table,
      message:
        drift === 'specDrift'
          ? `${label} '${name}' spec digest differs from database`
          : `${label} '${name}' catalog definition was modified out of band`,
    });
  }
};

export const verifyPostgresDdl = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
): Promise<VerifyResult> => {
  const catalog = await fetchPostgresCatalog(connection, spec.schema);
  const lookup = makePostgresLookup(catalog, spec);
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
    const { row, heldBy } = lookup.constraint(check);
    verifyOwnedPostgresObject({
      diagnostics,
      label: 'Check constraint',
      kind: 'check',
      name: check.objectName,
      table: check.table,
      namespace: spec.namespace,
      item: check,
      heldBy,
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
    const { row, heldBy } = lookup.index(idx);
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
      item: idx,
      heldBy,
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
    const { row, heldBy } = lookup.constraint(excl);
    verifyOwnedPostgresObject({
      diagnostics,
      label: 'Exclusion constraint',
      kind: 'exclusion',
      name: excl.objectName,
      table: excl.table,
      namespace: spec.namespace,
      item: excl,
      heldBy,
      row,
    });
  }

  const orphaned = orphanedPostgresObjects(catalog, spec);
  for (const c of orphaned.constraints) {
    diagnostics.push({
      code: 'orphan',
      kind: c.constraintType,
      name: c.name,
      table: c.tableName,
      message: `Owned constraint '${c.name}' on '${c.tableName}' is no longer declared`,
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
