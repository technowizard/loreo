import { sign } from 'hono/jwt';
import { describe, expect, it } from 'vitest';

import { createInMemoryRepos } from '@/tests/in-memory/index.js';

import { createRouter, createTestApp } from '@/lib/create-app.js';
import { env } from '@/lib/env-config.js';
import { generateToken } from '@/lib/jwt.js';
import { HttpStatus } from '@/lib/response.js';

import { currentUser } from './current-user.js';

function buildApp() {
  const repos = createInMemoryRepos();
  const router = createRouter();
  router.get('/protected', currentUser, (c) => c.json({ user: c.get('user') }));
  const app = createTestApp(router, (testApp) => {
    testApp.use('*', async (c, next) => {
      c.set('repos', repos);
      return next();
    });
  });

  return { app, repos };
}

async function createUser(repos: ReturnType<typeof createInMemoryRepos>, email: string) {
  return repos.auth.create({ email, passwordHash: 'original-hash', name: 'Session User' });
}

function requestWithToken(app: ReturnType<typeof buildApp>['app'], token: string) {
  return app.request('/protected', { headers: { Cookie: `token=${token}` } });
}

function signRawPayload(payload: Record<string, unknown>) {
  return sign({ exp: Math.floor(Date.now() / 1000) + 60, ...payload }, env.JWT_SECRET);
}

describe('currentUser session versions', () => {
  it('accepts a token whose version matches the stored version without exposing it', async () => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'match@example.com');

    const response = await requestWithToken(app, await generateToken(user.id, user.email, 0));
    const body = await response.json();

    expect(response.status).toBe(HttpStatus.OK);
    expect(body.user).toMatchObject({ id: user.id, email: user.email });
    expect(body.user).not.toHaveProperty('sessionVersion');
    expect(body.user).not.toHaveProperty('passwordHash');
  });

  it('accepts a legacy token without a version while the stored version is 0', async () => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'legacy@example.com');
    const legacyToken = await signRawPayload({ sub: user.id, email: user.email });

    const response = await requestWithToken(app, legacyToken);

    expect(response.status).toBe(HttpStatus.OK);
  });

  it('rejects legacy and older versioned tokens after a password update', async () => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'revoked@example.com');
    const legacyToken = await signRawPayload({ sub: user.id, email: user.email });
    const oldToken = await generateToken(user.id, user.email, 0);

    const updated = await repos.auth.updatePassword(user.id, 'replacement-hash');
    expect(updated?.sessionVersion).toBe(1);

    expect((await requestWithToken(app, legacyToken)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await requestWithToken(app, oldToken)).status).toBe(HttpStatus.UNAUTHORIZED);

    const freshToken = await generateToken(user.id, user.email, updated?.sessionVersion ?? -1);
    expect((await requestWithToken(app, freshToken)).status).toBe(HttpStatus.OK);
  });

  it('rejects a token that claims a newer version than the stored one', async () => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'future@example.com');

    const response = await requestWithToken(app, await generateToken(user.id, user.email, 1));

    expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
  });

  it('keeps other users signed in when one user changes their password', async () => {
    const { app, repos } = buildApp();
    const changing = await createUser(repos, 'changing@example.com');
    const bystander = await createUser(repos, 'bystander@example.com');
    const bystanderToken = await generateToken(bystander.id, bystander.email, 0);

    await repos.auth.updatePassword(changing.id, 'replacement-hash');

    expect((await requestWithToken(app, bystanderToken)).status).toBe(HttpStatus.OK);
  });

  it('produces distinct monotonic versions for repeated password updates', async () => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'repeat@example.com');

    const first = await repos.auth.updatePassword(user.id, 'hash-1');
    const second = await repos.auth.updatePassword(user.id, 'hash-2');

    expect(first?.sessionVersion).toBe(1);
    expect(second?.sessionVersion).toBe(2);
    expect((await requestWithToken(app, await generateToken(user.id, user.email, 1))).status).toBe(
      HttpStatus.UNAUTHORIZED
    );
    expect((await requestWithToken(app, await generateToken(user.id, user.email, 2))).status).toBe(
      HttpStatus.OK
    );
  });

  it.each([
    ['a negative version', -1],
    ['a fractional version', 0.5],
    ['a string version', '0'],
    ['a null version', null]
  ])('rejects a token with %s', async (_label, sessionVersion) => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'malformed@example.com');
    const token = await signRawPayload({ sub: user.id, email: user.email, sessionVersion });

    const response = await requestWithToken(app, token);

    expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
  });

  it('rejects a token without a subject', async () => {
    const { app } = buildApp();
    const token = await signRawPayload({ email: 'nobody@example.com', sessionVersion: 0 });

    const response = await requestWithToken(app, token);

    expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
  });

  it('rejects a token for a soft-deleted user', async () => {
    const { app, repos } = buildApp();
    const user = await createUser(repos, 'deleted@example.com');
    const token = await generateToken(user.id, user.email, 0);
    await repos.auth.updateDeletedAt(user.id, new Date().toISOString());

    const response = await requestWithToken(app, token);

    expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
  });

  it('rejects a token for an unknown user', async () => {
    const { app } = buildApp();
    const token = await generateToken('00000000-0000-0000-0000-00000000dead', 'x@example.com', 0);

    const response = await requestWithToken(app, token);

    expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
  });
});
