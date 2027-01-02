import { types as pgTypes, type ClientConfig } from 'pg';

// vertica-nodejs overwrites parsers in the pg-types registry it shares with pg, under its own type ids.
// Two of them are PostgreSQL's bool (16) and bytea (17), so PostgreSQL clients bring their own.
const OWN_TEXT_PARSERS = new Map<number, (value: string) => unknown>([
  [pgTypes.builtins.BOOL, (value) => value === 't'],
  // Kept as the server's \x hex text: a Buffer would reach results as base64.
  [pgTypes.builtins.BYTEA, (value) => value],
  // A Date shifts days and drops microseconds; keep the server's text.
  [pgTypes.builtins.DATE, (value) => value],
  [pgTypes.builtins.TIMESTAMP, (value) => value],
  [pgTypes.builtins.TIMESTAMPTZ, (value) => value],
]);

export const POSTGRES_TYPES: NonNullable<ClientConfig['types']> = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    (format === 'binary' ? undefined : OWN_TEXT_PARSERS.get(oid))
      ?? pgTypes.getTypeParser(oid, format as 'text')) as NonNullable<ClientConfig['types']>['getTypeParser'],
};
