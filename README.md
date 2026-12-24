# @inixiative/prisma-ddl

> One of the [inixiative](https://www.inixiative.com) building blocks. Stop rediscovering what you need to build. See [all the projects](https://github.com/inixiative).

**Dialect-typed declarative SQL DDL for the four database constructs `schema.prisma` omits or gates behind preview flags: PostgreSQL extensions, `CHECK` constraints, expression indexes, and `EXCLUDE` constraints.**

Declare those objects once in `prisma-ddl.config.ts` and run the [`prisma-ddl` CLI](#commands) (`db push`, `migrate dev`, `migrate deploy`, `migrate status`, `migrate diff`) or call the [handle methods](#programmatic-handle-db-push) directly, including [`CONCURRENTLY`](#online-postgresql-locks-and-engine-settings) PostgreSQL index pre-builds outside transactions. MIT licensed.

[Full technical reference](./docs/REFERENCE.md) | [Verb catalog](./docs/VERBS.md)

## Why Prisma 7 needs a DDL companion

Prisma 7 manages tables, foreign keys, and plain-column indexes (`B-tree`, partial unique behind the `partialIndexes` preview, `GIN`, `BRIN`), and flags any unknown plain-column index as drift. Hand-editing raw SQL into `migration.sql` files is never applied by `prisma db push` (so dev and test databases miss your constraints and indexes), leaves out-of-band drift undetected in production, and loses objects silently when a later migration retypes a column or rebuilds a SQLite table.

| Construct | Prisma 7 | `@inixiative/prisma-ddl` |
| --- | --- | --- |
| PostgreSQL extensions (`pg_trgm`, `btree_gist`, `postgis`) | Only via `postgresqlExtensions` preview | Installed before push or migrate; never dropped automatically |
| `CHECK` constraints | Not expressible | Declared, created, and verified |
| Expression indexes (`lower("email")`, JSON path, trigram `GIN`) | Not expressible | Declared, created, and verified |
| PostgreSQL `EXCLUDE` constraints | Not expressible | Declared, created, and verified |

Keep everything `schema.prisma` can express inside `schema.prisma`.

## Install

```bash
bun add @inixiative/prisma-ddl @inixiative/globals
# or
npm install @inixiative/prisma-ddl @inixiative/globals
```

- `jiti` (`^2.7.0`) installs automatically as a direct dependency to load `prisma-ddl.config.ts` under Node or Bun.
- `@inixiative/globals` (`^0.1.0`) is a peer dependency storing two PostgreSQL lock settings ([Online PostgreSQL locks and engine settings](#online-postgresql-locks-and-engine-settings)).
- `prisma` (`>=6.19.0 <8.0.0`) is an optional peer dependency required when running the `prisma-ddl` CLI. On Prisma 6.19, see [the config it needs](./docs/REFERENCE.md#commands).

Entry points (full export list in [Appendix G](./docs/REFERENCE.md#appendix-g-exports)):

- `@inixiative/prisma-ddl/postgresql` (`defineDdl`, `prepareConcurrentMigrationSql`, `DdlError`; `prepareConcurrentMigrationSql` rewrites Prisma's `CREATE INDEX` statements to `IF NOT EXISTS` for concurrent pre-builds)
- `@inixiative/prisma-ddl/mysql` (`defineDdl`, `DdlError`)
- `@inixiative/prisma-ddl/sqlite` (`defineDdl`, `DdlError`)
- `@inixiative/prisma-ddl` (`definePostgresDdl`, `defineMysqlDdl`, `defineSqliteDdl`, `prepareConcurrentMigrationSql`, `DdlError`)

## Declare dialect-typed DDL

Start from a booking schema with `Account`, `Invoice`, and `Reservation` models in `prisma/schema.prisma`:

```prisma
// prisma/schema.prisma (models excerpt)
model Account {
  id          String    @id
  email       String
  displayName String
  deletedAt   DateTime?
}

model Invoice {
  id          String   @id
  amountCents Int
  startsAt    DateTime
  endsAt      DateTime
}

model Reservation {
  id          String    @id
  roomId      String
  startsAt    DateTime
  endsAt      DateTime
  cancelledAt DateTime?
}
```

Create `prisma-ddl.config.ts` beside `prisma.config.ts` and default-export one handle declaring the extensions, constraints, and expression indexes for those tables:

```ts
// prisma-ddl.config.ts
import { defineDdl } from '@inixiative/prisma-ddl/postgresql';

export default defineDdl({
  namespace: 'booking',
  extensions: ['pg_trgm', 'btree_gist'],
  tables: {
    Account: {
      expressionIndexes: {
        emailLower: {
          expression: `lower("email")`,
          unique: true,
          where: `"deletedAt" IS NULL`,
        },
        displayNameTrgm: {
          method: 'gin',
          expression: `lower("displayName")`,
          operatorClass: 'gin_trgm_ops',
        },
      },
    },
    Invoice: {
      checkConstraints: {
        nonnegativeAmount: `"amountCents" >= 0`,
        validWindow: `"endsAt" > "startsAt"`,
      },
    },
    Reservation: {
      exclusionConstraints: {
        noRoomOverlap: {
          elements: [`"roomId" WITH =`, `tsrange("startsAt", "endsAt") WITH &&`],
          where: `"cancelledAt" IS NULL`,
        },
      },
    },
  },
});
```

- **`namespace`**: Alphanumeric prefix (`^[A-Za-z][A-Za-z0-9]*$`, no underscores) used in generated object names (`ixddl_<namespace>_<Table>$<key>`, here `ixddl_booking_Invoice$nonnegativeAmount`) so multiple definitions can share one database.
- **`extensions`**: Installed via `CREATE EXTENSION IF NOT EXISTS` in declared order before Prisma runs, and never dropped automatically.
- **`tables`**: Keyed by physical table name (the `@@map` name if mapped). `defineDdl` validates every identifier, option, and generated name collision immediately and keeps a deep copy of the plain definition on the returned handle's `definition` property.
- **`expressionIndexes`**: Each entry indexes one SQL expression with optional `method` (`'btree' | 'gin' | 'gist' | 'hash'`), `unique` (`btree` only on PostgreSQL), `where` partial predicate, and `operatorClass` (here `gin_trgm_ops`, the trigram operator class `pg_trgm` installs so `GIN` can serve `ILIKE` and similarity searches on `lower("displayName")`). Plain-column indexes belong in `schema.prisma`: `expression: '"email"'` folds to a plain column, so the library refuses to keep it and throws [`DdlError('plainColumnIndex')`](./docs/REFERENCE.md#appendix-e-error-codes) (a PostgreSQL migration aborts with a database error), while `lower("email")` succeeds.
- **`checkConstraints`**: Row-level boolean SQL expressions enforced on every `INSERT` and `UPDATE`.
- **`exclusionConstraints`**: PostgreSQL `EXCLUDE` rules where `elements` is a list of `<expression> WITH <operator>` pairs joined in order (here `tsrange("startsAt", "endsAt")` builds a timestamp range, `&&` tests range overlap, and scalar `=` inside `gist` uses `btree_gist`), `method` is `'gist'` (default) or `'spgist'`, and optional `where` restricts which rows participate.

## Commands

Run `prisma-ddl` in place of `prisma` for commands that update or check the database:

```jsonc
// package.json
"scripts": {
  "db:push":    "prisma-ddl db push",
  "db:migrate": "prisma-ddl migrate dev",
  "db:deploy":  "prisma-ddl migrate deploy"
}
```

The CLI runs your project's own Prisma binary against the `datasource.url` in `prisma.config.ts` and connects using the driver your project already installs (`pg`, `mysql2`, or SQLite via `bun:sqlite`, `node:sqlite`, or `better-sqlite3`).

| Command | Wraps | What `prisma-ddl` adds |
| --- | --- | --- |
| `prisma-ddl db push` | `prisma db push` | On PostgreSQL, creates the database if missing (when `extensions` is non-empty) and installs extensions before Prisma runs; afterward reconciles managed objects against the database (replacing changed objects and dropping removed ones) and verifies the catalog. |
| `prisma-ddl migrate dev` | `prisma migrate dev --create-only` | Splices managed DDL deltas into the new `migration.sql`, writes `ddl.change.json` (a JSON record of which managed objects this migration adds, changes, or drops) beside it, and stops so you can inspect the SQL; the next run applies pending migrations and verifies. |
| `prisma-ddl migrate deploy` | `prisma migrate deploy` | On PostgreSQL, when the database already has applied migrations and pending migrations were generated with the `prismaDdl.concurrentIndexes` lock setting turned on (off by default; see [Online PostgreSQL locks and engine settings](#online-postgresql-locks-and-engine-settings)), builds their new Prisma indexes on existing tables with `CREATE INDEX CONCURRENTLY` before Prisma runs, so writes continue; afterward verifies the catalog. |
| `prisma-ddl migrate status` | `prisma migrate status` | Also checks every declared object and every undeclared object created by this namespace ([Ownership, drift, and safety](#ownership-drift-and-safety)), and exits non-zero on any mismatch. |
| `prisma-ddl migrate diff` | `prisma migrate diff` | From `--from-empty` or `--from-migrations` to `--to-schema`, splices managed DDL into `--script` output (saving `ddl.change.json` with `-o <folder>/migration.sql`); from `--from-config-datasource` to `--to-schema`, reports catalog mismatches and counts them under `--exit-code` (no `--script`; for other comparisons, run `prisma migrate diff`). |

Pass Prisma's normal flags plus `--ddl <path>` to load a config other than `prisma-ddl.config.ts`. Unknown flags, `--url` (use `prisma.config.ts`), and `--force-reset` (drops installed extensions) are refused; run all other commands (`generate`, `studio`, `migrate resolve`) with `prisma`. To baseline an existing database, write the first migration with the managed DDL, then run `prisma migrate resolve --applied` to record it as already applied so Prisma does not run `CREATE TABLE` against tables that already exist:

```sh
prisma-ddl migrate diff --from-empty --to-schema prisma/schema.prisma --script -o prisma/migrations/0_init/migration.sql
prisma migrate resolve --applied 0_init
```

`resolve --applied` records `0_init` without running it, so if the existing database does not already hold the managed objects declared in `0_init`, run `prisma-ddl db push` (or call the handle's [`sync`](#programmatic-handle-db-push) method once) before resolving.

## Programmatic handle: `db push`

Every step the CLI runs is a method on the handle returned by `defineDdl`. Live operations accept a driver-agnostic `SqlConnection` (`{ query, execute }`); save the `pg` adapter from [Appendix F](./docs/REFERENCE.md#appendix-f-sqlconnection-adapters) as `db/conn.ts` (adapters for `mysql2` and `bun:sqlite` are there too).

```ts
import { conn } from './db/conn'; // pg SqlConnection adapter (Appendix F)
import ddl from './prisma-ddl.config';

await ddl.ensureExtensions(conn); // install pg_trgm and btree_gist before `prisma db push`
// run: bunx prisma db push
const result = await ddl.sync(conn, { replaceChanged: true, prune: true });
// {
//   created: [
//     'ixddl_booking_Invoice$nonnegativeAmount',
//     'ixddl_booking_Invoice$validWindow',
//     'ixddl_booking_Account$emailLower',
//     'ixddl_booking_Account$displayNameTrgm',
//     'ixddl_booking_Reservation$noRoomOverlap',
//   ],
//   replaced: [],
//   repaired: [],
//   pruned: [],
//   unchanged: [],
// }
await ddl.verifyOrThrow(conn); // read-only catalog check; throws DdlError('verificationFailed') if any check fails
```

Called directly with no options, `sync(conn)` fails closed by default; `prisma-ddl db push` passes `{ replaceChanged: true, prune: true }` because it treats `prisma-ddl.config.ts` as the source of truth for that database:

- **`replaceChanged: false`** (default): throws `DdlError('managedDrift')` if an object created by this namespace no longer matches your declaration or was edited in the database. Pass `{ replaceChanged: true }` to drop and recreate it (listed under `replaced`).
- **`prune: false`** (default): leaves removed objects in place so calling `sync(conn)` directly across Git branches on a shared dev database never drops another branch's constraints (with `prisma-ddl db push`, use a per-branch database). Pass `{ prune: true }` to drop objects created for this namespace that are no longer declared (listed under `pruned`).

`repaired` lists objects `sync` fixed without `replaceChanged`: PostgreSQL checks added but never validated against existing rows (`NOT VALID`, for example after an interrupted `VALIDATE`), interrupted `INVALID` indexes, and MySQL `NOT ENFORCED` checks ([Appendix D](./docs/REFERENCE.md#appendix-d-diagnostic-codes)). On PostgreSQL, re-running `prisma db push` keeps every managed object and `prisma migrate diff --exit-code` reports zero drift (verified in the PostgreSQL integration suite).

## Ownership, drift, and safety

`@inixiative/prisma-ddl` only modifies or drops objects it created for your namespace:

- **Deterministic bounded names:** Every managed object is named `ixddl_<namespace>_<Table>$<key>`. Characters outside `[A-Za-z0-9_]` become `_`, and an 8-hex SHA-256 suffix is appended whenever sanitization changes a character or the name exceeds the dialect's byte limit (PostgreSQL 63 bytes, MySQL 64, SQLite 128).
- **Ownership markers:** PostgreSQL stamps `COMMENT ON CONSTRAINT` or `COMMENT ON INDEX` with 5 fields after `prisma-ddl:v1:` (`<namespace>:<kind>:<key>:<specDigest>:<catalogDigest>`, where `kind` is `check`, `expressionIndex`, or `exclusion`), for example `prisma-ddl:v1:booking:check:nonnegativeAmount:06f9f1956de9c4b1:bbe9518da230ca17573adc3f0b22daa0`:
  - `specDigest` (`06f9f1956de9c4b1`): first 16 hex characters of a SHA-256 hash over the normalized declaration.
  - `catalogDigest` (`bbe9518da230ca17573adc3f0b22daa0`): 32-hex MD5 of `pg_get_constraintdef` (here `CHECK (("amountCents" >= 0))`) or `pg_get_indexdef`, computed under `search_path = 'pg_catalog'` so caller `search_path` settings never cause false drift.
  - MySQL stamps functional index comments with the same format without `catalogDigest` (4 fields after `prisma-ddl:v1:`) and matches checks by prefix; SQLite matches indexes by prefix.
- **Drift, conflicts, and orphans:** `verify(conn)` returns `{ ok, diagnostics }` distinguishing four core states (plus `missing`, `unvalidated`, `notEnforced`, `invalidIndex`, and `plainColumnIndex`; full table in [Appendix D](./docs/REFERENCE.md#appendix-d-diagnostic-codes)):
  - `specDrift`: an owned object's marker `specDigest` differs because the TypeScript declaration changed.
  - `catalogDrift`: an owned object was altered out of band in the database (PostgreSQL `catalogDigest` differs; MySQL or SQLite stored definition differs).
  - `unmanagedConflict`: an object already uses the generated name without a matching marker (or prefix on MySQL checks and SQLite). `sync()` throws `DdlError('unmanagedConflict')` and leaves it untouched.
  - `orphan`: an owned object in this namespace that is no longer declared.

## Programmatic handle: `migrate`

Commit each migration's `ddl.change.json` alongside `migration.sql`. Replaying those saved change records oldest-first reconstructs the prior cumulative definition accurately even after two parallel branches merge or an unapplied migration folder is deleted (see [migration change replay](./docs/REFERENCE.md#migrationchangesinceprevious-prismamigrationsql-and-replaymigrationchangeschanges)).

```ts
import { defineDdl, type DdlMigrationChange } from '@inixiative/prisma-ddl/postgresql';
import ddl from './prisma-ddl.config';

// 1. Baseline migration: pass `null` as the prior definition (same as `ddl.replayMigrationChanges([])`)
// Simplified table SQL matching the 3 models above (Prisma maps `DateTime` to `TIMESTAMP(3)`)
const baselinePrismaSql = `
CREATE TABLE "Account" ("id" TEXT PRIMARY KEY, "email" TEXT NOT NULL, "displayName" TEXT NOT NULL, "deletedAt" TIMESTAMP(3));
CREATE TABLE "Invoice" ("id" TEXT PRIMARY KEY, "amountCents" INTEGER NOT NULL, "startsAt" TIMESTAMP(3) NOT NULL, "endsAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "Reservation" ("id" TEXT PRIMARY KEY, "roomId" TEXT NOT NULL, "startsAt" TIMESTAMP(3) NOT NULL, "endsAt" TIMESTAMP(3) NOT NULL, "cancelledAt" TIMESTAMP(3));
`;
const migration1Sql = ddl.composeMigrationSql(null, baselinePrismaSql);
const baselineChange: DdlMigrationChange = ddl.migrationChangeSince(null, baselinePrismaSql);
// Persist `migration1Sql` as `migration.sql` and `baselineChange` as `ddl.change.json`:
// {
//   "namespace": "booking",
//   "extensions": ["pg_trgm", "btree_gist"],
//   "objects": [
//     { "path": ["Account", "expressionIndexes", "emailLower"], "declaration": { "expression": "lower(\"email\")", "unique": true, "where": "\"deletedAt\" IS NULL" } },
//     ...4 more declared objects (displayNameTrgm, nonnegativeAmount, validWindow, noRoomOverlap)
//   ]
// }

// 2. Next migration: tighten `Invoice.nonnegativeAmount` and replay prior changes oldest-first
const ddlV2 = defineDdl({
  ...ddl.definition,
  tables: {
    ...ddl.definition.tables,
    Invoice: {
      checkConstraints: {
        nonnegativeAmount: `"amountCents" > 0`,
        validWindow: `"endsAt" > "startsAt"`,
      },
    },
  },
});
const previous = ddlV2.replayMigrationChanges([baselineChange]);
const { before, after } = ddlV2.migrationSqlParts(previous);
// before: ALTER TABLE "public"."Invoice" DROP CONSTRAINT IF EXISTS "ixddl_booking_Invoice$nonnegativeAmount";
// after:  ALTER TABLE "public"."Invoice" ADD CONSTRAINT "ixddl_booking_Invoice$nonnegativeAmount" CHECK ("amountCents" > 0); (+ a PL/pgSQL DO block that stamps the ownership comment)
const migration2Sql = ddlV2.composeMigrationSql(previous, ''); // '' when Prisma has no schema change
const migration2Change = ddlV2.migrationChangeSince(previous, '');
// Persist `migration2Sql` as `migration.sql` and `migration2Change` as `ddl.change.json`:
// { "namespace": "booking", "objects": [{ "path": ["Invoice", "checkConstraints", "nonnegativeAmount"], "declaration": "\"amountCents\" > 0" }] }
// After `prisma migrate deploy` applies both migrations, confirm with `await ddlV2.verifyOrThrow(conn)`.
```

- Each `ddl.change.json` file records `extensions` added since the previous state (omitted when none changed, as in `migration2Change`) and an `objects` array where each entry pairs `path` (`[table, kind, key]`) with its full `declaration`, or `null` when dropped.
- `composeMigrationSql` places new extensions and drops of removed or changed objects **before** Prisma's SQL (keeping any leading `CREATE SCHEMA IF NOT EXISTS` first), and places creates and ownership markers **after** it.
- Passing Prisma's SQL to both `composeMigrationSql` and `migrationChangeSince` lets the library re-create managed objects that Prisma's SQL removed (for some type changes Prisma's PostgreSQL migration drops the column and adds it again; on SQLite it rebuilds the whole table). On MySQL, `composeMigrationSql` throws `DdlError('invalidDefinition')` instead when a declared object uses a dropped column or table ([Appendix B](./docs/REFERENCE.md#appendix-b-operations)).

## Online PostgreSQL locks and engine settings

Two PostgreSQL settings registered on `@inixiative/globals` control locking behavior during `sync()` and `migrate`. Set them at the top of `prisma-ddl.config.ts` so the `prisma-ddl` CLI picks them up, or override them per call:

| Setting | Default | Effect |
| --- | --- | --- |
| `prismaDdl.stagedCheckValidation` | `true` | `sync()` adds checks `NOT VALID`, then runs `VALIDATE CONSTRAINT` so reads and writes continue ([A.2](./docs/REFERENCE.md#a2-checkconstraints)). |
| `prismaDdl.concurrentIndexes` | `false` | `sync()` builds and drops managed expression indexes with `CONCURRENTLY` outside transactions; `composeMigrationSql()` rewrites Prisma's `CREATE [UNIQUE] INDEX` statements on unmodified pre-existing tables to `IF NOT EXISTS` for `prebuildConcurrentPrismaIndexes()`. |

```ts
import { engineGlobals } from '@inixiative/globals';
import { conn } from './db/conn';
import ddl from './prisma-ddl.config';

// Set at boot or in prisma-ddl.config.ts (or pass `{ concurrentIndexes: true }` per call)
engineGlobals.set('prismaDdl.concurrentIndexes', true);

// Existing table gets a new Prisma index; `ddl.definition` as `previous` produces no managed DDL delta
const addIndexSql = `CREATE INDEX "Invoice_startsAt_idx" ON "Invoice"("startsAt");`;
const safeMigrationSql = ddl.composeMigrationSql(ddl.definition, addIndexSql);
// Rewrites to: CREATE INDEX IF NOT EXISTS "Invoice_startsAt_idx" ON "Invoice"("startsAt");

// Run outside transactions before `prisma migrate deploy`:
const prebuilt = await ddl.prebuildConcurrentPrismaIndexes(conn, [safeMigrationSql]);
// { created: ['Invoice_startsAt_idx'], repaired: [], skipped: [] }

// Override one setting for a single block without mutating global defaults:
const syncResult = await engineGlobals.withAsync(
  { 'prismaDdl.stagedCheckValidation': false },
  () => ddl.sync(conn, { replaceChanged: true }),
);
// After the `db push` snippet above has synced this database, `syncResult.unchanged` lists all 5 managed objects
```

`prebuildConcurrentPrismaIndexes` returns `{ created, repaired, skipped }` (`repaired` rebuilds existing invalid indexes; `skipped` lists every pending index it did not build: statements without `IF NOT EXISTS`, `ixddl_` managed names, indexes dropped in the same SQL, indexes on tables that do not exist yet or are created or altered in pending migrations, and indexes already present and valid). See [Appendix B](./docs/REFERENCE.md#prebuildconcurrentprismaindexesconn-pendingmigrationsqls-postgresql) for index verification (`TEMPORARY` privilege), conflict checks, and partitioned-table notes.

## Dialect support

| Feature | PostgreSQL | MySQL 8 | SQLite |
| --- | --- | --- | --- |
| `extensions` | Yes (never auto-dropped) | Not supported | Not supported |
| `checkConstraints` | Yes (staged validation in `sync`) | Yes (MySQL 8.0.16+; repairs `NOT ENFORCED`) | Not supported (requires table rebuild) |
| `expressionIndexes` | `btree`, `gin`, `gist`, `hash`; `unique` (`btree`); `where`; `operatorClass`; `CONCURRENTLY` | Functional key part, alone or with columns (`keyParts`), `unique` (MySQL 8.0.13+) | Expression index, `unique`, `where` (SQLite 3.9+) |
| `exclusionConstraints` | Yes (`gist`, `spgist`, `where`) | Not supported | Not supported |

MariaDB is rejected at runtime (`unsupportedDialectFeature`). Passing an option from another dialect (such as `extensions` to `/mysql` or `checkConstraints` to `/sqlite`) fails TypeScript typechecking and throws `DdlError('unsupportedDialectFeature')` at runtime:

```ts
import { defineDdl as defineMysqlDdl } from '@inixiative/prisma-ddl/mysql';
import { defineDdl as defineSqliteDdl } from '@inixiative/prisma-ddl/sqlite';

const mysqlDdl = defineMysqlDdl({
  namespace: 'booking',
  tables: {
    Account: {
      expressionIndexes: {
        emailLower: { expression: 'LOWER(`email`)', unique: true },
      },
    },
    Invoice: {
      checkConstraints: {
        nonnegativeAmount: '`amountCents` >= 0',
      },
    },
  },
});

const sqliteDdl = defineSqliteDdl({
  namespace: 'booking',
  tables: {
    Account: {
      expressionIndexes: {
        emailLower: {
          expression: 'lower("email")',
          unique: true,
          where: '"deletedAt" IS NULL',
        },
      },
    },
  },
});
```

## Footprint

Measured on `0.4.0` (`main` `b70ea02`, `bun 1.4.4`): 6,582 lines (240 KB) of production TypeScript across 46 files in `src/`; 4,259 lines (173 KB) of tests across 10 files in `test/` (143 tests, 562 assertions across 9 test suites, including live PostgreSQL, MySQL 8.4, and SQLite integration tests against Prisma 7.10.1).

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

MIT
