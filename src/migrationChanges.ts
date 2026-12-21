import { DdlError } from './errors';
import { assertIdentifier, assertSimpleSqlName } from './naming';
import type { PrismaTableChanges } from './prismaMigrations';
import { previousSpecOf } from './reconcile';
import type { MigrationSqlParts } from './types';

/** One declared object: `[table, field, name]`, as `tables[table][field][name]` in a definition. */
export type DdlMigrationChangePath = readonly [table: string, field: string, name: string];

/** One object a migration added or replaced; its `declaration` is `null` when the migration dropped it. */
export type DdlMigrationChangeObject = {
  readonly path: DdlMigrationChangePath;
  readonly declaration: unknown;
};

/**
 * What one migration changed in the managed DDL, as plain JSON. Save it in the migration's folder;
 * replaying every saved change, oldest first, gives the definition the migrations produce together.
 */
export type DdlMigrationChange = {
  readonly namespace: string;
  readonly schema?: string;
  /** PostgreSQL only. An extension is only ever added, never dropped. */
  readonly extensions?: readonly string[];
  /**
   * Tables the migration's Prisma SQL dropped, taking every managed object on them (on SQLite, a
   * rebuild). Where `composeMigrationSql` created the declared ones again (PostgreSQL, SQLite),
   * `objects` lists every declared object on them.
   */
  readonly clearedTables?: readonly string[];
  /**
   * Columns the migration's Prisma SQL dropped, by table. The database drops the managed objects
   * that use one (PostgreSQL) or refuses the drop (MySQL); on PostgreSQL `composeMigrationSql`
   * created the declared ones again, and `objects` lists them.
   */
  readonly droppedColumns?: Readonly<Record<string, readonly string[]>>;
  /**
   * Tables the migration's Prisma SQL renamed away (PostgreSQL and MySQL). Their managed objects go
   * with them under their old names, so replay refuses one that still holds any.
   */
  readonly renamedTables?: readonly string[];
  readonly objects: readonly DdlMigrationChangeObject[];
};

/** A name an object holds in the database, within the scope where it must be unique. */
export type DdlNameClaim = { readonly scope: string; readonly name: string };

type DefinitionShape = {
  readonly namespace: string;
  readonly schema?: string;
  readonly extensions?: readonly string[];
  readonly tables?: Readonly<Record<string, object | undefined>>;
};

/** What a dialect tells change recording and replay. */
export type MigrationChangeDialect<Definition extends DefinitionShape> = {
  /** Define a handle, so a declaration is read as the dialect reads it. */
  readonly define: (definition: Definition) => {
    readonly extensions?: readonly string[];
    migrationSqlParts(previous: Definition | null): MigrationSqlParts;
  };
  /** The fields a table declares objects under. */
  readonly fields: ReadonlySet<string>;
  /** The generated database name of the object at `table`, `key`. */
  readonly objectNameOf: (namespace: string, table: string, key: string) => string;
  /**
   * The names a `field` object holds; the dialect's uniqueness check uses the same claims. The first
   * is the name its drop statement targets.
   */
  readonly claimsOf: (field: string, table: string, objectName: string) => readonly DdlNameClaim[];
  /**
   * Objects whose fields share a family are dropped by the same statement, which takes whichever
   * of them holds the name (PostgreSQL's `DROP CONSTRAINT` takes a check or an exclusion). Each
   * field is its own family when absent.
   */
  readonly dropFamilyOf?: (field: string) => string;
  /** A table name as the database compares it. */
  readonly tableKeyOf: (table: string) => string;
  /** The tables in `schema` a Prisma migration's SQL drops, renames away or drops columns from. */
  readonly tableChangesOf: (prismaMigrationSql: string, schema?: string) => PrismaTableChanges;
  /**
   * Whether `composeMigrationSql` creates the declared objects of a dropped table, and those that
   * use a dropped column, again after Prisma's SQL (PostgreSQL, SQLite).
   */
  readonly recreatesAfterPrismaDrops: boolean;
  /** Whether the database drops a `field` object with `column`, judged from its declaration's SQL. */
  readonly usesColumn: (field: string, declaration: unknown, column: string) => boolean;
};

