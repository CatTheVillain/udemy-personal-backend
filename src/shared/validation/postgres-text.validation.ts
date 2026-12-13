import {
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from 'class-validator';

/** Counts Unicode code points in text representable by PostgreSQL UTF-8 TEXT. */
@ValidatorConstraint({ name: 'postgresTextLength', async: false })
export class PostgresTextLengthConstraint implements ValidatorConstraintInterface {
  public validate(value: unknown, args: ValidationArguments): boolean {
    const [minimum, maximum]: unknown[] = args.constraints;
    if (typeof value !== 'string' || typeof minimum !== 'number' || typeof maximum !== 'number') {
      return false;
    }

    let length = 0;
    for (const character of value) {
      const firstCodeUnit = character.charCodeAt(0);
      if (firstCodeUnit === 0) return false;
      if (character.length === 1 && firstCodeUnit >= 0xd800 && firstCodeUnit <= 0xdfff)
        return false;
      length += 1;
      if (length > maximum) return false;
    }
    return length >= minimum;
  }

  public defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be valid database text within its Unicode character limit.`;
  }
}
