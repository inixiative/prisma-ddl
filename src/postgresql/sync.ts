import { engineGlobals } from '@inixiative/globals';
import { DdlError } from '../errors';
import { assertNoUnknownKeys } from '../naming';
import {
  BASE_SYNC_OPTION_KEYS,
  type NormalizedCheck,
  POSTGRES_ONLY_SYNC_OPTION_KEYS,
  parseOwnedMarker,
} from '../reconcile';
import type { DdlObjectKind, SqlConnection, SyncResult } from '../types';
import {
  fetchPostgresCatalog,
  fetchPostgresIndexHasExpressions,
  indexPostgresCatalog,
  undeclaredPostgresObjects,
} from './inspect';
import type {
  NormalizedPostgresExclusion,
  NormalizedPostgresExpressionIndex,
  NormalizedPostgresSpec,
} from './normalize';
import {
  postgresCatalogDigest,
  renderPostgresCheckAddSql,
  renderPostgresCheckValidateSql,
  renderPostgresConstraintDropSql,
  renderPostgresConstraintMarkerBlock,
  renderPostgresExclusionAddSql,
  renderPostgresExpressionIndexCreateSql,
  renderPostgresExtensionSql,
  renderPostgresIndexDropSql,
  renderPostgresIndexMarkerBlock,
} from './render';
import type { PostgresSyncOptions } from './types';

const POSTGRES_SYNC_OPTION_KEYS = new Set([
  ...BASE_SYNC_OPTION_KEYS,
  ...POSTGRES_ONLY_SYNC_OPTION_KEYS,
]);

export const ensurePostgresExtensions = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
): Promise<void> => {
  for (const ext of spec.extensions) {
    await connection.execute(renderPostgresExtensionSql(ext));
  }
};

const installPostgresCheck = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
  check: NormalizedCheck,
  stagedCheckValidation: boolean,
): Promise<void> => {
  await connection.execute(renderPostgresCheckAddSql(spec.schema, check, stagedCheckValidation));
  // Stamp marker BEFORE VALIDATE so failed validation still retains ownership for subsequent repair.
  await connection.execute(renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, check));
  if (stagedCheckValidation) {
    await connection.execute(renderPostgresCheckValidateSql(spec.schema, check));
    await connection.execute(
      renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, check),
    );
  }
};

const installPostgresExpressionIndex = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
  idx: NormalizedPostgresExpressionIndex,
  concurrent: boolean,
): Promise<void> => {
  await connection.execute(renderPostgresExpressionIndexCreateSql(spec.schema, idx, concurrent));
  const hasExpressions = await fetchPostgresIndexHasExpressions(
    connection,
    spec.schema,
    idx.objectName,
  );
  if (!hasExpressions) {
    await connection.execute(renderPostgresIndexDropSql(spec.schema, idx.objectName, concurrent));
    throw new DdlError(
      'plainColumnIndex',
      `Expression index '${idx.table}.${idx.key}' (${idx.expression}) folded to a plain-column index (pg_index.indexprs IS NULL). Declare plain-column indexes in schema.prisma.`,
    );
  }
  await connection.execute(renderPostgresIndexMarkerBlock(spec.namespace, spec.schema, idx));
};

const installPostgresExclusion = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
  excl: NormalizedPostgresExclusion,
): Promise<void> => {
  await connection.execute(renderPostgresExclusionAddSql(spec.schema, excl));
  await connection.execute(renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, excl));
};

const reconcileOwnedPostgresObject = async (params: {
  readonly connection: SqlConnection;
  readonly label: string;
  readonly name: string;
  readonly kind: DdlObjectKind;
  readonly namespace: string;
  readonly expectedSpecDigest: string;
  readonly replaceChanged: boolean;
  readonly existing: { readonly comment: string | null; readonly definition: string } | undefined;
  readonly onCreate: () => Promise<void>;
  readonly dropSql: string;
  readonly onRepair?: () => Promise<boolean>;
  readonly buckets: {
    readonly created: string[];
    readonly replaced: string[];
    readonly repaired: string[];
    readonly unchanged: string[];
  };
}): Promise<void> => {
  const { existing, name, kind, namespace, expectedSpecDigest, replaceChanged, buckets } = params;
  if (!existing) {
    await params.onCreate();
    buckets.created.push(name);
    return;
  }
  const marker = parseOwnedMarker(name, existing.comment, namespace, kind);
  if (!marker) {
    throw new DdlError(
      'unmanagedConflict',
      `${params.label} '${name}' already exists without prisma-ddl ownership`,
    );
  }
  const matches =
    marker.specDigest === expectedSpecDigest &&
    marker.catalogDigest === postgresCatalogDigest(existing.definition);

  if (matches) {
    if (params.onRepair && (await params.onRepair())) {
      buckets.repaired.push(name);
      return;
    }
    buckets.unchanged.push(name);
    return;
  }
  if (!replaceChanged) {
    throw new DdlError(
      'managedDrift',
      `${params.label} '${name}' drifted from declaration (pass { replaceChanged: true } to replace)`,
    );
  }
  await params.connection.execute(params.dropSql);
  await params.onCreate();
  buckets.replaced.push(name);
};

