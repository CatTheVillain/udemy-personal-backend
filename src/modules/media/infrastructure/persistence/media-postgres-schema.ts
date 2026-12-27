import type { EntityManager } from 'typeorm';

const POSTGRES_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;

export function mediaPostgresSchema(manager: EntityManager): string {
  const options = manager.connection.options;
  if (
    options.type !== 'postgres' ||
    options.schema === undefined ||
    !POSTGRES_IDENTIFIER.test(options.schema)
  ) {
    throw new Error('Media persistence requires a safe PostgreSQL schema.');
  }
  return options.schema;
}
