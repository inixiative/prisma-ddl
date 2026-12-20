# Verbs

Every operation `@inixiative/prisma-ddl` performs has one verb, one public name, and one
implementation. `test/verbs.test.ts` enforces that every exported function across the root and
dialect subpaths (`@inixiative/prisma-ddl`, `/postgresql`, `/mysql`, `/sqlite`) and every handle
method appears here, and that no function (public or internal) starts with `get`.

## Public API: `@inixiative/prisma-ddl`

| Verb | Name | What it does |
| --- | --- | --- |
| declare PostgreSQL DDL | `definePostgresDdl` | Declares PostgreSQL `extensions`, `checkConstraints`, `expressionIndexes`, `exclusionConstraints`, and guarded `immutable` triggers (`@inixiative/prisma-ddl/postgresql` exports this as `defineDdl`). |
| declare MySQL 8 DDL | `defineMysqlDdl` | Declares MySQL 8 `checkConstraints`, functional `expressionIndexes`, and guarded `immutable` triggers (`@inixiative/prisma-ddl/mysql` exports this as `defineDdl`). |
| declare SQLite DDL | `defineSqliteDdl` | Declares SQLite `expressionIndexes` (with optional `unique` and partial `where`) and `immutable` triggers (`@inixiative/prisma-ddl/sqlite` exports this as `defineDdl`). |
| configure PostgreSQL execution policy | `configureDdl` | Updates the PostgreSQL global execution policy (`concurrentIndexes`, `stagedCheckValidation`) shared across ESM/CJS copies. |
| read PostgreSQL execution policy | `ddlConfig` | Returns the current frozen PostgreSQL execution policy. |
| scope PostgreSQL execution policy | `withDdlConfig` | Temporarily applies PostgreSQL execution policy overrides for the duration of a synchronous callback (rejecting thenables) and restores the previous policy. |
| reset PostgreSQL execution policy | `resetDdlConfig` | Restores the PostgreSQL execution policy to defaults. |
| prepare concurrent migration | `prepareConcurrentMigrationSql` | Rewrites `CREATE [UNIQUE] INDEX` on unmodified pre-existing tables to `IF NOT EXISTS` so `prebuildConcurrentPrismaIndexes()` can build them `CONCURRENTLY` outside transactions without breaking fresh/shadow replays. |

Subpath entry points:
- `@inixiative/prisma-ddl/postgresql`: exports `defineDdl`, `configureDdl`, `ddlConfig`, `withDdlConfig`, `resetDdlConfig`, `prepareConcurrentMigrationSql`, `DdlError`.
- `@inixiative/prisma-ddl/mysql`: exports `defineDdl`, `DdlError`.
- `@inixiative/prisma-ddl/sqlite`: exports `defineDdl`, `DdlError`.

## Handle methods (`PostgresDdlHandle`, `MysqlDdlHandle`, `SqliteDdlHandle`)

| Verb | Method | Dialects | What it does |
| --- | --- | --- | --- |
| install extensions | `ensureExtensions` | PostgreSQL | Runs `CREATE EXTENSION IF NOT EXISTS` for declared extensions before `prisma db push`. |
| reconcile managed DDL | `sync` | All | Reconciles declared objects against a live database (creating missing, repairing invalid/unvalidated, optionally replacing drifted or pruning orphans). |
| verify managed DDL | `verify` | All | Read-only catalog verification returning structured diagnostics (`missing`, `specDrift`, `catalogDrift`, `unvalidated`, `notEnforced`, `invalidIndex`, `plainColumnIndex`, `disabledTrigger`, `unmanagedConflict`, `orphan`). |
| verify or throw | `verifyOrThrow` | All | Calls `verify()` and throws `DdlError('verificationFailed')` on any diagnostic. |
| drop managed DDL | `dropManaged` | All | Drops all database objects owned by this namespace (never drops PostgreSQL extensions). |
| pre-build concurrent Prisma indexes | `prebuildConcurrentPrismaIndexes` | PostgreSQL | Builds `IF NOT EXISTS` Prisma-native indexes on pre-existing tables `CONCURRENTLY` outside transactions before `prisma migrate deploy`. |
| render migration parts | `migrationSqlParts` | All | Renders `before` (extensions + drops) / `after` (creates) SQL delta from `previous` (or full baseline when `previous` is `null`). |
| compose migration SQL | `composeMigrationSql` | All | Splices `before` / `after` delta into a Prisma `migrate diff` or `migration.sql` script (on PostgreSQL with `concurrentIndexes`, rewriting Prisma-native `CREATE [UNIQUE] INDEX` on tables the migration does not create or alter to `IF NOT EXISTS` for `prebuildConcurrentPrismaIndexes()`; on SQLite, re-emitting managed objects on tables rebuilt by `RedefineTables`). |

