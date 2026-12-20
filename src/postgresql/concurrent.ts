import { DdlError } from '../errors';
import { managedPrefix } from '../naming';
import {
  analyzePrismaMigrationSql,
  arePostgresIndexSignaturesCompatible,
  parsePostgresIndexSignature,
  toConcurrentIndexSql,
} from '../prismaMigrations';
import type { SqlConnection } from '../types';
import {
  fetchPostgresSchemaPrebuildState,
  fetchPostgresSingleIndex,
  type PostgresSchemaIndexEntry,
} from './inspect';
import type { NormalizedPostgresSpec } from './normalize';
import { renderPostgresIndexDropSql } from './render';
import { ensurePostgresExtensions } from './sync';
import type { PrebuildConcurrentResult } from './types';

const isCompatibleIndexDefinition = (
  existing: PostgresSchemaIndexEntry,
  pendingStatement: string,
  targetSchema: string,
): boolean => {
  if (existing.isPrimary) return false;
  const existingSig = parsePostgresIndexSignature(existing.definition);
  const pendingSig = parsePostgresIndexSignature(pendingStatement);
  if (!existingSig || !pendingSig) return false;
  return arePostgresIndexSignaturesCompatible(existingSig, pendingSig, targetSchema);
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
          if (!isCompatibleIndexDefinition(existingIndex, idx.statement, targetSchema)) {
            throw new DdlError(
              'unmanaged_conflict',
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
              'unmanaged_conflict',
              `Existing invalid index '${idx.indexName}' on '${existingIndex.tableName}' cannot be skipped by IF NOT EXISTS while table is altered in pending migrations`,
            );
          }
        } else if (state.relationNames.has(idx.indexName)) {
          throw new DdlError(
            'unmanaged_conflict',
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
      if (existing) {
        if (existing.isValid) {
          skipped.push(idx.indexName);
          continue;
        }
        await connection.execute(renderPostgresIndexDropSql(targetSchema, idx.indexName, true));
        await connection.execute(`${toConcurrentIndexSql(idx, targetSchema)};`);
        const verified = await fetchPostgresSingleIndex(connection, targetSchema, idx.indexName);
        if (
          !verified?.isValid ||
          !isCompatibleIndexDefinition(verified, idx.statement, targetSchema)
        ) {
          throw new DdlError(
            'unmanaged_conflict',
            `Repaired index '${idx.indexName}' in schema '${targetSchema}' does not match pending migration index '${idx.statement}'`,
          );
        }
        state.indexes.set(idx.indexName, verified);
        repaired.push(idx.indexName);
        continue;
      }

      await connection.execute(`${toConcurrentIndexSql(idx, targetSchema)};`);
      const verified = await fetchPostgresSingleIndex(connection, targetSchema, idx.indexName);
      if (
        !verified?.isValid ||
        !isCompatibleIndexDefinition(verified, idx.statement, targetSchema)
      ) {
        throw new DdlError(
          'unmanaged_conflict',
          `Index '${idx.indexName}' in schema '${targetSchema}' was not created with expected definition '${idx.statement}'`,
        );
      }
      state.indexes.set(idx.indexName, verified);
      created.push(idx.indexName);
    }
  }

  return { created, repaired, skipped };
};
