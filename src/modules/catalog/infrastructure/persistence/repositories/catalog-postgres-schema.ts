import { EntityManager } from 'typeorm';

/** Returns the configured Catalog PostgreSQL schema as one safely quoted identifier. */
export function catalogPostgresSchema(entityManager: EntityManager): string {
  const options = entityManager.connection.options;
  const schema = options.type === 'postgres' ? options.schema : undefined;
  if (typeof schema !== 'string')
    throw new Error('Catalog persistence requires a PostgreSQL schema.');
  return `"${schema.replaceAll('"', '""')}"`;
}
