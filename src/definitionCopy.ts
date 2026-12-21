import { DdlError } from './errors';

const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const assertPlainData = (value: unknown, label: string): void => {
  if (typeof value !== 'object' || value === null) return;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) assertPlainData(item, `${label}[${index}]`);
    return;
  }
  if (!isPlainObject(value))
    throw new DdlError(
      'invalidDefinition',
      `${label} must be a plain object, not a class instance`,
    );
  const hidden = Object.getOwnPropertyNames(value).find(
    (key) => !Object.prototype.propertyIsEnumerable.call(value, key),
  );
  if (hidden !== undefined)
    throw new DdlError('invalidDefinition', `${label}.${hidden} must be an enumerable property`);
  for (const [key, item] of Object.entries(value)) assertPlainData(item, `${label}.${key}`);
};

/**
 * The handle's own copy of its definition, which its SQL and its saved changes both come from. The
 * definition is plain data saved as JSON: a class instance or a non-enumerable property is refused
 * rather than lost in the copy, and a value that cannot be copied is reported by the normalizer.
 */
export const copyPlainDefinition = <Definition>(
  input: Definition,
  normalize: (definition: Definition) => unknown,
): Definition => {
  normalize(input);
  assertPlainData(input, 'defineDdl');
  return structuredClone(input);
};
