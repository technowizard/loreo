import type { Job, JobsOptions } from 'bullmq';

import { createQueue } from '@/lib/job-queue.js';
import { logger } from '@/lib/logger.js';

import type { UserIdentity } from '@/types/auth.js';

export interface ContentExtractionJobData {
  linkId: string;
  url: string;
  user: UserIdentity;
  importSessionId?: string; // optional reference to import session for sequential processing
  // ISO time the worker wrote to links.processingStartedAt when it claimed the link. A retry uses it
  // to tell its own committed claim apart from another job's.
  claimedAt?: string;
}

export type ImportedLinkExtractionJobData = Omit<ContentExtractionJobData, 'claimedAt'> & {
  importSessionId: string;
};

const enqueueContentExtraction = createQueue('content-extraction');

enqueueContentExtraction.on('waiting', (job: Job<ContentExtractionJobData>) => {
  logger.info(`[Queue] Content extraction job ${job.id} is waiting`);
});

enqueueContentExtraction.on('error', (error: Error) => {
  logger.error(`[Queue] Content extraction queue error: ${JSON.stringify(error)}`);
});

// Lifecycle deduplication (no ttl) holds while the job for this session/link is waiting, delayed or
// active, so a replayed import follow-up cannot queue the same link twice.
export async function enqueueImportedLinkExtraction(
  name: string,
  data: ImportedLinkExtractionJobData,
  options: Pick<JobsOptions, 'priority'> = {}
): Promise<Job<ContentExtractionJobData>> {
  return enqueueContentExtraction.add(name, data, {
    ...options,
    deduplication: { id: `${data.importSessionId}:${data.linkId}` }
  });
}

export { enqueueContentExtraction };
