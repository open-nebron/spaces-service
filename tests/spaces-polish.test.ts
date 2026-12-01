import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { DEFAULT_EVERYONE_PERMISSIONS, PermissionBits } from '@nebron/permissions';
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

describe('SPACES-1: Mutes, Nicknames, Enriched Members, Mentions, System Messages', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let mocks: MockIntegrationServers;
  let coreMockServer: http.Server;
  let chatSysMockServer: http.Server;
  let coreUrl: string;
  let chatWithSysUrl: string;
  let publisher: SpacesEventPublisher;
  let service: SpacesService;
  let eventStreamKey: string;
  const systemCalls: Array<{ conversationId: string; systemType: string; data: Record<string, any> }> = [];

  const ownerId = new ObjectId().toHexString();
  const aliceId = new ObjectId().toHexString();
  const bobId = new ObjectId().toHexString();

  let tokenOwner: string;
  let tokenAlice: string;
  let tokenBob: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    const dbName = `test_spaces_polish_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://127.0.0.1:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    redis = getRedisClient();
    eventStreamKey = `test.spaces.polish.${crypto.randomUUID().slice(0, 8)}`;

    const jwks = await getTestJwks();
    jwksService.setLocalJwks(jwks);

    tokenOwner = await createSpacesToken(ownerId);
    tokenAlice = await createSpacesToken(aliceId);
    tokenBob = await createSpacesToken(bobId);

    mocks = await startMockIntegrationServers(env.INTERNAL_TOKEN);

    // Mock core-backend user summary endpoint
    const userProfiles = new Map<string, any>([
      [
        ownerId,
        {
          userId: ownerId,
          username: 'owner_user',
          name: 'Space Owner',
          avatarUrl: 'https://cdn.example/owner.png',
          verified: true,
          isPrivate: false,
          privacy: { showOnlineStatus: 'everyone' },
          online: true,
        },
      ],
      [
        aliceId,
        {
          userId: aliceId,
          username: 'alice_private',
          name: 'Alice Priv',
          avatarUrl: 'https://cdn.example/alice.png',
          verified: true,
          isPrivate: true,
          privacy: { showOnlineStatus: 'everyone' },
          online: false,
        },
      ],
      [
        bobId,
        {
          userId: bobId,
          username: 'bob_public',
          name: 'Bob Public',
          avatarUrl: null,
          verified: false,
          isPrivate: false,
          privacy: { showOnlineStatus: 'nobody' },
          online: true,
        },
      ],
    ]);

    coreMockServer = http.createServer((req, res) => {
      const m = req.url?.match(/^\/users\/([^/?]+)$/);
      if (m) {
        const uid = decodeURIComponent(m[1]);
        const p = userProfiles.get(uid);
        if (p) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(p));
          return;
        }
      }
      res.writeHead(404).end();
    });

    // Mock chat-service wrapping channels + system messages + unread
    chatSysMockServer = http.createServer((req, res) => {
      if (req.headers['x-internal-token'] !== env.INTERNAL_TOKEN) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'POST' && req.url === '/internal/channels') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversationId: crypto.randomUUID() }));
        return;
      }
      const sysMatch = req.url?.match(/^\/internal\/channels\/([^/]+)\/system-message$/);
      if (req.method === 'POST' && sysMatch) {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          systemCalls.push({
            conversationId: decodeURIComponent(sysMatch[1]),
            systemType: parsed.systemType,
            data: parsed.data,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: { id: crypto.randomUUID(), kind: 'system' } }));
        });
        return;
      }
      res.writeHead(404).end();
    });

    await Promise.all([
      new Promise<void>((resolve) => coreMockServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => chatSysMockServer.listen(0, '127.0.0.1', resolve)),
    ]);

    coreUrl = `http://127.0.0.1:${(coreMockServer.address() as AddressInfo).port}`;
    chatWithSysUrl = `http://127.0.0.1:${(chatSysMockServer.address() as AddressInfo).port}`;

    publisher = new SpacesEventPublisher(redis, eventStreamKey);
    service = new SpacesService(db, publisher, {
      chatUrl: chatWithSysUrl,
      voiceUrl: mocks.voiceUrl,
      coreUrl,
      internalToken: env.INTERNAL_TOKEN,
      redis,
    });

    app = await buildApp({ spacesService: service });
    await app.ready();
  });

  beforeEach(async () => {
    systemCalls.length = 0;
    for (const uid of [ownerId, aliceId, bobId]) {
      await redis.del(`space:user_summary:${uid}`, `presence:${uid}`);
    }
  });

  afterAll(async () => {
    await redis.del(eventStreamKey);
    if (app) await app.close();
    if (mocks) await mocks.close();
    await new Promise<void>((resolve) => coreMockServer.close(() => resolve()));
    await new Promise<void>((resolve) => chatSysMockServer.close(() => resolve()));
    if (db) await db.dropDatabase();
    await mongoDb.closeMongo();
    await closeRedis();
  });

  async function createTestSpace(name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name },
    });
    return res.json();
  }

  async function joinSpace(spaceId: string, token: string) {
    const inv = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {},
    });
    const code = inv.json().invite.code;
    await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${token}` },
    });
  }

  it('Mutes: space mute 1h, channel mute 1w, mute forever, internal mute check, and unmute', async () => {
    const { space, channels } = await createTestSpace('Mute Space');
    const textChan = channels.find((c: any) => c.kind === 'text');

    // Mute space for 1h
    const m1 = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/mutes/space`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { duration: 'hour' },
    });
    expect(m1.statusCode).toBe(204);

    // Mute channel for 1w
    const m2 = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${textChan.id}/mutes`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { duration: 'week' },
    });
    expect(m2.statusCode).toBe(204);

    const list1 = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/mutes`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      })
    ).json();
    expect(list1.spaceMuted).toBe(true);
    expect(list1.spaceMutedUntil).toBeTruthy();
    expect(list1.channelMutes).toHaveLength(1);
    expect(list1.channelMutes[0].channelId).toBe(textChan.id);

    // Internal check
    const internalMuted = (
      await app.inject({
        method: 'GET',
        url: `/internal/spaces/${space.id}/mutes/${ownerId}?channelId=${textChan.id}`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
      })
    ).json();
    expect(internalMuted.muted).toBe(true);

    // Mute forever (mutedUntil: null, spaceMuted: true)
    await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/mutes/space`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { duration: 'forever' },
    });
    const listForever = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/mutes`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      })
    ).json();
    expect(listForever.spaceMuted).toBe(true);
    expect(listForever.spaceMutedUntil).toBeNull();

    // Unmute space & channel
    await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/mutes/space`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { duration: null },
    });
    await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${textChan.id}/mutes`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { duration: null },
    });

    const listClear = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/mutes`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      })
    ).json();
    expect(listClear.spaceMuted).toBe(false);
    expect(listClear.channelMutes).toEqual([]);
  });

  it('Members: enriches profile, verified, online, hoisted roles & topRole, nickname, and privacy', async () => {
    const { space } = await createTestSpace('Members Enrich Space');
    await joinSpace(space.id, tokenAlice);
    await joinSpace(space.id, tokenBob);

    // Presence in Redis for aliceId; bobId has showOnlineStatus: 'nobody'
    await redis.hset(`presence:${aliceId}`, 'sockets', '1');
    await redis.hset(`presence:${bobId}`, 'sockets', '1');

    const modRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: {
          name: 'Moderator',
          color: '#3B82F6',
          position: 10,
          permissions: (DEFAULT_EVERYONE_PERMISSIONS | PermissionBits.MANAGE_NICKNAMES).toString(),
        },
      })
    ).json().role;

    const vipRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'VIP', color: '#F59E0B', position: 3, permissions: '0' },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [vipRole.id, modRole.id] },
    });

    // Alice changes her own nickname
    const selfNick = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/members/me`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { nickname: 'Mod Alice' },
    });
    expect(selfNick.statusCode).toBe(204);

    // Bob tries admin nickname change without permission -> 403
    const deniedNick = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/members/${aliceId}/nickname`,
      headers: { authorization: `Bearer ${tokenBob}` },
      payload: { nickname: 'Hacked' },
    });
    expect(deniedNick.statusCode).toBe(403);

    // Alice (with MANAGE_NICKNAMES) changes Bob's nickname -> 204
    const adminNick = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/members/${bobId}/nickname`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { nickname: 'Bobby' },
    });
    expect(adminNick.statusCode).toBe(204);

    const memRes = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/members`,
        headers: { authorization: `Bearer ${tokenBob}` },
      })
    ).json();

    expect(Array.isArray(memRes.data)).toBe(true);
    expect(memRes.hasMore).toBe(false);
    // Role hoisting: Owner (MAX) -> Alice (pos 10) -> Bob (pos 0)
    expect(memRes.data.map((m: any) => m.userId)).toEqual([ownerId, aliceId, bobId]);

    const aliceEntry = memRes.data[1];
    expect(aliceEntry.nickname).toBe('Mod Alice');
    expect(aliceEntry.verified).toBe(true);
    expect(aliceEntry.isPrivate).toBe(true);
    expect(aliceEntry.online).toBe(true);
    expect(aliceEntry.topRole.id).toBe(modRole.id);
    expect(aliceEntry.roles.map((r: any) => r.position)).toEqual([10, 3]);

    const bobEntry = memRes.data[2];
    expect(bobEntry.nickname).toBe('Bobby');
    expect(bobEntry.online).toBe(false); // showOnlineStatus === 'nobody' respected
  });

  it('System messages & mention resolution: join, leave, kick, role_changed, channel_created, and @role/@everyone', async () => {
    const { space } = await createTestSpace('SysMsgs Space');

    await joinSpace(space.id, tokenAlice);
    await joinSpace(space.id, tokenBob);
    expect(systemCalls.filter((c) => c.systemType === 'member_joined')).toHaveLength(2);

    const role = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Builders', color: '#22C55E', position: 5, permissions: '0' },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [role.id] },
    });
    expect(systemCalls.some((c) => c.systemType === 'role_changed' && c.data.roleName === 'Builders')).toBe(
      true
    );

    const createdCh = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'showcase', kind: 'text' },
      })
    ).json().channel;
    expect(systemCalls.some((c) => c.systemType === 'channel_created' && c.data.name === 'showcase')).toBe(
      true
    );

    // Resolve @Builders and @everyone internal call
    const mentionRes = (
      await app.inject({
        method: 'POST',
        url: `/internal/spaces/${space.id}/resolve-mentions`,
        headers: { 'x-internal-token': env.INTERNAL_TOKEN },
        payload: { body: 'Calling @Builders and @everyone!', channelId: createdCh.id, includeEveryone: true },
      })
    ).json();
    expect(mentionRes.matchedRoles).toHaveLength(1);
    expect(mentionRes.matchedRoles[0].userIds).toEqual([aliceId]);
    expect(mentionRes.allMemberIds).toEqual(expect.arrayContaining([ownerId, aliceId, bobId]));

    // Bob self-leaves -> member_left
    await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${bobId}`,
      headers: { authorization: `Bearer ${tokenBob}` },
    });
    expect(systemCalls.some((c) => c.systemType === 'member_left' && c.data.userId === bobId)).toBe(true);

    // Owner kicks Alice -> member_kicked
    await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${aliceId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(
      systemCalls.some(
        (c) => c.systemType === 'member_kicked' && c.data.userId === aliceId && c.data.adminId === ownerId
      )
    ).toBe(true);
  });
});
