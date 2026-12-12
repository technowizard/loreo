import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importWithEnv } from '@/tests/env.js';

interface TestJobData {
  claimedAt?: string;
  importSessionId?: string;
  linkId: string;
  url: string;
  user: { id: string };
}

interface TestJob {
  attemptsMade: number;
  data: TestJobData;
  id: string;
  opts: { attempts?: number };
  updateData: ReturnType<typeof vi.fn>;
  updateProgress: ReturnType<typeof vi.fn>;
}

let contentExtractionJobHandler: ((job: TestJob) => Promise<{ status: string }>) | undefined;

const createWorkerMock = vi.hoisted(() =>
  vi.fn((name: string, jobHandler: unknown) => {
    if (name === 'content-extraction') {
      contentExtractionJobHandler = jobHandler as typeof contentExtractionJobHandler;
    }

    return { on: vi.fn() };
  })
);

const enqueueContentExtractionMock = vi.hoisted(() => ({
  add: vi.fn(),
  on: vi.fn()
}));

const enqueueImportedLinkExtractionMock = vi.hoisted(() => vi.fn());

const linksAdapterMock = vi.hoisted(() => ({
  findById: vi.fn(),
  update: vi.fn()
}));

const importSessionsAdapterMock = vi.hoisted(() => ({
  incrementExtractionCounts: vi.fn(),
  findPendingLinksInSession: vi.fn(),
  reconcileExtractionCounts: vi.fn(),
  updateExtractionStatus: vi.fn()
}));

const browserServiceMock = vi.hoisted(() => ({
  crawlPage: vi.fn()
}));

const contentExtractionServiceMock = vi.hoisted(() => ({
  extractMetadata: vi.fn(),
  extractReadableContent: vi.fn()
}));

const markdownServiceMock = vi.hoisted(() => ({
  convertToMarkdown: vi.fn()
}));

const storageServiceMock = vi.hoisted(() => ({
  uploadImageFromUrl: vi.fn()
}));

vi.mock('@/db/index.js', () => ({ db: {} }));

vi.mock('@/index.js', () => ({ getIsShuttingDown: vi.fn(() => false) }));

vi.mock('@/lib/job-queue.js', () => ({
  createWorker: createWorkerMock,
  createQueue: vi.fn(() => ({
    add: vi.fn(),
    close: vi.fn(),
    on: vi.fn(),
    upsertJobScheduler: vi.fn()
  }))
}));

vi.mock('@/queues/content-extraction.queue.js', () => ({
  enqueueContentExtraction: enqueueContentExtractionMock,
  enqueueImportedLinkExtraction: enqueueImportedLinkExtractionMock
}));

vi.mock('@/repositories/import-sessions.repository.js', () => ({
  createDrizzleImportSessionsAdapter: vi.fn(() => importSessionsAdapterMock)
}));

vi.mock('@/repositories/links.repository.js', () => ({
  createDrizzleLinksAdapter: vi.fn(() => linksAdapterMock)
}));

vi.mock('@/services/browser.service.js', () => ({ browserService: browserServiceMock }));
vi.mock('@/services/content-extraction.service.js', () => ({
  contentExtractionService: contentExtractionServiceMock
}));
vi.mock('@/services/markdown.service.js', async () => ({
  ...(await vi.importActual<typeof import('@/services/markdown.service.js')>(
    '@/services/markdown.service.js'
  )),
  markdownService: markdownServiceMock
}));
vi.mock('@/services/storage.service.js', () => ({ storageService: storageServiceMock }));

const { contentExtractionService: actualContentExtractionService } = await vi.importActual<
  typeof import('@/services/content-extraction.service.js')
>('@/services/content-extraction.service.js');

await importWithEnv({ DEMO_MODE: 'false' }, async () => import('./content-extraction.worker.js'));

type TestLink = ReturnType<typeof makeLink>;

// Persists link rows between processor invocations so retries observe what earlier attempts wrote.
const linkStore = new Map<string, TestLink>();

