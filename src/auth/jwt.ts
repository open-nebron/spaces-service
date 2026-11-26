import { jwtVerify, errors as joseErrors } from 'jose';
import { env } from '../config/env.js';
import { jwksService } from './jwks.js';
import { UnauthorizedError } from '../utils/errors.js';

export interface VerifiedUser {
  userId: string;
  sessionId?: string;
  email?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: VerifiedUser;
  }
}

export async function verifyAccessToken(token: string): Promise<VerifiedUser> {
  const audiences = Array.from(new Set([env.JWT_AUDIENCE, 'spaces', 'core']));
  const issuers = Array.from(new Set([env.JWT_ISSUER, 'nebron-auth']));

  const verifyWithCurrentSet = async () => {
    const keySet = jwksService.getKeySet();
    return jwtVerify(token, keySet, {
      issuer: issuers,
      audience: audiences,
      algorithms: ['RS256'],
    });
  };

  try {
    let result;
    try {
      result = await verifyWithCurrentSet();
    } catch (err: any) {
      if (
        err instanceof joseErrors.JWKSNoMatchingKey ||
        err.code === 'ERR_JWKS_NO_MATCHING_KEY' ||
        err.message === 'JWKS cache is empty or uninitialized'
      ) {
        await jwksService.fetchJwks();
        result = await verifyWithCurrentSet();
      } else {
        throw err;
      }
    }

    const { payload } = result;
    if (!payload.sub || typeof payload.sub !== 'string') {
      throw new UnauthorizedError('Invalid token: missing subject claim', 'invalid_token');
    }

    return {
      userId: payload.sub,
      sessionId: typeof payload.sid === 'string' ? payload.sid : undefined,
      email: typeof payload.email === 'string' ? payload.email : undefined,
    };
  } catch (err: any) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    if (err instanceof joseErrors.JWTExpired) {
      throw new UnauthorizedError('Access token expired', 'token_expired');
    }
    throw new UnauthorizedError('Invalid or malformed access token', 'invalid_token');
  }
}
