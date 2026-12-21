import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { defineDdl as defineMysqlDdl } from '../src/mysql';
import {
  type DdlMigrationChange,
  defineDdl,
  type PostgresDdlHandle,
  type PostgresTableDdl,
} from '../src/postgresql';
import { defineDdl as defineSqliteDdl } from '../src/sqlite';

const define = (tables: Record<string, PostgresTableDdl>, extensions: string[] = []) =>
  defineDdl({ namespace: 'test', extensions, tables });
const checks = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, `"${name}" > 0`]));
const user = (...names: string[]) => define({ User: { checkConstraints: checks(...names) } });

// Saved as JSON between migrations, as an app keeps them on disk.
const replay = (...changes: DdlMigrationChange[]) =>
  user().replayMigrationChanges(JSON.parse(JSON.stringify(changes)));
const baseline = user('a').migrationChangeSince(null);
const since = (handle: PostgresDdlHandle) => handle.migrationChangeSince(replay(baseline));
const nothingToWrite = { before: '', after: '' };

describe('replaying the change each migration saved', () => {
  test('leaves nothing to write after two branches that each added an object merge', () => {
    const merged = replay(baseline, since(user('a', 'b')), since(user('a', 'c')));
    expect(user('a', 'b', 'c').migrationSqlParts(merged)).toEqual(nothingToWrite);
  });

  test('keeps an older branch’s drop when a newer one still listed the object', () => {
    const merged = replay(baseline, since(user()), since(user('a', 'c')));
    expect(user('c').migrationSqlParts(merged)).toEqual(nothingToWrite);
    expect(user('a', 'c').migrationSqlParts(merged).after).toContain('ixddl_test_User$a');
  });

  test('writes an object again when the migration that added it was deleted', () => {
    const addB = since(user('a', 'b'));
    const addC = user('a', 'b', 'c').migrationChangeSince(replay(baseline, addB));
    const { after } = user('a', 'b', 'c').migrationSqlParts(replay(baseline, addC));
    expect(after).toContain('ixddl_test_User$b');
    expect(after).not.toContain('ixddl_test_User$c');
  });

  test('replaces a changed object whole, and keeps an extension no longer declared', () => {
    const index = {
      expression: 'lower("name")',
      method: 'gin',
      operatorClass: 'gin_trgm_ops',
    } as const;
    const withIndex = (nameLower: object, extensions: string[]) =>
      define({ User: { expressionIndexes: { nameLower } } } as never, extensions);
    const first = withIndex(index, ['pg_trgm']).migrationChangeSince(null);
    const plain = withIndex({ expression: 'lower("name")' }, []);
    const replayed = replay(first, plain.migrationChangeSince(replay(first)));
    expect(replayed?.tables).toEqual(plain.definition.tables);
    expect(replayed?.extensions).toEqual(['pg_trgm']);
  });

  test('records no change for a default spelled out, so a deleted migration’s object comes back', () => {
    const index = (options: object, ...names: string[]) =>
      define({
        User: {
          expressionIndexes: { n: { expression: 'lower("email")', ...options } },
          checkConstraints: checks(...names),
        },
      });
    const addIndex = index({}, 'a').migrationChangeSince(replay(baseline));
    const spelledOut = index({ unique: false, where: undefined }, 'a', 'b');
    const addCheck = spelledOut.migrationChangeSince(replay(baseline, addIndex));
    expect(addCheck.objects.map(({ path }) => path)).toEqual([['User', 'checkConstraints', 'b']]);

    const { after } = spelledOut.migrationSqlParts(replay(baseline, addCheck));
    expect(after).toContain('ixddl_test_User$n');

    const makeUnique = index({ unique: true }, 'a').migrationChangeSince(
      replay(baseline, addIndex),
    );
    const merged = replay(baseline, addIndex, makeUnique, addCheck);
    expect(index({ unique: true }, 'a', 'b').migrationSqlParts(merged)).toEqual(nothingToWrite);
  });

  test('records an extension once, however its name is spaced', () => {
    const addExtension = define({}, ['pg_trgm']).migrationChangeSince(null);
    const spaced = define({ User: { checkConstraints: checks('a') } }, [' pg_trgm ']);
    const addCheck = spaced.migrationChangeSince(replay(addExtension));
    expect(addCheck).not.toHaveProperty('extensions');
    expect(spaced.migrationSqlParts(replay(addCheck)).before).toContain('"pg_trgm"');
  });

  test('takes the last change when two branches touched the same object', () => {
    const check = (sql: string) => define({ User: { checkConstraints: { a: sql } } });
    const [older, newer] = [check('"a" > 1'), check('"a" > 2')];
    expect(replay(baseline, since(older), since(newer))?.tables).toEqual(newer.definition.tables);
    expect(replay(baseline, since(user()), since(newer))?.tables).toEqual(newer.definition.tables);
    expect(replay(baseline, since(newer), since(user()))?.tables).toEqual({});
  });

  test('holds one object when a name moved between a check and an exclusion', () => {
    const exclusion = define({
      User: { exclusionConstraints: { a: { elements: ['"a" WITH ='] } } },
    });
    const changedCheck = define({ User: { checkConstraints: { a: '"a" > 2' } } });
    const merged = replay(baseline, since(exclusion), since(changedCheck));
    expect(merged?.tables).toEqual(changedCheck.definition.tables);

    // The older branch made it a check; the newer one's DROP CONSTRAINT takes that check.
    const exclusionBase = exclusion.migrationChangeSince(null);
    const from = (handle: PostgresDdlHandle) => handle.migrationChangeSince(replay(exclusionBase));
    expect(replay(exclusionBase, from(user('a')), from(user()))?.tables).toEqual({});
  });

  test('keeps names an object prototype also has', () => {
    const odd = define({ toString: { checkConstraints: checks('constructor', 'valueOf') } });
    expect(replay(odd.migrationChangeSince(null))?.tables).toEqual(odd.definition.tables);
  });

  test('has nothing to replay before any migration saved a change', () => {
    expect(replay()).toBeNull();
  });

  test('keeps the schema, and leaves nothing to write for the definition it came from', () => {
    const inSchema = defineDdl({
      namespace: 'test',
      schema: 'app',
      tables: { User: { checkConstraints: checks('a') } },
    });
    const replayed = inSchema.replayMigrationChanges([inSchema.migrationChangeSince(null)]);
    expect(replayed?.schema).toBe('app');
    expect(inSchema.migrationSqlParts(replayed)).toEqual(nothingToWrite);
  });
});

