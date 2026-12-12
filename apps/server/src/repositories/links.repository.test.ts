import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it } from 'vitest';

import { db } from '@/db/index.js';
import * as schema from '@/db/schemas/index.js';
import {
  highlightsTable,
  linksTable,
  linkTagsTable,
  tagGroupsTable,
  tagsTable,
  usersTable
} from '@/db/schemas/index.js';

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

const FILTER_USER_ID = '10000000-0000-0000-0000-000000000051';
const FILTER_OTHER_USER_ID = '10000000-0000-0000-0000-000000000052';

const filterLinkId = (n: number) => `40000000-0000-4000-8000-00000000000${n}`;

const GROUP = {
  main: '50000000-0000-4000-8000-000000000001',
  second: '50000000-0000-4000-8000-000000000002',
  empty: '50000000-0000-4000-8000-000000000003',
  foreign: '50000000-0000-4000-8000-000000000004'
};

const TAG = {
  react: '60000000-0000-4000-8000-000000000001',
  css: '60000000-0000-4000-8000-000000000002',
  secondReact: '60000000-0000-4000-8000-000000000003',
  foreignReact: '60000000-0000-4000-8000-000000000004'
};

const highlightOf = (linkId: string, userId: string) => ({
  color: '#000000',
  endOffset: 4,
  linkId,
  startOffset: 0,
  userId
});

async function seedFilterFixtures() {
  await seedUser(FILTER_USER_ID, 'filters@example.com');
  await seedUser(FILTER_OTHER_USER_ID, 'filters-other@example.com');

  const readingTimes = [5, 2, 9, 2, 1, 4];
  await db.insert(linksTable).values(
    readingTimes.map((readingTime, index) => ({
      id: filterLinkId(index + 1),
      createdAt: `2024-01-0${index + 1}T00:00:00Z`,
      readingTime,
      title: `Filter fixture ${index + 1}`,
      url: `https://example.com/filter-${index + 1}`,
      userId: FILTER_USER_ID
    }))
  );
  await db.insert(linksTable).values({
    id: filterLinkId(9),
    readingTime: 1,
    title: 'Other user article',
    url: 'https://example.com/filter-other',
    userId: FILTER_OTHER_USER_ID
  });

  await db.insert(tagGroupsTable).values(
    Object.entries(GROUP).map(([name, id]) => ({
      id,
      name,
      color: '#000000',
      userId: name === 'foreign' ? FILTER_OTHER_USER_ID : FILTER_USER_ID
    }))
  );
  await db.insert(tagsTable).values([
    { id: TAG.react, groupId: GROUP.main, name: 'react', userId: FILTER_USER_ID },
    { id: TAG.css, groupId: GROUP.main, name: 'css', userId: FILTER_USER_ID },
    { id: TAG.secondReact, groupId: GROUP.second, name: 'react', userId: FILTER_USER_ID },
    { id: TAG.foreignReact, groupId: GROUP.foreign, name: 'react', userId: FILTER_OTHER_USER_ID }
  ]);

  const tagged = (n: number, tagId: string, userId = FILTER_USER_ID) => ({
    linkId: filterLinkId(n),
    tagId,
    userId
  });
  await db.insert(linkTagsTable).values([
    tagged(1, TAG.react),
    tagged(1, TAG.css),
    tagged(2, TAG.css),
    tagged(3, TAG.secondReact),
    tagged(4, TAG.react),
    tagged(5, TAG.react),
    tagged(5, TAG.secondReact),
    // Misleading associations: neither may make article 6 match for its owner
    tagged(6, TAG.react, FILTER_OTHER_USER_ID),
    tagged(6, TAG.foreignReact),
    tagged(9, TAG.foreignReact, FILTER_OTHER_USER_ID)
  ]);

  await db.insert(highlightsTable).values([
    ...[1, 1, 1, 3, 5, 5].map((n) => highlightOf(filterLinkId(n), FILTER_USER_ID)),
    // Another user's highlight on this user's article must not count
    highlightOf(filterLinkId(2), FILTER_OTHER_USER_ID),
    highlightOf(filterLinkId(9), FILTER_OTHER_USER_ID)
  ]);
}

