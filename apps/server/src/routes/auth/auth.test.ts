import { sign } from 'hono/jwt';
import { testClient } from 'hono/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryRepos } from '@/tests/in-memory/index.js';

import { createTestApp } from '@/lib/create-app.js';
import { env } from '@/lib/env-config.js';
import { HttpStatus } from '@/lib/response.js';

import router from './auth.index.js';

const mockRateLimitState = {
  registerStatus: 0,
  loginStatus: 0
};

vi.mock('@/middlewares/rate-limit', () => ({
  authRegisterRateLimit: async (_c: unknown, next: () => Promise<void>) => {
    if (mockRateLimitState.registerStatus)
      return new Response(null, { status: mockRateLimitState.registerStatus });
    return next();
  },
  authLoginRateLimit: async (_c: unknown, next: () => Promise<void>) => {
    if (mockRateLimitState.loginStatus)
      return new Response(null, { status: mockRateLimitState.loginStatus });
    return next();
  },
  createLinkRateLimit: async (_c: unknown, next: () => Promise<void>) => next(),
  importUploadRateLimit: async (_c: unknown, next: () => Promise<void>) => next(),
  importPreviewRateLimit: async (_c: unknown, next: () => Promise<void>) => next(),
  importExecuteRateLimit: async (_c: unknown, next: () => Promise<void>) => next()
}));

const TEST_EMAIL = 'auth-test@example.com';
const TEST_PASSWORD = 'password123';

function extractTokenCookie(response: Response): string {
  const setCookie = response.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/token=([^;]+)/);
  return match?.[1] ?? '';
}

function buildClient() {
  const repos = createInMemoryRepos();
  const client = testClient(
    createTestApp(router, (app) => {
      app.use('*', async (c, next) => {
        c.set('repos', repos);
        return next();
      });
    })
  );

  return { client, repos };
}

let client: ReturnType<typeof buildClient>['client'];
let repos: ReturnType<typeof buildClient>['repos'];

beforeEach(() => {
  ({ client, repos } = buildClient());
});

