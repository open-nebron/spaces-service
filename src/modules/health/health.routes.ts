import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { isMongoHealthy } from '../../db/mongo.js';
import { isRedisHealthy } from '../../db/redis.js';
import { jwksService } from '../../auth/jwks.js';

let httpRequestsTotal = 0;

export function incrementHttpMetric(): void {
  httpRequestsTotal++;
}

export const healthRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook('onResponse', async () => {
    incrementHttpMetric();
  });

  app.get(
    '/health',
    {
      schema: {
        description: 'Liveness and readiness check',
        tags: ['Health'],
      },
    },
    async (_request, reply) => {
      const [mongoOk, redisOk] = await Promise.all([isMongoHealthy(), isRedisHealthy()]);
      const jwksOk = jwksService.isHealthy();
      const allHealthy = mongoOk && redisOk && jwksOk;

      return reply.status(allHealthy ? 200 : 503).send({
        status: allHealthy ? 'ok' : 'degraded',
        mongo: mongoOk ? 'ok' : 'down',
        redis: redisOk ? 'ok' : 'down',
        jwks: jwksOk ? 'ok' : 'down',
      });
    }
  );

  app.get(
    '/internal/health',
    {
      schema: {
        description: 'Internal debugging endpoint with JWKS cache metrics',
        tags: ['Health'],
      },
    },
    async (_request, reply) => {
      return reply.status(200).send({
        status: 'ok',
        jwks: jwksService.getStatus(),
      });
    }
  );

  app.get(
    '/metrics',
    {
      schema: {
        description: 'Prometheus metrics exposition placeholder',
        tags: ['Health'],
      },
    },
    async (_request, reply) => {
      const lines = [
        '# HELP process_uptime_seconds Process uptime in seconds',
        '# TYPE process_uptime_seconds gauge',
        `process_uptime_seconds ${Math.floor(process.uptime())}`,
        '# HELP spaces_http_requests_total Total HTTP responses served',
        '# TYPE spaces_http_requests_total counter',
        `spaces_http_requests_total ${httpRequestsTotal}`,
      ];
      return reply
        .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
        .status(200)
        .send(lines.join('\n') + '\n');
    }
  );
};
