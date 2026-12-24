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

  test('an index keeps its marker: a changed one reads as drift in every database that has it', () => {
    expect(createdSql({ expression: ITEMS })).toContain(
      "COMMENT 'prisma-ddl:v1:app:expressionIndex:byItem:9b2f27c7d16fbbf3'",
    );
  });

  test('refuses one expression alone as key parts: that is `expression`', () => {
    expect(() => createdSql({ keyParts: [{ expression: ITEMS }] })).toThrow('use `expression`');
  });

  test('a change of order is a change of index', () => {
    const partsFrom = (...columns: string[]) =>
      defineWith({
        keyParts: [...columns.map((column) => ({ column })), { expression: ITEMS }],
      });
    const { before: drops, after: creates } = partsFrom('fieldId', 'brandId').migrationSqlParts(
      partsFrom('brandId', 'fieldId').definition,
    );
    expect(drops).toContain('DROP INDEX');
    expect(creates).toContain(`(\`fieldId\`, \`brandId\`, (${ITEMS}))`);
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
      [{ keyParts: [{ expression: ITEMS }, { column: 'brandId' }] }, 'start with a { column }'],
      [
        { keyParts: [{ expression: 'LOWER(`a`)' }, { expression: ITEMS }] },
        'start with a { column }',
      ],
    ];
    for (const [byItem, message] of cases) {
      const define = () => defineWith(byItem as MysqlExpressionIndex);
      expect(define).toThrow(DdlError);
      expect(define).toThrow(message);
    }
  });

  test('refuses an order of names in which Prisma would drop one of a table’s indexes', () => {
    const byItem = { keyParts: [{ column: 'brandId' }, { expression: ITEMS }] };
    const emailLower = { expression: 'LOWER(`email`)' };
    const define = (expressionIndexes: Record<string, MysqlExpressionIndex>) =>
      defineDdl({ namespace: 'app', tables: { Answer: { expressionIndexes } } });
    const refused = () => define({ emailLower, byItem });
    expect(refused).toThrow(DdlError);
    expect(refused).toThrow(
      "Prisma would drop 'byItem': the next index by name, 'emailLower', starts with an expression",
    );
    expect(() => define({ a: emailLower, b: byItem, c: byItem, d: emailLower })).toThrow(
      "Prisma would drop 'c'",
    );
    expect(() => define({ Byte: byItem, a: byItem })).not.toThrow();
    // Prisma orders names by their bytes, so a capital comes first.
    expect(() => define({ byItem, EmailLower: emailLower })).not.toThrow();
    expect(() =>
      defineDdl({
        namespace: 'app',
        tables: {
          Answer: { expressionIndexes: { byItem } },
          Brand: { expressionIndexes: { emailLower } },
        },
      }),
    ).not.toThrow();
  });

  test('refuses a migration in which Prisma drops a managed index', () => {
    const ddl = defineWith({ keyParts: [{ column: 'brandId' }, { expression: ITEMS }] });
    for (const name of ['ixddl_app_Answer$byItem', 'ixddl_app_Answer$removedSince'])
      expect(() =>
        ddl.composeMigrationSql(
          ddl.definition,
          `-- DropIndex\nDROP INDEX \`${name}\` ON \`Answer\`;`,
        ),
      ).toThrow(`Prisma drops '${name}'`);
    for (const name of ['Answer_brandId_idx', 'ixddl_other_Answer$byItem'])
      expect(
        ddl.composeMigrationSql(ddl.definition, `DROP INDEX \`${name}\` ON \`Answer\`;`),
      ).toContain(name);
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
