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
    expect(user('a', 'c').migrationSqlParts(merged).after).toContain('ixddl_test_User_a');
  });

  test('writes an object again when the migration that added it was deleted', () => {
    const addB = since(user('a', 'b'));
    const addC = user('a', 'b', 'c').migrationChangeSince(replay(baseline, addB));
    const { after } = user('a', 'b', 'c').migrationSqlParts(replay(baseline, addC));
    expect(after).toContain('ixddl_test_User_b');
    expect(after).not.toContain('ixddl_test_User_c');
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
    expect(after).toContain('ixddl_test_User_n');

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
    expect(addCheck.extensions).toEqual([]);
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
