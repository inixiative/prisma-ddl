# @inixiative/prisma-ddl technical reference

> Full reference manual for [`@inixiative/prisma-ddl`](../README.md). Start with the [README](../README.md) for the guided overview and [VERBS.md](./VERBS.md) for the verb catalog.

Declarative SQL DDL for the parts of a Prisma 6.19 or 7 database that `schema.prisma` cannot express: **extensions**, **check constraints**, **expression indexes**, and **exclusion constraints**. You declare them once in TypeScript; the library creates, verifies, repairs, and removes them on a live database (`db push` workflow) and writes them into Prisma migration files (`migrate` workflow).

- A `prisma-ddl` command that runs Prisma's `db push`, `migrate dev`, `migrate deploy`, `migrate status` and `migrate diff` with the managed DDL, so setup is one config file and one word in your scripts.
- Runtime dependency: `jiti` (`^2.7.0`, loads `prisma-ddl.config.ts`). Peer dependencies: [`@inixiative/globals`](https://www.npmjs.com/package/@inixiative/globals) (`^0.1.0`), which holds the two engine settings, and optional `prisma` (`>=6.19.0 <8.0.0`) for the command.
- One entry point per dialect: `@inixiative/prisma-ddl/postgresql`, `/mysql`, `/sqlite`. A feature a dialect does not support is a type error and a runtime `DdlError`.
- The library only touches objects it owns. Every object it creates carries a generated name (`ixddl_<namespace>_...`) and, where the database allows it, an ownership marker. Anything else in the database is left alone.

## Contents

- [Why it exists](#why-it-exists)
- [Quick start](#quick-start)
  - [Commands](#commands)
  - [Without the command](#without-the-command)
- [Dialect support at a glance](#dialect-support-at-a-glance)
- [Engine settings (PostgreSQL)](#engine-settings-postgresql)
- [Appendix A: Object catalog](#appendix-a-object-catalog)
  - [A.0 The definition](#a0-the-definition)
  - [A.1 `extensions`](#a1-extensions)
  - [A.2 `checkConstraints`](#a2-checkconstraints)
  - [A.3 `expressionIndexes`](#a3-expressionindexes)
  - [A.4 `exclusionConstraints`](#a4-exclusionconstraints)
- [Appendix B: Operations](#appendix-b-operations)
- [Appendix C: Ownership, naming, and markers](#appendix-c-ownership-naming-and-markers)
- [Appendix D: Diagnostic codes](#appendix-d-diagnostic-codes)
- [Appendix E: Error codes](#appendix-e-error-codes)
- [Appendix F: `SqlConnection` adapters](#appendix-f-sqlconnection-adapters)
- [Appendix G: Exports](#appendix-g-exports)

## Why it exists

Prisma 7 manages tables, foreign keys, plain-column B-tree indexes, partial unique indexes (behind the `partialIndexes` preview), `GIN`, and `BRIN` in `schema.prisma`, and it treats any plain-column index it does not know about as drift. It ignores the following on both `prisma db push` and `prisma migrate diff`:

| Construct | Prisma 7 | This library |
| --- | --- | --- |
| PostgreSQL extensions | Only through the `postgresqlExtensions` preview | `extensions` |
| `CHECK` constraints | Not expressible | `checkConstraints` |
| Indexes over expressions (`lower("email")`, PostGIS points from JSON) | Not expressible | `expressionIndexes` |
| PostgreSQL `EXCLUDE` constraints | Not expressible | `exclusionConstraints` |

Rule of thumb: **if `schema.prisma` can express it, declare it there.** Plain-column indexes in particular must stay in `schema.prisma`; the library refuses to create one (see [`plainColumnIndex`](#appendix-e-error-codes)).

## Quick start

**1. Declare the DDL** in `prisma-ddl.config.ts`, beside `prisma.config.ts`. It default-exports one handle:

```ts
// prisma-ddl.config.ts
import { engineGlobals } from '@inixiative/globals';
import { defineDdl } from '@inixiative/prisma-ddl/postgresql';

engineGlobals.set('prismaDdl.concurrentIndexes', true); // optional, PostgreSQL

export default defineDdl({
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
        noRoomOverlap: { elements: [`"roomId" WITH =`, `tsrange("startsAt", "endsAt") WITH &&`] },
      },
    },
  },
});
```

**2. Run `prisma-ddl` where you ran `prisma`,** for the commands that change the database:

```jsonc
// package.json
"scripts": {
  "db:push":    "prisma-ddl db push",
  "db:migrate": "prisma-ddl migrate dev",
  "db:deploy":  "prisma-ddl migrate deploy"
}
```

The command runs your project's own Prisma CLI, with Prisma's flags, on the database `prisma.config.ts` names, and connects with the driver your project already has (`pg`, `mysql2`; SQLite through `bun:sqlite`, `node:sqlite` or `better-sqlite3`). `prisma` is an optional peer dependency.

### Commands

| Command | Prisma runs | prisma-ddl adds |
| --- | --- | --- |
| `prisma-ddl db push` | `prisma db push` | Before: (PostgreSQL) creates the database if it is missing (when `extensions` is non-empty) and installs the extensions, so a `gin_trgm_ops` index in `schema.prisma` can build. After: `sync` (replacing changed objects and dropping removed ones), then `verify`. |
| `prisma-ddl migrate dev` | `prisma migrate dev --create-only` | Writes the managed DDL that changed into the new migration and saves the change as `ddl.change.json` beside it, then stops so you can read the SQL. The next run applies pending migrations, verifies, and creates the next migration only if the schema or the DDL changed since; it never asks for a name for a migration it would throw away. A migration whose managed DDL cannot be written is removed again, with the reason. `--create-only` only creates. |
| `prisma-ddl migrate deploy` | `prisma migrate deploy` | Before, on a database that already has migrations: builds `CONCURRENTLY` the pending migrations' new indexes on existing tables that were composed with `concurrentIndexes` on (their `CREATE INDEX IF NOT EXISTS` statements). After: `verify`. |
| `prisma-ddl migrate status` | `prisma migrate status` | Also checks every managed object, and fails on one that is missing, drifted or orphaned. |
| `prisma-ddl migrate diff` | `prisma migrate diff` | From `--from-empty` or `--from-migrations` to `--to-schema`: the managed DDL in the summary, or spliced into the `--script`; `-o <folder>/migration.sql` also saves that folder's `ddl.change.json`. From `--from-config-datasource` to `--to-schema`: every managed object checked against the config, and what does not match listed in the summary (no `--script`). `--exit-code` counts a DDL difference as a difference, so `prisma-ddl migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` asks whether a database matches both the schema and the DDL. |

Each command takes Prisma's own flags for it (`--config`, `--schema`, `--name`, `--create-only`, `--accept-data-loss`, the `--from-...`/`--to-...` inputs, `--script`, `-o`, `--exit-code`), plus one of its own: `--ddl <path>` for a config other than `prisma-ddl.config.ts`. A flag the command does not know is refused, never passed on. Two Prisma flags are refused on purpose: `--url`, because Prisma and the DDL must work on the same database (set `datasource.url` in `prisma.config.ts`), and `--force-reset`, which drops the extensions installed before Prisma runs. Every other command (`generate`, `studio`, `migrate reset`, `migrate resolve`, ...) does not touch the managed DDL: run it with `prisma`.

**On Prisma 6.19.** Write the same commands with Prisma 7's flags; prisma-ddl gives `migrate diff` Prisma 6's spelling (`--to-schema` becomes `--to-schema-datamodel`, and so on), so your scripts stay the same when you upgrade. Prisma 6 reads the database URL from `prisma.config.ts` only with `engine: 'classic'`, and fails to load a config whose `url` is `undefined`. Leave the datasource out where there is no database, as in a build that only runs `prisma generate`:

```ts
// prisma.config.ts on Prisma 6.19
const url = process.env.DATABASE_URL;

export default {
  schema: './prisma/schema.prisma',
  ...(url ? { engine: 'classic', datasource: { url } } : {}),
};
```

`db push` also takes Prisma 6's `--skip-generate`, which Prisma 7 refuses. `migrate dev` does not generate the client, on either version: run `prisma generate` after it. On Prisma 6, `migrate diff` takes a database URL only as an argument, so `--from-config-datasource` and `--from-migrations` put it on Prisma's command line, where other processes on the machine can read it.

**MySQL connection options.** `mysql2` does not know Prisma's URL options, so prisma-ddl passes on what they mean: `sslaccept`, `sslcert`, `sslidentity`, `sslpassword`, `socket` and `connect_timeout`. Any of the TLS options turns TLS on, and only `sslaccept=strict` checks the server's certificate and host name, as in Prisma. Every other option is ignored, as Prisma ignores the ones it does not know.

**PostgreSQL certificates.** The URL goes to `pg` as it is. `pg` reads a certificate's path from the working directory, and takes `sslcert` as the client's certificate, where Prisma takes it as the server's.

**Baselining** an existing database is Prisma's recipe with the first step through `prisma-ddl`:

```sh
prisma-ddl migrate diff --from-empty --to-schema prisma/schema.prisma --script -o prisma/migrations/0_init/migration.sql
prisma migrate resolve --applied 0_init
```

`resolve --applied` skips executing `0_init`, so if the existing database does not already hold those managed objects, run `prisma-ddl db push` (or `ddl.sync(conn)` once) before resolving.

Commit `ddl.change.json` with each migration. Replaying them in order gives the managed DDL the migrations produce together, which stays right when two branches that each added a migration merge, and when an unapplied migration is deleted (its change goes with its folder).

### Without the command

Every step the command takes is a handle method (see [Appendix B](#appendix-b-operations)), for a tool of your own:

```ts
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { DdlMigrationChange } from '@inixiative/prisma-ddl/postgresql';
import { conn } from './db/conn'; // pg SqlConnection adapter (Appendix F)
import ddl from './prisma-ddl.config';

const newMigrationFolder = '20261221_add_checks';
const priorFolders = readdirSync('prisma/migrations')
  .filter((name) => name !== newMigrationFolder && name !== 'migration_lock.toml')
  .sort();
const savedChanges: DdlMigrationChange[] = priorFolders.map((name) =>
  JSON.parse(readFileSync(`prisma/migrations/${name}/ddl.change.json`, 'utf8')),
);

const folder = `prisma/migrations/${newMigrationFolder}`;
const prismaMigrationSql = readFileSync(`${folder}/migration.sql`, 'utf8');
const previous = ddl.replayMigrationChanges(savedChanges);
writeFileSync(`${folder}/migration.sql`, ddl.composeMigrationSql(previous, prismaMigrationSql));
writeFileSync(
  `${folder}/ddl.change.json`,
  JSON.stringify(ddl.migrationChangeSince(previous, prismaMigrationSql), null, 2),
);
await ddl.verifyOrThrow(conn); // after prisma migrate deploy
```

`conn` is a [`SqlConnection`](#appendix-f-sqlconnection-adapters): an object with `query(sql)` and `execute(sql)`.

## Dialect support at a glance

| Object kind | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `extensions` | Yes; never dropped automatically | Not supported | Not supported |
| `checkConstraints` | Yes; `sync()` adds `NOT VALID` then `VALIDATE` by default | Yes; MySQL 8.0.16+; `NOT ENFORCED` is repaired | Not supported (needs a table rebuild) |
| `expressionIndexes` | `btree` / `gin` / `gist` / `hash`, `unique` (btree only), `where`, `operatorClass`, optional `CONCURRENTLY` | Functional key part, alone or with columns (`keyParts`), `unique`; MySQL 8.0.13+ | Expression index, `unique`, `where` |
| `exclusionConstraints` | Yes (`gist` / `spgist`, `where`) | Not supported | Not supported |
| Ownership record | Marker in `COMMENT ON ...` (spec digest + catalog digest) | Marker in index `COMMENT`; checks by name only | Name only |

Version notes: MariaDB is not supported (it has no `DROP CHECK` and no functional key parts). The MySQL minimums are read from `SELECT VERSION()` at `sync()` / `verify()` time and fail with `unsupportedDialectFeature`. SQLite needs 3.9+ for expression indexes; the library does not check the SQLite version.

## Engine settings (PostgreSQL)

Two PostgreSQL-only settings change how statements run. Both can be overridden per call.

| Setting | Default | What it changes | Per-call override |
| --- | --- | --- | --- |
| `concurrentIndexes` | `false` | `sync()` creates, rebuilds, replaces, and prunes managed expression indexes with `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` (no write lock on the table, but the connection must not be inside a transaction). `composeMigrationSql()` rewrites Prisma's own `CREATE [UNIQUE] INDEX` statements on tables that the migration does not create or alter into `CREATE ... INDEX IF NOT EXISTS`, so `prebuildConcurrentPrismaIndexes()` can build them `CONCURRENTLY` before `prisma migrate deploy` and the migration's statement becomes a no-op. Managed expression indexes inside migrations are never `CONCURRENTLY`. | `sync(conn, { concurrentIndexes })`, `composeMigrationSql(prev, sql, { concurrentIndexes })` |
| `stagedCheckValidation` | `true` | `sync()` adds new check constraints as `NOT VALID` (brief `ACCESS EXCLUSIVE` lock, no table scan), then runs `VALIDATE CONSTRAINT` (scans existing rows under `SHARE UPDATE EXCLUSIVE`, so reads and writes continue). With `false`, `ADD CONSTRAINT` scans the table while holding `ACCESS EXCLUSIVE`. Migrations always use the single non-staged `ADD CONSTRAINT`. | `sync(conn, { stagedCheckValidation })` |

Set the defaults at boot through [`@inixiative/globals`](https://www.npmjs.com/package/@inixiative/globals), or for one piece of work in a block:

```ts
import { engineGlobals } from '@inixiative/globals';
import { conn } from './db/conn'; // pg SqlConnection adapter (Appendix F)
import ddl from './prisma-ddl.config';

engineGlobals.set('prismaDdl.concurrentIndexes', true);

await engineGlobals.withAsync({ 'prismaDdl.stagedCheckValidation': false }, () => ddl.sync(conn));
```

---

## Appendix A: Object catalog

### A.0 The definition

Each dialect's `defineDdl(definition)` validates the definition immediately (bad input throws `DdlError` at definition time) and returns a frozen **handle** whose methods are listed in [Appendix B](#appendix-b-operations). The definition is plain data: objects must be plain with enumerable properties only (a class instance or non-enumerable property throws `invalidDefinition`, so nothing its prototype holds is lost), and the handle keeps its own copy, so editing the object afterwards changes nothing.

| Key | Type | Default | PostgreSQL | MySQL | SQLite | Meaning |
| --- | --- | --- | --- | --- | --- | --- |
| `namespace` | `string` | required | Yes | Yes | Yes | Letters and digits, starting with a letter (`^[A-Za-z][A-Za-z0-9]*$`, no `_`). Scopes generated names and markers, so several definitions can share one database. |
| `schema` | `string` | `'public'` (PostgreSQL); the connection's `DATABASE()` (MySQL) | Yes | Yes | No | Target schema / database. On MySQL, when set, every statement is qualified with it. |
| `extensions` | `string[]` | `[]` | Yes | No | No | See [A.1](#a1-extensions). |
| `tables` | `Record<string, PostgresTableDdl \| MysqlTableDdl \| SqliteTableDdl>` | `{}` | Yes | Yes | Yes | Keyed by **physical table name** (the `@@map` name if the model is mapped). |

Per-table keys (`PostgresTableDdl`, `MysqlTableDdl`, `SqliteTableDdl`):

| Key | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `checkConstraints` | Yes | Yes | No |
| `expressionIndexes` | Yes | `expression` and `unique` only | `expression`, `unique`, `where` |
| `exclusionConstraints` | Yes | No | No |

Rules that apply to every kind:

- **Object keys** (the names inside `checkConstraints`, `expressionIndexes`, `exclusionConstraints`) must match `^[A-Za-z_][A-Za-z0-9_$]*$`. The key becomes part of the database object name and the marker. Renaming a key makes a new object; the old one is an orphan until `prune` or the next migration drops it.
- **SQL strings are inserted verbatim** (trimmed). They are not parameterised; only use trusted, source-controlled text. Empty strings and strings containing a NUL byte are rejected.
- **Unknown keys are rejected.** A key no dialect has at that place, such as a typo, throws `invalidDefinition` and lists the valid ones. A key only another dialect supports throws `unsupportedDialectFeature`.
- **Generated names must not collide.** Two declarations that produce the same database name in the same database namespace throw `invalidDefinition` (for example an exclusion constraint and an expression index with the same key on one PostgreSQL table, because an exclusion constraint also creates an index of that name).

### A.1 `extensions`

**What it is.** PostgreSQL extensions the schema depends on (`pg_trgm`, `btree_gist`, `postgis`, `citext`, ...). Declare them here when Prisma-native indexes or managed objects need an operator class, type, or function from an extension, and you are not using Prisma's `postgresqlExtensions` preview.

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
| `composeMigrationSql()` / `migrationSqlParts()` | Puts `CREATE EXTENSION IF NOT EXISTS` in `before` for every extension in the current definition that is not in the previous one (all of them for a baseline). |
| `prebuildConcurrentPrismaIndexes()` | Calls `ensureExtensions()` first. |
| Removal, `prune`, `dropManaged()` | **Never dropped.** Removing an extension from the definition emits nothing; other objects (or other apps) may depend on it. Drop it yourself if you mean to. |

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

Engine limits: PostgreSQL requires immutable functions in a check. MySQL rejects non-deterministic functions (`NOW()`, `RAND()`, ...), subqueries, stored functions, user variables, `AUTO_INCREMENT` columns, and columns used by a foreign key's `ON UPDATE` / `ON DELETE` referential action.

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

- **PostgreSQL.** `sync()` stages new checks by default ([Engine settings](#engine-settings-postgresql)). The ownership marker is stamped right after `ADD CONSTRAINT ... NOT VALID`, before `VALIDATE`, so if validation fails (existing rows violate the rule) the constraint stays in place as `NOT VALID`, still owned: new and updated rows are already checked, `verify()` reports `unvalidated`, and after you fix the rows the next `sync()` runs `VALIDATE` and reports it under `repaired`. The failed `sync()` throws the database's own error, not a `DdlError`.
- **MySQL.** Checks are enforced from 8.0.16; older servers fail with `unsupportedDialectFeature`. A check switched to `NOT ENFORCED` (for example `ALTER TABLE ... ALTER CHECK ... NOT ENFORCED`) is reported as `notEnforced` and `sync()` repairs it by dropping and re-adding it, which re-validates every row. MySQL rewrites check text when it stores it (extra parentheses, backticks, `_utf8mb4` introducers, `->>` expanded to `json_unquote(json_extract(...))`); drift detection normalises both sides before comparing, so these rewrites are not drift. MySQL check names are unique per database and cannot carry a comment, so ownership is by generated name only.
- **SQLite.** Not supported. SQLite's `ALTER TABLE` cannot add a `CHECK` constraint; adding one means rebuilding the table, which is Prisma's job. Declaring `checkConstraints` is a type error and throws `unsupportedDialectFeature`.

**Operations.**

| Operation | PostgreSQL | MySQL |
| --- | --- | --- |
| `sync()`: missing | Staged: `ADD ... NOT VALID`, stamp marker, `VALIDATE`, re-stamp. Unstaged: `ADD`, stamp. -> `created` | `ADD CONSTRAINT ... CHECK (...)` -> `created` |
| `sync()`: matches | -> `unchanged` | -> `unchanged` |
| `sync()`: `NOT VALID` / `NOT ENFORCED` but otherwise matches | `VALIDATE CONSTRAINT`, re-stamp -> `repaired` | `DROP CHECK`, `ADD CONSTRAINT` -> `repaired` |
| `sync()`: declaration changed or edited out of band | `managedDrift` error; with `replaceChanged: true`: drop, then install as for missing -> `replaced` | Same (`DROP CHECK`, `ADD CONSTRAINT`) |
| `sync()`: same name exists and is not ours | `unmanagedConflict` error | `unmanagedConflict` error when the stored name does not start with this namespace's prefix exactly; otherwise it counts as ours, because MySQL has no marker for checks |
| `sync({ prune: true })` | Drops owned checks no longer declared -> `pruned` | Drops checks whose name starts with `ixddl_<namespace>_` and are no longer declared -> `pruned` |
| `verify()` codes | `missing`, `unvalidated`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan` | `missing`, `unmanagedConflict`, `notEnforced`, `catalogDrift`, `orphan` |
| Migration `before` (removed or changed) | `ALTER TABLE ... DROP CONSTRAINT IF EXISTS ...;` | `ALTER TABLE ... DROP CHECK ...;` |
| Migration `after` (added or changed) | `ALTER TABLE ... ADD CONSTRAINT ... CHECK (...);` (never `NOT VALID`) + marker block | `ALTER TABLE ... ADD CONSTRAINT ... CHECK (...);` |
| `dropManaged()` | Drops every owned check | Drops every check whose name has the namespace prefix |

```sql
-- PostgreSQL sync(), staged (marker blocks abridged; see Appendix C)
ALTER TABLE "public"."Wallet" ADD CONSTRAINT "ixddl_app_Wallet$nonnegativeBalance" CHECK ("balance" >= 0) NOT VALID;
DO $ixddl$ ... COMMENT ON CONSTRAINT ... IS 'prisma-ddl:v1:app:check:nonnegativeBalance:<specDigest>:<md5>' ... $ixddl$;
ALTER TABLE "public"."Wallet" VALIDATE CONSTRAINT "ixddl_app_Wallet$nonnegativeBalance";
DO $ixddl$ ... $ixddl$;  -- re-stamp: the catalog definition no longer says NOT VALID

-- MySQL
ALTER TABLE `Invoice` ADD CONSTRAINT `ixddl_app_Invoice$nonnegativeAmount` CHECK (`amount` >= 0);
ALTER TABLE `Invoice` DROP CHECK `ixddl_app_Invoice$nonnegativeAmount`;
```

### A.3 `expressionIndexes`

**What it is.** An index over the result of an expression rather than a bare column: case-insensitive lookups (`lower("email")`), a value pulled out of JSON, a PostGIS geometry built from columns, a trigram index over a normalised string. With `unique: true` it enforces uniqueness of the expression (for example case-insensitive unique emails). Use `schema.prisma` for every index over plain columns, including Prisma's native `GIN` / `BRIN` / partial unique indexes (behind the `partialIndexes` preview); the library refuses to create an "expression" index that turns out to be a plain column, because Prisma would treat it as its own and drop it.

Each declaration is one index. On PostgreSQL and SQLite its key is one expression. On MySQL it can have several parts, `keyParts`, in index order: a whole column first, then columns and at least one expression.

**Shape.**

| Option | Type | Default | PostgreSQL | MySQL | SQLite | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `expression` | `string` | required (on MySQL, or `keyParts`) | Yes | Yes | Yes | Must not reduce to a bare column. |
| `keyParts` | `({ column: string } \| { expression: string })[]` | none | No | Yes | No | In place of `expression`. A `{ column }` first and at least one `{ expression }`. |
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
Answer: {
  expressionIndexes: {
    // rows of one brand and one field whose JSON array holds an item
    byItem: {
      keyParts: [
        { column: 'brandId' },
        { column: 'fieldId' },
        { expression: 'CAST(`items` AS CHAR(255) ARRAY)' },
      ],
    },
  },
},

// SQLite
User: {
  expressionIndexes: {
    emailLower: { expression: 'lower("email")', unique: true, where: '"deletedAt" IS NULL' },
  },
},
```

**Plain-column guard.** After creating the index, the library checks the catalog to confirm the index has an expression key: PostgreSQL `pg_index.indexprs IS NOT NULL`, MySQL `information_schema.STATISTICS.EXPRESSION IS NOT NULL` (MySQL also refuses up front with `ER_FUNCTIONAL_INDEX_ON_FIELD`), SQLite `PRAGMA index_xinfo` row with `cid = -2`. If not, it drops the index and throws `plainColumnIndex`. So `expression: '"email"'` fails, while `lower("email")` succeeds.

**Per-dialect behavior.**

- **PostgreSQL.** With `concurrentIndexes`, `sync()` uses `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY`. An interrupted concurrent build leaves an `INVALID` index; `verify()` reports `invalidIndex`, and the next `sync()` drops and rebuilds it (`repaired`) as long as it is unowned-but-uncommented (the state an interrupted build leaves) or carries this namespace's marker. This repair happens even without `replaceChanged`.
- **MySQL.** Functional key parts need 8.0.13+, and multi-valued ones (`CAST(... AS ... ARRAY)`) 8.0.17+. No partial indexes. A query uses the key parts from the left, so put the columns every query fixes first. MySQL refuses to drop a column an expression uses, but takes a dropped plain column out of the index without a word, so `composeMigrationSql` refuses a migration that drops either, and `verify()` reports `catalogDrift` if it happens another way.
- **MySQL, and what Prisma reads.** Prisma reads a table's indexes in the byte order of their names and misreads some that hold an expression. It takes the parts after a leading expression for parts of another index, so `keyParts` starts with a column. It drops an index of several parts when the next one by name starts with an expression, so `defineDdl` refuses that order: give the indexes that start with an expression the names that sort first (capitals before lower case). An index you wrote into a migration by hand can cause the same drop, and `composeMigrationSql` then refuses the migration.
- **SQLite.** Supports `unique` and `where`. Expressions may only use deterministic functions and columns of the indexed table (SQLite rules).

**Operations.**

| Operation | PostgreSQL | MySQL | SQLite |
| --- | --- | --- | --- |
| `sync()`: missing | `CREATE [UNIQUE] INDEX [CONCURRENTLY] ...`, guard, stamp marker -> `created` | `CREATE [UNIQUE] INDEX ... (<key parts>) COMMENT '<marker>'`, guard -> `created` | `CREATE [UNIQUE] INDEX ... ((expr)) [WHERE ...]`, guard -> `created` |
| `sync()`: matches | -> `unchanged` | -> `unchanged` | -> `unchanged` |
| `sync()`: `INVALID` | Drop + rebuild -> `repaired` | n/a | n/a |
| `sync()`: changed or edited out of band | `managedDrift`; with `replaceChanged`: drop then create -> `replaced` | Same | Same |
| `sync()`: same name taken by an unowned index | `unmanagedConflict` (no marker) | `unmanagedConflict` (no marker; index names are per table in MySQL) | `unmanagedConflict` (the stored name does not start with this namespace's prefix exactly) |
| `sync()`: same name still held by an orphan, such as after a move to another table | `managedDrift`; with `prune`: drops it first -> `pruned` and `created` | n/a for indexes; the same for a check | Same |
| `sync()`: owned index edited to have no expression key | `managedDrift`; with `replaceChanged`: drop then create -> `replaced` | Same | Same |
| `sync({ prune: true })` | Drops owned indexes no longer declared | Drops marked indexes no longer declared | Drops prefixed indexes no longer declared |
| `verify()` codes | `missing`, `invalidIndex`, `plainColumnIndex`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan` | `missing`, `plainColumnIndex`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan` | `missing`, `plainColumnIndex`, `unmanagedConflict`, `catalogDrift`, `orphan` |
| Migration `before` | `DROP INDEX IF EXISTS "schema"."name";` | `DROP INDEX ... ON ...;` | `DROP INDEX IF EXISTS "name";` |
| Migration `after` | `CREATE [UNIQUE] INDEX ...` (never `CONCURRENTLY`) + guard/marker block | `CREATE [UNIQUE] INDEX ... COMMENT '<marker>';` | `CREATE [UNIQUE] INDEX ...;` |
| `dropManaged()` | Drops every owned index (not concurrently) | Drops every marked index | Drops every prefixed index |

Replacing an index is drop-then-create, so a `unique` index does not enforce uniqueness in between.

```sql
-- PostgreSQL
CREATE UNIQUE INDEX "ixddl_app_User$emailLower" ON "public"."User" USING btree ((lower("email"))) WHERE ("deletedAt" IS NULL);
CREATE INDEX "ixddl_app_User$nameTrgm" ON "public"."User" USING gin ((lower("name")) gin_trgm_ops);

-- MySQL
CREATE UNIQUE INDEX `ixddl_app_Invoice$emailLower` ON `Invoice` ((LOWER(`email`))) COMMENT 'prisma-ddl:v1:app:expressionIndex:emailLower:7309511830eed442';

-- SQLite
CREATE UNIQUE INDEX "ixddl_app_User$emailLower" ON "User" ((lower("email"))) WHERE ("deletedAt" IS NULL);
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
      elements: [`"roomId" WITH =`, `tsrange("startsAt", "endsAt") WITH &&`],
      where: `"cancelledAt" IS NULL`,
    },
  },
},
```

**Operations.** Same reconciliation as PostgreSQL checks, without staging: an `EXCLUDE` constraint cannot be added `NOT VALID`, so `ADD CONSTRAINT` builds its index and checks existing rows while holding `ACCESS EXCLUSIVE`.

| Operation | Behavior |
| --- | --- |
| `sync()` | missing -> `ADD CONSTRAINT ... EXCLUDE ...`, stamp -> `created`; matches -> `unchanged`; changed or edited out of band -> `managedDrift`, or with `replaceChanged` drop + add -> `replaced`; same name without marker -> `unmanagedConflict`; `prune` drops owned, undeclared exclusions. |
| `verify()` codes | `missing`, `unmanagedConflict`, `specDrift`, `catalogDrift`, `orphan`. |
| Migration | `before`: `ALTER TABLE ... DROP CONSTRAINT IF EXISTS ...;` `after`: `ADD CONSTRAINT ... EXCLUDE ...;` + marker block. |
| `dropManaged()` | Drops every owned exclusion constraint. |

```sql
ALTER TABLE "public"."Booking" ADD CONSTRAINT "ixddl_app_Booking$noRoomOverlap" EXCLUDE USING gist ("roomId" WITH =, tsrange("startsAt", "endsAt") WITH &&) WHERE ("cancelledAt" IS NULL);
```

---

## Appendix B: Operations

### Handle methods

| Method | PostgreSQL | MySQL | SQLite | Returns |
| --- | --- | --- | --- | --- |
| `ensureExtensions(conn)` | Yes | No | No | `Promise<void>` |
| `sync(conn, options?)` | Yes | Yes | Yes | `Promise<SyncResult>` |
| `verify(conn)` | Yes | Yes | Yes | `Promise<VerifyResult>` |
| `verifyOrThrow(conn)` | Yes | Yes | Yes | `Promise<void>` |
| `dropManaged(conn)` | Yes | Yes | Yes | `Promise<readonly string[]>` (dropped names) |
| `migrationSqlParts(previous)` | Yes | Yes | Yes | `MigrationSqlParts` (`{ before: string; after: string }`) |
| `composeMigrationSql(previous, prismaMigrationSql?, options?)` | Yes (`options: { concurrentIndexes? }`) | Yes (no `options`) | Yes (no `options`) | `string` |
| `prebuildConcurrentPrismaIndexes(conn, pendingMigrationSqls)` | Yes | No | No | `Promise<PrebuildConcurrentResult>` (`{ created; repaired; skipped }`) |
| `migrationChangeSince(previous, prismaMigrationSql?)` | Yes | Yes | Yes | `DdlMigrationChange` |
| `replayMigrationChanges(changes)` | Yes | Yes | Yes | the definition, or `null` when there are no changes |

Handle properties: `dialect`, `namespace`; `schema` (PostgreSQL always, MySQL when given); `extensions` (PostgreSQL); `definition`, the input as plain JSON, copied when the handle was defined.

### `sync(conn, options?)`

Brings the live database in line with the definition. Statements run one at a time through `conn.execute`, not inside a transaction the library opens; if one fails, earlier ones stay applied and the error propagates. Re-running is safe.

Order: `ensureExtensions` (PostgreSQL), then `prune`, then checks, expression indexes, and exclusion constraints. Pruning first lets an object take a name that a removed one still held, as when a key changes from an expression index to an exclusion constraint. Such a change needs `prune: true`.

| Option | Type | Default | Dialects | Effect |
| --- | --- | --- | --- | --- |
| `replaceChanged` | `boolean` | `false` | All | Drop and recreate owned objects whose declaration changed or that were edited out of band. Without it those objects throw `managedDrift` and `sync()` stops. |
| `prune` | `boolean` | `false` | All | Drop owned objects in this namespace that are no longer declared. Off by default so switching branches against a shared database never silently removes invariants. Extensions are never pruned. |
| `concurrentIndexes` | `boolean` | engine setting (`false`) | PostgreSQL | See [Engine settings](#engine-settings-postgresql). |
| `stagedCheckValidation` | `boolean` | engine setting (`true`) | PostgreSQL | See [Engine settings](#engine-settings-postgresql). |

`SyncResult` lists generated object names by outcome: `created`, `replaced`, `repaired` (PostgreSQL `VALIDATE`, invalid-index rebuild; MySQL `NOT ENFORCED` re-add; always empty on SQLite), `pruned`, `unchanged`.

### `verify(conn)` and `verifyOrThrow(conn)`

`verify` reads the catalog and returns `{ ok, diagnostics }`. It makes no changes. Each diagnostic is `{ code, kind, name, table?, message }`, where `kind` is one of `extension`, `check`, `expressionIndex`, `exclusion`. Codes are listed in [Appendix D](#appendix-d-diagnostic-codes). `verifyOrThrow` throws `DdlError('verificationFailed')` whose message lists every diagnostic as `[code] message`.

### `migrationSqlParts(previous)` and `composeMigrationSql(previous, prismaMigrationSql?, options?)`

Both compute the delta between `previous` and the current definition; `previous = null` means "everything", for a baseline.

`previous` is a definition for the same dialect, usually `replayMigrationChanges(saved)`. `null` means there is none. The dialect is not recorded in a saved change, so keep one migrations folder per database. A different `namespace` or `schema` throws `invalidDefinition`.

| Change between `previous` and now | `before` (runs before Prisma's SQL) | `after` (runs after Prisma's SQL) |
| --- | --- | --- |
| New PostgreSQL extension | `CREATE EXTENSION IF NOT EXISTS` | None |
| Object removed | Drop | None |
| Object added | None | Create (+ marker block on PostgreSQL) |
| Object changed (spec digest differs) | Drop | Create |
| Unchanged | None | None |
| Managed objects Prisma's SQL removes (`composeMigrationSql` only): on PostgreSQL a dropped table's, and those that use a dropped column; on SQLite a rebuilt table's (`DROP TABLE` / `ALTER TABLE ... RENAME TO`). On MySQL, a declared object on a dropped table or using a dropped column throws `invalidDefinition`. | Drop them (PostgreSQL) | Re-create the declared ones, even if unchanged |

Drops go before Prisma's SQL so they still succeed when the same migration drops or renames the table, or when one kind replaces another under the same generated name. Within `before`, drops run indexes -> exclusions -> checks; within `after`, creates run checks -> indexes -> exclusions.

`composeMigrationSql` returns `before`, then Prisma's SQL, then `after`. A leading `CREATE SCHEMA IF NOT EXISTS ...;` from Prisma stays first. On PostgreSQL with `concurrentIndexes`, it also rewrites Prisma's index statements as described in [Engine settings](#engine-settings-postgresql).

Migration SQL differs from `sync()` in three ways: PostgreSQL checks are added in one `ADD CONSTRAINT` (no `NOT VALID`), managed indexes are never `CONCURRENTLY`, and there is no live catalog to compare against, so a name collision surfaces as a database error when the migration runs.

All three dialects are tested end to end through `prisma migrate deploy`: PostgreSQL with a baseline, removals, a concurrent prebuild and a shadow-database replay; MySQL with a baseline and a change; SQLite with a baseline and a table Prisma rebuilds.

### `migrationChangeSince(previous, prismaMigrationSql?)` and `replayMigrationChanges(changes)`

**What it covers.** Every change made through the definition (adding, changing and removing checks, expression indexes and exclusions), across merged branches and deleted unapplied migrations, and what Prisma's own SQL does to those objects: a dropped table, a dropped or retyped column, a SQLite rebuild. Migrations edited by hand to rename, swap or replace tables and columns are followed where the SQL makes the result clear, and are otherwise not tracked. Run `verifyOrThrow` after `prisma migrate deploy`: it fails on any managed object that is missing, drifted or orphaned, whatever caused it. Replay errs toward forgetting an object whose SQL might use a dropped column: a word it cannot tell from the column, such as `YEAR` in `EXTRACT(YEAR FROM ...)` beside a dropped `year` column, makes it forget an object another branch added that the database kept, and the next migration then fails on its create with "already exists"; drop that object by hand at the top of that migration. Two branches that each add an object under the same key both write its create, as two branches adding one Prisma index do; the key conflicts in the definition when they merge, and the later branch's migration is written again from the merged history.

`migrationChangeSince(previous, prismaMigrationSql?)` returns what turns `previous` into the current definition, as plain JSON to save with the migration:

```json
{
  "namespace": "app",
  "extensions": ["pg_trgm"],
  "objects": [
    { "path": ["User", "expressionIndexes", "nameTrgm"], "declaration": { "expression": "lower(\"name\")", "method": "gin", "operatorClass": "gin_trgm_ops" } },
    { "path": ["User", "checkConstraints", "agePositive"], "declaration": null }
  ]
}
```

Each object is listed whole when it was added or changed, and with `"declaration": null` when it was dropped. A declaration that renders the same SQL as before, such as a default spelled out, is no change. `extensions` lists the PostgreSQL extensions added (an extension is never dropped); MySQL and SQLite changes have none. The change is read from the copy the handle took when it was defined, the same copy its SQL comes from, so editing the definition object afterwards changes neither. A `previous` from another namespace or schema throws `invalidDefinition`.

Pass the Prisma SQL you gave `composeMigrationSql`. Prisma's SQL can remove managed objects without your definition changing. A dropped table takes all of them; the change lists it under `clearedTables` and replay forgets what it held. A dropped column takes the objects that use it: on PostgreSQL every check and index (Prisma changes a column's type this way, with `DROP COLUMN` and `ADD COLUMN`), on MySQL a check that uses only that column. A column renamed away counts too, since its objects go with it under the new name. The change lists it under `droppedColumns`, by the name it had before the migration (renames are followed in order), and replay forgets the objects whose SQL names it: a quoted identifier as the database compares it, or a bare word in any case; never text inside a string literal or comment, a function call (`year(`), a cast (`::date`, `AS date`) or a typed literal (`date '...'`). On MySQL only checks are forgotten, since MySQL refuses to drop a column a functional index uses. On PostgreSQL, `composeMigrationSql` drops those objects first and creates the declared ones again after Prisma's SQL (its drops are `IF EXISTS`), and the change lists them. MySQL has no `IF EXISTS` to make that safe after a merge, so its `composeMigrationSql` throws `invalidDefinition` when a declared check or functional index uses a dropped column, or when a dropped table still has declared objects (a table replaced by hand): remove them in that migration's definition and add them again in the next. A SQLite rebuild clears the table and `composeMigrationSql` creates its declared indexes again; a SQLite column renamed away takes its indexes with it (SQLite rewrites their expressions to the new name), so they are rebuilt on the column of the old name as on PostgreSQL. Table renames are followed in order, so a table renamed away and then dropped is cleared. Only tables in the handle's schema count (an unqualified name is the handle's); a MySQL definition with no `schema` throws on a database-qualified name, since it cannot tell which database that is.

`replayMigrationChanges(changes)` folds saved changes, oldest first, into one definition. It matches objects by the names they hold in the database, under the same rules that refuse two objects of one name in a definition, not only by where they are declared: on MySQL and SQLite names ignore case, so `User.email` and `User.Email` hold one name, and on PostgreSQL a check and an exclusion of one table share a constraint name. An added object replaces every object holding one of its names. A dropped one removes each holder its drop statement reaches: on PostgreSQL `DROP CONSTRAINT` takes a check or an exclusion of the name, and `DROP INDEX` only an index; a check and an expression index can share a name. A table the migration cleared first loses all its objects. A table it renamed away (PostgreSQL and MySQL, recorded as `renamedTables`) takes its objects with it under their old names, so replay throws `invalidDefinition` if one still holds any it held before that migration: move them to the new name in the migration's definition, which drops them before Prisma's rename and creates them after it. Objects the migration itself creates on a table renamed into the old name (a table swap) are kept. MySQL renames are read from `RENAME TABLE` and from every `ALTER TABLE ... RENAME [TO | AS]` clause.

Two merged branches that each added a migration replay to both their objects; deleting an unapplied migration's folder removes its change, so the next migration writes its objects again. Every change must come from this handle's namespace and schema (an omitted PostgreSQL schema is `public`), and the result is validated as a definition, so a hand-edited or corrupt file throws `invalidDefinition`.

### `dropManaged(conn)`

Drops every object this namespace owns, whether or not it is still declared: PostgreSQL indexes and constraints; MySQL marked indexes and prefixed checks; SQLite prefixed indexes. Never drops extensions. Useful before a destructive dev `db push`.

### `ensureExtensions(conn)` (PostgreSQL)

See [A.1](#a1-extensions).

### `prebuildConcurrentPrismaIndexes(conn, pendingMigrationSqls)` (PostgreSQL)

Builds Prisma's own new indexes `CONCURRENTLY`, outside any transaction, before `prisma migrate deploy` runs. Pass the contents of the pending `migration.sql` files, in order. Requires migrations composed with `concurrentIndexes` so their index statements are `IF NOT EXISTS`.

1. Runs `ensureExtensions`.
2. Statements without `IF NOT EXISTS` are skipped. For each `CREATE [UNIQUE] INDEX IF NOT EXISTS` statement: skips it if the index has the managed prefix, its table is created or structurally altered in this or an earlier pending migration, or the same SQL drops it; skips it if the table does not exist yet.
3. Otherwise runs `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` with a schema-qualified table, then checks the result is valid and is the pending index (`created`). PostgreSQL makes that comparison: the pending index is built on an empty temporary copy of the table, so the role needs the `TEMPORARY` privilege. That copy has the table's own name, so the session must not already have a temporary table called that, and an index expression should qualify a column with the table name at most, not the schema. PostgreSQL cannot build an index concurrently on a partitioned table, so leave those migrations without `concurrentIndexes`. An existing valid, matching index is `skipped`; an existing invalid one is dropped concurrently and rebuilt (`repaired`).
4. Throws `unmanagedConflict` if an existing index or relation with that name does not match the pending statement (including primary-key indexes), or if an invalid index would be silently skipped by `IF NOT EXISTS` on a table the migration alters.

---

## Appendix C: Ownership, naming, and markers

### Generated names

Every object is named `ixddl_<namespace>_<Table>$<key>`.

```
ixddl_app_Wallet$nonnegativeBalance
ixddl_app_VeryLongOrganizationMembershipTableName$very_3c7fa33d   (key "very_long_descriptive_constraint": truncated + hashed)
ixddl_app_Audit_Log$check_1ece522f                                (table "Audit-Log": sanitised + hashed)
```

- Characters outside `[A-Za-z0-9_]` in the table name or key become `_`, and an 8-hex SHA-256 suffix is added so `Audit-Log` and `Audit_Log` stay distinct.
- `$` separates the table from the key. It never occurs in a sanitized part, so `A_B.c` and `A.B_c` get different names (`ixddl_app_A_B$c`, `ixddl_app_A$B_c`). The three databases accept it in a quoted name, and the library always quotes.
- If the name exceeds the dialect limit (PostgreSQL 63 bytes, MySQL 64, SQLite 128), the head is truncated and the same hash suffix is added. If the namespace alone leaves no room, `defineDdl` throws `invalidDefinition`.
- When replay reads a Prisma `DROP TABLE` or rename, MySQL table names are compared exactly, as the database spells them (MySQL on Unix keeps their case, and Prisma writes each table that way). Index and check names are compared without case, as MySQL compares them, and two tables that differ only in case cannot hold indexes of one key, across branches too: replay keeps one of them.
- MySQL and SQLite ignore case in these names, and the library matches them the same way: changing only the case of a key is a changed object, not a new one. Namespaces are matched exactly, so `app` and `App` never touch each other's objects, though they cannot both use the same table and key.
- Namespaces cannot contain `_`, so the prefix `ixddl_<namespace>_` of one namespace is never a prefix of another's.

### Markers

Where the database can store a comment, the library records ownership and a digest of the declaration:

```
prisma-ddl:v1:<namespace>:<kind>:<key>:<specDigest>[:<catalogDigest>]
```

- `kind` is `check`, `expressionIndex`, or `exclusion`.
- `specDigest`: first 16 hex characters of a SHA-256 over the normalised declaration (dialect, kind, table, key, and every option).
- `catalogDigest` (PostgreSQL only): MD5 of the definition PostgreSQL reports for the object (`pg_get_constraintdef` or `pg_get_indexdef`), computed with `search_path = pg_catalog` so the caller's `search_path` does not matter.

| Dialect | Where the marker lives | How ownership is decided |
| --- | --- | --- |
| PostgreSQL | `COMMENT ON CONSTRAINT` / `INDEX` (5 fields after `prisma-ddl:v1:`) | Name has the namespace prefix **and** a marker of the right namespace and kind |
| MySQL indexes | Index `COMMENT` (4 fields after `prisma-ddl:v1:`) | Prefix + marker |
| MySQL checks | none (MySQL cannot comment a check) | Prefix only |
| SQLite | none | Prefix only |

A PostgreSQL marker block, as emitted after every constraint (index blocks follow the same pattern):

```sql
DO $ixddl$
DECLARE _def pg_catalog.text; _old_sp pg_catalog.text := pg_catalog.current_setting('search_path');
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO STRICT _def
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
  WHERE n.nspname = 'public' AND r.relname = 'Wallet' AND c.conname = 'ixddl_app_Wallet$nonnegativeBalance';
  PERFORM pg_catalog.set_config('search_path', _old_sp, true);
  EXECUTE pg_catalog.format('COMMENT ON CONSTRAINT %I ON %I.%I IS %L', 'ixddl_app_Wallet$nonnegativeBalance', 'public', 'Wallet',
    'prisma-ddl:v1:app:check:nonnegativeBalance:1350a7e51a73d5cc:' || pg_catalog.md5(_def));
END;
$ixddl$;
```

The dollar-quote tag changes (`$ixddl_1$`, ...) if the body would contain the default tag.

### Drift, conflicts, and orphans

| Term | Meaning |
| --- | --- |
| **Spec drift** | The owned object was created from a different declaration (marker's `specDigest` differs). You changed the declaration. |
| **Catalog drift** | The declaration matches but the object itself was changed outside the library (PostgreSQL: catalog digest differs; MySQL and SQLite: the stored definition no longer matches the expected one). |
| **Unmanaged conflict** | An object with the generated name exists but the library does not own it (no marker, or another namespace's). The library never modifies or drops it. |
| **Orphan** | An object this namespace owns that is no longer declared on that table. Reported by `verify()`, removed only by `sync({ prune: true })` or `dropManaged()`. |

A Prisma migration can also disturb an object you did not change: changing a column's type gives `catalogDrift` on PostgreSQL, and dropping and re-adding a column drops the objects on it, which gives `missing`. `verifyOrThrow()` after the deploy catches both.

Extensions are not owned objects: they have no marker, are never orphans, and are never dropped.

---

## Appendix D: Diagnostic codes

`DdlDiagnosticCode`, as returned in `verify().diagnostics`.

| Code | Meaning | Kinds and dialects that emit it | What `sync()` does |
| --- | --- | --- | --- |
| `missing` | Declared object not found. An orphan may still have its name. | All kinds; `extension` on PostgreSQL. | Creates it (`created`). If an orphan has the name: `managedDrift`, or with `prune: true` drops the orphan first. Extensions: `CREATE EXTENSION IF NOT EXISTS`. |
| `specDrift` | Owned object built from a different declaration. | PostgreSQL `check`, `expressionIndex`, `exclusion`; MySQL `expressionIndex` (marker digest). | Throws `managedDrift`; with `replaceChanged: true` replaces it (`replaced`). |
| `catalogDrift` | Object changed outside the library. | PostgreSQL `check`, `expressionIndex`, `exclusion`; MySQL `check` (clause or letter case of the key), `expressionIndex` (key parts or uniqueness); SQLite `expressionIndex` (stored SQL). | Throws `managedDrift`; with `replaceChanged: true` replaces it (`replaced`). |
| `unvalidated` | Check exists as `NOT VALID`. | PostgreSQL `check`. | If otherwise unchanged: `VALIDATE CONSTRAINT` + re-stamp (`repaired`). Fails with the database error if rows still violate it. |
| `notEnforced` | Check is `NOT ENFORCED`. | MySQL `check`. | If the clause matches: drop + re-add (`repaired`). |
| `invalidIndex` | Index is `INVALID` (`indisvalid = false`), usually after an interrupted `CONCURRENTLY` build. | PostgreSQL `expressionIndex`. | Drops and rebuilds it (`repaired`), even without `replaceChanged`. |
| `plainColumnIndex` | Owned index has no expression key. | `expressionIndex`, all dialects. | Throws `managedDrift`; with `replaceChanged: true` replaces it (`replaced`). |
| `unmanagedConflict` | Name taken by an object the library does not own. | PostgreSQL `check`, `expressionIndex`, `exclusion`; MySQL `check`, `expressionIndex`; SQLite `expressionIndex`. | Throws `DdlError('unmanagedConflict')`. Rename the key or remove the other object. |
| `orphan` | Owned object no longer declared. | PostgreSQL `check`, `exclusion`, `expressionIndex`; MySQL `check`, `expressionIndex`; SQLite `expressionIndex`. | Nothing by default; dropped with `prune: true` (`pruned`). |

---

## Appendix E: Error codes

Every error the library raises itself is a `DdlError` with a `code` (`DdlErrorCode`). `instanceof DdlError` works across ESM and CommonJS copies of the package. Database errors (a failed `VALIDATE`, a constraint violation while adding a check, a name collision inside a migration) are passed through unchanged.

| Code | Thrown when | How to fix |
| --- | --- | --- |
| `invalidDefinition` | The definition is malformed: non-plain object (class instance) or non-enumerable property; an unknown key; bad namespace; empty or NUL-containing SQL; object key not matching `^[A-Za-z_][A-Za-z0-9_$]*$`; unknown index or exclusion `method`; `unique` with a non-`btree` PostgreSQL method; empty `elements`; duplicate generated names; namespace too long for the identifier limit; MySQL index comment over 1024 bytes; MySQL `keyParts` that do not start with a column or hold no expression; MySQL index names in an order Prisma misreads. Also: an unknown `sync()` option, or on PostgreSQL an unknown `composeMigrationSql()` option; a previous definition or saved change with another namespace or schema; a corrupt saved change or a renamed table that still holds pre-rename objects during `replayMigrationChanges`; on MySQL, `composeMigrationSql` dropping a table or column used by a declared object, or a managed index Prisma misread, or a database-qualified table name when `schema` is omitted; MySQL connection with no `DATABASE()` and no `schema`; non-string Prisma SQL; a `prismaDdl` engine setting that is not a boolean. | Correct the definition or the call. The message names the offending path (`tables.User.expressionIndexes.emailLower...`). |
| `unsupportedDialectFeature` | A key or option only another dialect supports: `extensions` / `exclusionConstraints` outside PostgreSQL, `checkConstraints` on SQLite, `where` on MySQL indexes, `concurrentIndexes` or `stagedCheckValidation` passed to MySQL or SQLite `sync()`. Also an unparseable MySQL version, MySQL below 8.0.16 with checks or below 8.0.13 with expression indexes, or any MariaDB. | Remove the option, or upgrade the server. |
| `plainColumnIndex` | An expression index turned out to be a plain-column index; the library drops it again. | Declare plain-column indexes in `schema.prisma`. |
| `unmanagedConflict` | An object of the generated name exists but is not owned by this namespace. `prebuildConcurrentPrismaIndexes` also throws it for an existing index or relation that conflicts with a pending index. | Rename the object key, or drop or rename the other object. The library never takes over objects it did not create. |
| `managedDrift` | `sync()` found an owned object whose declaration changed or that was edited out of band, and `replaceChanged` is `false`. | Run `sync({ replaceChanged: true })` if the change is intended, or restore the declaration. |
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

`query` must return row objects keyed by column alias. The library sends one statement per call (a PostgreSQL `DO` block is one statement). For PostgreSQL `CONCURRENTLY` builds, the connection must not be inside a transaction. The adapters below are the ones the test suite uses.

**PostgreSQL (`pg`)**

```ts
// db/conn.ts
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
| `@inixiative/prisma-ddl/postgresql` | `defineDdl`, `DdlError`, `prepareConcurrentMigrationSql` | `PostgresDdlDefinition`, `PostgresTableDdl`, `PostgresExpressionIndex`, `PostgresExclusionConstraint`, `PostgresIndexMethod`, `PostgresSyncOptions`, `PostgresComposeMigrationOptions`, `PostgresDdlHandle`, `PrebuildConcurrentResult`, `PrismaDdlEngineGlobals` |
| `@inixiative/prisma-ddl/mysql` | `defineDdl`, `DdlError` | `MysqlDdlDefinition`, `MysqlTableDdl`, `MysqlExpressionIndex`, `MysqlIndexKeyPart`, `MysqlDdlHandle` |
| `@inixiative/prisma-ddl/sqlite` | `defineDdl`, `DdlError` | `SqliteDdlDefinition`, `SqliteTableDdl`, `SqliteExpressionIndex`, `SqliteDdlHandle` |
| `@inixiative/prisma-ddl` | `definePostgresDdl`, `defineMysqlDdl`, `defineSqliteDdl`, `DdlError`, `prepareConcurrentMigrationSql` | All of the above |

Every subpath also exports the shared types `DdlErrorCode`, `DdlDiagnostic`, `DdlDiagnosticCode`, `DdlObjectKind`, `VerifyResult`, `SyncOptions`, `SyncResult`, `MigrationSqlParts`, `SqlConnection`, `DdlMigrationChange`, `DdlMigrationChangeObject`, and `DdlMigrationChangePath` (the root adds `DdlDialect`).

`prepareConcurrentMigrationSql(sql, defaultSchema = 'public', skipPrefix?)` is the rewrite `composeMigrationSql` applies with `concurrentIndexes`: it adds `IF NOT EXISTS` to `CREATE [UNIQUE] INDEX` statements whose table is not created, structurally altered, or whose index is not dropped in the same SQL, skipping names that start with `skipPrefix`.

The full verb list, including internal functions, is in [`docs/VERBS.md`](./VERBS.md).
