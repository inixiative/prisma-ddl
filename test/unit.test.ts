import { afterEach, describe, expect, test } from 'bun:test';
import { engineGlobals } from '@inixiative/globals';
import {
  DdlError,
  defineMysqlDdl,
  definePostgresDdl,
  defineSqliteDdl,
  prepareConcurrentMigrationSql,
} from '../src/index';
import { assertMysqlVersionSupports } from '../src/mysql/inspect';
import { normalizeMysqlClause } from '../src/mysql/render';
import {
  dollarQuoteTag,
  formatMarker,
  managedObjectName,
  parseMarker,
  quoteMysqlLiteral,
  specDigest,
} from '../src/naming';
import { postgresCatalogDigest } from '../src/postgresql/render';
import {
  analyzePrismaMigrationSql,
  arePostgresIndexSignaturesCompatible,
  extractRebuiltSqliteTables,
  parsePostgresIndexSignature,
  spliceDdlIntoSql,
  toConcurrentIndexSql,
} from '../src/prismaMigrations';
import { normalizeSqlOutsideQuotes, splitSqlStatements } from '../src/sqlLex';

describe('prismaDdl engine globals', () => {
  afterEach(() => engineGlobals.reset());

  test('registers its defaults and takes only booleans', () => {
    expect(engineGlobals.get('prismaDdl.concurrentIndexes')).toBe(false);
    expect(engineGlobals.get('prismaDdl.stagedCheckValidation')).toBe(true);
    expect(() =>
      // @ts-expect-error the setting is a boolean
      engineGlobals.set('prismaDdl.concurrentIndexes', 'yes'),
    ).toThrow(DdlError);
  });

  test('composeMigrationSql reads concurrentIndexes from a set or a block, and its option wins', () => {
    const ddl = definePostgresDdl({ namespace: 'app' });
    const prismaSql =
      'CREATE INDEX "User_name_trgm_idx" ON "User" USING GIN ("name" gin_trgm_ops);\n';
    const concurrent = 'CREATE INDEX IF NOT EXISTS "User_name_trgm_idx"';

    expect(ddl.composeMigrationSql(null, prismaSql)).not.toContain(concurrent);
    engineGlobals.with({ 'prismaDdl.concurrentIndexes': true }, () => {
      expect(ddl.composeMigrationSql(null, prismaSql)).toContain(concurrent);
      expect(ddl.composeMigrationSql(null, prismaSql, { concurrentIndexes: false })).not.toContain(
        concurrent,
      );
    });
    engineGlobals.set('prismaDdl.concurrentIndexes', true);
    expect(ddl.composeMigrationSql(null, prismaSql)).toContain(concurrent);
  });
});

