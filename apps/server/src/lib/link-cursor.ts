/**
 * Cursor for link lists. The continuation value depends on the sort, so the sort
 * travels with the cursor. RSS and import pagination keep using `cursor.ts`.
 */
import { Buffer } from 'node:buffer';

import * as z from 'zod';

const linkSortSchema = z.enum(['newest', 'oldest', 'shortest', 'longest']);

export type LinkSort = z.infer<typeof linkSortSchema>;

// Accepts ISO 8601 and the PostgreSQL text form ("2024-01-01 06:59:59.999999+07").
// The string is compared by the database as is: parsing it into a Date would drop microseconds.
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2}(?::\d{2})?)?)$/;

function isTimestamp(value: string): boolean {
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;

  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day));

  // Date rolls 30 February over into March, so compare the parts back
  return date.getUTCMonth() === month! - 1 && date.getUTCDate() === day;
}

const idSchema = z.guid();
const createdAtSchema = z.string().refine(isTimestamp);

const linkCursorSchema = z.discriminatedUnion('sort', [
  z.object({
    v: z.literal(1),
    sort: z.enum(['newest', 'oldest']),
    id: idSchema,
    createdAt: createdAtSchema
  }),
  z.object({
    v: z.literal(1),
    sort: z.enum(['shortest', 'longest']),
    id: idSchema,
    readingTime: z.int()
  })
]);

// Issued before cursors carried their sort; only valid for creation-date sorts
const legacyCursorSchema = z.strictObject({ id: idSchema, createdAt: createdAtSchema });

export type LinkCursor = z.infer<typeof linkCursorSchema>;

export function resolveLinkSort(sortBy?: string, orderDirection?: 'asc' | 'desc'): LinkSort {
  const named = linkSortSchema.safeParse(sortBy);
  if (named.success) return named.data;

  if (sortBy === 'asc') return 'oldest';
  if (sortBy === 'desc') return 'newest';

  return orderDirection === 'asc' ? 'oldest' : 'newest';
}

export function encodeLinkCursor(
  sort: LinkSort,
  link: { id: string; createdAt: string; readingTime: number }
): string {
  const data: LinkCursor =
    sort === 'newest' || sort === 'oldest'
      ? { v: 1, sort, id: link.id, createdAt: link.createdAt }
      : { v: 1, sort, id: link.id, readingTime: link.readingTime };

  return Buffer.from(JSON.stringify(data)).toString('base64url');
}

/** Throws when the cursor is malformed or was issued for another sort. */
export function decodeLinkCursor(cursor: string, sort: LinkSort): LinkCursor {
  const data: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));

  const legacy = legacyCursorSchema.safeParse(data);
  if (legacy.success) {
    if (sort !== 'newest' && sort !== 'oldest') {
      throw new Error(`Invalid cursor: date cursor cannot continue a ${sort} list`);
    }
    return { v: 1, sort, ...legacy.data };
  }

  const parsed = linkCursorSchema.parse(data);
  if (parsed.sort !== sort) {
    throw new Error(`Invalid cursor: issued for ${parsed.sort}, not ${sort}`);
  }

  return parsed;
}