describe('the same changes on MySQL and SQLite', () => {
  test('MySQL keeps a check and an index of one name, and records no extensions', () => {
    const mysql = (checkNames: string[], indexNames: string[]) =>
      defineMysqlDdl({
        namespace: 'test',
        tables: {
          User: {
            checkConstraints: checks(...checkNames),
            expressionIndexes: Object.fromEntries(
              indexNames.map((name) => [name, { expression: `(lower(\`${name}\`))` }]),
            ),
          },
        },
      });
    const first = mysql(['a'], []).migrationChangeSince(null);
    expect(first).not.toHaveProperty('extensions');
    const addIndex = mysql(['a'], ['a']).migrationChangeSince(
      mysql([], []).replayMigrationChanges([first]),
    );
    const merged = mysql([], []).replayMigrationChanges([first, addIndex]);
    expect(merged).not.toHaveProperty('extensions');
    expect(mysql(['a'], ['a']).migrationSqlParts(merged)).toEqual(nothingToWrite);
  });

  test('SQLite replays two merged branches with nothing left to write', () => {
    const sqlite = (...names: string[]) =>
      defineSqliteDdl({
        namespace: 'test',
        tables: {
          User: {
            expressionIndexes: Object.fromEntries(
              names.map((name) => [name, { expression: `lower("${name}")` }]),
            ),
          },
        },
      });
    const first = sqlite('a').migrationChangeSince(null);
    const base = sqlite().replayMigrationChanges([first]);
    const merged = sqlite().replayMigrationChanges([
      first,
      sqlite('a', 'b').migrationChangeSince(base),
      sqlite('a', 'c').migrationChangeSince(base),
    ]);
    expect(sqlite('a', 'b', 'c').migrationSqlParts(merged)).toEqual(nothingToWrite);
  });
});

describe('replay follows the names objects hold in the database', () => {
  test('an index moved to another table keeps its own name, so a drop elsewhere leaves it', () => {
    const index = { expression: 'lower("c")' };
    const at = (table: string, key: string) =>
      defineDdl({ namespace: 'app', tables: { [table]: { expressionIndexes: { [key]: index } } } });
    const empty = defineDdl({ namespace: 'app' });
    const base = at('A_B', 'c').migrationChangeSince(null);
    const moved = at('A', 'B_c').migrationChangeSince(empty.replayMigrationChanges([base]));
    const dropped = empty.migrationChangeSince(empty.replayMigrationChanges([base]));
    const merged = empty.replayMigrationChanges([base, moved, dropped]);
    expect(at('A', 'B_c').migrationSqlParts(merged)).toEqual(nothingToWrite);
    expect(moved.objects.map(({ path }) => path)).toEqual([
      ['A_B', 'expressionIndexes', 'c'],
      ['A', 'expressionIndexes', 'B_c'],
    ]);
    expect(at('A', 'B_c').migrationSqlParts(null).after).toContain('"ixddl_app_A$B_c"');
  });

  test('MySQL matches names case-insensitively', () => {
    const at = (key: string) =>
      defineMysqlDdl({
        namespace: 'app',
        tables: { User: { expressionIndexes: { [key]: { expression: '(lower(`email`))' } } } },
      });
    const empty = defineMysqlDdl({ namespace: 'app' });
    const base = at('email').migrationChangeSince(null);
    const renamed = at('Email').migrationChangeSince(empty.replayMigrationChanges([base]));
    const dropped = empty.migrationChangeSince(empty.replayMigrationChanges([base]));
    expect(empty.replayMigrationChanges([base, renamed, dropped])?.tables).toEqual({});
  });

  test('a PostgreSQL check and expression index of one name are both kept', () => {
    const both = define({
      User: {
        checkConstraints: checks('a'),
        expressionIndexes: { a: { expression: 'lower("a")' } },
      },
    });
    const replayed = both.replayMigrationChanges([both.migrationChangeSince(null)]);
    expect(replayed?.tables).toEqual(both.definition.tables);
  });
});

describe('a SQLite table Prisma rebuilt', () => {
  const sqlite = (...names: string[]) =>
    defineSqliteDdl({
      namespace: 'test',
      tables: {
        User: {
          expressionIndexes: Object.fromEntries(
            names.map((name) => [name, { expression: `lower("${name}")` }]),
          ),
        },
      },
    });
  const rebuildUser = 'DROP TABLE "User";\nALTER TABLE "new_User" RENAME TO "User";';

  test('loses an index another branch added, and keeps the ones it created again', () => {
    const first = sqlite('a').migrationChangeSince(null);
    const base = sqlite().replayMigrationChanges([first]);
    const addB = sqlite('a', 'b').migrationChangeSince(base);
    const rebuild = sqlite('a').migrationChangeSince(base, rebuildUser);
    expect(rebuild.clearedTables).toEqual(['user']);
    expect(rebuild.objects.map(({ path }) => path[2])).toEqual(['a']);

    const merged = sqlite().replayMigrationChanges([first, addB, rebuild]);
    expect(Object.keys(merged?.tables?.User?.expressionIndexes ?? {})).toEqual(['a']);
    expect(sqlite('a', 'b').migrationSqlParts(merged).after).toContain('ixddl_test_User$b');
  });

  test('records nothing extra without the Prisma SQL', () => {
    const first = sqlite('a').migrationChangeSince(null);
    const change = sqlite('a').migrationChangeSince(sqlite().replayMigrationChanges([first]));
    expect(change).toEqual({ namespace: 'test', objects: [] });
  });
});