describe('naming, bounds, quoting, and markers', () => {
  test('managedObjectName bounds identifiers and avoids sanitization collisions (Audit-Log vs Audit_Log)', () => {
    const shortName = managedObjectName('app', 'User', 'email_lower', 63);
    expect(shortName).toBe('ixddl_app_User_email_lower');

    const hyphenTable = managedObjectName('app', 'Audit-Log', 'check', 63);
    const underscoreTable = managedObjectName('app', 'Audit_Log', 'check', 63);
    expect(hyphenTable).not.toBe(underscoreTable);
    expect(hyphenTable.startsWith('ixddl_app_Audit_Log_check_')).toBe(true);

    const longA = managedObjectName(
      'template',
      'VeryLongOrganizationMembershipTableName',
      'very_long_descriptive_constraint_identifier_alpha',
      63,
    );
    const longB = managedObjectName(
      'template',
      'VeryLongOrganizationMembershipTableName',
      'very_long_descriptive_constraint_identifier_beta',
      63,
    );
    expect(Buffer.byteLength(longA, 'utf8')).toBeLessThanOrEqual(63);
    expect(Buffer.byteLength(longB, 'utf8')).toBeLessThanOrEqual(63);
    expect(longA).not.toBe(longB);
    expect(longA.startsWith('ixddl_template_')).toBe(true);
  });

  test('dollarQuoteTag avoids collisions and quoteMysqlLiteral escapes backslashes before quotes', () => {
    expect(dollarQuoteTag('SELECT 1')).toBe('$ixddl$');
    expect(dollarQuoteTag('SELECT $ixddl$hello$ixddl$')).toBe('$ixddl_1$');
    expect(dollarQuoteTag('$ixddl$ and $ixddl_1$')).toBe('$ixddl_2$');
    expect(quoteMysqlLiteral(`a\\b'c`)).toBe(`'a\\\\b''c'`);
  });

  test('formatMarker / parseMarker round-trip both 4-part (MySQL) and 5-part (PostgreSQL) markers', () => {
    const pgMarker = `${formatMarker('template', 'check', 'nonnegative', specDigest(['a']))}:${postgresCatalogDigest('CHECK (x >= 0)')}`;
    expect(parseMarker(pgMarker)).toEqual({
      namespace: 'template',
      kind: 'check',
      key: 'nonnegative',
      specDigest: specDigest(['a']),
      catalogDigest: postgresCatalogDigest('CHECK (x >= 0)'),
    });

    const mysqlMarker = formatMarker('template', 'expressionIndex', 'email', specDigest(['b']));
    expect(parseMarker(mysqlMarker)).toEqual({
      namespace: 'template',
      kind: 'expressionIndex',
      key: 'email',
      specDigest: specDigest(['b']),
    });

    expect(parseMarker(null)).toBeUndefined();
    expect(parseMarker('human comment')).toBeUndefined();
    expect(parseMarker('prisma-ddl:v1:only:three')).toBeUndefined();
    expect(parseMarker('prisma-ddl:v1:app:bogus:key:0123456789abcdef')).toBeUndefined();
    // Rejects malformed non-hex digests
    expect(parseMarker('prisma-ddl:v1:app:check:x:y')).toBeUndefined();
    expect(parseMarker('prisma-ddl:v1:app:check:x:0123456789abcdef:nothex')).toBeUndefined();
  });

  test('normalizeMysqlClause handles MySQL canonicalization without corrupting string literals', () => {
    expect(normalizeMysqlClause('(`amount` >= 0)')).toBe(normalizeMysqlClause('amount >= 0'));
    expect(normalizeMysqlClause('((`a` >= 0) and (`b` >= 0))')).toBe(
      normalizeMysqlClause('`a` >= 0 AND `b` >= 0'),
    );
    expect(normalizeMysqlClause('(`a` <> 0)')).toBe(normalizeMysqlClause('`a` != 0'));
    expect(normalizeMysqlClause("(`name` <> _utf8mb4'O\\'Reilly')")).toBe(
      normalizeMysqlClause("`name` <> 'O''Reilly'"),
    );
    expect(normalizeMysqlClause("(`name` <> _utf8mb4\\'O\\\\\\'Reilly\\')")).toBe(
      normalizeMysqlClause("`name` != 'O''Reilly'"),
    );
    expect(normalizeMysqlClause('((`a` + `b`) >= 0)')).toBe(normalizeMysqlClause('`a` + `b` >= 0'));
    expect(normalizeMysqlClause("(`status` in (_utf8mb4'Open',_utf8mb4'Closed'))")).toBe(
      normalizeMysqlClause("status IN ('Open', 'Closed')"),
    );
    expect(normalizeMysqlClause("json_unquote(json_extract(`meta`,_utf8mb4'$.code'))")).toBe(
      normalizeMysqlClause("`meta`->>'$.code'"),
    );
    expect(
      normalizeMysqlClause(
        "cast(json_unquote(json_extract(`meta`,_utf8mb4'$.code')) as char(64) charset utf8mb4)",
      ),
    ).toBe(normalizeMysqlClause("CAST(`meta`->>'$.code' AS CHAR(64))"));

    // Precedence-changing parens, escape decoding, double-quoted literals, CASE WHEN, and column named `charset`
    expect(normalizeMysqlClause('(a = 1 OR b = 1) AND c = 1')).not.toBe(
      normalizeMysqlClause('a = 1 OR (b = 1 AND c = 1)'),
    );
    expect(normalizeMysqlClause('(a + b) * c')).not.toBe(normalizeMysqlClause('a + (b * c)'));
    expect(normalizeMysqlClause('(a & (b | c)) = 0')).not.toBe(
      normalizeMysqlClause('((a & b) | c) = 0'),
    );
    expect(normalizeMysqlClause('!(a = b)')).not.toBe(normalizeMysqlClause('(!a) = b'));
    expect(normalizeMysqlClause('-a ^ b = 0')).not.toBe(normalizeMysqlClause('-(a ^ b) = 0'));
    expect(normalizeMysqlClause('d + INTERVAL -a ^ b DAY > e')).not.toBe(
      normalizeMysqlClause('d + INTERVAL -(a ^ b) DAY > e'),
    );
    // Backtick-quoted reserved keyword column names (`interval`, `binary`) AND unquoted non-reserved `sounds` stay binary subtraction & round-trip!
    for (const kw of ['interval', 'binary', 'sounds']) {
      expect(normalizeMysqlClause(`(((\`${kw}\` - \`a\`) * \`b\`) > 0)`)).not.toBe(
        normalizeMysqlClause(`\`${kw}\` - a * b > 0`),
      );
    }
    expect(normalizeMysqlClause('sounds > 0')).toBe(normalizeMysqlClause('(`sounds` > 0)'));
    expect(normalizeMysqlClause('(sounds - a) * b > 0')).not.toBe(
      normalizeMysqlClause('sounds - a * b > 0'),
    );
    // Backtick-quoted literal keywords (`true`, `false`, `null`) stay distinct from SQL literals!
    for (const lit of ['true', 'false', 'null']) {
      expect(normalizeMysqlClause(`flag = ${lit.toUpperCase()}`)).not.toBe(
        normalizeMysqlClause(`(\`flag\` = \`${lit}\`)`),
      );
    }
    expect(normalizeMysqlClause("x LIKE 'a\\%b'")).not.toBe(normalizeMysqlClause("x LIKE 'a%b'"));
    expect(normalizeMysqlClause("x = 'a\\nb'")).not.toBe(normalizeMysqlClause("x = 'a\\\\nb'"));
    expect(normalizeMysqlClause('x = "Ab  C"')).not.toBe(normalizeMysqlClause('x = "ab c"'));
    expect(normalizeMysqlClause('(case when (a > 0) then 1 else 0 end)')).toBe(
      normalizeMysqlClause('CASE WHEN a > 0 THEN 1 ELSE 0 END'),
    );
    expect(normalizeMysqlClause("`charset` IN ('utf8')")).not.toBe(
      normalizeMysqlClause("('utf8')"),
    );

    // String literal whitespace, punctuation, and case are preserved verbatim!
    expect(normalizeMysqlClause("`note` = 'a = b, c (d)'")).not.toBe(
      normalizeMysqlClause("`note` = 'a=b,c(d)'"),
    );
    expect(normalizeMysqlClause("`status` = 'a, b'")).not.toBe(
      normalizeMysqlClause("(`status` = _utf8mb4'a,b')"),
    );
    expect(normalizeMysqlClause("(`status` = _utf8mb4'Open')")).not.toBe(
      normalizeMysqlClause("status = 'open'"),
    );
  });
});

