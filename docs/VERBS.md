# Verbs

Every operation `@inixiative/prisma-ddl` performs has one verb, one public name, and one
implementation. `test/verbs.test.ts` enforces that every exported function across the root and
dialect subpaths (`@inixiative/prisma-ddl`, `/postgresql`, `/mysql`, `/sqlite`) and every handle
method appears here, and that no function (public or internal) starts with `get`.

## Public API: `@inixiative/prisma-ddl`

| Verb | Name | What it does |
| --- | --- | --- |
| declare PostgreSQL DDL | `definePostgresDdl` | Declares PostgreSQL `extensions`, `checkConstraints`, `expressionIndexes`, and `exclusionConstraints` (`@inixiative/prisma-ddl/postgresql` exports this as `defineDdl`). |
| declare MySQL 8 DDL | `defineMysqlDdl` | Declares MySQL 8 `checkConstraints` and functional `expressionIndexes` (`@inixiative/prisma-ddl/mysql` exports this as `defineDdl`). |
| declare SQLite DDL | `defineSqliteDdl` | Declares SQLite `expressionIndexes` (with optional `unique` and partial `where`; `@inixiative/prisma-ddl/sqlite` exports this as `defineDdl`). |
| prepare concurrent migration | `prepareConcurrentMigrationSql` | Rewrites `CREATE [UNIQUE] INDEX` on unmodified pre-existing tables to `IF NOT EXISTS` so `prebuildConcurrentPrismaIndexes()` can build them `CONCURRENTLY` outside transactions without breaking fresh/shadow replays. |

Subpath entry points:
- `@inixiative/prisma-ddl/postgresql`: exports `defineDdl`, `prepareConcurrentMigrationSql`, `DdlError`.
- `@inixiative/prisma-ddl/mysql`: exports `defineDdl`, `DdlError`.
- `@inixiative/prisma-ddl/sqlite`: exports `defineDdl`, `DdlError`.

Engine settings, read and changed through `engineGlobals` from `@inixiative/globals`:
`prismaDdl.concurrentIndexes`, `prismaDdl.stagedCheckValidation`.

## Command: `prisma-ddl`

Each command is Prisma's, by the same name and flags, with the managed DDL around it (README, Commands). It is built on the handle methods below and adds no operation of its own.

| Command | Handle methods it runs |
| --- | --- |
| `prisma-ddl db push` | `ensureExtensions` (PostgreSQL), then after Prisma `sync` and `verify` |
| `prisma-ddl migrate dev` | `replayMigrationChanges`, `migrationSqlParts`, `composeMigrationSql`, `migrationChangeSince`, `verify` |
| `prisma-ddl migrate deploy` | `prebuildConcurrentPrismaIndexes` (PostgreSQL), then after Prisma `verify` |
| `prisma-ddl migrate status` | `verify` |
| `prisma-ddl migrate diff` | `replayMigrationChanges`, `migrationSqlParts`, `composeMigrationSql`, `migrationChangeSince`; from the database, `verify` |

## Handle methods (`PostgresDdlHandle`, `MysqlDdlHandle`, `SqliteDdlHandle`)