describe('what a change is recorded from', () => {
  test('the definition as it was when the handle was defined', () => {
    const index = { expression: 'lower("email")' };
    const ddl = defineDdl({
      namespace: 'app',
      tables: { User: { expressionIndexes: { e: index } } },
    });
    index.expression = 'upper("email")';
    const change = ddl.migrationChangeSince(null);
    expect(change.objects[0]?.declaration).toEqual({ expression: 'lower("email")' });
    expect(ddl.migrationSqlParts(ddl.replayMigrationChanges([change]))).toEqual(nothingToWrite);

    (change.objects[0]?.declaration as { expression: string }).expression = 'changed';
    expect(ddl.migrationChangeSince(null).objects[0]?.declaration).toEqual({
      expression: 'lower("email")',
    });
  });

  test('a class instance is refused, so nothing its prototype holds is lost', () => {
    class UserDdl {
      get expressionIndexes() {
        return { email: { expression: 'lower("email")' } };
      }
    }
    for (const define of [defineDdl, defineMysqlDdl, defineSqliteDdl])
      expect(() => define({ namespace: 'app', tables: { User: new UserDdl() } } as never)).toThrow(
        expect.objectContaining({
          code: 'invalidDefinition',
          message: expect.stringContaining('tables.User'),
        }),
      );
  });

  test('a non-enumerable property is refused rather than lost', () => {
    const table = Object.defineProperty({}, 'expressionIndexes', {
      get: () => ({ a: { expression: 'lower("x")', unique: true } }),
    });
    for (const define of [defineDdl, defineMysqlDdl, defineSqliteDdl])
      expect(() => define({ namespace: 'app', tables: { User: table } } as never)).toThrow(
        /tables\.User\.expressionIndexes must be an enumerable property/,
      );
  });

  test('unique must be a boolean, when defined and in a saved change', () => {
    const index = (unique: unknown) => ({
      namespace: 'app',
      tables: { User: { expressionIndexes: { a: { expression: 'lower("x")', unique } } } },
    });
    for (const define of [defineDdl, defineMysqlDdl, defineSqliteDdl]) {
      expect(() => define(index('false') as never)).toThrow(/unique: must be a boolean/);
      expect(() => define(index(() => true) as never)).toThrow(/unique: must be a boolean/);
    }
    const ddl = defineDdl({ namespace: 'app' });
    const saved = (unique: unknown) => ({
      namespace: 'app',
      objects: [
        {
          path: ['User', 'expressionIndexes', 'a'],
          declaration: { expression: 'lower("x")', unique },
        },
      ],
    });
    const dropped = {
      namespace: 'app',
      objects: [{ path: ['User', 'expressionIndexes', 'a'], declaration: null }],
    };
    expect(() => ddl.replayMigrationChanges([saved('false'), dropped] as never)).toThrow(
      /must be a boolean/,
    );
  });

  test('a value that cannot be copied is reported by path, as before', () => {
    const withFunction = { namespace: 'app', tables: { T: { checkConstraints: { a: () => 1 } } } };
    for (const define of [defineDdl, defineMysqlDdl, defineSqliteDdl])
      expect(() => define(withFunction as never)).toThrow(
        expect.objectContaining({ name: 'DdlError', code: expect.any(String) }),
      );
  });

  test('a long MySQL key compares under the handle’s own namespace', () => {
    const ddl = defineMysqlDdl({
      namespace: 'a',
      tables: {
        User: { expressionIndexes: { ['x'.repeat(975)]: { expression: '(lower(`e`))' } } },
      },
    });
    expect(ddl.migrationChangeSince(ddl.definition).objects).toEqual([]);
  });
});

describe('changes from somewhere else', () => {
  const inSchema = (schema?: string) =>
    defineDdl({
      namespace: 'test',
      ...(schema === undefined ? {} : { schema }),
      tables: { T: { checkConstraints: checks('x') } },
    });

  test('a change from another schema or namespace is refused', () => {
    const fromA = inSchema('a').migrationChangeSince(null);
    expect(() => inSchema('b').replayMigrationChanges([fromA])).toThrow(/schema 'a'/);
    expect(() => inSchema('b').migrationChangeSince(inSchema('a').definition)).toThrow(/schema/);
    const other = defineDdl({ namespace: 'other' }).migrationChangeSince(null);
    expect(() => inSchema().replayMigrationChanges([other])).toThrow(/namespace/);
  });

  test('an omitted PostgreSQL schema is public', () => {
    const omitted = inSchema().migrationChangeSince(null);
    expect(
      inSchema('public').migrationSqlParts(inSchema('public').replayMigrationChanges([omitted])),
    ).toEqual(nothingToWrite);
  });

  test('a saved declaration that is not one is refused', () => {
    const broken = {
      namespace: 'test',
      objects: [{ path: ['T', 'expressionIndexes', 'x'], declaration: 42 }],
    } as unknown as DdlMigrationChange;
    expect(() => inSchema().replayMigrationChanges([broken])).toThrow();
  });
});

