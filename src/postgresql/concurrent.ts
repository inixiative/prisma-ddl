import { DdlError } from '../errors';
import { managedPrefix } from '../naming';
import {
  analyzePrismaMigrationSql,
  type ParsedPrismaIndex,
  toConcurrentIndexSql,
} from '../prismaMigrations';
import type { SqlConnection } from '../types';
import {
  fetchPostgresSchemaPrebuildState,
  fetchPostgresSingleIndex,
  type PostgresSchemaIndexEntry,
} from './inspect';
import type { NormalizedPostgresSpec } from './normalize';
import { INDEX_DIFFERS, renderPostgresIndexDropSql, renderPostgresIndexMatchBlock } from './render';
import { ensurePostgresExtensions } from './sync';
import type { PrebuildConcurrentResult } from './types';

const isPendingIndex = async (
  connection: SqlConnection,
  existing: PostgresSchemaIndexEntry,
  pending: ParsedPrismaIndex,
  schema: string,
): Promise<boolean> => {
  if (existing.isPrimary || existing.tableName !== pending.table) return false;
  try {
    await connection.execute(renderPostgresIndexMatchBlock(schema, pending));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes(INDEX_DIFFERS)) return false;
    throw error;
  }
};

export const prebuildPostgresConcurrentPrismaIndexes = async (
  connection: SqlConnection,
  spec: NormalizedPostgresSpec,
  pendingMigrationSqls: readonly string[],
): Promise<PrebuildConcurrentResult> => {
  await ensurePostgresExtensions(connection, spec);
  const prefix = managedPrefix(spec.namespace);

  const stateBySchema = new Map<
    string,
    {
      readonly tables: ReadonlySet<string>;
      readonly relationNames: ReadonlySet<string>;
      readonly indexes: Map<string, PostgresSchemaIndexEntry>;
    }
  >();

  const fetchSchemaState = async (schema: string) => {
    let state = stateBySchema.get(schema);
    if (!state) {
      state = await fetchPostgresSchemaPrebuildState(connection, schema);
      stateBySchema.set(schema, state);
    }
    return state;
  };

  const created: string[] = [];
  const repaired: string[] = [];
  const skipped: string[] = [];

  let cumulativeCreatedTables: ReadonlySet<string> = new Set();
  let cumulativeAlteredTables: ReadonlySet<string> = new Set();

  for (const migrationSql of pendingMigrationSqls) {
    const analyzed = analyzePrismaMigrationSql(migrationSql, {
      defaultSchema: spec.schema,
      priorCreatedTables: cumulativeCreatedTables,
      priorAlteredTables: cumulativeAlteredTables,
    });
    cumulativeCreatedTables = analyzed.createdTables;
    cumulativeAlteredTables = analyzed.alteredTables;

    for (const idx of analyzed.indexes) {
      const targetSchema = idx.schema ?? spec.schema;

      // Guard against silent `IF NOT EXISTS` no-ops even for skipped indexes (including altered-table
      // or managed-prefix collisions) when an incompatible or invalid index/relation already exists.
      if (idx.ifNotExists && !idx.droppedInSameSql) {
        const state = await fetchSchemaState(targetSchema);
        const existingIndex = state.indexes.get(idx.indexName);
        if (existingIndex) {
          if (!(await isPendingIndex(connection, existingIndex, idx, targetSchema))) {
            throw new DdlError(
              'unmanagedConflict',
              `Existing index '${idx.indexName}' on '${existingIndex.tableName}' (${existingIndex.definition}) conflicts with pending migration index '${idx.statement}'`,
            );
          }
          if (
            !existingIndex.isValid &&
            (idx.indexName.startsWith(prefix) ||
              idx.tableCreatedInSameSql ||
              idx.tableAlteredInSameSql)
          ) {
            throw new DdlError(
              'unmanagedConflict',
              `Existing invalid index '${idx.indexName}' on '${existingIndex.tableName}' cannot be skipped by IF NOT EXISTS while table is altered in pending migrations`,
            );
          }
        } else if (state.relationNames.has(idx.indexName)) {
          throw new DdlError(
            'unmanagedConflict',
            `Existing relation '${idx.indexName}' in schema '${targetSchema}' conflicts with pending migration index '${idx.statement}'`,
          );
        }
      }

      if (
        !idx.ifNotExists ||
        idx.indexName.startsWith(prefix) ||
        idx.tableCreatedInSameSql ||
        idx.tableAlteredInSameSql ||
        idx.droppedInSameSql
      ) {
        skipped.push(idx.indexName);
        continue;
      }

      const state = await fetchSchemaState(targetSchema);
      if (!state.tables.has(idx.table)) {
        skipped.push(idx.indexName);
        continue;
      }

      const existing = state.indexes.get(idx.indexName);
      if (existing?.isValid) {
        skipped.push(idx.indexName);
        continue;
      }
      if (existing)
        await connection.execute(renderPostgresIndexDropSql(targetSchema, idx.indexName, true));
      await connection.execute(`${toConcurrentIndexSql(idx, targetSchema)};`);
      const built = await fetchPostgresSingleIndex(connection, targetSchema, idx.indexName);
      if (!built?.isValid || !(await isPendingIndex(connection, built, idx, targetSchema))) {
        throw new DdlError(
          'unmanagedConflict',
          `Index '${idx.indexName}' in schema '${targetSchema}' was not built as the pending migration index '${idx.statement}'`,
        );
      }
      state.indexes.set(idx.indexName, built);
      (existing ? repaired : created).push(idx.indexName);
    }
  }

  return { created, repaired, skipped };
};
