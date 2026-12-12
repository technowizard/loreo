import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import { decodeLinkCursor, encodeLinkCursor, resolveLinkSort } from './link-cursor.js';

const ID = '20000000-0000-4000-8000-000000000001';
const CREATED_AT = '2024-05-20 19:00:00.123456+07';
const LINK = { id: ID, createdAt: CREATED_AT, readingTime: 0 };

const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');

describe('resolveLinkSort', () => {
  it.each([
    [undefined, undefined, 'newest'],
    [undefined, 'desc', 'newest'],
    [undefined, 'asc', 'oldest'],
    ['desc', undefined, 'newest'],
    ['asc', undefined, 'oldest'],
    ['newest', 'asc', 'newest'],
    ['oldest', 'desc', 'oldest'],
    ['shortest', 'desc', 'shortest'],
    ['longest', 'desc', 'longest'],
    ['unknown', 'desc', 'newest']
  ] as const)('resolves sort %s with direction %s to %s', (sortBy, direction, expected) => {
    expect(resolveLinkSort(sortBy, direction)).toBe(expected);
  });
});

describe('link cursor', () => {
  it.each(['newest', 'oldest'] as const)('keeps the full timestamp for %s', (sort) => {
    expect(decodeLinkCursor(encodeLinkCursor(sort, LINK), sort)).toEqual({
      v: 1,
      sort,
      id: ID,
      createdAt: CREATED_AT
    });
  });

  it.each(['shortest', 'longest'] as const)('keeps a zero-minute reading time for %s', (sort) => {
    expect(decodeLinkCursor(encodeLinkCursor(sort, LINK), sort)).toEqual({
      v: 1,
      sort,
      id: ID,
      readingTime: 0
    });
  });

  it.each(['newest', 'oldest'] as const)('accepts a legacy date cursor for %s', (sort) => {
    const createdAt = '2024-05-20T12:00:00.123Z';

    expect(decodeLinkCursor(encode({ createdAt, id: ID }), sort)).toEqual({
      v: 1,
      sort,
      id: ID,
      createdAt
    });
  });

  it.each(['shortest', 'longest'] as const)('rejects a legacy date cursor for %s', (sort) => {
    expect(() => decodeLinkCursor(encode({ createdAt: CREATED_AT, id: ID }), sort)).toThrow();
  });

  it.each([
    ['newest', 'oldest'],
    ['oldest', 'newest'],
    ['shortest', 'longest'],
    ['longest', 'newest']
  ] as const)('rejects a %s cursor on a %s list', (issued, requested) => {
    expect(() => decodeLinkCursor(encodeLinkCursor(issued, LINK), requested)).toThrow();
  });

  const dated = { v: 1, sort: 'newest', id: ID };
  const timed = { v: 1, sort: 'shortest', id: ID };

  it.each([
    ['text that is not JSON', 'newest', Buffer.from('nope').toString('base64url')],
    ['characters outside base64', 'newest', '%%%'],
    ['a JSON null', 'newest', encode(null)],
    ['no timestamp', 'newest', encode(dated)],
    ['a non-date timestamp', 'newest', encode({ ...dated, createdAt: 'yesterday' })],
    ['an impossible date', 'newest', encode({ ...dated, createdAt: '2024-02-30T00:00:00Z' })],
    ['an impossible hour', 'newest', encode({ ...dated, createdAt: '2024-02-01T25:00:00Z' })],
    ['a fractional reading time', 'shortest', encode({ ...timed, readingTime: 1.5 })],
    ['a non-numeric reading time', 'shortest', encode({ ...timed, readingTime: '5' })],
    ['a non-finite reading time', 'shortest', encode({ ...timed, readingTime: Infinity })],
    ['no ID', 'newest', encode({ v: 1, sort: 'newest', createdAt: CREATED_AT })],
    ['a malformed ID', 'newest', encode({ ...dated, id: 'nope', createdAt: CREATED_AT })],
    ['an unknown version', 'newest', encode({ ...dated, v: 2, createdAt: CREATED_AT })]
  ] as const)('rejects a cursor with %s', (_label, sort, cursor) => {
    expect(() => decodeLinkCursor(cursor, sort)).toThrow();
  });
});
