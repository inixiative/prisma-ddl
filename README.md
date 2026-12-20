# `@inixiative/prisma-ddl`

Dialect-aware declarative SQL DDL companion for Prisma 7: **extensions**, **check constraints**, **expression indexes** (`btree`, `gin`, `gist`, `hash`, partial `WHERE`), **exclusion constraints**, **guarded immutable tables**, and **out-of-transaction `CONCURRENTLY` index builds** — working across both `prisma db push` and `prisma migrate`.

Zero runtime dependencies. Separate per-dialect entry points (`/postgresql`, `/mysql`, `/sqlite`) so unsupported features fail at compile time and runtime.

## Why this exists

Prisma 7 manages tables, foreign keys, B-tree indexes, partial unique indexes, `GIN`, and `BRIN` natively in `schema.prisma`, and introspects/drops any plain-column index not declared there.

At the same time, Prisma 7 ignores **extensions** (outside the `postgresqlExtensions` preview), **check constraints**, **expression indexes** (such as `lower("email")` or PostGIS `GIST` over JSON coordinates), **exclusion constraints**, and **triggers** on both `db push` and `migrate diff --exit-code`.

`@inixiative/prisma-ddl` owns only what Prisma cannot express, with one declarative spec and two materialization paths:
- **Pre-launch / dev / test (`db push`)**: `ensureExtensions()` → `prisma db push` → `sync()` → `verify()`
- **Launched apps (`migrate`)**: `composeMigrationSql(null, prismaDiffSql)` for baselines and `composeMigrationSql(previous, prismaMigrationSql)` for incremental changes (including drops for removed objects and automatic SQLite `RedefineTables` re-emission), so `prisma migrate deploy` + `verify()` remain the single source of truth.

## Usage (PostgreSQL)

```ts
import { configureDdl, defineDdl } from '@inixiative/prisma-ddl/postgresql';

// Optional process-wide PostgreSQL execution policy (or pass per-call options / use withDdlConfig):
configureDdl({
  concurrentIndexes: true,
  stagedCheckValidation: true,
});

export const ddl = defineDdl({
  namespace: 'app',
  extensions: ['pg_trgm', 'postgis'],
  tables: {
    Wallet: {
      checkConstraints: {
        nonnegative_balance: `"balance" >= 0`,
      },
    },
    Address: {
      expressionIndexes: {
        geo_gist: {
          method: 'gist',
          expression: `ST_SetSRID(ST_MakePoint(("geo"->>'lng')::double precision, ("geo"->>'lat')::double precision), 4326)`,
        },
      },
    },
    AuditLog: {
      immutable: {
        allowTruncate: true, // allow test TRUNCATE while blocking UPDATE/DELETE
        allowWhenSetting: {
          setting: 'app.allow_audit_purge',
          operations: ['delete'], // allow DELETE only when SET LOCAL app.allow_audit_purge = 'on'
        },
      },
    },
  },
});
```

## Dialect support matrix

| Construct | `/postgresql` | `/mysql` (8.0.16+) | `/sqlite` (3.9+) |
| --- | --- | --- | --- |
| `extensions` | Yes (never auto-dropped) | Compile + runtime error | Compile + runtime error |
| `checkConstraints` | Yes (`NOT VALID` + `VALIDATE` in `sync`) | Yes (enforced check) | Unsupported (requires table rebuild) |
| `expressionIndexes` | `btree`/`gin`/`gist`/`hash`, `unique` (`btree`), `where`, `operatorClass`, `CONCURRENTLY` | Functional key parts + `unique` | Expression index + `unique` + `where` |
| `exclusionConstraints` | Yes (`gist`/`spgist`, `where`) | Compile + runtime error | Compile + runtime error |
| `immutable` | Statement-level `UPDATE`/`DELETE`/`TRUNCATE` trigger + optional `SET LOCAL` exception | Row-level `UPDATE`/`DELETE` triggers + optional `@var` exception | Row-level `UPDATE`/`DELETE` triggers (strict) |
| Plain-column guard | `pg_index.indexprs IS NOT NULL` | `STATISTICS.EXPRESSION IS NOT NULL` | `PRAGMA index_xinfo` `cid = -2` |

## Dialect caveats

- **PostgreSQL `immutable` exceptions (`allowWhenSetting`)**: Always use `SET LOCAL` inside an explicit transaction when setting an exception variable; session-level `SET` leaks across pooled connections if not reset. Guarded immutability prevents accidental application mutations — it is not a database privilege boundary against roles that can run arbitrary SQL.
- **MySQL `immutable` triggers**: MySQL `TRUNCATE TABLE` and foreign-key `ON DELETE/UPDATE CASCADE` actions do not fire triggers. Session variables (`SET @var = 1`) persist on a pooled connection until reset (`SET @var = NULL`).
- **SQLite `immutable` triggers & `RedefineTables`**: SQLite `INSERT OR REPLACE` only fires `BEFORE DELETE` triggers when `PRAGMA recursive_triggers = ON`. When Prisma generates a `RedefineTables` migration (`DROP TABLE` + `ALTER TABLE ... RENAME TO`), `composeMigrationSql(previous, prismaMigrationSql)` detects rebuilt tables and automatically re-emits their managed expression indexes and triggers.