describe('a table Prisma dropped', () => {
  test('takes its objects with it on PostgreSQL and MySQL', () => {
    const pg = (names: string[]) => define({ T: { checkConstraints: checks(...names) } });
    const pgBase = defineDdl({ namespace: 'test' }).migrationChangeSince(null);
    const addCheck = pg(['positive']).migrationChangeSince(user().replayMigrationChanges([pgBase]));
    const dropTable = define({}).migrationChangeSince(
      user().replayMigrationChanges([pgBase]),
      'DROP TABLE "T";',
    );
    expect(dropTable.clearedTables).toEqual(['T']);
    const merged = user().replayMigrationChanges([pgBase, addCheck, dropTable]);
    expect(merged?.tables).toEqual({});

    const mysql = (names: string[]) =>
      defineMysqlDdl({ namespace: 'test', tables: { T: { checkConstraints: checks(...names) } } });
    const empty = defineMysqlDdl({ namespace: 'test' });
    const addMysqlCheck = mysql(['positive']).migrationChangeSince(null);
    const dropMysqlTable = empty.migrationChangeSince(null, 'DROP TABLE `T`;');
    expect(empty.replayMigrationChanges([addMysqlCheck, dropMysqlTable])?.tables).toEqual({});
  });

  test('in another schema leaves this schema’s objects alone', () => {
    const inApp = defineDdl({
      namespace: 'test',
      schema: 'app',
      tables: { User: { checkConstraints: checks('a') } },
    });
    const first = inApp.migrationChangeSince(null);
    const previous = inApp.replayMigrationChanges([first]);
    expect(inApp.migrationChangeSince(previous, 'DROP TABLE "public"."User";')).not.toHaveProperty(
      'clearedTables',
    );
    const ownDrop = inApp.migrationChangeSince(previous, 'DROP TABLE "app"."User";');
    expect(ownDrop.clearedTables).toEqual(['User']);
    expect(
      defineDdl({ namespace: 'test', schema: 'app' }).migrationChangeSince(
        previous,
        'DROP TABLE "User";',
      ).clearedTables,
    ).toEqual(['User']);
  });

  test('is read from MySQL SQL as MySQL reads it', () => {
    const empty = defineMysqlDdl({ namespace: 'test' });
    const drops = (sql: string) => empty.migrationChangeSince(null, sql).clearedTables;
    expect(
      drops("ALTER TABLE `U` ADD COLUMN `n` VARCHAR(20) DEFAULT 'O\\'Reilly';\nDROP TABLE `T`;"),
    ).toEqual(['T']);
    expect(drops('# a comment\nDROP TABLE `A`, `B` ;')).toEqual(['A', 'B']);
    expect(drops('#\nDROP TABLE `T`;')).toEqual(['T']);
    expect(drops('SELECT 1--1;\nDROP TABLE `T`;')).toEqual(['T']);
    expect(() => drops('DROP TABLE `other`.`T`;')).toThrow(/give the definition its schema/);
    const inApp = defineMysqlDdl({ namespace: 'test', schema: 'app' });
    expect(
      inApp.migrationChangeSince(null, 'DROP TABLE `app`.`A`, `other`.`B`;').clearedTables,
    ).toEqual(['A']);
  });

  test('keeps a MySQL table that differs only in case from a dropped one', () => {
    // Prisma's own diff for a removed `@@map("invoice")` model beside `Invoice`.
    const invoice = defineMysqlDdl({
      namespace: 'app',
      tables: { Invoice: { checkConstraints: checks('positive') } },
    });
    const replayed = invoice.replayMigrationChanges([
      invoice.migrationChangeSince(null),
      invoice.migrationChangeSince(invoice.definition, 'DROP TABLE `invoice`;'),
    ]);
    expect(replayed?.tables).toEqual(invoice.definition.tables);
    expect(invoice.migrationSqlParts(replayed)).toEqual(nothingToWrite);
  });

  test('replays one MySQL index key that two branches put on `Invoice` and `invoice`', () => {
    // The definition's check folds the table, so replay holds one of them, never both.
    const index = { expressionIndexes: { emailLower: { expression: '(lower(`email`))' } } };
    const at = (table: string) => defineMysqlDdl({ namespace: 'app', tables: { [table]: index } });
    const replayed = at('invoice').replayMigrationChanges([
      at('Invoice').migrationChangeSince(null),
      at('invoice').migrationChangeSince(null),
    ]);
    expect(Object.keys(replayed?.tables ?? {})).toEqual(['invoice']);
  });

  test('refuses one MySQL index key on two tables that differ only in case, as before', () => {
    const table = { expressionIndexes: { x: { expression: '(lower(`a`))' } } };
    expect(() => defineMysqlDdl({ namespace: 'app', tables: { T: table, t: table } })).toThrow(
      /Duplicate generated DDL object name/,
    );
  });

  test('lists every table of a PostgreSQL drop list, whole names only', () => {
    const drops = (sql: string) => define({}).migrationChangeSince(null, sql).clearedTables;
    expect(drops('DROP TABLE "A" , "public"."B", "other"."C";')).toEqual(['A', 'B']);
    expect(drops('DROP TABLE "A", /* retired */ "B" CASCADE;')).toEqual(['A', 'B']);
    expect(drops('DROP TABLE té;')).toEqual(['té']);
    expect(drops('DROP TABLE invoice/*retired*/, backup;')).toEqual(['backup', 'invoice']);
    expect(drops('DROP TABLE IF EXISTS Upper -- gone\n, "Kept";')).toEqual(['Kept', 'upper']);
  });

  test('only matches its own name on PostgreSQL, where case counts', () => {
    const lower = define({ t: { checkConstraints: checks('a') } });
    const dropUpper = define({ t: { checkConstraints: checks('a') } }).migrationChangeSince(
      lower.replayMigrationChanges([lower.migrationChangeSince(null)]),
      'DROP TABLE "T";',
    );
    const replayed = lower.replayMigrationChanges([lower.migrationChangeSince(null), dropUpper]);
    expect(replayed?.tables).toEqual(lower.definition.tables);
  });
});

