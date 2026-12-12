import { sign } from 'hono/jwt';
import { describe, expect, it } from 'vitest';

import { env } from './env-config.js';
import { generateToken, readSessionVersionClaim, verifyToken } from './jwt.js';

const USER_ID = '00000000-0000-0000-0000-000000000001';
const USER_EMAIL = 'jwt@example.com';

function futureExp() {
  return Math.floor(Date.now() / 1000) + 60;
}

describe('generateToken', () => {
  it('signs the session version into the token', async () => {
    const token = await generateToken(USER_ID, USER_EMAIL, 3);
    const payload = await verifyToken(token);

    expect(payload.sub).toBe(USER_ID);
    expect(payload.email).toBe(USER_EMAIL);
    expect(payload.sessionVersion).toBe(3);
    expect(readSessionVersionClaim(payload)).toBe(3);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses to sign an invalid session version (%s)',
    async (sessionVersion) => {
      await expect(generateToken(USER_ID, USER_EMAIL, sessionVersion)).rejects.toThrow();
    }
  );
});

describe('readSessionVersionClaim', () => {
  it('treats a legacy token without a version claim as version 0', async () => {
    const legacyToken = await sign(
      { sub: USER_ID, email: USER_EMAIL, exp: futureExp() },
      env.JWT_SECRET
    );
    const payload = await verifyToken(legacyToken);

    expect(readSessionVersionClaim(payload)).toBe(0);
  });

  it.each([
    ['a negative number', -1],
    ['a fraction', 0.5],
    ['a numeric string', '0'],
    ['null', null],
    ['a boolean', false],
    ['an object', { version: 0 }]
  ])('rejects a claim that is %s', (_label, claim) => {
    expect(readSessionVersionClaim({ sub: USER_ID, sessionVersion: claim })).toBeNull();
  });
});