/** Drop what this namespace owns and `spec` does not declare. */
const dropUndeclaredPostgresDdl = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
  concurrent: boolean,
): Promise<readonly string[]> => {
  const catalog = await fetchPostgresCatalog(connection, spec.schema);
  const { indexes, constraints } = undeclaredPostgresObjects(catalog, spec);
  for (const i of indexes)
    await connection.execute(renderPostgresIndexDropSql(spec.schema, i.name, concurrent));
  for (const c of constraints)
    await connection.execute(renderPostgresConstraintDropSql(spec.schema, c.tableName, c.name));
  return [...indexes, ...constraints].map((row) => row.name);
};

export const syncPostgresDdl = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
  options: PostgresSyncOptions = {},
): Promise<SyncResult> => {
  assertNoUnknownKeys('sync options', options, POSTGRES_SYNC_OPTION_KEYS, 'postgresql');
  const concurrent = options.concurrentIndexes ?? engineGlobals.get('prismaDdl.concurrentIndexes');
  const stagedCheckValidation =
    options.stagedCheckValidation ?? engineGlobals.get('prismaDdl.stagedCheckValidation');
  const replaceChanged = options.replaceChanged ?? false;

  await ensurePostgresExtensions(connection, spec);
  // why: an object that moved or changed kind can only take its name once the old one is dropped.
  const pruned = options.prune ? await dropUndeclaredPostgresDdl(connection, spec, concurrent) : [];
  const catalog = await fetchPostgresCatalog(connection, spec.schema);
  const indexed = indexPostgresCatalog(catalog);

  const buckets = {
    created: [] as string[],
    replaced: [] as string[],
    repaired: [] as string[],
    unchanged: [] as string[],
  };

  for (const check of spec.checks) {
    const existing = indexed.constraints.entry(check.table, check.objectName);
    await reconcileOwnedPostgresObject({
      connection,
      label: `Check constraint on '${check.table}'`,
      name: check.objectName,
      kind: 'check',
      namespace: spec.namespace,
      expectedSpecDigest: check.specDigest,
      replaceChanged,
      existing,
      onCreate: () => installPostgresCheck(connection, spec, check, stagedCheckValidation),
      onRepair: async () => {
        if (!existing || existing.validated) return false;
        await connection.execute(renderPostgresCheckValidateSql(spec.schema, check));
        await connection.execute(
          renderPostgresConstraintMarkerBlock(spec.namespace, spec.schema, check),
        );
        return true;
      },
      dropSql: renderPostgresConstraintDropSql(spec.schema, check.table, check.objectName),
      buckets,
    });
  }

  for (const idx of spec.expressionIndexes) {
    const existing = indexed.indexes.get(idx.objectName);
    if (existing && existing.tableName !== idx.table) {
      throw new DdlError(
        'unmanagedConflict',
        `Index '${idx.objectName}' already exists on different table '${existing.tableName}'`,
      );
    }
    if (existing && !existing.isValid) {
      // Interrupted CONCURRENTLY builds leave `comment === null` before marker stamping; still reject foreign non-null comments.
      if (
        existing.comment !== null &&
        !parseOwnedMarker(existing.name, existing.comment, spec.namespace, 'expressionIndex')
      ) {
        throw new DdlError(
          'unmanagedConflict',
          `Invalid index '${idx.objectName}' on '${idx.table}' exists without prisma-ddl ownership`,
        );
      }
      await connection.execute(renderPostgresIndexDropSql(spec.schema, idx.objectName, concurrent));
      await installPostgresExpressionIndex(connection, spec, idx, concurrent);
      buckets.repaired.push(idx.objectName);
      continue;
    }
    await reconcileOwnedPostgresObject({
      connection,
      label: `Expression index on '${idx.table}'`,
      name: idx.objectName,
      kind: 'expressionIndex',
      namespace: spec.namespace,
      expectedSpecDigest: idx.specDigest,
      replaceChanged,
      existing,
      onCreate: () => installPostgresExpressionIndex(connection, spec, idx, concurrent),
      dropSql: renderPostgresIndexDropSql(spec.schema, idx.objectName, concurrent),
      buckets,
    });
  }

  for (const excl of spec.exclusions) {
    const existing = indexed.constraints.entry(excl.table, excl.objectName);
    await reconcileOwnedPostgresObject({
      connection,
      label: `Exclusion constraint on '${excl.table}'`,
      name: excl.objectName,
      kind: 'exclusion',
      namespace: spec.namespace,
      expectedSpecDigest: excl.specDigest,
      replaceChanged,
      existing,
      onCreate: () => installPostgresExclusion(connection, spec, excl),
      dropSql: renderPostgresConstraintDropSql(spec.schema, excl.table, excl.objectName),
      buckets,
    });
  }

  return {
    created: buckets.created,
    replaced: buckets.replaced,
    repaired: buckets.repaired,
    pruned,
    unchanged: buckets.unchanged,
  };
};

export const dropManagedPostgresDdl = (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
): Promise<readonly string[]> =>
  dropUndeclaredPostgresDdl(
    connection,
    { ...spec, checks: [], expressionIndexes: [], exclusions: [] },
    false,
  );