describe('a saved file that is not a change', () => {
  const ddl = define({ T: { checkConstraints: checks('a') } });
  const corrupt = [
    null,
    { namespace: 'test' },
    { namespace: 'test', objects: [null] },
    { namespace: 'test', objects: [{ path: 'T', declaration: null }] },
    { namespace: 'test', objects: [{ path: ['T', 'checkConstraint', 'a'], declaration: null }] },
    { namespace: 'test', clearedTables: 'T', objects: [] },
    { namespace: 'test', rebuiltTables: ['T'], objects: [] },
    { namespace: 'test', objects: [{ path: ['', 'checkConstraints', 'a'], declaration: null }] },
    {
      namespace: 'test',
      objects: [{ path: ['T', 'checkConstraints', 'bad key'], declaration: null }],
    },
  ];
  test('names which change is broken', () => {
    expect(() =>
      ddl.replayMigrationChanges([ddl.migrationChangeSince(null), null as never]),
    ).toThrow('migration change 1 is not a saved change');
  });

  test.each(corrupt.map((change) => [change]))('is refused: %j', (change) => {
    expect(() => ddl.replayMigrationChanges([change as never])).toThrow(
      expect.objectContaining({ code: 'invalidDefinition' }),
    );
  });
});

describe('a table Prisma renamed', () => {
  const at = (table?: string) =>
    defineDdl({
      namespace: 'app',
      ...(table === undefined
        ? {}
        : { tables: { [table]: { checkConstraints: { positive: '"amount" > 0' } } } }),
    });

  test('refuses replay while another branch’s object is still on the old name', () => {
    const addCheck = at('Invoice').migrationChangeSince(null);
    const rename = at().migrationChangeSince(null, 'ALTER TABLE "Invoice" RENAME TO "Bill";');
    expect(rename.renamedTables).toEqual(['Invoice']);
    expect(() => at().replayMigrationChanges([addCheck, rename])).toThrow(
      /migration change 1 renames a table that still holds Invoice\.checkConstraints\.positive/,
    );
  });

  test('replays when the migration moved its objects to the new name', () => {
    const first = at('Invoice').migrationChangeSince(null);
    const previous = at('Invoice').replayMigrationChanges([first]);
    const move = at('Bill').migrationChangeSince(
      previous,
      'ALTER TABLE "Invoice" RENAME TO "Bill";',
    );
    const replayed = at('Bill').replayMigrationChanges([first, move]);
    expect(at('Bill').migrationSqlParts(replayed)).toEqual(nothingToWrite);
  });

  test('is read from every MySQL ALTER TABLE rename spelling, and never from a column rename', () => {
    const renames = (sql: string) =>
      defineMysqlDdl({ namespace: 'app' }).migrationChangeSince(null, sql).renamedTables;
    for (const sql of [
      'ALTER TABLE `Invoice` RENAME AS `Bill`;',
      'ALTER TABLE `Invoice` RENAME `Bill`;',
      "ALTER TABLE `Invoice` ADD COLUMN `tag` VARCHAR(9) DEFAULT 'a,\\'b', RENAME TO `Bill`;",
    ])
      expect(renames(sql)).toEqual(['Invoice']);
    for (const sql of [
      'ALTER TABLE `Invoice` RENAME COLUMN `a` TO `b`;',
      'ALTER TABLE `Invoice` RENAME INDEX `a` TO `b`, RENAME KEY `c` TO `d`;',
    ])
      expect(renames(sql)).toBeUndefined();
    expect(
      at().migrationChangeSince(null, 'ALTER TABLE "Invoice" RENAME "amount" TO "total";'),
    ).not.toHaveProperty('renamedTables');
  });

  test('keeps what the migration created on a table swapped in under the old name', () => {
    const swap =
      'ALTER TABLE "Invoice" RENAME TO "Invoice_old";\nALTER TABLE "Invoice_new" RENAME TO "Invoice";';
    const created = at('Invoice').migrationChangeSince(null, swap);
    expect(created.renamedTables).toEqual(['Invoice', 'Invoice_new']);
    const replayed = at('Invoice').replayMigrationChanges([created]);
    expect(at('Invoice').migrationSqlParts(replayed)).toEqual(nothingToWrite);

    const mysqlInvoice = defineMysqlDdl({
      namespace: 'app',
      tables: { Invoice: { checkConstraints: { positive: '`amount` > 0' } } },
    });
    const mysqlSwap = mysqlInvoice.migrationChangeSince(
      null,
      'RENAME TABLE Invoice TO Invoice_old, Invoice_new TO Invoice;',
    );
    expect(
      mysqlInvoice.migrationSqlParts(mysqlInvoice.replayMigrationChanges([mysqlSwap])),
    ).toEqual(nothingToWrite);
  });

  test('still refuses an object the swapped-out table kept', () => {
    const first = at('Invoice').migrationChangeSince(null);
    const swap = at('Invoice').migrationChangeSince(
      at('Invoice').replayMigrationChanges([first]),
      'ALTER TABLE "Invoice" RENAME TO "Invoice_old";\nALTER TABLE "Invoice_new" RENAME TO "Invoice";',
    );
    expect(() => at('Invoice').replayMigrationChanges([first, swap])).toThrow(
      /still holds Invoice/,
    );
  });

  test('is read from MySQL RENAME TABLE lists and other schemas are left alone', () => {
    const empty = defineMysqlDdl({ namespace: 'app', schema: 'db' });
    expect(
      empty.migrationChangeSince(
        null,
        'RENAME TABLE `a` TO `b`, `db`.`c` TO `d`, `other`.`e` TO `f`;',
      ).renamedTables,
    ).toEqual(['a', 'c']);
    expect(
      at().migrationChangeSince(null, 'ALTER TABLE "other"."T" RENAME TO "U";'),
    ).not.toHaveProperty('renamedTables');
    expect(
      at().migrationChangeSince(null, 'ALTER TABLE "T" RENAME COLUMN "a" TO "b";'),
    ).not.toHaveProperty('renamedTables');
  });
});

