import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { PermissionBits, hasPermission } from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import * as mongoDb from '../src/db/mongo.js';
import { getRedisClient, closeRedis } from '../src/db/redis.js';
import { jwksService } from '../src/auth/jwks.js';
import { env } from '../src/config/env.js';
import { SpacesEventPublisher } from '../src/modules/events/publisher.js';
import { SpacesService } from '../src/modules/spaces/spaces.service.js';
import {
  createSpacesToken,
  getTestJwks,
  startMockIntegrationServers,
  type MockIntegrationServers,
} from './helpers.js';

describe('SPACES-2: Channel Types, Slow Mode, Welcome Screen, Reorder', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let mocks: MockIntegrationServers;
  let coreMockServer: http.Server;
  let publisher: SpacesEventPublisher;
  let service: SpacesService;
  let eventStreamKey: string;

  const ownerId = new ObjectId().toHexString();
  const memberId = new ObjectId().toHexString();
  const outsiderId = new ObjectId().toHexString();

  let tokenOwner: string;
  let tokenMember: string;
  let tokenOutsider: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    const dbName = `test_spaces_polish2_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://127.0.0.1:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    redis = getRedisClient();
    eventStreamKey = `test.spaces.polish2.${crypto.randomUUID().slice(0, 8)}`;

    const jwks = await getTestJwks();
    jwksService.setLocalJwks(jwks);

    tokenOwner = await createSpacesToken(ownerId);
    tokenMember = await createSpacesToken(memberId);
    tokenOutsider = await createSpacesToken(outsiderId);

    mocks = await startMockIntegrationServers(env.INTERNAL_TOKEN);

    coreMockServer = http.createServer((req, res) => {
      const m = req.url?.match(/^\/users\/([^/?]+)$/);
      if (m) {
        const uid = decodeURIComponent(m[1]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userId: uid,
            username: `user_${uid.slice(0, 6)}`,
            name: `User ${uid.slice(0, 4)}`,
            avatarUrl: null,
            verified: false,
            isPrivate: false,
            privacy: { showOnlineStatus: 'everyone' },
            online: true,
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => coreMockServer.listen(0, '127.0.0.1', resolve));
    const coreUrl = `http://127.0.0.1:${(coreMockServer.address() as AddressInfo).port}`;

    publisher = new SpacesEventPublisher(redis, eventStreamKey);
    service = new SpacesService(db, publisher, {
      chatUrl: mocks.chatUrl,
      voiceUrl: mocks.voiceUrl,
      coreUrl,
      internalToken: env.INTERNAL_TOKEN,
      redis,
    });

    app = await buildApp({ spacesService: service });
    await app.ready();
  });

  beforeEach(async () => {
    for (const uid of [ownerId, memberId, outsiderId]) {
      await redis.del(`space:user_summary:${uid}`);
    }
  });

  afterAll(async () => {
    await redis.del(eventStreamKey);
    if (app) await app.close();
    if (mocks) await mocks.close();
    await new Promise<void>((resolve) => coreMockServer.close(() => resolve()));
    if (db) await db.dropDatabase();
    await mongoDb.closeMongo();
    await closeRedis();
  });

  async function createSpaceWithMember(name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name },
    });
    const created = res.json();
    const inv = await app.inject({
      method: 'POST',
      url: `/spaces/${created.space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {},
    });
    const code = inv.json().invite.code;
    await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    return created as { space: any; channels: any[]; categories: any[] };
  }

  describe('Channel types: announcement & forum', () => {
    it('creates announcement channel with @everyone SEND_MESSAGES denied while preserving view/react', async () => {
      const { space } = await createSpaceWithMember('Announcement Space');
      const chRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'announcements', kind: 'announcement' },
      });
      expect(chRes.statusCode).toBe(201);
      const ch = chRes.json().channel;
      expect(ch.kind).toBe('announcement');
      expect(ch.slowModeSeconds).toBe(0);
      expect(ch.conversationId).toBeTruthy();

      const memberPermsRes = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/channels/${ch.id}/permissions/${memberId}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      });
      expect(memberPermsRes.statusCode).toBe(200);
      const memberPerms = BigInt(memberPermsRes.json().permissions);
      expect(hasPermission(memberPerms, PermissionBits.VIEW_CHANNEL)).toBe(true);
      expect(hasPermission(memberPerms, PermissionBits.ADD_REACTIONS)).toBe(true);
      expect(hasPermission(memberPerms, PermissionBits.SEND_MESSAGES)).toBe(false);

      const ownerPermsRes = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/channels/${ch.id}/permissions/${ownerId}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      });
      expect(hasPermission(BigInt(ownerPermsRes.json().permissions), PermissionBits.SEND_MESSAGES)).toBe(true);
    });

    it('creates forum channel with provisioned chat conversation', async () => {
      const { space } = await createSpaceWithMember('Forum Space');
      const chRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'help-desk', kind: 'forum' },
      });
      expect(chRes.statusCode).toBe(201);
      const ch = chRes.json().channel;
      expect(ch.kind).toBe('forum');
      expect(ch.conversationId).toBeTruthy();

      const metaRes = await app.inject({
        method: 'GET',
        url: `/internal/spaces/${space.id}/channels/${ch.id}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      });
      expect(metaRes.statusCode).toBe(200);
      expect(metaRes.json().kind).toBe('forum');
    });
  });

  describe('Slow mode channel configuration', () => {
    it('updates slowModeSeconds, exposes it on internal endpoint, and invalidates Redis cache', async () => {
      const { space, channels } = await createSpaceWithMember('Slow Mode Space');
      const general = channels[0];
      const cacheKey = `space:ch_cfg:${space.id}:${general.id}`;
      await redis.set(cacheKey, JSON.stringify({ slowModeSeconds: 999 }), 'EX', 60);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/spaces/${space.id}/channels/${general.id}`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { slowModeSeconds: 30 },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().channel.slowModeSeconds).toBe(30);

      expect(await redis.get(cacheKey)).toBeNull();

      const internalRes = await app.inject({
        method: 'GET',
        url: `/internal/spaces/${space.id}/channels/${general.id}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      });
      expect(internalRes.statusCode).toBe(200);
      expect(internalRes.json().slowModeSeconds).toBe(30);
    });

    it('rejects slowModeSeconds outside 0..21600', async () => {
      const { space, channels } = await createSpaceWithMember('Slow Bounds Space');
      const general = channels[0];

      const tooHigh = await app.inject({
        method: 'PATCH',
        url: `/spaces/${space.id}/channels/${general.id}`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { slowModeSeconds: 21601 },
      });
      expect(tooHigh.statusCode).toBe(400);
    });
  });

  describe('Welcome screen', () => {
    it('updates welcome screen with MANAGE_SPACE and lets members read it', async () => {
      const { space, channels } = await createSpaceWithMember('Welcome Space');
      const general = channels[0];

      const forbiddenPatch = await app.inject({
        method: 'PATCH',
        url: `/spaces/${space.id}/welcome`,
        headers: { authorization: `Bearer ${tokenMember}` },
        payload: { enabled: true, title: 'Nope' },
      });
      expect(forbiddenPatch.statusCode).toBe(403);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/spaces/${space.id}/welcome`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: {
          enabled: true,
          title: 'Welcome to Nebron Dev!',
          description: 'Pick a channel to get started',
          channels: [general.id],
          questions: ['What are you building?'],
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().welcomeScreen.enabled).toBe(true);
      expect(patchRes.json().welcomeScreen.title).toBe('Welcome to Nebron Dev!');

      const memberGet = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/welcome`,
        headers: { authorization: `Bearer ${tokenMember}` },
      });
      expect(memberGet.statusCode).toBe(200);
      expect(memberGet.json().welcomeScreen.channels).toHaveLength(1);
      expect(memberGet.json().welcomeScreen.questions).toHaveLength(1);

      const outsiderGet = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/welcome`,
        headers: { authorization: `Bearer ${tokenOutsider}` },
      });
      expect(outsiderGet.statusCode).toBe(403);
    });
  });

  describe('Category & channel reorder', () => {
    it('reorders categories persistently', async () => {
      const { space, categories } = await createSpaceWithMember('Reorder Cat Space');
      const cat1 = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Alpha' },
      });
      const cat2 = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Beta' },
      });
      const cat1Id = cat1.json().category.id as string;
      const cat2Id = cat2.json().category.id as string;
      const existingCatIds = categories.map((c) => c.id as string);
      const newOrder = [cat2Id, ...existingCatIds, cat1Id];

      const reorderRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories/reorder`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { order: newOrder },
      });
      expect(reorderRes.statusCode).toBe(200);
      expect(reorderRes.json().categories.map((c: any) => c.id)).toEqual(newOrder);

      const spaceRes = await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      });
      expect(spaceRes.json().categories.map((c: any) => c.id)).toEqual(newOrder);
    });

    it('reorders channels within a category and uncategorized bucket', async () => {
      const { space } = await createSpaceWithMember('Reorder Ch Space');
      const cat = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Projects' },
      });
      const catId = cat.json().category.id as string;

      const c1 = (
        await app.inject({
          method: 'POST',
          url: `/spaces/${space.id}/channels`,
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'ch-one', kind: 'text', categoryId: catId },
        })
      ).json().channel;
      const c2 = (
        await app.inject({
          method: 'POST',
          url: `/spaces/${space.id}/channels`,
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'ch-two', kind: 'text', categoryId: catId },
        })
      ).json().channel;

      const memberAttempt = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories/${catId}/channels/reorder`,
        headers: { authorization: `Bearer ${tokenMember}` },
        payload: { order: [c2.id, c1.id] },
      });
      expect(memberAttempt.statusCode).toBe(403);

      const ownerRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories/${catId}/channels/reorder`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { order: [c2.id, c1.id] },
      });
      expect(ownerRes.statusCode).toBe(200);
      expect(
        ownerRes
          .json()
          .channels.filter((ch: any) => ch.categoryId === catId)
          .map((ch: any) => ch.id)
      ).toEqual([c2.id, c1.id]);

      const uncat1 = (
        await app.inject({
          method: 'POST',
          url: `/spaces/${space.id}/channels`,
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'uncat-1', kind: 'text' },
        })
      ).json().channel;
      const uncat2 = (
        await app.inject({
          method: 'POST',
          url: `/spaces/${space.id}/channels`,
          headers: { authorization: `Bearer ${tokenOwner}` },
          payload: { name: 'uncat-2', kind: 'text' },
        })
      ).json().channel;

      const uncatRes = await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories/uncategorized/channels/reorder`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { order: [uncat2.id, uncat1.id] },
      });
      expect(uncatRes.statusCode).toBe(200);
      const uncatIds = (uncatRes.json().channels as any[])
        .filter((ch) => ch.categoryId === null)
        .map((ch) => ch.id);
      expect(uncatIds.indexOf(uncat2.id)).toBeLessThan(uncatIds.indexOf(uncat1.id));
    });
  });
});
