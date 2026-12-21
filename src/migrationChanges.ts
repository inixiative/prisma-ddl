import { asciiLower, previousSpecOf } from './reconcile';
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
   * SQLite only: tables Prisma rebuilt, which dropped every index on them. `objects` then lists
   * every object the migration created again on those tables.
   */
  readonly rebuiltTables?: readonly string[];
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
  /** The generated database name of the object at `table`, `key`. */
  readonly objectNameOf: (namespace: string, table: string, key: string) => string;
  /** The names a `field` object holds; the dialect's uniqueness check uses the same claims. */
  readonly claimsOf: (field: string, table: string, objectName: string) => readonly DdlNameClaim[];
  /**
   * Objects whose fields share a family are dropped by the same statement, which takes whichever
   * of them holds the name (PostgreSQL's `DROP CONSTRAINT` takes a check or an exclusion).
   */
  readonly dropFamilyOf: (field: string) => string;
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

  const held = new Map<string, HeldObject>();
  for (const change of changes) {
    const rebuilt = new Set((change.rebuiltTables ?? []).map(asciiLower));
    for (const [key, object] of held) if (rebuilt.has(asciiLower(object.path[0]))) held.delete(key);

    for (const object of change.objects) {
      const [table, field, name] = object.path;
      const objectName = dialect.objectNameOf(scope.namespace, table, name);
      const claims = dialect.claimsOf(field, table, objectName);
      const dropped = object.declaration === null;
      for (const [key, other] of held) {
        if (!sharesClaim(other.claims, claims)) continue;
        if (dropped && dialect.dropFamilyOf(other.path[1]) !== dialect.dropFamilyOf(field))
          continue;
        held.delete(key);
      }
      held.delete(pathKey(object.path));
      if (!dropped) held.set(pathKey(object.path), { ...object, claims });
    }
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
 * spelled out, is no change. Objects on `rebuiltTables` are all listed, since the rebuild dropped them.
 */
export const migrationChangeSince = <Definition extends DefinitionShape>(
  previous: Definition | null,
  definition: Definition,
  dialect: MigrationChangeDialect<Definition>,
  rebuiltTables: ReadonlySet<string> = new Set(),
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
  const isUnchanged = (next: DdlMigrationChangeObject, before: DdlMigrationChangeObject) => {
    if (pathKey(next.path) !== pathKey(before.path)) return false;
    const { before: drops, after: creates } = dialect
      .define(single(next.path, next.declaration))
      .migrationSqlParts(single(before.path, before.declaration));
    return !drops && !creates;
  };

  const previousObjects = objectsOf(previous);
  const declaredObjects = objectsOf(definition);
  const declaredPaths = new Set(declaredObjects.map(({ path }) => pathKey(path)));
  const declaredExtensions = dialect.define(definition).extensions;
  const previousExtensions = new Set(previous ? (dialect.define(previous).extensions ?? []) : []);
  const rebuilt = [...rebuiltTables].sort();

  return structuredClone({
    namespace,
    ...(schema === undefined ? {} : { schema }),
    ...(declaredExtensions === undefined
      ? {}
      : {
          extensions: declaredExtensions.filter((extension) => !previousExtensions.has(extension)),
        }),
    ...(rebuilt.length === 0 ? {} : { rebuiltTables: rebuilt }),
    objects: [
      ...previousObjects
        .filter(({ path }) => !declaredPaths.has(pathKey(path)))
        .map(({ path }) => ({ path, declaration: null })),
      ...declaredObjects.filter(
        (declared) =>
          rebuiltTables.has(asciiLower(declared.path[0])) ||
          !previousObjects.some((before) => isUnchanged(declared, before)),
      ),
    ],
  });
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
    rebuiltTables?: ReadonlySet<string>,
  ): DdlMigrationChange => {
    previousSpecOf(previous, spec, normalize);
    return migrationChangeSince(previous, definition, dialect, rebuiltTables);
  },
  replayMigrationChanges: (changes: readonly DdlMigrationChange[]): Definition | null => {
    for (const { namespace, schema } of changes)
      previousSpecOf(
        { namespace, ...(schema === undefined ? {} : { schema }) } as unknown as Definition,
        spec,
        normalize,
      );
    const replayed = replayMigrationChanges(changes, definition, dialect);
    if (replayed) normalize(replayed);
    return replayed;
  },
});
