import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { PermissionBits } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import * as mongoDb from '../src/db/mongo.js';
import { getRedisClient, closeRedis } from '../src/db/redis.js';
import { jwksService } from '../src/auth/jwks.js';
import { env } from '../src/config/env.js';
import { SpacesEventPublisher } from '../src/modules/events/publisher.js';
import { SpacesService } from '../src/modules/spaces/spaces.service.js';
import { createSpacesToken, getTestJwks } from './helpers.js';

describe('E2E-4 Space Encryption Toggle & Channel Provisioning', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let chatServer: http.Server;
  let chatUrl: string;
  let dbName: string;

  const encryptionCalls: Array<{ spaceId: string; enabled: boolean }> = [];
  const channelCalls: Array<{ spaceId: string; channelId: string; name: string; encryptionLocked?: boolean }> = [];
  const rotationCalls: Array<{ spaceId: string; reason: string; userId?: string }> = [];

  const ownerId = new ObjectId().toHexString();
  const adminId = new ObjectId().toHexString();
  const memberId = new ObjectId().toHexString();

  let tokenOwner: string;
  let tokenAdmin: string;
  let tokenMember: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    dbName = `test_spaces_e2e4_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://localhost:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    redis = getRedisClient();
    const jwks = await getTestJwks();
    jwksService.setLocalJwks(jwks);

    chatServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        if (req.method === 'POST' && req.url === '/internal/channels') {
          channelCalls.push(parsed);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversationId: crypto.randomUUID() }));
          return;
        }
        const encMatch = req.url?.match(/^\/internal\/spaces\/([^/]+)\/encryption$/);
        if (req.method === 'POST' && encMatch) {
          encryptionCalls.push({ spaceId: decodeURIComponent(encMatch[1]), enabled: parsed.enabled });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const rotMatch = req.url?.match(/^\/internal\/spaces\/([^/]+)\/rotation-required$/);
        if (req.method === 'POST' && rotMatch) {
          rotationCalls.push({
            spaceId: decodeURIComponent(rotMatch[1]),
            reason: parsed.reason,
            userId: parsed.userId,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => {
      chatServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = chatServer.address() as { port: number };
    chatUrl = `http://127.0.0.1:${addr.port}`;

    const publisher = new SpacesEventPublisher(redis, `test.spaces.e2e4.${crypto.randomUUID()}`);
    const service = new SpacesService(db, publisher, {
      chatUrl,
      internalToken: env.INTERNAL_TOKEN,
    });

    app = await buildApp({ spacesService: service });
    await app.ready();

    tokenOwner = await createSpacesToken(ownerId);
    tokenAdmin = await createSpacesToken(adminId);
    tokenMember = await createSpacesToken(memberId);
  });

  afterAll(async () => {
    if (chatServer) await new Promise<void>((resolve) => chatServer.close(() => resolve()));
    if (app) await app.close();
    if (client) await client.db(dbName).dropDatabase();
    await mongoDb.closeMongo();
    await closeRedis();
  });

  it('enables space encryption (owner/admin), provisions encrypted channels, restricts disable to owner, and notifies rotation on member changes', async () => {
    // 1. Create Space (encryptionEnabled defaults to false)
    const createRes = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Encrypted Community', visibility: 'public' },
    });
    expect(createRes.statusCode).toBe(201);
    const spaceId = createRes.json().space.id;
    expect(createRes.json().space.encryptionEnabled).toBe(false);

    // 2. Join admin & member
    const adminJoin = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/request-join`,
      headers: { authorization: `Bearer ${tokenAdmin}` },
    });
    expect(adminJoin.statusCode).toBe(200);
    const memberJoin = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/request-join`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(memberJoin.statusCode).toBe(200);

    // Grant admin MANAGE_SPACE + MANAGE_CHANNELS role
    const roleRes = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        name: 'Admin',
        permissions: (
          PermissionBits.MANAGE_SPACE |
          PermissionBits.MANAGE_CHANNELS |
          PermissionBits.SEND_MESSAGES |
          PermissionBits.VIEW_CHANNEL
        ).toString(),
      },
    });
    expect(roleRes.statusCode).toBe(201);
    const roleId = roleRes.json().role.id;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${spaceId}/members/${adminId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roles: [roleId] },
    });

    // Regular member cannot toggle encryption
    const memberToggle = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/encryption`,
      headers: { authorization: `Bearer ${tokenMember}` },
      payload: { enabled: true },
    });
    expect(memberToggle.statusCode).toBe(403);

    // Admin with MANAGE_SPACE enables encryption -> chat-service notified
    const adminEnable = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/encryption`,
      headers: { authorization: `Bearer ${tokenAdmin}` },
      payload: { enabled: true },
    });
    expect(adminEnable.statusCode).toBe(200);
    expect(adminEnable.json().space.encryptionEnabled).toBe(true);
    expect(encryptionCalls.some((c) => c.spaceId === spaceId && c.enabled === true)).toBe(true);

    // Newly created text channel inherits encryptionLocked: true
    const chRes = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/channels`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { kind: 'text', name: 'e2e-channel' },
    });
    expect(chRes.statusCode).toBe(201);
    expect(
      channelCalls.some(
        (c) => c.spaceId === spaceId && c.name === 'e2e-channel' && c.encryptionLocked === true
      )
    ).toBe(true);

    // Member leave triggers rotation notification on encrypted Space
    const leaveRes = await app.inject({
      method: 'DELETE',
      url: `/spaces/${spaceId}/members/${memberId}`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(leaveRes.statusCode).toBe(204);
    expect(
      rotationCalls.some(
        (r) => r.spaceId === spaceId && r.reason === 'member_removed' && r.userId === memberId
      )
    ).toBe(true);

    // Admin cannot disable encryption (owner only)
    const adminDisable = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/encryption`,
      headers: { authorization: `Bearer ${tokenAdmin}` },
      payload: { enabled: false },
    });
    expect(adminDisable.statusCode).toBe(403);
    expect(adminDisable.json().error.code).toBe('not_space_owner');

    // Space owner CAN disable encryption
    const ownerDisable = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/encryption`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { enabled: false },
    });
    expect(ownerDisable.statusCode).toBe(200);
    expect(ownerDisable.json().space.encryptionEnabled).toBe(false);
    expect(encryptionCalls.some((c) => c.spaceId === spaceId && c.enabled === false)).toBe(true);
  });
});
