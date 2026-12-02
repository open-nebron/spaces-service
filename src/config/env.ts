import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().default(4005),
  MONGO_URL: z.string().default('mongodb://mongo:27017/nebron_spaces'),
  REDIS_URL: z.string().default('redis://redis:6379'),
  AUTH_JWKS_URL: z.string().url().default('http://auth:4001/.well-known/jwks.json'),
  JWT_ISSUER: z.string().default('nebron-auth'),
  JWT_AUDIENCE: z.string().default('spaces'),
  CORE_URL: z.string().default('http://core:4002'),
  CHAT_URL: z.string().default('http://chat:4003'),
  VOICE_URL: z.string().default('http://voice:4004'),
  INTERNAL_TOKEN: z.string().min(1).default('dev-internal-token-change-me'),
  EVENTS_STREAM: z.string().default('nebron.events'),
  ALLOWED_ORIGINS: z.string().default('http://localhost:3000,http://localhost:8081'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ENDPOINT: z.string().default('http://localhost:9000'),
  R2_CLIENT_ENDPOINT: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().default('minioadmin'),
  R2_SECRET_ACCESS_KEY: z.string().default('minioadmin'),
  R2_BUCKET: z.string().default('nebron-media'),
  R2_PUBLIC_BASE_URL: z.string().default('https://media.nebron.com'),
});

export type SpacesEnv = z.infer<typeof envSchema>;

function parseEnv(): SpacesEnv {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error('Invalid spaces-service environment configuration:', parsed.error.format());
    throw new Error('Invalid environment variables');
  }
  return parsed.data;
}

export const env: SpacesEnv = parseEnv();

export function getAllowedOrigins(): string[] {
  return env.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
