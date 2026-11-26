import type { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';

export async function registerSwagger(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Nebron Spaces API',
        description: 'Discord-style servers, categories, text/voice channels, roles, and permissions API',
        version: '1.0.0',
      },
      servers: [{ url: '/', description: 'Current environment' }],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      tags: [
        { name: 'Spaces', description: 'Server lifecycle and invites' },
        { name: 'Members & Bans', description: 'Membership, kicking, and banning' },
        { name: 'Roles', description: 'Space roles and permission bitfields' },
        { name: 'Channels & Categories', description: 'Text and voice channel orchestration' },
        { name: 'Permissions', description: 'Resolved space & channel permissions' },
        { name: 'Health', description: 'Health, readiness, and Prometheus metrics' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
    staticCSP: true,
  });
}
