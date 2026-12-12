import { promises as fsPromises } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importWithEnv } from '@/tests/env.js';

interface TestJobData {
  fieldMapping: {
    tags?: string;
    timeAdded?: string;
    title?: string;
    url: string;
  };
  filePath: string;
  importSessionId: string;
  tagName: string;
  userId: string;
}

interface TestJob {
  attemptsMade?: number;
  data: TestJobData;
  id: string;
  opts?: { attempts?: number };
  updateProgress: ReturnType<typeof vi.fn>;
}

interface CsvImportResult {
  failedCount: number;
  importedCount: number;
  skippedCount: number;
  status: string;
}

type CsvImportJobHandler = (job: TestJob) => Promise<CsvImportResult>;

let csvImportJobHandler: CsvImportJobHandler | undefined;

const createWorkerMock = vi.hoisted(() =>
  vi.fn((name: string, jobHandler: unknown) => {
    if (name === 'csv-import') {
      csvImportJobHandler = jobHandler as CsvImportJobHandler;
    }

    return { on: vi.fn() };
  })
);

const enqueueContentExtractionMock = vi.hoisted(() => ({
  add: vi.fn(),
  on: vi.fn()
}));

const enqueueImportedLinkExtractionMock = vi.hoisted(() => vi.fn());

const enqueueCsvImportMock = vi.hoisted(() => ({
  add: vi.fn(),
  on: vi.fn()
}));

const linksAdapterMock = vi.hoisted(() => ({
  create: vi.fn(),
  findAllUrls: vi.fn()
}));

const importSessionsAdapterMock = vi.hoisted(() => ({
  findByIdOrThrow: vi.fn(),
  findPendingLinksInSession: vi.fn(),
  findSessionLinkUrls: vi.fn(),
  incrementCounts: vi.fn(),
  reconcileExtractionCounts: vi.fn(),
  setRowCounts: vi.fn(),
  updateExtractionStatus: vi.fn(),
  updateStatus: vi.fn()
}));

const tagsAdapterMock = vi.hoisted(() => ({
  addTagsToLink: vi.fn(),
  createGroup: vi.fn(),
  createTag: vi.fn(),
  findGroupByName: vi.fn(),
  findTagsByUserId: vi.fn()
}));

const isValidUrlMock = vi.hoisted(() => vi.fn());

vi.mock('@/db/index.js', () => ({ db: {} }));

vi.mock('@/lib/job-queue.js', () => ({
  createWorker: createWorkerMock,
  createQueue: vi.fn(() => ({
    add: vi.fn(),
    close: vi.fn(),
    on: vi.fn(),
    upsertJobScheduler: vi.fn()
  }))
}));

// URL validation resolves DNS; keep it at the process boundary.
vi.mock('@/lib/url-validator.js', () => ({ isValidUrl: isValidUrlMock }));

vi.mock('@/queues/content-extraction.queue.js', () => ({
  enqueueContentExtraction: enqueueContentExtractionMock,
  enqueueImportedLinkExtraction: enqueueImportedLinkExtractionMock
}));

vi.mock('@/queues/csv-import.queue.js', () => ({
  enqueueCsvImport: enqueueCsvImportMock
}));

vi.mock('@/repositories/import-sessions.repository.js', () => ({
  createDrizzleImportSessionsAdapter: vi.fn(() => importSessionsAdapterMock)
}));

vi.mock('@/repositories/links.repository.js', () => ({
  createDrizzleLinksAdapter: vi.fn(() => linksAdapterMock)
}));

vi.mock('@/repositories/tags.repository.js', () => ({
  createDrizzleTagsAdapter: vi.fn(() => tagsAdapterMock)
}));

await importWithEnv({ DEMO_MODE: 'true' }, async () => import('./csv-import.worker.js'));
const demoJobHandler = csvImportJobHandler!;

