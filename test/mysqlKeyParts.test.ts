import { describe, expect, test } from 'bun:test';
import { DdlError, defineDdl, type MysqlExpressionIndex } from '../src/mysql/index';
import { defineDdl as definePostgresDdl } from '../src/postgresql/index';
import { defineDdl as defineSqliteDdl } from '../src/sqlite/index';

const ITEMS = 'CAST(`items` AS CHAR(255) ARRAY)';

const defineWith = (byItem: MysqlExpressionIndex) =>
  defineDdl({ namespace: 'app', tables: { Answer: { expressionIndexes: { byItem } } } });

const createdSql = (byItem: MysqlExpressionIndex) =>
  defineWith(byItem).migrationSqlParts(null).after;

describe('MySQL index key parts', () => {
  test('renders columns and expressions in the order they are declared', () => {
    expect(
      createdSql({
        keyParts: [{ column: 'brandId' }, { column: 'fieldId' }, { expression: ITEMS }],
      }),
    ).toContain(`ON \`Answer\` (\`brandId\`, \`fieldId\`, (${ITEMS})) COMMENT`);
  });

  test('one expression key part is the same index as `expression`, with the marker 0.4.0 gave it', () => {
    expect(createdSql({ keyParts: [{ expression: ITEMS }] })).toBe(
      createdSql({ expression: ITEMS }),
    );
    expect(createdSql({ expression: ITEMS })).toContain(
      "COMMENT 'prisma-ddl:v1:app:expressionIndex:byItem:9b2f27c7d16fbbf3'",
    );
  });

  test('a change of order is a change of index', () => {
    const before = defineWith({ keyParts: [{ column: 'brandId' }, { expression: ITEMS }] });
    const after = defineWith({ keyParts: [{ expression: ITEMS }, { column: 'brandId' }] });
    const { before: drops, after: creates } = after.migrationSqlParts(before.definition);
    expect(drops).toContain('DROP INDEX');
    expect(creates).toContain(`((${ITEMS}), \`brandId\`)`);
  });

  test('refuses key parts that say nothing, too much, or only plain columns', () => {
    const cases: Array<[unknown, string]> = [
      [{ keyParts: [{ column: 'brandId' }] }, 'at least one { expression }'],
      [{ keyParts: [] }, 'at least one { expression }'],
      [{ keyParts: 'brandId' }, 'keyParts must be an array'],
      [{ keyParts: [{ expression: ITEMS }], expression: ITEMS }, 'not both'],
      [{ keyParts: [{ expression: ITEMS, column: 'brandId' }] }, 'not both'],
      [{ keyParts: [{}] }, 'keyParts[0].expression'],
      [{ keyParts: [{ expression: ITEMS }, null] }, 'keyParts[1] must be an object'],
      [{ keyParts: [{ expression: ITEMS, length: 10 }] }, "'length'"],
    ];
    for (const [byItem, message] of cases) {
      const define = () => defineWith(byItem as MysqlExpressionIndex);
      expect(define).toThrow(DdlError);
      expect(define).toThrow(message);
    }
  });

  test('refuses a migration that drops a column any key part uses', () => {
    const ddl = defineWith({ keyParts: [{ column: 'brandId' }, { expression: ITEMS }] });
    for (const column of ['brandId', 'items'])
      expect(() =>
        ddl.composeMigrationSql(
          ddl.definition,
          `ALTER TABLE \`Answer\` DROP COLUMN \`${column}\`;`,
        ),
      ).toThrow(`across dropping column '${column}'`);
    expect(
      ddl.composeMigrationSql(ddl.definition, 'ALTER TABLE `Answer` DROP COLUMN `note`;'),
    ).toContain('DROP COLUMN `note`');
  });

  test('the other dialects say key parts are not theirs', () => {
    const tables = { Answer: { expressionIndexes: { byItem: { keyParts: [] } } } };
    for (const define of [definePostgresDdl, defineSqliteDdl])
      expect(() => define({ namespace: 'app', tables } as never)).toThrow(
        /'?keyParts'? .*not supported by the/,
      );
  });
});