function seedLink(overrides: Record<string, unknown> = {}): TestLink {
  const link = makeLink(overrides);
  linkStore.set(link.id, link);
  return link;
}

function storedLink(id = 'link-1'): TestLink {
  const link = linkStore.get(id);
  if (!link) throw new Error(`Expected stored link ${id}`);
  return link;
}

function sessionLinks(sessionId: string, userId: string): TestLink[] {
  return [...linkStore.values()].filter(
    (link) => link.importSessionId === sessionId && link.userId === userId
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(globalThis, 'setTimeout');

  linkStore.clear();
  seedLink();

  linksAdapterMock.findById.mockImplementation(async (id: string, userId: string) => {
    const link = linkStore.get(id);
    return link && link.userId === userId ? { ...link } : null;
  });
  linksAdapterMock.update.mockImplementation(
    async (id: string, userId: string, updates: Record<string, unknown>) => {
      const link = linkStore.get(id);
      if (!link || link.userId !== userId) return null;
      const updated = { ...link, ...updates };
      linkStore.set(id, updated);
      return updated;
    }
  );
  importSessionsAdapterMock.reconcileExtractionCounts.mockImplementation(
    async (sessionId: string, userId: string) => {
      const links = sessionLinks(sessionId, userId);
      return {
        pending: links.filter((link) => link.processingStatus === 'pending').length,
        processing: links.filter((link) => link.processingStatus === 'processing').length
      };
    }
  );
  importSessionsAdapterMock.findPendingLinksInSession.mockImplementation(
    async (sessionId: string, userId: string, limit = 1) =>
      sessionLinks(sessionId, userId)
        .filter((link) => link.processingStatus === 'pending')
        .slice(0, limit)
  );
  enqueueImportedLinkExtractionMock.mockResolvedValue({ id: 'next-job' });
  browserServiceMock.crawlPage.mockResolvedValue({
    html: '<article><img src="/body.png"></article>',
    isPaywalled: false
  });
  contentExtractionServiceMock.extractMetadata.mockResolvedValue({
    author: 'Author',
    favicon: 'favicon.ico',
    image: 'https://example.com/cover.png',
    publishedDate: '2026-01-01',
    title: 'Article Title'
  });
  contentExtractionServiceMock.extractReadableContent.mockResolvedValue({
    author: 'Readable Author',
    content: '<article><img src="/body.png"></article>',
    excerpt: 'Excerpt',
    textContent: 'Text content',
    title: 'Readable Title'
  });
  markdownServiceMock.convertToMarkdown.mockReturnValue('Markdown content');
  storageServiceMock.uploadImageFromUrl
    .mockResolvedValueOnce({ key: 'user-user-1/articles/cover.png', url: 'https://cdn/cover.png' })
    .mockResolvedValueOnce({ key: 'user-user-1/articles/body.png', url: 'https://cdn/body.png' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeLink(overrides: Record<string, unknown> = {}) {
  return {
    author: null,
    content: null,
    coverImage: null,
    createdAt: new Date().toISOString(),
    errorMessage: null,
    excerpt: null,
    favicon: null,
    highlights: [],
    id: 'link-1',
    importSessionId: null,
    isArchived: false,
    isFavorite: false,
    isPaywalled: false,
    isRead: false,
    lastReadAt: null,
    priority: 'none',
    processingStartedAt: null,
    processingStatus: 'pending',
    publishedAt: null,
    readingProgress: 0,
    readingTime: 1,
    tags: [],
    textContent: null,
    timeSpentReading: 0,
    title: 'Seed Title',
    updatedAt: new Date(),
    url: 'https://example.com/article',
    userId: 'user-1',
    ...overrides
  };
}

function job(
  dataOverrides: Partial<TestJobData> = {},
  options: { attempts?: number; attemptsMade?: number } = {}
): TestJob {
  const testJob: TestJob = {
    attemptsMade: options.attemptsMade ?? 0,
    data: {
      linkId: 'link-1',
      url: 'https://example.com/article',
      user: { id: 'user-1' },
      ...dataOverrides
    },
    id: 'job-1',
    opts: { attempts: options.attempts ?? 3 },
    updateData: vi.fn(async (data: TestJobData) => {
      testJob.data = data;
    }),
    updateProgress: vi.fn()
  };
  return testJob;
}

// Mirrors BullMQ 5.81.5: attemptsMade is incremented after the processor settles, and a failed job
// is retried only while attemptsMade + 1 < opts.attempts (Job.shouldRetryJob).
async function runAttempts(testJob: TestJob): Promise<{ status: string }> {
  for (;;) {
    try {
      return await contentExtractionJobHandler!(testJob);
    } catch (error) {
      if (testJob.attemptsMade + 1 >= (testJob.opts.attempts ?? 1)) throw error;
      testJob.attemptsMade++;
    }
  }
}

function processingStatuses(): Array<string | undefined> {
  return linksAdapterMock.update.mock.calls.map(
    ([, , updates]) => (updates as { processingStatus?: string }).processingStatus
  );
}

describe('content extraction worker behavior', () => {
  it('uploads article images under the current user and does not pause between images', async () => {
    expect(contentExtractionJobHandler).toBeDefined();

    const setTimeoutSpy = vi.mocked(globalThis.setTimeout);

    const result = await contentExtractionJobHandler!(job());

    expect(result).toMatchObject({ status: 'success', imagesProcessed: 1, imagesFailed: 0 });
    expect(linksAdapterMock.update).toHaveBeenCalledWith(
      'link-1',
      'user-1',
      expect.objectContaining({
        processingStatus: 'processing',
        processingStartedAt: expect.any(Date)
      })
    );
    expect(storageServiceMock.uploadImageFromUrl).toHaveBeenNthCalledWith(
      1,
      'https://example.com/cover.png',
      { userId: 'user-1' }
    );
    expect(storageServiceMock.uploadImageFromUrl).toHaveBeenNthCalledWith(
      2,
      'https://example.com/body.png',
      { userId: 'user-1' }
    );
    expect(markdownServiceMock.convertToMarkdown).toHaveBeenCalledWith(expect.any(String), {
      baseUrl: 'https://example.com/article',
      title: 'Readable Title'
    });
    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 500)).toBe(false);
  });

  it('does not upload images used only by Ghost bookmark cards', async () => {
    expect(contentExtractionJobHandler).toBeDefined();

    const readable = await actualContentExtractionService.extractReadableContent(
      `
        <!doctype html>
        <html>
          <head><title>Readable Title</title></head>
          <body>
            <article>
              <figure class="kg-card kg-bookmark-card">
                <a class="kg-bookmark-container" href="https://example.com/bookmark-target">
                  <div class="kg-bookmark-content">
                    <div class="kg-bookmark-title">Example bookmark</div>
                    <div class="kg-bookmark-description">Bookmark description.</div>
                  </div>
                  <div class="kg-bookmark-thumbnail">
                    <img src="/bookmark-icon.png" alt="" />
                    <img src="/bookmark-thumbnail.png" alt="" />
                  </div>
                </a>
              </figure>
              <img src="/body.png" alt="Article image" />
            </article>
          </body>
        </html>
      `,
      'https://example.com/article'
    );
    contentExtractionServiceMock.extractReadableContent.mockResolvedValueOnce(readable);
    storageServiceMock.uploadImageFromUrl.mockReset();
    storageServiceMock.uploadImageFromUrl.mockResolvedValue({
      key: 'user-user-1/articles/body.png',
      url: 'https://cdn/body.png'
    });

    const result = await contentExtractionJobHandler!(job());

    expect(result).toMatchObject({ status: 'success', imagesProcessed: 1, imagesFailed: 0 });
    expect(storageServiceMock.uploadImageFromUrl).toHaveBeenCalledTimes(2);
    expect(storageServiceMock.uploadImageFromUrl).toHaveBeenNthCalledWith(
      1,
      'https://example.com/cover.png',
      { userId: 'user-1' }
    );
    expect(storageServiceMock.uploadImageFromUrl).toHaveBeenNthCalledWith(
      2,
      'https://example.com/body.png',
      { userId: 'user-1' }
    );
    expect(storageServiceMock.uploadImageFromUrl).not.toHaveBeenCalledWith(
      'https://example.com/bookmark-icon.png',
      expect.anything()
    );
    expect(storageServiceMock.uploadImageFromUrl).not.toHaveBeenCalledWith(
      'https://example.com/bookmark-thumbnail.png',
      expect.anything()
    );
  });

  it('resumes stale processing jobs instead of skipping them', async () => {
    seedLink({
      processingStartedAt: new Date(Date.now() - 6 * 60 * 1000),
      processingStatus: 'processing'
    });

    expect(contentExtractionJobHandler).toBeDefined();

    const result = await contentExtractionJobHandler!(job());

    expect(result.status).toBe('success');
    expect(
      linksAdapterMock.update.mock.calls.map(
        ([, , updates]) => (updates as { processingStatus?: string }).processingStatus
      )
    ).toEqual(['pending', 'processing', 'completed']);
    expect(linksAdapterMock.update).toHaveBeenNthCalledWith(
      1,
      'link-1',
      'user-1',
      expect.objectContaining({ processingStartedAt: null, processingStatus: 'pending' })
    );
  });

  it('marks processing jobs as failed when the final attempt throws', async () => {
    contentExtractionServiceMock.extractMetadata.mockRejectedValueOnce(new Error('boom'));

    expect(contentExtractionJobHandler).toBeDefined();

    await expect(contentExtractionJobHandler!(job({}, { attemptsMade: 2 }))).rejects.toThrow(
      'boom'
    );
    expect(
      linksAdapterMock.update.mock.calls.map(
        ([, , updates]) => (updates as { processingStatus?: string }).processingStatus
      )
    ).toEqual(['processing', 'failed']);
    expect(linksAdapterMock.update).toHaveBeenNthCalledWith(
      1,
      'link-1',
      'user-1',
      expect.objectContaining({
        processingStartedAt: expect.any(Date),
        processingStatus: 'processing'
      })
    );
    expect(linksAdapterMock.update).toHaveBeenNthCalledWith(
      2,
      'link-1',
      'user-1',
      expect.objectContaining({ processingStartedAt: null, processingStatus: 'failed' })
    );
  });

  describe('retry lifecycle', () => {
    it('restores a retryable failure to pending, keeps existing content and succeeds on attempt 2', async () => {
      seedLink({ content: 'Previously saved content' });
      contentExtractionServiceMock.extractMetadata.mockRejectedValueOnce(new Error('transient'));
      const testJob = job();

      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow('transient');

      expect(storedLink()).toMatchObject({
        content: 'Previously saved content',
        processingStartedAt: null,
        processingStatus: 'pending'
      });

      testJob.attemptsMade = 1;
      const result = await contentExtractionJobHandler!(testJob);

      expect(result.status).toBe('success');
      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(2);
      expect(storedLink()).toMatchObject({
        content: 'Markdown content',
        processingStartedAt: null,
        processingStatus: 'completed'
      });
      expect(processingStatuses()).toEqual(['processing', 'pending', 'processing', 'completed']);
    });

    it('does not count or advance an import until the final attempt fails', async () => {
      seedLink({ importSessionId: 'session-1' });
      seedLink({ id: 'link-2', importSessionId: 'session-1', url: 'https://example.com/next' });
      contentExtractionServiceMock.extractMetadata.mockRejectedValue(new Error('down'));
      const testJob = job({ importSessionId: 'session-1' });

      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow('down');
      testJob.attemptsMade = 1;
      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow('down');

      expect(storedLink().processingStatus).toBe('pending');
      expect(importSessionsAdapterMock.reconcileExtractionCounts).not.toHaveBeenCalled();
      expect(enqueueImportedLinkExtractionMock).not.toHaveBeenCalled();

      testJob.attemptsMade = 2;
      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow('down');

      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(3);
      expect(storedLink()).toMatchObject({ processingStartedAt: null, processingStatus: 'failed' });
      expect(processingStatuses().filter((status) => status === 'failed')).toHaveLength(1);
      expect(importSessionsAdapterMock.reconcileExtractionCounts).toHaveBeenCalledTimes(1);
      expect(importSessionsAdapterMock.incrementExtractionCounts).not.toHaveBeenCalled();
      expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledTimes(1);
      expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledWith('process', {
        importSessionId: 'session-1',
        linkId: 'link-2',
        url: 'https://example.com/next',
        user: { id: 'user-1' }
      });
    });

    it('fails terminally on the first error when only one attempt is configured', async () => {
      contentExtractionServiceMock.extractMetadata.mockRejectedValueOnce(new Error('once'));

      await expect(runAttempts(job({}, { attempts: 1 }))).rejects.toThrow('once');

      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(1);
      expect(storedLink().processingStatus).toBe('failed');
    });

    it('keeps completed content when import follow-up fails and retries only the follow-up', async () => {
      seedLink({ importSessionId: 'session-1' });
      seedLink({ id: 'link-2', importSessionId: 'session-1', url: 'https://example.com/next' });
      importSessionsAdapterMock.reconcileExtractionCounts.mockRejectedValueOnce(
        new Error('counter write failed')
      );
      const testJob = job({ importSessionId: 'session-1' });

      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow('counter write failed');

      expect(storedLink()).toMatchObject({
        content: 'Markdown content',
        processingStatus: 'completed'
      });
      expect(enqueueImportedLinkExtractionMock).not.toHaveBeenCalled();

      testJob.attemptsMade = 1;
      const result = await contentExtractionJobHandler!(testJob);

      expect(result.status).toBe('skipped');
      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(1);
      expect(storedLink()).toMatchObject({
        content: 'Markdown content',
        processingStatus: 'completed'
      });
      expect(importSessionsAdapterMock.reconcileExtractionCounts).toHaveBeenCalledTimes(2);
      expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledTimes(1);
      expect(importSessionsAdapterMock.incrementExtractionCounts).not.toHaveBeenCalled();
    });

    it('keeps completed content when the enqueue of the next link fails', async () => {
      seedLink({ importSessionId: 'session-1' });
      seedLink({ id: 'link-2', importSessionId: 'session-1', url: 'https://example.com/next' });
      enqueueImportedLinkExtractionMock.mockRejectedValueOnce(new Error('redis down'));

      await expect(runAttempts(job({ importSessionId: 'session-1' }))).resolves.toMatchObject({
        status: 'skipped'
      });

      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(1);
      expect(storedLink()).toMatchObject({
        content: 'Markdown content',
        processingStatus: 'completed'
      });
      expect(enqueueImportedLinkExtractionMock).toHaveBeenCalledTimes(2);
    });

    it('recovers its own claim when restoring pending after a failure also failed', async () => {
      contentExtractionServiceMock.extractMetadata.mockRejectedValueOnce(new Error('transient'));
      linksAdapterMock.update.mockImplementationOnce(
        async (id: string, _userId: string, updates: Record<string, unknown>) => {
          linkStore.set(id, { ...storedLink(id), ...updates });
          return storedLink(id);
        }
      );
      linksAdapterMock.update.mockRejectedValueOnce(new Error('db unavailable'));
      const testJob = job();

      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow();
      expect(storedLink().processingStatus).toBe('processing');

      testJob.attemptsMade = 1;
      const result = await contentExtractionJobHandler!(testJob);

      expect(result.status).toBe('success');
      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(2);
      expect(storedLink().processingStatus).toBe('completed');
    });

    it('recovers its own claim when the claim write committed and then threw', async () => {
      linksAdapterMock.update.mockImplementationOnce(
        async (id: string, _userId: string, updates: Record<string, unknown>) => {
          linkStore.set(id, { ...storedLink(id), ...updates });
          throw new Error('connection reset after commit');
        }
      );
      const testJob = job();

      await expect(contentExtractionJobHandler!(testJob)).rejects.toThrow(
        'connection reset after commit'
      );
      expect(storedLink().processingStatus).toBe('processing');
      expect(storedLink().processingStartedAt).toEqual(new Date(testJob.data.claimedAt!));

      testJob.attemptsMade = 1;
      const result = await contentExtractionJobHandler!(testJob);

      expect(result.status).toBe('success');
      expect(browserServiceMock.crawlPage).toHaveBeenCalledTimes(1);
      expect(storedLink().processingStatus).toBe('completed');
    });

    it('records the claim time on the job before claiming the row with the same instant', async () => {
      const testJob = job();

      await contentExtractionJobHandler!(testJob);

      expect(testJob.updateData).toHaveBeenCalledTimes(1);
      const claimedAt = testJob.data.claimedAt;
      expect(claimedAt).toEqual(expect.any(String));
      expect(testJob.updateData.mock.invocationCallOrder[0]).toBeLessThan(
        linksAdapterMock.update.mock.invocationCallOrder[0]!
      );
      expect(linksAdapterMock.update).toHaveBeenNthCalledWith(1, 'link-1', 'user-1', {
        processingStartedAt: new Date(claimedAt!),
        processingStatus: 'processing'
      });
    });

    it('does not take over a recent processing claim that belongs to another job', async () => {
      seedLink({
        processingStartedAt: new Date(Date.now() - 1000),
        processingStatus: 'processing'
      });

      const result = await contentExtractionJobHandler!(
        job({ claimedAt: new Date(Date.now() - 2000).toISOString() }, { attemptsMade: 1 })
      );

      expect(result.status).toBe('skipped');
      expect(browserServiceMock.crawlPage).not.toHaveBeenCalled();
      expect(linksAdapterMock.update).not.toHaveBeenCalled();
      expect(storedLink().processingStatus).toBe('processing');
    });

    it('does not take over a recent processing claim when the job carries no claim time', async () => {
      seedLink({
        processingStartedAt: new Date(Date.now() - 1000),
        processingStatus: 'processing'
      });

      const result = await contentExtractionJobHandler!(job({}, { attemptsMade: 1 }));

      expect(result.status).toBe('skipped');
      expect(browserServiceMock.crawlPage).not.toHaveBeenCalled();
      expect(linksAdapterMock.update).not.toHaveBeenCalled();
    });

    it('completes import extraction only when no session link is pending or processing', async () => {
      seedLink({ importSessionId: 'session-1' });
      seedLink({
        id: 'link-2',
        importSessionId: 'session-1',
        processingStartedAt: new Date(),
        processingStatus: 'processing'
      });

      await contentExtractionJobHandler!(job({ importSessionId: 'session-1' }));

      expect(enqueueImportedLinkExtractionMock).not.toHaveBeenCalled();
      expect(importSessionsAdapterMock.updateExtractionStatus).not.toHaveBeenCalled();

      linkStore.set('link-2', { ...storedLink('link-2'), processingStatus: 'completed' });
      seedLink({ id: 'link-3', importSessionId: 'session-1', processingStatus: 'completed' });
      linkStore.set('link-1', { ...storedLink('link-1'), processingStatus: 'pending' });

      await contentExtractionJobHandler!(job({ importSessionId: 'session-1' }));

      expect(importSessionsAdapterMock.updateExtractionStatus).toHaveBeenCalledWith(
        'session-1',
        'user-1',
        { extractionStatus: 'completed' }
      );
    });
  });
});
