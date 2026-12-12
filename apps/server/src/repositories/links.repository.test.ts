import { describe, expect, it } from 'vitest';

import { db } from '@/db/index.js';
import { highlightsTable, linksTable, usersTable } from '@/db/schemas/index.js';

import { encodeCursor } from '@/lib/cursor.js';

import { createDrizzleLinksAdapter } from './links.repository.js';

const USER_A_ID = '10000000-0000-0000-0000-000000000021';
const USER_B_ID = '10000000-0000-0000-0000-000000000022';
const HOME_USER_ID = '10000000-0000-0000-0000-000000000031';

async function seedUser(id: string, email: string) {
  await db.insert(usersTable).values({
    id,
    email,
    passwordHash: 'hashed-password',
    name: email,
    settings: {}
  });
}

describe('links repository ownership', () => {
  it('only returns the requesting user highlights in upcoming and search results', async () => {
    await seedUser(USER_A_ID, 'links-a@example.com');
    await seedUser(USER_B_ID, 'links-b@example.com');

    const [candidate] = await db
      .insert(linksTable)
      .values({
        createdAt: '2020-01-01T00:00:00.000Z',
        readingTime: 5,
        title: 'Scoped candidate article',
        url: 'https://example.com/scoped-candidate',
        userId: USER_A_ID
      })
      .returning({ id: linksTable.id });
    const [current] = await db
      .insert(linksTable)
      .values({
        createdAt: '2020-01-02T00:00:00.000Z',
        readingTime: 5,
        title: 'Current article',
        url: 'https://example.com/current',
        userId: USER_A_ID
      })
      .returning({ id: linksTable.id });

    if (!candidate || !current) throw new Error('Expected article fixtures');

    await db.insert(highlightsTable).values([
      {
        color: '#000000',
        endOffset: 12,
        linkId: candidate.id,
        startOffset: 0,
        text: 'User A highlight',
        userId: USER_A_ID
      },
      {
        color: '#ffffff',
        endOffset: 24,
        linkId: candidate.id,
        startOffset: 12,
        text: 'User B highlight',
        userId: USER_B_ID
      }
    ]);

    const repo = createDrizzleLinksAdapter(db);
    const upcoming = await repo.findUpcoming(USER_A_ID, current.id);
    const search = await repo.search(USER_A_ID, 'Scoped candidate');

    expect(upcoming[0]?.highlights?.map(({ text }) => text)).toEqual(['User A highlight']);
    expect(search.items[0]?.highlights?.map(({ text }) => text)).toEqual(['User A highlight']);
  });
});

const PAGE_USER_ID = '10000000-0000-0000-0000-000000000041';
const PAGE_OTHER_USER_ID = '10000000-0000-0000-0000-000000000042';
const EMPTY_USER_ID = '10000000-0000-0000-0000-000000000043';

const pageLinkId = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;

// Creation dates and reading times are deliberately unrelated to each other and to the IDs.
// Rows 3, 4 and 5 differ only below millisecond precision (4 and 5 tie exactly).
const PAGE_FIXTURES: Array<[n: number, createdAt: string, readingTime: number]> = [
  [1, '2024-03-01T10:00:00.000000Z', 5],
  [2, '2024-01-15T08:00:00.000000Z', 0],
  [3, '2024-05-20T12:00:00.123457Z', 12],
  [4, '2024-05-20T12:00:00.123456Z', 5],
  [5, '2024-05-20T12:00:00.123456Z', 0],
  [6, '2024-02-10T00:00:00.000000Z', 30],
  [7, '2024-04-01T00:00:00.000000Z', 12],
  [8, '2023-12-31T23:59:59.999999Z', 5]
];

const EXPECTED_ORDER = {
  newest: [3, 5, 4, 7, 1, 6, 2, 8].map(pageLinkId),
  oldest: [8, 2, 6, 1, 7, 4, 5, 3].map(pageLinkId),
  shortest: [2, 5, 1, 4, 8, 3, 7, 6].map(pageLinkId),
  longest: [6, 3, 7, 1, 4, 8, 2, 5].map(pageLinkId)
};

async function seedPageFixtures() {
  await seedUser(PAGE_USER_ID, 'pages@example.com');
  await seedUser(PAGE_OTHER_USER_ID, 'pages-other@example.com');

  await db.insert(linksTable).values(
    PAGE_FIXTURES.map(([n, createdAt, readingTime]) => ({
      id: pageLinkId(n),
      createdAt,
      readingTime,
      title: `Page fixture ${n}`,
      url: `https://example.com/page-${n}`,
      userId: PAGE_USER_ID
    }))
  );
  await db.insert(linksTable).values(
    [0, 5, 12].map((readingTime) => ({
      createdAt: '2024-04-15T00:00:00.000000Z',
      readingTime,
      title: `Other user ${readingTime}`,
      url: `https://example.com/other-${readingTime}`,
      userId: PAGE_OTHER_USER_ID
    }))
  );
}

type PageFetcher = (cursor: string | undefined) => Promise<{
  items: Array<{ id: string }>;
  hasMore: boolean;
  nextCursor?: string;
}>;

async function traverse(fetchPage: PageFetcher) {
  const ids: string[] = [];
  let cursor: string | undefined;

  for (let page = 0; page <= PAGE_FIXTURES.length; page++) {
    const result = await fetchPage(cursor);
    ids.push(...result.items.map((item) => item.id));
    expect(result.nextCursor !== undefined).toBe(result.hasMore);
    if (!result.hasMore) return ids;
    cursor = result.nextCursor;
  }

  throw new Error(`Pagination did not terminate: ${ids.join(', ')}`);
}