describe('define-time validation & cross-dialect feature rejection', () => {
  test('rejects invalid namespaces, unique on non-btree, unknown composeMigrationSql options, and empty expressions', () => {
    expect(() => definePostgresDdl({ namespace: 'bad-ns!' })).toThrow(DdlError);
    expect(() => definePostgresDdl({ namespace: 'app_v2' })).toThrow(DdlError);
    expect(() =>
      definePostgresDdl({
        namespace: 'app',
        tables: { User: { checkConstraints: { nonneg: '   ' } } },
      }),
    ).toThrow(DdlError);
    expect(() =>
      definePostgresDdl({
        namespace: 'app',
        tables: {
          User: {
            expressionIndexes: {
              // @ts-expect-error invalid method
              bad: { expression: 'lower("email")', method: 'spgist' },
            },
          },
        },
      }),
    ).toThrow(DdlError);
    expect(() =>
      definePostgresDdl({
        namespace: 'app',
        tables: {
          User: {
            expressionIndexes: {
              gin_unique: { expression: 'lower("name")', method: 'gin', unique: true },
            },
          },
        },
      }),
    ).toThrow(/only with method 'btree'/);

    const validPg = definePostgresDdl({ namespace: 'app' });
    expect(() =>
      // @ts-expect-error unknown composeMigrationSql option
      validPg.composeMigrationSql(null, '', { stagedCheckValidation: true }),
    ).toThrow(/unknown option 'stagedCheckValidation'/);

    // Reject exclusion constraint + expression index colliding in PostgreSQL relation namespace
    expect(() =>
      definePostgresDdl({
        namespace: 'app',
        tables: {
          Invoice: {
            exclusionConstraints: {
              overlap: { elements: ['"roomId" WITH =', 'tsrange("s", "e") WITH &&'] },
            },
            expressionIndexes: {
              overlap: { expression: 'lower("roomId")' },
            },
          },
        },
      }),
    ).toThrow(/Duplicate generated DDL object name/);
  });

  test('allows schema-qualified PostgreSQL operatorClass', () => {
    const ddl = definePostgresDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: {
            name_trgm: {
              method: 'gin',
              expression: 'lower("name")',
              operatorClass: 'extensions.gin_trgm_ops',
            },
          },
        },
      },
    });
    expect(ddl.migrationSqlParts(null).after).toContain('extensions.gin_trgm_ops');
  });

  test('rejects PostgreSQL-only features passed to MySQL and SQLite at runtime', () => {
    expect(() =>
      defineMysqlDdl({
        namespace: 'app',
        // @ts-expect-error extensions is PostgreSQL-only
        extensions: ['pg_trgm'],
      }),
    ).toThrow(/not supported by the 'mysql' dialect/);

    expect(() =>
      defineMysqlDdl({
        namespace: 'app',
        tables: {
          User: {
            expressionIndexes: {
              // @ts-expect-error where partial index is not supported on MySQL
              email_lower: { expression: 'LOWER(`email`)', where: '`deletedAt` IS NULL' },
            },
          },
        },
      }),
    ).toThrow(/not supported by the 'mysql' dialect/);

    expect(() =>
      defineSqliteDdl({
        namespace: 'app',
        tables: {
          User: {
            // @ts-expect-error checkConstraints is unsupported post-push on SQLite
            checkConstraints: { nonneg: '"amount" >= 0' },
          },
        },
      }),
    ).toThrow(/not supported by the 'sqlite' dialect/);
  });

  test('tells a misspelled option from one another dialect has', () => {
    const codeOf = (define: () => unknown): string => {
      try {
        define();
      } catch (error) {
        return (error as DdlError).code;
      }
      return 'defined';
    };
    const index = (options: object) => ({
      namespace: 'app',
      tables: { User: { expressionIndexes: { email: options as { expression: string } } } },
    });
    const misspelled = index({ expresion: 'lower("email")' });
    expect(codeOf(() => definePostgresDdl(misspelled))).toBe('invalidDefinition');
    expect(codeOf(() => defineMysqlDdl(misspelled))).toBe('invalidDefinition');
    expect(codeOf(() => defineSqliteDdl(misspelled))).toBe('invalidDefinition');

    const gin = index({ expression: 'lower("email")', method: 'gin' });
    expect(codeOf(() => definePostgresDdl(gin))).toBe('defined');
    expect(codeOf(() => defineMysqlDdl(gin))).toBe('unsupportedDialectFeature');
    expect(codeOf(() => defineSqliteDdl(gin))).toBe('unsupportedDialectFeature');
  });

  test('rejects a MySQL index whose ownership comment is over the limit when it is declared', () => {
    expect(() =>
      defineMysqlDdl({
        namespace: 'app',
        tables: {
          User: {
            expressionIndexes: { [`k${'x'.repeat(1024)}`]: { expression: 'LOWER(`email`)' } },
          },
        },
      }),
    ).toThrow(/exceeds 1024 bytes/);
  });

  test('an unsupported MySQL server is refused before prune drops anything', async () => {
    const executed: string[] = [];
    const ddl = defineMysqlDdl({
      namespace: 'app',
      tables: { T: { expressionIndexes: { email: { expression: 'LOWER(`email`)' } } } },
    });
    const mariaDb = {
      query: async (sql: string) =>
        (sql.includes('VERSION()')
          ? [{ version: '10.6.12-MariaDB', db: 'd' }]
          : [{ tableName: 'T', name: 'ixddl_app_T_old', enforced: 'YES', clause: '1' }]) as never,
      execute: async (sql: string) => void executed.push(sql),
    };
    await expect(ddl.sync(mariaDb, { prune: true })).rejects.toMatchObject({
      code: 'unsupportedDialectFeature',
    });
    expect(executed).toEqual([]);
  });

  test('assertMysqlVersionSupports fails closed on unparseable versions and MariaDB < 10.2.1', () => {
    expect(() => assertMysqlVersionSupports('unknown', true, false)).toThrow(DdlError);
    expect(() => assertMysqlVersionSupports('10.1.48-MariaDB', true, false)).toThrow(DdlError);
    expect(() => assertMysqlVersionSupports('10.6.12-MariaDB', false, true)).toThrow(DdlError);
    expect(assertMysqlVersionSupports('10.6.12-MariaDB', true, false)).toEqual({
      isMariaDb: true,
      supportsChecks: true,
      supportsExpressionIndexes: false,
    });
    expect(() => assertMysqlVersionSupports('8.0.15', true, false)).toThrow(DdlError);
    expect(() => assertMysqlVersionSupports('8.0.12', false, true)).toThrow(DdlError);
  });
});

