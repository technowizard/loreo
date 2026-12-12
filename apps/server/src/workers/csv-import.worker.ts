import { promises as fs } from 'node:fs';

import type { Job, JobProgress } from 'bullmq';

import { enqueueImportedLinkExtraction } from '@/queues/content-extraction.queue.js';
import type { CsvImportJobData } from '@/queues/csv-import.queue.js';

import { db } from '@/db/index.js';

import { parseLine, parseTags } from '@/lib/csv-parser.js';
import { isDemoMode } from '@/lib/demo-mode.js';
import { createWorker } from '@/lib/job-queue.js';
import { logger } from '@/lib/logger.js';
import { isValidUrl } from '@/lib/url-validator.js';

import { createDrizzleImportSessionsAdapter } from '@/repositories/import-sessions.repository.js';
import { createDrizzleLinksAdapter } from '@/repositories/links.repository.js';
import { createDrizzleTagsAdapter } from '@/repositories/tags.repository.js';

import type { Tag } from '@/types/tags.js';

const links = createDrizzleLinksAdapter(db);
const importSessions = createDrizzleImportSessionsAdapter(db);
const tags = createDrizzleTagsAdapter(db);

const workerName = 'csv-import-worker';

async function readCsvFile(
  filePath: string
): Promise<{ headerColumns: string[]; dataLines: string[] }> {
  const content = await fs.readFile(filePath, 'utf8');
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return { headerColumns: [], dataLines: [] };
  }

  const headerColumns = parseLine(lines[0] as string).map((col) => col.toLowerCase().trim());

  const hasHeader = headerColumns.some(
    (col) => col === 'url' || col === 'href' || col === 'link' || col === 'title' || col === 'name'
  );

  const dataLines = hasHeader ? lines.slice(1) : lines;

  return { headerColumns, dataLines };
}

// BullMQ increments attemptsMade only after the processor settles, so the attempt running now is
// the last one when attemptsMade + 1 reaches the configured attempts (see Job.shouldRetryJob).
function isFinalAttempt(job: Job<CsvImportJobData>): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

// The source file is needed by every retry, so it is removed only after success or final failure.
// A failed removal is a cleanup problem to log, never a reason to replay the import.
async function removeSourceFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
    logger.info(`[${workerName}] Deleted CSV file: ${filePath}`);
  } catch (deleteError) {
    logger.warn(`[${workerName}] Failed to delete CSV file: ${deleteError}`);
  }
}

