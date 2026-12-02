import type { FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { getRedisClient } from '../db/redis.js';
import { verifyAccessToken } from './jwt.js';
import { ForbiddenError, UnauthorizedError } from '../utils/errors.js';

export async function checkUserBanned(userId: string): Promise<void> {
  try {
    const redis = getRedisClient();
    const cached = await redis.get(`user:banned:${userId}`);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as { banned?: boolean; reason?: string | null };
        if (parsed.banned) {
          throw new ForbiddenError(
            parsed.reason ? `Your account has been suspended: ${parsed.reason}` : 'Your account has been suspended',
            'account_banned',
            { reason: parsed.reason ?? null }
          );
        }
        return;
      } catch (e) {
        if (e instanceof ForbiddenError) throw e;
      }
    }

    if (env.CORE_URL && env.INTERNAL_TOKEN) {
      try {
        const res = await fetch(
          `${env.CORE_URL.replace(/\/$/, '')}/internal/users/${encodeURIComponent(userId)}/ban-status`,
          {
            headers: { 'x-internal-token': env.INTERNAL_TOKEN },
            signal: AbortSignal.timeout(2000),
          }
        );
        if (res.ok) {
          const data = (await res.json()) as { isBanned?: boolean; bannedReason?: string | null };
          const banned = Boolean(data.isBanned);
          const reason = data.bannedReason ?? null;
          await redis.set(
            `user:banned:${userId}`,
            JSON.stringify({ banned, reason }),
            'EX',
            60
          );
          if (banned) {
            throw new ForbiddenError(
              reason ? `Your account has been suspended: ${reason}` : 'Your account has been suspended',
              'account_banned',
              { reason }
            );
          }
        }
      } catch (e) {
        if (e instanceof ForbiddenError) throw e;
      }
    }
  } catch (e) {
    if (e instanceof ForbiddenError) throw e;
  }
}

export async function authenticateRequest(
  request: FastifyRequest,
  _reply: FastifyReply
): Promise<void> {
  const authHeader = request.headers.authorization;
  if (!authHeader) {
    throw new UnauthorizedError('Authorization header is required');
  }

  const [scheme, token] = authHeader.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
    throw new UnauthorizedError('Malformed Authorization header. Format: Bearer <token>');
  }

  const user = await verifyAccessToken(token.trim());
  request.user = user;
  await checkUserBanned(user.userId);
}

/**
 * Attaches `request.user` when a valid Bearer token is present, but allows anonymous access cleanly.
 */
export async function authenticateOptional(
  request: FastifyRequest,
  _reply: FastifyReply
): Promise<void> {
  const authHeader = request.headers.authorization;
  if (!authHeader) return;
  const [scheme, token] = authHeader.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return;
  try {
    const user = await verifyAccessToken(token.trim());
    request.user = user;
    await checkUserBanned(user.userId);
  } catch {
    request.user = undefined as any;
  }
}

/**
 * Allows either service-to-service INTERNAL_TOKEN calls (sets isInternalService=true)
 * OR standard user Bearer JWT authentication.
 */
export async function authenticateOrInternal(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const internalToken = request.headers['x-internal-token'] as string | undefined;
  if (internalToken && internalToken === env.INTERNAL_TOKEN) {
    (request as any).isInternalService = true;
    return;
  }
  if (internalToken && internalToken !== env.INTERNAL_TOKEN) {
    throw new ForbiddenError('Invalid internal authorization token', 'forbidden');
  }
  await authenticateRequest(request, reply);
}