await importWithEnv({ DEMO_MODE: 'false' }, async () => import('./csv-import.worker.js'));
const liveJobHandler = csvImportJobHandler!;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('csv import worker in demo mode', () => {
  it('skips mutating work and follow-up extraction queueing', async () => {
    expect(demoJobHandler).toBeDefined();

    const updateProgress = vi.fn();
    const result = await demoJobHandler({
      data: {
        fieldMapping: { url: 'url' },
        filePath: '/tmp/demo.csv',
        importSessionId: 'session-1',
        tagName: 'Imported from CSV',
        userId: 'user-1'
      },
      id: 'job-1',
      updateProgress
    });

    expect(result).toEqual({
      failedCount: 0,
      importedCount: 0,
      skippedCount: 0,
      status: 'skipped'
    });
    expect(updateProgress).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.updateStatus).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.findByIdOrThrow).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.findPendingLinksInSession).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.findSessionLinkUrls).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.incrementCounts).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.setRowCounts).not.toHaveBeenCalled();
    expect(importSessionsAdapterMock.updateExtractionStatus).not.toHaveBeenCalled();
    expect(linksAdapterMock.findAllUrls).not.toHaveBeenCalled();
    expect(linksAdapterMock.create).not.toHaveBeenCalled();
    expect(tagsAdapterMock.findGroupByName).not.toHaveBeenCalled();
    expect(tagsAdapterMock.createGroup).not.toHaveBeenCalled();
    expect(tagsAdapterMock.findTagsByUserId).not.toHaveBeenCalled();
    expect(tagsAdapterMock.createTag).not.toHaveBeenCalled();
    expect(tagsAdapterMock.addTagsToLink).not.toHaveBeenCalled();
    expect(enqueueContentExtractionMock.add).not.toHaveBeenCalled();
    expect(enqueueImportedLinkExtractionMock).not.toHaveBeenCalled();
    expect(enqueueCsvImportMock.add).not.toHaveBeenCalled();
  });
});