describe('links repository pagination', () => {
  const repo = createDrizzleLinksAdapter(db);

  describe.each([1, 2, 50])('page size %i', (limit) => {
    it.each(['newest', 'oldest', 'shortest', 'longest'] as const)(
      'returns every article once when sorted by %s',
      async (sortBy) => {
        await seedPageFixtures();

        const ids = await traverse((cursor) =>
          repo.search(PAGE_USER_ID, undefined, { sortBy }, { cursor, limit })
        );

        expect(ids).toEqual(EXPECTED_ORDER[sortBy]);
      }
    );

    it.each([
      [undefined, 'newest'],
      ['desc', 'newest'],
      ['asc', 'oldest']
    ] as const)('follows order direction %s without a named sort', async (orderDirection, sort) => {
      await seedPageFixtures();
      const options = (cursor: string | undefined) => ({ cursor, limit, orderDirection });

      const listed = await traverse((cursor) => repo.findMany(PAGE_USER_ID, options(cursor)));
      const searched = await traverse((cursor) =>
        repo.search(PAGE_USER_ID, undefined, {}, options(cursor))
      );

      expect(listed).toEqual(EXPECTED_ORDER[sort]);
      expect(searched).toEqual(EXPECTED_ORDER[sort]);
    });
  });

  it('returns a terminal empty page for a user without articles', async () => {
    await seedPageFixtures();
    await seedUser(EMPTY_USER_ID, 'pages-empty@example.com');

    const empty = { items: [], hasMore: false, nextCursor: undefined };

    expect(await repo.findMany(EMPTY_USER_ID)).toEqual(empty);
    expect(await repo.search(EMPTY_USER_ID, undefined, { sortBy: 'longest' })).toEqual(empty);
  });

  it.each(['newest', 'oldest'] as const)(
    'continues a legacy creation-date cursor when sorted by %s',
    async (sortBy) => {
      await seedPageFixtures();
      const first = await repo.search(PAGE_USER_ID, undefined, { sortBy }, { limit: 3 });
      const last = first.items.at(-1);
      if (!last?.createdAt) throw new Error('Expected a first page');
      const cursor = encodeCursor({ createdAt: last.createdAt, id: last.id });

      const rest = await repo.search(PAGE_USER_ID, undefined, { sortBy }, { cursor });

      expect(rest.items.map((item) => item.id)).toEqual(EXPECTED_ORDER[sortBy].slice(3));
    }
  );

  it.each(['shortest', 'longest'] as const)(
    'rejects a legacy creation-date cursor when sorted by %s',
    async (sortBy) => {
      const cursor = encodeCursor({ createdAt: '2024-03-01T10:00:00.000Z', id: pageLinkId(1) });

      await expect(repo.search(PAGE_USER_ID, undefined, { sortBy }, { cursor })).rejects.toThrow(
        'Invalid cursor format'
      );
    }
  );

  it('rejects a cursor issued for a different sort', async () => {
    await seedPageFixtures();
    const first = await repo.search(PAGE_USER_ID, undefined, { sortBy: 'shortest' }, { limit: 1 });

    await expect(
      repo.search(PAGE_USER_ID, undefined, { sortBy: 'longest' }, { cursor: first.nextCursor })
    ).rejects.toThrow('Invalid cursor format');
    await expect(repo.findMany(PAGE_USER_ID, { cursor: first.nextCursor })).rejects.toThrow(
      'Invalid cursor format'
    );
  });
});

describe('links repository home suggestions', () => {
  it('collapses short/long counts correctly and excludes archived/pending/unread-mismatched rows', async () => {
    await seedUser(HOME_USER_ID, 'home@example.com');

    const base = { userId: HOME_USER_ID, processingStatus: 'completed' as const };
    // Counted as short reads (unread, unarchived, completed).
    await db.insert(linksTable).values([
      { ...base, readingTime: 5, title: 'Short 5', url: 'https://example.com/short-5' },
      { ...base, readingTime: 8, title: 'Short 8', url: 'https://example.com/short-8' }
    ]);
    // Counted as a long read.
    await db
      .insert(linksTable)
      .values({ ...base, readingTime: 20, title: 'Long 20', url: 'https://example.com/long-20' });
    // Excluded: archived.
    await db.insert(linksTable).values({
      ...base,
      isArchived: true,
      readingTime: 2,
      title: 'Archived short',
      url: 'https://example.com/archived'
    });
    // Excluded: still pending processing.
    await db.insert(linksTable).values({
      ...base,
      processingStatus: 'pending',
      readingTime: 4,
      title: 'Pending short',
      url: 'https://example.com/pending'
    });
    // Excluded from counts (already read) but flips hasReadArticle.
    await db.insert(linksTable).values({
      ...base,
      isRead: true,
      readingTime: 30,
      title: 'Read long',
      url: 'https://example.com/read-long'
    });

    const repo = createDrizzleLinksAdapter(db);
    const suggestions = await repo.getHomeSuggestions(HOME_USER_ID);

    expect(suggestions.shortReads).toEqual({ totalArticles: 2, totalReadingTime: 13 });
    expect(suggestions.longReads).toEqual({ totalArticles: 1, totalReadingTime: 20 });
    expect(suggestions.hasReadArticle).toBe(true);
  });
});
