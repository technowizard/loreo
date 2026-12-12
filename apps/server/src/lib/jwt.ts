import { sign, verify } from 'hono/jwt';

import { env } from './env-config.js';

export interface JWTPayload {
  [key: string]: unknown;
  exp?: number;
}

function isSessionVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function generateToken(
  id: string,
  email: string,
  sessionVersion: number
): Promise<string> {
  if (!isSessionVersion(sessionVersion)) {
    throw new Error('Session version must be a non-negative integer');
  }

  const payload: JWTPayload = {
    sub: id,
    email,
    sessionVersion,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365 // 1 year
  };

  return await sign(payload, env.JWT_SECRET);
}

export async function verifyToken(token: string): Promise<JWTPayload> {
  return await verify(token, env.JWT_SECRET, {
    alg: 'HS256'
  });
}

/**
 * Tokens issued before session versions carry no claim and count as version 0,
 * so they stay valid only until the user's first password change.
 */
export function readSessionVersionClaim(payload: JWTPayload): number | null {
  if (!('sessionVersion' in payload)) return 0;

  return isSessionVersion(payload.sessionVersion) ? payload.sessionVersion : null;
}
