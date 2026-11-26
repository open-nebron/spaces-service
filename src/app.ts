import fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { env, getAllowedOrigins } from './config/env.js';
import { fastifyErrorHandler } from './utils/errors.js';
import { registerSwagger } from './plugins/swagger.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { spacesRoutes } from './modules/spaces/spaces.routes.js';
import { SpacesService } from './modules/spaces/spaces.service.js';

export interface BuildAppOptions {
  spacesService?: SpacesService;
}

export async function buildApp(options?: BuildAppOptions): Promise<FastifyInstance> {
  const isDev = env.NODE_ENV === 'development';

  const app = fastify({
    logger:
      env.NODE_ENV === 'test'
        ? false
        : {
            level: env.LOG_LEVEL,
            transport: isDev
              ? {
                  target: 'pino-pretty',
                  options: {
                    colorize: true,
                    translateTime: 'SYS:standard',
                    ignore: 'pid,hostname',
                  },
                }
              : undefined,
          },
    bodyLimit: 65536,
    trustProxy: true,
  });

  await app.register(helmet, { contentSecurityPolicy: false });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      const allowedOrigins = getAllowedOrigins();
      if (allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
        cb(null, true);
        return;
      }
      cb(new Error('Not allowed by CORS'), false);
    },
    credentials: true,
  });

  await registerSwagger(app);
  app.setErrorHandler(fastifyErrorHandler);

  app.setNotFoundHandler((_request, reply) => {
    reply.status(404).send({
      error: {
        code: 'not_found',
        message: 'Route not found',
      },
    });
  });

  await app.register(healthRoutes);
  await app.register(spacesRoutes, { service: options?.spacesService });

  return app;
}
