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
  readonly objects: readonly DdlMigrationChangeObject[];
};

type DefinitionShape = {
  readonly namespace: string;
  readonly schema?: string;
  readonly extensions?: readonly string[];
  readonly tables?: Readonly<Record<string, object | undefined>>;
};

/** What a dialect tells the replay: how to compare two declarations, and which names collide. */
export type MigrationChangeDialect<Definition extends DefinitionShape> = {
  /** Define a throwaway handle, so a declaration is read as the dialect reads it. */
  readonly define: (definition: Definition) => {
    readonly definition: Definition;
    readonly extensions?: readonly string[];
    migrationSqlParts(previous: Definition | null): MigrationSqlParts;
  };
  /**
   * The other fields whose object of the same name and table goes when `field`'s object is added or
   * dropped, because the database keeps both under one name.
   */
  readonly fieldsSharingName: (field: string, dropped: boolean) => readonly string[];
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

const uniqueInOrder = (values: Iterable<string>): string[] => [...new Set(values)];

/** The definition `changes` produce together, oldest first; `null` when there are none. */
export const replayMigrationChanges = <Definition extends DefinitionShape>(
  changes: readonly DdlMigrationChange[],
  dialect: MigrationChangeDialect<Definition>,
): Definition | null => {
  const newest = changes.at(-1);
  if (!newest) return null;

  const objects = new Map<string, DdlMigrationChangeObject>();
  for (const object of changes.flatMap((change) => change.objects)) {
    const [table, field, name] = object.path;
    const dropped = object.declaration === null;
    for (const other of dialect.fieldsSharingName(field, dropped))
      objects.delete(pathKey([table, other, name]));
    if (dropped) objects.delete(pathKey(object.path));
    else objects.set(pathKey(object.path), object);
  }
  const extensions = uniqueInOrder(changes.flatMap((change) => change.extensions ?? []));
  return {
    namespace: newest.namespace,
    ...(newest.schema === undefined ? {} : { schema: newest.schema }),
    ...(extensions.length === 0 ? {} : { extensions }),
    tables: tablesOf(objects.values()),
  } as unknown as Definition;
};

/**
 * What turns `previous` into `definition`. A declaration that renders the same SQL, such as a default
 * spelled out, is no change.
 */
export const migrationChangeSince = <Definition extends DefinitionShape>(
  previous: Definition | null,
  definition: Definition,
  dialect: MigrationChangeDialect<Definition>,
): DdlMigrationChange => {
  const compare = (path: DdlMigrationChangePath, declaration: unknown) => {
    const [table, field, name] = path;
    return dialect.define({
      namespace: 'compare',
      tables: { [table]: { [field]: { [name]: declaration } } },
    } as unknown as Definition);
  };
  const isUnchanged = (next: DdlMigrationChangeObject, before: DdlMigrationChangeObject) => {
    if (pathKey(next.path) !== pathKey(before.path)) return false;
    const { before: drops, after: creates } = compare(
      next.path,
      next.declaration,
    ).migrationSqlParts(compare(before.path, before.declaration).definition);
    return !drops && !creates;
  };

  const handle = dialect.define(definition);
  const previousObjects = objectsOf(previous);
  const declaredObjects = objectsOf(definition);
  const declaredPaths = new Set(declaredObjects.map(({ path }) => pathKey(path)));
  const previousExtensions = previous
    ? new Set(dialect.define(previous).extensions ?? [])
    : new Set<string>();
  const addedExtensions = (handle.extensions ?? []).filter(
    (extension) => !previousExtensions.has(extension),
  );

  return {
    namespace: definition.namespace,
    ...(definition.schema === undefined ? {} : { schema: definition.schema }),
    ...(handle.extensions === undefined ? {} : { extensions: addedExtensions }),
    objects: [
      ...previousObjects
        .filter(({ path }) => !declaredPaths.has(pathKey(path)))
        .map(({ path }) => ({ path, declaration: null })),
      ...declaredObjects.filter(
        (declared) => !previousObjects.some((before) => isUnchanged(declared, before)),
      ),
    ],
  };
};