describe('a column Prisma drops', () => {
  // Prisma 7.10.1's SQL for changing `Invoice.amount` from `String?` to `Int?`.
  const retype = 'ALTER TABLE "Invoice" DROP COLUMN "amount",\nADD COLUMN "amount" INTEGER;';
  const invoice = defineDdl({
    namespace: 'app',
    tables: { Invoice: { checkConstraints: { positive: '"amount"::text <> \'0\'' } } },
  });

  test('has its table’s managed objects dropped first and created again after, on PostgreSQL', () => {
    const sql = invoice.composeMigrationSql(invoice.definition, retype);
    const [before, after] = sql.split(retype);
    expect(before).toContain('DROP CONSTRAINT IF EXISTS "ixddl_app_Invoice$positive"');
    expect(after).toContain('ADD CONSTRAINT "ixddl_app_Invoice$positive"');
  });

  test('is recorded, so replay holds the object composeMigrationSql created again', () => {
    const first = invoice.migrationChangeSince(null);
    const retyped = invoice.migrationChangeSince(invoice.replayMigrationChanges([first]), retype);
    expect(retyped).not.toHaveProperty('clearedTables');
    expect(retyped.droppedColumns).toEqual({ Invoice: ['amount'] });
    expect(retyped.objects.map(({ path }) => path.join('.'))).toEqual([
      'Invoice.checkConstraints.positive',
    ]);
    expect(invoice.migrationSqlParts(invoice.replayMigrationChanges([first, retyped]))).toEqual(
      nothingToWrite,
    );
  });

  test('leaves alone what does not use the column, on another branch too', () => {
    const at = (checks: Record<string, string>) =>
      defineDdl({ namespace: 'app', tables: { T: { checkConstraints: checks } } });
    const empty = defineDdl({ namespace: 'app' });
    const addOnB = at({ x: '"b" > 0' }).migrationChangeSince(null);
    const addOnA = at({ y: '"a" > 0' }).migrationChangeSince(null);
    const dropA = empty.migrationChangeSince(
      null,
      'ALTER TABLE "T" DROP COLUMN "a", ADD COLUMN "a" INTEGER;',
    );
    expect(dropA.droppedColumns).toEqual({ T: ['a'] });
    const replayed = empty.replayMigrationChanges([addOnB, addOnA, dropA]);
    expect(replayed?.tables).toEqual({ T: { checkConstraints: { x: '"b" > 0' } } });

    const keepsB = at({ x: '"b" > 0' }).composeMigrationSql(
      at({ x: '"b" > 0' }).definition,
      'ALTER TABLE "T" DROP COLUMN "a";',
    );
    expect(keepsB).toBe('ALTER TABLE "T" DROP COLUMN "a";');
  });

  test('is found past a dollar-quoted or escaped default', () => {
    // Prisma 7.10.1 with `@default(dbgenerated("$$O'Reilly$$"))` beside the type change.
    for (const tag of ["$$O'Reilly$$", "E'O\\'Reilly'"]) {
      const sql = `ALTER TABLE "Invoice" ALTER COLUMN "tag" SET DEFAULT ${tag},\nDROP COLUMN "amount",\nADD COLUMN     "amount" INTEGER;`;
      expect(invoice.migrationChangeSince(invoice.definition, sql).droppedColumns).toEqual({
        Invoice: ['amount'],
      });
      expect(invoice.composeMigrationSql(invoice.definition, sql)).toContain('ADD CONSTRAINT');
    }
  });

  test('on PostgreSQL rebuilds only the table of that exact name', () => {
    const sql = invoice.composeMigrationSql(invoice.definition, 'DROP TABLE "invoice";');
    expect(sql).toBe('DROP TABLE "invoice";');
  });

  test('on MySQL refuses a migration that would silently drop a declared check', () => {
    const mysql = (checks: Record<string, string>) =>
      defineMysqlDdl({ namespace: 'app', tables: { Invoice: { checkConstraints: checks } } });
    const swapAmount =
      'ALTER TABLE `Invoice` DROP COLUMN `amount`;\nALTER TABLE `Invoice` ADD COLUMN `amount` BIGINT NULL;';
    const positive = mysql({ positive: '`amount` > 0' });
    expect(() => positive.composeMigrationSql(positive.definition, swapAmount)).toThrow(
      /MySQL drops check 'Invoice.positive' with column 'amount'/,
    );
    const status = mysql({ status: "`status` IN ('draft', 'paid')" });
    const dropPaid = 'ALTER TABLE `Invoice` DROP COLUMN `paid`;';
    expect(status.composeMigrationSql(status.definition, dropPaid)).toBe(dropPaid);
    expect(status.migrationChangeSince(status.definition, dropPaid)).toEqual({
      namespace: 'app',
      droppedColumns: { Invoice: ['paid'] },
      objects: [],
    });

    // Another branch's check on the dropped column is gone, as MySQL dropped it.
    const empty = defineMysqlDdl({ namespace: 'app' });
    const replayed = empty.replayMigrationChanges([
      positive.migrationChangeSince(null),
      status.migrationChangeSince(null),
      empty.migrationChangeSince(null, swapAmount),
    ]);
    expect(replayed?.tables).toEqual(status.definition.tables);
    for (const statement of [
      'ALTER TABLE `Invoice` DROP INDEX `a`;',
      'ALTER TABLE `Invoice` DROP CHECK `b`, DROP FOREIGN KEY `c`;',
    ])
      expect(positive.migrationChangeSince(positive.definition, statement)).toEqual({
        namespace: 'app',
        objects: [],
      });
  });

  test('on MySQL forgets only checks, and refuses to lose a dropped table’s objects', () => {
    const invoice = defineMysqlDdl({
      namespace: 'app',
      tables: {
        Invoice: {
          checkConstraints: { positive: '`amount` > 0' },
          expressionIndexes: { bodyLength: { expression: '(LENGTH(`body`))' } },
        },
      },
    });
    const replace = [
      'CREATE TABLE Invoice_new (amount BIGINT, body TEXT);',
      'INSERT INTO Invoice_new SELECT amount, body FROM Invoice;',
      'RENAME TABLE Invoice TO Invoice_old, Invoice_new TO Invoice;',
      'DROP TABLE Invoice_old;',
    ].join('\n');
    expect(() => invoice.composeMigrationSql(invoice.definition, replace)).toThrow(
      /MySQL drops 'Invoice\.(positive|bodyLength)' with its table/,
    );
    const empty = defineMysqlDdl({ namespace: 'app' });
    const replayed = empty.replayMigrationChanges([
      invoice.migrationChangeSince(null),
      empty.migrationChangeSince(null, 'ALTER TABLE `Invoice` DROP COLUMN `body`;'),
    ]);
    expect(Object.keys(replayed?.tables?.Invoice?.expressionIndexes ?? {})).toEqual(['bodyLength']);
  });

  test('a string literal, a comment or another quoted name is not a use', () => {
    const contact = (checks: Record<string, string>) =>
      defineDdl({ namespace: 'app', tables: { Contact: { checkConstraints: checks } } });
    const empty = defineDdl({ namespace: 'app' });
    const dropEmail = empty.migrationChangeSince(
      null,
      'ALTER TABLE "Contact" DROP COLUMN "email", ADD COLUMN "email" TEXT;',
    );
    const survivors = {
      kind: `"kind" IN ('email', 'sms') /* not email */`,
      dollar: '"kind" <> $$email$$',
      upper: '"Email" <> \'\'',
    };
    const replayed = empty.replayMigrationChanges([
      contact(survivors).migrationChangeSince(null),
      dropEmail,
    ]);
    expect(replayed?.tables).toEqual(contact(survivors).definition.tables);
    const bare = contact({ lower: "Email <> ''" }).migrationChangeSince(null);
    expect(empty.replayMigrationChanges([bare, dropEmail])?.tables).toEqual({});
    const doubled = contact({ inches: '"width""in" > 0' }).migrationChangeSince(null);
    const dropDoubled = empty.migrationChangeSince(
      null,
      'ALTER TABLE "Contact" DROP COLUMN "width""in";',
    );
    expect(empty.replayMigrationChanges([doubled, dropDoubled])?.tables).toEqual({});
  });

  test('a function or type of the column’s name is not a use', () => {
    const recent = defineMysqlDdl({
      namespace: 'app',
      tables: { Event: { checkConstraints: { recent: 'YEAR(`startsAt`) >= 2000' } } },
    });
    const dropYear = 'ALTER TABLE `Event` DROP COLUMN `year`;';
    expect(recent.composeMigrationSql(recent.definition, dropYear)).toBe(dropYear);

    const booking = defineDdl({
      namespace: 'app',
      tables: {
        Booking: {
          expressionIndexes: {
            startsOn: { expression: '("startsAt"::date)' },
            named: { expression: 'lower("name")' },
          },
          checkConstraints: {
            cast: 'CAST("startsAt" AS date) > date \'2020-01-01\'',
            uses: '"date" IS NOT NULL',
          },
        },
      },
    });
    const empty = defineDdl({ namespace: 'app' });
    const dropDate = empty.migrationChangeSince(
      null,
      'ALTER TABLE "Booking" DROP COLUMN "date", ADD COLUMN "date" TIMESTAMP(3);',
    );
    const dropLower = empty.migrationChangeSince(
      null,
      'ALTER TABLE "Booking" DROP COLUMN "lower";',
    );
    const replayed = empty.replayMigrationChanges([
      booking.migrationChangeSince(null),
      dropDate,
      dropLower,
    ]);
    expect(Object.keys(replayed?.tables?.Booking?.expressionIndexes ?? {})).toEqual([
      'startsOn',
      'named',
    ]);
    expect(Object.keys(replayed?.tables?.Booking?.checkConstraints ?? {})).toEqual(['cast']);
  });

  test('a swapped column is dropped by the name the declarations use', () => {
    const swap = [
      'ALTER TABLE "Invoice" RENAME COLUMN "amount" TO "old_amount";',
      'ALTER TABLE "Invoice" ADD COLUMN "amount" BIGINT;',
      'UPDATE "Invoice" SET "amount" = "old_amount"::bigint;',
      'ALTER TABLE "Invoice" DROP COLUMN "old_amount";',
    ].join('\n');
    const amount = defineDdl({
      namespace: 'app',
      tables: { Invoice: { checkConstraints: { positive: '"amount" > 0' } } },
    });
    const change = amount.migrationChangeSince(amount.definition, swap);
    expect(change.droppedColumns).toEqual({ Invoice: ['amount'] });
    expect(amount.composeMigrationSql(amount.definition, swap)).toContain('ADD CONSTRAINT');
    expect(
      amount.migrationChangeSince(amount.definition, 'ALTER TABLE "Invoice" RENAME "a" TO "b";'),
    ).toEqual({ namespace: 'app', droppedColumns: { Invoice: ['a'] }, objects: [] });

    // Staged: the old column is kept for a later migration; the check went with it.
    const staged = swap.split('\n').slice(0, 3).join('\n');
    expect(amount.migrationChangeSince(amount.definition, staged).droppedColumns).toEqual({
      Invoice: ['amount'],
    });
    const composed = amount.composeMigrationSql(amount.definition, staged);
    expect(composed.indexOf('DROP CONSTRAINT IF EXISTS')).toBeLessThan(
      composed.indexOf('RENAME COLUMN'),
    );
    expect(composed.lastIndexOf('ADD CONSTRAINT')).toBeGreaterThan(composed.indexOf('ADD COLUMN'));
  });
});