Values / classes: `DdlError`.

Types: `PostgresExecutionConfig`, `DdlErrorCode`, `DdlDialect`, `DdlObjectKind`, `DdlDiagnosticCode`, `DdlDiagnostic`, `VerifyResult`, `SyncOptions`, `SyncResult`, `MigrationSqlParts`, `SqlConnection`, `PostgresDdlInput`, `PostgresTableDdl`, `PostgresExpressionIndex`, `PostgresExclusionConstraint`, `PostgresImmutableOperation`, `PostgresImmutableException`, `PostgresImmutablePolicy`, `PostgresIndexMethod`, `PostgresSyncOptions`, `PostgresComposeMigrationOptions`, `PostgresDdlHandle`, `PrebuildConcurrentResult`, `MysqlDdlInput`, `MysqlTableDdl`, `MysqlExpressionIndex`, `MysqlImmutableOperation`, `MysqlImmutableException`, `MysqlImmutablePolicy`, `MysqlDdlHandle`, `SqliteDdlInput`, `SqliteTableDdl`, `SqliteExpressionIndex`, `SqliteDdlHandle`.

## Internal verbs

| Verb | Only in | Note |
| --- | --- | --- |
| validate names, quote, hash & parse markers | `src/naming.ts` | `assertNamespace`, `assertIdentifier`, `assertSimpleSqlName`, `assertOperatorClass`, `assertSettingName`, `assertSqlExpression`, `assertNoUnknownKeys`, `quoteDouble`, `quoteBacktick`, `quoteSqlLiteral`, `quoteMysqlLiteral`, `dollarQuoteTag`, `managedPrefix`, `managedObjectName`, `assertUniqueObjectNames`, `specDigest`, `formatMarkerPrefix`, `formatMarker`, `parseMarker`, `globalWeakMap` |
| lex & normalize SQL statements | `src/sqlLex.ts` | `skipLineComment`, `skipBlockComment`, `skipDelimited`, `skipDollarQuoted`, `unquoteIdentifier`, `splitSqlStatements`, `normalizeSqlOutsideQuotes` |
| analyze, rewrite & splice Prisma migration SQL | `src/prismaMigrations.ts` | `analyzePrismaMigrationSql`, `extractRebuiltSqliteTables`, `prepareConcurrentMigrationSql`, `toConcurrentIndexSql`, `parsePostgresIndexSignature`, `arePostgresIndexSignaturesCompatible`, `spliceDdlIntoSql` |
| shared reconciliation & delta helpers | `src/reconcile.ts` | `TableObjectMap`, `indexByTableAndName`, `makeVerifyOrThrow`, `makeSpecRegistry`, `parseOwnedMarker`, `normalizeCheckConstraints`, `normalizeImmutableOperations`, `renderSpecDelta` |
| PostgreSQL normalize, render, inspect, sync, verify & concurrent prebuild | `src/postgresql/{normalize,render,inspect,sync,verify,concurrent,index}.ts` | `normalizePostgresInput`, `postgresCatalogDigest`, `renderPostgres*`, `fetchPostgresCatalog`, `fetchPostgresSchemaPrebuildState`, `fetchPostgresSingleIndex`, `fetchPostgresIndexHasExpressions`, `ensurePostgresExtensions`, `syncPostgresDdl`, `verifyPostgresDdl`, `dropManagedPostgresDdl`, `prebuildPostgresConcurrentPrismaIndexes`, `defineDdl` |
| MySQL 8 normalize, render, inspect, sync & verify | `src/mysql/{normalize,render,inspect,sync,verify,index}.ts` | `normalizeMysqlInput`, `renderMysql*`, `extractMysqlTriggerMarker`, `normalizeMysqlClause`, `assertMysqlVersionSupports`, `fetchMysqlCatalog`, `fetchMysqlIndexHasExpressions`, `syncMysqlDdl`, `verifyMysqlDdl`, `dropManagedMysqlDdl`, `defineDdl` |
| SQLite normalize, render, inspect & reconcile | `src/sqlite/{normalize,render,inspect,reconcile,index}.ts` | `normalizeSqliteInput`, `renderSqlite*`, `fetchSqliteCatalog`, `fetchSqliteIndexHasExpressions`, `syncSqliteDdl`, `verifySqliteDdl`, `dropManagedSqliteDdl`, `defineDdl` |
