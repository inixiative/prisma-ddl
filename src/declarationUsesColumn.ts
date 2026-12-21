const textsOf = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(textsOf);
  return [];
};

/**
 * Whether a declaration's SQL names `column`: as a quoted identifier or as a whole word, in any case,
 * in its expression, `where` or `elements`. It errs toward yes, since PostgreSQL drops every check
 * and index that uses a dropped column: a wrong yes rebuilds an object, a wrong no would lose one.
 */
export const declarationUsesColumn = (declaration: unknown, column: string): boolean => {
  const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = new RegExp(`(^|[^A-Za-z0-9_$])${escaped}($|[^A-Za-z0-9_$])`, 'i');
  return textsOf(declaration).some((text) => word.test(text));
};