describe('table changes read in order', () => {
  test('a comment with a quote between clauses hides nothing', () => {
    const renames = defineMysqlDdl({ namespace: 'app' }).migrationChangeSince(
      null,
      "ALTER TABLE Invoice ADD COLUMN tag VARCHAR(30)\n  /* customer's tag */, RENAME TO Bill;",
    ).renamedTables;
    expect(renames).toEqual(['Invoice']);
  });

  test('a table swapped out and then dropped is cleared, not stranded', () => {
    const at = (table?: string) =>
      defineDdl({
        namespace: 'app',
        ...(table === undefined
          ? {}
          : { tables: { [table]: { checkConstraints: { positive: '"amount" > 0' } } } }),
      });
    const addCheck = at('Invoice').migrationChangeSince(null);
    const swap = at().migrationChangeSince(
      null,
      'ALTER TABLE "Invoice" RENAME TO "Invoice_old";\nALTER TABLE "Invoice_new" RENAME TO "Invoice";\nDROP TABLE "Invoice_old";',
    );
    expect(swap.renamedTables).toEqual(['Invoice_new']);
    expect(swap.clearedTables).toEqual(['Invoice', 'Invoice_old']);
    expect(at().replayMigrationChanges([addCheck, swap])?.tables).toEqual({});
  });
});