| Verb | Method | Dialects | What it does |
| --- | --- | --- | --- |
| install extensions | `ensureExtensions` | PostgreSQL | Runs `CREATE EXTENSION IF NOT EXISTS` for declared extensions before `prisma db push`. |
| reconcile managed DDL | `sync` | All | Reconciles declared objects against a live database (creating missing, repairing invalid/unvalidated, optionally replacing drifted or pruning orphans). |
| verify managed DDL | `verify` | All | Read-only catalog verification returning structured diagnostics (`missing`, `specDrift`, `catalogDrift`, `unvalidated`, `notEnforced`, `invalidIndex`, `plainColumnIndex`, `unmanagedConflict`, `orphan`). |
| verify or throw | `verifyOrThrow` | All | Calls `verify()` and throws `DdlError('verificationFailed')` on any diagnostic. |
| drop managed DDL | `dropManaged` | All | Drops all database objects owned by this namespace (never drops PostgreSQL extensions). |
| pre-build concurrent Prisma indexes | `prebuildConcurrentPrismaIndexes` | PostgreSQL | Builds `IF NOT EXISTS` Prisma-native indexes on pre-existing tables `CONCURRENTLY` outside transactions before `prisma migrate deploy`. |
| render migration parts | `migrationSqlParts` | All | Renders `before` (extensions + drops) / `after` (creates) SQL delta from the previous definition (or the full baseline when it is `null`). |
| compose migration SQL | `composeMigrationSql` | All | Splices `before` / `after` delta into a Prisma `migrate diff` or `migration.sql` script (on PostgreSQL with `concurrentIndexes`, rewriting Prisma-native `CREATE [UNIQUE] INDEX` on tables the migration does not create or alter to `IF NOT EXISTS` for `prebuildConcurrentPrismaIndexes()`; re-creating the managed objects Prisma's SQL removes: on PostgreSQL a dropped table's and those that use a dropped column, on SQLite a rebuilt table's). |
| record a migration's change | `migrationChangeSince` | All | Returns what turns `previous` into this definition as plain JSON (`DdlMigrationChange`) to save in the migration's folder: each added or replaced object with its declaration, each dropped one with `null`, (PostgreSQL) each added extension, and, given the Prisma SQL, each table it drops (`clearedTables`), the columns it drops (`droppedColumns`) and the tables it renames away (`renamedTables`), with every object `composeMigrationSql` created again. A declaration that renders the same SQL is no change. |
| replay saved migration changes | `replayMigrationChanges` | All | Folds saved changes, oldest first, into the definition the migrations produce together (`null` when there are none), to pass as `previous`. Matches objects by the database names they hold (the claims the definition's uniqueness check uses), so an added object replaces every holder of its names and a drop removes the holders its statement reaches. Stays right when branches merge and when an unapplied migration is deleted. |

`definition` is the handle's input as plain JSON, copied when it was defined. To keep `previous` right across merged branches, save `migrationChangeSince(replayMigrationChanges(saved))` with each migration and pass `replayMigrationChanges(saved)` as `previous`.

Values / classes: `DdlError`.

Types: `PrismaDdlEngineGlobals`, `DdlErrorCode`, `DdlMigrationChange`, `DdlMigrationChangeObject`, `DdlMigrationChangePath`, `DdlDialect`, `DdlObjectKind`, `DdlDiagnosticCode`, `DdlDiagnostic`, `VerifyResult`, `SyncOptions`, `SyncResult`, `MigrationSqlParts`, `SqlConnection`, `PostgresDdlDefinition`, `PostgresTableDdl`, `PostgresExpressionIndex`, `PostgresExclusionConstraint`, `PostgresIndexMethod`, `PostgresSyncOptions`, `PostgresComposeMigrationOptions`, `PostgresDdlHandle`, `PrebuildConcurrentResult`, `MysqlDdlDefinition`, `MysqlTableDdl`, `MysqlExpressionIndex`, `MysqlIndexKeyPart`, `MysqlDdlHandle`, `SqliteDdlDefinition`, `SqliteTableDdl`, `SqliteExpressionIndex`, `SqliteDdlHandle`.

## Internal verbs

| Verb | Only in | Note |
| --- | --- | --- |
| validate names, quote, hash & parse markers | `src/naming.ts` | `MANAGED_NAME_SEPARATOR`, `assertNamespace`, `assertIdentifier`, `assertSimpleSqlName`, `assertOperatorClass`, `assertSqlExpression`, `assertNoUnknownKeys`, `quoteDouble`, `quoteBacktick`, `quoteSqlLiteral`, `quoteMysqlLiteral`, `dollarQuoteTag`, `managedPrefix`, `managedObjectName`, `assertUniqueObjectNames`, `specDigest`, `formatMarker`, `parseMarker` |
| register the `prismaDdl` engine settings | `src/engineGlobals.ts` | `registerEngineGlobals` from `@inixiative/globals` |
| lex & normalize SQL statements | `src/sqlLex.ts` | `skipDelimited`, `skipSqlLiteralOrComment`, `unquoteIdentifier`, `splitSqlStatements`, `normalizeSqlOutsideQuotes` |
| analyze, rewrite & splice Prisma migration SQL | `src/prismaMigrations.ts` | `analyzePrismaMigrationSql`, `extractTableChanges`, `extractDroppedMysqlIndexes`, `extractRebuiltSqliteTables`, `prepareConcurrentMigrationSql`, `toConcurrentIndexSql`, `toProbeIndexSql`, `spliceDdlIntoSql` |
| record & replay migration changes | `src/migrationChanges.ts` | `migrationChangeSince`, `replayMigrationChanges`, `makeMigrationChangeMethods` (each dialect passes its `define`, `fields`, `objectNameOf`, `claimsOf`, `dropFamilyOf`, `tableKeyOf`, `tableChangesOf`, `recreatesAfterPrismaDrops` and `usesColumn`) |
| match a dropped column | `src/declarationUsesColumn.ts` | `declarationUsesColumn`: whether a declaration's SQL names a column, erring toward yes |
| copy the definition | `src/definitionCopy.ts` | `copyPlainDefinition`: the handle's own plain copy; refuses class instances |
| claim object names | `src/postgresql/normalize.ts`, `src/mysql/normalize.ts`, `src/sqlite/normalize.ts` | `postgresNameClaimsOf`, `mysqlNameClaimsOf`, `sqliteNameClaimsOf`: the names an object holds and their scope, for the uniqueness check and replay |
| shared reconciliation & delta helpers | `src/reconcile.ts` | `TableObjectMap`, `indexByTableAndName`, `makeVerifyOrThrow`, `previousSpecOf`, `parseOwnedMarker`, `normalizeCheckConstraints`, `asciiLower`, `renderSpecDelta` |
| PostgreSQL normalize, render, inspect, sync, verify & concurrent prebuild | `src/postgresql/{normalize,render,inspect,sync,verify,concurrent,index}.ts` | `normalizePostgresInput`, `postgresCatalogDigest`, `renderPostgres*`, `fetchPostgresCatalog`, `orphanedPostgresObjects`, `makePostgresLookup`, `postgresDrift`, `fetchPostgresSchemaPrebuildState`, `fetchPostgresSingleIndex`, `fetchPostgresIndexHasExpressions`, `ensurePostgresExtensions`, `syncPostgresDdl`, `verifyPostgresDdl`, `dropManagedPostgresDdl`, `prebuildPostgresConcurrentPrismaIndexes`, `defineDdl` |
| MySQL 8 normalize, render, inspect, sync & verify | `src/mysql/{normalize,render,inspect,sync,verify,index}.ts` | `normalizeMysqlInput`, `renderMysql*`, `normalizeMysqlClause`, `assertMysqlVersionSupports`, `fetchMysqlCatalog`, `orphanedMysqlObjects`, `makeMysqlLookup`, `matchesMysqlCheck`, `mysqlIndexDrift`, `fetchMysqlIndexHasExpressions`, `syncMysqlDdl`, `verifyMysqlDdl`, `dropManagedMysqlDdl`, `defineDdl` |
| SQLite normalize, render, inspect & reconcile | `src/sqlite/{normalize,render,inspect,reconcile,index}.ts` | `normalizeSqliteInput`, `renderSqlite*`, `fetchSqliteIndexes`, `fetchSqliteIndexHasExpressions`, `syncSqliteDdl`, `verifySqliteDdl`, `dropManagedSqliteDdl`, `defineDdl` |
