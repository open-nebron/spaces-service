import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    env: {
      NODE_ENV: 'test',
      MONGO_URL: 'mongodb://127.0.0.1:27017/nebron_spaces_test',
      REDIS_URL: 'redis://127.0.0.1:6379',
      AUTH_JWKS_URL: 'http://127.0.0.1:4001/.well-known/jwks.json',
      CORE_URL: 'http://127.0.0.1:4002',
      CHAT_URL: 'http://127.0.0.1:4003',
      VOICE_URL: 'http://127.0.0.1:4004',
    },
  },
});