describe('an object replay forgot but the database kept', () => {
  const invoice = (checks: Record<string, string>) =>
    defineDdl({ namespace: 'app', tables: { Invoice: { checkConstraints: checks } } });
  const empty = defineDdl({ namespace: 'app' });

  test('is dropped by name before it is created again, so the next migration cannot collide', () => {
    // Branch B's staged swap keeps the old column; branch A's check went with it.
    const stagedSwap = [
      'ALTER TABLE "Invoice" RENAME COLUMN "amount" TO "old_amount";',
      'ALTER TABLE "Invoice" ADD COLUMN "amount" BIGINT;',
      'UPDATE "Invoice" SET "amount" = "old_amount"::bigint;',
    ].join('\n');
    const merged = invoice({ positive: '"amount" > 0' });
    const replayed = empty.replayMigrationChanges([
      merged.migrationChangeSince(null),
      empty.migrationChangeSince(null, stagedSwap),
    ]);
    const { after } = merged.migrationSqlParts(replayed);
    expect(after.indexOf('DROP CONSTRAINT IF EXISTS "ixddl_app_Invoice$positive"')).toBeLessThan(
      after.indexOf('ADD CONSTRAINT "ixddl_app_Invoice$positive"'),
    );
  });

  test('covers a word the column check cannot tell from a column, such as a date part', () => {
    const issued = invoice({ recent: 'EXTRACT(YEAR FROM "issuedAt") >= 2000' });
    const replayed = empty.replayMigrationChanges([
      issued.migrationChangeSince(null),
      empty.migrationChangeSince(null, 'ALTER TABLE "Invoice" DROP COLUMN "year";'),
    ]);
    expect(issued.migrationSqlParts(replayed).after).toMatch(
      /DROP CONSTRAINT IF EXISTS "ixddl_app_Invoice\$recent";\s*ALTER TABLE "public"\."Invoice" ADD CONSTRAINT "ixddl_app_Invoice\$recent"/,
    );
  });
});

describe('a SQLite column renamed away', () => {
  test('has its indexes rebuilt on the new column, as a real database shows', () => {
    const user = defineSqliteDdl({
      namespace: 'app',
      tables: {
        User: { expressionIndexes: { emailLower: { expression: 'lower("email")', unique: true } } },
      },
    });
    const stagedSwap = [
      'ALTER TABLE "User" RENAME COLUMN "email" TO "old_email";',
      'ALTER TABLE "User" ADD COLUMN "email" TEXT;',
      'UPDATE "User" SET "email" = "old_email";',
    ].join('\n');
    const change = user.migrationChangeSince(user.definition, stagedSwap);
    expect(change.droppedColumns).toEqual({ User: ['email'] });
    expect(change.objects.map(({ path }) => path.join('.'))).toEqual([
      'User.expressionIndexes.emailLower',
    ]);

    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE "User" ("id" TEXT, "email" TEXT);');
    sqlite.exec(user.composeMigrationSql(null, ''));
    sqlite.exec(user.composeMigrationSql(user.definition, stagedSwap));
    sqlite.exec(`INSERT INTO "User" ("id", "email") VALUES ('1', 'test@test.com')`);
    expect(() =>
      sqlite.exec(`INSERT INTO "User" ("id", "email") VALUES ('2', 'TEST@test.com')`),
    ).toThrow(/UNIQUE/);
    sqlite.close();
  });
});
