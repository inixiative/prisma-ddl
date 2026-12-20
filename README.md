# `@inixiative/prisma-ddl`

Declarative SQL DDL for the parts of a Prisma 7 database that `schema.prisma` cannot express: **extensions**, **check constraints**, **expression indexes**, **exclusion constraints**, and **immutable (append-only) tables**. You declare them once in TypeScript; the library creates, verifies, repairs, and removes them on a live database (`db push` workflow) and writes them into Prisma migration files (`migrate` workflow).

- Zero runtime dependencies.
- One entry point per dialect: `@inixiative/prisma-ddl/postgresql`, `/mysql`, `/sqlite`. A feature a dialect does not support is a type error and a runtime `DdlError`.
- The library only touches objects it owns. Every object it creates carries a generated name (`ixddl_<namespace>_…`) and, where the database allows it, an ownership marker. Anything else in the database is left alone.

## Contents

- [Why it exists](#why-it-exists)
- [Quick start](#quick-start)
  - [Development and tests: `db push`](#development-and-tests-db-push)
  - [Launched apps: `migrate`](#launched-apps-migrate)
- [Dialect support at a glance](#dialect-support-at-a-glance)
- [Engine settings (PostgreSQL)](#engine-settings-postgresql)
- [Appendix A: Object catalog](#appendix-a-object-catalog)
  - [A.0 The spec: `defineDdl()` input](#a0-the-spec-defineddl-input)
  - [A.1 `extensions`](#a1-extensions)
  - [A.2 `checkConstraints`](#a2-checkconstraints)
  - [A.3 `expressionIndexes`](#a3-expressionindexes)
  - [A.4 `exclusionConstraints`](#a4-exclusionconstraints)
  - [A.5 `immutable`](#a5-immutable)
- [Appendix B: Operations](#appendix-b-operations)
- [Appendix C: Ownership, naming, and markers](#appendix-c-ownership-naming-and-markers)
- [Appendix D: Diagnostic codes](#appendix-d-diagnostic-codes)
- [Appendix E: Error codes](#appendix-e-error-codes)
- [Appendix F: `SqlConnection` adapters](#appendix-f-sqlconnection-adapters)
- [Appendix G: Exports](#appendix-g-exports)

## Why it exists

Prisma 7 manages tables, foreign keys, plain-column B-tree indexes, partial unique indexes, `GIN`, and `BRIN` in `schema.prisma`, and it treats any plain-column index it does not know about as drift. It ignores the following on both `prisma db push` and `prisma migrate diff`:

| Construct | Prisma 7 | This library |
| --- | --- | --- |
| PostgreSQL extensions | Only through the `postgresqlExtensions` preview | `extensions` |
| `CHECK` constraints | Not expressible | `checkConstraints` |
| Indexes over expressions (`lower("email")`, PostGIS points from JSON) | Not expressible | `expressionIndexes` |
| PostgreSQL `EXCLUDE` constraints | Not expressible | `exclusionConstraints` |
| Triggers | Not expressible | `immutable` (the one trigger pattern this library ships) |

Rule of thumb: **if `schema.prisma` can express it, declare it there.** Plain-column indexes in particular must stay in `schema.prisma`; the library refuses to create one (see [`plainColumnIndex`](#appendix-e-error-codes)).

## Quick start

```ts
// db/ddl.ts
import { defineDdl } from '@inixiative/prisma-ddl/postgresql';

export const ddl = defineDdl({
  namespace: 'app',
  extensions: ['pg_trgm', 'btree_gist'],
  tables: {
    Wallet: {
      checkConstraints: {
        nonnegativeBalance: `"balance" >= 0`,
      },
    },
    User: {
      expressionIndexes: {
        emailLower: { expression: `lower("email")`, unique: true, where: `"deletedAt" IS NULL` },
        nameTrgm: { method: 'gin', expression: `lower("name")`, operatorClass: 'gin_trgm_ops' },
      },
    },
    Booking: {
      exclusionConstraints: {
        noRoomOverlap: { elements: [`"roomId" WITH =`, `tstzrange("startsAt", "endsAt") WITH &&`] },
      },
    },
    AuditLog: {
      immutable: {
        allowWhenSetting: { setting: 'app.allowAuditPurge', operations: ['delete'] },
      },
    },
  },
});
```

`conn` below is a [`SqlConnection`](#appendix-f-sqlconnection-adapters): an object with `query(sql)` and `execute(sql)`.

### Development and tests: `db push`

```ts
await ddl.ensureExtensions(conn); // CREATE EXTENSION IF NOT EXISTS … (so Prisma-native gin_trgm_ops indexes work)
// run: prisma db push
await ddl.sync(conn);             // create / repair managed objects
await ddl.verifyOrThrow(conn);    // throw DdlError('verificationFailed') on any diagnostic
```

Re-running `prisma db push` keeps every managed object, and `prisma migrate diff --exit-code` reports no drift (PostgreSQL integration test).

### Launched apps: `migrate`

```ts
// Baseline (first migration): Prisma's full diff plus every managed object.
//   prisma migrate diff --from-empty --to-schema ./schema.prisma --script > prisma.sql
const baselineSql = ddl.composeMigrationSql(null, prismaSql);

// Every later migration: a handle for the spec as it was at the previous migration,
// a handle for the spec now, and the SQL Prisma generated for this migration.
const migrationSql = ddlNow.composeMigrationSql(ddlPrevious, prismaMigrationSql);

// Write the result to prisma/migrations/<name>/migration.sql, then:
//   prisma migrate deploy
await ddlNow.verifyOrThrow(conn);
```

`composeMigrationSql` puts extensions and drops of removed or changed objects **before** Prisma's SQL, and creates **after** it. Keep the previous spec available (a copy beside the migration, or rebuilt from version control) so the delta can be computed.

## Dialect support at a glance

| Object kind | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `extensions` | Yes; never dropped automatically | Not supported | Not supported |
| `checkConstraints` | Yes; `sync()` adds `NOT VALID` then `VALIDATE` by default | Yes; MySQL 8.0.16+ (MariaDB 10.2.1+); `NOT ENFORCED` is repaired | Not supported (needs a table rebuild) |
| `expressionIndexes` | `btree` / `gin` / `gist` / `hash`, `unique` (btree only), `where`, `operatorClass`, optional `CONCURRENTLY` | Functional key part, `unique`; MySQL 8.0.13+; not MariaDB | Expression index, `unique`, `where` |
| `exclusionConstraints` | Yes (`gist` / `spgist`, `where`) | Not supported | Not supported |
| `immutable` | One statement-level trigger blocking `UPDATE` / `DELETE` / `TRUNCATE`; exemptions via `allowTruncate` and `allowWhenSetting` | Two row-level triggers blocking `UPDATE` / `DELETE`; exemption via `allowWhenVariable` | Two row-level triggers blocking `UPDATE` / `DELETE`; no exemptions |
| Ownership record | Marker in `COMMENT ON …` (spec digest + catalog digest) | Marker in index `COMMENT` and trigger body; checks by name only | Name only |

Version notes: the MySQL minimums are read from `SELECT VERSION()` at `sync()` / `verify()` time and fail with `unsupportedDialectFeature`. SQLite needs 3.9+ for expression indexes; the library does not check the SQLite version.

## Engine settings (PostgreSQL)

Two PostgreSQL-only switches change how statements run. Both can be overridden per call.

| Setting | Default | What it changes | Per-call override |
| --- | --- | --- | --- |
| `concurrentIndexes` | `false` | `sync()` creates, rebuilds, replaces, and prunes managed expression indexes with `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` (no write lock on the table, but the connection must not be inside a transaction). `composeMigrationSql()` rewrites Prisma's own `CREATE [UNIQUE] INDEX` statements on tables that the migration does not create or alter into `CREATE … INDEX IF NOT EXISTS`, so `prebuildConcurrentPrismaIndexes()` can build them `CONCURRENTLY` before `prisma migrate deploy` and the migration's statement becomes a no-op. Managed expression indexes inside migrations are never `CONCURRENTLY`. | `sync(conn, { concurrentIndexes })`, `composeMigrationSql(prev, sql, { concurrentIndexes })` |
| `stagedCheckValidation` | `true` | `sync()` adds new check constraints as `NOT VALID` (brief `ACCESS EXCLUSIVE` lock, no table scan), then runs `VALIDATE CONSTRAINT` (scans existing rows under `SHARE UPDATE EXCLUSIVE`, so reads and writes continue). With `false`, `ADD CONSTRAINT` scans the table while holding `ACCESS EXCLUSIVE`. Migrations always use the single non-staged `ADD CONSTRAINT`. | `sync(conn, { stagedCheckValidation })` |

The process-wide defaults are currently set with `configureDdl` / `withDdlConfig` / `ddlConfig` / `resetDdlConfig` from `/postgresql`; that API is being replaced by the shared `@inixiative/globals` engine-globals contract.

---

## Appendix A: Object catalog

### A.0 The spec: `defineDdl()` input

Each dialect's `defineDdl(input)` validates the spec immediately (bad input throws `DdlError` at definition time) and returns a frozen **handle** whose methods are listed in [Appendix B](#appendix-b-operations).

| Key | Type | Default | PostgreSQL | MySQL | SQLite | Meaning |
| --- | --- | --- | --- | --- | --- | --- |
| `namespace` | `string` | required | Yes | Yes | Yes | Letters and digits, starting with a letter (`^[A-Za-z][A-Za-z0-9]*$`, no `_`). Scopes generated names and markers, so several specs can share one database. |
| `schema` | `string` | `'public'` (PostgreSQL); the connection's `DATABASE()` (MySQL) | Yes | Yes | No | Target schema / database. On MySQL, when set, every statement is qualified with it. |
| `extensions` | `string[]` | `[]` | Yes | No | No | See [A.1](#a1-extensions). |
| `tables` | `Record<string, TableDdl>` | `{}` | Yes | Yes | Yes | Keyed by **physical table name** (the `@@map` name if the model is mapped). |

Per-table keys (`TableDdl`):

| Key | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `checkConstraints` | Yes | Yes | No |
| `expressionIndexes` | Yes | `expression` and `unique` only | `expression`, `unique`, `where` |
| `exclusionConstraints` | Yes | No | No |
| `immutable` | `true` or `{ allowTruncate?, allowWhenSetting? }` | `true` or `{ allowWhenVariable? }` | `true` only |

Rules that apply to every kind:

- **Object keys** (the names inside `checkConstraints`, `expressionIndexes`, `exclusionConstraints`) must match `^[A-Za-z_][A-Za-z0-9_$]*$`. The key becomes part of the database object name and the marker. Renaming a key drops the old object and creates a new one.
- **SQL strings are inserted verbatim** (trimmed). They are not parameterised; only use trusted, source-controlled text. Empty strings and strings containing a NUL byte are rejected.
- **Unknown keys are rejected** with `unsupportedDialectFeature`, including typos and options that belong to another dialect.
- **Generated names must not collide.** Two declarations that produce the same database name in the same database namespace throw `invalidDefinition` (for example an exclusion constraint and an expression index with the same key on one PostgreSQL table, because an exclusion constraint also creates an index of that name).

### A.1 `extensions`

**What it is.** PostgreSQL extensions the schema depends on (`pg_trgm`, `btree_gist`, `postgis`, `citext`, …). Declare them here when Prisma-native indexes or managed objects need an operator class, type, or function from an extension, and you are not using Prisma's `postgresqlExtensions` preview.

**Shape.**

| Key | Type | Default | Dialects | Notes |
| --- | --- | --- | --- | --- |
| `extensions` | `string[]` | `[]` | PostgreSQL | Names are de-duplicated and kept in declared order. No version or target-schema option; the extension installs into the default schema per PostgreSQL rules. |

**Example.**

```ts
defineDdl({ namespace: 'app', extensions: ['pg_trgm', 'btree_gist', 'postgis'] });
```

**Operations.**

| Operation | Behavior |
| --- | --- |
| `ensureExtensions()` | Runs `CREATE EXTENSION IF NOT EXISTS "<name>";` for each extension, in order. Run it before `prisma db push`. The connecting role must be allowed to create the extension. |
| `sync()` | Calls `ensureExtensions()` first, every time. |
| `verify()` | Emits `missing` (kind `extension`) for each declared extension not in `pg_extension`. |
| `composeMigrationSql()` / `migrationSqlParts()` | Puts `CREATE EXTENSION IF NOT EXISTS` in `before` for every extension in the current spec that is not in `previous` (all of them for a baseline). |
| `prebuildConcurrentPrismaIndexes()` | Calls `ensureExtensions()` first. |
| Removal, `prune`, `dropManaged()` | **Never dropped.** Removing an extension from the spec emits nothing; other objects (or other apps) may depend on it. Drop it yourself if you mean to. |

```sql
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "btree_gist";
```

### A.2 `checkConstraints`

**What it is.** A rule every row of one table must satisfy, enforced by the database on every `INSERT` and `UPDATE`. Use it for invariants that must hold no matter which code path writes the row. Prisma cannot declare checks.

**What you can express.** Any boolean SQL expression over the columns of the **same row**. The constraint passes when the expression is `TRUE` **or `NULL`** (standard SQL), so add `"col" IS NOT NULL` (or make the column required) when `NULL` must fail. It cannot look at other rows or other tables (no subqueries).

| Kind of check | PostgreSQL | MySQL |
| --- | --- | --- |
| Range / sign | `"balance" >= 0` | `` `balance` >= 0 `` |
| Enum by value | `"status" IN ('open', 'closed', 'void')` | `` `status` IN ('open', 'closed', 'void') `` |
| Cross-column comparison | `"endsAt" > "startsAt"` | `` `endsAt` > `startsAt` `` |
| Conditional requirement | `"kind" <> 'card' OR "last4" IS NOT NULL` | `` `kind` <> 'card' OR `last4` IS NOT NULL `` |
| Exactly one of several | `num_nonnulls("userId", "orgId") = 1` | `` (`userId` IS NULL) + (`orgId` IS NULL) = 1 `` |
| Pattern (regex) | `"email" ~* '^[^@ ]+@[^@ ]+$'` | `` REGEXP_LIKE(`email`, '^[^@ ]+@[^@ ]+$') `` |
| Pattern (`LIKE`) | `"sku" LIKE 'SKU-%'` | `` `sku` LIKE 'SKU-%' `` |
| Length | `char_length("handle") BETWEEN 3 AND 30` | `` CHAR_LENGTH(`handle`) BETWEEN 3 AND 30 `` |
| JSON shape | `jsonb_typeof("meta" -> 'tags') = 'array'` | `` JSON_TYPE(`meta` -> '$.tags') = 'ARRAY' `` |
| JSON key present | `"meta" ? 'version'` | `` JSON_CONTAINS_PATH(`meta`, 'one', '$.version') `` |

Engine limits: PostgreSQL requires immutable functions in a check. MySQL rejects non-deterministic functions (`NOW()`, `RAND()`, …), subqueries, stored functions, user variables, `AUTO_INCREMENT` columns, and columns used by a foreign key's `ON UPDATE` / `ON DELETE` referential action.

**Shape.** `checkConstraints: Record<key, expression>`.

| Part | Type | Default | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- | --- | --- |
| key | identifier (`^[A-Za-z_][A-Za-z0-9_$]*$`) | required | Yes | Yes | No |
| value | `string` (boolean SQL expression) | required | Yes | Yes | No |

**Examples.**

```ts
// PostgreSQL
Invoice: {
  checkConstraints: {
    nonnegativeAmount: `"amount" >= 0`,
    validPeriod: `"endsAt" > "startsAt"`,
    knownStatus: `"status" IN ('draft', 'sent', 'paid')`,
  },
},

// MySQL
Invoice: {
  checkConstraints: {
    nonnegativeAmount: '`amount` >= 0 AND `tax` >= 0',
    notForbiddenNote: "`note` != 'O''Reilly'",
  },
},
```

**Per-dialect behavior.**

- **PostgreSQL.** `sync()` stages new checks by default ([Engine settings](#engine-settings-postgresql)). The ownership marker is stamped right after `ADD CONSTRAINT … NOT VALID`, before `VALIDATE`, so if validation fails (existing rows violate the rule) the constraint stays in place as `NOT VALID`, still owned: new and updated rows are already checked, `verify()` reports `unvalidated`, and after you fix the rows the next `sync()` runs `VALIDATE` and reports it under `repaired`. The failed `sync()` throws the database's own error, not a `DdlError`.
- **MySQL.** Checks are enforced from 8.0.16 (MariaDB from 10.2.1); older servers fail with `unsupportedDialectFeature`. A check switched to `NOT ENFORCED` (for example `ALTER TABLE … ALTER CHECK … NOT ENFORCED`) is reported as `notEnforced` and `sync()` repairs it by dropping and re-adding it, which re-validates every row. MySQL rewrites check text when it stores it (extra parentheses, backticks, `_utf8mb4` introducers, `->>` expanded to `json_unquote(json_extract(…))`); drift detection normalises both sides before comparing, so these rewrites are not drift. MySQL check names are unique per database and cannot carry a comment, so ownership is by generated name only.
- **SQLite.** Not supported. SQLite's `ALTER TABLE` cannot add a `CHECK` constraint; adding one means rebuilding the table, which is Prisma's job. Declaring `checkConstraints` is a type error and throws `unsupportedDialectFeature`.

**Operations.**

| Operation | PostgreSQL | MySQL |
| --- | --- | --- |
| `sync()`: missing | Staged: `ADD … NOT VALID`, stamp marker, `VALIDATE`, re-stamp. Unstaged: `ADD`, stamp. → `created` | `ADD CONSTRAINT … CHECK (…)` → `created` |
| `sync()`: matches | → `unchanged` | → `unchanged` |
| `sync()`: `NOT VALID` / `NOT ENFORCED` but otherwise matches | `VALIDATE CONSTRAINT`, re-stamp → `repaired` | `DROP CHECK`, `ADD CONSTRAINT` → `repaired` |
| `sync()`: declaration changed or edited out of band | `managedDrift` error; with `replaceChanged: true`: drop, then install as for missing → `replaced` | Same (`DROP CHECK`, `ADD CONSTRAINT`) |
| `sync()`: same name exists without marker | `unmanagedConflict` error | (no marker possible; treated as owned) |
| `sync({ prune: true })` | Drops owned checks no longer declared → `pruned` | Drops checks whose name starts with `ixddl_<namespace>_` and are no longer declared → `pruned` |
| `verify()` codes | `missing`, `unvalidated`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan` | `missing`, `notEnforced`, `catalogDrift`, `orphan` |
| Migration `before` (removed or changed) | `ALTER TABLE … DROP CONSTRAINT IF EXISTS …;` | `ALTER TABLE … DROP CHECK …;` |
| Migration `after` (added or changed) | `ALTER TABLE … ADD CONSTRAINT … CHECK (…);` (never `NOT VALID`) + marker block | `ALTER TABLE … ADD CONSTRAINT … CHECK (…);` |
| `dropManaged()` | Drops every owned check | Drops every check whose name has the namespace prefix |

```sql
-- PostgreSQL sync(), staged (marker blocks abridged; see Appendix C)
ALTER TABLE "public"."Wallet" ADD CONSTRAINT "ixddl_app_Wallet_nonnegativeBalance" CHECK ("balance" >= 0) NOT VALID;
DO $ixddl$ … COMMENT ON CONSTRAINT … IS 'prisma-ddl:v1:app:check:nonnegativeBalance:<specDigest>:<md5>' … $ixddl$;
ALTER TABLE "public"."Wallet" VALIDATE CONSTRAINT "ixddl_app_Wallet_nonnegativeBalance";
DO $ixddl$ … $ixddl$;  -- re-stamp: the catalog definition no longer says NOT VALID

-- MySQL
ALTER TABLE `Invoice` ADD CONSTRAINT `ixddl_app_Invoice_nonnegativeAmount` CHECK (`amount` >= 0);
ALTER TABLE `Invoice` DROP CHECK `ixddl_app_Invoice_nonnegativeAmount`;
```

### A.3 `expressionIndexes`

**What it is.** An index over the result of an expression rather than a bare column: case-insensitive lookups (`lower("email")`), a value pulled out of JSON, a PostGIS geometry built from columns, a trigram index over a normalised string. With `unique: true` it enforces uniqueness of the expression (for example case-insensitive unique emails). Use `schema.prisma` for every index over plain columns, including Prisma's native `GIN` / `BRIN` / partial unique indexes; the library refuses to create an "expression" index that turns out to be a plain column, because Prisma would treat it as its own and drop it.

Each declaration is one index with **one** key expression.

**Shape.**

| Option | Type | Default | PostgreSQL | MySQL | SQLite | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `expression` | `string` | required | Yes | Yes | Yes | Must not reduce to a bare column. |
| `unique` | `boolean` | `false` | Yes (only with `method: 'btree'`) | Yes | Yes | |
| `where` | `string` | none | Yes | No | Yes | Partial index predicate. |
| `method` | `'btree' \| 'gin' \| 'gist' \| 'hash'` | `'btree'` | Yes | No | No | |
| `operatorClass` | `string` | none | Yes | No | No | Applies to the expression; may be schema-qualified (`extensions.gin_trgm_ops`). Pattern `^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$`. |

**Examples.**

```ts
// PostgreSQL
User: {
  expressionIndexes: {
    emailLower: { expression: `lower("email")`, unique: true, where: `"deletedAt" IS NULL` },
    nameTrgm: { method: 'gin', expression: `lower("name")`, operatorClass: 'gin_trgm_ops' },
    tenantKey: { method: 'hash', expression: `("meta" ->> 'tenantKey')` },
  },
},
Address: {
  expressionIndexes: {
    geoGist: {
      method: 'gist',
      expression: `ST_SetSRID(ST_MakePoint(("geo"->>'lng')::double precision, ("geo"->>'lat')::double precision), 4326)`,
    },
  },
},

// MySQL
Invoice: { expressionIndexes: { emailLower: { expression: 'LOWER(`email`)', unique: true } } },

// SQLite
User: {
  expressionIndexes: {
    emailLower: { expression: 'lower("email")', unique: true, where: '"deletedAt" IS NULL' },
  },
},
```

**Plain-column guard.** After creating the index, the library asks the catalog whether it really has an expression key: PostgreSQL `pg_index.indexprs IS NOT NULL`, MySQL `information_schema.STATISTICS.EXPRESSION IS NOT NULL` (MySQL also refuses up front with `ER_FUNCTIONAL_INDEX_ON_FIELD`), SQLite `PRAGMA index_xinfo` row with `cid = -2`. If not, it drops the index and throws `plainColumnIndex`. So `expression: '"email"'` fails, while `lower("email")` succeeds.

**Per-dialect behavior.**

- **PostgreSQL.** With `concurrentIndexes`, `sync()` uses `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY`. An interrupted concurrent build leaves an `INVALID` index; `verify()` reports `invalidIndex`, and the next `sync()` drops and rebuilds it (`repaired`) as long as it is unowned-but-uncommented (the state an interrupted build leaves) or carries this namespace's marker. This repair happens even without `replaceChanged`.
- **MySQL.** Functional key parts need 8.0.13+. MariaDB has no functional key parts and fails with `unsupportedDialectFeature` (use a generated column in `schema.prisma` instead). No partial indexes.
- **SQLite.** Supports `unique` and `where`. Expressions may only use deterministic functions and columns of the indexed table (SQLite rules).

**Operations.**

| Operation | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `sync()`: missing | `CREATE [UNIQUE] INDEX [CONCURRENTLY] …`, guard, stamp marker → `created` | `CREATE [UNIQUE] INDEX … ((expr)) COMMENT '<marker>'`, guard → `created` | `CREATE [UNIQUE] INDEX … ((expr)) [WHERE …]`, guard → `created` |
| `sync()`: matches | → `unchanged` | → `unchanged` | → `unchanged` |
| `sync()`: `INVALID` | Drop + rebuild → `repaired` | n/a | n/a |
| `sync()`: changed or edited out of band | `managedDrift`; with `replaceChanged`: drop then create → `replaced` | Same | Same |
| `sync()`: same name taken by an unowned index | `unmanagedConflict` (no marker, or on another table) | `unmanagedConflict` (no marker; index names are per table in MySQL) | `unmanagedConflict` (on another table only; ownership is by name) |
| `sync()`: same name, no expression key | `plainColumnIndex` error | `plainColumnIndex` error | `plainColumnIndex` error |
| `sync({ prune: true })` | Drops owned indexes no longer declared | Drops marked indexes no longer declared | Drops prefixed indexes no longer declared |
| `verify()` codes | `missing`, `invalidIndex`, `plainColumnIndex`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan` | `missing`, `plainColumnIndex`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan` | `missing`, `plainColumnIndex`, `unmanagedConflict`, `catalogDrift`, `orphan` |
| Migration `before` | `DROP INDEX IF EXISTS "schema"."name";` | `DROP INDEX … ON …;` | `DROP INDEX IF EXISTS "name";` |
| Migration `after` | `CREATE [UNIQUE] INDEX …` (never `CONCURRENTLY`) + guard/marker block | `CREATE [UNIQUE] INDEX … COMMENT '<marker>';` | `CREATE [UNIQUE] INDEX …;` |
| `dropManaged()` | Drops every owned index (not concurrently) | Drops every marked index | Drops every prefixed index |

Replacing an index is drop-then-create, so a `unique` index does not enforce uniqueness in between.

```sql
-- PostgreSQL
CREATE UNIQUE INDEX "ixddl_app_User_emailLower" ON "public"."User" USING btree ((lower("email"))) WHERE ("deletedAt" IS NULL);
CREATE INDEX "ixddl_app_User_nameTrgm" ON "public"."User" USING gin ((lower("name")) gin_trgm_ops);

-- MySQL
CREATE UNIQUE INDEX `ixddl_app_Invoice_emailLower` ON `Invoice` ((LOWER(`email`))) COMMENT 'prisma-ddl:v1:app:expressionIndex:emailLower:7309511830eed442';

-- SQLite
CREATE UNIQUE INDEX "ixddl_app_User_emailLower" ON "User" ((lower("email"))) WHERE ("deletedAt" IS NULL);
```

### A.4 `exclusionConstraints`

**What it is.** A PostgreSQL rule that no two rows may "conflict" by a set of operators: no two bookings of the same room with overlapping time ranges, no two active prices for the same product with overlapping validity. It generalises `UNIQUE` from `=` to any commutative operator such as `&&` (overlaps). PostgreSQL only.

Scalar equality inside a `gist` exclusion (`"roomId" WITH =`) needs the `btree_gist` extension; declare it in `extensions`.

**Shape.**

| Option | Type | Default | Dialects | Notes |
| --- | --- | --- | --- | --- |
| `elements` | `string[]` | required, non-empty | PostgreSQL | Each element is `<expression> WITH <operator>`, joined in order. |
| `method` | `'gist' \| 'spgist'` | `'gist'` | PostgreSQL | |
| `where` | `string` | none | PostgreSQL | Only rows matching the predicate take part. |

**Example.**

```ts
Booking: {
  exclusionConstraints: {
    noRoomOverlap: {
      elements: [`"roomId" WITH =`, `tstzrange("startsAt", "endsAt") WITH &&`],
      where: `"cancelledAt" IS NULL`,
    },
  },
},
```

**Operations.** Same reconciliation as PostgreSQL checks, without staging: an `EXCLUDE` constraint cannot be added `NOT VALID`, so `ADD CONSTRAINT` builds its index and checks existing rows while holding `ACCESS EXCLUSIVE`.

| Operation | Behavior |
| --- | --- |
| `sync()` | missing → `ADD CONSTRAINT … EXCLUDE …`, stamp → `created`; matches → `unchanged`; changed or edited out of band → `managedDrift`, or with `replaceChanged` drop + add → `replaced`; same name without marker → `unmanagedConflict`; `prune` drops owned, undeclared exclusions. |
| `verify()` codes | `missing`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan`. |
| Migration | `before`: `ALTER TABLE … DROP CONSTRAINT IF EXISTS …;` `after`: `ADD CONSTRAINT … EXCLUDE …;` + marker block. |
| `dropManaged()` | Drops every owned exclusion constraint. |

```sql
ALTER TABLE "public"."Booking" ADD CONSTRAINT "ixddl_app_Booking_noRoomOverlap" EXCLUDE USING gist ("roomId" WITH =, tstzrange("startsAt", "endsAt") WITH &&) WHERE ("cancelledAt" IS NULL);
```

### A.5 `immutable`

**What it is.** Makes a table append-only: rows can be inserted, but `UPDATE` and `DELETE` (and on PostgreSQL `TRUNCATE`) raise an error. Use it for audit logs, ledgers, event stores, and anything whose history must not be rewritten by application code. It is **guarded immutability**: it stops accidental and buggy writes from the application. It is not a privilege boundary; a role that can run arbitrary SQL can set the exemption, disable the trigger, or drop it. Use database roles and grants for that.

`INSERT` is never blocked.

#### What is blocked, per dialect

| Operation | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `UPDATE` | Blocked; exemptable (`allowWhenSetting`) | Blocked; exemptable (`allowWhenVariable`) | Blocked; no exemption |
| `DELETE` | Blocked; exemptable (`allowWhenSetting`) | Blocked; exemptable (`allowWhenVariable`) | Blocked; no exemption |
| `TRUNCATE` | Blocked; allowed by `allowTruncate: true` or exemptable (`allowWhenSetting`) | **Not blocked** (MySQL `TRUNCATE` does not fire triggers) | SQLite has no `TRUNCATE`; `DELETE FROM t` is blocked |
| Rows removed or changed by a foreign-key cascade | Not covered by this package's tests | **Not blocked** (cascades do not fire triggers in MySQL) | Not covered by this package's tests |
| `INSERT OR REPLACE` / `REPLACE` conflict delete | n/a | Not covered by this package's tests | **Not blocked** unless `PRAGMA recursive_triggers = ON` |
| Statement that matches zero rows | Blocked (statement-level trigger fires before any row) | Allowed (row-level) | Allowed (row-level) |

Error raised: PostgreSQL `RAISE EXCEPTION 'Table "AuditLog" is immutable (DELETE blocked)'`; MySQL `SIGNAL SQLSTATE '45000'` with the same message; SQLite `RAISE(ABORT, …)` with the same message.

#### Shape

| Form | Type | Default | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- | --- | --- |
| Strict | `true` | — | Yes | Yes | Yes (only form) |
| `allowTruncate` | `boolean` | `false` | Yes | No | No |
| `allowWhenSetting` | `{ setting: string; operations: ('update' \| 'delete' \| 'truncate')[] }` | none | Yes | No | No |
| `allowWhenVariable` | `{ variable: string; operations: ('update' \| 'delete')[] }` | none | No | Yes | No |

`operations` must be a non-empty array of known operations (duplicates are removed). `allowTruncate: true` together with `'truncate'` in `allowWhenSetting.operations` throws `invalidDefinition`. On PostgreSQL, `immutable: {}` is the same as `true`.

#### Exemptions (cutouts)

There are exactly three ways to let a write through an immutable table. Each is part of the declaration, so it shows up in review and in the spec digest; changing it is drift like any other change.

**1. Strict: `immutable: true`.** No exemptions. On PostgreSQL this blocks `UPDATE`, `DELETE`, and `TRUNCATE`; on MySQL and SQLite `UPDATE` and `DELETE`.

```ts
AuditLog: { immutable: true },
```

**2. PostgreSQL `allowTruncate: true`.** Removes `TRUNCATE` from the trigger's events, so `TRUNCATE` always works (for test database resets) while `UPDATE` and `DELETE` stay blocked. It is unconditional: any caller can truncate.

```ts
AuditLog: { immutable: { allowTruncate: true } },
```

**3a. PostgreSQL `allowWhenSetting: { setting, operations }`.** The listed operations are allowed only while the configuration parameter `setting` equals the exact string `'on'` in the current session. Everything else stays blocked, including operations not listed. Use a two-part name (`app.allowAuditPurge`); PostgreSQL only accepts custom parameters that contain a dot. Set it with `SET LOCAL` inside an explicit transaction so it ends with the transaction:

```ts
AuditLog: {
  immutable: {
    allowWhenSetting: { setting: 'app.allowAuditPurge', operations: ['delete'] },
  },
},
```

```sql
BEGIN;
SET LOCAL app.allowAuditPurge = 'on';
DELETE FROM "AuditLog" WHERE "createdAt" < now() - interval '400 days';
COMMIT;
```

Run all three statements on the same connection (a `pg` `PoolClient`, or an interactive transaction). With a pool, a plain session-level `SET app.allowAuditPurge = 'on'` stays on that connection after it is returned to the pool and silently exempts the next request that borrows it. In the example above, `UPDATE` would still fail inside the transaction because only `'delete'` is listed.

**3b. MySQL `allowWhenVariable: { variable, operations }`.** The listed operations are allowed only while the user variable `@<variable>` equals `1` (the trigger tests `@variable <=> 1`; `TRUE` also works). `variable` is written without the `@` and must match `^[A-Za-z_][A-Za-z0-9_$]*$`.

```ts
AuditLog: {
  immutable: {
    allowWhenVariable: { variable: 'appAllowAuditPurge', operations: ['delete'] },
  },
},
```

```sql
SET @appAllowAuditPurge = 1;
DELETE FROM `AuditLog` WHERE `createdAt` < NOW() - INTERVAL 400 DAY;
SET @appAllowAuditPurge = NULL;
```

User variables belong to the connection and are not reset by `COMMIT` or `ROLLBACK`. Take a dedicated connection from the pool (`pool.getConnection()`), and reset the variable in a `finally` block before releasing it. Remember that `TRUNCATE TABLE` and foreign-key cascades bypass the triggers entirely, exempt or not.

**SQLite.** Only `immutable: true`. SQLite has no session variables and no `TRUNCATE`, so there is no exemption. Any object form throws `unsupportedDialectFeature`. Removing rows from an immutable SQLite table means removing the triggers first, which is a schema change (for example `dropManaged()` then `sync()`), not a runtime switch. Also note that `INSERT OR REPLACE` deletes the conflicting row without firing `BEFORE DELETE` triggers unless `PRAGMA recursive_triggers = ON` is set on the connection.

#### Generated objects

| Dialect | Objects | Names |
| --- | --- | --- |
| PostgreSQL | One PL/pgSQL function and one `BEFORE UPDATE OR DELETE [OR TRUNCATE] … FOR EACH STATEMENT` trigger. Both carry the marker. | `ixddl_<ns>_<Table>_immutable_fn`, `ixddl_<ns>_<Table>_immutable_trg` |
| MySQL | `BEFORE UPDATE` and `BEFORE DELETE` `FOR EACH ROW` triggers; the marker is a comment at the start of each body. | `ixddl_<ns>_<Table>_immutable_u`, `…_immutable_d` |
| SQLite | `BEFORE UPDATE` and `BEFORE DELETE` triggers. | `ixddl_<ns>_<Table>_immutable_u`, `…_immutable_d` |

```sql
-- PostgreSQL trigger function body for allowWhenSetting { setting: 'app.allowAuditPurge', operations: ['delete'] }
BEGIN
  IF TG_OP IN ('DELETE') AND pg_catalog.current_setting('app.allowAuditPurge', true) = 'on' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'Table "%" is immutable (% blocked)', TG_TABLE_NAME, TG_OP;
END;

CREATE TRIGGER "ixddl_app_AuditLog_immutable_trg" BEFORE UPDATE OR DELETE OR TRUNCATE ON "public"."AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."ixddl_app_AuditLog_immutable_fn"();

-- MySQL
CREATE TRIGGER `ixddl_app_AuditLog_immutable_u` BEFORE UPDATE ON `AuditLog` FOR EACH ROW
  BEGIN /* prisma-ddl:v1:app:immutable:immutable_update:8909f648712e2bcd */ SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Table "AuditLog" is immutable (UPDATE blocked)'; END;
CREATE TRIGGER `ixddl_app_AuditLog_immutable_d` BEFORE DELETE ON `AuditLog` FOR EACH ROW
  BEGIN /* prisma-ddl:v1:app:immutable:immutable_delete:8909f648712e2bcd */ IF NOT (@appAllowAuditPurge <=> 1) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Table "AuditLog" is immutable (DELETE blocked)'; END IF; END;

-- SQLite
CREATE TRIGGER "ixddl_app_AuditLog_immutable_u" BEFORE UPDATE ON "AuditLog" BEGIN SELECT RAISE(ABORT, 'Table "AuditLog" is immutable (UPDATE blocked)'); END;
CREATE TRIGGER "ixddl_app_AuditLog_immutable_d" BEFORE DELETE ON "AuditLog" BEGIN SELECT RAISE(ABORT, 'Table "AuditLog" is immutable (DELETE blocked)'); END;
```

#### Operations

**PostgreSQL install block.** Creating, replacing, and repairing the trigger all run one `DO` block, in `sync()` and in migrations alike. Inside one statement it locks the table `IN SHARE ROW EXCLUSIVE MODE`, refuses to continue if a function of the generated name exists without this namespace's marker, optionally drops the old trigger (after checking its marker), runs `CREATE OR REPLACE FUNCTION` and `CREATE TRIGGER`, and stamps both with a marker whose catalog digest covers the trigger definition and the function's language, `SET` options, and source. Because replacement happens inside that one block, the table is never unprotected during a policy change.

| Operation | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `sync()`: missing | Install block → `created` (one name: the trigger) | Create both triggers → `created` (two names) | Create both triggers → `created` (two names) |
| `sync()`: matches | → `unchanged` | → `unchanged` | → `unchanged` |
| `sync()`: trigger disabled (`ALTER TABLE … DISABLE TRIGGER`) | Install block with drop → `repaired` | n/a | n/a |
| `sync()`: policy changed, or function/trigger edited out of band (`WHEN (false)`, `ALTER FUNCTION … SET app.allowAuditPurge = 'on'`, new body) | `managedDrift`; with `replaceChanged`: install block with drop → `replaced` | `managedDrift`; with `replaceChanged`: drop + create each trigger → `replaced` | `managedDrift`; with `replaceChanged`: drop + create → `replaced` |
| `sync()`: name taken without marker | `unmanagedConflict` (trigger or function) | `unmanagedConflict` (also if on another table) | `unmanagedConflict` only if on another table |
| `sync({ prune: true })` | Drops owned, undeclared triggers and their owned functions, then owned orphan functions | Drops marked, undeclared triggers | Drops prefixed, undeclared triggers |
| `verify()` codes | `missing`, `disabledTrigger`, `unmanagedConflict` (trigger or function), `specDrift`, `catalogDrift`, `orphan` | `missing`, `unmanagedConflict`, `catalogDrift`, `orphan` | `missing`, `unmanagedConflict`, `catalogDrift`, `orphan` |
| Migration `before` (removed) | `DROP TRIGGER IF EXISTS …;` + a `DO` block that drops the function only if it carries the marker | `DROP TRIGGER IF EXISTS …;` ×2 | `DROP TRIGGER IF EXISTS …;` ×2 |
| Migration `after` (added or changed) | Install block (changed policies are replaced inside it; nothing in `before`) | Changed: drops in `before`, `CREATE TRIGGER` ×2 in `after` | `CREATE TRIGGER` ×2 (SQLite has only one policy, so it never "changes") |
| `dropManaged()` | Drops owned triggers and owned functions | Drops marked triggers | Drops prefixed triggers |

On MySQL, a change of `allowWhenVariable` changes the marker in both trigger bodies, so `verify()` reports it as `catalogDrift` on each trigger.

---

## Appendix B: Operations

### Handle methods

| Method | PostgreSQL | MySQL | SQLite | Returns |
| --- | --- | --- | --- | --- |
| `ensureExtensions(conn)` | Yes | — | — | `Promise<void>` |
| `sync(conn, options?)` | Yes | Yes | Yes | `Promise<SyncResult>` |
| `verify(conn)` | Yes | Yes | Yes | `Promise<VerifyResult>` |
| `verifyOrThrow(conn)` | Yes | Yes | Yes | `Promise<void>` |
| `dropManaged(conn)` | Yes | Yes | Yes | `Promise<readonly string[]>` (dropped names) |
| `migrationSqlParts(previous)` | Yes | Yes | Yes | `{ before: string; after: string }` |
| `composeMigrationSql(previous, prismaSql?, options?)` | Yes (`options: { concurrentIndexes? }`) | Yes (no `options`) | Yes (no `options`) | `string` |
| `prebuildConcurrentPrismaIndexes(conn, pendingMigrationSqls)` | Yes | — | — | `Promise<{ created; repaired; skipped }>` |

Handle properties: `dialect`, `namespace`; `schema` (PostgreSQL always, MySQL when given); `extensions` (PostgreSQL).

### `sync(conn, options?)`

Brings the live database in line with the spec. Statements run one at a time through `conn.execute`, not inside a transaction the library opens; if one fails, earlier ones stay applied and the error propagates. Re-running is safe.

Order: PostgreSQL runs `ensureExtensions`, reads the catalog once, then handles checks, expression indexes, exclusion constraints, immutable tables, and finally `prune`. MySQL handles checks, indexes, triggers, then `prune`. SQLite handles indexes, triggers, then `prune`.

| Option | Type | Default | Dialects | Effect |
| --- | --- | --- | --- | --- |
| `replaceChanged` | `boolean` | `false` | All | Drop and recreate owned objects whose declaration changed or that were edited out of band. Without it those objects throw `managedDrift` and `sync()` stops. |
| `prune` | `boolean` | `false` | All | Drop owned objects in this namespace that are no longer declared. Off by default so switching branches against a shared database never silently removes invariants. Extensions are never pruned. |
| `concurrentIndexes` | `boolean` | engine setting (`false`) | PostgreSQL | See [Engine settings](#engine-settings-postgresql). |
| `stagedCheckValidation` | `boolean` | engine setting (`true`) | PostgreSQL | See [Engine settings](#engine-settings-postgresql). |

`SyncResult` lists generated object names by outcome: `created`, `replaced`, `repaired` (PostgreSQL `VALIDATE`, invalid-index rebuild, disabled-trigger reinstall; MySQL `NOT ENFORCED` re-add; always empty on SQLite), `pruned`, `unchanged`.

### `verify(conn)` and `verifyOrThrow(conn)`

`verify` reads the catalog and returns `{ ok, diagnostics }`. It makes no changes. Each diagnostic is `{ code, kind, name, table?, message }`, where `kind` is one of `extension`, `check`, `expressionIndex`, `exclusion`, `immutable`. Codes are listed in [Appendix D](#appendix-d-diagnostic-codes). `verifyOrThrow` throws `DdlError('verificationFailed')` whose message lists every diagnostic as `[code] message`.

### `migrationSqlParts(previous)` and `composeMigrationSql(previous, prismaSql?, options?)`

Both compute the delta between `previous` and the current spec; `previous = null` means "everything", for a baseline.

`previous` must be a handle from the same dialect's `defineDdl` with the same `namespace` and `schema`; otherwise `invalidDefinition`.

| Change between `previous` and now | `before` (runs before Prisma's SQL) | `after` (runs after Prisma's SQL) |
| --- | --- | --- |
| New PostgreSQL extension | `CREATE EXTENSION IF NOT EXISTS` | — |
| Object removed | Drop | — |
| Object added | — | Create (+ marker block on PostgreSQL) |
| Object changed (spec digest differs) | Drop | Create |
| PostgreSQL immutable policy changed | — | Install block that replaces atomically |
| Unchanged | — | — |
| SQLite table rebuilt by Prisma (`DROP TABLE` / `ALTER TABLE … RENAME TO`) — `composeMigrationSql` only | — | Re-create that table's indexes and triggers, even if unchanged |

Drops go before Prisma's SQL so they still succeed when the same migration drops or renames the table, or when one kind replaces another under the same generated name. Within `before`, drops run immutable → indexes → exclusions → checks; within `after`, creates run checks → indexes → exclusions → immutable.

`composeMigrationSql` returns `before`, then Prisma's SQL, then `after`. A leading `CREATE SCHEMA IF NOT EXISTS …;` from Prisma stays first. On PostgreSQL with `concurrentIndexes`, it also rewrites Prisma's index statements as described in [Engine settings](#engine-settings-postgresql).

Migration SQL differs from `sync()` in three ways: PostgreSQL checks are added in one `ADD CONSTRAINT` (no `NOT VALID`), managed indexes are never `CONCURRENTLY`, and there is no live catalog to compare against, so a name collision surfaces as a database error when the migration runs (the PostgreSQL immutable block raises `… already exists without prisma-ddl ownership`).

The PostgreSQL path is tested end to end through `prisma migrate deploy` (baseline, removals, concurrent prebuild, shadow-database replay). MySQL and SQLite composed scripts are tested by executing them directly against the database.

### `dropManaged(conn)`

Drops every object this namespace owns, whether or not it is still declared: PostgreSQL triggers and their functions, then remaining owned functions, indexes, and constraints; MySQL marked triggers, marked indexes, prefixed checks; SQLite prefixed triggers and indexes. Never drops extensions. Useful before a destructive dev `db push`.

### `ensureExtensions(conn)` (PostgreSQL)

See [A.1](#a1-extensions).

### `prebuildConcurrentPrismaIndexes(conn, pendingMigrationSqls)` (PostgreSQL)

Builds Prisma's own new indexes `CONCURRENTLY`, outside any transaction, before `prisma migrate deploy` runs. Pass the contents of the pending `migration.sql` files, in order. Requires migrations composed with `concurrentIndexes` so their index statements are `IF NOT EXISTS`.

1. Runs `ensureExtensions`.
2. Statements without `IF NOT EXISTS` are skipped. For each `CREATE [UNIQUE] INDEX IF NOT EXISTS` statement: skips it if the index has the managed prefix, its table is created or structurally altered in this or an earlier pending migration, or the same SQL drops it; skips it if the table does not exist yet.
3. Otherwise runs `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` with a schema-qualified table, then checks the result is valid and matches the pending statement (`created`). An existing valid, matching index is `skipped`; an existing invalid one is dropped concurrently and rebuilt (`repaired`).
4. Throws `unmanagedConflict` if an existing index or relation with that name does not match the pending statement (including primary-key indexes), or if an invalid index would be silently skipped by `IF NOT EXISTS` on a table the migration alters.

---

## Appendix C: Ownership, naming, and markers

### Generated names

Every object is named `ixddl_<namespace>_<Table>_<key>`, plus a suffix for immutable objects (`_trg` / `_fn` on PostgreSQL, `_u` / `_d` on MySQL and SQLite; the key is the literal `immutable`).

```
ixddl_app_Wallet_nonnegativeBalance
ixddl_app_AuditLog_immutable_trg
ixddl_app_VeryLongOrganizationMembershipTableName_very_832c8ee7   (truncated + hashed)
ixddl_app_Audit_Log_check_c9fae41f                                (table "Audit-Log": sanitised + hashed)
```

- Characters outside `[A-Za-z0-9_]` in the table name or key become `_`, and an 8-hex SHA-256 suffix is added so `Audit-Log` and `Audit_Log` stay distinct.
- If the name exceeds the dialect limit (PostgreSQL 63 bytes, MySQL 64, SQLite 128), the head is truncated and the same hash suffix is added. If the namespace alone leaves no room, `defineDdl` throws `invalidDefinition`.
- Namespaces cannot contain `_`, so the prefix `ixddl_<namespace>_` of one namespace is never a prefix of another's.

### Markers

Where the database can store a comment, the library records ownership and the declared spec:

```
prisma-ddl:v1:<namespace>:<kind>:<key>:<specDigest>[:<catalogDigest>]
```

- `kind` is `check`, `expressionIndex`, `exclusion`, or `immutable`.
- `specDigest`: first 16 hex characters of a SHA-256 over the normalised declaration (dialect, kind, table, key, and every option).
- `catalogDigest` (PostgreSQL only): MD5 of the definition PostgreSQL reports for the object (`pg_get_constraintdef`, `pg_get_indexdef`, or the trigger definition plus the function's language, `SET` options, and source), computed with `search_path = pg_catalog` so the caller's `search_path` does not matter.

| Dialect | Where the marker lives | How ownership is decided |
| --- | --- | --- |
| PostgreSQL | `COMMENT ON CONSTRAINT` / `INDEX` / `TRIGGER` / `FUNCTION` (5-part marker) | Name has the namespace prefix **and** a marker of the right namespace and kind |
| MySQL indexes | Index `COMMENT` (4-part) | Prefix + marker |
| MySQL triggers | `/* marker */` right after `BEGIN` in the body (4-part; key `immutable_update` / `immutable_delete`) | Prefix + marker |
| MySQL checks | none (MySQL cannot comment a check) | Prefix only |
| SQLite | none | Prefix only |

A PostgreSQL marker block, as emitted after every constraint (index and trigger blocks follow the same pattern):

```sql
DO $ixddl$
DECLARE _def pg_catalog.text; _old_sp pg_catalog.text := pg_catalog.current_setting('search_path');
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO STRICT _def
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
  WHERE n.nspname = 'public' AND r.relname = 'Wallet' AND c.conname = 'ixddl_app_Wallet_nonnegativeBalance';
  PERFORM pg_catalog.set_config('search_path', _old_sp, true);
  EXECUTE pg_catalog.format('COMMENT ON CONSTRAINT %I ON %I.%I IS %L', 'ixddl_app_Wallet_nonnegativeBalance', 'public', 'Wallet',
    'prisma-ddl:v1:app:check:nonnegativeBalance:1350a7e51a73d5cc:' || pg_catalog.md5(_def));
END;
$ixddl$;
```

The dollar-quote tag changes (`$ixddl_1$`, …) if the body would contain the default tag.

### Drift, conflicts, and orphans

| Term | Meaning |
| --- | --- |
| **Spec drift** | The owned object was created from a different declaration (marker's `specDigest` differs). You changed the spec. |
| **Catalog drift** | The declaration matches but the object itself was changed outside the library (PostgreSQL: catalog digest differs; MySQL and SQLite: the stored definition no longer matches the expected one). |
| **Unmanaged conflict** | An object with the generated name exists but the library does not own it (no marker, another namespace's marker, wrong kind, or on another table). The library never modifies or drops it. |
| **Orphan** | An object this namespace owns that is no longer declared. Reported by `verify()`, removed only by `sync({ prune: true })` or `dropManaged()`. |

Extensions are not owned objects: they have no marker, are never orphans, and are never dropped.

---

## Appendix D: Diagnostic codes

`DdlDiagnosticCode`, as returned in `verify().diagnostics`.

| Code | Meaning | Kinds and dialects that emit it | What `sync()` does |
| --- | --- | --- | --- |
| `missing` | Declared object not found. | All kinds; `extension` on PostgreSQL. On PostgreSQL an expression index of that name on a different table also counts as missing. | Creates it (`created`). Extensions: `CREATE EXTENSION IF NOT EXISTS`. A PostgreSQL index name taken on another table throws `unmanagedConflict`. |
| `specDrift` | Owned object built from a different declaration. | PostgreSQL `check`, `expressionIndex`, `exclusion`, `immutable`; MySQL `expressionIndex` (marker digest or uniqueness differs). | Throws `managedDrift`; with `replaceChanged: true` replaces it (`replaced`). |
| `catalogDrift` | Object changed outside the library. | PostgreSQL `check`, `expressionIndex`, `exclusion`, `immutable`; MySQL `check` (clause), `expressionIndex` (key parts), `immutable` (body, timing, event); SQLite `expressionIndex`, `immutable` (stored SQL). | Throws `managedDrift`; with `replaceChanged: true` replaces it (`replaced`). |
| `unvalidated` | Check exists as `NOT VALID`. | PostgreSQL `check`. | If otherwise unchanged: `VALIDATE CONSTRAINT` + re-stamp (`repaired`). Fails with the database error if rows still violate it. |
| `notEnforced` | Check is `NOT ENFORCED`. | MySQL `check`. | If the clause matches: drop + re-add (`repaired`). |
| `invalidIndex` | Index is `INVALID` (`indisvalid = false`), usually after an interrupted `CONCURRENTLY` build. | PostgreSQL `expressionIndex`. | Drops and rebuilds it (`repaired`), even without `replaceChanged`. |
| `plainColumnIndex` | Index of the generated name has no expression key. | `expressionIndex`, all dialects. | Throws `DdlError('plainColumnIndex')`. |
| `disabledTrigger` | Immutable trigger is disabled (`tgenabled` is not `O` or `A`). | PostgreSQL `immutable`. | If otherwise unchanged: reinstalls the trigger (`repaired`). |
| `unmanagedConflict` | Name taken by an object the library does not own. | PostgreSQL `check`, `expressionIndex`, `exclusion`, `immutable` (trigger or its function); MySQL `expressionIndex`, `immutable`; SQLite `expressionIndex`, `immutable` (object on another table). | Throws `DdlError('unmanagedConflict')`. Rename the key or remove the other object. |
| `orphan` | Owned object no longer declared. | PostgreSQL `check`, `exclusion`, `expressionIndex`, `immutable` (trigger or function); MySQL `check`, `expressionIndex`, `immutable`; SQLite `expressionIndex`, `immutable`. | Nothing by default; dropped with `prune: true` (`pruned`). |

---

## Appendix E: Error codes

Every error the library raises itself is a `DdlError` with a `code` (`DdlErrorCode`). `instanceof DdlError` works across ESM and CommonJS copies of the package. Database errors (a failed `VALIDATE`, a constraint violation while adding a check, a name collision inside a migration) are passed through unchanged.

| Code | Thrown when | How to fix |
| --- | --- | --- |
| `invalidDefinition` | The spec is malformed: bad namespace; empty or NUL-containing SQL; object key not matching `^[A-Za-z_][A-Za-z0-9_$]*$`; unknown index or exclusion `method`; `unique` with a non-`btree` PostgreSQL method; empty `elements` or `operations`; unknown operation; `allowTruncate` combined with `'truncate'`; invalid setting name; duplicate generated names; namespace too long for the identifier limit. Also: `previous` handle from another dialect, namespace, or schema; MySQL connection with no `DATABASE()` and no `schema`; MySQL index marker over 1024 bytes; non-string Prisma SQL; bad `configureDdl` input or an async `withDdlConfig` callback. | Correct the spec or the call. The message names the offending path (`tables.User.expressionIndexes.emailLower…`). |
| `unsupportedDialectFeature` | A key or option the dialect does not support, including typos: `extensions` / `exclusionConstraints` outside PostgreSQL, `checkConstraints` on SQLite, `where` on MySQL indexes, `concurrentIndexes` passed to MySQL or SQLite `sync()`, an object `immutable` on SQLite, unknown `composeMigrationSql` options. Also an unparseable MySQL version, MySQL below 8.0.16 with checks or below 8.0.13 with expression indexes, MariaDB below 10.2.1 with checks, MariaDB with expression indexes. | Remove the option, fix the typo, or upgrade the server. |
| `plainColumnIndex` | An expression index turned out to be a plain-column index (the library drops it again), or an existing index of the generated name has no expression key. | Declare plain-column indexes in `schema.prisma`. |
| `unmanagedConflict` | An object of the generated name exists but is not owned by this namespace, is on another table, or (PostgreSQL) an immutable trigger's function name is taken. `prebuildConcurrentPrismaIndexes` also throws it for an existing index or relation that conflicts with a pending index. | Rename the object key, or drop or rename the other object. The library never takes over objects it did not create. |
| `managedDrift` | `sync()` found an owned object whose declaration changed or that was edited out of band, and `replaceChanged` is `false`. | Run `sync({ replaceChanged: true })` if the change is intended, or restore the spec. |
| `verificationFailed` | `verifyOrThrow()` found at least one diagnostic. | Read the listed codes ([Appendix D](#appendix-d-diagnostic-codes)); most are fixed by `sync()`, some need `replaceChanged` or `prune`. |

---

## Appendix F: `SqlConnection` adapters

Every operation takes a minimal, driver-agnostic connection:

```ts
type SqlConnection = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<Row[]>;
  execute(sql: string): Promise<void>;
};
```

`query` must return row objects keyed by column alias. The library sends one statement per call (a PostgreSQL `DO` block or a MySQL `CREATE TRIGGER … BEGIN … END` is one statement). For PostgreSQL `CONCURRENTLY` builds, the connection must not be inside a transaction. The adapters below are the ones the test suite uses.

**PostgreSQL (`pg`)**

```ts
import { Pool } from 'pg';
import type { SqlConnection } from '@inixiative/prisma-ddl/postgresql';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const conn: SqlConnection = {
  query: async <Row extends Record<string, unknown>>(sql: string): Promise<Row[]> =>
    (await pool.query(sql)).rows as Row[],
  execute: async (sql: string): Promise<void> => {
    await pool.query(sql);
  },
};
```

**MySQL (`mysql2`)**

```ts
import mysql from 'mysql2/promise';
import type { SqlConnection } from '@inixiative/prisma-ddl/mysql';

const pool = mysql.createPool({ uri: process.env.DATABASE_URL });

export const conn: SqlConnection = {
  query: async <Row extends Record<string, unknown>>(sql: string): Promise<Row[]> => {
    const [rows] = await pool.query(sql);
    return rows as Row[];
  },
  execute: async (sql: string): Promise<void> => {
    await pool.query(sql);
  },
};
```

**SQLite (`bun:sqlite`)**

```ts
import { Database } from 'bun:sqlite';
import type { SqlConnection } from '@inixiative/prisma-ddl/sqlite';

const db = new Database('dev.db');

export const conn: SqlConnection = {
  query: async <Row extends Record<string, unknown>>(sql: string): Promise<Row[]> =>
    db.query(sql).all() as Row[],
  execute: async (sql: string): Promise<void> => {
    db.exec(sql);
  },
};
```

---

## Appendix G: Exports

| Entry point | Values | Notable types |
| --- | --- | --- |
| `@inixiative/prisma-ddl/postgresql` | `defineDdl`, `DdlError`, `prepareConcurrentMigrationSql`, engine settings (`configureDdl`, `ddlConfig`, `withDdlConfig`, `resetDdlConfig`) | `PostgresDdlInput`, `PostgresTableDdl`, `PostgresExpressionIndex`, `PostgresExclusionConstraint`, `PostgresImmutablePolicy`, `PostgresImmutableException`, `PostgresImmutableOperation`, `PostgresIndexMethod`, `PostgresSyncOptions`, `PostgresComposeMigrationOptions`, `PostgresDdlHandle`, `PrebuildConcurrentResult`, `PostgresExecutionConfig` |
| `@inixiative/prisma-ddl/mysql` | `defineDdl`, `DdlError` | `MysqlDdlInput`, `MysqlTableDdl`, `MysqlExpressionIndex`, `MysqlImmutablePolicy`, `MysqlImmutableException`, `MysqlImmutableOperation`, `MysqlDdlHandle` |
| `@inixiative/prisma-ddl/sqlite` | `defineDdl`, `DdlError` | `SqliteDdlInput`, `SqliteTableDdl`, `SqliteExpressionIndex`, `SqliteDdlHandle` |
| `@inixiative/prisma-ddl` | `definePostgresDdl`, `defineMysqlDdl`, `defineSqliteDdl`, `DdlError`, `prepareConcurrentMigrationSql`, engine settings | All of the above |

Every subpath also exports the shared types `DdlErrorCode`, `DdlDiagnostic`, `DdlDiagnosticCode`, `DdlObjectKind`, `VerifyResult`, `SyncOptions`, `SyncResult`, `MigrationSqlParts`, and `SqlConnection` (the root adds `DdlDialect`).

`prepareConcurrentMigrationSql(sql, defaultSchema = 'public', skipPrefix?)` is the rewrite `composeMigrationSql` applies with `concurrentIndexes`: it adds `IF NOT EXISTS` to `CREATE [UNIQUE] INDEX` statements whose table is not created, structurally altered, or whose index is not dropped in the same SQL, skipping names that start with `skipPrefix`.

The full verb list, including internal functions, is in [`docs/VERBS.md`](docs/VERBS.md).