const pathKey = (path: DdlMigrationChangePath): string => JSON.stringify(path);

const objectsOf = (definition: DefinitionShape | null): DdlMigrationChangeObject[] =>
  Object.entries(definition?.tables ?? {}).flatMap(([table, fields]) =>
    Object.entries(fields ?? {}).flatMap(([field, objects]) =>
      Object.entries((objects ?? {}) as Record<string, unknown>).map(([name, declaration]) => ({
        path: [table, field, name] as const,
        declaration,
      })),
    ),
  );

// Own properties only, so a table or object named like a prototype member (`toString`) is kept.
const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const ownChild = (parent: Record<string, unknown>, key: string): Record<string, unknown> => {
  if (!Object.hasOwn(parent, key)) setOwn(parent, key, {});
  return parent[key] as Record<string, unknown>;
};

const tablesOf = (objects: Iterable<DdlMigrationChangeObject>): Record<string, unknown> => {
  const tables: Record<string, unknown> = {};
  for (const { path, declaration } of objects) {
    const [table, field, name] = path;
    setOwn(ownChild(ownChild(tables, table), field), name, declaration);
  }
  return tables;
};

const sharesClaim = (a: readonly DdlNameClaim[], b: readonly DdlNameClaim[]): boolean =>
  a.some((claim) => b.some(({ scope, name }) => claim.scope === scope && claim.name === name));

type HeldObject = DdlMigrationChangeObject & { readonly claims: readonly DdlNameClaim[] };

/**
 * The definition `changes` produce together, oldest first, in `scope`'s namespace and schema.
 * Objects are matched by the names they hold in the database, not where they are declared: an
 * added object replaces every object holding one of its names, and a dropped one removes each
 * holder its drop statement reaches.
 */
export const replayMigrationChanges = <Definition extends DefinitionShape>(
  changes: readonly DdlMigrationChange[],
  scope: Pick<DefinitionShape, 'namespace' | 'schema'>,
  dialect: MigrationChangeDialect<Definition>,
): Definition | null => {
  if (changes.length === 0) return null;

  const dropFamilyOf = dialect.dropFamilyOf ?? ((field: string) => field);
  const held = new Map<string, HeldObject>();
  for (const [index, change] of changes.entries()) {
    const cleared = new Set((change.clearedTables ?? []).map(dialect.tableKeyOf));
    const droppedColumns = new Map(
      Object.entries(change.droppedColumns ?? {}).map(([table, columns]) => [
        dialect.tableKeyOf(table),
        columns,
      ]),
    );
    for (const [key, { path, declaration }] of held) {
      const table = dialect.tableKeyOf(path[0]);
      const usesDropped = (droppedColumns.get(table) ?? []).some((column) =>
        dialect.usesColumn(path[1], declaration, column),
      );
      if (cleared.has(table) || usesDropped) held.delete(key);
    }

    const inherited = new Map(held);
    for (const object of change.objects) {
      const [table, field, name] = object.path;
      const objectName = dialect.objectNameOf(scope.namespace, table, name);
      const claims = dialect.claimsOf(field, table, objectName);
      const isDrop = object.declaration === null;
      const reached = isDrop ? claims.slice(0, 1) : claims;
      for (const [key, other] of held) {
        if (!sharesClaim(other.claims, reached)) continue;
        if (isDrop && dropFamilyOf(other.path[1]) !== dropFamilyOf(field)) continue;
        held.delete(key);
      }
      held.delete(pathKey(object.path));
      if (!isDrop) held.set(pathKey(object.path), { ...object, claims });
    }
    const renamed = new Set((change.renamedTables ?? []).map(dialect.tableKeyOf));
    // Only what the table held before this migration and the migration left alone moved with it;
    // an object the migration created belongs to whatever table took the name.
    const stranded = [...held.entries()]
      .filter(([key, object]) => inherited.get(key) === object)
      .map(([, object]) => object)
      .filter(({ path }) => renamed.has(dialect.tableKeyOf(path[0])));
    if (stranded.length > 0)
      throw new DdlError(
        'invalidDefinition',
        `migration change ${index} renames a table that still holds ${stranded.map(({ path }) => path.join('.')).join(', ')}; move them in that migration's definition`,
      );
  }
  const extensions = [...new Set(changes.flatMap((change) => change.extensions ?? []))];
  return {
    namespace: scope.namespace,
    ...(scope.schema === undefined ? {} : { schema: scope.schema }),
    ...(extensions.length === 0 ? {} : { extensions }),
    tables: tablesOf(held.values()),
  } as unknown as Definition;
};

