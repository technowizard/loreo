import { describe, expect, it } from 'vitest';

import { db } from '@/db/index.js';

import { passwordManager } from '@/lib/password-manager.js';

import { createDrizzleAuthAdapter } from './auth.repository.js';

describe('createWithInitialRole', () => {
  it('assigns only one admin when first-user registrations race', async () => {
    const auth = createDrizzleAuthAdapter(db);
    const passwordHash = await passwordManager.hash('password123');

    const [first, second] = await Promise.all([
      auth.createWithInitialRole({
        email: 'race-a@example.com',
        passwordHash,
        name: 'Race A',
        settings: {}
      }),
      auth.createWithInitialRole({
        email: 'race-b@example.com',
        passwordHash,
        name: 'Race B',
        settings: {}
      })
    ]);

    expect([first.role, second.role].sort()).toEqual(['admin', 'user']);
    await expect(auth.countActiveAdmins()).resolves.toBe(1);
    await expect(auth.countUsers()).resolves.toBe(2);
  });
});

describe('session versions', () => {
  async function createUser(email: string) {
    const auth = createDrizzleAuthAdapter(db);
    const passwordHash = await passwordManager.hash('password123');
    const user = await auth.create({ email, passwordHash, name: 'Session User', settings: {} });

    return { auth, user };
  }

  it('starts new users at session version 0 without exposing it on user projections', async () => {
    const { auth, user } = await createUser('session-default@example.com');

    const session = await auth.findActiveSessionById(user.id);
    const found = await auth.findById(user.id);

    expect(session?.sessionVersion).toBe(0);
    expect(session?.user).toMatchObject({ id: user.id, email: user.email });
    expect(session?.user).not.toHaveProperty('passwordHash');
    expect(session?.user).not.toHaveProperty('sessionVersion');
    expect(found).not.toHaveProperty('sessionVersion');
    expect(user).not.toHaveProperty('sessionVersion');
  });

  it('replaces the hash and increments the version in one update', async () => {
    const { auth, user } = await createUser('session-update@example.com');
    const replacementHash = await passwordManager.hash('replacement-password');

    const updated = await auth.updatePassword(user.id, replacementHash);
    const credentials = await auth.findByIdWithCredentials(user.id);

    expect(updated?.sessionVersion).toBe(1);
    expect(updated?.user).toMatchObject({ id: user.id, email: user.email });
    expect(updated?.user).not.toHaveProperty('passwordHash');
    expect(updated?.user).not.toHaveProperty('sessionVersion');
    expect(credentials?.passwordHash).toBe(replacementHash);
    await expect(auth.findActiveSessionById(user.id)).resolves.toMatchObject({
      sessionVersion: 1
    });
  });

  it('gives concurrent password updates distinct monotonic versions', async () => {
    const { auth, user } = await createUser('session-race@example.com');

    const results = await Promise.all([
      auth.updatePassword(user.id, 'hash-a'),
      auth.updatePassword(user.id, 'hash-b')
    ]);

    expect(results.map((result) => result?.sessionVersion).sort()).toEqual([1, 2]);
    await expect(auth.findActiveSessionById(user.id)).resolves.toMatchObject({
      sessionVersion: 2
    });
  });

  it('returns null when updating the password of an unknown user', async () => {
    const auth = createDrizzleAuthAdapter(db);

    await expect(
      auth.updatePassword('00000000-0000-0000-0000-00000000dead', 'hash')
    ).resolves.toBeNull();
  });

  it('does not return a session for soft-deleted or unknown users', async () => {
    const { auth, user } = await createUser('session-deleted@example.com');
    await auth.updateDeletedAt(user.id, new Date().toISOString());

    await expect(auth.findActiveSessionById(user.id)).resolves.toBeNull();
    await expect(
      auth.findActiveSessionById('00000000-0000-0000-0000-00000000dead')
    ).resolves.toBeNull();
  });
});