type Filters = NonNullable<Parameters<ReturnType<typeof createDrizzleLinksAdapter>['search']>[2]>;

describe('links repository filter membership', () => {
  const repo = createDrizzleLinksAdapter(db);

  const cases: Array<[label: string, filters: Filters, expected: number[]]> = [
    ['highlights', { hasHighlights: true }, [5, 3, 1]],
    ['a group', { tagGroups: GROUP.main }, [5, 4, 2, 1]],
    ['a group and a tag name', { tagGroups: GROUP.main, tagNames: 'react' }, [5, 4, 1]],
    ['a group and another tag name', { tagGroups: GROUP.main, tagNames: 'css' }, [2, 1]],
    ['a second group sharing a tag name', { tagGroups: GROUP.second, tagNames: 'react' }, [5, 3]],
    ['a group without the tag name', { tagGroups: GROUP.second, tagNames: 'css' }, []],
    ['an empty group', { tagGroups: GROUP.empty }, []],
    ["another user's group", { tagGroups: GROUP.foreign }, []],
    ['a tag name without a group', { tagNames: 'css' }, [6, 5, 4, 3, 2, 1]],
    ['highlights and a group', { hasHighlights: true, tagGroups: GROUP.main }, [5, 1]],
    [
      'highlights, a group and a tag name',
      { hasHighlights: true, tagGroups: GROUP.second, tagNames: 'react' },
      [5, 3]
    ],
    ['a group, oldest first', { tagGroups: GROUP.main, sortBy: 'oldest' }, [1, 2, 4, 5]],
    ['a group, shortest first', { tagGroups: GROUP.main, sortBy: 'shortest' }, [5, 2, 4, 1]],
    ['highlights, longest first', { hasHighlights: true, sortBy: 'longest' }, [3, 1, 5]]
  ];

  describe.each([1, 2, 50])('page size %i', (limit) => {
    it.each(cases)('returns the articles matching %s', async (_label, filters, expected) => {
      await seedFilterFixtures();

      const ids = await traverse((cursor) =>
        repo.search(FILTER_USER_ID, undefined, filters, { cursor, limit })
      );

      expect(ids).toEqual(expected.map(filterLinkId));
    });
  });

  it.each([
    ['highlights', { hasHighlights: true }],
    ['group', { tagGroups: GROUP.main }],
    ['group and tag name', { tagGroups: GROUP.main, tagNames: 'react' }]
  ] as const)('does not load matching IDs first when filtering by %s', async (_label, filters) => {
    await seedFilterFixtures();
    const queries: Array<{ text: string; paramCount: number }> = [];
    const recorded = createDrizzleLinksAdapter(
      drizzle({
        client: db.$client,
        casing: 'snake_case',
        schema,
        logger: {
          logQuery: (text, params) => queries.push({ text, paramCount: params.length })
        }
      })
    );
    const run = async () => {
      queries.length = 0;
      await recorded.search(FILTER_USER_ID, undefined, filters, { limit: 2 });
      return [...queries];
    };

    const small = await run();

    const added = await db
      .insert(linksTable)
      .values(
        Array.from({ length: 30 }, (_, i) => ({
          createdAt: '2023-01-01T00:00:00Z',
          readingTime: 1,
          title: `Extra ${i}`,
          url: `https://example.com/extra-${i}`,
          userId: FILTER_USER_ID
        }))
      )
      .returning({ id: linksTable.id });
    await db
      .insert(linkTagsTable)
      .values(added.map(({ id }) => ({ linkId: id, tagId: TAG.react, userId: FILTER_USER_ID })));
    await db.insert(highlightsTable).values(added.map(({ id }) => highlightOf(id, FILTER_USER_ID)));

    const large = await run();

    // The page of articles, then the tags and highlights of that page
    expect(small).toHaveLength(3);
    expect(large).toHaveLength(3);
    expect(large[0]?.text).toContain('limit');
    expect(large[0]?.paramCount).toBe(small[0]?.paramCount);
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