/**
 * What turns `previous` into `definition`. A declaration that renders the same SQL, such as a default
 * spelled out, is no change. When the dialect's `composeMigrationSql` created them again, every
 * declared object on a dropped table, and every one that uses a dropped column, is listed.
 */
export const migrationChangeSince = <Definition extends DefinitionShape>(
  previous: Definition | null,
  definition: Definition,
  dialect: MigrationChangeDialect<Definition>,
  { dropped: clearedTables, renamed: renamedTables, droppedColumns }: PrismaTableChanges = {
    dropped: new Set(),
    renamed: new Set(),
    droppedColumns: new Map(),
  },
): DdlMigrationChange => {
  const { namespace, schema } = definition;
  const single = (path: DdlMigrationChangePath, declaration: unknown) => {
    const [table, field, name] = path;
    return {
      namespace,
      ...(schema === undefined ? {} : { schema }),
      tables: { [table]: { [field]: { [name]: declaration } } },
    } as unknown as Definition;
  };

  const previousObjects = objectsOf(previous);
  const previousByPath = new Map(previousObjects.map((object) => [pathKey(object.path), object]));
  const isUnchanged = ({ path, declaration }: DdlMigrationChangeObject) => {
    const before = previousByPath.get(pathKey(path));
    if (!before) return false;
    const { before: drops, after: creates } = dialect
      .define(single(path, declaration))
      .migrationSqlParts(single(path, before.declaration));
    return !drops && !creates;
  };
  const declaredObjects = objectsOf(definition);
  const declaredPaths = new Set(declaredObjects.map(({ path }) => pathKey(path)));
  const previousExtensions = new Set(previous ? (dialect.define(previous).extensions ?? []) : []);
  const addedExtensions = (dialect.define(definition).extensions ?? []).filter(
    (extension) => !previousExtensions.has(extension),
  );
  const clearedKeys = new Set([...clearedTables].map(dialect.tableKeyOf));
  const droppedColumnsByKey = new Map(
    [...droppedColumns].map(([table, columns]) => [dialect.tableKeyOf(table), [...columns]]),
  );
  const recreated = ({ path: [table, field], declaration }: DdlMigrationChangeObject) => {
    if (!dialect.recreatesAfterPrismaDrops) return false;
    const key = dialect.tableKeyOf(table);
    if (clearedKeys.has(key)) return true;
    return (droppedColumnsByKey.get(key) ?? []).some((column) =>
      dialect.usesColumn(field, declaration, column),
    );
  };
  const droppedColumnLists = [...droppedColumns].map(([table, columns]) => [
    table,
    [...columns].sort(),
  ]);

  return structuredClone({
    namespace,
    ...(schema === undefined ? {} : { schema }),
    ...(addedExtensions.length === 0 ? {} : { extensions: addedExtensions }),
    ...(clearedTables.size === 0 ? {} : { clearedTables: [...clearedTables].sort() }),
    ...(droppedColumnLists.length === 0
      ? {}
      : { droppedColumns: Object.fromEntries(droppedColumnLists) }),
    ...(renamedTables.size === 0 ? {} : { renamedTables: [...renamedTables].sort() }),
    objects: [
      ...previousObjects
        .filter(({ path }) => !declaredPaths.has(pathKey(path)))
        .map(({ path }) => ({ path, declaration: null })),
      ...declaredObjects.filter((declared) => recreated(declared) || !isUnchanged(declared)),
    ],
  });
};

