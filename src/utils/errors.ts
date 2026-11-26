import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, code: string = 'bad_request', details?: unknown) {
    super(400, code, message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string = 'Unauthorized', code: string = 'unauthorized') {
    super(401, code, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string = 'Forbidden', code: string = 'forbidden', details?: unknown) {
    super(403, code, message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string = 'Resource not found', code: string = 'not_found') {
    super(404, code, message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code: string = 'conflict') {
    super(409, code, message);
  }
}

export class GoneError extends AppError {
  constructor(message: string, code: string = 'gone') {
    super(410, code, message);
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message: string = 'Too many requests', code: string = 'rate_limit_exceeded') {
    super(429, code, message);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string = 'Service unavailable', code: string = 'service_unavailable') {
    super(503, code, message);
  }
}

export function fastifyErrorHandler(
  error: FastifyError | AppError | ZodError | Error,
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    });
  }

  if (error instanceof ZodError) {
    return reply.status(400).send({
      error: {
        code: 'validation_error',
        message: error.issues[0]?.message || 'Validation failed',
        details: error.issues,
      },
    });
  }

  const fastifyErr = error as FastifyError;
  if (fastifyErr.validation) {
    return reply.status(400).send({
      error: {
        code: 'validation_error',
        message: 'Validation failed',
        details: fastifyErr.validation,
      },
    });
  }

  if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    return reply.status(fastifyErr.statusCode).send({
      error: {
        code: fastifyErr.code || 'bad_request',
        message: fastifyErr.message || 'Bad request',
      },
    });
  }

  request.log?.error?.(error);
  return reply.status(500).send({
    error: {
      code: 'internal_error',
      message: 'Internal server error',
    },
  });
}