describe('auth routes', () => {
  describe('POST /api/auth/register', () => {
    it('invokes the register rate limiter', async () => {
      mockRateLimitState.registerStatus = 429;

      const response = await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });

      expect(response.status).toBe(429);
      mockRateLimitState.registerStatus = 0;
    });

    it('validates email format', async () => {
      const response = await client.auth.register.$post({
        json: {
          email: 'not-an-email',
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });
      expect(response.status).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it('validates password min length (8 chars)', async () => {
      const response = await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: 'short',
          confirmPassword: 'short'
        }
      });
      expect(response.status).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it('validates passwords match', async () => {
      const response = await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: 'different'
        }
      });
      expect(response.status).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it('creates a user and sets auth cookie', async () => {
      const response = await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });
      expect(response.status).toBe(HttpStatus.CREATED);
      if (response.status === HttpStatus.CREATED) {
        const json = await response.json();
        expect(json.result.email).toBe(TEST_EMAIL);
        expect(json.result.role).toBe('admin');
        expect(json.status).toBe(HttpStatus.CREATED);
        expect(extractTokenCookie(response)).not.toBe('');
      }
    });

    it('returns 400 for duplicate email', async () => {
      await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });
      const response = await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });
      expect(response.status).toBe(HttpStatus.BAD_REQUEST);
      if (response.status === HttpStatus.BAD_REQUEST) {
        const json = await response.json();
        expect(json.message).toBe('User already exists');
      }
    });
  });

  describe('POST /api/auth/login', () => {
    beforeEach(async () => {
      await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });
    });

    it('invokes the login rate limiter', async () => {
      mockRateLimitState.loginStatus = 429;

      const response = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD }
      });

      expect(response.status).toBe(429);
      mockRateLimitState.loginStatus = 0;
    });

    it('returns 401 for wrong password', async () => {
      const response = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: 'wrongpassword' }
      });
      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      if (response.status === HttpStatus.UNAUTHORIZED) {
        const json = await response.json();
        expect(json.message).toBe('Invalid email or password');
      }
    });

    it('returns 401 for unknown email', async () => {
      const response = await client.auth.login.$post({
        json: { email: 'nobody@example.com', password: TEST_PASSWORD }
      });
      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('logs in and returns user with auth cookie', async () => {
      const response = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD }
      });
      expect(response.status).toBe(HttpStatus.OK);
      if (response.status === HttpStatus.OK) {
        const json = await response.json();
        expect(json.result.email).toBe(TEST_EMAIL);
        expect(json.result.role).toBe('admin');
        expect(extractTokenCookie(response)).not.toBe('');
      }
    });
  });

  describe('POST /api/auth/login for soft-deleted accounts', () => {
    async function registerAndDelete(email: string) {
      const response = await client.auth.register.$post({
        json: { email, password: TEST_PASSWORD, confirmPassword: TEST_PASSWORD }
      });
      const json = await response.json();
      const id = 'result' in json && json.result ? json.result.id : '';
      await repos.auth.updateDeletedAt(id, new Date().toISOString());

      return id;
    }

    async function invalidCredentialsBody() {
      const response = await client.auth.login.$post({
        json: { email: 'nobody@example.com', password: TEST_PASSWORD }
      });
      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      return response.json();
    }

    it('rejects the correct password with the generic credential error and no session', async () => {
      await registerAndDelete(TEST_EMAIL);

      const response = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD }
      });
      const body = await response.json();

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(body).toEqual(await invalidCredentialsBody());
      expect(body).not.toHaveProperty('result');
      expect(response.headers.get('set-cookie')).toBeNull();
    });

    it('rejects a wrong password with the same generic credential error', async () => {
      await registerAndDelete(TEST_EMAIL);

      const response = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: 'wrongpassword' }
      });

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
      expect(await response.json()).toEqual(await invalidCredentialsBody());
      expect(response.headers.get('set-cookie')).toBeNull();
    });

    it('allows login again after the account is restored', async () => {
      const id = await registerAndDelete(TEST_EMAIL);
      await repos.auth.updateDeletedAt(id, null);

      const response = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD }
      });

      expect(response.status).toBe(HttpStatus.OK);
      expect(extractTokenCookie(response)).not.toBe('');
    });

    it('keeps the deleted account email reserved for registration', async () => {
      await registerAndDelete(TEST_EMAIL);

      const response = await client.auth.register.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD, confirmPassword: TEST_PASSWORD }
      });

      expect(response.status).toBe(HttpStatus.BAD_REQUEST);
      if (response.status === HttpStatus.BAD_REQUEST) {
        const json = await response.json();
        expect(json.message).toBe('User already exists');
      }
    });
  });

  describe('GET /api/auth/user', () => {
    it('returns 401 without auth cookie', async () => {
      const response = await client.auth.user.$get();
      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });

    it('returns the current user with valid cookie', async () => {
      const registerResponse = await client.auth.register.$post({
        json: {
          email: TEST_EMAIL,
          password: TEST_PASSWORD,
          confirmPassword: TEST_PASSWORD
        }
      });
      const authCookie = extractTokenCookie(registerResponse);

      const response = await client.auth.user.$get(
        {},
        { headers: { Cookie: `token=${authCookie}` } }
      );
      expect(response.status).toBe(HttpStatus.OK);
      if (response.status === HttpStatus.OK) {
        const json = await response.json();
        expect(json.result.email).toBe(TEST_EMAIL);
        expect(json.result.role).toMatch(/^(admin|user)$/);
      }
    });
  });

  describe('POST /api/auth/change-password', () => {
    const NEW_PASSWORD = 'new-password-456';

    async function registerUser(email: string) {
      const response = await client.auth.register.$post({
        json: { email, password: TEST_PASSWORD, confirmPassword: TEST_PASSWORD }
      });
      const json = await response.json();
      const id = 'result' in json && json.result ? json.result.id : '';

      return { id, token: extractTokenCookie(response) };
    }

    async function login(email: string, password: string) {
      return client.auth.login.$post({ json: { email, password } });
    }

    async function getUserStatus(token: string) {
      const response = await client.auth.user.$get({}, { headers: { Cookie: `token=${token}` } });
      return response.status;
    }

    async function changePassword(
      token: string,
      json: { currentPassword: string; newPassword: string; confirmNewPassword: string }
    ) {
      return client.auth['change-password'].$post(
        { json },
        { headers: { Cookie: `token=${token}` } }
      );
    }

    it('revokes every older token and replaces the current session cookie', async () => {
      const { id, token: registerToken } = await registerUser(TEST_EMAIL);
      const loginToken = extractTokenCookie(await login(TEST_EMAIL, TEST_PASSWORD));
      const legacyToken = await sign(
        { sub: id, email: TEST_EMAIL, exp: Math.floor(Date.now() / 1000) + 60 },
        env.JWT_SECRET
      );
      expect(await getUserStatus(legacyToken)).toBe(HttpStatus.OK);
      expect(await getUserStatus(loginToken)).toBe(HttpStatus.OK);

      const response = await changePassword(registerToken, {
        currentPassword: TEST_PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmNewPassword: NEW_PASSWORD
      });
      const replacementToken = extractTokenCookie(response);
      const body = await response.json();

      expect(response.status).toBe(HttpStatus.OK);
      expect(body).not.toHaveProperty('sessionVersion');
      expect(JSON.stringify(body)).not.toContain('sessionVersion');
      expect(replacementToken).not.toBe('');
      expect(replacementToken).not.toBe(registerToken);

      expect(await getUserStatus(registerToken)).toBe(HttpStatus.UNAUTHORIZED);
      expect(await getUserStatus(loginToken)).toBe(HttpStatus.UNAUTHORIZED);
      expect(await getUserStatus(legacyToken)).toBe(HttpStatus.UNAUTHORIZED);
      expect(await getUserStatus(replacementToken)).toBe(HttpStatus.OK);

      expect((await login(TEST_EMAIL, TEST_PASSWORD)).status).toBe(HttpStatus.UNAUTHORIZED);
      const newLogin = await login(TEST_EMAIL, NEW_PASSWORD);
      expect(newLogin.status).toBe(HttpStatus.OK);
      expect(await getUserStatus(extractTokenCookie(newLogin))).toBe(HttpStatus.OK);
    });

    it('rejects the replaced token on a second change and revokes the first replacement', async () => {
      const { token } = await registerUser(TEST_EMAIL);

      const first = await changePassword(token, {
        currentPassword: TEST_PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmNewPassword: NEW_PASSWORD
      });
      const firstReplacement = extractTokenCookie(first);
      const second = await changePassword(firstReplacement, {
        currentPassword: NEW_PASSWORD,
        newPassword: 'third-password-789',
        confirmNewPassword: 'third-password-789'
      });
      const secondReplacement = extractTokenCookie(second);

      expect(second.status).toBe(HttpStatus.OK);
      expect(await getUserStatus(token)).toBe(HttpStatus.UNAUTHORIZED);
      expect(await getUserStatus(firstReplacement)).toBe(HttpStatus.UNAUTHORIZED);
      expect(await getUserStatus(secondReplacement)).toBe(HttpStatus.OK);
    });

    it('keeps existing sessions when the password change fails', async () => {
      const { token } = await registerUser(TEST_EMAIL);

      const wrongCurrent = await changePassword(token, {
        currentPassword: 'not-the-password',
        newPassword: NEW_PASSWORD,
        confirmNewPassword: NEW_PASSWORD
      });
      const mismatch = await changePassword(token, {
        currentPassword: TEST_PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmNewPassword: 'different-password'
      });

      expect(wrongCurrent.status).toBe(HttpStatus.BAD_REQUEST);
      expect(extractTokenCookie(wrongCurrent)).toBe('');
      expect(mismatch.status).toBe(HttpStatus.BAD_REQUEST);
      expect(extractTokenCookie(mismatch)).toBe('');
      expect(await getUserStatus(token)).toBe(HttpStatus.OK);
      expect((await login(TEST_EMAIL, TEST_PASSWORD)).status).toBe(HttpStatus.OK);
    });

    it('leaves other users signed in', async () => {
      const { token } = await registerUser(TEST_EMAIL);
      const { token: otherToken } = await registerUser('other-user@example.com');

      await changePassword(token, {
        currentPassword: TEST_PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmNewPassword: NEW_PASSWORD
      });

      expect(await getUserStatus(otherToken)).toBe(HttpStatus.OK);
    });

    it.each([
      ['an empty replacement', '', ''],
      ['a 7-character replacement', 'short77', 'short77'],
      ['a 7-character confirmation', 'long-enough-password', 'short77']
    ])(
      'rejects %s before changing credentials or sessions',
      async (_label, newPassword, confirmNewPassword) => {
        const { token } = await registerUser(TEST_EMAIL);

        const response = await changePassword(token, {
          currentPassword: TEST_PASSWORD,
          newPassword,
          confirmNewPassword
        });

        expect(response.status).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
        expect(extractTokenCookie(response)).toBe('');
        expect(await getUserStatus(token)).toBe(HttpStatus.OK);
        expect((await login(TEST_EMAIL, TEST_PASSWORD)).status).toBe(HttpStatus.OK);
        if (newPassword) {
          expect((await login(TEST_EMAIL, newPassword)).status).toBe(HttpStatus.UNAUTHORIZED);
        }
      }
    );

    it('accepts a replacement of exactly 8 characters', async () => {
      const { token } = await registerUser(TEST_EMAIL);
      const eightCharacters = 'exactly8';

      const response = await changePassword(token, {
        currentPassword: TEST_PASSWORD,
        newPassword: eightCharacters,
        confirmNewPassword: eightCharacters
      });

      expect(response.status).toBe(HttpStatus.OK);
      expect((await login(TEST_EMAIL, eightCharacters)).status).toBe(HttpStatus.OK);
    });

    it('rejects unauthenticated changes', async () => {
      const response = await client.auth['change-password'].$post({
        json: {
          currentPassword: TEST_PASSWORD,
          newPassword: NEW_PASSWORD,
          confirmNewPassword: NEW_PASSWORD
        }
      });

      expect(response.status).toBe(HttpStatus.UNAUTHORIZED);
    });
  });

  describe('internal auth fields', () => {
    it('never exposes sessionVersion or passwordHash in auth responses', async () => {
      const register = await client.auth.register.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD, confirmPassword: TEST_PASSWORD }
      });
      const token = extractTokenCookie(register);
      const loginResponse = await client.auth.login.$post({
        json: { email: TEST_EMAIL, password: TEST_PASSWORD }
      });
      const userResponse = await client.auth.user.$get(
        {},
        { headers: { Cookie: `token=${token}` } }
      );

      for (const response of [register, loginResponse, userResponse]) {
        const text = await response.text();
        expect(text).not.toContain('sessionVersion');
        expect(text).not.toContain('passwordHash');
      }
    });
  });

  describe('POST /api/auth/logout', () => {
    it('clears the auth cookie', async () => {
      const response = await client.auth.logout.$post();
      expect(response.status).toBe(HttpStatus.OK);
      const setCookie = response.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('token=');
      expect(setCookie).toContain('Max-Age=0');
    });
  });
});