const isStringList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const CHANGE_KEYS = new Set([
  'namespace',
  'schema',
  'extensions',
  'clearedTables',
  'droppedColumns',
  'renamedTables',
  'objects',
]);
const CHANGE_OBJECT_KEYS = new Set(['path', 'declaration']);

const hasOnlyKeys = (value: object, keys: ReadonlySet<string>): boolean =>
  Object.keys(value).every((key) => keys.has(key));

const isChangeObject = (value: unknown, fields: ReadonlySet<string>): boolean => {
  if (typeof value !== 'object' || value === null || !hasOnlyKeys(value, CHANGE_OBJECT_KEYS))
    return false;
  const { path, declaration } = value as { path?: unknown; declaration?: unknown };
  if (!isStringList(path) || (path as string[]).length !== 3) return false;
  return fields.has((path as string[])[1] ?? '') && declaration !== undefined;
};

/** Refuses a saved change that is not one, so a hand-edited or corrupt file fails by name. */
const assertMigrationChange = (
  change: unknown,
  index: number,
  fields: ReadonlySet<string>,
): DdlMigrationChange => {
  const { namespace, schema, extensions, clearedTables, droppedColumns, renamedTables, objects } =
    (change ?? {}) as Record<string, unknown>;
  const valid =
    typeof change === 'object' &&
    change !== null &&
    hasOnlyKeys(change, CHANGE_KEYS) &&
    typeof namespace === 'string' &&
    (schema === undefined || typeof schema === 'string') &&
    (extensions === undefined || isStringList(extensions)) &&
    (clearedTables === undefined || isStringList(clearedTables)) &&
    (droppedColumns === undefined ||
      (typeof droppedColumns === 'object' &&
        droppedColumns !== null &&
        !Array.isArray(droppedColumns) &&
        Object.values(droppedColumns).every(isStringList))) &&
    (renamedTables === undefined || isStringList(renamedTables)) &&
    Array.isArray(objects) &&
    objects.every((object) => isChangeObject(object, fields));
  if (!valid)
    throw new DdlError('invalidDefinition', `migration change ${index} is not a saved change`);
  return change as DdlMigrationChange;
};

/**
 * A handle's `migrationChangeSince` and `replayMigrationChanges`, over the definition captured when
 * it was defined (`definition` is that copy, and `spec` what was normalized from it). A change from
 * another namespace or schema throws `invalidDefinition`, as `previous` does in `migrationSqlParts`.
 */
export const makeMigrationChangeMethods = <
  Definition extends DefinitionShape,
  Spec extends { readonly namespace: string; readonly schema?: string },
>(
  definition: Definition,
  spec: Spec,
  normalize: (definition: Definition) => Spec,
  dialect: MigrationChangeDialect<Definition>,
) => ({
  migrationChangeSince: (
    previous: Definition | null,
    prismaMigrationSql?: string,
  ): DdlMigrationChange => {
    previousSpecOf(previous, spec, normalize);
    const tableChanges =
      prismaMigrationSql === undefined
        ? undefined
        : dialect.tableChangesOf(prismaMigrationSql, spec.schema);
    return migrationChangeSince(previous, definition, dialect, tableChanges);
  },
  replayMigrationChanges: (changes: readonly DdlMigrationChange[]): Definition | null => {
    changes.forEach((change, index) => {
      const { namespace, schema, objects } = assertMigrationChange(change, index, dialect.fields);
      const scope = { namespace, ...(schema === undefined ? {} : { schema }) };
      previousSpecOf(scope as unknown as Definition, spec, normalize);
      // Each saved declaration on its own, so one a later change overwrites is checked too.
      for (const { path, declaration } of objects) {
        const [table, field, name] = path;
        if (declaration === null) {
          assertIdentifier('table name', table);
          assertSimpleSqlName(`tables.${table}.${field} key`, name);
          continue;
        }
        normalize({
          ...scope,
          tables: { [table]: { [field]: { [name]: declaration } } },
        } as unknown as Definition);
      }
    });
    const replayed = replayMigrationChanges(changes, definition, dialect);
    if (replayed) normalize(replayed);
    return replayed;
  },
});