async function csvImportJob(job: Job<CsvImportJobData>): Promise<{
  importedCount: number;
  skippedCount: number;
  failedCount: number;
  status: string;
}> {
  if (isDemoMode()) {
    logger.info(`[${workerName}] Skipping CSV import job ${job.id} in demo mode`);

    return {
      importedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      status: 'skipped'
    };
  }

  const { importSessionId, userId, filePath, fieldMapping, tagName } = job.data;

  logger.info(`[${workerName}] Starting CSV import job ${job.id} for session ${importSessionId}`);

  try {
    await importSessions.updateStatus(importSessionId, userId, {
      status: 'processing',
      startedAt: new Date()
    });

    const existingGroup = await tags.findGroupByName(tagName, userId);
    const groupId =
      existingGroup?.id ??
      (
        await tags.createGroup({
          name: tagName,
          description: 'Tags imported from CSV',
          color: '#6B7280',
          userId
        })
      ).id;

    if (!groupId) {
      throw new Error(`Group ${tagName} has no ID`);
    }

    logger.info(`[${workerName}] Using tag group: ${tagName}`);

    // Every attempt replays the whole file. Links this session created in an earlier attempt are
    // resumed rather than skipped as pre-existing or created a second time.
    const sessionLinkIds = new Map<string, string>();
    for (const link of await importSessions.findSessionLinkUrls(importSessionId, userId)) {
      sessionLinkIds.set(link.url.toLowerCase(), link.id);
    }

    const outsideUrls = new Set(
      (await links.findAllUrls(userId))
        .map((url) => url.toLowerCase())
        .filter((url) => !sessionLinkIds.has(url))
    );
    // URLs imported earlier in this file, so repeated occurrences stay duplicate skips
    const importedUrls = new Set<string>();

    const allExistingTags = await tags.findTagsByUserId(userId);
    const tagLookupMap = new Map<string, Omit<Tag, 'userId'>>();
    for (const tag of allExistingTags) {
      const key = `${tag.groupId}:${tag.name.toLowerCase()}`;
      tagLookupMap.set(key, tag);
    }

    async function findOrCreateTag(tagName: string): Promise<Omit<Tag, 'userId'>> {
      const lookupKey = `${groupId}:${tagName.toLowerCase()}`;
      const existingTag = tagLookupMap.get(lookupKey);
      if (existingTag) {
        return existingTag;
      }

      const newTag = await tags.createTag({ name: tagName, groupId, userId });
      tagLookupMap.set(lookupKey, newTag);
      return newTag;
    }

    const { headerColumns, dataLines } = await readCsvFile(filePath);
    const totalRows = dataLines.length;

    const session = await importSessions.findByIdOrThrow(importSessionId, userId);

    if (session.totalRows !== totalRows) {
      await importSessions.updateStatus(importSessionId, userId, {
        status: 'processing'
      });
    }

    // counts are recomputed by each attempt and written as absolute values
    let importedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    const publishCounts = () =>
      importSessions.setRowCounts(importSessionId, userId, {
        failed: failedCount,
        imported: importedCount,
        skipped: skippedCount
      });

    const batchSize = 20;
    for (let i = 0; i < dataLines.length; i += batchSize) {
      const batch = dataLines.slice(i, i + batchSize);
      const progress = Math.round(((i + batch.length) / totalRows) * 100);

      await job.updateProgress(progress);

      for (const line of batch) {
        try {
          const columns = parseLine(line);

          const urlIndex = headerColumns.indexOf(fieldMapping.url?.toLowerCase() || 'url');
          const titleIndex = headerColumns.indexOf(fieldMapping.title?.toLowerCase() || 'title');
          const tagsIndex = headerColumns.indexOf(fieldMapping.tags?.toLowerCase() || 'tags');
          const timeAddedIndex = headerColumns.indexOf(
            fieldMapping.timeAdded?.toLowerCase() || 'time_added'
          );

          const url = urlIndex >= 0 ? columns[urlIndex] : columns[0] || '';
          const title = titleIndex >= 0 ? columns[titleIndex] : columns[1] || url || '';
          const tagsValue = tagsIndex >= 0 ? (columns[tagsIndex] ?? '') : '';
          const timeAddedValue = timeAddedIndex >= 0 ? Number(columns[timeAddedIndex]) : new Date();

          if (!url || !(await isValidUrl(url))) {
            failedCount++;
            continue;
          }

          const urlKey = url.toLowerCase();

          if (importedUrls.has(urlKey) || outsideUrls.has(urlKey)) {
            skippedCount++;
            logger.debug(`[${workerName}] Skipping duplicate URL: ${url}`);
            continue;
          }

          const resumedLinkId = sessionLinkIds.get(urlKey);
          const newLink = resumedLinkId
            ? { id: resumedLinkId }
            : await links.create({
                author: null,
                content: null,
                createdAt: timeAddedValue
                  ? new Date(timeAddedValue).toISOString()
                  : new Date().toISOString(),
                excerpt: null,
                isArchived: false,
                isFavorite: false,
                isPaywalled: false,
                isRead: false,
                lastReadAt: null,
                priority: 'none',
                processingStatus: 'pending',
                publishedAt: null,
                readingProgress: 0,
                readingTime: 0,
                textContent: null,
                timeSpentReading: 0,
                title: title || url,
                url,
                userId,
                importSessionId
              });

          if (newLink?.id) {
            const tagNames = parseTags(tagsValue);
            const tagIds: string[] = [];
            for (const tagName of tagNames) {
              const tag = await findOrCreateTag(tagName);
              tagIds.push(tag.id);
            }
            if (tagIds.length > 0) {
              await tags.addTagsToLink(newLink.id, tagIds, userId);
              logger.debug(
                `[${workerName}] Added ${tagIds.length} tags to link ${
                  newLink.id
                }: ${tagNames.join(', ')}`
              );
            }
          }

          if (newLink) {
            importedCount++;
            importedUrls.add(urlKey);
          } else {
            failedCount++;
          }
        } catch (rowError) {
          failedCount++;
          logger.error(`[${workerName}] Error processing row: ${rowError}`);
        }
      }

      await publishCounts();

      if (i + batchSize < dataLines.length) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }

    await publishCounts();

    await importSessions.updateStatus(importSessionId, userId, {
      status: 'completed',
      completedAt: new Date()
    });

    const [firstLink] = await importSessions.findPendingLinksInSession(importSessionId, userId, 1);

    if (firstLink) {
      await importSessions.updateExtractionStatus(importSessionId, userId, {
        extractionStatus: 'in_progress'
      });

      // deduplicated per session/link, so a replayed attempt cannot queue the same link twice
      await enqueueImportedLinkExtraction(
        'process-imported-link',
        {
          linkId: firstLink.id,
          url: firstLink.url,
          user: { id: userId },
          importSessionId
        },
        { priority: 20 }
      );

      logger.info(`[${workerName}] Enqueued first link ${firstLink.id} for content extraction`);
    } else {
      // a replay can find extraction already under way or done; derive counters from link states
      const reconciliation = await importSessions.reconcileExtractionCounts(
        importSessionId,
        userId
      );

      if (reconciliation && reconciliation.processing === 0) {
        await importSessions.updateExtractionStatus(importSessionId, userId, {
          extractionStatus: 'completed',
          extractionProgress: 100
        });
      }
    }

    await removeSourceFile(filePath);

    logger.info(
      `[${workerName}] CSV import job ${job.id} completed. Imported: ${importedCount}, Skipped: ${skippedCount}, Failed: ${failedCount}`
    );

    return {
      importedCount,
      skippedCount,
      failedCount,
      status: 'completed'
    };
  } catch (error) {
    const finalAttempt = isFinalAttempt(job);

    logger.error(
      `[${workerName}] CSV import job ${job.id} failed (attempt ${job.attemptsMade + 1} of ${job.opts.attempts ?? 1}): ${error}`
    );

    if (finalAttempt) {
      try {
        await importSessions.updateStatus(importSessionId, userId, {
          status: 'failed',
          errorMessage: error instanceof Error ? error.message : 'Unknown error',
          completedAt: new Date()
        });
      } catch (updateError) {
        logger.error(`[${workerName}] Failed to update session status: ${updateError}`);
      }

      await removeSourceFile(filePath);
    }

    throw error;
  }
}

const csvImportWorker = createWorker('csv-import', csvImportJob, {
  name: workerName,
  concurrency: 1,
  limiter: {
    duration: 3000,
    max: 20
  }
});

csvImportWorker.on('completed', (job: Job<CsvImportJobData>, result) => {
  logger.info(`CSV import job ${job.id} completed. Result: ${JSON.stringify(result)}`);
});

csvImportWorker.on('failed', (job: Job<CsvImportJobData> | undefined, error) => {
  logger.error(`CSV import job ${job?.id} failed: ${error.message}`);
});

csvImportWorker.on('progress', (job: Job<CsvImportJobData>, progress: JobProgress) => {
  logger.info(`[${workerName}] Job ${job.id} progress: ${progress}`);
});

csvImportWorker.on('error', (error: Error) => {
  logger.error(`[${workerName}] Error in CSV import worker: ${JSON.stringify(error)}`);
});

if (!isDemoMode()) {
  logger.info(
    `[${workerName}] CSV import worker started and listening for jobs on 'csv-import' queue.`
  );
}

export default csvImportWorker;
