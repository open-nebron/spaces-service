import { env } from './config/env.js';
import { connectMongo, closeMongo, getDb } from './db/mongo.js';
import { getRedisClient, closeRedis } from './db/redis.js';
import { jwksService } from './auth/jwks.js';
import { buildApp } from './app.js';
import { startSpaceAnalyticsScheduler } from './jobs/space-analytics.js';

async function bootstrap() {
  console.log('[SpacesService] Starting Nebron Spaces Service...');

  try {
    await connectMongo();
    console.log('[SpacesService] Connected to MongoDB (nebron_spaces)');
  } catch (err: any) {
    console.error('[SpacesService] Failed connecting to MongoDB:', err.message);
    process.exit(1);
  }

  try {
    const redis = getRedisClient();
    await redis.ping();
    console.log('[SpacesService] Connected to Redis');
  } catch (err: any) {
    console.error('[SpacesService] Failed connecting to Redis:', err.message);
    process.exit(1);
  }

  try {
    await jwksService.init();
    console.log('[SpacesService] JWKS cache initialized');
  } catch (err: any) {
    console.warn('[SpacesService] JWKS initial warning:', err.message);
  }

  const app = await buildApp();
  const analyticsScheduler = startSpaceAnalyticsScheduler(getDb());

  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    console.log(`[SpacesService] Listening on http://0.0.0.0:${env.PORT}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const signal of signals) {
    process.on(signal, async () => {
      try {
        analyticsScheduler.stop();
        await app.close();
        jwksService.stopBackgroundRefresh();
        await closeMongo();
        await closeRedis();
        process.exit(0);
      } catch {
        process.exit(1);
      }
    });
  }
}

bootstrap().catch((err) => {
  console.error('[SpacesService] Fatal bootstrap error:', err);
  process.exit(1);
});