describe('SQL lexing, Prisma migration analysis, concurrent rewriting, and delta composition', () => {
  test('splitSqlStatements handles standard backslash literals, E-strings, dollar-quotes, and comments', () => {
    // Standard SQLite/PostgreSQL literal containing trailing backslash must NOT escape closing quote
    const stdSql = `CREATE TABLE "P" ("sep" TEXT DEFAULT '\\');\nCREATE INDEX "P_sep_idx" ON "P"("sep");\n`;
    expect(splitSqlStatements(stdSql)).toHaveLength(2);

    const mixedSql = `
      -- Leading comment with ; inside
      CREATE FUNCTION f() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION E'semi\\';colon';
      END;
      $$ LANGUAGE plpgsql;
      /* nested /* comment ; */ */
      CREATE INDEX "User_name_trgm_idx" ON "User" USING GIN ("name" gin_trgm_ops);
    `;
    const spans = splitSqlStatements(mixedSql);
    expect(spans).toHaveLength(2);
  });

  test('normalizeSqlOutsideQuotes preserves interior whitespace even after standard backslash literals', () => {
    const a = `CREATE INDEX "i" ON "T" ((lower("x"))) WHERE ("sep" <> '\\' AND "tag" = 'a  b');`;
    const b = `CREATE INDEX "i" ON "T" ((lower("x"))) WHERE ("sep" <> '\\' AND "tag" = 'a b');`;
    expect(normalizeSqlOutsideQuotes(a)).not.toBe(normalizeSqlOutsideQuotes(b));
    expect(
      normalizeSqlOutsideQuotes(
        `CREATE  INDEX  "i"  ON  "T" ((lower("x"))) WHERE ("sep" <> '\\' AND "tag" = 'a  b')`,
      ),
    ).toBe(normalizeSqlOutsideQuotes(a));
  });

  test('prepareConcurrentMigrationSql anchors at codeStart and skips altered-table indexes', () => {
    const migration = [
      '-- Create index for fast search (CREATE INDEX on User)',
      'ALTER TABLE "public"."Profile" ADD COLUMN "bio" TEXT;',
      'CREATE INDEX "Profile_bio_idx" ON "Profile"("bio");',
      'CREATE INDEX "User_name_trgm_idx" ON "User" USING GIN ("name" gin_trgm_ops);',
    ].join('\n');
    const rewritten = prepareConcurrentMigrationSql(migration, 'public');
    // Profile was altered -> keeps strict CREATE INDEX (no IF NOT EXISTS)
    expect(rewritten).toContain('CREATE INDEX "Profile_bio_idx" ON "Profile"("bio");');
    // User is unmodified -> gets IF NOT EXISTS without corrupting leading comment
    expect(rewritten).toContain('-- Create index for fast search (CREATE INDEX on User)');
    expect(rewritten).toContain(
      'CREATE INDEX IF NOT EXISTS "User_name_trgm_idx" ON "User" USING GIN ("name" gin_trgm_ops);',
    );
  });

  test('analyzePrismaMigrationSql resolves schema-qualified ALTER TABLE and RENAME TO across scripts', () => {
    const mig1 =
      'ALTER TABLE "public"."User" ADD COLUMN "nickname" TEXT;\nALTER TABLE "Temp" RENAME TO "Target";\n';
    const mig2 = [
      'CREATE TABLE "Fresh" ("id" TEXT NOT NULL, "name" TEXT NOT NULL);',
      'CREATE INDEX "Fresh_name_idx" ON "Fresh"("name");',
      'CREATE INDEX "User_nickname_idx" ON "User"("nickname");',
      'CREATE INDEX "Target_id_idx" ON "Target"("id");',
      'CREATE UNIQUE INDEX "Org_slug_idx" ON "Organization"("slug");',
    ].join('\n');

    const a1 = analyzePrismaMigrationSql(mig1, { defaultSchema: 'public' });
    const a2 = analyzePrismaMigrationSql(mig2, {
      defaultSchema: 'public',
      priorCreatedTables: a1.createdTables,
      priorAlteredTables: a1.alteredTables,
    });
    expect(a2.indexes).toHaveLength(4);
    expect(a2.indexes[0]?.tableCreatedInSameSql).toBe(true);
    expect(a2.indexes[1]?.tableAlteredInSameSql).toBe(true);
    expect(a2.indexes[2]?.tableAlteredInSameSql).toBe(true);
    expect(a2.indexes[3]?.tableAlteredInSameSql).toBe(false);
    expect(a2.indexes[3]?.unique).toBe(true);
  });

  test('parsePostgresIndexSignature & arePostgresIndexSignaturesCompatible preserve token boundaries, schemas, WHERE parens, ASC, and $$ schema names', () => {
    const existingQuoted = parsePostgresIndexSignature(
      'CREATE UNIQUE INDEX pair ON public.t USING btree ("a , b")',
    );
    const pendingTwoCols = parsePostgresIndexSignature(
      'CREATE UNIQUE INDEX IF NOT EXISTS pair ON t (a, b)',
    );
    expect(
      existingQuoted &&
        pendingTwoCols &&
        arePostgresIndexSignaturesCompatible(existingQuoted, pendingTwoCols, 'public'),
    ).toBe(false);

    // Explicit schema qualifier public.f(a) must NOT match tenant.f(a)
    const existingPubFn = parsePostgresIndexSignature(
      'CREATE INDEX ix ON tenant.t USING btree (public.f(a))',
    );
    const pendingTenantFn = parsePostgresIndexSignature(
      'CREATE INDEX IF NOT EXISTS ix ON tenant.t (tenant.f(a))',
    );
    expect(
      existingPubFn &&
        pendingTenantFn &&
        arePostgresIndexSignaturesCompatible(existingPubFn, pendingTenantFn, 'tenant'),
    ).toBe(false);

    // Quoted reserved keyword column `"true"` must NOT match boolean literal `true`
    const existingQuotedBool = parsePostgresIndexSignature(
      'CREATE UNIQUE INDEX pair ON public.t USING btree (a) WHERE "true"',
    );
    const pendingLiteralBool = parsePostgresIndexSignature(
      'CREATE UNIQUE INDEX IF NOT EXISTS pair ON t(a) WHERE true',
    );
    expect(
      existingQuotedBool &&
        pendingLiteralBool &&
        arePostgresIndexSignaturesCompatible(existingQuotedBool, pendingLiteralBool, 'public'),
    ).toBe(false);

    // Explicit `ASC NULLS FIRST` matches PostgreSQL's canonical `NULLS FIRST`
    const existingNullsFirst = parsePostgresIndexSignature(
      'CREATE INDEX ix ON public.t USING btree (a NULLS FIRST)',
    );
    const pendingAscNullsFirst = parsePostgresIndexSignature(
      'CREATE INDEX IF NOT EXISTS ix ON t(a ASC NULLS FIRST)',
    );
    expect(
      existingNullsFirst &&
        pendingAscNullsFirst &&
        arePostgresIndexSignaturesCompatible(existingNullsFirst, pendingAscNullsFirst, 'public'),
    ).toBe(true);

    // Cross-schema DROP INDEX tenant.wrong and dotted-name collision `"public.x".wrong` vs `public."x.wrong"`
    const crossDrop = analyzePrismaMigrationSql(
      'DROP INDEX tenant.wrong;\nDROP INDEX "public.x".wrong;\nCREATE INDEX IF NOT EXISTS wrong ON public.t(a);\nCREATE UNIQUE INDEX IF NOT EXISTS "x.wrong" ON public.t(a);',
      { defaultSchema: 'public' },
    );
    expect(crossDrop.indexes[0]?.droppedInSameSql).toBe(false);
    expect(crossDrop.indexes[1]?.droppedInSameSql).toBe(false);

    // Cross-schema CREATE TABLE q (defaultSchema: 'public') must NOT mask tenant.q
    const crossCreate = analyzePrismaMigrationSql(
      'CREATE TABLE q(a int);\nCREATE INDEX ix ON tenant.q(a);',
      { defaultSchema: 'public' },
    );
    expect(crossCreate.indexes[0]?.tableCreatedInSameSql).toBe(false);

    // Non-reserved PostgreSQL keywords (`first`, `last`, `nulls`) match whether quoted or unquoted
    const existingFirstCol = parsePostgresIndexSignature(
      'CREATE INDEX ix ON public.t USING btree (first)',
    );
    const pendingQuotedFirst = parsePostgresIndexSignature(
      'CREATE INDEX IF NOT EXISTS ix ON t("first")',
    );
    expect(
      existingFirstCol &&
        pendingQuotedFirst &&
        arePostgresIndexSignaturesCompatible(existingFirstCol, pendingQuotedFirst, 'public'),
    ).toBe(true);

    // Partial index WHERE parens, explicit ASC, and quoted mixed-case schema operator class match cleanly!
    const existingPartial = parsePostgresIndexSignature(
      'CREATE UNIQUE INDEX "User_email_idx" ON "MyApp"."User" USING btree (email) WHERE ("deletedAt" IS NULL)',
    );
    const pendingPartial = parsePostgresIndexSignature(
      'CREATE UNIQUE INDEX IF NOT EXISTS "User_email_idx" ON "User"("email" ASC) WHERE "deletedAt" IS NULL',
    );
    expect(
      existingPartial &&
        pendingPartial &&
        arePostgresIndexSignaturesCompatible(existingPartial, pendingPartial, 'MyApp'),
    ).toBe(true);

    const existingMixedOp = parsePostgresIndexSignature(
      'CREATE INDEX "Contact_v_idx" ON "MyApp"."Contact" USING gin ("valueKey" "MyApp".gin_trgm_ops)',
    );
    const pendingMixedOp = parsePostgresIndexSignature(
      'CREATE INDEX IF NOT EXISTS "Contact_v_idx" ON "Contact" USING GIN ("valueKey" gin_trgm_ops)',
    );
    expect(
      existingMixedOp &&
        pendingMixedOp &&
        arePostgresIndexSignaturesCompatible(existingMixedOp, pendingMixedOp, 'MyApp'),
    ).toBe(true);

    // Schema containing `$$` or `$1` is never corrupted by String.prototype.replace
    const [parsedIdx] = analyzePrismaMigrationSql('CREATE INDEX IF NOT EXISTS ix ON t(a);').indexes;
    expect(parsedIdx && toConcurrentIndexSql(parsedIdx, 's$$')).toContain('"s$$".t');
    expect(parsedIdx && toConcurrentIndexSql(parsedIdx, 's$1')).toContain('"s$1".t');

    // ALTER TABLE RENAME a TO c and unquoted uppercase PUBLIC.T are detected
    const renameMig = analyzePrismaMigrationSql(
      'ALTER TABLE PUBLIC.T RENAME a TO c;\nCREATE INDEX ix ON public.t(c);',
      { defaultSchema: 'public' },
    );
    expect(renameMig.indexes[0]?.tableAlteredInSameSql).toBe(true);
  });

  test('spliceDdlIntoSql places extensions & drops before Prisma SQL and creates after', () => {
    const diff =
      '-- CreateSchema\nCREATE SCHEMA IF NOT EXISTS "app";\n\nCREATE TABLE "app"."User" ("id" TEXT PRIMARY KEY);\n';
    const spliced = spliceDdlIntoSql(
      diff,
      'CREATE EXTENSION IF NOT EXISTS "pg_trgm";',
      'ALTER TABLE "app"."User" ADD CONSTRAINT "c" CHECK (1 = 1);',
    );
    const schemaPos = spliced.indexOf('CREATE SCHEMA IF NOT EXISTS "app";');
    const extPos = spliced.indexOf('CREATE EXTENSION IF NOT EXISTS "pg_trgm";');
    const tablePos = spliced.indexOf('CREATE TABLE "app"."User"');
    const checkPos = spliced.indexOf('ADD CONSTRAINT "c"');
    expect(schemaPos).toBeLessThan(extPos);
    expect(extPos).toBeLessThan(tablePos);
    expect(tablePos).toBeLessThan(checkPos);
  });

  test('composeMigrationSql schedules drops BEFORE Prisma DROP TABLE and orders drops before creates across kinds', () => {
    const pgV1 = definePostgresDdl({
      namespace: 'app',
      extensions: ['pg_trgm'],
      tables: {
        User: {
          checkConstraints: { nonempty: 'length("name") > 0' },
          expressionIndexes: { email_lower: { expression: 'lower("email")' } },
        },
        Booking: {
          exclusionConstraints: {
            slot: { elements: ['"roomId" WITH =', 'tsrange("s", "e") WITH &&'] },
          },
        },
      },
    });
    const pgV2 = definePostgresDdl({
      namespace: 'app',
      extensions: ['pg_trgm'],
      tables: {
        Booking: {
          // Same generated constraint name transitioning from exclusion -> check
          checkConstraints: { slot: '"e" > "s"' },
        },
      },
    });
    const pgComposed = pgV2.composeMigrationSql(pgV1.definition, 'DROP TABLE "User";\n');
    // Drops on User MUST appear BEFORE DROP TABLE "User";
    expect(pgComposed.indexOf('DROP CONSTRAINT IF EXISTS "ixddl_app_User_nonempty"')).toBeLessThan(
      pgComposed.indexOf('DROP TABLE "User";'),
    );
    // Exclusion drop on Booking MUST appear BEFORE check create with same name
    expect(pgComposed.indexOf('DROP CONSTRAINT IF EXISTS "ixddl_app_Booking_slot"')).toBeLessThan(
      pgComposed.indexOf('ADD CONSTRAINT "ixddl_app_Booking_slot" CHECK'),
    );

    const myV1 = defineMysqlDdl({
      namespace: 'app',
      schema: 'mydb',
      tables: {
        User: {
          checkConstraints: { nonempty: 'LENGTH(`name`) > 0' },
          expressionIndexes: { email_lower: { expression: 'LOWER(`email`)' } },
        },
      },
    });
    const myV2 = defineMysqlDdl({ namespace: 'app', schema: 'mydb', tables: {} });
    const myDrop = myV2.composeMigrationSql(myV1.definition, 'DROP TABLE `User`;\n');
    expect(myDrop.indexOf('DROP CHECK `ixddl_app_User_nonempty`')).toBeLessThan(
      myDrop.indexOf('DROP TABLE `User`;'),
    );
  });

  test('SQLite extractRebuiltSqliteTables handles DEFAULT backslash before DROP TABLE', () => {
    const prismaRedefine = `
      PRAGMA defer_foreign_keys=ON;
      CREATE TABLE "new_User" ("id" TEXT PRIMARY KEY, "email" TEXT NOT NULL, "path" TEXT DEFAULT '\\');
      INSERT INTO "new_User" ("id", "email") SELECT "id", "email" FROM "User";
      DROP TABLE "User";
      ALTER TABLE "new_User" RENAME TO "User";
      PRAGMA defer_foreign_keys=OFF;
    `;
    expect([...extractRebuiltSqliteTables(prismaRedefine)]).toEqual(['user']);
    // SQLite ends a comment at the first */, whatever it contains
    expect([...extractRebuiltSqliteTables(`/* Warnings: a /* b */\n${prismaRedefine}`)]).toEqual([
      'user',
    ]);

    const sq = defineSqliteDdl({
      namespace: 'app',
      tables: {
        User: {
          expressionIndexes: { email_lower: { expression: 'lower("email")', unique: true } },
        },
      },
    });
    const composed = sq.composeMigrationSql(sq.definition, prismaRedefine);
    expect(composed).toContain('CREATE UNIQUE INDEX "ixddl_app_User_email_lower"');
    expect(composed).not.toContain('DROP INDEX IF EXISTS');
  });

  test('PostgreSQL DO blocks pick dynamic dollar-quote tag when table/schema contains $ixddl$', () => {
    const ddl = definePostgresDdl({
      namespace: 'app',
      tables: {
        User$ixddl$: {
          checkConstraints: {
            nonneg: `"x" >= 0`,
          },
        },
      },
    });
    const sql = ddl.migrationSqlParts(null).after;
    expect(sql).toContain('DO $ixddl_1$');
  });

  test('a definition saved as JSON gives the same delta as the live one', () => {
    const tables = { User: { checkConstraints: { nonempty: 'length("name") > 0' } } };
    const previous = definePostgresDdl({ namespace: 'app', tables });
    const current = definePostgresDdl({ namespace: 'app' });
    const saved = JSON.parse(JSON.stringify(previous.definition));
    expect(current.composeMigrationSql(saved)).toBe(
      current.composeMigrationSql(previous.definition),
    );
    expect(current.composeMigrationSql(saved)).toContain('ixddl_app_User_nonempty');
    expect(previous.composeMigrationSql(saved)).toBe('');
  });

  test('the saved definition does not follow later edits to the input', () => {
    const checkConstraints: Record<string, string> = { nonempty: 'length("name") > 0' };
    const ddl = definePostgresDdl({ namespace: 'app', tables: { User: { checkConstraints } } });
    checkConstraints.added = '1 = 1';
    expect(ddl.definition.tables?.User?.checkConstraints).toEqual({
      nonempty: 'length("name") > 0',
    });
  });

  test('refuses a definition, table or previous definition that is missing', () => {
    const ddl = definePostgresDdl({ namespace: 'app' });
    for (const call of [
      () => definePostgresDdl(undefined as never),
      () => definePostgresDdl({ namespace: 'app', tables: { User: null as never } }),
      () => ddl.composeMigrationSql(undefined as never),
    ])
      expect(call).toThrow(/must be an object/);
  });

  test('refuses a previous definition from another namespace or schema, or a handle', () => {
    const ddl = definePostgresDdl({ namespace: 'app' });
    expect(() => ddl.composeMigrationSql({ namespace: 'other' })).toThrow(
      /previous definition namespace 'other' does not match/,
    );
    expect(() => ddl.composeMigrationSql({ namespace: 'app', schema: 'tenant' })).toThrow(
      /previous definition schema 'tenant' does not match/,
    );
    expect(() => ddl.composeMigrationSql(ddl as never)).toThrow(/unknown option 'dialect'/);
  });
});
