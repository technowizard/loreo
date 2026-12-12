import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { db } from '@/db/index.js';
import { importSessionsTable, linksTable, usersTable } from '@/db/schemas/index.js';

import { createDrizzleImportSessionsAdapter } from './import-sessions.repository.js';

const USER_A_ID = '10000000-0000-0000-0000-000000000041';
const USER_B_ID = '10000000-0000-0000-0000-000000000042';

type ProcessingStatus = 'pending' | 'processing' | 'completed' | 'failed';

async function seedUser(id: string, email: string) {
  await db.insert(usersTable).values({
    id,
    email,
    passwordHash: 'hashed-password',
    name: email,
    settings: {}
  });
}

async function seedSession(userId: string, overrides: { importedCount?: number } = {}) {
  const [session] = await db
    .insert(importSessionsTable)
    .values({ filename: 'import.csv', totalRows: 10, userId, ...overrides })
    .returning({ id: importSessionsTable.id });

  if (!session) throw new Error('Expected import session fixture');
  return session.id;
}

async function seedLinks(
  userId: string,
  importSessionId: string | null,
  statuses: ProcessingStatus[],
  urlPrefix: string
) {
  if (statuses.length === 0) return;

  await db.insert(linksTable).values(
    statuses.map((processingStatus, index) => ({
      importSessionId,
      processingStatus,
      readingTime: 1,
      title: `${urlPrefix} ${index}`,
      url: `https://example.com/${urlPrefix}/${index}`,
      userId
    }))
  );
}

async function readSession(id: string) {
  const [row] = await db
    .select({
      extractionCompleted: importSessionsTable.extractionCompleted,
      extractionFailed: importSessionsTable.extractionFailed,
      extractionProgress: importSessionsTable.extractionProgress
    })
    .from(importSessionsTable)
    .where(eq(importSessionsTable.id, id));

  return row;
}

describe('import sessions repository: extraction reconciliation', () => {
  it('derives counters from this session and user links only, and is idempotent', async () => {
    await seedUser(USER_A_ID, 'import-a@example.com');
    await seedUser(USER_B_ID, 'import-b@example.com');
    const importSessions = createDrizzleImportSessionsAdapter(db);

    const sessionId = await seedSession(USER_A_ID, { importedCount: 4 });
    const otherSessionId = await seedSession(USER_A_ID, { importedCount: 2 });
    const otherUserSessionId = await seedSession(USER_B_ID, { importedCount: 1 });

    await seedLinks(USER_A_ID, sessionId, ['completed', 'failed', 'pending', 'processing'], 'own');
    await seedLinks(USER_A_ID, otherSessionId, ['completed', 'completed'], 'other-session');
    await seedLinks(USER_A_ID, null, ['completed'], 'manual');
    await seedLinks(USER_B_ID, otherUserSessionId, ['failed'], 'other-user');

    const expected = { completed: 1, failed: 1, pending: 1, processing: 1 };

    await expect(importSessions.reconcileExtractionCounts(sessionId, USER_A_ID)).resolves.toEqual(
      expected
    );
    await expect(importSessions.reconcileExtractionCounts(sessionId, USER_A_ID)).resolves.toEqual(
      expected
    );

    await expect(readSession(sessionId)).resolves.toEqual({
      extractionCompleted: 1,
      extractionFailed: 1,
      extractionProgress: 50
    });
    await expect(readSession(otherSessionId)).resolves.toEqual({
      extractionCompleted: 0,
      extractionFailed: 0,
      extractionProgress: 0
    });
  });

  it('repairs counters that an earlier additive write inflated', async () => {
    await seedUser(USER_A_ID, 'import-a@example.com');
    const importSessions = createDrizzleImportSessionsAdapter(db);
    const sessionId = await seedSession(USER_A_ID, { importedCount: 2 });
    await seedLinks(USER_A_ID, sessionId, ['completed', 'completed'], 'inflated');

    await importSessions.incrementExtractionCounts(sessionId, USER_A_ID, { completed: 5 });
    await importSessions.reconcileExtractionCounts(sessionId, USER_A_ID);

    await expect(readSession(sessionId)).resolves.toEqual({
      extractionCompleted: 2,
      extractionFailed: 0,
      extractionProgress: 100
    });
  });

  it('does not reconcile another user session', async () => {
    await seedUser(USER_A_ID, 'import-a@example.com');
    await seedUser(USER_B_ID, 'import-b@example.com');
    const importSessions = createDrizzleImportSessionsAdapter(db);
    const sessionId = await seedSession(USER_A_ID, { importedCount: 1 });
    await seedLinks(USER_A_ID, sessionId, ['completed'], 'owned');

    await expect(
      importSessions.reconcileExtractionCounts(sessionId, USER_B_ID)
    ).resolves.toBeNull();
    await expect(readSession(sessionId)).resolves.toEqual({
      extractionCompleted: 0,
      extractionFailed: 0,
      extractionProgress: 0
    });
  });
});

describe('import sessions repository: replay lookups and absolute row counts', () => {
  it('finds only the links this session created for this user', async () => {
    await seedUser(USER_A_ID, 'import-a@example.com');
    await seedUser(USER_B_ID, 'import-b@example.com');
    const importSessions = createDrizzleImportSessionsAdapter(db);
    const sessionId = await seedSession(USER_A_ID);
    const otherSessionId = await seedSession(USER_A_ID);

    await seedLinks(USER_A_ID, sessionId, ['pending', 'completed'], 'replay');
    await seedLinks(USER_A_ID, otherSessionId, ['pending'], 'replay-other');
    await seedLinks(USER_A_ID, null, ['completed'], 'replay-manual');

    const found = await importSessions.findSessionLinkUrls(sessionId, USER_A_ID);

    expect(found.map((link) => link.url).sort()).toEqual([
      'https://example.com/replay/0',
      'https://example.com/replay/1'
    ]);
    expect(found.every((link) => typeof link.id === 'string')).toBe(true);
    await expect(importSessions.findSessionLinkUrls(sessionId, USER_B_ID)).resolves.toEqual([]);
  });

  it('replaces row counts instead of adding to them, scoped to the owner', async () => {
    await seedUser(USER_A_ID, 'import-a@example.com');
    await seedUser(USER_B_ID, 'import-b@example.com');
    const importSessions = createDrizzleImportSessionsAdapter(db);
    const sessionId = await seedSession(USER_A_ID);

    await importSessions.setRowCounts(sessionId, USER_A_ID, { failed: 1, imported: 3, skipped: 2 });
    const replayed = await importSessions.setRowCounts(sessionId, USER_A_ID, {
      failed: 1,
      imported: 3,
      skipped: 2
    });

    expect(replayed).toMatchObject({ failedCount: 1, importedCount: 3, skippedCount: 2 });
    await expect(
      importSessions.setRowCounts(sessionId, USER_B_ID, { failed: 9, imported: 9, skipped: 9 })
    ).resolves.toBeNull();
    await expect(importSessions.findById(sessionId, USER_A_ID)).resolves.toMatchObject({
      failedCount: 1,
      importedCount: 3,
      skippedCount: 2
    });
  });
});
