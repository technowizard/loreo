import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

import { readSessionVersionClaim, verifyToken } from '@/lib/jwt.js';
import { HttpStatus } from '@/lib/response.js';

export const currentUser = createMiddleware(async (c, next) => {
  const token = getCookie(c, 'token');

  if (!token) {
    return c.json({ message: 'Unauthorized' }, HttpStatus.UNAUTHORIZED);
  }

  try {
    const payload = await verifyToken(token);
    const userId = payload.sub;
    const sessionVersion = readSessionVersionClaim(payload);

    if (typeof userId !== 'string' || !userId || sessionVersion === null) {
      return c.json({ message: 'Invalid token' }, HttpStatus.UNAUTHORIZED);
    }

    const { auth } = c.get('repos');
    const session = await auth.findActiveSessionById(userId);

    if (!session || session.sessionVersion !== sessionVersion) {
      return c.json({ message: 'Unauthorized' }, HttpStatus.UNAUTHORIZED);
    }

    c.set('user', session.user);

    await next();
  } catch (error) {
    if (error instanceof Error) {
      return c.json({ message: error.message }, HttpStatus.UNAUTHORIZED);
    }
  }
});