describe('csv import worker retries', () => {
  const userId = 'user-1';
  const sessionId = 'session-1';

  interface StoredLink {
    id: string;
    importSessionId: string | null;
    processingStatus: 'pending' | 'processing' | 'completed' | 'failed';
    url: string;
    userId: string;
  }

  interface StoredSession {
    extractionStatus: string;
    failedCount: number;
    importedCount: number;
    skippedCount: number;
    status: string;
    totalRows: number;
  }

  // Persisted state shared by every attempt, standing in for the database.
  let linkRows: StoredLink[];
  let session: StoredSession;
  let groups: Array<{ id: string; name: string }>;
  let tagRows: Array<{ groupId: string; id: string; name: string }>;
  let linkTagPairs: Set<string>;
  let tempDir: string;
  let filePath: string;

  function sessionLinks(): StoredLink[] {
    return linkRows.filter((link) => link.importSessionId === sessionId && link.userId === userId);
  }

  function tagNamesFor(url: string): string[] {
    const link = linkRows.find((row) => row.url === url);
    if (!link) return [];
    return [...linkTagPairs]
      .filter((pair) => pair.startsWith(`${link.id}:`))
      .map((pair) => tagRows.find((tag) => tag.id === pair.split(':')[1])?.name ?? '')
      .sort();
  }

  async function fileExists(): Promise<boolean> {
    return fsPromises.access(filePath).then(
      () => true,
      () => false
    );
  }

  function job(options: { attempts?: number } = {}): TestJob {
    return {
      attemptsMade: 0,
      data: {
        fieldMapping: { tags: 'tags', title: 'title', url: 'url' },
        filePath,
        importSessionId: sessionId,
        tagName: 'Imported from CSV',
        userId
      },
      id: 'csv-job-1',
      opts: { attempts: options.attempts ?? 3 },
      updateProgress: vi.fn()
    };
  }

  // Mirrors BullMQ 5.81.5: attemptsMade is incremented after the processor settles, and a failed job
  // is retried only while attemptsMade + 1 < opts.attempts (Job.shouldRetryJob).
  async function runAttempts(testJob: TestJob): Promise<CsvImportResult> {
    for (;;) {
      try {
        return await liveJobHandler(testJob);
      } catch (error) {
        if ((testJob.attemptsMade ?? 0) + 1 >= (testJob.opts?.attempts ?? 1)) throw error;
        testJob.attemptsMade = (testJob.attemptsMade ?? 0) + 1;
      }
    }
  }

  const baseCsv = [
    'url,title,tags',
    'https://example.com/a,Article A,"news, tech"',
    'https://example.com/b,Article B,',
    'https://example.com/A,Article A again,news',
    'not a url,Broken,',
    'https://example.com/elsewhere,Already saved,'
  ];

  function rows(count: number): string[] {
    return Array.from(
      { length: count },
      (_, index) => `https://example.com/bulk/${index},Bulk,bulk`
    );
  }

  async function writeCsv(lines: string[]) {
    await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'csv-import-worker-'));
    filePath = path.join(tempDir, 'import.csv');

    linkRows = [
      {
        id: 'outside-1',
        importSessionId: null,
        processingStatus: 'completed',
        url: 'https://example.com/elsewhere',
        userId
      }
    ];
    session = {
      extractionStatus: 'pending',
      failedCount: 0,
      importedCount: 0,
      skippedCount: 0,
      status: 'pending',
      totalRows: 0
    };
    groups = [];
    tagRows = [];
    linkTagPairs = new Set();

    // the 3 s pause between batches is not under test
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      callback();
      return 0;
    }) as unknown as typeof setTimeout);

    isValidUrlMock.mockImplementation(async (url: string) => url.startsWith('https://'));

    linksAdapterMock.findAllUrls.mockImplementation(async (owner: string) =>
      linkRows.filter((link) => link.userId === owner).map((link) => link.url)
    );
    linksAdapterMock.create.mockImplementation(
      async (data: { importSessionId: string; url: string; userId: string }) => {
        const link: StoredLink = {
          id: `link-${linkRows.length + 1}`,
          importSessionId: data.importSessionId,
          processingStatus: 'pending',
          url: data.url,
          userId: data.userId
        };
        linkRows.push(link);
        return link;
      }
    );

    importSessionsAdapterMock.updateStatus.mockImplementation(
      async (_id: string, _userId: string, updates: Partial<StoredSession>) => {
        session = { ...session, ...updates };
        return session;
      }
    );
    importSessionsAdapterMock.updateExtractionStatus.mockImplementation(
      async (_id: string, _userId: string, updates: Partial<StoredSession>) => {
        session = { ...session, ...updates };
        return session;
      }
    );
    importSessionsAdapterMock.findByIdOrThrow.mockImplementation(async () => session);
    importSessionsAdapterMock.setRowCounts.mockImplementation(
      async (
        _id: string,
        _userId: string,
        counts: { failed: number; imported: number; skipped: number }
      ) => {
        session = {
          ...session,
          failedCount: counts.failed,
          importedCount: counts.imported,
          skippedCount: counts.skipped
        };
        return session;
      }
    );
    importSessionsAdapterMock.findSessionLinkUrls.mockImplementation(async () =>
      sessionLinks().map(({ id, url }) => ({ id, url }))
    );
    importSessionsAdapterMock.findPendingLinksInSession.mockImplementation(async () =>
      sessionLinks().filter((link) => link.processingStatus === 'pending')
    );
    importSessionsAdapterMock.reconcileExtractionCounts.mockImplementation(async () => {
      const links = sessionLinks();
      const count = (status: StoredLink['processingStatus']) =>
        links.filter((link) => link.processingStatus === status).length;
      return {
        completed: count('completed'),
        failed: count('failed'),
        pending: count('pending'),
        processing: count('processing')
      };
    });

    tagsAdapterMock.findGroupByName.mockImplementation(
      async (name: string) => groups.find((group) => group.name === name) ?? null
    );
    tagsAdapterMock.createGroup.mockImplementation(async (data: { name: string }) => {
      const group = { id: `group-${groups.length + 1}`, name: data.name };
      groups.push(group);
      return group;
    });
    tagsAdapterMock.findTagsByUserId.mockImplementation(async () => [...tagRows]);
    tagsAdapterMock.createTag.mockImplementation(
      async (data: { groupId: string; name: string }) => {
        const tag = { groupId: data.groupId, id: `tag-${tagRows.length + 1}`, name: data.name };
        tagRows.push(tag);
        return tag;
      }
    );
    tagsAdapterMock.addTagsToLink.mockImplementation(async (linkId: string, tagIds: string[]) => {
      for (const tagId of tagIds) linkTagPairs.add(`${linkId}:${tagId}`);
    });

    enqueueImportedLinkExtractionMock.mockResolvedValue({ id: 'extraction-job' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tempDir, { force: true, recursive: true });
  });

  function expectSinglePassOutcome(result: CsvImportResult) {
    expect(result).toEqual({
      failedCount: 1,
      importedCount: 2,
      skippedCount: 2,
      status: 'completed'
    });
    expect(session).toMatchObject({
      failedCount: 1,
      importedCount: 2,
      skippedCount: 2,
      status: 'completed'
    });
    expect(session.importedCount + session.skippedCount + session.failedCount).toBe(5);
    expect(sessionLinks().map((link) => link.url)).toEqual([
      'https://example.com/a',
      'https://example.com/b'
    ]);
    expect(tagNamesFor('https://example.com/a')).toEqual(['news', 'tech']);
    expect(tagRows.map((tag) => tag.name).sort()).toEqual(['news', 'tech']);
    expect(groups).toHaveLength(1);
    expect(importSessionsAdapterMock.incrementCounts).not.toHaveBeenCalled();
  }

  it('imports, skips duplicates and outside links, and cleans up after one successful pass', async () => {
    await writeCsv(baseCsv);

    const result = await runAttempts(job());

    expectSinglePassOutcome(result);
    expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledTimes(1);
    expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledWith(
      'process-imported-link',
      {
        importSessionId: sessionId,
        linkId: 'link-2',
        url: 'https://example.com/a',
        user: { id: userId }
      },
      { priority: 20 }
    );
    expect(session.extractionStatus).toBe('in_progress');
    await expect(fileExists()).resolves.toBe(false);
  });

  it('keeps the file when an attempt fails before reading it, then imports on retry', async () => {
    await writeCsv(baseCsv);
    tagsAdapterMock.findGroupByName.mockRejectedValueOnce(new Error('db unavailable'));
    const testJob = job();

    await expect(liveJobHandler(testJob)).rejects.toThrow('db unavailable');

    await expect(fileExists()).resolves.toBe(true);
    expect(session.status).not.toBe('failed');

    testJob.attemptsMade = 1;
    expectSinglePassOutcome(await liveJobHandler(testJob));
    await expect(fileExists()).resolves.toBe(false);
  });

  it('replays a midway failure without duplicating links or inflating counts', async () => {
    await writeCsv(['url,title,tags', ...rows(25)]);
    importSessionsAdapterMock.setRowCounts.mockRejectedValueOnce(new Error('count write lost'));
    const testJob = job();

    await expect(liveJobHandler(testJob)).rejects.toThrow('count write lost');

    expect(sessionLinks()).toHaveLength(20);
    await expect(fileExists()).resolves.toBe(true);

    testJob.attemptsMade = 1;
    const result = await liveJobHandler(testJob);

    expect(result).toEqual({
      failedCount: 0,
      importedCount: 25,
      skippedCount: 0,
      status: 'completed'
    });
    expect(session).toMatchObject({ failedCount: 0, importedCount: 25, skippedCount: 0 });
    expect(sessionLinks()).toHaveLength(25);
    expect(new Set(sessionLinks().map((link) => link.url)).size).toBe(25);
    expect(linksAdapterMock.create).toHaveBeenCalledTimes(25);
    expect(tagRows).toHaveLength(1);
    expect(linkTagPairs.size).toBe(25);
    await expect(fileExists()).resolves.toBe(false);
  });

  it('retries the first extraction enqueue after all links exist without recreating them', async () => {
    await writeCsv(baseCsv);
    enqueueImportedLinkExtractionMock.mockRejectedValueOnce(new Error('redis unavailable'));
    const testJob = job();

    await expect(liveJobHandler(testJob)).rejects.toThrow('redis unavailable');

    await expect(fileExists()).resolves.toBe(true);
    expect(sessionLinks()).toHaveLength(2);

    testJob.attemptsMade = 1;
    expectSinglePassOutcome(await liveJobHandler(testJob));
    expect(linksAdapterMock.create).toHaveBeenCalledTimes(2);
    expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledTimes(2);
    expect(enqueueImportedLinkExtractionMock).toHaveBeenLastCalledWith(
      'process-imported-link',
      expect.objectContaining({ linkId: 'link-2' }),
      { priority: 20 }
    );
    await expect(fileExists()).resolves.toBe(false);
  });

  it('does not enqueue extraction work that a previous attempt already finished', async () => {
    await writeCsv(baseCsv);
    enqueueImportedLinkExtractionMock.mockImplementationOnce(async () => {
      // the enqueue reached Redis and the chain ran before the client saw an error
      for (const link of sessionLinks()) link.processingStatus = 'completed';
      throw new Error('connection reset after enqueue');
    });

    const result = await runAttempts(job());

    expectSinglePassOutcome(result);
    expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledTimes(1);
    expect(session.extractionStatus).toBe('completed');
  });

  it('marks the session failed and removes the file only after the final attempt fails', async () => {
    await writeCsv(baseCsv);
    tagsAdapterMock.findGroupByName.mockRejectedValue(new Error('db unavailable'));
    const testJob = job();

    await expect(liveJobHandler(testJob)).rejects.toThrow('db unavailable');
    testJob.attemptsMade = 1;
    await expect(liveJobHandler(testJob)).rejects.toThrow('db unavailable');

    expect(session.status).not.toBe('failed');
    await expect(fileExists()).resolves.toBe(true);

    testJob.attemptsMade = 2;
    await expect(liveJobHandler(testJob)).rejects.toThrow('db unavailable');

    expect(session.status).toBe('failed');
    await expect(fileExists()).resolves.toBe(false);
  });

  it('treats the first failure as final when one attempt is configured', async () => {
    await writeCsv(baseCsv);
    tagsAdapterMock.findGroupByName.mockRejectedValueOnce(new Error('db unavailable'));

    await expect(runAttempts(job({ attempts: 1 }))).rejects.toThrow('db unavailable');

    expect(session.status).toBe('failed');
    await expect(fileExists()).resolves.toBe(false);
  });

  it('logs a failed cleanup after success instead of replaying the import', async () => {
    await writeCsv(baseCsv);
    const unlinkSpy = vi
      .spyOn(fsPromises, 'unlink')
      .mockRejectedValueOnce(new Error('permission denied'));

    const result = await runAttempts(job());

    expectSinglePassOutcome(result);
    expect(unlinkSpy).toHaveBeenCalledTimes(1);
    expect(linksAdapterMock.create).toHaveBeenCalledTimes(2);
  });

  it('counts a row whose tag assignment fails as failed, not imported', async () => {
    await writeCsv(['url,title,tags', 'https://example.com/tagged,Tagged,news']);
    tagsAdapterMock.addTagsToLink.mockRejectedValueOnce(new Error('tag write failed'));

    const result = await runAttempts(job());

    expect(result).toEqual({
      failedCount: 1,
      importedCount: 0,
      skippedCount: 0,
      status: 'completed'
    });
  });
});
